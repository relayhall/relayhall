// @vitest-environment jsdom
/**
 * Card ab8f78e9 (owner ruling E91) — the per-session MCP ACTION LOG in the
 * expanded timeline of an `mcp` session on the Agent sessions page.
 *
 * WHAT IT MEASURES
 *
 *   1. An `mcp` session's opened timeline lists its tool calls — tool, the
 *      target it named, the outcome in words (the closed error code's label),
 *      the duration and a `<time>` — under "MCP tool calls".
 *   2. The page says plainly that REST and CLI calls are not shown and that
 *      arguments are never recorded, and it has an honest empty state.
 *   3. A session of any other product has no action-log section at all, and
 *      a detail from a server without the field renders the empty state
 *      rather than failing.
 *   4. The log is read from the session's own point read: no other route is
 *      asked for it.
 *   5. axe-core over the real tree, with the log open, finds nothing.
 */
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import { MCP_ACTION_ERROR_LABELS, describeActionOutcome, type TelemetrySessionRow, type TelemetryPresenceRow } from '../utils/telemetryProjection';
import { SessionsPage } from './SessionsPage';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

const MCP_REF = 'rhp_abcdefghijklmnopqrstuvwxy0';
const CC_REF = 'rhp_0123456789abcdefghijklmno';
const TASK = '55555555-5555-4555-8555-555555555555';

const SOURCE = {
  connectorId: 'conn-1', connectorHandle: 'workstation', connectorDisplayName: 'Workstation Claude', accountId: 'acct-1',
  sourceProduct: 'mcp', adapter: 'relayhall-mcp', adapterVersion: null, mechanism: 'push', supportLevel: 'tested',
  lastVerified: null, policyTier: 0, schemaVersion: 'rh.ai.telemetry/1.0',
  lastSeenAt: '2026-09-05T10:00:00.000Z', firstSeenAt: '2026-09-05T09:00:00.000Z',
  lastPhase: 'running', eventCount: 6, sessionCount: 2, errorCount: 0,
  state: 'active' as const, basis: 'envelope' as const, connectorFrame: null,
};

const BASE_SESSION = {
  connectorId: 'conn-1', connectorHandle: 'workstation', connectorDisplayName: 'Workstation Claude',
  state: 'active' as const, startedAt: '2026-09-05T09:00:00.000Z', lastSeenAt: '2026-09-05T10:00:00.000Z',
  lastPhase: 'running', eventCount: 6, errorCount: 0, models: [],
  inputTokens: 0, outputTokens: 0, totalTokens: 0, requests: 0,
};
const MCP_SESSION = { ...BASE_SESSION, sessionRef: MCP_REF, sourceProduct: 'mcp' };
const CC_SESSION = { ...BASE_SESSION, sessionRef: CC_REF, sourceProduct: 'claude-code' };

const EVENT = {
  eventId: 'e1', observedAt: '2026-09-05T10:00:00.000Z', occurredAt: null, kind: 'session', phase: 'running',
  modelProvider: null, modelResolved: null, operation: null, outcomeStatus: null, errorType: null,
  durationMs: null, inputTokens: null, outputTokens: null, contextUtilization: null,
};

const ACTIONS = [
  { observedAt: '2026-09-05T10:00:05.000Z', toolName: 'relayhall_task_get', targetType: 'task', targetId: TASK,
    outcome: 'error', errorCode: 'not_found', durationMs: 14 },
  { observedAt: '2026-09-05T10:00:01.000Z', toolName: 'relayhall_principal_whoami', targetType: null, targetId: null,
    outcome: 'ok', errorCode: null, durationMs: 3 },
];

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

function wire(
  detailFor: (ref: string) => Record<string, unknown>,
  sessions: TelemetrySessionRow[] = [MCP_SESSION, CC_SESSION],
  sources: TelemetryPresenceRow[] = [SOURCE],
) {
  mockFetch.mockImplementation(async (url: string) => {
    const path = String(url);
    if (path.includes('/telemetry/presence')) return jsonResponse({ success: true, sources });
    if (path.includes('/connectors/device-inventory')) return jsonResponse({ success: true, items: [] });
    for (const ref of [MCP_REF, CC_REF]) {
      if (path.includes(`/telemetry/sessions/${ref}`)) return jsonResponse({ success: true, ...detailFor(ref) });
    }
    if (path.includes('/telemetry/sessions')) {
      return jsonResponse({
        success: true, sessions, hiddenCount: 0, shortCount: 0, total: sessions.length,
        offset: 0, nextOffset: null, shortSession: { maxEvents: 3, minDurationMs: 120_000 },
      });
    }
    throw new Error(`unexpected fetch: ${path}`);
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/sessions']}><SessionsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

async function open(ref: string): Promise<void> {
  await screen.findByRole('heading', { name: 'Sessions' });
  const button = screen.getAllByRole('button', { expanded: false })
    .find((candidate) => candidate.textContent?.startsWith(ref.slice(0, 14)));
  expect(button).toBeDefined();
  await userEvent.click(button!);
}

async function axeViolations(container: HTMLElement): Promise<string[]> {
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  return results.violations.map((v) => `${v.id}: ${v.nodes.length} node(s)`);
}

beforeEach(() => { mockFetch.mockReset(); });
afterEach(() => { cleanup(); });

describe('SessionsPage — the MCP action log (ab8f78e9)', () => {
  test('board-only activity leaves legacy zero token columns unavailable', async () => {
    wire(() => ({ session: MCP_SESSION, events: [EVENT], truncated: false }));
    renderPage();
    const marker = await screen.findByText(/board calls only/i);
    const row = within(marker.closest('tr')!);
    expect(row.getAllByText('Not reported')).toHaveLength(2);
    expect(row.queryByRole('cell', { name: '0' })).not.toBeInTheDocument();
  });

  test('native measured zero stays visible alongside unavailable MCP and partial channel usage', async () => {
    const measured = {
      inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: null,
      reasoningTokens: 0, toolTokens: null, totalTokens: 0, allTokens: 0, allTokensUnknownConvention: 0,
      modelCallDurationMs: 7, tokenEvents: 1, observedEvents: 6, models: ['fixture-model'],
      requestedModels: ['fixture-requested'],
    };
    const unavailable = {
      ...measured, tokenEvents: 0, inputTokens: null, outputTokens: null, cachedReadTokens: null,
      reasoningTokens: null, totalTokens: null, allTokens: null, allTokensUnknownConvention: null,
      modelCallDurationMs: null, models: [], requestedModels: [],
    };
    const mcp = { ...MCP_SESSION, reportedUsage: unavailable };
    const native = { ...CC_SESSION, reportedUsage: measured };
    wire((ref) => ({
      session: ref === CC_REF ? native : mcp, events: [{ ...EVENT, modelRequested: 'fixture-requested-event', inputTokens: 0 }],
      truncated: false,
    }), [mcp, native], [
      { ...SOURCE, reportedUsage: unavailable },
      { ...SOURCE, sourceProduct: 'claude-code', reportedUsage: measured },
    ]);
    renderPage();
    const model = await screen.findByText('fixture-model');
    const row = within(model.closest('tr')!);
    expect(row.getAllByRole('cell', { name: /^0 Reported subtotal(?: 1 of 6 events reported tokens)?$/ })).toHaveLength(2);
    expect(row.getByText('1 of 6 events reported tokens')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /workstation claude/i }));
    const source = screen.getByRole('region', { name: /claude code reported usage/i });
    expect(within(source).getByText('fixture-model', { exact: false })).toBeInTheDocument();
    expect(within(source).getByText('Cache read tokens')).toBeInTheDocument();
    expect(within(source).getByText('Cache read tokens').nextElementSibling).toHaveTextContent('0');
    expect(within(source).getByText('7 ms')).toBeInTheDocument();
    const mcpSource = screen.getByRole('region', { name: /mcp calls reported usage/i });
    expect(within(mcpSource).getByText(/check the native runtime reporter/i)).toBeInTheDocument();
    expect(within(mcpSource).queryByText('Cache read tokens')).not.toBeInTheDocument();

    await open(CC_REF);
    const point = await screen.findByRole('region', { name: 'Session reported usage' });
    expect(within(point).getByText('fixture-requested', { exact: false })).toBeInTheDocument();
    const timeline = screen.getByRole('region', { name: 'Session event timeline' });
    expect(within(timeline).getByText('fixture-requested-event (requested)')).toBeInTheDocument();
    expect(within(timeline).getByRole('columnheader', { name: 'Event duration' })).toBeInTheDocument();
  });

  test('unknown cache convention with zero fallback is withheld at event, session and channel', async () => {
    const usage = {
      inputTokens: 0, outputTokens: 0, cachedReadTokens: 15, cachedWriteTokens: null,
      reasoningTokens: null, toolTokens: null, totalTokens: 0, allTokens: 0,
      allTokensUnknownConvention: 0, allTokensUnknownConventionEvents: 1,
      modelCallDurationMs: null, tokenEvents: 7, completeBaseTokenEvents: 7, observedEvents: 7,
      models: ['fixture-model-unknown'], requestedModels: [], modelsTruncated: true,
    };
    const session = { ...CC_SESSION, allTokens: 0, reportedUsage: usage };
    wire(() => ({
      session, events: [{ ...EVENT, inputTokens: 0, outputTokens: 0, cachedReadTokens: 15,
        totalTokens: 0, allTokens: 0, allTokensUnknownConvention: 0, allTokensConventionUnknown: true }],
      truncated: false,
    }), [session], [{ ...SOURCE, sourceProduct: 'claude-code', reportedUsage: usage }]);
    renderPage();
    const model = await screen.findByText('fixture-model-unknown');
    const row = within(model.closest('tr')!);
    expect(row.getByText('Counting convention unknown')).toBeInTheDocument();
    expect(row.getByText(/Activity lists 6 events/)).toBeInTheDocument();
    expect(row.getByText('Additional model labels omitted')).toBeInTheDocument();
    const tile = screen.getByRole('button', { name: /workstation claude/i });
    expect(tile).toHaveTextContent('All tokens unavailable');
    await userEvent.click(tile);
    const source = within(screen.getByRole('region', { name: /claude code reported usage/i }));
    expect(source.getByText('Cache read tokens').nextElementSibling).toHaveTextContent('15');
    expect(source.getByText('All tokens').nextElementSibling).toHaveTextContent('Counting convention unknown');
    expect(source.getByText('Additional model labels omitted.')).toBeInTheDocument();
    await open(CC_REF);
    const timeline = within(await screen.findByRole('region', { name: 'Session event timeline' }));
    expect(timeline.getByText('15')).toBeInTheDocument();
    expect(timeline.getByText('Counting convention unknown')).toBeInTheDocument();
  });

  test('an mcp session lists its tool calls: tool, target, outcome in words, duration and time', async () => {
    wire((ref) => ({ session: ref === MCP_REF ? MCP_SESSION : CC_SESSION, events: [EVENT], truncated: false,
      actions: ref === MCP_REF ? ACTIONS : [], actionsTruncated: false }));
    renderPage();
    await open(MCP_REF);
    const section = await screen.findByRole('region', { name: /MCP tool calls in session/ });
    expect(within(section).getByRole('heading', { name: 'MCP tool calls' })).toBeInTheDocument();
    const rows = within(section).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('relayhall_task_get')).toBeInTheDocument();
    expect(within(rows[0]).getByText(TASK)).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent('task');
    expect(within(rows[0]).getByText('Error: Not found')).toBeInTheDocument();
    expect(within(rows[0]).getByText('14 ms')).toBeInTheDocument();
    expect(rows[0].querySelector('time')?.getAttribute('dateTime')).toBe(ACTIONS[0].observedAt);
    expect(within(rows[1]).getByText('relayhall_principal_whoami')).toBeInTheDocument();
    expect(within(rows[1]).getByText('OK')).toBeInTheDocument();
    // No target named: a dash, never an invented one.
    expect(within(rows[1]).getAllByRole('cell')[2]).toHaveTextContent(/^—$/);
    expect(within(section).getByText(/calls made over the REST API or the CLI are not shown here/)).toBeInTheDocument();
    expect(within(section).getByText(/Tool arguments are never recorded/)).toBeInTheDocument();
  });

  test('an empty log says so honestly, and a detail without the field is read as empty', async () => {
    wire((ref) => ({ session: ref === MCP_REF ? MCP_SESSION : CC_SESSION, events: [EVENT], truncated: false }));
    renderPage();
    await open(MCP_REF);
    const section = await screen.findByRole('region', { name: /MCP tool calls in session/ });
    expect(within(section).getByText(/No MCP tool calls are recorded for this session/)).toBeInTheDocument();
    expect(within(section).queryByRole('table')).not.toBeInTheDocument();
    expect(within(section).getByText(/REST API or the CLI are not shown here/)).toBeInTheDocument();
  });

  test('a session of another product has no action-log section', async () => {
    wire((ref) => ({ session: ref === MCP_REF ? MCP_SESSION : CC_SESSION, events: [EVENT], truncated: false,
      actions: [], actionsTruncated: false }));
    renderPage();
    await open(CC_REF);
    expect(await screen.findByText('session')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /MCP tool calls/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/REST API or the CLI/)).not.toBeInTheDocument();
  });

  test('a cut log says so, and the log comes from the session point read alone', async () => {
    wire((ref) => ({ session: ref === MCP_REF ? MCP_SESSION : CC_SESSION, events: [EVENT], truncated: false,
      actions: ACTIONS, actionsTruncated: true }));
    renderPage();
    await open(MCP_REF);
    await screen.findByRole('region', { name: /MCP tool calls in session/ });
    expect(screen.getByText(/Showing the most recent tool calls only/)).toBeInTheDocument();
    const urls = mockFetch.mock.calls.map((args) => String(args[0]));
    expect(urls.filter((url) => url.includes(`/telemetry/sessions/${MCP_REF}`)).length).toBeGreaterThan(0);
    expect(urls.every((url) => /\/telemetry\/(presence|sessions)|\/connectors\/device-inventory/.test(url))).toBe(true);
  });

  test('every closed error code has words, and an unknown code is shown as itself', () => {
    for (const code of ['tool_refused', 'bad_request', 'unauthenticated', 'forbidden', 'not_found', 'conflict',
      'rate_limited', 'rejected', 'unavailable', 'server_error', 'internal']) {
      expect(MCP_ACTION_ERROR_LABELS[code]).toEqual(expect.any(String));
      expect(describeActionOutcome({ outcome: 'error', errorCode: code })).toBe(`Error: ${MCP_ACTION_ERROR_LABELS[code]}`);
    }
    expect(describeActionOutcome({ outcome: 'ok', errorCode: null })).toBe('OK');
    expect(describeActionOutcome({ outcome: 'error', errorCode: 'new_code' })).toBe('Error: new_code');
  });

  test('axe finds nothing with the action log open', async () => {
    wire((ref) => ({ session: ref === MCP_REF ? MCP_SESSION : CC_SESSION, events: [EVENT], truncated: false,
      actions: ACTIONS, actionsTruncated: false }));
    const { container } = renderPage();
    await open(MCP_REF);
    await screen.findByRole('region', { name: /MCP tool calls in session/ });
    expect(await axeViolations(container)).toEqual([]);
  });

  test('traces native subsets, model/effort, dual timings, unavailable marks, and MCP-only control across inline, expanded table dialog, and session detail', async () => {
    const CODEX_REF = 'rhp_tracecodex000000000000000';
    const codexUsage = {
      inputTokens: 1000, outputTokens: 300, cachedReadTokens: 400, cachedWriteTokens: null,
      reasoningTokens: 120, toolTokens: null, totalTokens: 1300, allTokens: 1300,
      allTokensUnknownConvention: 0, allTokensUnknownConventionEvents: 0,
      modelCallDurationMs: 1450, tokenEvents: 1, completeBaseTokenEvents: 1, observedEvents: 2,
      models: ['gpt-5-codex'], requestedModels: [],
    };
    const mcpUnavailable = {
      inputTokens: null, outputTokens: null, cachedReadTokens: null, cachedWriteTokens: null,
      reasoningTokens: null, toolTokens: null, totalTokens: null, allTokens: null,
      allTokensUnknownConvention: null, allTokensUnknownConventionEvents: 0,
      modelCallDurationMs: null, tokenEvents: 0, completeBaseTokenEvents: 0, observedEvents: 2,
      models: [], requestedModels: [],
    };
    const codexSession: TelemetrySessionRow = {
      ...BASE_SESSION,
      sessionRef: CODEX_REF,
      sourceProduct: 'codex',
      startedAt: '2026-09-05T09:00:00.000Z',
      lastSeenAt: '2026-09-05T09:14:00.000Z',
      eventCount: 2,
      models: ['gpt-5-codex'],
      efforts: ['high'],
      inputTokens: 1000,
      outputTokens: 300,
      totalTokens: 1300,
      allTokens: 1300,
      allTokensUnknownConvention: 0,
      reportedUsage: codexUsage,
    };
    const mcpControl: TelemetrySessionRow = {
      ...MCP_SESSION,
      startedAt: '2026-09-05T09:05:00.000Z',
      lastSeenAt: '2026-09-05T09:09:00.000Z',
      eventCount: 2,
      efforts: [],
      reportedUsage: mcpUnavailable,
    };
    const codexEvents = [
      {
        ...EVENT,
        eventId: 'e-end',
        observedAt: '2026-09-05T09:14:00.000Z',
        kind: 'session',
        phase: 'completed',
        modelProvider: 'openai',
        modelResolved: 'gpt-5-codex',
        reasoningEffort: null,
        durationMs: null,
        inputTokens: null,
        outputTokens: null,
        cachedReadTokens: null,
        cachedWriteTokens: null,
        reasoningTokens: null,
        toolTokens: null,
        totalTokens: null,
        allTokens: null,
      },
      {
        ...EVENT,
        eventId: 'e-call',
        observedAt: '2026-09-05T09:00:00.000Z',
        kind: 'model_call',
        phase: 'running',
        modelProvider: 'openai',
        modelResolved: 'gpt-5-codex',
        reasoningEffort: 'high',
        outcomeStatus: 'ok',
        durationMs: 1450,
        inputTokens: 1000,
        outputTokens: 300,
        cachedReadTokens: 400,
        cachedWriteTokens: null,
        reasoningTokens: 120,
        toolTokens: null,
        totalTokens: 1300,
        allTokens: 1300,
      },
    ];

    mockFetch.mockImplementation(async (url: string) => {
      const path = String(url);
      if (path.includes('/telemetry/presence')) {
        return jsonResponse({
          success: true,
          sources: [
            { ...SOURCE, sourceProduct: 'codex', eventCount: 2, sessionCount: 1, reportedUsage: codexUsage },
            { ...SOURCE, sourceProduct: 'mcp', eventCount: 2, sessionCount: 1, reportedUsage: mcpUnavailable },
          ],
        });
      }
      if (path.includes('/connectors/device-inventory')) return jsonResponse({ success: true, items: [] });
      if (path.includes(`/telemetry/sessions/${CODEX_REF}`)) {
        return jsonResponse({ success: true, session: codexSession, events: codexEvents, truncated: false, actions: [], actionsTruncated: false });
      }
      if (path.includes(`/telemetry/sessions/${MCP_REF}`)) {
        return jsonResponse({ success: true, session: mcpControl, events: [{ ...EVENT, phase: 'completed' }], truncated: false, actions: ACTIONS, actionsTruncated: false });
      }
      if (path.includes('/telemetry/sessions')) {
        return jsonResponse({
          success: true,
          sessions: [codexSession, mcpControl],
          hiddenCount: 0,
          shortCount: 0,
          total: 2,
          offset: 0,
          nextOffset: null,
          shortSession: { maxEvents: 3, minDurationMs: 120_000 },
        });
      }
      throw new Error(`unexpected fetch: ${path}`);
    });

    const user = userEvent.setup();
    renderPage();

    // 1. Inline ScrollTable mode
    const inlineRegion = await screen.findByRole('region', { name: 'Reported agent sessions (table)' });
    const codexCellModel = await within(inlineRegion).findByText('gpt-5-codex');
    const codexRow = within(codexCellModel.closest('tr')!);
    expect(codexRow.getByText('14 min')).toBeInTheDocument();
    expect(codexRow.getByText('high')).toBeInTheDocument();
    expect(codexRow.getAllByRole('cell', { name: /1,300 Reported subtotal/ })).toHaveLength(2);
    expect(codexRow.getByText('1 of 2 events reported tokens')).toBeInTheDocument();

    const mcpMarker = within(inlineRegion).getByText(/board calls only/i);
    const mcpRow = within(mcpMarker.closest('tr')!);
    expect(mcpRow.getByText('4 min')).toBeInTheDocument();
    expect(mcpRow.getAllByText('Not reported')).toHaveLength(2);

    // 2. Expanded session detail (codex native + MCP control)
    const codexBtn = codexRow.getByRole('button', { expanded: false });
    await user.click(codexBtn);
    const usagePanel = await screen.findByRole('region', { name: 'Session reported usage' });
    expect(within(usagePanel).getByText('Input tokens').nextElementSibling).toHaveTextContent('1,000');
    expect(within(usagePanel).getByText('Output tokens').nextElementSibling).toHaveTextContent('300');
    expect(within(usagePanel).getByText('Cache read tokens').nextElementSibling).toHaveTextContent('400');
    expect(within(usagePanel).getByText('Cache write tokens').nextElementSibling).toHaveTextContent('Not reported');
    expect(within(usagePanel).getByText('Reasoning tokens').nextElementSibling).toHaveTextContent('120');
    expect(within(usagePanel).getByText('Tool tokens').nextElementSibling).toHaveTextContent('Not reported');
    expect(within(usagePanel).getByText('Input + output').nextElementSibling).toHaveTextContent('1,300');
    expect(within(usagePanel).getByText('All tokens').nextElementSibling).toHaveTextContent('1,300');
    expect(within(usagePanel).getByText('Reported model-call time').nextElementSibling).toHaveTextContent('1,450 ms');

    const timeline = within(screen.getByRole('region', { name: 'Session event timeline' }));
    const timelineRows = timeline.getAllByRole('row').slice(1);
    expect(timelineRows).toHaveLength(2);
    expect(within(timelineRows[0]).getByText('session')).toBeInTheDocument();
    expect(within(timelineRows[0]).getAllByText('Not reported')).toHaveLength(8);
    expect(within(timelineRows[1]).getByText('model_call')).toBeInTheDocument();
    expect(within(timelineRows[1]).getByText('1,450 ms')).toBeInTheDocument();
    expect(within(timelineRows[1]).getByText('400')).toBeInTheDocument();
    expect(within(timelineRows[1]).getByText('120')).toBeInTheDocument();
    expect(within(timelineRows[1]).getByText('high')).toBeInTheDocument();

    const mcpBtn = mcpRow.getByRole('button', { expanded: false });
    await user.click(mcpBtn);
    await screen.findByRole('region', { name: /MCP tool calls in session/ });

    // 3. Expanded full-screen ScrollTable dialog mode preserves live rows and expanded details
    await user.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reported agent sessions' });
    expect(within(dialog).getAllByText('gpt-5-codex').length).toBeGreaterThanOrEqual(2);
    expect(within(dialog).getAllByText('1,450 ms')).toHaveLength(2);
    expect(within(dialog).getByText(/board calls only/i)).toBeInTheDocument();
    expect(within(dialog).getByRole('region', { name: /MCP tool calls in session/ })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('Track 12D: formats long model-call durations with ms tooltip and renders Reported models as scannable pills', async () => {
    const LONG_REF = 'rhp_longdur00000000000000000';
    const longUsage = {
      inputTokens: 120_000, outputTokens: 15_000, cachedReadTokens: 45_000, cachedWriteTokens: null,
      reasoningTokens: 3_200, toolTokens: null, totalTokens: 135_000, allTokens: 135_000,
      allTokensUnknownConvention: 0, allTokensUnknownConventionEvents: 0,
      modelCallDurationMs: 14_476_658, tokenEvents: 3, completeBaseTokenEvents: 3, observedEvents: 3,
      models: ['claude-sonnet-4-6', 'claude-opus-4-6'], requestedModels: ['claude-sonnet-4'],
    };
    const longSession: TelemetrySessionRow = {
      ...BASE_SESSION,
      sessionRef: LONG_REF,
      sourceProduct: 'claude-code',
      eventCount: 3,
      models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
      efforts: ['high'],
      inputTokens: 120_000,
      outputTokens: 15_000,
      totalTokens: 135_000,
      allTokens: 135_000,
      allTokensUnknownConvention: 0,
      reportedUsage: longUsage,
    };

    mockFetch.mockImplementation(async (url: string) => {
      const path = String(url);
      if (path.includes('/telemetry/presence')) {
        return jsonResponse({ success: true, sources: [{ ...SOURCE, sourceProduct: 'claude-code', eventCount: 3, sessionCount: 1, reportedUsage: longUsage }] });
      }
      if (path.includes('/connectors/device-inventory')) return jsonResponse({ success: true, items: [] });
      if (path.includes(`/telemetry/sessions/${LONG_REF}`)) {
        return jsonResponse({ success: true, session: longSession, events: [{ ...EVENT, durationMs: 14_476_658 }], truncated: false, actions: [], actionsTruncated: false });
      }
      if (path.includes('/telemetry/sessions')) {
        return jsonResponse({ success: true, sessions: [longSession], hiddenCount: 0, shortCount: 0, total: 1, offset: 0, nextOffset: null });
      }
      throw new Error(`unexpected fetch: ${path}`);
    });

    const user = userEvent.setup();
    renderPage();
    const inlineRegion = await screen.findByRole('region', { name: 'Reported agent sessions (table)' });
    const rowCell = await within(inlineRegion).findByText('claude-sonnet-4-6');
    const rowBtn = within(rowCell.closest('tr')!).getByRole('button', { name: /rhp_longdur/i });
    await user.click(rowBtn);

    const usagePanel = await screen.findByRole('region', { name: 'Session reported usage' });
    const timeValue = within(usagePanel).getByText('Reported model-call time').nextElementSibling!;
    expect(timeValue).toHaveTextContent('4h 1m 17s');
    expect(timeValue).toHaveAttribute('title', '14,476,658 ms');

    const reportedModelsList = within(usagePanel).getByRole('list', { name: 'Reported models' });
    expect(within(reportedModelsList).getAllByRole('listitem').map((el) => el.textContent)).toEqual([
      'claude-sonnet-4-6',
      'claude-opus-4-6',
    ]);
    const requestedModelsList = within(usagePanel).getByRole('list', { name: 'Requested models' });
    expect(within(requestedModelsList).getAllByRole('listitem').map((el) => el.textContent)).toEqual(['claude-sonnet-4']);

    // Also verify the selected ReportingSourceDetails panel renders structured usage & duration cleanly.
    const sourceBtn = await screen.findByRole('button', { name: /Workstation Claude/i });
    await user.click(sourceBtn);
    const sourceDetails = await screen.findByRole('region', { name: /Details for Workstation Claude/i });
    const sourceTime = within(sourceDetails).getByText('Reported model-call time').nextElementSibling!;
    expect(sourceTime).toHaveTextContent('4h 1m 17s');
    expect(sourceTime).toHaveAttribute('title', '14,476,658 ms');
    expect(within(within(sourceDetails).getByRole('list', { name: 'Reported models' })).getAllByRole('listitem').map((el) => el.textContent)).toEqual([
      'claude-sonnet-4-6',
      'claude-opus-4-6',
    ]);
  });

  test('<768px inline first row open -> Expand table keeps selected row clear of sticky dialog header across event scroll and Escape', async () => {
    const mobileSession: TelemetrySessionRow = {
      ...CC_SESSION,
      models: ['claude-sonnet-4-6'],
      efforts: ['high'],
      reportedUsage: {
        inputTokens: 1200, outputTokens: 400, cachedReadTokens: 100, cachedWriteTokens: null,
        reasoningTokens: 80, toolTokens: null, totalTokens: 1600, allTokens: 1600,
        allTokensUnknownConvention: 0, allTokensUnknownConventionEvents: 0,
        modelCallDurationMs: 2400, tokenEvents: 2, completeBaseTokenEvents: 2, observedEvents: 2,
        models: ['claude-sonnet-4-6'], requestedModels: ['claude-sonnet-4-6'],
      },
    };
    const mobileEvents = [
      { ...EVENT, eventId: 'ev-1', kind: 'model_call', modelResolved: 'claude-sonnet-4-6', durationMs: 1200, inputTokens: 600, outputTokens: 200, totalTokens: 800, allTokens: 800 },
      { ...EVENT, eventId: 'ev-2', kind: 'model_call', modelResolved: 'claude-sonnet-4-6', durationMs: 1200, inputTokens: 600, outputTokens: 200, totalTokens: 800, allTokens: 800 },
    ];
    wire(
      () => ({ session: mobileSession, events: mobileEvents, truncated: false, actions: [], actionsTruncated: false }),
      [mobileSession, MCP_SESSION],
      [{ ...SOURCE, sourceProduct: 'claude-code', sessionCount: 2 }],
    );

    const originalInnerWidth = window.innerWidth;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes('max-width: 620px'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });

    const realGetComputedStyle = window.getComputedStyle.bind(window);
    const spies: Array<{ mockRestore: () => void }> = [];

    try {
      const user = userEvent.setup();
      renderPage();

      const inlineRegion = await screen.findByRole('region', { name: 'Reported agent sessions (table)' });
      const sessionsTable = inlineRegion.querySelector<HTMLTableElement>('table.telemetry-table--sessions')!;
      const outerHead = sessionsTable.tHead!;
      const outerTh = outerHead.querySelector('th')!;
      const firstSessionRow = sessionsTable.tBodies[0].rows[0];

      spies.push(vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        if (el === outerTh) {
          const inDialog = Boolean(el.closest('.table-expand-dialog-body'));
          return {
            position: inDialog ? 'sticky' : 'static',
            top: inDialog ? '0px' : 'auto',
            left: '0px',
          } as CSSStyleDeclaration;
        }
        return realGetComputedStyle(el, pseudo);
      }));
      spies.push(vi.spyOn(outerHead, 'getBoundingClientRect').mockImplementation(
        () => ({ top: 62, bottom: 94, left: 0, right: 390, width: 390, height: 32, x: 0, y: 62, toJSON: () => ({}) }) as DOMRect,
      ));
      spies.push(vi.spyOn(outerTh, 'getBoundingClientRect').mockImplementation(
        () => ({ top: 62, bottom: 94, left: 0, right: 120, width: 120, height: 32, x: 0, y: 62, toJSON: () => ({}) }) as DOMRect,
      ));
      spies.push(vi.spyOn(firstSessionRow, 'getBoundingClientRect').mockImplementation(() => {
        const scroller = firstSessionRow.closest<HTMLElement>('.scroll-table-viewport, .table-expand-dialog-body');
        const top = 94 - (scroller?.scrollTop ?? 0);
        return { top, bottom: top + 61, left: 0, right: 390, width: 390, height: 61, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }));

      const firstDisclosure = within(firstSessionRow).getByRole('button', { expanded: false });
      await user.click(firstDisclosure);
      const eventRegion = await within(inlineRegion).findByRole('region', { name: 'Session event timeline' });
      expect(within(inlineRegion).getByText('Reported usage · Retained session')).toBeInTheDocument();

      // Simulate a 32 px inline scroll offset below 768 px and synthetic event scroll before expanding.
      inlineRegion.scrollTop = 32;
      eventRegion.scrollTop = 140;
      eventRegion.scrollLeft = 44;
      fireEvent.scroll(eventRegion);

      const expandBtn = screen.getByRole('button', { name: 'Expand table' });
      await user.click(expandBtn);

      const dialog = await screen.findByRole('dialog', { name: 'Reported agent sessions' });
      const dialogBody = dialog.querySelector<HTMLElement>('.table-expand-dialog-body')!;
      expect(dialogBody.scrollTop).toBe(0);
      expect(firstSessionRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(outerTh.getBoundingClientRect().bottom);
      expect(within(dialog).getByText('Reported usage · Retained session')).toBeInTheDocument();
      const dialogEvents = within(dialog).getByRole('region', { name: 'Session event timeline' });
      expect(within(dialogEvents).getByRole('columnheader', { name: 'Observed' })).toBeInTheDocument();
      expect(within(dialogEvents).getByRole('columnheader', { name: 'Event duration' })).toBeInTheDocument();
      expect([dialogEvents.scrollTop, dialogEvents.scrollLeft]).toEqual([140, 44]);

      // Synthetic event scroll inside dialog keeps outer row clear of the sticky dialog header.
      dialogEvents.scrollTop = 260;
      fireEvent.scroll(dialogEvents);
      expect(dialogEvents.scrollTop).toBe(260);
      expect(firstSessionRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(outerTh.getBoundingClientRect().bottom);

      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(expandBtn).toHaveFocus();
    } finally {
      for (const spy of spies) spy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
    }
  });
});
