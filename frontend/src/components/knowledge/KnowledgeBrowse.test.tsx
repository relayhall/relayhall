// @vitest-environment jsdom
/**
 * NOTES AND MAP-OF-CONTENT BROWSE (knowledge views design v5 §12, slice S4, as
 * amended by v6 items a, d, e and g).
 *
 * Browse lists what GET /knowledge-notes releases and nothing else: maps of
 * content first, by title or path (never "updated"), 24 per page, every string
 * from the source shown as text; a map of content opens in the reader, which
 * shows "Map of content (the entries you can read)" when the get refuses and
 * the one links read answers (v6 item d), or the normal refusal; a source
 * whose link index is not updated yet shows the link index state, never an
 * empty list. Paging follows the reader's rule (KV-6): an automatic read at
 * most once per cursor, never after a failure, one in flight, a ceiling, the
 * button retries, earlier pages kept; a repeated or earlier-seen cursor stops.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { KnowledgeBrowse, BROWSE_AUTO_PAGE_CEILING } from './KnowledgeBrowse';
import {
  BROWSE_EMPTY_TEXT, BROWSE_MORE_FAILED_TEXT, BROWSE_PARTIAL_TEXT, BROWSE_STALLED_TEXT, browseSourcesOf, sourceDeclaresList,
} from './knowledgeBrowse';
import { LINK_INDEX_PENDING_TEXT, type KnowledgeSource } from './knowledgeModel';
import { MOC_PLAIN_LIST_TITLE, PAGE_REFUSED_TEXT } from './knowledgeRead';
import KnowledgeReadPage from '../../pages/KnowledgeReadPage';
import { KnowledgePage } from '../../pages/KnowledgePage';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.setConfig({ testTimeout: 30000 });

const SRC = '00000000-0000-4000-8000-00000000a001';
const OTHER_SRC = '00000000-0000-4000-8000-00000000a002';
const SHARED = '44444444-4444-4444-8444-444444444444';
const VAULT: KnowledgeSource = { id: SRC, name: 'Vault', claimsMode: 'asserted', categories: ['kf:project', 'kf:shared'], notes: { protocol_version: 1, links: true, list: true } };
// Markup-shaped source text: every place Browse shows it must keep it as text.
const MARKUP = '<img src=x onerror=alert(1)><b>bold</b>';

const note = (n: string, extra: Record<string, unknown> = {}) => ({
  handle: `kh.${n}`, title: `Note ${n}`, contentKind: 'docs', category: 'kf:shared',
  compartment: { id: SHARED, label: 'Shared' }, snippet: `About ${n}`, ...extra,
});
const page = (notes: unknown[], after?: string, extra: Record<string, unknown> = {}) => ({
  success: true, protocol_version: 2, status: 'list', sourceId: SRC, notes,
  truncated: after !== undefined, ...(after !== undefined ? { after } : {}), retrieval: { status: 'complete', reasons: [] }, auditRef: 'a', ...extra,
});
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body } as Response);
type Handler = (url: URL) => Response | Promise<Response>;
function serve(routes: Record<string, Handler>) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://board.invalid');
    const handler = routes[url.pathname];
    if (!handler) throw new Error(`unexpected request ${url.pathname}`);
    return handler(url);
  });
}
const listReads = () => vi.mocked(authenticatedFetch).mock.calls.map(([input]) => new URL(String(input), 'http://board.invalid'))
  .filter((url) => url.pathname === '/api/knowledge-notes');
const afters = () => listReads().map((url) => url.searchParams.get('after'));
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

function Where() { const location = useLocation(); return <p data-testid="where">{location.pathname + location.search}</p>; }
function browse(sources: KnowledgeSource[] = [VAULT]) {
  return render(
    <MemoryRouter initialEntries={['/knowledge']}>
      <Routes>
        <Route path="/knowledge" element={<KnowledgeBrowse sources={sources} />} />
        <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}
const list = async () => screen.findByRole('list', { name: /^Notes in / });

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Browse (S4)', () => {
  test('lists maps of content first, by title, from GET /knowledge-notes, each title opening the reader page', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a'), note('b')])) });
    browse();
    const items = await list();
    expect(within(items).getAllByRole('link').map((link) => link.textContent)).toEqual(['Note a', 'Note b']);
    const url = listReads()[0];
    expect(Object.fromEntries(url.searchParams)).toEqual({ sourceId: SRC, type: 'moc', order: 'title' });
    fireEvent.click(within(items).getByRole('link', { name: 'Note a' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/knowledge/read?s=${SRC}&h=kh.a`));
  });

  test('the show, area and order choices ask exactly that list; the order is title or path, never updated', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a')])) });
    browse();
    await list();
    const order = screen.getByLabelText('Sort by') as HTMLSelectElement;
    expect([...order.options].map((option) => option.value)).toEqual(['title', 'path']);
    expect([...(screen.getByLabelText('Show') as HTMLSelectElement).options].map((option) => option.value)).toEqual(['moc', 'hub', 'all']);
    expect([...(screen.getByLabelText('Area') as HTMLSelectElement).options].map((option) => option.value)).toEqual(['', 'kf:project', 'kf:shared']);
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'all' } });
    await waitFor(() => expect(listReads()).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Area'), { target: { value: 'kf:shared' } });
    await waitFor(() => expect(listReads()).toHaveLength(3));
    fireEvent.change(order, { target: { value: 'path' } });
    await waitFor(() => expect(listReads()).toHaveLength(4));
    expect(listReads().map((url) => Object.fromEntries(url.searchParams))).toEqual([
      { sourceId: SRC, type: 'moc', order: 'title' },
      { sourceId: SRC, order: 'title' },
      { sourceId: SRC, category: 'kf:shared', order: 'title' },
      { sourceId: SRC, category: 'kf:shared', order: 'path' },
    ]);
  });

  test('a source whose link index is not updated yet shows the link index state, never an empty list or an error', async () => {
    serve({ '/api/knowledge-notes': () => respond(403, { success: false, refused: 'not_available_yet', code: 'not_available_yet' }) });
    browse();
    expect(await screen.findByText(LINK_INDEX_PENDING_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(BROWSE_EMPTY_TEXT.moc)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('an access refusal is the one concealed sentence; an outage offers Retry, which reads again', async () => {
    let calls = 0;
    serve({ '/api/knowledge-notes': () => { calls += 1; return calls === 1 ? respond(503, { success: false, code: 'source_unavailable' }) : respond(200, page([note('a')])); } });
    browse();
    const alert = await screen.findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Note a' })).toBeInTheDocument();
    cleanup();
    serve({ '/api/knowledge-notes': () => respond(403, { success: false, refused: 'not_authorized', code: 'refused', auditRef: 'ka_' + '1'.repeat(32) }) });
    browse();
    const refused = await screen.findByRole('alert');
    expect(refused.textContent).not.toMatch(/not_authorized|refused|source/i);
    expect(within(refused).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  test('the Area choice never offers an archive category (owner ruling E869)', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a')])) });
    browse([{ ...VAULT, categories: ['kf:archive', 'kf:project', 'kf:shared'], archiveCategories: ['kf:archive'] }]);
    await list();
    expect([...(screen.getByLabelText('Area') as HTMLSelectElement).options].map((option) => option.value)).toEqual(['', 'kf:project', 'kf:shared']);
    expect(listReads().every((url) => url.searchParams.get('category') !== 'kf:archive')).toBe(true);
  });

  test('an empty list says which list is empty; a partial page says some notes were left out', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([], undefined, { retrieval: { status: 'partial', reasons: ['ingest-stale'] } })) });
    browse();
    expect(await screen.findByText(BROWSE_EMPTY_TEXT.moc)).toBeInTheDocument();
    expect(screen.getByText(BROWSE_PARTIAL_TEXT)).toBeInTheDocument();
  });

  test('each source that declares the list is offered; one without it is not', () => {
    const native: KnowledgeSource = { id: OTHER_SRC, name: 'Native', claimsMode: 'asserted', notes: { protocol_version: 1, neighbourhood: true } };
    expect(browseSourcesOf([VAULT, native]).map((s) => s.id)).toEqual([SRC]);
    expect(sourceDeclaresList({ ...VAULT, notes: { protocol_version: 1, links: true } })).toBe(false);
  });
});

/**
 * Every place Browse shows a string the source or the core gave is React text: a markup-shaped value stays text
 * and makes no element (review round 3c's census, extended for S4).
 */
describe('source text in Browse is shown as text', () => {
  const inert = (container: HTMLElement) => expect(container.querySelector('.knowledge-browse img, .knowledge-browse b')).toBeNull();
  test('a note title is shown as text', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a', { title: MARKUP })])) });
    const { container } = browse();
    expect(await screen.findByRole('link', { name: MARKUP })).toBeInTheDocument();
    inert(container);
  });
  test('a note compartment label is shown as text', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a', { compartment: { id: SHARED, label: MARKUP } })])) });
    const { container } = browse();
    expect(await screen.findByText(`kf:shared · ${MARKUP}`)).toBeInTheDocument();
    inert(container);
  });
  test('a note category is shown as text', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a', { category: MARKUP })])) });
    const { container } = browse();
    expect(await screen.findByText(`${MARKUP} · Shared`)).toBeInTheDocument();
    inert(container);
  });
  test('a note snippet is shown as text', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a', { snippet: MARKUP })])) });
    const { container } = browse();
    expect(await screen.findByText(MARKUP)).toBeInTheDocument();
    inert(container);
  });
  test('a source name and a declared area are shown as text', async () => {
    serve({ '/api/knowledge-notes': () => respond(200, page([note('a')])) });
    const { container } = browse([{ ...VAULT, name: MARKUP, categories: [`kf:${'x'}`] }, { ...VAULT, id: OTHER_SRC, name: 'Second' }]);
    await list();
    expect(screen.getByRole('option', { name: MARKUP })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: `Notes in ${MARKUP}` })).toBeInTheDocument();
    inert(container);
  });
  test('the core\'s own failure words are shown as text', async () => {
    serve({ '/api/knowledge-notes': () => respond(400, { success: false, code: 'invalid_type', message: MARKUP }) });
    const { container } = browse();
    await screen.findByRole('alert');
    inert(container);
  });
});

/**
 * A map of content opened from Browse (v6 item d): the reader's get refuses for a reader who cannot read every
 * area; the reader then asks the links read ONCE for the same handle and shows its titles, or the normal refusal.
 */
describe('a map of content opened from Browse (v6 item d)', () => {
  const mocEntry = (n: string) => ({ handle: `kh.${n}`, title: `Entry ${n}`, contentKind: 'docs', category: 'kf:shared', compartment: { id: SHARED, label: 'Shared' } });
  const linksAnswer = { success: true, protocol_version: 2, status: 'links', sourceId: SRC, start: { handle: 'kh.moc', title: 'Topic hub', contentKind: 'docs', category: 'kf:shared', compartment: { id: SHARED } }, links: [mocEntry('one'), mocEntry('two')], truncated: false, retrieval: { status: 'complete', reasons: [] } };
  const linkReads = () => vi.mocked(authenticatedFetch).mock.calls.filter(([input]) => String(input).includes('/knowledge-contents/links'));

  test('the get refuses, one links read answers: the reader shows the entries you can read and nothing else of the note', async () => {
    serve({
      '/api/knowledge-notes': () => respond(200, page([note('moc', { title: 'moc-index' })])),
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'source_refused', protocol_version: 2, status: 'refused', code: 'refused' }),
      '/api/knowledge-contents/links': () => respond(200, linksAnswer),
    });
    browse();
    fireEvent.click(await screen.findByRole('link', { name: 'moc-index' }));
    expect(await screen.findByRole('heading', { name: MOC_PLAIN_LIST_TITLE })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Entry one' })).toBeInTheDocument();
    expect(screen.queryByText(PAGE_REFUSED_TEXT)).toBeNull();
    expect(linkReads()).toHaveLength(1);
  });

  test('when the links read answers not_available_yet the page is the normal refusal, never an empty map', async () => {
    serve({
      '/api/knowledge-notes': () => respond(200, page([note('moc', { title: 'moc-index' })])),
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'source_refused', protocol_version: 2, status: 'refused', code: 'refused' }),
      '/api/knowledge-contents/links': () => respond(403, { success: false, refused: 'not_available_yet', code: 'not_available_yet' }),
    });
    browse();
    fireEvent.click(await screen.findByRole('link', { name: 'moc-index' }));
    expect(await screen.findByText(PAGE_REFUSED_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: MOC_PLAIN_LIST_TITLE })).toBeNull();
    expect(linkReads()).toHaveLength(1);
  });
});

/**
 * Every descriptor combination on the dashboard: the Notes tab carries Browse for a source that declares the list,
 * the neighbourhood explorer for one that declares the neighbourhood, both (with a switch) for one that declares
 * both, and is absent for a source that declares neither (links only, or no notes block).
 */
describe('descriptor combinations on the Knowledge page', () => {
  const ok = (body: unknown) => respond(200, body);
  function servePage(source: KnowledgeSource) {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
      if (url.endsWith('/knowledge-sources')) return ok({ sources: [source] });
      if (url.includes('/knowledge-notes?')) return ok(page([note('a')]));
      if (url.endsWith('/knowledge-queries')) return ok({ success: true, coverage: { consulted: [], answered: [], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] }, groups: [], auditRef: 'ka_' + '1'.repeat(32) });
      throw new Error('unexpected read ' + url);
    });
    return render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  }
  const tabs = () => Array.from(screen.getByRole('tablist', { name: 'Knowledge view' }).querySelectorAll('[role="tab"]')).map((t) => t.textContent);

  test.each([
    ['links and list (the vault source)', { protocol_version: 1, links: true, list: true }, { browse: true, explore: false }],
    ['list only', { protocol_version: 1, list: true }, { browse: true, explore: false }],
    ['all three', { protocol_version: 1, neighbourhood: true, links: true, list: true }, { browse: true, explore: true }],
    ['neighbourhood only (the native store)', { protocol_version: 1, neighbourhood: true }, { browse: false, explore: true }],
  ] as const)('%s', async (_label, notes, shows) => {
    servePage({ ...VAULT, notes: notes as KnowledgeSource['notes'] });
    fireEvent.click(await screen.findByRole('tab', { name: 'Notes' }));
    if (shows.browse && shows.explore) {
      expect(screen.getByRole('radiogroup', { name: 'Notes view' })).toBeInTheDocument();
      expect(await screen.findByRole('heading', { name: 'Browse' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('radio', { name: 'Maps and links' }));
      expect(screen.queryByRole('heading', { name: 'Browse' })).toBeNull();
    } else if (shows.browse) {
      expect(await screen.findByRole('heading', { name: 'Browse' })).toBeInTheDocument();
      expect(screen.queryByRole('radiogroup', { name: 'Notes view' })).toBeNull();
      await screen.findByRole('link', { name: 'Note a' });
    } else {
      await waitFor(() => expect(screen.queryByRole('heading', { name: 'Browse' })).toBeNull());
      expect(screen.queryByRole('radiogroup', { name: 'Notes view' })).toBeNull();
      await settle();
      expect(listReads()).toHaveLength(0);
    }
  });

  test.each([
    ['links only', { protocol_version: 1, links: true }],
    ['no notes block', undefined],
  ] as const)('%s: no Notes tab and no list read', async (_label, notes) => {
    servePage({ ...VAULT, notes: notes as KnowledgeSource['notes'] });
    await screen.findByText(/^Searching /);
    expect(tabs()).toEqual(['Overview', 'Search', 'Sources', 'Repositories']);
    expect(listReads()).toHaveLength(0);
  });
});

/**
 * BOUNDED PAGING (the reader's rule from KV-6). IntersectionObserver is defined here (jsdom has none): every
 * observer reports the end of the list in view as soon as it observes it, TWICE, as a real browser can report a
 * visible end on two frames; the walk's guards decide how many reads that makes.
 */
describe('bounded Browse paging', () => {
  let observers = 0;
  const original = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  beforeEach(() => {
    observers = 0;
    class EndInView {
      constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) { observers += 1; }
      observe() {
        queueMicrotask(() => this.callback([{ isIntersecting: true }]));
        queueMicrotask(() => this.callback([{ isIntersecting: true }]));
      }
      unobserve() { /* nothing */ }
      disconnect() { /* nothing */ }
      takeRecords() { return []; }
    }
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = EndInView;
  });
  afterEach(() => { (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = original; });
  const serveList = (handler: Handler) => serve({ '/api/knowledge-notes': handler });
  const numbered = (url: URL) => { const after = url.searchParams.get('after'); return after ? Number(after.slice(3)) : 0; };

  test('a failing next page is read automatically exactly once; the pages already read stay; the button retries', async () => {
    let failures = 0;
    serveList((url) => {
      if (!url.searchParams.get('after')) return respond(200, page([note('p1')], 'kc.1'));
      if (failures === 0) { failures += 1; return respond(503, { success: false, code: 'source_unavailable' }); }
      return respond(200, page([note('p2')]));
    });
    browse();
    expect(await screen.findByText(BROWSE_MORE_FAILED_TEXT)).toBeInTheDocument();
    await settle();
    expect(afters()).toEqual([null, 'kc.1']);
    expect(observers).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'Note p1' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More notes' }));
    expect(await screen.findByRole('link', { name: 'Note p2' })).toBeInTheDocument();
    await settle();
    expect(afters()).toEqual([null, 'kc.1', 'kc.1']);
    expect(screen.queryByText(BROWSE_MORE_FAILED_TEXT)).toBeNull();
  });

  test('a protocol error on page 2 keeps page 1 and says the rest could not be read', async () => {
    serveList((url) => (url.searchParams.get('after')
      ? respond(502, { success: false, refused: 'source_protocol_error', code: 'source_protocol_error' })
      : respond(200, page([note('p1')], 'kc.1'))));
    browse();
    expect(await screen.findByText(BROWSE_MORE_FAILED_TEXT)).toBeInTheDocument();
    await settle();
    expect(afters()).toEqual([null, 'kc.1']);
    expect(screen.getByRole('link', { name: 'Note p1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More notes' })).toBeInTheDocument();
  });

  test('a source that gives the same cursor again stops the walk: no loop, no button', async () => {
    serveList((url) => respond(200, page([note(url.searchParams.get('after') ? 'p2' : 'p1')], 'kc.1')));
    browse();
    expect(await screen.findByText(BROWSE_STALLED_TEXT)).toBeInTheDocument();
    await settle();
    expect(afters()).toEqual([null, 'kc.1']);
    expect(screen.getByRole('link', { name: 'Note p2' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More notes' })).toBeNull();
  });

  test('a cursor already seen earlier in the walk stops it too', async () => {
    const next: Record<string, [string, string]> = { 'kc.1': ['p2', 'kc.2'], 'kc.2': ['p3', 'kc.1'] };
    serveList((url) => {
      const after = url.searchParams.get('after');
      if (!after) return respond(200, page([note('p1')], 'kc.1'));
      const [name, cursor] = next[after];
      return respond(200, page([note(name)], cursor));
    });
    browse();
    expect(await screen.findByText(BROWSE_STALLED_TEXT)).toBeInTheDocument();
    await settle();
    expect(afters()).toEqual([null, 'kc.1', 'kc.2']);
  });

  test.each([[1], [2], [3]])('an honest list of %i pages is read in exactly that many reads', async (pages) => {
    serveList((url) => {
      const n = numbered(url);
      return respond(200, page([note(`p${n + 1}`)], n + 1 < pages ? `kc.${n + 1}` : undefined));
    });
    browse();
    expect(await screen.findByRole('link', { name: `Note p${pages}` })).toBeInTheDocument();
    await settle();
    expect(afters()).toEqual([null, ...Array.from({ length: pages - 1 }, (_, i) => `kc.${i + 1}`)]);
    expect(screen.queryByText(BROWSE_STALLED_TEXT)).toBeNull();
    expect(screen.queryByText(BROWSE_MORE_FAILED_TEXT)).toBeNull();
  });

  test('endless cursors: automatic reads stop at the ceiling; the button reads on, one page per click', async () => {
    // Endless as far as the walk can tell: a fresh cursor on every page for far longer than the ceiling (bounded
    // at 40 only so that a walk without its ceiling ends and fails at the assertion instead of never ending).
    serveList((url) => { const n = numbered(url); return respond(200, page([note(`p${n + 1}`)], n < 40 ? `kc.${n + 1}` : undefined)); });
    browse();
    expect(await screen.findByRole('link', { name: `Note p${BROWSE_AUTO_PAGE_CEILING + 1}` })).toBeInTheDocument();
    await settle();
    expect(listReads()).toHaveLength(1 + BROWSE_AUTO_PAGE_CEILING);
    fireEvent.click(screen.getByRole('button', { name: 'More notes' }));
    expect(await screen.findByRole('link', { name: `Note p${BROWSE_AUTO_PAGE_CEILING + 2}` })).toBeInTheDocument();
    await settle();
    expect(listReads()).toHaveLength(2 + BROWSE_AUTO_PAGE_CEILING);
  });

  test('one read in flight: an end in view while the next page is read makes no second read', async () => {
    let release: (() => void) | undefined;
    serveList((url) => (url.searchParams.get('after')
      ? new Promise<Response>((resolve) => { release = () => resolve(respond(200, page([note('p2')]))); })
      : respond(200, page([note('p1')], 'kc.1'))));
    browse();
    await waitFor(() => expect(release).toBeDefined());
    await settle();
    expect(afters()).toEqual([null, 'kc.1']);
    release!();
    expect(await screen.findByRole('link', { name: 'Note p2' })).toBeInTheDocument();
    await settle();
    expect(afters()).toEqual([null, 'kc.1']);
  });

  test('a new list (another show, area or order) starts a new walk and cancels the read in flight', async () => {
    let pending: AbortSignal | undefined;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.searchParams.get('after')) { pending = (init as RequestInit | undefined)?.signal ?? undefined; return new Promise<Response>(() => undefined); }
      return respond(200, page([note(url.searchParams.get('order') === 'path' ? 'q1' : 'p1')], 'kc.1'));
    });
    browse();
    await waitFor(() => expect(pending).toBeDefined());
    expect(pending!.aborted).toBe(false);
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'path' } });
    await waitFor(() => expect(pending!.aborted).toBe(true));
    expect(await screen.findByRole('link', { name: 'Note q1' })).toBeInTheDocument();
  });

  test('leaving the page mid-read cancels the read', async () => {
    let pending: AbortSignal | undefined;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.searchParams.get('after')) { pending = (init as RequestInit | undefined)?.signal ?? undefined; return new Promise<Response>(() => undefined); }
      return respond(200, page([note('p1')], 'kc.1'));
    });
    const { unmount } = browse();
    await waitFor(() => expect(pending).toBeDefined());
    unmount();
    expect(pending!.aborted).toBe(true);
  });

  test('without an IntersectionObserver nothing is read automatically; the button reads the next page', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    serveList((url) => respond(200, page([note(url.searchParams.get('after') ? 'p2' : 'p1')], url.searchParams.get('after') ? undefined : 'kc.1')));
    browse();
    await screen.findByRole('link', { name: 'Note p1' });
    await settle();
    expect(afters()).toEqual([null]);
    fireEvent.click(screen.getByRole('button', { name: 'More notes' }));
    expect(await screen.findByRole('link', { name: 'Note p2' })).toBeInTheDocument();
    expect(afters()).toEqual([null, 'kc.1']);
  });
});

describe('escaped Unicode titles in Browse (KV-MOC-UX)', () => {
  test('unescapes \\u2014 in listed note titles and Open in graph aria-labels while keeping control escapes untouched', async () => {
    const graphVault: KnowledgeSource = {
      ...VAULT,
      notes: { protocol_version: 1, neighbourhood: true, links: true, list: true, backlinks: true, edges: true },
    };
    serve({
      '/api/knowledge-notes': () => respond(200, page([
        note('m1', { title: 'Platform \\u2014 Overview' }),
        note('m2', { title: 'Safe \\u000a \\ud800 \\u201' }),
      ])),
    });
    browse([graphVault]);
    expect(await screen.findByRole('link', { name: 'Platform — Overview' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in graph: Platform — Overview' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Safe \\u000a \\ud800 \\u201' })).toBeInTheDocument();
  });
});

describe('untrusted sentinel unwrapping in Browse (E1137)', () => {
  test('unwraps untrusted sentinels in browse titles without HTML injection', async () => {
    serve({
      '/api/knowledge-notes': () => respond(200, page([
        note('s1', { title: 'BEGIN_UNTRUSTED_rb_0011223344556677 Clean Note <script>alert(1)</script> END_UNTR' }),
      ])),
    });
    const { container } = browse();
    const link = await screen.findByRole('link', { name: 'Clean Note <script>alert(1)</script>' });
    expect(link).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).not.toContain('BEGIN_UNTRUSTED_');
    expect(container.textContent).not.toContain('END_UNTR');
  });
});

describe('Browse preview cleanup (E1163)', () => {
  test('cleans Browse preview snippets and omits raw compartment UUIDs from card metadata', async () => {
    const rawSnippet = [
      'BEGIN_UNTRUSTED_rb_0123456789abcdef',
      '<!-- moc-header -->',
      '_Machine-maintained navigation (auto) — manual edits preserved._',
      '## Overview',
      '- **Decision**: [[kh.1|Release Gate]] and [[Architecture]] with `code`',
      'END_UNTRUSTED_rb_0123456789abcdef',
    ].join('\n');
    serve({
      '/api/knowledge-notes': () => respond(200, page([
        note('clean', {
          compartment: { id: SHARED, label: 'Shared' },
          snippet: rawSnippet,
        }),
      ])),
    });
    browse();
    expect(await screen.findByText('kf:shared · Shared')).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(SHARED))).toBeNull();
    expect(screen.getByText('Overview Decision: Release Gate and Architecture with code')).toBeInTheDocument();
  });
});
