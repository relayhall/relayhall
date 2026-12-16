// @vitest-environment jsdom
/**
 * E1202 S3 — Interactive /dashboard/stats series charts, URL-synced filters,
 * keyboard accessibility, null/unknown invariants, and 503 fallback.
 */
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import {
  type TelemetrySeriesBy,
  type TelemetrySeriesRange,
  type TelemetryStats,
  type TelemetryStatsSeries,
} from '../utils/telemetryProjection';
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

const SNAPSHOT_STATS: TelemetryStats = {
  windowStart: '2026-11-02T00:00:00.000Z',
  windowDays: 30,
  totals: {
    events: 140,
    sessions: 12,
    sources: 2,
    requests: 130,
    inputTokens: 12_000,
    outputTokens: 4_500,
    totalTokens: 16_500,
    allTokens: 16_500,
    allTokensUnknownConvention: 500,
    cachedReadTokens: 1_200,
    reasoningTokens: 300,
    toolTokens: 100,
    errors: 4,
    shortSessions: 1,
    shortSessionEvents: 2,
  },
  shortSession: {
    minDurationMs: 60_000,
    maxEvents: 3,
  },
  modelMix: [
    {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      events: 100,
      inputTokens: 9_000,
      outputTokens: 3_500,
      totalTokens: 12_500,
      allTokens: 12_500,
    },
  ],
  cost: [
    { basis: 'estimated', currency: 'usd', amount: '1.2500', events: 100 },
  ],
  coverage: [],
};

function makeSeries(
  overrides: Partial<TelemetryStatsSeries> = {},
): TelemetryStatsSeries {
  const buckets = [
    '2026-11-29T00:00:00.000Z',
    '2026-11-30T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z',
    '2026-12-02T00:00:00.000Z',
  ];
  return {
    success: true,
    scope: 'account',
    range: '30d',
    by: 'harness',
    grain: 'day',
    from: buckets[0],
    to: buckets[3],
    buckets,
    series: [
      {
        key: 'claude-code',
        label: 'claude-code',
        unstated: false,
        folded: false,
        points: [
          {
            bucket: buckets[0],
            partial: false,
            events: 30,
            errors: 1,
            inputTokens: 2000,
            outputTokens: 1000,
            allTokens: 3000,
            allTokensUnknownConvention: 0,
          },
          {
            bucket: buckets[1],
            partial: false,
            events: 40,
            errors: 2,
            inputTokens: 3000,
            outputTokens: 1000,
            allTokens: 4000,
            allTokensUnknownConvention: 0,
          },
          {
            bucket: buckets[2],
            partial: false,
            events: 50,
            errors: 0,
            inputTokens: 4000,
            outputTokens: 1500,
            allTokens: 5500,
            allTokensUnknownConvention: 0,
          },
          {
            bucket: buckets[3],
            partial: true,
            events: 20,
            errors: 1,
            inputTokens: 1000,
            outputTokens: 500,
            allTokens: 1500,
            allTokensUnknownConvention: 0,
          },
        ],
      },
      {
        key: null,
        label: 'Unstated',
        unstated: true,
        folded: false,
        points: [
          {
            bucket: buckets[0],
            partial: false,
            events: 0,
            errors: 0,
            inputTokens: 0,
            outputTokens: 0,
            allTokens: 0,
            allTokensUnknownConvention: 0,
          },
          {
            bucket: buckets[1],
            partial: false,
            events: 10,
            errors: 0,
            inputTokens: 1500,
            outputTokens: 500,
            allTokens: 2000,
            allTokensUnknownConvention: 1000,
          },
          {
            bucket: buckets[2],
            partial: false,
            events: 5,
            errors: 0,
            inputTokens: 400,
            outputTokens: 100,
            allTokens: 500,
            allTokensUnknownConvention: 250,
          },
          {
            bucket: buckets[3],
            partial: true,
            events: 5,
            errors: 0,
            inputTokens: 400,
            outputTokens: 100,
            allTokens: 500,
            allTokensUnknownConvention: 0,
          },
        ],
      },
    ],
    sessions: {
      unit: 'active-sessions',
      definition: 'Distinct sessions active during each bucket.',
      recordedFrom: '2026-11-30T00:00:00.000Z',
      series: [
        {
          key: 'claude-code',
          label: 'claude-code',
          folded: false,
          points: [
            { bucket: buckets[0], value: null },
            { bucket: buckets[1], value: 5 },
            { bucket: buckets[2], value: 7 },
            { bucket: buckets[3], value: 3 },
          ],
        },
        {
          key: 'other',
          label: 'Unstated',
          folded: false,
          points: [
            { bucket: buckets[0], value: null },
            { bucket: buckets[1], value: 2 },
            { bucket: buckets[2], value: 1 },
            { bucket: buckets[3], value: 1 },
          ],
        },
      ],
    },
    cost: [
      {
        currency: 'usd',
        basis: 'estimated',
        points: [
          { bucket: buckets[0], partial: false, amount: '0.2500', events: 30 },
          { bucket: buckets[1], partial: false, amount: '0.4500', events: 50 },
          { bucket: buckets[2], partial: false, amount: '0.4000', events: 55 },
          { bucket: buckets[3], partial: true, amount: '0.1500', events: 25 },
        ],
      },
    ],
    costSeriesOmitted: 0,
    ...overrides,
  };
}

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

async function axeViolations(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: { 'color-contrast': { enabled: false } },
  });
  return results.violations.map((v) => `${v.id}: ${v.nodes.length} node(s)`);
}

function wireSeriesFetch(
  customSeries?: (range: TelemetrySeriesRange, by: TelemetrySeriesBy) => Response,
) {
  const seriesCalls: Array<{ range: TelemetrySeriesRange; by: TelemetrySeriesBy }> = [];
  mockFetch.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.includes('/telemetry/stats/series')) {
      const parsed = new URL(url, 'http://localhost');
      const range = (parsed.searchParams.get('range') ?? '30d') as TelemetrySeriesRange;
      const by = (parsed.searchParams.get('by') ?? 'harness') as TelemetrySeriesBy;
      seriesCalls.push({ range, by });
      if (customSeries) return customSeries(range, by);
      return jsonResponse(makeSeries({ range, by }));
    }
    if (url.includes('/telemetry/stats')) {
      return jsonResponse({ success: true, ...SNAPSHOT_STATS });
    }
    if (url.includes('/telemetry/presence')) {
      return jsonResponse({ success: true, sources: [] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  return seriesCalls;
}

beforeEach(() => {
  mockFetch.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('StatsPage interactive series (E1202 S3)', () => {
  test('renders all 5 panels, normalizes ?range=year to 365d, and persists ?range=&by= controls', async () => {
    const calls = wireSeriesFetch();
    renderStats('/stats?range=year&by=connector');

    expect(await screen.findByRole('heading', { name: 'Usage over time' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tokens over time' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sessions over time' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Cost over time/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Comparison by connector/i })).toBeInTheDocument();

    expect(calls[0]).toEqual({ range: '365d', by: 'connector' });
    expect(screen.getByRole('radio', { name: 'Year' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Connector' })).toBeChecked();
    expect(screen.getByText('Last 90 days')).toBeInTheDocument();
    expect(document.querySelector('.telemetry-status')).toHaveTextContent(
      'Showing 1 year by connector',
    );

    const user = userEvent.setup();
    const sevenDayRadio = screen.getByRole('radio', { name: '7d' });
    await user.click(sevenDayRadio);

    await waitFor(() => {
      expect(screen.getByTestId('location-search')).toHaveTextContent('?range=7d&by=connector');
    });
    expect(sevenDayRadio).toBeChecked();
    expect(document.querySelector('.telemetry-status')).toHaveTextContent(
      'Showing 7 days by connector',
    );
  });

  test('supports native radio keyboard selection without stealing focus', async () => {
    wireSeriesFetch();
    renderStats('/stats');
    await screen.findByRole('heading', { name: 'Usage over time' });

    const rangeGroup = screen.getByRole('group', { name: 'Range' });
    const radios = within(rangeGroup).getAllByRole('radio');
    expect(radios).toHaveLength(6);

    const user = userEvent.setup();
    const activeDefault = screen.getByRole('radio', { name: '30d' });
    activeDefault.focus();
    await user.keyboard('{ArrowRight}');

    const nextRadio = screen.getByRole('radio', { name: '90d' });
    expect(nextRadio).toBeChecked();
    expect(document.activeElement).toBe(nextRadio);
  });

  test('renders unknown-convention hatch INSIDE token spline area without inflating series', async () => {
    wireSeriesFetch();
    const { container } = renderStats('/stats');
    await screen.findByRole('heading', { name: 'Tokens over time' });

    const tokenFigure = screen.getByRole('heading', { name: 'Tokens over time' }).closest('figure')!;
    const unstatedAreas = tokenFigure.querySelectorAll('path[data-series-area="__unstated__"]');
    const unstatedStrokes = tokenFigure.querySelectorAll('path[data-series-stroke="__unstated__"]');
    const unstatedHatches = tokenFigure.querySelectorAll('path[data-hatch-series="__unstated__"]');

    expect(unstatedAreas.length).toBeGreaterThan(0);
    expect(unstatedStrokes.length).toBeGreaterThan(0);
    expect(unstatedHatches.length).toBe(1);
    expect(unstatedHatches[0].getAttribute('d')).toBeTruthy();

    // Switching to Stacked Area retains the hatch path inside the unstated band.
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Stacked Area' }));
    expect(tokenFigure.querySelectorAll('path[data-hatch-series="__unstated__"]').length).toBe(1);

    const details = tokenFigure.querySelector('details')!;
    fireEvent.click(details.querySelector('summary')!);
    expect(within(tokenFigure).getByText('Unknown convention is included in all tokens.')).toBeInTheDocument();
    expect(container).toBeTruthy();
  });

  test('S5a: restored hatch geometry stays inside band bounds in line and stacked area modes', async () => {
    const parseTopYAtPoints = (d: string): number[] => {
      // Top curve precedes the return-edge L command; extract initial M x y and each C ..., x y endpoint.
      const beforeReturn = d.split(/\s+L\s+/)[0] ?? '';
      const ys: number[] = [];
      const mMatch = beforeReturn.match(/^M\s+[-0-9.]+\s+([-0-9.]+)/);
      if (mMatch) ys.push(Number(mMatch[1]));
      const cMatches = beforeReturn.matchAll(/C\s+[-0-9.]+\s+[-0-9.]+,\s+[-0-9.]+\s+[-0-9.]+,\s+[-0-9.]+\s+([-0-9.]+)/g);
      for (const match of cMatches) ys.push(Number(match[1]));
      return ys;
    };

    wireSeriesFetch();
    renderStats('/stats');
    await screen.findByRole('heading', { name: 'Tokens over time' });

    const tokenFigure = screen.getByRole('heading', { name: 'Tokens over time' }).closest('figure')!;
    const lineAreaD = tokenFigure.querySelector('path[data-series-area="__unstated__"]')?.getAttribute('d') ?? '';
    const lineHatchD = tokenFigure.querySelector('path[data-hatch-series="__unstated__"]')?.getAttribute('d') ?? '';
    const lineAreaYs = parseTopYAtPoints(lineAreaD);
    const lineHatchYs = parseTopYAtPoints(lineHatchD);
    expect(lineAreaYs).toHaveLength(4);
    expect(lineHatchYs).toHaveLength(4);
    // Bucket 1 (1000/2000 unknown) and Bucket 2 (250/500 unknown): hatch sits strictly inside [top, baseline] (y increases downward).
    expect(lineHatchYs[1]).toBeGreaterThanOrEqual(lineAreaYs[1]);
    expect(lineHatchYs[1]).toBeLessThan(lineHatchYs[0]);
    expect(lineHatchYs[2]).toBeGreaterThanOrEqual(lineAreaYs[2]);
    expect(lineHatchYs[2]).toBeLessThan(lineHatchYs[3]);

    // Switch to Stacked Area: unstated hatch lower edge must follow claude-code's upper curve reversed.
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Stacked Area' }));
    const baseTopD = tokenFigure.querySelector('path[data-series-stroke="claude-code"]')?.getAttribute('d') ?? '';
    const stackedHatchD = tokenFigure.querySelector('path[data-hatch-series="__unstated__"]')?.getAttribute('d') ?? '';
    const stackedAreaD = tokenFigure.querySelector('path[data-series-area="__unstated__"]')?.getAttribute('d') ?? '';
    const stackedAreaYs = parseTopYAtPoints(stackedAreaD);
    const stackedHatchYs = parseTopYAtPoints(stackedHatchD);
    expect(stackedHatchYs[1]).toBeGreaterThanOrEqual(stackedAreaYs[1]);
    expect(baseTopD.length).toBeGreaterThan(10);
    // Return edge in stacked hatch contains reversed cubic segments rather than a straight baseline L->L.
    expect((stackedHatchD.match(/ C /g) ?? []).length).toBe(6);
  });

  test('renders null session buckets as Not recorded (never 0) and explains model/provider limits', async () => {
    wireSeriesFetch((range, by) => {
      if (by === 'model' || by === 'provider') {
        return jsonResponse(
          makeSeries({
            range,
            by,
            sessions: {
              unit: null,
              definition: 'Sessions cannot be split by provider or model.',
              recordedFrom: null,
              series: [],
            },
          }),
        );
      }
      return jsonResponse(makeSeries({ range, by }));
    });

    renderStats('/stats');
    await screen.findByRole('heading', { name: 'Sessions over time' });

    const sessionsFigure = screen.getByRole('heading', { name: 'Sessions over time' }).closest('figure')!;
    expect(within(sessionsFigure).getByText('Distinct sessions active during each bucket.')).toBeInTheDocument();
    expect(within(sessionsFigure).getByText('Session history recorded from 2026-11-30')).toBeInTheDocument();
    expect(sessionsFigure.querySelectorAll('[data-not-recorded="true"]').length).toBe(1);

    // In the fallback table, the null bucket displays "Not recorded", never "0".
    fireEvent.click(sessionsFigure.querySelector('summary')!);
    const firstBodyRow = sessionsFigure.querySelectorAll('tbody tr')[0];
    expect(firstBodyRow).toHaveTextContent('Not recorded');

    // Switch to Model -> shows empty explanation rather than split bars.
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Model' }));
    expect(
      await screen.findByText(/Not split by model\. Sessions cannot be split by provider or model\./i),
    ).toBeInTheDocument();
  });

  test('hides Tokens chart when total tokens are 0 and shows empty Cost note when cost is empty', async () => {
    wireSeriesFetch((range, by) =>
      jsonResponse(
        makeSeries({
          range,
          by,
          series: [
            {
              key: 'claude-code',
              label: 'claude-code',
              unstated: false,
              folded: false,
              points: [
                {
                  bucket: '2026-12-01T00:00:00.000Z',
                  partial: false,
                  events: 10,
                  errors: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  allTokens: 0,
                  allTokensUnknownConvention: 0,
                },
              ],
            },
          ],
          buckets: ['2026-12-01T00:00:00.000Z'],
          sessions: {
            unit: 'active-sessions',
            definition: 'Distinct sessions active during each bucket.',
            recordedFrom: '2026-12-01T00:00:00.000Z',
            series: [
              {
                key: 'claude-code',
                label: 'claude-code',
                folded: false,
                points: [{ bucket: '2026-12-01T00:00:00.000Z', value: 2 }],
              },
            ],
          },
          cost: [],
          costSeriesOmitted: 0,
        }),
      ),
    );

    renderStats('/stats');
    expect(await screen.findByText('No token usage recorded in this range.')).toBeInTheDocument();
    expect(screen.getByText('No cost reported in this range.')).toBeInTheDocument();
  });

  test('503 TELEMETRY_ROLLUPS_NOT_READY shows honest note while keeping snapshot totals visible', async () => {
    wireSeriesFetch(() =>
      jsonResponse(
        {
          success: false,
          code: 'TELEMETRY_ROLLUPS_NOT_READY',
          error: 'Rollups still backfilling.',
        },
        503,
      ),
    );

    const { container } = renderStats('/stats');
    expect(
      await screen.findByText('Charts are available once telemetry rollups are on'),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Usage' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Model mix' })).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  test('renders multiple cost basis series with omitted note and sorts Comparison bar descending', async () => {
    wireSeriesFetch((range, by) =>
      jsonResponse(
        makeSeries({
          range,
          by,
          cost: [
            {
              currency: 'usd',
              basis: 'estimated',
              points: [
                { bucket: '2026-11-29T00:00:00.000Z', partial: false, amount: '1.2500', events: 30 },
              ],
            },
            {
              currency: 'eur',
              basis: 'provider',
              points: [
                { bucket: '2026-11-29T00:00:00.000Z', partial: false, amount: '0.5000', events: 10 },
              ],
            },
          ],
          costSeriesOmitted: 2,
        }),
      ),
    );

    renderStats('/stats');
    expect(await screen.findByRole('heading', { name: 'Cost over time · USD (estimated)' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Cost over time · EUR (provider)' })).toBeInTheDocument();
    expect(screen.getByText('2 additional cost currency/basis series omitted.')).toBeInTheDocument();

    const compareCard = screen.getByRole('heading', { name: 'Comparison by harness' }).closest('figure')!;
    const rows = Array.from(compareCard.querySelectorAll('tbody tr th')).map((el) => el.textContent);
    expect(rows).toEqual(['claude-code', 'Unstated']);
  });

  test('24h range enables 60s refetchInterval in StatsPage source while >=7d does not', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const source = readFileSync(join(__dirname, 'StatsPage.tsx'), 'utf8');
    expect(source).toContain("range === '24h' && documentVisible ? 60_000 : false");
    expect(source).not.toContain('useWebSocket');

    const { seriesStaleTimeMs } = await import('../utils/telemetryProjection');
    expect(seriesStaleTimeMs('24h')).toBe(60_000);
    expect(seriesStaleTimeMs('7d')).toBe(300_000);
    expect(seriesStaleTimeMs('30d')).toBe(900_000);
    expect(seriesStaleTimeMs('365d')).toBe(900_000);
    expect(seriesStaleTimeMs('all')).toBe(900_000);
  });

  test('axe finds zero violations on populated interactive series panels', async () => {
    wireSeriesFetch();
    const { container } = renderStats('/stats');
    await screen.findByRole('heading', { name: 'Usage over time' });
    expect(await axeViolations(container)).toEqual([]);
  });

  test('S5a: Usage subtitle reads "Events and errors", URL params survive tab changes, and unknown ?tab= falls back to Overview', async () => {
    wireSeriesFetch();
    renderStats('/stats?range=7d&by=model&chart=area&tab=bogus');
    await screen.findByRole('heading', { name: 'Usage over time' });

    expect(screen.getByText('Events and errors')).toBeInTheDocument();
    expect(screen.queryByText('Events and error rate')).not.toBeInTheDocument();

    const overviewTab = screen.getByRole('tab', { name: 'Overview' });
    expect(overviewTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('radio', { name: '7d' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Model' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Stacked Area' })).toHaveAttribute('aria-pressed', 'true');

    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Trends' }));
    await waitFor(() => {
      const search = screen.getByTestId('location-search').textContent ?? '';
      expect(search).toContain('tab=trends');
      expect(search).toContain('range=7d');
      expect(search).toContain('by=model');
      expect(search).toContain('chart=area');
    });

    await user.click(screen.getByRole('tab', { name: 'Breakdowns & Health' }));
    await waitFor(() => {
      const search = screen.getByTestId('location-search').textContent ?? '';
      expect(search).toContain('tab=breakdowns');
      expect(search).toContain('range=7d');
      expect(search).toContain('by=model');
      expect(search).toContain('chart=area');
    });
  });

  test('S5a: ?tab=breakdowns with no stats data and 503 or series error keeps tab bar and alert visible', async () => {
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url.includes('/telemetry/stats/series')) {
        return jsonResponse(
          { success: false, code: 'TELEMETRY_ROLLUPS_NOT_READY', error: 'Rollups backfilling.' },
          503,
        );
      }
      if (url.includes('/telemetry/stats')) {
        return jsonResponse({
          success: true,
          ...SNAPSHOT_STATS,
          totals: { ...SNAPSHOT_STATS.totals, events: 0, sessions: 0, sources: 0, errors: 0 },
          modelMix: [],
          cost: [],
          coverage: [],
        });
      }
      if (url.includes('/telemetry/presence')) return jsonResponse({ success: true, sources: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderStats('/stats?tab=breakdowns');
    expect(await screen.findByText('Charts are available once telemetry rollups are on')).toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: 'Stats sections' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Breakdowns & Health' })).toHaveAttribute('aria-selected', 'true');
    cleanup();

    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url.includes('/telemetry/stats/series')) {
        return jsonResponse({ success: false, error: 'Series backend unavailable' }, 500);
      }
      if (url.includes('/telemetry/stats')) {
        return jsonResponse({
          success: true,
          ...SNAPSHOT_STATS,
          totals: { ...SNAPSHOT_STATS.totals, events: 0, sessions: 0, sources: 0, errors: 0 },
          modelMix: [],
          cost: [],
          coverage: [],
        });
      }
      if (url.includes('/telemetry/presence')) return jsonResponse({ success: true, sources: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderStats('/stats?tab=breakdowns');
    expect(
      await screen.findByText('Activity charts could not be read.', {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: 'Stats sections' })).toBeInTheDocument();
  });

  test('S5a: isolating a series absent from Sessions chart leaves Sessions chips undimmed', async () => {
    wireSeriesFetch((range, by) => {
      const base = makeSeries({ range, by });
      return jsonResponse({
        ...base,
        series: [
          ...base.series,
          {
            key: 'antigravity',
            label: 'antigravity',
            unstated: false,
            folded: false,
            points: base.buckets.map((bucket) => ({
              bucket,
              partial: false,
              events: 15,
              errors: 0,
              inputTokens: 500,
              outputTokens: 200,
              allTokens: 700,
              allTokensUnknownConvention: 0,
            })),
          },
        ],
      });
    });

    renderStats('/stats?tab=trends');
    await screen.findByRole('heading', { name: 'Sessions over time' });

    const user = userEvent.setup();
    const isolator = screen.getByRole('group', { name: 'Isolate series' });
    await user.click(within(isolator).getByRole('button', { name: 'antigravity' }));

    const usageFigure = screen.getByRole('heading', { name: 'Usage over time' }).closest('figure')!;
    expect(usageFigure.querySelectorAll('.chart-legend-chip--dimmed').length).toBeGreaterThan(0);

    const sessionsFigure = screen.getByRole('heading', { name: 'Sessions over time' }).closest('figure')!;
    expect(sessionsFigure.querySelectorAll('.chart-legend-chip').length).toBe(2);
    expect(sessionsFigure.querySelectorAll('.chart-legend-chip--dimmed').length).toBe(0);
    expect(sessionsFigure.querySelector('g[data-series-key="claude-code"]')).not.toBeNull();
    expect(sessionsFigure.querySelector('g[data-series-key="other"]')).not.toBeNull();
  });

  test('b4748ca1: ?chart=area omits SVG stroke/area slivers for zero-only series while preserving Legend and ChartTable', async () => {
    wireSeriesFetch((range, by) => {
      const base = makeSeries({ range, by });
      return jsonResponse({
        ...base,
        series: [
          ...base.series,
          {
            key: 'zero-proj',
            label: 'OZ — zero project',
            unstated: false,
            folded: false,
            points: base.buckets.map((bucket, idx) => ({
              bucket,
              partial: idx === base.buckets.length - 1,
              events: 0,
              errors: 0,
              inputTokens: 0,
              outputTokens: 0,
              allTokens: 0,
              allTokensUnknownConvention: 0,
            })),
          },
        ],
      });
    });

    renderStats('/stats?chart=area');
    await screen.findByRole('heading', { name: 'Usage over time' });

    const usageFigure = screen.getByRole('heading', { name: 'Usage over time' }).closest('figure')!;
    expect(usageFigure.querySelector('[data-series-area="zero-proj"]')).toBeNull();
    expect(usageFigure.querySelector('[data-series-stroke="zero-proj"]')).toBeNull();
    expect(usageFigure.querySelector('g[data-series-key="zero-proj"] .chart-live-indicator')).toBeNull();
    expect(usageFigure.querySelector('[data-series-stroke="claude-code"]')).not.toBeNull();
    expect(usageFigure.querySelector('.chart-legend')?.textContent).toContain('OZ — zero project');
    expect(usageFigure.querySelector('table')?.textContent).toContain('OZ — zero project');
  });
});
