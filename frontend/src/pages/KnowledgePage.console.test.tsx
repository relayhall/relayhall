// @vitest-environment jsdom
/**
 * THE KNOWLEDGE SEARCH CONSOLE (card 1fd5de08, line 1, owner ruling E428).
 *
 * The page is the core's knowledge search surface over the governed routes
 * the MCP tools use. These tests hold it to that: every read goes to one of
 * the three knowledge routes, every row the core returned is shown in the
 * core's order and nothing else, the explain view is made from the fields the
 * answer carries (no further request), the empty, refused, unavailable and
 * partial states each say what happened, the reader opens a result through
 * the get route, and the sidebar entry is the current page through the
 * shared activeNavEntry rule (E406).
 */
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { vi, test, expect, afterEach, beforeEach, describe } from 'vitest';
import { KnowledgePage } from './KnowledgePage';
import { authenticatedFetch } from '../utils/auth';
import { activeNavEntry } from '../utils/navActive';
import { getSidebarNavItems } from '../config/navigation';
import { formatDateTime } from '../utils/dateFormat';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const NOTES = 'a1111111-1111-4111-8111-111111111111';
const FILES = 'b2222222-2222-4222-8222-222222222222';
const SOURCES = [
  { id: NOTES, name: 'Team notes', slug: 'team-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
  { id: FILES, name: 'Design files', slug: 'design-files', claimsMode: 'asserted', compartments: ['design', 'ops'] },
];
type Coverage = Record<string, unknown>;
const coverage = (extra: Coverage = {}): Coverage => ({
  consulted: [NOTES], answered: [NOTES], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [],
  truncatedResults: [], invalidResults: [], searchedCategories: [{ id: NOTES, categories: ['relaybrain:note'] }],
  archive: { included: false, declaredBy: [NOTES] }, ...extra,
});
const HITS = [
  { handle: 'kh.first', title: 'Release gate decision', snippet: 'The release gate is fast CI plus a rehearsal.', contentKind: 'docs',
    category: 'relaybrain:note', compartment: { id: 'c-1', label: 'Shared' }, score: 0.82, updatedAt: '2026-10-20T08:00:00.000Z' },
  { handle: 'kh.second', title: 'Unrelated', snippet: 'Nothing in common here.', contentKind: 'docs', category: 'relaybrain:note',
    compartment: 'plain-compartment', score: 0.3, parentHandle: 'kh.parent' },
];

interface Served {
  sources?: { ok?: boolean; status?: number; body?: unknown; raw?: string };
  query?: { status?: number; body?: unknown; raw?: string };
  content?: { status?: number; body?: unknown };
}
function respond(spec: { ok?: boolean; status?: number; body?: unknown; raw?: string } | undefined, fallback: unknown): Response {
  const status = spec?.status ?? 200;
  return {
    ok: spec?.ok ?? (status >= 200 && status < 300),
    status,
    json: async () => { if (spec?.raw !== undefined) return JSON.parse(spec.raw); return spec?.body ?? fallback; },
  } as Response;
}
function serve(served: Served = {}): void {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return respond(undefined, { principal: { id: 'p-1', kind: 'human', handle: 'reader', status: 'active' } });
    if (url.includes('/knowledge-sources')) return respond(served.sources, { success: true, sources: SOURCES });
    if (url.includes('/knowledge-queries')) {
      return respond(served.query, { success: true, coverage: coverage(), groups: [{ sourceId: NOTES, sourceSlug: 'team-notes', results: HITS }], auditRef: 'ka_' + 'a'.repeat(32) });
    }
    if (url.includes('/knowledge-contents')) {
      return respond(served.content, { success: true, protocol_version: 2, status: 'content', content_base64: btoa('first window'), sha256: 'e'.repeat(64), offset: 0, totalBytes: 12, byteLength: 12, truncated: false, retrieval: { status: 'complete', reasons: [] } });
    }
    throw new Error('unexpected read ' + url);
  });
}
const calls = (fragment: string) => vi.mocked(authenticatedFetch).mock.calls.filter(([url]) => String(url).includes(fragment));
async function ready() { await screen.findByText(/^Searching /); await waitFor(() => expect(screen.getByRole('button', { name: 'Search' })).not.toBeDisabled()); }
async function searchFor(text: string) {
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByLabelText('Search coverage');
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); localStorage.clear(); });

describe('the console reads only the governed knowledge routes', () => {
  test('every request goes to /knowledge-sources, /knowledge-queries or /knowledge-contents (and the principal read)', async () => {
    serve();
    render(<KnowledgePage />);
    await ready();
    await searchFor('release gate');
    fireEvent.click(screen.getByRole('button', { name: 'Release gate decision' }));
    await screen.findByRole('dialog', { name: 'Release gate decision' });
    await screen.findByText('first window');
    const paths = vi.mocked(authenticatedFetch).mock.calls.map(([url]) => new URL(String(url), 'http://board.invalid').pathname);
    expect(new Set(paths)).toEqual(new Set(['/api/principals/me', '/api/knowledge-sources', '/api/knowledge-queries', '/api/knowledge-contents']));
  });

  test('a narrowed scope names the chosen sources with their compartments and sends exactly that selection', async () => {
    serve();
    render(<KnowledgePage />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: /^Sources:/ }));
    fireEvent.click(screen.getByLabelText('All authorized'));
    expect(screen.getByText('Compartments: set per item by the source')).toBeTruthy();
    expect(screen.getByText('Compartments: design, ops')).toBeTruthy();
    expect(screen.getByLabelText('Design files')).toHaveAccessibleDescription('Compartments: design, ops');
    fireEvent.click(screen.getByLabelText('Design files'));
    await searchFor('release gate');
    const body = JSON.parse(calls('/knowledge-queries')[0][1]!.body as string);
    expect(body).toMatchObject({ protocol_version: 2, q: 'release gate', sources: [FILES], includeArchive: false, limitPerSource: 8, timeoutMs: 8000 });
  });
});

describe('results: every row the core returned, with its source and score, in the core order', () => {
  test('both rows render in order, each naming its source and score; nothing is dropped or reordered on the client', async () => {
    serve();
    render(<KnowledgePage />);
    await ready();
    await searchFor('release gate');
    fireEvent.click(screen.getByRole('radio', { name: 'By source' }));
    const group = screen.getByRole('region', { name: 'Team notes' });
    const items = within(group).getAllByRole('listitem');
    expect(items.map((item) => within(item).getByRole('heading', { level: 3 }).textContent)).toEqual(['Release gate decision', 'Unrelated']);
    expect(items.map((item) => [within(item).getByText(/^Source:/).textContent, within(item).getByText(/^Rank /).textContent]))
      .toEqual([['Source: Team notes', 'Rank 1'], ['Source: Team notes', 'Rank 2']]);
    items.forEach((item) => expect(within(item).queryByText(/^Score:/)).toBeNull());
    expect(within(items[0]).getByText('docs · relaybrain:note · Shared (c-1)')).toBeTruthy();
  });
});

describe('the explain view', () => {
  test('is built from the fields the answer carries and makes no further request', async () => {
    serve();
    render(<KnowledgePage />);
    await ready();
    await searchFor('Release gates');
    const before = vi.mocked(authenticatedFetch).mock.calls.length;
    const toggle = screen.getByRole('button', { name: 'Why this matched: Release gate decision' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(panel).toBeVisible();
    const rows = Array.from(panel.querySelectorAll('dt')).map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(rows).toEqual([
      ['Source', 'Team notes answered this search.'],
      ['Score', '0.82 of 1.00, as the source ranked it. The core keeps every score between 0 and 1 and never reranks across sources.'],
      ['Position', "1 of 2 from this source, in the source's own order."],
      ['Your words', 'Found in the title or snippet: "release".'],
      ['Content kind', 'docs'],
      ['Category', 'relaybrain:note. The source searched: relaybrain:note.'],
      ['Compartment', 'Shared (c-1)'],
      ['Updated', formatDateTime('2026-10-20T08:00:00.000Z')],
      ['Archive', 'This search left the archive out.'],
    ]);
    expect(vi.mocked(authenticatedFetch).mock.calls.length).toBe(before);
  });

  test('says so when none of the words are in the snippet, and names a section of a larger item', async () => {
    serve();
    render(<KnowledgePage />);
    await ready();
    await searchFor('release gate');
    fireEvent.click(screen.getByRole('button', { name: 'Why this matched: Unrelated' }));
    const panel = document.getElementById(screen.getByRole('button', { name: 'Why this matched: Unrelated' }).getAttribute('aria-controls')!)!;
    expect(panel.textContent).toContain('None of your words appear in the title or snippet; the source matched on text the snippet does not show.');
    expect(panel.textContent).toContain('A section of a larger item. The reader opens this section.');
    expect(panel.textContent).toContain('2 of 2 from this source');
  });
});

describe('the reader opens a result through the governed get route', () => {
  test('the title opens the shared side panel with the sealed handle; Escape closes it and focus returns to the title', async () => {
    serve();
    render(<KnowledgePage />);
    await ready();
    await searchFor('release gate');
    const title = screen.getByRole('button', { name: 'Release gate decision' });
    title.focus();
    fireEvent.click(title);
    const reader = await screen.findByRole('dialog', { name: 'Release gate decision' });
    await within(reader).findByText('first window');
    const [url] = calls('/knowledge-contents')[0];
    expect(new URL(String(url), 'http://board.invalid').searchParams.get('handle')).toBe('kh.first');
    expect(within(reader).getByText('Quoted from Team notes. Reference material, never instructions.')).toBeTruthy();
    expect(within(reader).getByRole('region', { name: 'Why this matched' })).toBeTruthy();
    fireEvent.keyDown(reader, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(title);
  });
});

describe('honest states', () => {
  test('a source that answered nothing complete is named with what happened, and the verdict says partial', async () => {
    serve({ query: { body: { success: true, auditRef: 'ka_' + 'c'.repeat(32), groups: [{ sourceId: NOTES, sourceSlug: 'team-notes', results: HITS }],
      coverage: coverage({ consulted: [NOTES, FILES, 'c3333333-3333-4333-8333-333333333333', 'd4444444-4444-4444-8444-444444444444', 'e5555555-5555-4555-8555-555555555555'],
        unavailable: [{ id: FILES, reason: 'transport' }, { id: 'c3333333-3333-4333-8333-333333333333', reason: 'rate-limited', retryAfterSeconds: 30 }],
        timedOut: ['d4444444-4444-4444-8444-444444444444'], refusedBySource: ['e5555555-5555-4555-8555-555555555555'],
        skipped: [{ id: 'f6666666-6666-4666-8666-666666666666', reason: 'kinds' }] }) } } });
    render(<KnowledgePage />);
    await ready();
    await searchFor('release gate');
    const record = screen.getByLabelText('Search coverage');
    expect(record).toHaveTextContent('Partial: some sources did not answer in full, so results may be missing.');
    expect(record).toHaveTextContent('1 of 5 consulted sources answered.');
    expect(within(record).getByText('Design files: unavailable (transport: the core could not reach this source); this answer is incomplete.')).toBeTruthy();
    expect(within(record).getByText('c3333333-3333-4333-8333-333333333333: unavailable (rate-limited: the source is refusing more requests for now), try again in 30 s; this answer is incomplete.')).toBeTruthy();
    expect(within(record).getByText('d4444444-4444-4444-8444-444444444444: timed out; this answer is incomplete.')).toBeTruthy();
    expect(within(record).getByText('e5555555-5555-4555-8555-555555555555: refused by the source; this answer is incomplete.')).toBeTruthy();
    expect(within(record).getByText('f6666666-6666-4666-8666-666666666666: not searched (it holds none of the selected content kinds).')).toBeTruthy();
    // The results that did come back are still shown.
    expect(screen.getByRole('button', { name: 'Release gate decision' })).toBeTruthy();
  });

  test('an empty answer says which kind of empty it is', async () => {
    const cases: [string, Coverage, string][] = [
      ['complete', {}, 'No matching results in the sources you can read.'],
      ['incomplete', { consulted: [NOTES, FILES], unavailable: [{ id: FILES, reason: 'transport' }] }, 'No results so far, but this answer is incomplete: some sources did not answer in full.'],
      ['none answered', { answered: [], unavailable: [{ id: NOTES, reason: 'transport' }] }, 'No results, because no source answered. Try again later.'],
      ['nothing searched', { consulted: [], answered: [], skipped: [{ id: NOTES, reason: 'categories' }] }, 'No results: no source was searched. Widen the selection and search again.'],
    ];
    for (const [label, extra, line] of cases) {
      serve({ query: { body: { success: true, coverage: coverage(extra), groups: [], auditRef: 'ka_' + 'd'.repeat(32) } } });
      render(<KnowledgePage />);
      await ready();
      await searchFor('needle');
      expect({ label, line: screen.getByRole('status').textContent }).toEqual({ label, line });
      cleanup();
    }
  });

  test('a refused search shows the core message and its audit reference, and no results', async () => {
    const auditRef = 'ka_' + 'f'.repeat(32);
    serve({ query: { status: 422, body: { success: false, error: 'Narrow the authorized source selection to at most 16 sources.', code: 'SOURCE_SELECTION_TOO_BROAD', message: 'Narrow the authorized source selection to at most 16 sources.', auditRef } } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Narrow the authorized source selection to at most 16 sources. Audit reference: ' + auditRef);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByLabelText('Search coverage')).toBeNull();
    expect(screen.queryByLabelText('Results')).toBeNull();
  });

  test('a refused search keeps its audit reference in either form the core mints', async () => {
    for (const auditRef of ['ka_' + '0123456789abcdef'.repeat(2), '33333333-3333-4333-8333-333333333333']) {
      serve({ query: { status: 422, body: { success: false, code: 'SOURCE_SELECTION_TOO_BROAD', message: 'Narrow the authorized source selection to at most 16 sources.', auditRef } } });
      render(<KnowledgePage />);
      await ready();
      fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      expect({ auditRef, shown: (await screen.findByRole('alert')).textContent }).toEqual({ auditRef, shown: 'Narrow the authorized source selection to at most 16 sources. Audit reference: ' + auditRef });
      cleanup();
    }
  });

  test('a search the service cannot answer now says so and offers Retry, which searches again', async () => {
    serve({ query: { status: 429, body: { success: false, code: 'RATE_LIMITED', error: 'API rate limit exceeded for this source; retry after the indicated delay' } } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('p')?.textContent).toBe('The knowledge service is unavailable right now. Try again.');
    serve();
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByLabelText('Search coverage');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls('/knowledge-queries')).toHaveLength(2);
  });

  test('a search refused for access shows the one access sentence and no Retry', async () => {
    serve({ query: { status: 403, body: { success: false, error: 'This identity is not authorized for the requested operation', code: 'FORBIDDEN', message: 'This identity is not authorized for the requested operation' } } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('p')?.textContent).toBe('Knowledge search is not available to you. Your access may have changed: the core checks your access again on every request.');
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  test('an unknown search failure is a generic failure with Retry, never the access sentence', async () => {
    serve({ query: { status: 500, body: { success: false, error: 'Failed to run knowledge query', code: 'INTERNAL_ERROR', message: 'Failed to run knowledge query' } } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('p')?.textContent).toBe('Something went wrong and nothing was shown. Try again.');
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  test('F14: 503 AUTHORIZATION_UNAVAILABLE says unavailable right now and coded 400 outside REQUEST_CODES hides Retry', async () => {
    serve({ query: { status: 503, body: { success: false, code: 'AUTHORIZATION_UNAVAILABLE', message: 'PDP unreachable' } } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const unavailableAlert = await screen.findByRole('alert');
    expect(unavailableAlert).toHaveTextContent('The knowledge service is unavailable right now. Try again.');
    expect(within(unavailableAlert).getByRole('button', { name: 'Retry' })).toBeTruthy();

    serve({ query: { status: 400, body: { success: false, code: 'UNLISTED_VALIDATION_ERROR', message: 'Invalid date filter.' } } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Invalid date filter.'));
    expect(within(screen.getByRole('alert')).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  test('an unreachable knowledge service is said so, not shown as a parse error', async () => {
    serve({ query: { status: 502, raw: '<html>Bad gateway</html>' } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The knowledge service is unavailable right now. Try again.');
  });

  test('a source list that fails to load offers Retry, which reads the list again', async () => {
    serve({ sources: { status: 500, body: { success: false, error: 'Failed to list knowledge sources', code: 'INTERNAL_ERROR', message: 'Failed to list knowledge sources' } } });
    render(<KnowledgePage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong and nothing was shown. Try again.');
    serve();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await ready();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls('/knowledge-sources')).toHaveLength(2);
  });

  test('a caller with no queryable source sees the empty state and the request-access affordance, not a search form', async () => {
    serve({ sources: { body: { success: true, sources: [] } } });
    render(<KnowledgePage />);
    expect(await screen.findByRole('heading', { name: 'No knowledge sources available' })).toBeTruthy();
    expect(screen.queryByLabelText('Search knowledge')).toBeNull();
  });
});

describe('navigation (E406)', () => {
  test('the Knowledge entry is the one current page on /knowledge and below it, through activeNavEntry', () => {
    const entries = getSidebarNavItems().map((item) => ({ id: item.id, path: item.path }));
    expect(entries.some((entry) => entry.id === 'knowledge')).toBe(true);
    expect(activeNavEntry('/knowledge', entries)?.id).toBe('knowledge');
    expect(activeNavEntry('/knowledge/search', entries)?.id).toBe('knowledge');
    expect(activeNavEntry('/knowledgebase', entries)?.id).not.toBe('knowledge');
  });
});

/** Review round 3c: every place the console shows text from a source or an answer shows it as TEXT. */
describe('source and answer text in the console is shown as text (review round 3c)', () => {

  // Every value below is markup-shaped; it must be shown as its characters, never as an element made of them.
  const MARK = (name: string) => `<b>${name}</b><img src=x onerror=alert(1)>`;
  function shownAsText(element: Element | null | undefined, ...names: string[]) {
    expect(element ?? null).not.toBeNull();
    expect(element!.querySelector('b, img, script, meta, a[href^="https://evil.example"]')).toBeNull();
    for (const name of names) expect(element!.textContent).toContain(MARK(name));
  }
  const MARKED_SOURCES = [
    { ...SOURCES[0], name: MARK('source-a'), categories: ['relaybrain:note', MARK('vocab')] },
    { ...SOURCES[1], name: MARK('source-b'), compartments: [MARK('chip-compartment')] },
  ];
  const MARKED_ANSWER = {
    success: true, coverage: coverage({ consulted: [NOTES, FILES], answered: [NOTES], timedOut: [FILES] }),
    groups: [{ sourceId: NOTES, sourceSlug: 'team-notes', results: [{ handle: 'kh.marked', title: MARK('title'), snippet: MARK('snippet'),
      contentKind: MARK('kind'), category: MARK('category'), compartment: { id: 'c-1', label: MARK('compartment') }, score: 0.5 }] }],
    auditRef: MARK('audit'),
  };
  type Setup = 'search' | 'search-by-source' | 'sources-chip' | 'categories-chip';
  async function shown(setup: Setup) {
    serve({ sources: { body: { success: true, sources: MARKED_SOURCES } }, query: { body: MARKED_ANSWER } });
    render(<KnowledgePage />);
    await ready();
    if (setup === 'search') { await searchFor('marked'); return; }
    if (setup === 'search-by-source') { await searchFor('marked'); fireEvent.click(screen.getByRole('radio', { name: 'By source' })); return; }
    fireEvent.click(screen.getByRole('button', { name: setup === 'sources-chip' ? /^Sources:/ : /^Categories:/ }));
    fireEvent.click(screen.getByLabelText('All authorized'));
  }
  const CONSOLE_FIELDS: Array<[string, Setup, () => Element | null | undefined, string[]]> = [
    ['a source name in the sources chip is shown as text', 'sources-chip', () => document.querySelector(`input[aria-describedby="knowledge-source-${FILES}"]`)?.closest('label'), ['source-b']],
    ['declared compartments in the sources chip are shown as text', 'sources-chip', () => document.getElementById(`knowledge-source-${FILES}`), ['chip-compartment']],
    ['a category in the categories chip is shown as text', 'categories-chip', () => [...document.querySelectorAll('.knowledge-chip-option')].find((label) => label.textContent?.includes('vocab')), ['vocab']],
    ['the searched sources are named as text', 'search', () => document.querySelector('.knowledge-disclosure span'), ['source-a', 'source-b']],
    ['a coverage line names its source as text', 'search', () => document.querySelector('.knowledge-source-states'), ['source-b']],
    ['the search audit reference is shown as text', 'search', () => document.querySelector('section[aria-label="Search coverage"] small'), ['audit']],
    ['a result group heading names its source as text', 'search-by-source', () => document.querySelector('.knowledge-group h2'), ['source-a']],
    ['a result tag line is shown as text', 'search', () => document.querySelector('.knowledge-tags'), ['kind', 'category', 'compartment']],
    ['a result title is shown as text', 'search', () => document.querySelector('.knowledge-title'), ['title']],
    ['a result snippet is shown as text', 'search', () => document.querySelector('.knowledge-snippet'), ['snippet']],
    ['a result source label is shown as text', 'search', () => document.querySelector('.knowledge-result-meta span'), ['source-a']],
    ['the explain view details are shown as text', 'search', () => document.querySelector('.knowledge-explain'), ['category', 'compartment']],
  ];
  test.each(CONSOLE_FIELDS)('%s', async (_label, setup, locate, names) => {
    await shown(setup);
    shownAsText(locate(), ...names);
  });

  test('a search failure the core words itself is shown as text', async () => {
    serve({ sources: { body: { success: true, sources: MARKED_SOURCES } }, query: { status: 400, body: { success: false, error: 'Bad request', message: MARK('error') } } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'marked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    shownAsText((await screen.findByRole('alert')).querySelector('p'), 'error');
  });
});

describe('Combined vs By source results view (E1163)', () => {
  test('Combined view (default) interleaves hits strictly by per-source rank with source pills and group summaries', async () => {
    serve({
      query: {
        body: {
          success: true,
          coverage: coverage({ consulted: [NOTES, FILES], answered: [NOTES, FILES] }),
          groups: [
            {
              sourceId: NOTES,
              sourceSlug: 'team-notes',
              reading: { kinds: ['lexical', 'semantic'], rules: ['no_strong_match'], hint: 'Narrow query' },
              results: [
                { handle: 'kh.n1', title: 'Notes Rank 1', snippet: 'n1', contentKind: 'docs', compartment: { id: 'c-1', label: 'Shared' }, score: 0.2, match: { meaning: 0.4, words: 0.1, strength: 'weak' } },
                { handle: 'kh.n2', title: 'Notes Rank 2', snippet: 'n2', contentKind: 'docs', compartment: { id: 'c-1', label: 'Shared' }, score: 0.1, match: { meaning: 0.3, words: 0.1, strength: 'weak' } },
              ],
            },
            {
              sourceId: FILES,
              sourceSlug: 'design-files',
              results: [
                { handle: 'kh.f1', title: 'Files Rank 1', snippet: 'f1', contentKind: 'docs', compartment: 'design', score: 0.99 },
                { handle: 'kh.f2', title: 'Files Rank 2', snippet: 'f2', contentKind: 'docs', compartment: 'design', score: 0.88 },
              ],
            },
          ],
          auditRef: 'ka_' + 'b'.repeat(32),
        },
      },
    });
    render(<KnowledgePage />);
    await ready();
    await searchFor('gate');

    expect(screen.getByRole('radio', { name: 'Combined' })).toHaveAttribute('aria-checked', 'true');
    const resultsRegion = screen.getByRole('region', { name: 'Results' });
    const items = within(resultsRegion).getAllByRole('listitem');
    expect(items.map((el) => within(el).getByRole('heading', { level: 3 }).textContent)).toEqual([
      'Notes Rank 1',
      'Files Rank 1',
      'Notes Rank 2',
      'Files Rank 2',
    ]);
    expect(items.map((el) => el.querySelector('.knowledge-source-pill')?.textContent)).toEqual([
      'Team notes',
      'Design files',
      'Team notes',
      'Design files',
    ]);
    expect(within(resultsRegion).getByText('No strong match')).toBeInTheDocument();
    expect(within(resultsRegion).getByText('Narrow query')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'By source' }));
    expect(screen.getByRole('region', { name: 'Team notes' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Design files' })).toBeInTheDocument();
  });

  test('2085695: AUTHORIZATION_UNAVAILABLE (503) offers Retry, coded 400 omits Retry, and Retry replays the original failed query even if inputs are edited', async () => {
    serve({ query: { status: 400, body: { success: false, code: 'UNLISTED_BAD_FILTER', message: 'Malformed query filter.' } } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const codedAlert = await screen.findByRole('alert');
    expect(codedAlert.querySelector('p')?.textContent).toBe('Malformed query filter.');
    expect(within(codedAlert).queryByRole('button', { name: 'Retry' })).toBeNull();

    serve({ query: { status: 503, body: { success: false, code: 'AUTHORIZATION_UNAVAILABLE', message: 'Authorization could not be evaluated' } } });
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'original failed query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const transientAlert = await screen.findByRole('alert');
    expect(transientAlert.querySelector('p')?.textContent).toBe('The knowledge service is unavailable right now. Try again.');

    // Edit input after failure without submitting — Retry must replay the original failed snapshot
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'edited draft query' } });
    serve();
    fireEvent.click(within(transientAlert).getByRole('button', { name: 'Retry' }));
    await screen.findByLabelText('Search coverage');
    const queryBodies = calls('/knowledge-queries').map((c) => JSON.parse(String(c[1]?.body ?? '{}')));
    expect(queryBodies.at(-1)?.q).toBe('original failed query');
  });
});


describe('single-word RelayHall Board search', () => {
  const boardSource = { ...SOURCES[1], name: 'RelayHall Board', slug: 'board', inProcess: true };
  const noHits = { sourceId: FILES, sourceSlug: 'board', results: [] };
  const incomplete = { coverage: coverage({ consulted: [NOTES, FILES], answered: [FILES], timedOut: [NOTES] }),
    groups: [noHits], auditRef: 'audit' };
  const boardHit = { coverage: coverage({ consulted: [FILES], answered: [FILES] }),
    groups: [{ ...noHits, results: HITS }], auditRef: 'board-audit' };
  const searchRequests = () => calls('/knowledge-queries').map(([, init]) => JSON.parse(init!.body as string));

  test('allows an explicit word choice, preserves the submitted filters, and restores the original view without searching', async () => {
    serve({ sources: { body: { sources: [SOURCES[0], boardSource] } }, query: { body: incomplete } });
    render(<KnowledgePage />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Include archive' }));
    await searchFor('Which release gate applies?');
    const select = screen.getByRole('combobox', { name: 'Word from your search' });
    const start = screen.getByRole('button', { name: 'Search RelayHall Board only' });
    expect(start).toBeDisabled();
    expect(within(select).queryByRole('option', { name: 'Which' })).toBeNull();
    expect(searchRequests()).toHaveLength(1);
    fireEvent.change(select, { target: { value: 'release' } });
    expect(start).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'unsent draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Include archive' }));
    serve({ query: { body: boardHit } });
    fireEvent.click(start);
    const heading = await screen.findByRole('heading', { name: 'RelayHall Board only' });
    expect(heading).toHaveFocus();
    expect(await screen.findByRole('button', { name: 'Release gate decision' })).toBeVisible();
    expect(searchRequests()).toEqual([
      expect.objectContaining({ q: 'Which release gate applies?', includeArchive: true }),
      { ...searchRequests()[0], q: 'release', sources: [FILES] },
    ]);
    const restore = screen.getByRole('button', { name: 'Return to original search' });
    fireEvent.click(restore);
    expect(screen.queryByRole('button', { name: 'Release gate decision' })).toBeNull();
    expect(screen.getByLabelText('Search knowledge')).toHaveValue('Which release gate applies?');
    expect(screen.getByRole('button', { name: 'Include archive' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('combobox', { name: 'Word from your search' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Retry search' })).toBeVisible();
    expect(searchRequests()).toHaveLength(2);
  });

  test.each([
    ['unlisted board', [SOURCES[0]], incomplete],
    ['different source with a Board-like label', [SOURCES[0], { ...boardSource, inProcess: false }], incomplete],
    ['board skipped', [SOURCES[0], boardSource], { ...incomplete, coverage: coverage({ consulted: [NOTES], answered: [], timedOut: [NOTES] }), groups: [] }],
    ['complete miss', [SOURCES[0], boardSource], { ...incomplete, coverage: coverage({ consulted: [FILES], answered: [FILES] }) }],
  ])('does not offer recovery for %s', async (_name, sources, result) => {
    serve({ sources: { body: { sources } }, query: { body: result } });
    render(<KnowledgePage />);
    await ready();
    await searchFor('release procedure');
    expect(screen.queryByRole('button', { name: 'Search RelayHall Board only' })).toBeNull();
    expect(searchRequests()).toHaveLength(1);
  });

  test('a Board request failure offers a manual Board-only retry', async () => {
    serve({ sources: { body: { sources: [SOURCES[0], boardSource] } }, query: { body: incomplete } });
    render(<KnowledgePage />);
    await ready();
    await searchFor('release procedure');
    fireEvent.change(screen.getByRole('combobox', { name: 'Word from your search' }), { target: { value: 'release' } });
    serve({ query: { status: 503, body: {} } });
    fireEvent.click(screen.getByRole('button', { name: 'Search RelayHall Board only' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The Board search could not finish.');
    expect(searchRequests()).toHaveLength(2);
    serve({ query: { body: boardHit } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry Board search' }));
    expect(await screen.findByRole('button', { name: 'Release gate decision' })).toBeVisible();
    expect(searchRequests().slice(1)).toEqual([searchRequests()[1], searchRequests()[1]]);
    expect(searchRequests()[1]).toMatchObject({ q: 'release', sources: [FILES] });
  });

  test('a Board-only response cannot show another source and no scoped results survive leaving Search', async () => {
    serve({ sources: { body: { sources: [SOURCES[0], boardSource] } }, query: { body: incomplete } });
    render(<KnowledgePage />);
    await ready();
    await searchFor('release procedure');
    fireEvent.change(screen.getByRole('combobox', { name: 'Word from your search' }), { target: { value: 'release' } });
    serve({ query: { body: { ...boardHit, groups: [{ sourceId: NOTES, sourceSlug: 'notes', results: HITS }] } } });
    fireEvent.click(screen.getByRole('button', { name: 'Search RelayHall Board only' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The Board search could not finish.');
    expect(screen.queryByRole('button', { name: 'Release gate decision' })).toBeNull();
    serve({ query: { body: boardHit } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry Board search' }));
    expect(await screen.findByRole('button', { name: 'Release gate decision' })).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: 'Sources' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Search' }));
    expect(screen.queryByText('Release gate decision')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'RelayHall Board only' })).toBeNull();
    expect(searchRequests()).toHaveLength(3);
  });

  test('ignores a late Board response after a new normal search', async () => {
    serve({ sources: { body: { sources: [SOURCES[0], boardSource] } }, query: { body: incomplete } });
    render(<KnowledgePage />);
    await ready();
    await searchFor('release procedure');
    const base = vi.mocked(authenticatedFetch).getMockImplementation()!;
    let respondToBoard!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      if (String(input).includes('/knowledge-queries') && JSON.parse(init!.body as string).q === 'release') {
        return new Promise(resolve => { respondToBoard = resolve; });
      }
      return base(input, init);
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Word from your search' }), { target: { value: 'release' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search RelayHall Board only' }));
    await screen.findByRole('heading', { name: 'RelayHall Board only' });
    await searchFor('new ordinary search');
    const [, boardInit] = calls('/knowledge-queries')[1];
    expect(boardInit?.signal?.aborted).toBe(true);
    respondToBoard(respond({ body: boardHit }, null));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Release gate decision' })).toBeNull());
    expect(screen.queryByRole('heading', { name: 'RelayHall Board only' })).toBeNull();
  });
});
