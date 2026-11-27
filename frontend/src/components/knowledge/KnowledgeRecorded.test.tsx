// @vitest-environment jsdom
/**
 * THE STATUS PANEL'S RECORDED FIGURES (card 1fd5de08, F14 line 3, slice F14-3c;
 * design sections 3.1 and 3.4).
 *
 * The section reads GET /knowledge-source-statistics only when the viewer opens
 * it, and shows what the core answered and nothing else: whose searches the
 * figures count as the core decided it, the queries per UTC day, and each
 * source's share reached, with a refusal counted on its own and never as a
 * failure, and no share at all (never 0%) for a source nobody asked. A refusal
 * of the read says "not available"; any other failure offers Retry.
 *
 * The stand-in answers below copy the key lists the live suite pins
 * (backend knowledgeStatistics.test.ts, "(A) answers exactly the documented keys").
 */
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { vi, test, expect, afterEach, beforeEach, describe } from 'vitest';
import { KnowledgeRecorded } from './KnowledgeRecorded';
import { RECORDED_WINDOW_TEXT, dayLabel, refusedText, shareText, type RecordedSource } from './knowledgeStatistics';
import { authenticatedFetch } from '../../utils/auth';
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const NOTES = 'a1111111-1111-4111-8111-111111111111';
const FILES = 'b2222222-2222-4222-8222-222222222222';
const DAYS = ['2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27'];
const row = (sourceId: string, name: string, extra: Partial<RecordedSource> = {}): RecordedSource => ({
  sourceId, name, inProcess: false,
  reached: { searches: 0, gets: 0 }, sourceFailure: { searches: 0, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 }, shareReached: null,
  ...extra,
});
const answer = (audience: 'estate' | 'own', sources: RecordedSource[]) => ({
  success: true, schemaVersion: 'rh.knowledge.statistics/1', audience, windowDays: 7, timeZone: 'UTC',
  windowStart: `${DAYS[0]}T00:00:00.000Z`, recordedBy: 'As recorded by the core; a search whose audit write failed is not counted.',
  days: DAYS.map((date, i) => ({ date, queries: i === 6 ? 5 : i === 2 ? 1 : 0 })),
  sources,
});
const NOTES_ROW = row(NOTES, 'Team notes', {
  reached: { searches: 3, gets: 1 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 2, gets: 0 }, shareReached: 0.8,
});
const FILES_ROW = row(FILES, 'Design files');

type Reply = { status: number; body: unknown };
let replies: Reply[];
const reply = (r: Reply) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body }) as Response;
beforeEach(() => {
  replies = [{ status: 200, body: answer('own', [NOTES_ROW, FILES_ROW]) }];
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/knowledge-source-statistics')) return reply(replies.shift() ?? replies[0] ?? { status: 500, body: {} });
    throw new Error('unexpected read ' + url);
  });
});
afterEach(() => { cleanup(); vi.mocked(authenticatedFetch).mockReset(); });

const reads = () => vi.mocked(authenticatedFetch).mock.calls.map(([url]) => String(url).replace(/^.*\/api/, ''));
async function open() {
  fireEvent.click(screen.getByRole('button', { name: 'Show recorded figures' }));
  await screen.findByRole('table');
}

describe('the recorded figures', () => {
  test('reads nothing until the viewer opens them, then reads the statistics once', async () => {
    render(<KnowledgeRecorded />);
    expect(screen.getByRole('heading', { name: 'Last 7 days, as recorded by the core' })).toBeTruthy();
    expect(reads()).toEqual([]);
    await open();
    expect(reads()).toEqual(['/knowledge-source-statistics']);
  });

  test('shows the queries per UTC day, with the total in the caption', async () => {
    render(<KnowledgeRecorded />);
    await open();
    const table = screen.getByRole('table');
    expect(within(table).getByText('Queries per day: 6 in 7 days')).toBeTruthy();
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(7);
    expect(rows.map((r) => within(r).getByRole('cell').textContent)).toEqual(['0', '0', '1', '0', '0', '0', '5']);
    expect(within(rows[6]).getByRole('rowheader').textContent).toBe(dayLabel('2026-10-27'));
    // The window is named, and named apart from the Sources tab's rolling 168 hours.
    expect(screen.getByText((text) => text.includes(RECORDED_WINDOW_TEXT))).toBeTruthy();
    expect(RECORDED_WINDOW_TEXT).toMatch(/UTC.*168 hours/);
  });

  test('says whose searches the figures count exactly as the core answered: the viewer\'s own, or every caller\'s', async () => {
    render(<KnowledgeRecorded />);
    await open();
    expect(screen.getByText(/Your own searches and reads, and those of your own Connectors and Agents\./)).toBeTruthy();
    expect(screen.queryByText(/Every caller's searches/)).toBeNull();
    cleanup();
    replies = [{ status: 200, body: answer('estate', [NOTES_ROW]) }];
    render(<KnowledgeRecorded />);
    await open();
    expect(screen.getByText(/Every caller's searches and reads, because you are an administrator\./)).toBeTruthy();
  });

  test('shows each source the core listed with its share reached, a refusal apart, and no share for a source nobody asked', async () => {
    render(<KnowledgeRecorded />);
    await open();
    const list = screen.getByRole('list', { name: 'Share reached per source' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => within(item).getByRole('heading', { level: 4 }).textContent)).toEqual(['Team notes', 'Design files']);
    expect(within(items[0]).getByText('Reached 80% of the time: 4 of 5 requests answered, 1 failed.')).toBeTruthy();
    expect(within(items[0]).getByText('2 requests were refused by the source; a refusal is not counted as a failure.')).toBeTruthy();
    expect(within(items[1]).getByText('Not asked in 7 days.')).toBeTruthy();
    expect(items[1].textContent).not.toMatch(/0%/);
    expect(within(items[1]).queryByText(/refused/)).toBeNull();
  });

  test('a refused read says the figures are not available, with no Retry', async () => {
    replies = [{ status: 403, body: { success: false, code: 'KNOWLEDGE_STATISTICS_REQUIRES_SESSION' } }];
    render(<KnowledgeRecorded />);
    fireEvent.click(screen.getByRole('button', { name: 'Show recorded figures' }));
    expect(await screen.findByText('The recorded figures are not available to you.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  test('a failed read is an error with Retry, never a table of zeros, and Retry reads again', async () => {
    replies = [{ status: 500, body: { success: false } }, { status: 200, body: answer('own', [NOTES_ROW]) }];
    render(<KnowledgeRecorded />);
    fireEvent.click(screen.getByRole('button', { name: 'Show recorded figures' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('The recorded figures could not be loaded.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByRole('table');
    expect(reads()).toEqual(['/knowledge-source-statistics', '/knowledge-source-statistics']);
  });

  test('an answer that is not the figures is a failed read', async () => {
    replies = [{ status: 200, body: { success: true, audience: 'estate' } }];
    render(<KnowledgeRecorded />);
    fireEvent.click(screen.getByRole('button', { name: 'Show recorded figures' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByText(/Every caller's/)).toBeNull();
  });
});

describe('the words', () => {
  test('the percentage is floored, so a source that failed once never reads 100%', () => {
    expect(shareText(row(NOTES, 'n', { reached: { searches: 999, gets: 0 }, sourceFailure: { searches: 1, gets: 0 }, shareReached: 0.999 })))
      .toBe('Reached 99% of the time: 999 of 1000 requests answered, 1 failed.');
  });

  test('a share is never shown for a source nothing was dialled at, and a source that only failed reads 0%', () => {
    expect(shareText(row(NOTES, 'n'))).toBe('Not asked in 7 days.');
    expect(shareText(row(NOTES, 'n', { refusedForCaller: { searches: 3, gets: 0 } }))).toBe('No answered or failed requests in 7 days.');
    expect(shareText(row(NOTES, 'n', { sourceFailure: { searches: 1, gets: 1 }, shareReached: 0 })))
      .toBe('Reached 0% of the time: 0 of 2 requests answered, 2 failed.');
    expect(shareText(row(NOTES, 'n', { reached: { searches: 1, gets: 0 }, shareReached: 1 })))
      .toBe('Reached 100% of the time: 1 of 1 request answered, 0 failed.');
  });

  test('a refusal is named only when there was one, and never as a failure', () => {
    expect(refusedText(row(NOTES, 'n'))).toBeNull();
    expect(refusedText(row(NOTES, 'n', { refusedForCaller: { searches: 0, gets: 1 } })))
      .toBe('1 request was refused by the source; a refusal is not counted as a failure.');
  });

  test('a day is read in UTC, so it never shifts to the day before', () => {
    expect(dayLabel('2026-10-27')).toContain('27');
    expect(dayLabel('not-a-date')).toBe('not-a-date');
  });
});
