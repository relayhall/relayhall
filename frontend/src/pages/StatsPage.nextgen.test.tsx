// @vitest-environment jsdom
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import {
  SplineAreaChart,
  buildMonotoneSplinePath,
} from '../components/charts/SplineAreaChart';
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

const BUCKETS = [
  '2026-12-01T00:00:00.000Z',
  '2026-12-02T00:00:00.000Z',
  '2026-12-03T00:00:00.000Z',
  '2026-12-04T00:00:00.000Z',
];

const STATS_BODY = {
  success: true,
  windowStart: '2026-11-05T00:00:00.000Z',
  windowDays: 30,
  totals: {
    events: 220,
    sessions: 18,
    sources: 2,
    requests: 205,
    inputTokens: 18_000,
    outputTokens: 6_500,
    totalTokens: 24_500,
    allTokens: 24_500,
    allTokensUnknownConvention: 0,
    cachedReadTokens: 2_000,
    reasoningTokens: 400,
    toolTokens: 120,
    errors: 3,
    shortSessions: 1,
    shortSessionEvents: 2,
  },
  shortSession: { minDurationMs: 60_000, maxEvents: 3 },
  modelMix: [
    {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      events: 150,
      inputTokens: 12_000,
      outputTokens: 4_500,
      totalTokens: 16_500,
      allTokens: 16_500,
    },
  ],
  cost: [{ basis: 'estimated', currency: 'usd', amount: '2.4000', events: 150 }],
  coverage: [
    {
      connectorId: 'conn-1',
      connectorHandle: 'workstation',
      accountId: 'acct-1',
      sourceProduct: 'claude-code',
      adapter: 'otlp',
      adapterVersion: '1.0',
      mechanism: 'push',
      supportLevel: 'tested',
      lastVerified: '2026-11-30',
      policyTier: 0,
      schemaVersion: 'rh.ai.telemetry/1.0',
      lastSeenAt: '2026-12-04T10:00:00.000Z',
      firstSeenAt: '2026-12-01T10:00:00.000Z',
      lastPhase: 'running',
      eventCount: 150,
      sessionCount: 12,
      errorCount: 2,
      state: 'active',
      basis: 'envelope',
    },
  ],
};

const SERIES_BODY = {
  success: true,
  scope: 'account',
  range: '30d',
  by: 'harness',
  grain: 'day',
  from: BUCKETS[0],
  to: BUCKETS[3],
  buckets: BUCKETS,
  series: [
    {
      key: 'claude-code',
      label: 'claude-code',
      unstated: false,
      folded: false,
      points: [
        { bucket: BUCKETS[0], partial: false, events: 40, errors: 1, inputTokens: 3000, outputTokens: 1000, allTokens: 4000, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[1], partial: false, events: 70, errors: 0, inputTokens: 5000, outputTokens: 1500, allTokens: 6500, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[2], partial: false, events: 65, errors: 1, inputTokens: 4500, outputTokens: 1500, allTokens: 6000, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[3], partial: true, events: 45, errors: 1, inputTokens: 3500, outputTokens: 1200, allTokens: 4700, allTokensUnknownConvention: 0 },
      ],
    },
    {
      key: 'antigravity',
      label: 'antigravity',
      unstated: false,
      folded: false,
      points: [
        { bucket: BUCKETS[0], partial: false, events: 10, errors: 0, inputTokens: 800, outputTokens: 200, allTokens: 1000, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[1], partial: false, events: 15, errors: 0, inputTokens: 900, outputTokens: 300, allTokens: 1200, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[2], partial: false, events: 12, errors: 0, inputTokens: 700, outputTokens: 250, allTokens: 950, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[3], partial: true, events: 8, errors: 0, inputTokens: 400, outputTokens: 150, allTokens: 550, allTokensUnknownConvention: 0 },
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
          { bucket: BUCKETS[0], value: 4 },
          { bucket: BUCKETS[1], value: 6 },
          { bucket: BUCKETS[2], value: 5 },
          { bucket: BUCKETS[3], value: 3 },
        ],
      },
    ],
  },
  cost: [
    {
      currency: 'usd',
      basis: 'estimated',
      points: [
        { bucket: BUCKETS[0], partial: false, amount: '0.50', events: 50 },
        { bucket: BUCKETS[1], partial: false, amount: '0.80', events: 85 },
        { bucket: BUCKETS[2], partial: false, amount: '0.70', events: 77 },
        { bucket: BUCKETS[3], partial: true, amount: '0.40', events: 53 },
      ],
    },
  ],
  costSeriesOmitted: 0,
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

function wireFullApis() {
  mockFetch.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.includes('/telemetry/stats/series')) return jsonResponse(SERIES_BODY);
    if (url.includes('/telemetry/stats')) return jsonResponse(STATS_BODY);
    if (url.includes('/telemetry/presence')) return jsonResponse({ success: true, sources: [] });
    throw new Error(`Unexpected URL: ${url}`);
  });
}

beforeEach(() => { mockFetch.mockReset(); });
afterEach(() => { cleanup(); });

describe('StatsPage Next-Gen M1a/M1b/M1c', () => {
  test('buildMonotoneSplinePath builds smooth cubic Bezier curves across points', () => {
    const path = buildMonotoneSplinePath([
      { x: 10, y: 100 },
      { x: 50, y: 40 },
      { x: 90, y: 80 },
      { x: 130, y: 20 },
    ]);
    expect(path.startsWith('M 10.0 100.0 C ')).toBe(true);
    expect(path.match(/ C /g)?.length).toBe(3);
  });

  test('M1a: renders 3 URL-synced tabs with Arrow keyboard nav and 2-col Breakdowns & Health masonry', async () => {
    wireFullApis();
    const { container } = renderStats('/stats');
    await screen.findByRole('heading', { name: 'Usage over time' });

    const overviewTab = screen.getByRole('tab', { name: 'Overview' });
    const trendsTab = screen.getByRole('tab', { name: 'Trends' });
    const breakdownsTab = screen.getByRole('tab', { name: 'Breakdowns & Health' });
    expect(overviewTab).toHaveAttribute('aria-selected', 'true');

    // Keyboard ArrowRight moves to Trends and updates URL
    const user = userEvent.setup();
    overviewTab.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(trendsTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('location-search')).toHaveTextContent('?tab=trends');
    });

    // Click Breakdowns & Health -> shows 2-col masonry breakdown cards + Adapter coverage
    await user.click(breakdownsTab);
    await waitFor(() => {
      expect(breakdownsTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('location-search')).toHaveTextContent('?tab=breakdowns');
    });
    expect(screen.getByRole('heading', { name: 'Usage' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Model mix' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Adapter coverage' })).toBeInTheDocument();
    expect(container.querySelector('.stats-breakdowns-masonry')).not.toBeNull();

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  test('M1a: Overview 2x2 bento tiles support expand-to-full toggle', async () => {
    wireFullApis();
    renderStats('/stats');
    await screen.findByRole('heading', { name: 'Usage over time' });

    const expandBtn = screen.getByRole('button', { name: 'Expand Usage over time' });
    const tile = expandBtn.closest('figure')!;
    expect(tile).not.toHaveClass('stats-bento-tile--expanded');

    const user = userEvent.setup();
    await user.click(expandBtn);
    expect(tile).toHaveClass('stats-bento-tile--expanded');
    expect(screen.getByRole('button', { name: 'Collapse Usage over time' })).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: 'Collapse Usage over time' }));
    expect(tile).not.toHaveClass('stats-bento-tile--expanded');
  });

  test('M1b: Trends tab synchronizes hover crosshair across charts and isolates series', async () => {
    wireFullApis();
    const { container } = renderStats('/stats?tab=trends');
    await screen.findByRole('heading', { name: 'Usage over time' });

    // Hovering bucket 1 in Usage chart updates synchronized crosshair on ALL trend charts
    const usageFigure = screen.getByRole('heading', { name: 'Usage over time' }).closest('figure')!;
    const hitBands = usageFigure.querySelectorAll('.chart-hit-band');
    expect(hitBands.length).toBe(4);
    fireEvent.mouseEnter(hitBands[1]);

    expect(container.querySelectorAll('.chart-crosshair-line').length).toBe(4);
    expect(container.querySelector('.stats-trends-crosshair-status')).toHaveTextContent('Crosshair:');

    // Isolate series 'antigravity' across Trends
    const user = userEvent.setup();
    const isolator = screen.getByRole('group', { name: 'Isolate series' });
    await user.click(isolator.querySelectorAll('button')[2]);
    expect(usageFigure.querySelector('g[data-series-key="antigravity"]')).not.toBeNull();
    expect(usageFigure.querySelector('g[data-series-key="claude-code"]')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'All series' }));
    expect(usageFigure.querySelector('g[data-series-key="claude-code"]')).not.toBeNull();

    // Line / Stacked Area toggle syncs ?chart=area
    await user.click(screen.getByRole('button', { name: 'Stacked Area' }));
    await waitFor(() => {
      expect(screen.getByTestId('location-search')).toHaveTextContent('chart=area');
    });
  });

  test('M1c: renders pulsing live-bucket indicator on partial buckets and shimmer skeleton while loading', async () => {
    // Pending fetch keeps skeleton visible initially
    let resolveStats!: (r: Response) => void;
    mockFetch.mockImplementation((input: string) => {
      const url = String(input);
      if (url.includes('/telemetry/stats/series')) return Promise.resolve(jsonResponse(SERIES_BODY));
      if (url.includes('/telemetry/presence')) return Promise.resolve(jsonResponse({ success: true, sources: [] }));
      if (url.includes('/telemetry/stats')) return new Promise<Response>((res) => { resolveStats = res; });
      return Promise.resolve(jsonResponse({ success: true, audience: 'own' }));
    });

    const { container } = renderStats('/stats');
    expect(screen.getByRole('status', { name: 'Loading telemetry stats' })).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelectorAll('.stats-skeleton-card').length).toBe(4);

    resolveStats(jsonResponse(STATS_BODY));
    await screen.findByRole('heading', { name: 'Usage over time' });
    expect(container.querySelectorAll('[data-live-bucket="2026-12-04T00:00:00.000Z"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.chart-live-pulse-ring').length).toBeGreaterThan(0);
  });

  test('S5a: keyboard crosshair navigates buckets via Arrow/Home/End/Escape with same readout as mouse', async () => {
    wireFullApis();
    const { container } = renderStats('/stats?tab=trends');
    await screen.findByRole('heading', { name: 'Usage over time' });

    const usageFigure = screen.getByRole('heading', { name: 'Usage over time' }).closest('figure')!;
    const hitBands = usageFigure.querySelectorAll('.chart-hit-band');
    fireEvent.mouseEnter(hitBands[1]);
    const mouseTooltipText = usageFigure.querySelector('.chart-tooltip')?.textContent ?? '';
    const mouseLineX = usageFigure.querySelector('.chart-crosshair-line')?.getAttribute('x1');
    fireEvent.mouseLeave(usageFigure.querySelector('.chart-canvas-focus')!);

    const canvas = usageFigure.querySelector('.chart-canvas-focus') as HTMLElement;
    expect(canvas).toHaveAttribute('tabindex', '0');
    fireEvent.focus(canvas);
    expect(usageFigure.querySelector('.chart-crosshair-line')).not.toBeNull();

    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    expect(usageFigure.querySelector('.chart-crosshair-line')?.getAttribute('x1')).toBe(mouseLineX);
    expect(usageFigure.querySelector('.chart-tooltip')?.textContent).toBe(mouseTooltipText);
    expect(container.querySelectorAll('.chart-crosshair-line').length).toBe(4);
    expect(container.querySelector('.stats-trends-crosshair-status')).toHaveTextContent('Crosshair:');

    fireEvent.keyDown(canvas, { key: 'End' });
    expect(usageFigure.querySelector('.chart-tooltip')?.textContent).toContain('(in progress)');

    fireEvent.keyDown(canvas, { key: 'Home' });
    expect(usageFigure.querySelector('.chart-tooltip')?.textContent).not.toContain('(in progress)');

    fireEvent.keyDown(canvas, { key: 'Escape' });
    expect(usageFigure.querySelector('.chart-crosshair-line')).toBeNull();
  });

  test('S5a: buildMonotoneSplinePath never overshoots extrema and stacked area avoids inverted slivers', () => {
    const extractCubicControlYs = (d: string): number[] => {
      const ys: number[] = [];
      const matches = d.matchAll(/C\s+[-0-9.]+\s+([-0-9.]+),\s+[-0-9.]+\s+([-0-9.]+),\s+[-0-9.]+\s+([-0-9.]+)/g);
      for (const m of matches) {
        ys.push(Number(m[1]), Number(m[2]), Number(m[3]));
      }
      return ys;
    };

    const stepPath = buildMonotoneSplinePath([
      { x: 10, y: 100 },
      { x: 50, y: 100 },
      { x: 90, y: 10 },
      { x: 130, y: 10 },
    ]);
    for (const y of extractCubicControlYs(stepPath)) {
      expect(y).toBeGreaterThanOrEqual(10);
      expect(y).toBeLessThanOrEqual(100);
    }

    const spikePath = buildMonotoneSplinePath([
      { x: 10, y: 100 },
      { x: 50, y: 10 },
      { x: 90, y: 10 },
      { x: 130, y: 100 },
    ]);
    for (const y of extractCubicControlYs(spikePath)) {
      expect(y).toBeGreaterThanOrEqual(10);
      expect(y).toBeLessThanOrEqual(100);
    }

    // Steep base slope [0, 50, 100] with upper series [50, 0, 0]: zero inverted sliver anywhere.
    const { container } = render(
      <SplineAreaChart
        buckets={['2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z']}
        grain="day"
        mode="area"
        ariaLabel="Stacked test"
        series={[
          { key: 'a', label: 'A', color: 'var(--chart-series-1)', values: [0, 50, 100] },
          { key: 'b', label: 'B', color: 'var(--chart-series-2)', values: [50, 0, 0] },
        ]}
      />,
    );
    const bandAD = container.querySelector('path[data-series-area="a"]')?.getAttribute('d') ?? '';
    const bandBD = container.querySelector('path[data-series-area="b"]')?.getAttribute('d') ?? '';
    const [bTopPart, bLowerPart] = bandBD.split(/\s+L\s+/);
    expect(bTopPart).toBeTruthy();
    expect(bLowerPart).toBeTruthy();
    // Band B's top segments must never go below (higher SVG y) Band A's upper curve.
    const aYs = extractCubicControlYs(bandAD.split(/\s+L\s+/)[0] ?? '');
    const bTopYs = extractCubicControlYs(bTopPart);
    expect(bTopYs.length).toBe(aYs.length);
    for (let i = 0; i < bTopYs.length; i += 1) {
      expect(bTopYs[i]).toBeLessThanOrEqual(aYs[i]);
    }
    // Where B is 0 on both endpoints (segment 1->2), B's lower edge reverses A's upper curve with exact matching coords.
    const aSegs = [...(bandAD.split(/\s+L\s+/)[0] ?? '').matchAll(/C\s+([-0-9.]+\s+[-0-9.]+),\s+([-0-9.]+\s+[-0-9.]+),\s+([-0-9.]+\s+[-0-9.]+)/g)];
    expect(bLowerPart).toContain(aSegs[1][2]);
    expect(bLowerPart).toContain(aSegs[1][1]);
  });

  test('S5a: charts.css disables stroke and pulse animations under prefers-reduced-motion', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const css = readFileSync(join(__dirname, '../components/charts/charts.css'), 'utf8');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.chart-spline-stroke[\s\S]*animation:\s*none/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.chart-live-pulse-ring[\s\S]*animation:\s*none/);
  });

  test('b4748ca1: stacked area skips SVG paths, crosshair dots, and live pulse on zero-value series without dropping legend, tooltip, or isolation', async () => {
    const stackedBuckets = [
      '2026-12-01T00:00:00.000Z',
      '2026-12-02T00:00:00.000Z',
      '2026-12-03T00:00:00.000Z',
      '2026-12-04T00:00:00.000Z',
    ];
    const partials = [false, false, false, true];
    const multiSeries = [
      { key: 'relayhall', label: 'RelayHall', color: 'var(--chart-series-1)', values: [100, 110, 105, 100], partialFlags: partials },
      { key: 'cink', label: 'cink.uk', color: 'var(--chart-series-2)', values: [40, 46, 40, 40], partialFlags: partials },
      { key: 'oz', label: 'OZ — migracja RelayHall', color: 'var(--chart-series-3)', values: [0, 0, 0, 0], partialFlags: partials },
      { key: 'no-proj', label: 'No project', color: 'var(--chart-series-4)', values: [140, 150, 148, 140], partialFlags: partials },
      { key: '__other__', label: 'other', color: 'var(--chart-series-other)', values: [0, 0, 0, 0], partialFlags: partials },
    ];

    const { container, rerender } = render(
      <SplineAreaChart
        buckets={stackedBuckets}
        grain="day"
        mode="area"
        ariaLabel="Multi-project stacked work"
        series={multiSeries}
      />,
    );

    // Zero-only series emit zero SVG paths, dots, or live indicators in stacked non-isolated mode.
    expect(container.querySelector('[data-series-area="oz"]')).toBeNull();
    expect(container.querySelector('[data-series-stroke="oz"]')).toBeNull();
    expect(container.querySelector('[data-series-area="__other__"]')).toBeNull();
    expect(container.querySelector('[data-series-stroke="__other__"]')).toBeNull();
    expect(container.querySelector('g[data-series-key="oz"] .chart-live-indicator')).toBeNull();
    expect(container.querySelector('g[data-series-key="__other__"] .chart-live-indicator')).toBeNull();

    // Active series retain area, stroke, and live indicators.
    for (const activeKey of ['relayhall', 'cink', 'no-proj']) {
      expect(container.querySelector(`[data-series-area="${activeKey}"]`)).not.toBeNull();
      expect(container.querySelector(`[data-series-stroke="${activeKey}"]`)).not.toBeNull();
      expect(container.querySelector(`g[data-series-key="${activeKey}"] .chart-live-indicator`)).not.toBeNull();
    }

    // Hover crosshair draws dots ONLY for the 3 active series, while tooltip keeps all 5.
    const hitBands = container.querySelectorAll('.chart-hit-band');
    fireEvent.mouseEnter(hitBands[1]);
    const dots = [...container.querySelectorAll('.chart-crosshair-dot')];
    expect(dots).toHaveLength(3);
    expect(dots.map((d) => d.getAttribute('fill'))).toEqual([
      'var(--chart-series-1)',
      'var(--chart-series-2)',
      'var(--chart-series-4)',
    ]);
    const tooltipText = container.querySelector('.chart-tooltip')?.textContent ?? '';
    expect(tooltipText).toContain('OZ — migracja RelayHall');
    expect(tooltipText).toContain('other');

    // All 5 legend items remain interactive; isolating OZ draws its 0 baseline + crosshair dot + live dot.
    const legendButtons = [...container.querySelectorAll('.chart-legend button')];
    expect(legendButtons).toHaveLength(5);
    const ozBtn = legendButtons.find((btn) => btn.textContent?.includes('OZ — migracja RelayHall'))!;
    fireEvent.click(ozBtn);
    expect(ozBtn).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelector('[data-series-stroke="oz"]')).not.toBeNull();
    expect(container.querySelector('g[data-series-key="oz"] .chart-live-indicator')).not.toBeNull();
    fireEvent.mouseEnter(container.querySelectorAll('.chart-hit-band')[1]);
    expect(container.querySelectorAll('.chart-crosshair-dot')).toHaveLength(1);
    fireEvent.click(ozBtn); // un-isolate

    // Unstacked line mode still draws zero series normally.
    rerender(
      <SplineAreaChart
        buckets={stackedBuckets}
        grain="day"
        mode="line"
        ariaLabel="Multi-project line work"
        series={multiSeries}
      />,
    );
    expect(container.querySelector('[data-series-stroke="oz"]')).not.toBeNull();
    expect(container.querySelector('[data-series-stroke="__other__"]')).not.toBeNull();
    fireEvent.mouseEnter(container.querySelectorAll('.chart-hit-band')[1]);
    expect(container.querySelectorAll('.chart-crosshair-dot')).toHaveLength(5);

    // Partially active stacked series splits stroke around zero-thickness interior stretch [0, 50, 0, 0, 40].
    rerender(
      <SplineAreaChart
        buckets={[...stackedBuckets, '2026-12-05T00:00:00.000Z']}
        grain="day"
        mode="area"
        ariaLabel="Partially active stroke split"
        series={[
          { key: 'base', label: 'Base', color: 'var(--chart-series-1)', values: [10, 20, 30, 40, 50] },
          { key: 'partial-top', label: 'Partial Top', color: 'var(--chart-series-2)', values: [0, 50, 0, 0, 40] },
        ]}
      />,
    );
    expect(container.querySelectorAll('[data-series-stroke="partial-top"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-series-area="partial-top"]')).toHaveLength(1);
    fireEvent.mouseEnter(container.querySelectorAll('.chart-hit-band')[2]); // bucket 2 has partial-top = 0
    expect(container.querySelectorAll('.chart-crosshair-dot')).toHaveLength(1);
  });
});
