// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import axe from 'axe-core';
import { KnowledgeProcessingSection } from './KnowledgeProcessingSection';
import { formatDuration, itemSearchState, progressRatio, type ProcessingStatus } from './knowledgeProcessing';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

// The axe walk outgrows vitest's 5 s default on a loaded runner; bounded per file
// (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const SOURCE = '10a45c32-2bce-46b6-9474-48fc0c8d5ba1';
const REPORT = 'c18d9e38-d9e9-4c26-bc7b-8388b0770637';
const TASK = '33007e73-93a7-4a46-a6bc-33261486dd50';
const NOTE = 'ab'.repeat(16);

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

function pipeline(name: 'board' | 'notes' | 'documents', over: Partial<Record<string, number>> = {}) {
  return {
    name, queued: 0, running: 0, retrying: 0, failed: 0, done: 0, completedLastHour: 0,
    secondsPerItem: 2, etaSeconds: 0, oldestPendingAt: null, ...over,
  };
}

function snapshot(over: Partial<Extract<ProcessingStatus, { available: true }>> = {}): ProcessingStatus {
  return {
    available: true,
    updatedAt: '2026-12-11T11:55:07Z',
    stale: false,
    state: 'idle',
    pending: 0,
    etaSeconds: 0,
    pipelines: [pipeline('board', { done: 45, completedLastHour: 15 }), pipeline('notes', { done: 3 }), pipeline('documents')],
    inventory: {
      items: 3, chunks: 6, vectors: 5,
      byCategory: [
        { category: 'relayhall:report', items: 1, chunks: 2, vectors: 2 },
        { category: 'relayhall:task', items: 1, chunks: 3, vectors: 2 },
        { category: 'relaybrain:note', items: 1, chunks: 1, vectors: 1 },
      ],
    },
    items: [
      { kind: 'report', id: REPORT, title: 'Board report', version: 1, updatedAt: '2026-12-11T11:24:27Z', chunks: 2, vectors: 2 },
      { kind: 'task', id: 'aaee2e16-d4a1-48fb-8acc-7e6fca7483b6', title: 'Board task', version: 2, updatedAt: null, chunks: 3, vectors: 2 },
      { kind: 'task', id: TASK, version: 2, updatedAt: '2026-12-11T11:24:26Z', chunks: 3, vectors: 2 },
      { kind: 'note', id: NOTE, version: 1, updatedAt: '2026-12-10T21:56:57Z', chunks: 1, vectors: 1 },
    ],
    itemsTruncated: false,
    ...over,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.mocked(authenticatedFetch).mockReset();
});

describe('knowledgeProcessing helpers', () => {
  test('formatDuration reads as minutes and seconds', () => {
    expect(formatDuration(0)).toBe('0 s');
    expect(formatDuration(0.4)).toBe('under a second');
    expect(formatDuration(45)).toBe('45 s');
    expect(formatDuration(200)).toBe('3 min 20 s');
    expect(formatDuration(7500)).toBe('2 h 5 min');
  });

  test('progress is the finished share of the current work, and full when idle', () => {
    const s = snapshot() as Extract<ProcessingStatus, { available: true }>;
    expect(progressRatio(s)).toBe(1);
    expect(progressRatio({ ...s, pending: 5 })).toBe(15 / 20);
    expect(progressRatio({ pending: 4, pipelines: [] })).toBe(0);
  });

  test('an item is searchable only when every chunk has a vector', () => {
    expect(itemSearchState({ kind: 'note', id: NOTE, version: 1, updatedAt: null, chunks: 2, vectors: 2 })).toBe('searchable');
    expect(itemSearchState({ kind: 'note', id: NOTE, version: 1, updatedAt: null, chunks: 2, vectors: 1 })).toBe('keyword');
    expect(itemSearchState({ kind: 'note', id: NOTE, version: 1, updatedAt: null, chunks: 0, vectors: 0 })).toBe('empty');
  });
});

describe('KnowledgeProcessingSection', () => {
  test('idle: a full bar, an empty queue, the inventory and titled board items', async () => {
    const { container } = render(<MemoryRouter><KnowledgeProcessingSection sourceId={SOURCE} initial={snapshot()} /></MemoryRouter>);
    expect(screen.getByRole('progressbar', { name: 'Processing progress' })).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByText('Queue empty, nothing running')).toBeInTheDocument();
    expect(screen.getByText('Nothing to wait for')).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'Board reports' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Board report' })).toHaveAttribute('href', `/reports/${REPORT}`);
    expect(screen.queryByText(new RegExp(TASK.slice(0, 8)))).not.toBeInTheDocument();
    expect(screen.queryByText(new RegExp(NOTE.slice(0, 8)))).not.toBeInTheDocument();
    expect(screen.getByText('Keyword only')).toBeInTheDocument();
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  test('working: the ETA counts down between refreshes, and the card refreshes itself', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const working = snapshot({
      state: 'working', pending: 5, etaSeconds: 30,
      pipelines: [pipeline('board', { queued: 4, running: 1, completedLastHour: 15, etaSeconds: 30 }), pipeline('notes'), pipeline('documents')],
      items: [],
    });
    vi.mocked(authenticatedFetch).mockResolvedValue(ok({
      sourceId: SOURCE, sourceName: 'RelayBrain', audience: 'estate', supported: true,
      broker: { reachable: false, asOf: null }, digestion: { available: true }, processing: snapshot({ items: [] }),
    }));
    render(<MemoryRouter><KnowledgeProcessingSection sourceId={SOURCE} initial={working} /></MemoryRouter>);
    expect(screen.getByText('5 items in the queue')).toBeInTheDocument();
    expect(screen.getByText('About 30 s left')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '75');
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(screen.getByText('About 25 s left')).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(5_000); });
    await act(async () => { await Promise.resolve(); });
    vi.useRealTimers();
    await waitFor(() => expect(screen.getByText('Queue empty, nothing running')).toBeInTheDocument());
    expect(vi.mocked(authenticatedFetch).mock.calls[0][0]).toContain(`/knowledge-source-content-statistics/${SOURCE}`);
  });

  test('retries after an unavailable refresh and clears stale rows on access loss', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    vi.mocked(authenticatedFetch)
      .mockRejectedValueOnce(new Error('temporarily offline'))
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({}) } as Response);
    render(<MemoryRouter><KnowledgeProcessingSection sourceId={SOURCE} initial={snapshot()} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Board report' })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText('Status not updated recently')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Board report' })).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText('Processing status is unavailable for this source.')).toBeInTheDocument();
  });

  test('stale and unavailable snapshots say so', () => {
    const { unmount } = render(<MemoryRouter><KnowledgeProcessingSection sourceId={SOURCE} initial={snapshot({ stale: true })} /></MemoryRouter>);
    expect(screen.getByText('Status not updated recently')).toBeInTheDocument();
    unmount();
    render(<MemoryRouter><KnowledgeProcessingSection sourceId={SOURCE} initial={{ available: false, reason: 'missing' }} /></MemoryRouter>);
    expect(screen.getByText('The ingest worker has not reported its queue yet.')).toBeInTheDocument();
  });

  test('the type filter and the text filter narrow the list', async () => {
    render(<MemoryRouter><KnowledgeProcessingSection sourceId={SOURCE} initial={snapshot()} /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Board report' });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'task' } });
    expect(screen.queryByRole('link', { name: 'Board report' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Board task' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Filter'), { target: { value: 'report' } });
    expect(screen.getByRole('link', { name: 'Board report' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Board task' })).not.toBeInTheDocument();
  });
});
