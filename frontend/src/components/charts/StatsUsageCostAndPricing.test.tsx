// @vitest-environment jsdom
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../../utils/auth';
import {
  formatCurrencySummariesCompact,
  formatUsageCostPartialHistoryNotice,
} from '../../utils/telemetryProjection';
import { StatsUsageCostTab } from './StatsUsageCostTab';
import { StatsPricingTab } from './StatsPricingTab';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('StatsUsageCostTab & StatsPricingTab', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  beforeEach(() => {
    mockFetch.mockReset();
  });

  test('renders split-month usage, duration gaps, separate actual vs estimated cost, reconciliation, and passes axe a11y', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/stats/usage-cost')) {
        return jsonResponse({
          success: true,
          audience: 'estate',
          from: '2026-11-01T00:00:00.000Z',
          to: '2026-12-01T00:00:00.000Z',
          recordedFrom: '2026-11-01T00:00:00.000Z',
          pendingBackfillCount: 0,
          grain: 'month',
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
            calls: 4,
            tokens: {
              inputTokens: 2500000,
              standardInputTokens: 2000000,
              outputTokens: 1000000,
              cachedReadTokens: 500000,
              cachedWriteTokens: null,
              reasoningTokens: null,
              toolTokens: null,
              totalTokens: 3500000,
            },
            duration: {
              inferenceDurationMs: 31000,
              wallClockDurationMs: 25000,
              concurrencyFactor: 1.24,
              presentCalls: 3,
              zeroDurationCalls: 0,
              missingDurationCalls: 1,
            },
            coverage: {
              totalCalls: 4,
              pricedCalls: 3,
              unpricedCalls: 1,
              missingRateCalls: 1,
              missingUsageCalls: 0,
              usagePresentCalls: 4,
              missingUsageMetricCalls: 0,
              durationPresentCalls: 3,
              zeroDurationCalls: 0,
              missingDurationCalls: 1,
              attributedCalls: 4,
              partialAttributionCalls: 0,
              unattributedCalls: 0,
              externalConnectorCalls: 0,
              multiTaskCalls: 0,
              sharedGroupMembershipCalls: 0,
            },
            estimatedCharges: [{ currency: 'USD', amount: '16.87500000', calls: 3 }],
            actualCharges: [],
            convertedEstimate: null,
          },
          reconciliation: {
            scopeCalls: 4,
            groupRollupCallsSum: 4,
            projectRollupCallsSum: 4,
            callsDeltaGroup: 0,
            callsDeltaProject: 0,
            estimatedByCurrency: [{ currency: 'USD', amount: '16.87500000', calls: 3 }],
            groupEstimatedDeltaByCurrency: { USD: '0.00000000' },
            projectEstimatedDeltaByCurrency: { USD: '0.00000000' },
            reconciled: true,
          },
          modelBreakdown: [
            {
              provider: 'openai',
              api: 'responses',
              model: 'gpt-5-eval',
              modelVersion: '',
              calls: 3,
              pricedCalls: 3,
              unpricedCalls: 0,
              tokens: {
                inputTokens: 2500000,
                standardInputTokens: 2000000,
                outputTokens: 1000000,
                cachedReadTokens: 500000,
                cachedWriteTokens: null,
                reasoningTokens: null,
                toolTokens: null,
                totalTokens: 3500000,
              },
              duration: {
                inferenceDurationMs: 31000,
                wallClockDurationMs: 25000,
                concurrencyFactor: 1.24,
                presentCalls: 3,
                zeroDurationCalls: 0,
                missingDurationCalls: 0,
              },
              estimatedCharges: [{ currency: 'USD', amount: '16.87500000', calls: 3 }],
              actualCharges: [],
            },
            {
              provider: 'local',
              api: 'chat',
              model: 'unpriced-local-v1',
              modelVersion: '',
              calls: 1,
              pricedCalls: 0,
              unpricedCalls: 1,
              tokens: {
                inputTokens: 100,
                standardInputTokens: 100,
                outputTokens: 50,
                cachedReadTokens: null,
                cachedWriteTokens: null,
                reasoningTokens: null,
                toolTokens: null,
                totalTokens: 150,
              },
              duration: {
                inferenceDurationMs: null,
                wallClockDurationMs: null,
                concurrencyFactor: null,
                presentCalls: 0,
                zeroDurationCalls: 0,
                missingDurationCalls: 1,
              },
              estimatedCharges: [],
              actualCharges: [],
            },
          ],
          groupRollups: [
            {
              groupId: 'grp-1',
              groupName: 'Core Team',
              attributionKind: 'home_group',
              calls: 4,
              pricedCalls: 3,
              unpricedCalls: 1,
              tokens: {
                inputTokens: 2500100,
                standardInputTokens: 2000100,
                outputTokens: 1000050,
                cachedReadTokens: 500000,
                cachedWriteTokens: null,
                reasoningTokens: null,
                toolTokens: null,
                totalTokens: 3500150,
              },
              duration: {
                inferenceDurationMs: 31000,
                wallClockDurationMs: 25000,
                concurrencyFactor: 1.24,
                presentCalls: 3,
                zeroDurationCalls: 0,
                missingDurationCalls: 1,
              },
              estimatedCharges: [{ currency: 'USD', amount: '16.87500000', calls: 3 }],
              actualCharges: [],
            },
          ],
          projectRollups: [
            {
              projectId: 'proj-a',
              projectName: 'Project A',
              calls: 2,
              pricedCalls: 2,
              unpricedCalls: 0,
              tokens: {
                inputTokens: 2000000,
                standardInputTokens: 1500000,
                outputTokens: 500000,
                cachedReadTokens: 500000,
                cachedWriteTokens: null,
                reasoningTokens: null,
                toolTokens: null,
                totalTokens: 2500000,
              },
              duration: {
                inferenceDurationMs: 20000,
                wallClockDurationMs: 20000,
                concurrencyFactor: 1.0,
                presentCalls: 2,
                zeroDurationCalls: 0,
                missingDurationCalls: 0,
              },
              estimatedCharges: [{ currency: 'USD', amount: '10.87500000', calls: 2 }],
              actualCharges: [],
            },
          ],
          timeBuckets: [
            {
              bucket: '2026-11',
              timezone: 'UTC',
              calls: 4,
              pricedCalls: 3,
              unpricedCalls: 1,
              tokens: {
                inputTokens: 2500100,
                standardInputTokens: 2000100,
                outputTokens: 1000050,
                cachedReadTokens: 500000,
                cachedWriteTokens: null,
                reasoningTokens: null,
                toolTokens: null,
                totalTokens: 3500150,
              },
              duration: {
                inferenceDurationMs: 31000,
                wallClockDurationMs: 25000,
                concurrencyFactor: 1.24,
                presentCalls: 3,
                zeroDurationCalls: 0,
                missingDurationCalls: 1,
              },
              estimatedCharges: [{ currency: 'USD', amount: '16.87500000', calls: 3 }],
              actualCharges: [],
            },
          ],
          drillDown: {
            page: 1,
            pageSize: 25,
            totalRows: 1,
            totalPages: 1,
            rows: [
              {
                eventId: 'evt-unpriced-4',
                occurredAt: '2026-11-22T00:00:00.000Z',
                observedAt: '2026-11-22T00:00:01.000Z',
                accountId: 'acc-1',
                accountHandle: 'alice',
                connectorId: 'conn-1',
                sourceProduct: 'claude-code',
                sessionRef: 'rhp_session1',
                primaryTaskId: 'task-1',
                taskIds: ['task-1'],
                projectId: 'proj-a',
                projectName: 'Project A',
                groupId: 'grp-1',
                groupName: 'Core Team',
                attributionStatus: 'attributed',
                attributionNotes: null,
                provider: 'local',
                api: 'chat',
                model: 'unpriced-local-v1',
                modelVersion: '',
                calls: 1,
                inputTokens: 100,
                standardInputTokens: 100,
                cachedReadTokens: null,
                cachedWriteTokens: null,
                outputTokens: 50,
                reasoningTokens: null,
                toolTokens: null,
                totalTokens: 150,
                durationMs: null,
                pricingStatus: 'missing_rate',
                priceVersionId: null,
                currency: null,
                baseAmount: null,
                discountAmount: null,
                estimatedAmount: null,
                actualAmount: null,
                actualCurrency: null,
                actualBasis: null,
              },
            ],
          },
        });
      }
      return jsonResponse({ success: false, error: 'not found' }, 404);
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <StatsUsageCostTab
            range="30d"
            selectedAccounts={[]}
            selectedGroups={[]}
            connectorFilter={null}
            modelFilter={null}
            projectFilter={null}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('USD 16.875').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getByText('USD 16.88')).toHaveAttribute('title', 'USD 16.875');
    expect(screen.getAllByText('3 / 4').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('unpriced-local-v1').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('missing rate (unpriced)')).toBeInTheDocument();

    // All rendered Usage & Cost tables carry the shared telemetry-table spacing/typography class (RELAYHAL-82).
    const tables = Array.from(container.querySelectorAll('table'));
    expect(tables.length).toBe(5);
    for (const table of tables) {
      expect(table).toHaveClass('telemetry-table');
    }
    expect(container.querySelectorAll('td.telemetry-numeric').length).toBeGreaterThan(0);

    const results = await axe.run(container);
    expect(results.violations).toEqual([]);
  });

  test('renders Pricing Catalogue read-only for non-admin vs editable for admin and passes axe a11y', async () => {
    const user = userEvent.setup();
    let canManagePricing = false;
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/stats/pricing/catalogue')) {
        return jsonResponse({
          success: true,
          audience: canManagePricing ? 'estate' : 'own',
          canManagePricing,
          settings: {
            organizationKey: 'default',
            billingTimezone: 'UTC',
            defaultCurrency: 'USD',
            fxConversionMode: 'separate',
            updatedByPrincipalId: null,
            updatedAt: '2026-11-01T00:00:00.000Z',
          },
          entries: [
            {
              id: 'entry-1',
              scopeKind: 'reference',
              scopeId: 'default',
              provider: 'openai',
              api: 'responses',
              modelPattern: 'gpt-5',
              modelVersion: '2025-08-07',
              isCustomOrLocal: false,
              displayName: 'OpenAI GPT-5',
              provenanceSource: 'openai-published-pricing',
              provenanceUrl: null,
              sourceDate: '2026-12-01',
              createdByPrincipalId: null,
              createdAt: '2026-11-01T00:00:00.000Z',
              versions: [
                {
                  id: 'ver-1',
                  entryId: 'entry-1',
                  versionNumber: 1,
                  effectiveFrom: '2026-11-01T00:00:00.000Z',
                  effectiveTo: null,
                  recordedAt: '2026-11-01T00:00:00.000Z',
                  recordedByPrincipalId: null,
                  recordedByHandle: 'seed',
                  currency: 'USD',
                  perUnitTokens: 1000000,
                  inputRate: '4.00000000',
                  cachedReadRate: '1.00000000',
                  cachedWriteRate: null,
                  outputRate: '12.00000000',
                  reasoningRate: null,
                  toolRate: null,
                  cachedReadsIncludedInInput: true,
                  fixedPerCallRate: '0.00000000',
                  perSecondRate: '0.00000000',
                  discountPercent: '0.0000',
                  tierRules: [],
                  notes: 'Initial rate',
                  supersedesVersionId: null,
                  isArchived: false,
                },
              ],
            },
          ],
          fxRates: [],
        });
      }
      if (url.includes('/stats/pricing/recalculations')) {
        return jsonResponse({ success: true, runs: [] });
      }
      if (url.includes('/stats/pricing/preview')) {
        return jsonResponse({
          success: true,
          preview: {
            evaluatedEvents: 2,
            newlyPricedEvents: 0,
            changedEvents: 2,
            currentTotalsByCurrency: { USD: '10.87500000' },
            proposedTotalsByCurrency: { USD: '9.25000000' },
            samples: [],
          },
        });
      }
      return jsonResponse({ success: false, error: 'not found' }, 404);
    });

    // Non-admin viewer does NOT see edit controls
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view1 = render(
      <QueryClientProvider client={qc1}>
        <StatsPricingTab />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText(/gpt-5/)).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: 'Create price entry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run audited recalculation' })).not.toBeInTheDocument();

    view1.unmount();

    // Admin sees management forms and dry-run preview works cleanly
    canManagePricing = true;
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view2 = render(
      <QueryClientProvider client={qc2}>
        <StatsPricingTab />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Create price entry' })).toBeInTheDocument();
    });
    await user.selectOptions(screen.getByLabelText('Catalogue entry'), 'entry-1');
    await user.click(screen.getByRole('button', { name: 'Preview impact' }));
    await waitFor(() => {
      expect(screen.getByText(/Preview \(no writes\):/)).toBeInTheDocument();
    });

    const pricingTables = Array.from(view2.container.querySelectorAll('table'));
    expect(pricingTables.length).toBeGreaterThanOrEqual(1);
    for (const table of pricingTables) {
      expect(table).toHaveClass('telemetry-table');
    }
    const telemetryCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../styles/telemetry-projection.css'), 'utf-8');
    expect(telemetryCss).toMatch(/\.telemetry-table\s+th,\s*\.telemetry-table\s+td\s*\{[^}]*padding:\s*var\(--space-2\)\s+var\(--space-3\)/s);

    const a11y = await axe.run(view2.container);
    expect(a11y.violations).toEqual([]);
  });

  test('formats KPI currency amounts compactly with full-precision tooltips, ellipsis CSS guards, and partial-history notice', async () => {
    expect(
      formatCurrencySummariesCompact([
        { currency: 'USD', amount: '1065.41483000', calls: 12 },
        { currency: 'EUR', amount: '0.00421000', calls: 2 },
      ]),
    ).toBe('USD 1,065.41 + EUR 0.0042');
    expect(
      formatCurrencySummariesCompact([{ currency: 'USD', amount: '0.00000000', calls: 1 }]),
    ).toBe('USD 0.00');
    expect(
      formatUsageCostPartialHistoryNotice({
        from: '2026-11-01T00:00:00.000Z',
        recordedFrom: '2026-11-18T00:00:00.000Z',
        pendingBackfillCount: 42,
      }),
    ).toContain('2026-11-18');
    expect(
      formatUsageCostPartialHistoryNotice({
        from: '2026-11-18T00:00:00.000Z',
        recordedFrom: '2026-11-18T00:00:00.000Z',
        pendingBackfillCount: 0,
      }),
    ).toBeNull();

    const kpiCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../ui/KpiGrid.css'), 'utf-8');
    expect(kpiCss).toMatch(/\.rh-kpi-value-line\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/s);
    expect(kpiCss).toMatch(/\.rh-kpi-value\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/s);

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/stats/usage-cost')) {
        return jsonResponse({
          success: true,
          audience: 'estate',
          from: '2026-11-01T00:00:00.000Z',
          to: '2026-12-01T00:00:00.000Z',
          recordedFrom: '2026-11-15T00:00:00.000Z',
          pendingBackfillCount: 15,
          grain: 'day',
          billingTimezone: 'UTC',
          fxConversionMode: 'separate',
          targetCurrency: 'USD',
          definitions: {
            tokenOverlapRule: 'no double count',
            concurrencyDurationRule: 'merge overlaps',
            unpricedVsZeroRule: 'missing stays null',
            movedTaskAndGroupRule: 'snapshotted',
          },
          totals: {
            calls: 10,
            tokens: {
              inputTokens: 1000,
              standardInputTokens: 1000,
              outputTokens: 500,
              cachedReadTokens: 0,
              cachedWriteTokens: null,
              reasoningTokens: null,
              toolTokens: null,
              totalTokens: 1500,
            },
            duration: {
              inferenceDurationMs: 1000,
              wallClockDurationMs: 1000,
              concurrencyFactor: 1,
              presentCalls: 10,
              zeroDurationCalls: 0,
              missingDurationCalls: 0,
            },
            coverage: {
              totalCalls: 10,
              pricedCalls: 10,
              unpricedCalls: 0,
              missingRateCalls: 0,
              missingUsageCalls: 0,
              usagePresentCalls: 10,
              missingUsageMetricCalls: 0,
              durationPresentCalls: 10,
              zeroDurationCalls: 0,
              missingDurationCalls: 0,
              attributedCalls: 10,
              partialAttributionCalls: 0,
              unattributedCalls: 0,
              externalConnectorCalls: 0,
              multiTaskCalls: 0,
              sharedGroupMembershipCalls: 0,
            },
            estimatedCharges: [{ currency: 'USD', amount: '1065.41483000', calls: 10 }],
            actualCharges: [],
            convertedEstimate: null,
          },
          reconciliation: {
            scopeCalls: 10,
            groupRollupCallsSum: 10,
            projectRollupCallsSum: 10,
            callsDeltaGroup: 0,
            callsDeltaProject: 0,
            estimatedByCurrency: [{ currency: 'USD', amount: '1065.41483000', calls: 10 }],
            groupEstimatedDeltaByCurrency: { USD: '0.00000000' },
            projectEstimatedDeltaByCurrency: { USD: '0.00000000' },
            reconciled: true,
          },
          modelBreakdown: [],
          groupRollups: [],
          projectRollups: [],
          timeBuckets: [],
          drillDown: { page: 1, pageSize: 25, totalRows: 0, totalPages: 1, rows: [] },
        });
      }
      return jsonResponse({ success: false, error: 'not found' }, 404);
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <StatsUsageCostTab
            range="30d"
            selectedAccounts={[]}
            selectedGroups={[]}
            connectorFilter={null}
            modelFilter={null}
            projectFilter={null}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('USD 1,065.41')).toBeInTheDocument();
    });
    expect(screen.getByText('USD 1,065.41')).toHaveAttribute('title', 'USD 1065.41483');
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(/recorded from 2026-11-15/i);
    expect(notice).toHaveTextContent(/15 historical events remaining/i);

    const a11y = await axe.run(view.container);
    expect(a11y.violations).toEqual([]);
  });
});
