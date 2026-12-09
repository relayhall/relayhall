// @vitest-environment jsdom
/**
 * SEARCH RATINGS on the knowledge search console (card 9d12548f; knowledge
 * views design v5 slice S9, owner answer Q4 A; selector amendment v1.4).
 *
 * Every result shows its rank; a score bar from the source's OWN score against
 * the best possible in that mode (never `score`, and no bar for a single
 * ranking); "Words" / "Meaning"; Canonical or Wrap-up; and "Superseded", which
 * opens the newer version only when the core sealed one (a version the viewer
 * may read). Older versions are asked for only on "Show older versions".
 *
 * PARITY: ratingView renders docs/contracts/knowledge-v2/fixtures-ratings-v1.4.json
 * exactly as the CLI suite and the backend suite (REST and MCP) do.
 */
import '@testing-library/jest-dom/vitest';
import fs from 'fs';
import path from 'path';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { vi, test, expect, afterEach, beforeEach, describe } from 'vitest';
import { KnowledgePage } from './KnowledgePage';
import { authenticatedFetch } from '../utils/auth';
import {
  groupMatchView, kfBm25QueryTermCount, matchView, ratingView,
  type GroupMatchView, type KnowledgeGroup, type KnowledgeHit, type KnowledgeReading, type MatchView,
} from '../components/knowledge/knowledgeModel';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

interface RatingCase { name: string; source: { score: number }; emitted: Record<string, unknown>; view: unknown }
const FIXTURES = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../docs/contracts/knowledge-v2/fixtures-ratings-v1.4.json'), 'utf8')) as { cases: RatingCase[] };

const NOTES = 'a1111111-1111-4111-8111-111111111111';
const SOURCES = [{ id: NOTES, name: 'Team notes', slug: 'team-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] }];
const coverage = {
  consulted: [NOTES], answered: [NOTES], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [],
  truncatedResults: [], invalidResults: [], searchedCategories: [{ id: NOTES, categories: 'all' }], archive: { included: false, declaredBy: [] },
};
function hitOf(entry: RatingCase, index: number): KnowledgeHit {
  const emitted = { ...entry.emitted } as Record<string, unknown>;
  if ((emitted.superseded as { by?: unknown } | undefined)?.by === true) emitted.superseded = { by: `kh.newer-${index}` };
  return { handle: `kh.case-${index}`, title: `Case ${index + 1}`, snippet: entry.name, contentKind: 'docs', category: 'relaybrain:note',
    compartment: { id: 'c-1', label: 'Shared' }, score: entry.source.score, ...(emitted as Partial<KnowledgeHit>) } as KnowledgeHit;
}
const HITS = FIXTURES.cases.map(hitOf);

function serve(): void {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'p-1', kind: 'human', handle: 'reader', status: 'active' } });
    if (url.includes('/knowledge-sources')) return ok({ success: true, sources: SOURCES });
    if (url.includes('/knowledge-queries')) return ok({ success: true, coverage, groups: [{ sourceId: NOTES, sourceSlug: 'team-notes', results: HITS }], auditRef: 'ka_' + 'a'.repeat(32) });
    if (url.includes('/knowledge-contents')) {
      return ok({ success: true, protocol_version: 2, status: 'content', content_base64: btoa('newer window'), sha256: 'e'.repeat(64), offset: 0, totalBytes: 12, byteLength: 12, truncated: false, retrieval: { status: 'complete', reasons: [] } });
    }
    throw new Error('unexpected read ' + url);
  });
}
async function searchFor(text: string) {
  await screen.findByText(/^Searching /);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Search' })).not.toBeDisabled());
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByLabelText('Search coverage');
}
const queryBodies = () => vi.mocked(authenticatedFetch).mock.calls
  .filter(([url]) => String(url).includes('/knowledge-queries'))
  .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
const rating = (index: number) => screen.getByLabelText(`Rating of result ${index + 1}`);

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); localStorage.clear(); });

describe('ratingView: the parity fixture', () => {
  test.each(FIXTURES.cases.map((entry, index) => [entry.name, index] as const))('%s', (_name, index) => {
    expect(ratingView(HITS[index])).toEqual(FIXTURES.cases[index].view);
  });

  test('the bar is never drawn from score', () => {
    expect(ratingView({}).barPercent).toBeNull();
    expect(ratingView({ explain: { retrievers: ['lexical'], sourceScore: 0.1, sourceScoreMax: 0 , scoreKind: 'kf-weighted-rrf' } }).barPercent).toBeNull();
    expect(ratingView({ explain: { retrievers: [], sourceScore: 3, sourceScoreMax: 1, scoreKind: 'rank-agreement' } }).barPercent).toBe(100);
  });
});

describe('the console shows each rating', () => {
  test('rank, bar, Words/Meaning, Canonical or Wrap-up on every hit, in the core order', async () => {
    serve();
    render(<KnowledgePage />);
    await searchFor('needle');
    HITS.forEach((_hit, index) => expect(within(rating(index)).getByText(`Rank ${index + 1}`)).toBeInTheDocument());
    expect(screen.queryByText(/^Score:/)).toBeNull();
    const full = within(rating(0)).getByRole('meter');
    expect(full).toHaveAttribute('aria-valuenow', '100');
    expect(within(rating(0)).getByText('Words')).toBeInTheDocument();
    expect(within(rating(0)).getByText('Meaning')).toBeInTheDocument();
    expect(within(rating(0)).getByText('Canonical')).toBeInTheDocument();
    expect(within(rating(1)).getByRole('meter')).toHaveAttribute('aria-valuenow', '50');
    expect(within(rating(2)).getByText('Wrap-up')).toBeInTheDocument();
    expect(within(rating(5)).getByText('99% rank agreement')).toBeInTheDocument();
  });

  test('a single-ranking source shows no bar, only the rank', async () => {
    serve();
    render(<KnowledgePage />);
    await searchFor('needle');
    expect(within(rating(3)).queryByRole('meter')).toBeNull();
    expect(within(rating(3)).getByText('Rank 4')).toBeInTheDocument();
    expect(within(rating(4)).queryByRole('meter')).toBeNull(); // not scored (a lexical scan)
  });

  test('superseded with a readable newer version opens it in the reader; without one, the word only', async () => {
    serve();
    render(<KnowledgePage />);
    await searchFor('needle');
    expect(within(rating(7)).getByText('Superseded')).toBeInTheDocument();
    expect(within(rating(7)).queryByRole('button')).toBeNull();
    const open = within(rating(6)).getByRole('button', { name: /Superseded: open the newer version/ });
    fireEvent.click(open);
    await screen.findByText('newer window');
    const contents = vi.mocked(authenticatedFetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/knowledge-contents'));
    expect(contents.some((url) => url.includes('kh.newer-6'))).toBe(true);
  });

  test('a superseded link to an unreadable newer version is never shown', async () => {
    serve();
    render(<KnowledgePage />);
    await searchFor('needle');
    // The core sends no `by` for a version the viewer cannot read: no link, and no handle anywhere on the page.
    expect(within(rating(7)).queryByRole('button')).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/kh\.newer-7/);
  });

  test('older versions are asked for only on "Show older versions"', async () => {
    serve();
    render(<KnowledgePage />);
    await searchFor('needle');
    expect(queryBodies()[0]).not.toHaveProperty('includeSuperseded');
    fireEvent.click(screen.getByRole('button', { name: 'Show older versions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(queryBodies()).toHaveLength(2));
    expect(queryBodies()[1]).toMatchObject({ includeSuperseded: true });
  });

  test('the explain view states the rating in words', async () => {
    serve();
    render(<KnowledgePage />);
    await searchFor('needle');
    fireEvent.click(screen.getByRole('button', { name: 'Why this matched: Case 2' }));
    const explain = document.getElementById('knowledge-explain-0-1') as HTMLElement;
    expect(within(explain).getByText(/50% of the best score possible/)).toBeInTheDocument();
    expect(within(explain).getByText('Words (the text)')).toBeInTheDocument();
  });
});

interface MatchCaseV15 {
  name: string;
  query: string;
  queryTermCount: number;
  source: { score: number };
  emitted: Partial<KnowledgeHit>;
  view: MatchView;
}
interface GroupCaseV15 {
  name: string;
  reading?: KnowledgeReading;
  hits: Array<Partial<KnowledgeHit>>;
  emittedReading?: KnowledgeReading;
  view: GroupMatchView;
}
const FIXTURES_V15 = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../docs/contracts/knowledge-v2/fixtures-ratings-v1.5.json'), 'utf8'),
) as { cases: MatchCaseV15[]; groups: GroupCaseV15[] };

describe('amendment v1.5 (SR-S1 + SR-S2): matchView, groupMatchView and console parity', () => {
  test.each(FIXTURES_V15.cases.map((entry) => [entry.name, entry] as const))('case parity: %s', (_name, entry) => {
    expect(kfBm25QueryTermCount(entry.query)).toBe(entry.queryTermCount);
    expect(matchView(entry.emitted, entry.query)).toEqual(entry.view);
  });

  test.each(FIXTURES_V15.groups.map((entry) => [entry.name, entry] as const))('group parity: %s', (_name, entry) => {
    const group: Pick<KnowledgeGroup, 'results' | 'reading'> = {
      ...(entry.emittedReading ? { reading: entry.emittedReading } : {}),
      results: entry.hits.map((h, idx) => ({
        handle: `kh.g-${idx}`,
        title: `Hit ${idx + 1}`,
        snippet: 's',
        contentKind: 'docs',
        compartment: { id: 'c-1', label: 'Shared' },
        ...h,
      })),
    };
    expect(groupMatchView(group)).toEqual(entry.view);
  });

  test('renders Meaning/Words, raw BM25 in Why this matched, match.rules, reading, No strong match vs empty group, and hostile strings as text', async () => {
    const secondSource = 'b2222222-2222-4222-8222-222222222222';
    const hostileRule = 'M3: newest <img src=x onerror=alert(1)>';
    const hostileHint = 'This looks like code <script>alert(1)</script>. Search a code source.';
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
      if (url.endsWith('/principals/me')) return ok({ principal: { id: 'p-1', kind: 'human', handle: 'reader', status: 'active' } });
      if (url.includes('/knowledge-sources')) {
        return ok({
          success: true,
          sources: [
            ...SOURCES,
            { id: secondSource, name: 'Archive notes', slug: 'archive-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
          ],
        });
      }
      if (url.includes('/knowledge-queries')) {
        return ok({
          success: true,
          coverage: { ...coverage, consulted: [NOTES, secondSource], answered: [NOTES, secondSource] },
          groups: [
            {
              sourceId: NOTES,
              sourceSlug: 'team-notes',
              reading: { kinds: ['code identifier'], rules: ['R3'], hint: hostileHint, reranker: 'skipped' },
              results: [
                {
                  handle: 'kh.v15-1',
                  title: 'Fusion implementation',
                  snippet: 'Details on rrf_fuse.',
                  contentKind: 'docs',
                  category: 'relaybrain:note',
                  compartment: { id: 'c-1', label: 'Shared' },
                  score: 0.016393,
                  match: { meaning: 0.84, words: 0.5, strength: 'weak', wordScoreRaw: 6.42, rules: [hostileRule] },
                },
                {
                  handle: 'kh.v15-2',
                  title: 'Legacy note without match',
                  snippet: 'Older source row.',
                  contentKind: 'docs',
                  category: 'relaybrain:note',
                  compartment: { id: 'c-1', label: 'Shared' },
                  score: 0.016129,
                },
              ],
            },
            {
              sourceId: secondSource,
              sourceSlug: 'archive-notes',
              reading: { kinds: ['date'], rules: ['R4'], hint: 'Older material may be in the archive: include archive' },
              results: [],
            },
          ],
          auditRef: 'ka_' + 'b'.repeat(32),
        });
      }
      throw new Error('unexpected read ' + url);
    });

    const { container } = render(<KnowledgePage />);
    await searchFor('rrf_fuse score');

    fireEvent.click(screen.getByRole('radio', { name: 'By source' }));
    const firstGroup = screen.getByRole('region', { name: 'Team notes' });
    expect(within(firstGroup).getByText('Read as: code identifier')).toBeInTheDocument();
    expect(within(firstGroup).getByText('R3')).toBeInTheDocument();
    expect(within(firstGroup).getByText('re-ranker not applied')).toBeInTheDocument();
    expect(within(firstGroup).getByText(hostileHint)).toBeInTheDocument();
    expect(within(firstGroup).getByText('No strong match')).toBeInTheDocument();

    expect(within(rating(0)).getByText('Rank 1')).toBeInTheDocument();
    expect(within(rating(0)).getByText('Meaning 0.84 · Words 2 of 4')).toBeInTheDocument();
    expect(within(rating(0)).getByText(hostileRule)).toBeInTheDocument();
    expect(within(rating(1)).getByText('Rank 2')).toBeInTheDocument();
    expect(within(rating(1)).getByText('not measured')).toBeInTheDocument();
    expect(screen.queryByText(/^Score:/)).toBeNull();

    // Empty group keeps "No matching authorized results." and never shows "No strong match".
    const emptyGroup = screen.getByRole('region', { name: 'Archive notes' });
    expect(within(emptyGroup).getByText('No matching authorized results.')).toBeInTheDocument();
    expect(within(emptyGroup).queryByText('No strong match')).toBeNull();
    expect(within(emptyGroup).getByText('Read as: date')).toBeInTheDocument();

    // Full-reader wordScoreRaw is shown in the detail ("Why this matched") view.
    fireEvent.click(screen.getByRole('button', { name: 'Why this matched: Fusion implementation' }));
    const explain = document.getElementById('knowledge-explain-0-0') as HTMLElement;
    expect(within(explain).getByText('Meaning 0.84 · Words 2 of 4 · raw BM25 6.42')).toBeInTheDocument();
    expect(within(explain).getByText(hostileRule)).toBeInTheDocument();

    // Hostile HTML in reading.hint and match.rules was rendered strictly as text.
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });
});
