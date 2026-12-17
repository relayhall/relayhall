// @vitest-environment jsdom
/**
 * E1452 (card 3e6f46b8) + E1453 (card 06c00d15):
 *  - Sessions filter bar & KEY legend sit ABOVE Reporting sources tiles.
 *  - Compact tiles show connector-type icon, name, status, active session count, device.
 *  - Sort & group by connector type and device.
 *  - Clicking a tile marks it selected (aria-pressed + selected class), opens details,
 *    and syncs Sessions table filtering; clicking again clears.
 *  - Non-owned sessions rows show external owner mark + clickable Access map link.
 */
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { authenticatedFetch } from '../utils/auth';
import { MCP_PRESENCE_NOTE, recoverSourceUsage, type TelemetryReportedUsage } from '../utils/telemetryProjection';
import { SessionsPage } from './SessionsPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

const CONN_CLAUDE = '11111111-1111-4111-8111-111111111111';
const CONN_CODEX = '22222222-2222-4222-8222-222222222222';
const CONN_AGY = '33333333-3333-4333-8333-333333333333';

const SOURCES = [
  {
    connectorId: CONN_CLAUDE, connectorHandle: 'workstation-claude', connectorDisplayName: 'Workstation Claude',
    device: 'PC Turbo', activeSessionCount: 3,
    accountId: 'acct-me', sourceProduct: 'claude-code', adapter: 'claude-code-otlp', adapterVersion: '1.0.0',
    mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-12-06', policyTier: 0, schemaVersion: '1.2',
    lastSeenAt: '2026-12-06T20:00:00.000Z', firstSeenAt: '2026-12-06T18:00:00.000Z', lastPhase: 'running',
    eventCount: 93914, sessionCount: 107, errorCount: 0, state: 'active' as const, basis: 'envelope' as const,
    connectorFrame: null,
    adapterHealth: [{ source: 'native-envelope', status: 'healthy', reasonCode: null, lastErrorCode: null }],
  },
  {
    connectorId: CONN_CODEX, connectorHandle: 'tolster-codex', connectorDisplayName: 'Tolster Codex',
    device: 'Tolster', activeSessionCount: 1,
    accountId: 'acct-me', sourceProduct: 'codex', adapter: 'codex-otlp', adapterVersion: '1.0.0',
    mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-12-06', policyTier: 0, schemaVersion: '1.2',
    lastSeenAt: '2026-12-06T19:50:00.000Z', firstSeenAt: '2026-12-06T18:00:00.000Z', lastPhase: 'waiting',
    eventCount: 400, sessionCount: 14, errorCount: 0, state: 'idle' as const, basis: 'envelope' as const,
    connectorFrame: null, adapterHealth: [],
  },
  {
    connectorId: CONN_AGY, connectorHandle: 'mac-agy', connectorDisplayName: 'Brother Mac Antigravity',
    device: 'Mac Studio', activeSessionCount: 0,
    accountId: 'acct-other', sourceProduct: 'antigravity', adapter: 'antigravity-transcript', adapterVersion: '1.0.0',
    mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-12-06', policyTier: 0, schemaVersion: '1.2',
    lastSeenAt: '2026-12-05T14:35:00.000Z', firstSeenAt: '2026-12-05T10:00:00.000Z', lastPhase: 'completed',
    eventCount: 46106, sessionCount: 62, errorCount: 0, state: 'stale' as const, basis: 'envelope' as const,
    connectorFrame: null, adapterHealth: [],
  },
];

const SESSIONS = [
  {
    sessionRef: 'rhp_mineaaaaaaaaaaaaaaaaaaaaaa', connectorId: CONN_CLAUDE, connectorHandle: 'workstation-claude',
    connectorDisplayName: 'Workstation Claude', sourceProduct: 'claude-code', state: 'active' as const,
    startedAt: '2026-12-06T19:00:00.000Z', lastSeenAt: '2026-12-06T20:00:00.000Z', lastPhase: 'running',
    eventCount: 25, errorCount: 0, models: ['claude-sonnet-5'], efforts: [], inputTokens: 100, outputTokens: 50,
    totalTokens: 150, allTokens: 150, allTokensUnknownConvention: 0, requests: 2, linkedTasks: [],
    account: { id: 'acct-me', displayName: 'Paula', own: true },
  },
  {
    sessionRef: 'rhp_otherbbbbbbbbbbbbbbbbbbbbb', connectorId: CONN_AGY, connectorHandle: 'mac-agy',
    connectorDisplayName: 'Brother Mac Antigravity', sourceProduct: 'antigravity', state: 'finished' as const,
    startedAt: '2026-12-05T10:00:00.000Z', lastSeenAt: '2026-12-05T14:35:00.000Z', lastPhase: 'completed',
    eventCount: 40, errorCount: 0, models: ['gemini-4-hydrogen-high'], efforts: [], inputTokens: 200, outputTokens: 80,
    totalTokens: 280, allTokens: 280, allTokensUnknownConvention: 0, requests: 4, linkedTasks: [],
    account: { id: 'acct-other', displayName: 'Brother Alex', own: false },
  },
];

let calls: string[] = [];

function wire() {
  calls = [];
  mockFetch.mockImplementation(async (input: string) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/telemetry/presence')) {
      return { ok: true, status: 200, json: async () => ({ success: true, whose: 'all', canWiden: true, sources: SOURCES }) } as Response;
    }
    if (url.includes('/telemetry/sessions')) {
      const parsed = new URL(url, 'https://board.example');
      const cid = parsed.searchParams.get('connectorId');
      const prod = parsed.searchParams.get('sourceProduct');
      const filtered = SESSIONS.filter((s) => (!cid || s.connectorId === cid) && (!prod || s.sourceProduct === prod));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true, whose: 'all', canWiden: true, sessions: filtered,
          hiddenCount: 0, shortCount: 0, total: filtered.length, offset: 0, nextOffset: null, nextCursor: null, shortSession: null,
        }),
      } as Response;
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

function renderPage(initial = '/notifications?tab=sessions&whose=all') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initial]}>
        <SessionsPage embedded />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...rendered, client };
}

beforeEach(() => { mockFetch.mockReset(); wire(); });
afterEach(cleanup);

function fixtureUsage(tokens: number | null): TelemetryReportedUsage {
  return {
    observedEvents: 1, tokenEvents: tokens === null ? 0 : 1, completeBaseTokenEvents: tokens === null ? 0 : 1,
    inputTokens: tokens, outputTokens: tokens, cachedReadTokens: null, cachedWriteTokens: null,
    reasoningTokens: null, toolTokens: null, totalTokens: tokens === null ? null : tokens * 2,
    allTokens: tokens === null ? null : tokens * 2, allTokensUnknownConvention: null,
    modelCallDurationMs: null, models: [], requestedModels: [],
  };
}

const usageAnchor = '2026-12-12T18:00:00.000Z';
const usageCursor = '2026-12-12T17:00:00.000001Z';
const sourceContext = 'a'.repeat(64);

test('recovers selected native channels serially and never uses a Board-only channel as native usage', async () => {
  const user = userEvent.setup();
  const source = SOURCES[0];
  const nativeTwo = { ...source, sourceProduct: 'codex' };
  const mcp = { ...source, sourceProduct: 'mcp', eventCount: 1 };
  const pending: Array<{ url: URL; release: (response: Response) => void }> = [];
  const respond = (body: Record<string, unknown>) => ({ ok: true, status: 200, json: async () => body }) as Response;
  mockFetch.mockImplementation(async (input) => {
    const url = new URL(input, 'https://board.example');
    if (url.searchParams.has('usageConnectorId')) {
      return new Promise<Response>((release) => pending.push({ url, release }));
    }
    if (url.pathname.endsWith('/telemetry/presence')) {
      return respond({ success: true, whose: 'all', canWiden: true, sourceUsageContext: sourceContext, sources: [source, nativeTwo, mcp] });
    }
    return respond({ success: true, whose: 'all', canWiden: true, sessions: [], total: 0, shortCount: 0 });
  });
  renderPage();
  await user.click(await screen.findByRole('button', { name: /Workstation Claude/ }));
  await waitFor(() => expect(pending).toHaveLength(1));
  const first = pending[0].url.searchParams.get('usageSourceProduct');
  expect(first).not.toBe('mcp');
  const finish = (index: number, count: number, nextBefore: string | null) => {
    const { url, release } = pending[index];
    expect(url.searchParams.get('usageConnectorId')).toBe(CONN_CLAUDE);
    release(respond({ success: true, whose: 'all', sourceUsageContext: sourceContext, sourceUsage: {
      connectorId: CONN_CLAUDE, sourceProduct: url.searchParams.get('usageSourceProduct'),
      anchor: usageAnchor, scopeTag: 'fixture-scope', nextBefore, reportedUsage: fixtureUsage(count),
    } }));
  };
  finish(0, 0, usageCursor);
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[1].url.searchParams.get('usageBefore')).toBe(usageCursor);
  expect(pending[1].url.searchParams.get('usageSourceProduct')).toBe(first);
  expect(screen.queryByText(/Seven-day usage through/)).not.toBeInTheDocument();
  finish(1, 2, null);
  await waitFor(() => expect(pending).toHaveLength(3));
  expect(pending[2].url.searchParams.get('usageSourceProduct')).not.toBe(first);
  expect(pending[2].url.searchParams.get('usageSourceProduct')).not.toBe('mcp');
  finish(2, 0, null);
  await waitFor(() => expect(screen.getAllByText(/Seven-day usage through/)).toHaveLength(2));
  expect(screen.getByText(MCP_PRESENCE_NOTE)).toBeInTheDocument();
  expect(screen.getAllByText(/Retained events were read in batches/)).toHaveLength(2);
  expect(pending).toHaveLength(3);
});

test('drops a recovered prefix on a nonprogressing or different-authority continuation', async () => {
  const events = vi.fn();
  const query = { whose: 'mine' as const, connectorId: CONN_CODEX, sourceProduct: 'codex', sourceUsageContext: sourceContext };
  const page = (scopeTag: string, nextBefore: string | null) => ({
    ok: true, status: 200, json: async () => ({
      success: true, whose: 'mine', sourceUsageContext: sourceContext, sourceUsage: {
        connectorId: CONN_CODEX, sourceProduct: 'codex', anchor: usageAnchor,
        scopeTag, nextBefore, reportedUsage: fixtureUsage(0),
      },
    }),
  }) as Response;
  mockFetch.mockResolvedValueOnce(page('scope-a', usageCursor)).mockResolvedValueOnce(page('scope-a', usageCursor));
  await expect(recoverSourceUsage(query, new AbortController().signal, events)).resolves.toBeNull();
  expect(events.mock.calls).toEqual([[1]]);
  events.mockClear();
  mockFetch.mockResolvedValueOnce(page('scope-a', usageCursor)).mockResolvedValueOnce(page('scope-b', null));
  await expect(recoverSourceUsage(query, new AbortController().signal, events)).resolves.toBeNull();
  expect(events.mock.calls).toEqual([[1]]);
});

test('cancelling the selected source cancels its current request and ignores a late page', async () => {
  const controller = new AbortController();
  const events = vi.fn();
  let receivedSignal: AbortSignal | null | undefined;
  let finish!: (response: Response) => void;
  mockFetch.mockImplementationOnce((_url, options) => {
    receivedSignal = options?.signal;
    return new Promise<Response>((resolve) => { finish = resolve; });
  });
  const result = recoverSourceUsage({
    whose: 'mine', connectorId: CONN_CODEX, sourceProduct: 'codex', sourceUsageContext: sourceContext,
  }, controller.signal, events);
  expect(receivedSignal?.aborted).toBe(false);
  controller.abort();
  expect(receivedSignal?.aborted).toBe(true);
  finish({ ok: true, status: 200, json: async () => ({ success: true, whose: 'mine', sourceUsageContext: sourceContext, sourceUsage: {
    connectorId: CONN_CODEX, sourceProduct: 'codex', anchor: usageAnchor,
    scopeTag: 'scope-a', nextBefore: usageCursor, reportedUsage: fixtureUsage(4),
  } }) } as Response);
  await expect(result).resolves.toBeNull();
  expect(events).not.toHaveBeenCalled();
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

test('clears warm source recovery on changed or failed base authority and preserves it on a same-context poll', async () => {
  const user = userEvent.setup();
  const source = SOURCES[0];
  const carried = 'fixture-model-earlier-account';
  const late = 'fixture-model-revoked-response';
  const current = 'fixture-model-current-account';
  const fresh = 'fixture-model-fresh-read';
  let context = sourceContext;
  let model = carried;
  let failed = false;
  let withoutProof = false;
  let label = 'Fixture reporting channel';
  let requested = 0;
  let lateSignal: AbortSignal | null | undefined;
  let releaseLate: (() => void) | undefined;
  const body = (data: Record<string, unknown>, status = 200) => ({
    ok: status === 200, status, json: async () => data,
  }) as Response;
  mockFetch.mockImplementation(async (input, options) => {
    const url = new URL(input, 'https://board.example');
    if (url.searchParams.has('usageConnectorId')) {
      requested += 1;
      const response = body({ success: true, whose: 'mine', sourceUsageContext: context, sourceUsage: {
        connectorId: CONN_CLAUDE, sourceProduct: source.sourceProduct, anchor: usageAnchor,
        scopeTag: context, nextBefore: null, reportedUsage: { ...fixtureUsage(2), models: [model] },
      } });
      if (model === late) {
        lateSignal = options?.signal;
        return new Promise<Response>((resolve) => { releaseLate = () => resolve(response); });
      }
      return response;
    }
    if (url.pathname.endsWith('/telemetry/presence')) {
      if (failed) return body({ success: false, error: 'Fixture scope unavailable' }, 403);
      return body({ success: true, whose: 'mine', ...(withoutProof ? {} : { sourceUsageContext: context }),
        sources: [{ ...source, connectorDisplayName: label }] });
    }
    return body({ success: true, whose: 'mine', sessions: [], total: 0, shortCount: 0 });
  });
  const { client } = renderPage('/notifications?tab=sessions');
  const poll = () => act(async () => { await client.invalidateQueries({ queryKey: ['telemetry-presence'] }); });
  await user.click(await screen.findByRole('button', { name: /Fixture reporting channel/ }));
  expect(await screen.findByText(carried)).toBeVisible();

  const clear = screen.getByRole('button', { name: 'Clear selection' });
  clear.focus();
  await poll();
  expect(clear).toHaveFocus();
  expect(screen.getByText(carried)).toBeVisible();
  expect(requested).toBe(1);

  context = 'b'.repeat(64);
  label = 'Fixture moved channel';
  model = late;
  await poll();
  expect(await screen.findByRole('heading', { name: /Fixture moved channel/ })).toBeVisible();
  expect(screen.queryByText(carried)).not.toBeInTheDocument();
  await waitFor(() => expect(releaseLate).toBeDefined());

  context = 'c'.repeat(64);
  model = current;
  await poll();
  await waitFor(() => expect(lateSignal?.aborted).toBe(true));
  await act(async () => { releaseLate?.(); });
  expect(await screen.findByText(current)).toBeVisible();
  expect(screen.queryByText(late)).not.toBeInTheDocument();

  failed = true;
  await poll();
  expect(await screen.findByText('Fixture scope unavailable')).toBeVisible();
  expect(screen.queryByText(current)).not.toBeInTheDocument();
  expect(requested).toBe(3);
  failed = false;
  model = fresh;
  await poll();
  expect(await screen.findByText(fresh)).toBeVisible();
  expect(requested).toBe(4);
  withoutProof = true;
  await poll();
  await waitFor(() => expect(screen.queryByText(fresh)).not.toBeInTheDocument());
  expect(requested).toBe(4);
});


test('names a channel Retry and keeps unavailable usage separate from Board-only activity', async () => {
  const user = userEvent.setup();
  const source = { ...SOURCES[0], connectorDisplayName: 'Synthetic source' };
  const other = { ...source, sourceProduct: 'codex' };
  const mcp = { ...source, sourceProduct: 'mcp' };
  const cursors: Array<[string | null, string | null]> = [];
  let finishIncomplete: (() => void) | undefined;
  mockFetch.mockImplementation(async (input) => {
    const url = new URL(input, 'https://fixture.invalid');
    if (url.searchParams.has('usageConnectorId')) {
      const product = url.searchParams.get('usageSourceProduct');
      cursors.push([product, url.searchParams.get('usageBefore')]);
      if (product === other.sourceProduct) return projectionResponse({});
      if (url.searchParams.has('usageBefore')) {
        return new Promise<Response>((resolve) => {
          finishIncomplete = () => resolve(projectionResponse({}));
        });
      }
      return projectionResponse({ sourceUsageContext: sourceContext, sourceUsage: {
        connectorId: source.connectorId, sourceProduct: source.sourceProduct,
        anchor: usageAnchor, scopeTag: sourceContext,
        nextBefore: cursors.length === 1 ? usageCursor : null,
        reportedUsage: fixtureUsage(0),
      } });
    }
    if (url.pathname.endsWith('/telemetry/presence')) {
      return projectionResponse({ sourceUsageContext: sourceContext, sources: [source, other, mcp] });
    }
    return projectionResponse({ sessions: [], total: 0, shortCount: 0 });
  });

  renderPage('/notifications?tab=sessions');
  await user.click(await screen.findByRole('button', { name: /Synthetic source/ }));
  const native = within(screen.getByRole('region', { name: 'Claude Code reported usage' }));
  const secondary = within(screen.getByRole('region', { name: 'Codex reported usage' }));
  await waitFor(() => expect(finishIncomplete).toBeDefined());
  expect(native.getByRole('status')).toHaveTextContent('1 events checked.');
  await act(async () => { finishIncomplete?.(); });
  const visibleLabel = 'Retry usage';
  const retry = (await native.findByText(visibleLabel)).closest('button')!;
  const secondaryRetry = (await secondary.findByText(visibleLabel)).closest('button')!;
  expect(retry).toHaveAccessibleName(visibleLabel + ' for Claude Code');
  expect(secondaryRetry).toHaveAccessibleName(visibleLabel + ' for Codex');
  expect(native.getByText('Token coverage is unavailable.')).toBeVisible();
  expect(native.queryByText(/Check the runtime reporter/)).not.toBeInTheDocument();
  expect(native.queryByText(/Seven-day usage through/)).not.toBeInTheDocument();
  expect(screen.getByText(MCP_PRESENCE_NOTE)).toBeInTheDocument();
  const automatic = [[source.sourceProduct, null], [source.sourceProduct, usageCursor], [other.sourceProduct, null]];
  await waitFor(() => {
    expect(cursors).toEqual(automatic);
    expect(secondary.getByRole('button', { name: visibleLabel + ' for Codex' })).toBeEnabled();
  });
  retry.focus();
  await user.keyboard('{Enter}');
  expect(await native.findByText(/Seven-day usage through/)).toBeVisible();
  expect(native.getByText('1 of 1 events reported tokens')).toBeVisible();
  expect(cursors).toEqual([...automatic, [source.sourceProduct, null]]);
  await user.click(screen.getByRole('button', { name: 'Clear selection' }));
  expect(screen.queryByText(/Seven-day usage through/)).not.toBeInTheDocument();
});

function projectionResponse(data: Record<string, unknown>): Response {
  return { ok: true, status: 200, json: async () => ({ success: true, whose: 'mine', ...data }) } as Response;
}

test('preserves scoped session subtotals and distinguishes unknown, measured zero and unreported', async () => {
  const user = userEvent.setup();
  const native = {
    ...SESSIONS[0], sessionRef: 'rhp_fixturepositive', models: ['fixture-positive'], account: undefined,
    inputTokens: 15, outputTokens: 4, totalTokens: 19, allTokens: 21,
  };
  const zeros = { inputTokens: 0, outputTokens: 0, totalTokens: 0, allTokens: 0 };
  const unknown = {
    ...native, ...zeros, sessionRef: 'rhp_fixtureunknown', models: ['fixture-unknown'], allTokensUnknownConvention: 1,
  };
  const measured = {
    ...native, ...zeros, sessionRef: 'rhp_fixturemeasured', models: ['fixture-measured'],
    eventCount: 2, reportedUsage: { ...fixtureUsage(0), modelCallDurationMs: 0 },
  };
  const unreported = {
    ...native, ...zeros, sessionRef: 'rhp_fixtureunreported', models: ['fixture-unreported'],
    eventCount: 1, reportedUsage: fixtureUsage(null),
  };
  const board = {
    ...native, ...zeros, sessionRef: 'rhp_fixtureboard', sourceProduct: 'mcp', models: [],
  };
  const rows = [native, unknown, measured, unreported, board];
  const listedRows = rows.map((entry) => entry === unknown ? { ...unknown, totalTokens: 19 } : entry);
  const event = {
    eventId: 'fixture-1', kind: 'model_call', observedAt: native.lastSeenAt, modelResolved: 'fixture-positive',
    inputTokens: 15, outputTokens: 4, totalTokens: 19, allTokens: 21,
  };
  mockFetch.mockImplementation(async (input) => {
    const url = new URL(input, 'https://fixture.invalid');
    if (url.pathname.endsWith('/telemetry/presence')) return projectionResponse({ sources: [] });
    if (url.pathname.endsWith('/telemetry/sessions')) return projectionResponse({ sessions: listedRows, total: listedRows.length });
    const session = rows.find((row) => url.pathname.endsWith('/telemetry/sessions/' + row.sessionRef));
    if (!session) throw new Error('Unexpected fixture route');
    expect(url.searchParams.get('connectorId')).toBe(session.connectorId);
    expect(url.searchParams.get('sourceProduct')).toBe(session.sourceProduct);
    return projectionResponse({ session, events: session === native ? [event] : [] });
  });

  renderPage('/notifications?tab=sessions');
  const row = async (label: string) => within((await screen.findByText(label)).closest('tr')!);
  const boardRow = await row('board calls only');
  expect(boardRow.getAllByText('Not reported')).toHaveLength(2);
  const nativeRow = await row('fixture-positive');
  expect(nativeRow.getByText('19')).toBeVisible();
  expect(nativeRow.getByText('21')).toBeVisible();
  const expand = async (button: HTMLElement) => {
    await user.click(button);
    return within(await screen.findByRole('region', { name: 'Session reported usage' }));
  };

  const nativeButton = nativeRow.getByRole('button');
  const detail = await expand(nativeButton);
  expect(detail.getByText('fixture-positive')).toBeVisible();
  expect(detail.getByText('Token coverage is unavailable.')).toBeVisible();
  for (const [label, value] of [
    ['Input tokens', '15'], ['Output tokens', '4'], ['Input + output', '19'], ['All tokens', '21'],
  ]) {
    expect(detail.getByText(label).parentElement).toHaveTextContent(value + 'Reported subtotal');
  }
  expect(detail.queryByText(/Check the runtime reporter/)).not.toBeInTheDocument();
  expect(detail.queryByText('Cache read tokens')).not.toBeInTheDocument();
  expect(within(screen.getByRole('region', { name: 'Session event timeline' })).getByText('19')).toBeVisible();
  await user.click(nativeButton);

  const unknownButton = (await row('fixture-unknown')).getByRole('button');
  const unknownDetail = await expand(unknownButton);
  expect(unknownDetail.getByText('Counting convention unknown')).toBeVisible();
  expect(unknownDetail.queryByText('Input tokens')).not.toBeInTheDocument();
  expect(unknownDetail.queryByText('0')).not.toBeInTheDocument();
  expect(unknownDetail.queryByText('19')).not.toBeInTheDocument();
  await user.click(unknownButton);

  const measuredButton = (await row('fixture-measured')).getByRole('button');
  const measuredDetail = await expand(measuredButton);
  expect(measuredDetail.getByText(/Usage evidence retained for 1 of 2 activity events/)).toBeVisible();
  expect(measuredDetail.getByText('Input tokens').parentElement).toHaveTextContent('0');
  expect(measuredDetail.getByText('Reported model-call time').parentElement).toHaveTextContent('0 ms');
  expect(measuredDetail.queryByText(/Check the runtime reporter/)).not.toBeInTheDocument();
  await user.click(measuredButton);

  const unreportedButton = (await row('fixture-unreported')).getByRole('button');
  const unreportedDetail = await expand(unreportedButton);
  expect(unreportedDetail.getByText('No token measurements were reported in the available events.')).toBeVisible();
  expect(unreportedDetail.getByText(/Check the runtime reporter/)).toBeVisible();
  expect(unreportedDetail.queryByText('0')).not.toBeInTheDocument();
});

test('starts compact with usage available on demand and the focused event region scoped to its row', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  try {
    const user = userEvent.setup();
    const [first, second] = SESSIONS.map((session, index) => ({
      ...session, models: [`Fixture model ${index}`], account: undefined,
    }));
    mockFetch.mockImplementation(async (input) => {
      const url = new URL(input, 'https://fixture.invalid');
      if (url.pathname.endsWith('/telemetry/presence')) return projectionResponse({ sources: [] });
      if (url.pathname.endsWith('/telemetry/sessions')) {
        return projectionResponse({ sessions: [first, second], total: 2, shortCount: 0 });
      }
      const row = [first, second].find(({ sessionRef }) => url.pathname.endsWith('/' + sessionRef));
      if (!row) throw new Error('Unexpected detail request');
      expect(url.searchParams.get('connectorId')).toBe(row.connectorId);
      expect(url.searchParams.get('sourceProduct')).toBe(row.sourceProduct);
      return projectionResponse({ session: row, events: [{
        eventId: 'event', observedAt: row.lastSeenAt, kind: 'model_call',
        modelResolved: row.models[0], durationMs: null,
      }] });
    });
    renderPage('/notifications?tab=sessions');
    const firstToggle = within((await screen.findByText('Fixture model 0')).closest('tr')!).getByRole('button');
    const secondToggle = within((await screen.findByText('Fixture model 1')).closest('tr')!).getByRole('button');
    await user.click(firstToggle);
    const timeline = await screen.findByRole('region', { name: 'Session event timeline' });
    expect(timeline).toHaveAttribute('tabindex', '0');
    expect(timeline).toHaveAttribute('data-scroll-table-preserve-scroll');
    expect(within(timeline).getByText('Fixture model 0')).toBeVisible();
    const summary = screen.getByText('Reported usage · Retained session');
    expect(summary.parentElement).not.toHaveAttribute('open');
    await user.click(summary);
    expect(summary.parentElement).toHaveAttribute('open');
    expect(within(screen.getByRole('region', { name: 'Session reported usage' })).getByText('Fixture model 0')).toBeVisible();
    await user.click(firstToggle);
    await user.click(secondToggle);
    expect(within(await screen.findByRole('region', { name: 'Session event timeline' })).getByText('Fixture model 1')).toBeVisible();
    expect(screen.getByText('Reported usage · Retained session').parentElement).not.toHaveAttribute('open');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('bounds dense usage in its own focusable region so the event pane keeps reserved space (review R1)', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  // jsdom has no layout: report the bounded usage body as overflowing.
  const overflowing = new Set<Element>();
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    .mockImplementation(function (this: HTMLElement) { return overflowing.has(this) ? 900 : 0; });
  const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get')
    .mockImplementation(function (this: HTMLElement) { return overflowing.has(this) ? 120 : 0; });
  const observers: Array<() => void> = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { observers.push(callback); }
    observe() {}
    disconnect() {}
  });
  try {
    const user = userEvent.setup();
    const labels = Array.from({ length: 64 }, (_, index) => `synthetic-model-label-${String(index + 1).padStart(2, '0')}`);
    const dense = {
      ...SESSIONS[0], models: labels, account: undefined,
      reportedUsage: { ...fixtureUsage(5), models: labels, requestedModels: [], modelsTruncated: false },
    };
    mockFetch.mockImplementation(async (input) => {
      const url = new URL(input, 'https://fixture.invalid');
      if (url.pathname.endsWith('/telemetry/presence')) return projectionResponse({ sources: [] });
      if (url.pathname.endsWith('/telemetry/sessions')) return projectionResponse({ sessions: [dense], total: 1, shortCount: 0 });
      return projectionResponse({ session: dense, events: [{
        eventId: 'event', observedAt: dense.lastSeenAt, kind: 'model_call', modelResolved: labels[0], durationMs: null,
      }] });
    });
    renderPage('/notifications?tab=sessions');
    const toggle = (await screen.findAllByRole('button', { expanded: false }))
      .find((button) => button.classList.contains('telemetry-disclosure'))!;
    await user.click(toggle);
    const timeline = await screen.findByRole('region', { name: 'Session event timeline' });
    const usage = screen.getByRole('region', { name: 'Session reported usage' });
    const details = usage.closest('details')!;
    expect(details).toHaveAttribute('open');
    // Every label stays available inside the bounded body, which is preserved across the dialog move.
    expect(within(usage).getByText(/synthetic-model-label-64/)).toBeInTheDocument();
    expect(usage).toHaveClass('telemetry-session-usage-body');
    expect(usage).toHaveAttribute('data-scroll-table-preserve-scroll');
    // A body that fits is not a tab stop; once it overflows it becomes one, between summary and events.
    expect(usage).not.toHaveAttribute('tabindex');
    overflowing.add(usage);
    act(() => { observers.forEach((callback) => callback()); });
    await waitFor(() => expect(usage).toHaveAttribute('tabindex', '0'));
    const summary = within(details).getByText('Reported usage · Retained session');
    summary.focus();
    await user.tab();
    expect(usage).toHaveFocus();
    await user.tab();
    expect(timeline).toHaveFocus();
    // The event pane is a sibling of the usage disclosure, never inside it.
    expect(details.contains(timeline)).toBe(false);
    expect(timeline.parentElement).toBe(details.parentElement);
  } finally {
    scrollHeight.mockRestore();
    clientHeight.mockRestore();
    vi.unstubAllGlobals();
  }
});

test('reserves event pane space in the stylesheet regardless of usage size (review R1)', () => {
  const css = fs.readFileSync(path.resolve(__dirname, './SessionsPage.css'), 'utf8');
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start));
  };
  // The usage body is bounded by the budget minus the event reserve, and scrolls itself.
  const body = rule('.telemetry-session-usage > .telemetry-session-usage-body');
  expect(body).toMatch(/var\(--session-context-max\)\s*-\s*var\(--session-events-min\)/);
  expect(body).toMatch(/overflow:\s*auto/);
  // The event reserve is an absolute length, never a percentage of an indefinite height.
  const context = rule('.telemetry-session-context');
  expect(context).toMatch(/--session-events-min:\s*clamp\(7rem,/);
  expect(rule('.telemetry-session-context .telemetry-usage-timeline')).not.toMatch(/%/);
  expect(rule('.telemetry-session-context .telemetry-timeline-content')).toMatch(/max-block-size:\s*var\(--session-context-max\)/);
});

describe('E1452 + E1453 Sessions header, compact Reporting sources tiles, and owner links', () => {
  test('d841d490: consolidated filter bar and Key popover trigger appear ABOVE Reporting sources tiles', async () => {
    renderPage();
    const controls = await screen.findByRole('region', { name: 'Session filters and key' });
    const sourcesHeading = screen.getByRole('heading', { name: 'Reporting sources' });
    const sessionsHeading = screen.getByRole('heading', { name: 'Sessions' });
    expect(within(controls).getByLabelText('Search sources or sessions')).toBeInTheDocument();
    expect(within(controls).getByLabelText('Reporter')).toBeInTheDocument();
    expect(within(controls).queryByLabelText('Product')).toBeNull();
    expect(within(controls).getByRole('group', { name: 'Reporting channel filters' })).toBeInTheDocument();
    const keyBtn = within(controls).getByRole('button', { name: 'Key' });
    expect(keyBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('region', { name: 'Session key' })).toBeNull();
    expect(Boolean(controls.compareDocumentPosition(sourcesHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(sourcesHeading.compareDocumentPosition(sessionsHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  test('compact tiles display agent name, status, active session count, device, and icon; clicking selects, opens details, and syncs table', async () => {
    renderPage();
    const claudeBtn = await screen.findByRole('button', { name: /Workstation Claude/i });
    expect(within(claudeBtn).getByText('3 active sessions')).toBeInTheDocument();
    expect(within(claudeBtn).getByText('PC Turbo')).toBeInTheDocument();
    expect(within(claudeBtn).getByText('Active')).toBeInTheDocument();
    expect(claudeBtn).toHaveAttribute('aria-pressed', 'false');

    // Compact view hides 7d event count until clicked.
    expect(screen.queryByText('93,914')).not.toBeInTheDocument();

    await userEvent.click(claudeBtn);
    expect(claudeBtn).toHaveAttribute('aria-pressed', 'true');
    expect(claudeBtn).toHaveClass('telemetry-source-tile--selected');

    const details = await screen.findByRole('region', { name: 'Details for Workstation Claude (claude-code)' });
    expect(within(details).getByText('93,914')).toBeInTheDocument();
    expect(within(details).getByText('107')).toBeInTheDocument();
    expect(within(details).getByText('native-envelope: healthy')).toBeInTheDocument();

    await waitFor(() => {
      expect(calls.some((u) => u.includes(`connectorId=${CONN_CLAUDE}`) && u.includes('sourceProduct=claude-code'))).toBe(true);
    });
    expect((screen.getByLabelText('Reporter') as HTMLSelectElement).value).toBe(CONN_CLAUDE);
    const chGroup = screen.getByRole('group', { name: 'Reporting channel filters' });
    expect(within(chGroup).getByRole('button', { name: /^Claude Code\b/i })).toHaveAttribute('aria-pressed', 'true');

    // Clicking again clears selection and syncs filters back.
    await userEvent.click(claudeBtn);
    expect(claudeBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('region', { name: /Details for/ })).not.toBeInTheDocument();
    expect((screen.getByLabelText('Reporter') as HTMLSelectElement).value).toBe('');
  });

  test('sort and group controls organize tiles by connector type and by device', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Workstation Claude/i });
    await userEvent.selectOptions(screen.getByLabelText('Group sources'), 'device');
    expect(screen.getByRole('heading', { name: /Mac Studio/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /PC Turbo/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Tolster/ })).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Group sources'), 'connector');
    expect(screen.getByRole('heading', { name: /Antigravity/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Claude Code/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Codex/ })).toBeInTheDocument();
  });

  test('non-owned sessions row displays external owner mark and Access map link', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
    const link = within(table).getByRole('link', { name: 'Owned by Brother Alex (not your account) — open in Access map' });
    expect(link).toHaveAttribute('href', '/access-map?centre=account%3Aacct-other');
    expect(within(table).getByText('Other account:')).toBeInTheDocument();
  });

  test('E1492: collapses multi-channel Connector rows into one tile, displays channel chips & filter chips, and states current grouping', async () => {
    const CONN_HERMES = '44444444-4444-4444-8444-444444444444';
    const MULTI_SOURCES = [
      ...SOURCES,
      // Same Connector (Workstation Claude) also reports via MCP calls
      {
        ...SOURCES[0],
        sourceProduct: 'mcp',
        adapter: 'relayhall-mcp',
        activeSessionCount: 1,
        sessionCount: 9,
        eventCount: 45,
        lastSeenAt: '2026-12-06T20:01:00.000Z',
      },
      // Separate Hermes Connector reporting both hermes + mcp
      {
        connectorId: CONN_HERMES,
        connectorHandle: 'hermes-main',
        connectorDisplayName: 'Hermes Runner',
        device: 'Oracle Cloud',
        activeSessionCount: 2,
        accountId: 'acct-me',
        sourceProduct: 'hermes',
        adapter: 'hermes-native',
        adapterVersion: '2.0.0',
        mechanism: 'push',
        supportLevel: 'tested',
        lastVerified: '2026-12-06',
        policyTier: 0,
        schemaVersion: '1.2',
        lastSeenAt: '2026-12-06T20:02:00.000Z',
        firstSeenAt: '2026-12-06T18:00:00.000Z',
        lastPhase: 'running',
        eventCount: 1200,
        sessionCount: 18,
        errorCount: 0,
        state: 'active' as const,
        basis: 'envelope' as const,
        connectorFrame: null,
        adapterHealth: [],
      },
      {
        connectorId: CONN_HERMES,
        connectorHandle: 'hermes-main',
        connectorDisplayName: 'Hermes Runner',
        device: 'Oracle Cloud',
        activeSessionCount: 1,
        accountId: 'acct-me',
        sourceProduct: 'mcp',
        adapter: 'relayhall-mcp',
        adapterVersion: null,
        mechanism: 'push',
        supportLevel: 'tested',
        lastVerified: '2026-12-06',
        policyTier: 0,
        schemaVersion: '1.2',
        lastSeenAt: '2026-12-06T20:03:00.000Z',
        firstSeenAt: '2026-12-06T19:00:00.000Z',
        lastPhase: 'running',
        eventCount: 30,
        sessionCount: 4,
        errorCount: 0,
        state: 'active' as const,
        basis: 'envelope' as const,
        connectorFrame: null,
        adapterHealth: [],
      },
    ];
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/telemetry/presence')) {
        return { ok: true, status: 200, json: async () => ({ success: true, whose: 'all', canWiden: true, sources: MULTI_SOURCES }) } as Response;
      }
      if (url.includes('/telemetry/sessions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true, whose: 'all', canWiden: true, sessions: SESSIONS,
            hiddenCount: 0, shortCount: 0, total: SESSIONS.length, offset: 0, nextOffset: null, nextCursor: null, shortSession: null,
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage();

    // Wait for tiles: 6 channel rows -> 4 Connector tiles (Workstation Claude, Tolster Codex, Brother Mac, Hermes Runner)
    const hermesTile = await screen.findByRole('button', { name: /Hermes Runner/i });
    const claudeTile = screen.getByRole('button', { name: /Workstation Claude/i });
    expect(screen.getAllByRole('button', { name: /Hermes Runner/i })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /Workstation Claude/i })).toHaveLength(1);

    // Combined active sessions: 2 + 1 = 3 for Hermes Runner; 3 + 1 = 4 for Workstation Claude
    expect(within(hermesTile).getByText('3 active sessions')).toBeInTheDocument();
    expect(within(claudeTile).getByText('4 active sessions')).toBeInTheDocument();

    // Channel chips rendered inside each multi-channel tile
    const hermesChannels = within(hermesTile).getByRole('list', { name: 'Reporting channels for Hermes Runner' });
    expect(within(hermesChannels).getByText('Hermes')).toBeInTheDocument();
    expect(within(hermesChannels).getByText('MCP calls')).toBeInTheDocument();

    // Explicit grouping description visible and updates when changed
    expect(screen.getByText(/One tile per Connector.*Current grouping: None \(flat list\)/i)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Group sources'), 'connector');
    expect(screen.getByText(/Current grouping: Connector type/i)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Hermes/ })).toBeInTheDocument();
    // Collapsed under primary type Hermes/Claude Code — no standalone MCP group card
    expect(screen.queryByRole('heading', { name: /Board calls/ })).not.toBeInTheDocument();

    // Clicking Hermes tile selects Connector across all its channels and exposes channel breakdown
    await userEvent.click(screen.getByRole('button', { name: /Hermes Runner/i }));
    const details = await screen.findByRole('region', { name: 'Details for Hermes Runner (hermes, mcp)' });
    expect(within(details).getByRole('button', { name: /All channels \(2\)/i })).toBeInTheDocument();
    expect(within(details).getByRole('button', { name: /MCP calls/i })).toBeInTheDocument();

    // Channel filter chips filter tiles and sync sourceProduct
    const channelFilters = screen.getByRole('group', { name: 'Reporting channel filters' });
    await userEvent.click(within(channelFilters).getByRole('button', { name: /^MCP calls\b/i }));
    await waitFor(() => {
      expect(calls.some((u) => u.includes('sourceProduct=mcp'))).toBe(true);
    });
    expect(screen.queryByRole('button', { name: /Tolster Codex/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hermes Runner/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Workstation Claude/i })).toBeInTheDocument();
  });

  test('d841d490: .telemetry-source-grouping-note overrides .telemetry-note margin-bottom in telemetry-projection.css', async () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../styles/telemetry-projection.css'),
      'utf8',
    );
    const noteIdx = css.indexOf('.telemetry-note,');
    const groupingRule = '.telemetry-source-grouping-note {';
    const groupingIdx = css.indexOf(groupingRule);
    expect(noteIdx).toBeGreaterThan(-1);
    expect(groupingIdx).toBeGreaterThan(noteIdx);
    const block = css.slice(groupingIdx, css.indexOf('}', groupingIdx));
    expect(block).toMatch(/margin:\s*var\(--space-0\)\s+var\(--space-0\)\s+var\(--space-4\)/);

    renderPage();
    const note = await screen.findByText(/One tile per Connector \(reporting channels combined inside each tile\)/i);
    expect(note).toHaveClass('telemetry-note', 'telemetry-source-grouping-note');
    expect(note.nextElementSibling).toHaveClass('telemetry-source-groups');
  });

  test('d841d490: quick search filters tiles and sessions, Clear all resets active filters, and Key popover toggles accessibly', async () => {
    const { container } = renderPage();
    await screen.findByRole('button', { name: /Workstation Claude/i });

    // Key legend popover toggles open and closes cleanly on Escape
    const keyBtn = screen.getByRole('button', { name: 'Key' });
    await userEvent.click(keyBtn);
    expect(keyBtn).toHaveAttribute('aria-expanded', 'true');
    const popover = screen.getByRole('region', { name: 'Session key' });
    expect(within(popover).getByText('Active')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Session key' })).toBeNull();
    expect(keyBtn).toHaveAttribute('aria-expanded', 'false');

    // Quick search filters Reporting sources tiles and loaded Sessions rows
    const searchInput = screen.getByLabelText('Search sources or sessions');
    await userEvent.type(searchInput, 'Brother');
    expect(screen.getByRole('button', { name: /Brother Mac Antigravity/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Workstation Claude/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Matching “Brother” · 1 shown/i)).toBeInTheDocument();
    expect(screen.getByText('1 filter active')).toBeInTheDocument();
    expect(screen.getByText(/rhp_other/)).toBeInTheDocument();
    expect(screen.queryByText(/rhp_mine/)).toBeNull();

    // Clear all resets search + channel filter
    const chGroup = screen.getByRole('group', { name: 'Reporting channel filters' });
    await userEvent.click(within(chGroup).getByRole('button', { name: /^Codex\b/i }));
    expect(screen.getByText('2 filters active')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect((searchInput as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: /Workstation Claude/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);
  });

  test('RELAYHAL-44: Reporting sources tile and details render multi-host indicator when multiple hostnames are reported', async () => {
    const multiSources = [
      {
        ...SOURCES[0],
        device: 'Work Mac Studio',
        deviceSource: 'manual' as const,
        multipleHostnames: true,
        reportedHostnames: ['mac-a.local', 'linux-b.local'],
      },
      {
        ...SOURCES[1],
        multipleHostnames: false,
        reportedHostnames: ['tolster.local'],
      },
    ];
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/telemetry/presence')) {
        return { ok: true, status: 200, json: async () => ({ success: true, whose: 'all', canWiden: true, sources: multiSources }) } as Response;
      }
      if (url.includes('/telemetry/sessions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true, whose: 'all', canWiden: true, sessions: [],
            hiddenCount: 0, shortCount: 0, total: 0, offset: 0, nextOffset: null, nextCursor: null, shortSession: null,
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { container } = renderPage();
    const multiBtn = await screen.findByRole('button', { name: /Workstation Claude/i });
    expect(within(multiBtn).getByText('Work Mac Studio')).toBeInTheDocument();
    expect(within(multiBtn).getByText('Multiple hosts (2)')).toBeInTheDocument();

    const singleBtn = screen.getByRole('button', { name: /Tolster Codex/i });
    expect(within(singleBtn).queryByText(/Multiple hosts/i)).toBeNull();

    await userEvent.click(multiBtn);
    const details = await screen.findByRole('region', { name: 'Details for Workstation Claude (claude-code)' });
    expect(within(details).getByText('Work Mac Studio (custom)')).toBeInTheDocument();
    expect(within(details).getByRole('status')).toHaveTextContent(
      'Multiple hosts reported for this Connector (mac-a.local, linux-b.local). Consider separate Connectors per machine.',
    );

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);
  });

  test('RELAYHAL-74: Sessions nested scrollers allow vertical scroll chaining and ScrollTable bounds height at all viewports', () => {
    const sessionsCss = fs.readFileSync(path.resolve(__dirname, './SessionsPage.css'), 'utf8');
    const scrollTableCss = fs.readFileSync(path.resolve(__dirname, '../components/ui/ScrollTable.css'), 'utf8');

    expect(sessionsCss).toMatch(/\.telemetry-usage-timeline\s*\{[\s\S]*?overscroll-behavior-y:\s*auto;/);
    expect(sessionsCss).toMatch(/\.telemetry-session-usage\s*>\s*\.telemetry-session-usage-body\s*\{[\s\S]*?overscroll-behavior-y:\s*auto;/);
    expect(sessionsCss).not.toMatch(/\.telemetry-usage-timeline\s*\{[\s\S]*?overscroll-behavior:\s*contain;/);
    expect(sessionsCss).not.toMatch(/\.telemetry-session-usage\s*>\s*\.telemetry-session-usage-body\s*\{[\s\S]*?overscroll-behavior:\s*contain;/);

    const boundedIndex = scrollTableCss.indexOf('/* ── opt-in: a height-bounded inline frame');
    expect(boundedIndex).toBeGreaterThan(-1);
    const boundedSection = scrollTableCss.slice(boundedIndex);
    expect(boundedSection).toMatch(/\.scroll-table\[data-bounded\]\s*>\s*\.scroll-table-viewport\s*\{[\s\S]*?max-block-size:\s*min\(70dvh,\s*48rem\);/);
    expect(boundedSection).not.toMatch(/@container\s+scroll-table-frame\s*\(min-width:\s*768px\)/);
  });

  test('97dcad3f: omits Show retired toggle when zero retired connectors exist', async () => {
    wire();
    renderPage();
    await screen.findByRole('button', { name: /Workstation Claude/i });
    expect(screen.queryByRole('button', { name: /Show retired/i })).toBeNull();
  });

  test('97dcad3f: hides retired connectors by default in grid and dropdown, toggles Show retired (N), marks retired tiles, and resets on Clear all', async () => {
    const CONN_RETIRED = '44444444-4444-4444-8444-444444444444';
    const mixedSources = [
      ...SOURCES,
      {
        connectorId: CONN_RETIRED, connectorHandle: 'old-hermes-retired', connectorDisplayName: 'Old Hermes Retired',
        device: 'Retired Box', activeSessionCount: 0,
        accountId: 'acct-me', sourceProduct: 'hermes', adapter: 'hermes-otlp', adapterVersion: '1.0.0',
        mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-12-01', policyTier: 0, schemaVersion: '1.2',
        lastSeenAt: '2026-12-01T10:00:00.000Z', firstSeenAt: '2026-12-01T08:00:00.000Z', lastPhase: 'completed',
        eventCount: 120, sessionCount: 4, errorCount: 0, state: 'stale' as const, basis: 'envelope' as const,
        connectorRetired: true, connectorFrame: null, adapterHealth: [],
      },
    ];
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/telemetry/presence')) {
        return { ok: true, status: 200, json: async () => ({ success: true, whose: 'all', canWiden: true, sources: mixedSources }) } as Response;
      }
      if (url.includes('/telemetry/sessions')) {
        const parsed = new URL(url, 'https://board.example');
        const cid = parsed.searchParams.get('connectorId');
        const filtered = SESSIONS.filter((s) => !cid || s.connectorId === cid);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true, whose: 'all', canWiden: true, sessions: filtered,
            hiddenCount: 0, shortCount: 0, total: filtered.length, offset: 0, nextOffset: null, nextCursor: null, shortSession: null,
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { container } = renderPage();
    await screen.findByRole('button', { name: /Workstation Claude/i });

    // Top summary reflects visible (non-retired) reporting sources = 3.
    const statusLine = container.querySelector('.telemetry-status');
    expect(statusLine).toHaveTextContent(/3 reporting source\(s\)/);

    // Retired tile is hidden from grid and from Reporter select dropdown.
    expect(screen.queryByRole('button', { name: /Old Hermes Retired/i })).toBeNull();
    const reporterSelect = screen.getByLabelText('Reporter') as HTMLSelectElement;
    const optionLabels = Array.from(reporterSelect.options).map((o) => o.textContent);
    expect(optionLabels).not.toContain('Old Hermes Retired');
    expect(optionLabels).toContain('Workstation Claude');

    // Toggle pill sits in the toolbar alongside Group: None and Key.
    const toggleBtn = screen.getByRole('button', { name: 'Show retired (1)' });
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    expect(toggleBtn).not.toHaveClass('telemetry-retired-toggle--active');
    expect(toggleBtn.closest('.telemetry-toolbar-primary')).not.toBeNull();

    // Toggle ON: retired tile and dropdown option appear, count increments, pill becomes active.
    await userEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
    expect(toggleBtn).toHaveClass('telemetry-retired-toggle--active');
    expect(statusLine).toHaveTextContent(/4 reporting source\(s\)/);

    const retiredTile = screen.getByRole('button', { name: /Old Hermes Retired/i });
    expect(retiredTile).toHaveClass('telemetry-source-tile--retired');
    expect(within(retiredTile).getByText('Retired')).toBeInTheDocument();
    expect(Array.from(reporterSelect.options).map((o) => o.textContent)).toContain('Old Hermes Retired');

    // Select the retired tile -> detail card also shows Retired distinction.
    await userEvent.click(retiredTile);
    const details = await screen.findByRole('region', { name: 'Details for Old Hermes Retired (hermes)' });
    expect(within(details).getByText('Retired')).toBeInTheDocument();

    // Clear all resets Show retired back to OFF, hides retired tile & dropdown option, and restores summary count.
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    expect(toggleBtn).not.toHaveClass('telemetry-retired-toggle--active');
    expect(screen.queryByRole('button', { name: /Old Hermes Retired/i })).toBeNull();
    expect(Array.from(reporterSelect.options).map((o) => o.textContent)).not.toContain('Old Hermes Retired');
    expect(statusLine).toHaveTextContent(/3 reporting source\(s\)/);

    // Re-open, select retired in dropdown, then toggle Show retired OFF -> clears retired filter cleanly.
    await userEvent.click(toggleBtn);
    await userEvent.selectOptions(reporterSelect, CONN_RETIRED);
    expect(reporterSelect.value).toBe(CONN_RETIRED);
    await userEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    expect(reporterSelect.value).toBe('');
    expect(screen.queryByRole('button', { name: /Old Hermes Retired/i })).toBeNull();

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);
  });
});
