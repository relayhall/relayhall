// @vitest-environment jsdom
/**
 * THE READER'S BACKLINKS PANEL (backlinks and graph design v1 §3.6, slice G4).
 *
 * The panel exists only for a source that declares the backlinks read: any other source makes no backlinks request
 * and shows no panel. It lists the notes that link here as `GET /knowledge-contents/backlinks` releases them, 24 a
 * page, never a total (owner answer Q4 A), on the outgoing links' paging rule: at most one automatic read per cursor,
 * none after a failure, one read in flight, a ceiling on automatic reads, a button that reads on, earlier pages
 * kept, and a repeated or earlier-seen cursor stops the walk. Every state is its own, and the source's text is shown
 * as text.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import axe from 'axe-core';
import KnowledgeReadPage, {
  AUTO_PAGE_READ_CEILING, BACKLINKS_EMPTY, BACKLINKS_LOADING, BACKLINKS_MORE, BACKLINKS_MORE_FAILED, BACKLINKS_PARTIAL,
  BACKLINKS_STALLED, BACKLINKS_UNAVAILABLE,
} from './KnowledgeReadPage';
import { knowledgeReadPath } from '../components/knowledge/knowledgeRead';
import { LINK_INDEX_PENDING_TEXT } from '../components/knowledge/knowledgeModel';
import '../components/knowledge/markdown/KnowledgeMarkdownView';
import { authenticatedFetch } from '../utils/auth';
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
// Census 9b761f09: a file that runs axe carries a bounded per-file time budget.
vi.setConfig({ testTimeout: 60000 });

const SRC = '00000000-0000-4000-8000-00000000a001';
const PLAIN_SOURCE = { id: SRC, name: 'Team notes', claimsMode: 'none' };
const BACKLINKS_SOURCE = { ...PLAIN_SOURCE, notes: { protocol_version: 1, links: true, list: true, backlinks: true } };
const START = 'kh.sealed+/=';
const BODY = '# Start\n\nPlain text.\n';
const SHARED = { id: 'kf:shared', label: 'Shared' };
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const content = (text: string) => ({
  success: true, protocol_version: 2, status: 'content', content_base64: b64(text), sha256: 'c'.repeat(64), offset: 0,
  byteLength: text.length, totalBytes: text.length, truncated: false,
  provenance: { sourceId: SRC, compartment: SHARED, contentKind: 'docs', category: 'relaybrain:note' },
  retrieval: { status: 'complete', reasons: [] }, auditRef: '11111111-1111-4111-8111-111111111111',
});
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body } as Response);
const refusal = (status: number, code: string) => respond(status, { success: false, refused: code, protocol_version: 2, status: 'refused', code, auditRef: '22222222-2222-4222-8222-222222222222' });

const entry = (name: string, extra: Record<string, unknown> = {}) => ({ handle: `kh.${name}`, title: `Note ${name}`, contentKind: 'docs', category: 'shared', compartment: SHARED, ...extra });
const backlinksPage = (backlinks: unknown[], after?: string, retrieval: Record<string, unknown> = { status: 'complete', reasons: [] }) => ({
  success: true, protocol_version: 2, status: 'backlinks', sourceId: SRC,
  start: { handle: START, title: 'Start', contentKind: 'docs', category: 'shared', compartment: SHARED },
  backlinks, truncated: after !== undefined, ...(after !== undefined ? { after } : {}), retrieval,
  auditRef: '33333333-3333-4333-8333-333333333333',
});
const linksAnswer = {
  success: true, protocol_version: 2, status: 'links', sourceId: SRC,
  start: { handle: START, title: 'Start', contentKind: 'docs', category: 'shared', compartment: SHARED },
  links: [], truncated: false, retrieval: { status: 'complete', reasons: [] },
};
const neighbourhoodAnswer = {
  sourceId: SRC, start: { handle: START, title: 'Start', references: [] },
  nodes: [{ handle: 'kh.nb', title: 'Neighbourhood backlink', contentKind: 'docs', category: 'relaybrain:note', compartment: 'kf:shared', depth: 1, linked: false, backlinked: true }],
  truncated: false,
};

type Handler = (url: URL) => Response | Promise<Response>;
function serve(routes: Record<string, Handler>) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://board.invalid');
    const handler = routes[url.pathname];
    if (!handler) throw new Error(`unexpected request ${url.pathname}`);
    return handler(url);
  });
}
const urls = () => vi.mocked(authenticatedFetch).mock.calls.map(([input]) => new URL(String(input), 'http://board.invalid'));
const backlinkReads = () => urls().filter((url) => url.pathname === '/api/knowledge-contents/backlinks').map((url) => url.searchParams.get('after'));
const serveBacklinks = (backlinks: Handler, source: Record<string, unknown> = BACKLINKS_SOURCE) => serve({
  '/api/knowledge-sources': () => respond(200, { sources: [source] }),
  '/api/knowledge-contents': () => respond(200, content(BODY)),
  '/api/knowledge-contents/links': () => respond(200, linksAnswer),
  '/api/knowledge-contents/neighbourhood': () => respond(200, neighbourhoodAnswer),
  '/api/knowledge-contents/backlinks': backlinks,
});

function Where() { const location = useLocation(); return <p data-testid="where">{location.pathname + location.search}</p>; }
function open(handle = START) {
  return render(
    <MemoryRouter initialEntries={[knowledgeReadPath(SRC, handle)]}>
      <main>
        <Routes>
          <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
          <Route path="/knowledge" element={<p>Search page</p>} />
        </Routes>
        <Where />
      </main>
    </MemoryRouter>,
  );
}
const panel = async () => (await screen.findByRole('heading', { level: 2, name: 'Backlinks' })).closest('section')!;
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the panel exists only for a source that declares the backlinks read', () => {
  const DECLARATIONS: Array<[string, Record<string, unknown> | undefined]> = [
    ['no notes block', undefined],
    ['links only', { protocol_version: 1, links: true }],
    ['links and list (the vault source today)', { protocol_version: 1, links: true, list: true }],
    ['neighbourhood only (the native store)', { protocol_version: 1, neighbourhood: true }],
    ['neighbourhood, links and list', { protocol_version: 1, neighbourhood: true, links: true, list: true }],
    ['edges without backlinks', { protocol_version: 1, links: true, list: true, edges: true }],
  ];
  test.each(DECLARATIONS)('%s: no backlinks request, no panel', async (_label, notes) => {
    serveBacklinks(() => respond(200, backlinksPage([entry('a')])), { ...PLAIN_SOURCE, ...(notes ? { notes } : {}) });
    open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    await settle();
    expect(backlinkReads()).toEqual([]);
    expect(screen.queryByRole('heading', { level: 2, name: 'Backlinks' })).toBeNull();
    expect(screen.queryByText(BACKLINKS_LOADING)).toBeNull();
    expect(screen.queryByText(BACKLINKS_EMPTY)).toBeNull();
    expect(screen.queryByText(BACKLINKS_UNAVAILABLE)).toBeNull();
  });

  test('a refused note makes no backlinks request', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [{ ...PLAIN_SOURCE, notes: { protocol_version: 1, backlinks: true } }] }),
      '/api/knowledge-contents': () => refusal(403, 'refused'),
      '/api/knowledge-contents/backlinks': () => respond(200, backlinksPage([entry('a')])),
    });
    open();
    await screen.findByRole('alert');
    await settle();
    expect(backlinkReads()).toEqual([]);
    expect(screen.queryByRole('heading', { level: 2, name: 'Backlinks' })).toBeNull();
  });

  test('with the backlinks read declared, backlinks come from it and never from the neighbourhood', async () => {
    serveBacklinks(() => respond(200, backlinksPage([entry('a')])), { ...PLAIN_SOURCE, notes: { protocol_version: 1, neighbourhood: true, links: true, list: true, backlinks: true } });
    open();
    const section = await panel();
    expect(await within(section).findByRole('link', { name: 'Note a' })).toBeTruthy();
    expect(backlinkReads()).toEqual([null]);
    expect(screen.queryByText('Neighbourhood backlink')).toBeNull();
    // The Links section keeps its outgoing part and drops its own backlinks part.
    const links = (await screen.findByRole('heading', { level: 2, name: 'Links' })).closest('section')!;
    expect([...links.querySelectorAll('h3')].map((h) => h.textContent)).not.toContain('Backlinks');
    expect(within(links).queryByText(LINK_INDEX_PENDING_TEXT)).toBeNull();
  });

  test('a source that declares only the backlinks read gets the panel and no other link read', async () => {
    serveBacklinks(() => respond(200, backlinksPage([entry('a')])), { ...PLAIN_SOURCE, notes: { protocol_version: 1, backlinks: true } });
    open();
    const section = await panel();
    expect(await within(section).findByRole('link', { name: 'Note a' })).toBeTruthy();
    const reads = [...new Set(urls().map((url) => url.pathname).filter((p) => p.startsWith('/api/knowledge-contents/')))];
    expect(reads).toEqual(['/api/knowledge-contents/backlinks']);
    expect(screen.queryByRole('heading', { level: 2, name: 'Links' })).toBeNull();
  });
});

describe('each state is its own', () => {
  test('loading: the read is said while it runs', async () => {
    let release: (value: Response) => void = () => undefined;
    serveBacklinks(() => new Promise<Response>((resolve) => { release = resolve; }));
    open();
    const section = await panel();
    expect(within(section).getByRole('status')).toHaveTextContent(BACKLINKS_LOADING);
    release(respond(200, backlinksPage([entry('a')])));
    expect(await within(section).findByRole('link', { name: 'Note a' })).toBeTruthy();
    expect(within(section).queryByText(BACKLINKS_LOADING)).toBeNull();
  });

  test('entries: each title opens that note in the reader, with the trail kept; category and compartment beside it', async () => {
    serveBacklinks(() => respond(200, backlinksPage([entry('a'), entry('b', { category: 'projects', compartment: { id: 'kf:project-x', label: 'Project X' } })])));
    open();
    const section = await panel();
    const first = await within(section).findByRole('link', { name: 'Note a' });
    expect(within(section).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([knowledgeReadPath(SRC, 'kh.a'), knowledgeReadPath(SRC, 'kh.b')]);
    expect(within(section).getByText('shared · Shared (kf:shared)')).toBeTruthy();
    expect(within(section).getByText('projects · Project X (kf:project-x)')).toBeTruthy();
    expect(within(section).queryByText(BACKLINKS_EMPTY)).toBeNull();
    expect(within(section).queryByRole('button', { name: BACKLINKS_MORE })).toBeNull();
    fireEvent.click(first);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(knowledgeReadPath(SRC, 'kh.a')));
    const trail = await screen.findByRole('navigation', { name: 'Link trail' });
    expect(within(trail).getByRole('link', { name: 'Start' }).getAttribute('href')).toBe(knowledgeReadPath(SRC, START));
  });

  test('no count anywhere: the panel says nothing about how many notes link here', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    serveBacklinks(() => respond(200, backlinksPage(names.map((n) => entry(n)), 'kc.x')));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note e' });
    expect(section.textContent).not.toMatch(/\d/);
    expect(document.body.textContent).not.toMatch(/\d+\s+(notes?|backlinks?)\b/i);
  });

  test('no backlinks: a real empty first page says so, in the same words for none and for only hidden', async () => {
    serveBacklinks(() => respond(200, backlinksPage([])));
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_EMPTY)).toBeTruthy();
    expect(within(section).queryAllByRole('link')).toHaveLength(0);
    expect(within(section).queryByRole('button')).toBeNull();
    expect(within(section).queryByText(LINK_INDEX_PENDING_TEXT)).toBeNull();
  });

  test('not_available_yet: "available after the link index update", never an empty list, never an error', async () => {
    serveBacklinks(() => refusal(403, 'not_available_yet'));
    open();
    const section = await panel();
    expect(await within(section).findByText(LINK_INDEX_PENDING_TEXT)).toBeTruthy();
    expect(within(section).queryByText(BACKLINKS_EMPTY)).toBeNull();
    expect(within(section).queryByText(BACKLINKS_UNAVAILABLE)).toBeNull();
    expect(within(section).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Start' })).toBeTruthy();
  });

  test('not_supported (the panel is shown only when declared, so a race): unavailable, no Retry, the page renders', async () => {
    serveBacklinks(() => refusal(403, 'not_supported'));
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_UNAVAILABLE)).toBeTruthy();
    expect(within(section).queryByRole('button')).toBeNull();
    expect(within(section).queryByText(BACKLINKS_EMPTY)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Start' })).toBeTruthy();
  });

  test.each([
    ['source_unavailable', 503],
    ['source_timed_out', 504],
    ['transport', 502],
    ['source_protocol_error', 502],
  ])('a failure (%s): "Backlinks are not available right now", the page still renders, Retry reads again', async (code, status) => {
    let calls = 0;
    serveBacklinks(() => { calls += 1; return calls === 1 ? refusal(status, code) : respond(200, backlinksPage([entry('a')])); });
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_UNAVAILABLE)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Start' })).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null]);
    fireEvent.click(within(section).getByRole('button', { name: 'Retry' }));
    expect(await within(section).findByRole('link', { name: 'Note a' })).toBeTruthy();
    expect(backlinkReads()).toEqual([null, null]);
    expect(within(section).queryByText(BACKLINKS_UNAVAILABLE)).toBeNull();
  });

  test('a dropped connection is a failure with Retry too', async () => {
    let calls = 0;
    serveBacklinks(() => { calls += 1; if (calls === 1) throw new TypeError('network'); return respond(200, backlinksPage([entry('a')])); });
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_UNAVAILABLE)).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'Retry' }));
    expect(await within(section).findByRole('link', { name: 'Note a' })).toBeTruthy();
  });

  test('a refusal (the note itself is open): the same concealed sentence, no cause, no code, no Retry; the page stays', async () => {
    serveBacklinks(() => refusal(403, 'refused'));
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_UNAVAILABLE)).toBeTruthy();
    expect(within(section).queryByRole('button')).toBeNull();
    expect(section.textContent).not.toMatch(/refused|access|22222222/i);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Start' })).toBeTruthy();
  });

  test('partial: the entries that answered, and that some could not be confirmed, with no number', async () => {
    serveBacklinks(() => respond(200, backlinksPage([entry('a')], undefined, { status: 'partial', reasons: ['source_refused'] })));
    open();
    const section = await panel();
    expect(await within(section).findByRole('link', { name: 'Note a' })).toBeTruthy();
    expect(within(section).getByText(BACKLINKS_PARTIAL)).toBeTruthy();
    expect(section.textContent).not.toMatch(/\d/);
  });

  test('a page whose every entry could not be confirmed is not "no backlinks" while more pages remain', async () => {
    serveBacklinks(() => respond(200, backlinksPage([], 'kc.1', { status: 'partial', reasons: ['source_refused'] })));
    open();
    const section = await panel();
    expect(await within(section).findByRole('button', { name: BACKLINKS_MORE })).toBeTruthy();
    expect(within(section).queryByText(BACKLINKS_EMPTY)).toBeNull();
    expect(within(section).getByText(BACKLINKS_PARTIAL)).toBeTruthy();
  });
});

describe('the source\'s text is shown as text', () => {
  test('a title, a category and a compartment label holding markup make no element and no link', async () => {
    const MARKUP = '<img src=x onerror=alert(1)><a href="https://evil.example/">x</a><script>alert(2)</script>';
    serveBacklinks(() => respond(200, backlinksPage([entry('a', { title: MARKUP, category: MARKUP, compartment: { id: 'kf:shared', label: MARKUP } })])));
    open();
    const section = await panel();
    const link = await within(section).findByRole('link', { name: MARKUP });
    expect(link.querySelectorAll('*')).toHaveLength(0);
    expect(link.getAttribute('href')).toBe(knowledgeReadPath(SRC, 'kh.a'));
    expect(section.querySelectorAll('img, script, a[href^="https://evil.example"]')).toHaveLength(0);
    expect(section.querySelector('.knowledge-read-link-meta')?.querySelectorAll('*')).toHaveLength(0);
    expect(within(section).getAllByRole('link')).toHaveLength(1);
  });
});

const numbered = (pages: number) => (url: URL) => {
  const after = url.searchParams.get('after');
  const n = after ? Number(after.slice(3)) : 0;
  return respond(200, backlinksPage([entry(`p${n + 1}`)], n + 1 < pages ? `kc.${n + 1}` : undefined));
};
const clickMore = async (section: HTMLElement, expectTitle: string) => {
  fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
  expect(await within(section).findByRole('link', { name: expectTitle })).toBeTruthy();
};
const pageNames = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Note p${from + i}`);
const cursors = (count: number) => Array.from({ length: count }, (_, i) => `kc.${i + 1}`);

/**
 * AUTO-LOADING (KV-9, owner answer E907 "Add auto-loading"): the end of the backlinks list in view reads the next page
 * without a click, on the outgoing links' rule and with the same constant: at most AUTO_PAGE_READ_CEILING automatic
 * pages per opened note, then "More backlinks" reads on. IntersectionObserver is defined here (jsdom has none) and
 * reports the end of anything observed in view at once, twice over, as a real browser may for a short list.
 */
describe('backlinks auto-loading at the end of the list', () => {
  const original = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  let observed: Element[] = [];
  beforeEach(() => {
    observed = [];
    class EndInView {
      constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) { /* nothing */ }
      observe(node: Element) { observed.push(node); queueMicrotask(() => { this.callback([{ isIntersecting: true }]); this.callback([{ isIntersecting: true }]); }); }
      unobserve() { /* nothing */ }
      disconnect() { /* nothing */ }
      takeRecords() { return []; }
    }
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = EndInView;
  });
  afterEach(() => { (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = original; });

  test('the ceiling is the outgoing links\' one: eight pages', () => {
    expect(AUTO_PAGE_READ_CEILING).toBe(8);
  });

  test('the end in view reads the next pages by itself, up to the ceiling; then the button reads on', async () => {
    serveBacklinks(numbered(40));
    open();
    const section = await panel();
    const last = `Note p${AUTO_PAGE_READ_CEILING + 1}`;
    expect(await within(section).findByRole('link', { name: last })).toBeTruthy();
    await settle();
    // The first page and exactly AUTO_PAGE_READ_CEILING automatic pages, each cursor once, in order.
    expect(backlinkReads()).toEqual([null, ...cursors(AUTO_PAGE_READ_CEILING)]);
    expect(within(section).getAllByRole('link').map((a) => a.textContent)).toEqual(pageNames(1, AUTO_PAGE_READ_CEILING + 1));
    // The sentinel observed is in the backlinks panel, and it is hidden from assistive technology.
    expect(observed.some((node) => section.contains(node) && node.getAttribute('aria-hidden') === 'true')).toBe(true);
    // Past the ceiling the button is shown, enabled, a real button, and a click reads the next page.
    const more = within(section).getByRole('button', { name: BACKLINKS_MORE });
    expect(more.tagName).toBe('BUTTON');
    expect(more).not.toBeDisabled();
    // With prefers-reduced-motion nothing animates: the panel holds no spinner at all.
    expect(section.querySelector('.axm-spin')).toBeNull();
    await clickMore(section, `Note p${AUTO_PAGE_READ_CEILING + 2}`);
    await settle();
    expect(backlinkReads()).toEqual([null, ...cursors(AUTO_PAGE_READ_CEILING + 1)]);
  });

  test.each([[2], [3]])('an honest list of %i pages is read whole by itself, in exactly that many reads', async (pages) => {
    serveBacklinks(numbered(pages));
    open();
    const section = await panel();
    expect(await within(section).findByRole('link', { name: `Note p${pages}` })).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, ...cursors(pages - 1)]);
    expect(within(section).queryByText(BACKLINKS_STALLED)).toBeNull();
    expect(within(section).queryByRole('button', { name: BACKLINKS_MORE })).toBeNull();
  });

  test('no request without a cursor: a single page reads nothing more, nor does a truncated page without a cursor', async () => {
    serveBacklinks(() => respond(200, { ...backlinksPage([entry('p1')]), truncated: true }));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    await settle();
    expect(backlinkReads()).toEqual([null]);
    expect(within(section).queryByRole('button', { name: BACKLINKS_MORE })).toBeNull();
    expect(observed.filter((node) => section.contains(node))).toEqual([]);
  });

  test('no double request: while the next page is read, the end reported in view again asks nothing else', async () => {
    const held: Array<() => void> = [];
    serveBacklinks((url) => {
      const after = url.searchParams.get('after');
      if (!after) return respond(200, backlinksPage([entry('p1')], 'kc.1'));
      return new Promise<Response>((resolve) => { held.push(() => resolve(respond(200, backlinksPage([entry('p2')])))); });
    });
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    await waitFor(() => expect(held).toHaveLength(1));
    // The button is still there (disabled while the read runs, as for a click).
    expect(within(section).getByRole('button', { name: 'Loading…' })).toBeDisabled();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
    act(() => { held[0](); });
    expect(await within(section).findByRole('link', { name: 'Note p2' })).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
  });

  test('an automatic read that fails stops auto-loading: what is shown stays, the button retries, and only clicks read on', async () => {
    let failures = 0;
    serveBacklinks((url) => {
      const after = url.searchParams.get('after');
      if (after === 'kc.1' && failures === 0) { failures += 1; return refusal(503, 'source_unavailable'); }
      return numbered(40)(url);
    });
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_MORE_FAILED)).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
    expect(within(section).getByRole('link', { name: 'Note p1' })).toBeTruthy();
    expect(within(section).queryByText(BACKLINKS_UNAVAILABLE)).toBeNull();
    const retry = within(section).getByRole('button', { name: BACKLINKS_MORE });
    expect(retry).not.toBeDisabled();
    await clickMore(section, 'Note p2');
    await settle();
    // The click read page 2; the end still in view reads nothing more by itself.
    expect(backlinkReads()).toEqual([null, 'kc.1', 'kc.1']);
    expect(within(section).queryByText(BACKLINKS_MORE_FAILED)).toBeNull();
    await clickMore(section, 'Note p3');
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1', 'kc.1', 'kc.2']);
  });

  test('a source that gives the same cursor again stops the automatic walk: no loop, no button', async () => {
    serveBacklinks((url) => (url.searchParams.get('after') ? respond(200, backlinksPage([entry('p2')], 'kc.1')) : respond(200, backlinksPage([entry('p1')], 'kc.1'))));
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_STALLED)).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
    expect(within(section).queryByRole('button', { name: BACKLINKS_MORE })).toBeNull();
  });

  test('a new note starts a new walk with its own ceiling', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [BACKLINKS_SOURCE] }),
      '/api/knowledge-contents': (url) => respond(200, content(url.searchParams.get('handle') === 'kh.p1' ? '# Note P1 page\n\nText.\n' : BODY)),
      '/api/knowledge-contents/links': () => respond(200, linksAnswer),
      '/api/knowledge-contents/backlinks': numbered(40),
    });
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: `Note p${AUTO_PAGE_READ_CEILING + 1}` });
    await settle();
    expect(backlinkReads()).toHaveLength(AUTO_PAGE_READ_CEILING + 1);
    fireEvent.click(within(section).getByRole('link', { name: 'Note p1' }));
    await screen.findByRole('heading', { level: 1, name: 'Note P1 page' });
    const sectionB = await panel();
    await within(sectionB).findByRole('link', { name: `Note p${AUTO_PAGE_READ_CEILING + 1}` });
    await settle();
    // Each note's walk reads each of its own cursors once, up to its own ceiling; no cursor of the first note is ever
    // read under the second note's handle (the first page may be asked twice while the move settles: not paging).
    const cursorReadsFor = (handle: string) => urls()
      .filter((url) => url.pathname === '/api/knowledge-contents/backlinks' && url.searchParams.get('handle') === handle)
      .map((url) => url.searchParams.get('after')).filter((after) => after !== null);
    expect(cursorReadsFor(START)).toEqual(cursors(AUTO_PAGE_READ_CEILING));
    expect(cursorReadsFor('kh.p1')).toEqual(cursors(AUTO_PAGE_READ_CEILING));
    expect(within(sectionB).getByRole('button', { name: BACKLINKS_MORE })).not.toBeDisabled();
  });
});

/**
 * Without an IntersectionObserver (jsdom has none) nothing is read automatically, and the button pages on its own:
 * every page is a click, as before auto-loading.
 */
describe('the button reads on, one click a page', () => {
  test('every page is a click, with no ceiling: ten clicks read ten more pages, earlier pages kept', async () => {
    serveBacklinks(numbered(40));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    for (let page = 2; page <= 11; page += 1) {
      await clickMore(section, `Note p${page}`);
      await waitFor(() => expect(within(section).getByRole('button', { name: BACKLINKS_MORE })).not.toBeDisabled());
    }
    await settle();
    expect(backlinkReads()).toEqual([null, ...Array.from({ length: 10 }, (_, i) => `kc.${i + 1}`)]);
    expect(within(section).getAllByRole('link').map((a) => a.textContent)).toEqual(Array.from({ length: 11 }, (_, i) => `Note p${i + 1}`));
  });

  test.each([[2], [3]])('an honest list of %i pages is read in exactly that many reads, one click each', async (pages) => {
    serveBacklinks(numbered(pages));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    for (let page = 2; page <= pages; page += 1) await clickMore(section, `Note p${page}`);
    await settle();
    expect(backlinkReads()).toEqual([null, ...Array.from({ length: pages - 1 }, (_, i) => `kc.${i + 1}`)]);
    expect(within(section).queryByText(BACKLINKS_STALLED)).toBeNull();
    expect(within(section).queryByRole('button', { name: BACKLINKS_MORE })).toBeNull();
  });

  test('a failing next page keeps what is shown and the button; nothing is read again until a click', async () => {
    let failures = 0;
    serveBacklinks((url) => {
      if (!url.searchParams.get('after')) return respond(200, backlinksPage([entry('p1')], 'kc.1'));
      if (failures === 0) { failures += 1; return refusal(503, 'source_unavailable'); }
      return respond(200, backlinksPage([entry('p2')]));
    });
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
    expect(await within(section).findByText(BACKLINKS_MORE_FAILED)).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
    expect(within(section).getByRole('link', { name: 'Note p1' })).toBeTruthy();
    expect(within(section).queryByText(BACKLINKS_UNAVAILABLE)).toBeNull();
    await clickMore(section, 'Note p2');
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1', 'kc.1']);
    expect(within(section).queryByText(BACKLINKS_MORE_FAILED)).toBeNull();
  });

  test('a cursor the core no longer accepts (invalid_cursor) on page 2 keeps page 1 and offers the button', async () => {
    serveBacklinks((url) => (url.searchParams.get('after') ? refusal(403, 'invalid_cursor') : respond(200, backlinksPage([entry('p1')], 'kc.1'))));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
    expect(await within(section).findByText(BACKLINKS_MORE_FAILED)).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
    expect(within(section).getByRole('button', { name: BACKLINKS_MORE })).toBeTruthy();
  });

  test('a source that gives the same cursor again stops the walk: no loop, no button', async () => {
    serveBacklinks((url) => (url.searchParams.get('after') ? respond(200, backlinksPage([entry('p2')], 'kc.1')) : respond(200, backlinksPage([entry('p1')], 'kc.1'))));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
    expect(await within(section).findByText(BACKLINKS_STALLED)).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
    expect(within(section).getByRole('link', { name: 'Note p2' })).toBeTruthy();
    expect(within(section).queryByRole('button', { name: BACKLINKS_MORE })).toBeNull();
  });

  test('a cursor already seen earlier in the walk stops it too', async () => {
    const next: Record<string, [string, string]> = { 'kc.1': ['p2', 'kc.2'], 'kc.2': ['p3', 'kc.1'] };
    serveBacklinks((url) => {
      const after = url.searchParams.get('after');
      if (!after) return respond(200, backlinksPage([entry('p1')], 'kc.1'));
      const [name, cursor] = next[after];
      return respond(200, backlinksPage([entry(name)], cursor));
    });
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    await clickMore(section, 'Note p2');
    fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
    expect(await within(section).findByText(BACKLINKS_STALLED)).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1', 'kc.2']);
  });

  test('a stalled walk with no entries says only that it stalled, never "no backlinks" beside it', async () => {
    const partial = { status: 'partial', reasons: ['source_refused'] };
    serveBacklinks((url) => respond(200, backlinksPage([], 'kc.1', url.searchParams.get('after') ? undefined : partial)));
    open();
    const section = await panel();
    await within(section).findByRole('button', { name: BACKLINKS_MORE });
    fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
    expect(await within(section).findByText(BACKLINKS_STALLED)).toBeTruthy();
    expect(within(section).queryByText(BACKLINKS_EMPTY)).toBeNull();
    expect(within(section).queryAllByRole('link')).toHaveLength(0);
  });

  test('a page 1 that was partial stays partial after a complete page 2', async () => {
    serveBacklinks((url) => (url.searchParams.get('after')
      ? respond(200, backlinksPage([entry('p2')]))
      : respond(200, backlinksPage([entry('p1')], 'kc.1', { status: 'partial', reasons: ['source_refused'] }))));
    open();
    const section = await panel();
    expect(await within(section).findByText(BACKLINKS_PARTIAL)).toBeTruthy();
    await clickMore(section, 'Note p2');
    expect(within(section).getByText(BACKLINKS_PARTIAL)).toBeTruthy();
    expect(within(section).getByRole('link', { name: 'Note p1' })).toBeTruthy();
  });

  test('one read in flight: two clicks before the panel re-renders read the next page once', async () => {
    serveBacklinks(numbered(3));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    const button = within(section).getByRole('button', { name: BACKLINKS_MORE });
    act(() => { button.click(); button.click(); });
    expect(await within(section).findByRole('link', { name: 'Note p2' })).toBeTruthy();
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
  });

  test('one read in flight: while page 2 is read nothing else is asked, and leaving the page cancels it', async () => {
    let pending: AbortSignal | undefined;
    serveBacklinks((url) => (url.searchParams.get('after') ? new Promise<Response>(() => undefined) : respond(200, backlinksPage([entry('p1')], 'kc.1'))));
    const inner = vi.mocked(authenticatedFetch).getMockImplementation()!;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      if (new URL(String(input), 'http://board.invalid').searchParams.get('after')) pending = (init as RequestInit | undefined)?.signal ?? undefined;
      return inner(input, init);
    });
    const { unmount } = open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
    await waitFor(() => expect(pending).toBeDefined());
    const button = within(section).getByRole('button', { name: 'Loading…' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    await settle();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
    expect(pending!.aborted).toBe(false);
    unmount();
    expect(pending!.aborted).toBe(true);
  });
});

/**
 * Review N1: moving from note A to note B while A's backlinks read is still out. A's answer arrives late and must
 * never be shown under B. The fetch double ignores the abort signal and answers anyway, as a slow server can.
 */
describe('a late answer for the note left behind', () => {
  const late = () => {
    const held: Array<() => void> = [];
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [BACKLINKS_SOURCE] }),
      '/api/knowledge-contents': (url) => respond(200, content(url.searchParams.get('handle') === 'kh.b' ? '# Note B page\n\nText.\n' : BODY)),
      '/api/knowledge-contents/links': () => respond(200, linksAnswer),
      '/api/knowledge-contents/backlinks': (url) => {
        const handle = url.searchParams.get('handle');
        if (handle === 'kh.b') return respond(200, backlinksPage([entry('fromB')]));
        // A: the first page answers at once (with a link to B); its page 2 is held until the test releases it.
        if (!url.searchParams.get('after')) return respond(200, backlinksPage([entry('b'), entry('fromA')], 'kc.1'));
        return new Promise<Response>((resolve) => { held.push(() => resolve(respond(200, backlinksPage([entry('lateA')])))); });
      },
    });
    return held;
  };

  test('A\'s next page answering after the move to B never appears under B', async () => {
    const held = late();
    open();
    const section = await panel();
    fireEvent.click(await within(section).findByRole('button', { name: BACKLINKS_MORE }));
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(within(section).getByRole('link', { name: 'Note b' }));
    await screen.findByRole('heading', { level: 1, name: 'Note B page' });
    const sectionB = await panel();
    await within(sectionB).findByRole('link', { name: 'Note fromB' });
    held[0]();
    await settle();
    expect(within(sectionB).getAllByRole('link').map((a) => a.textContent)).toEqual(['Note fromB']);
    expect(screen.queryByText('Note lateA')).toBeNull();
    expect(screen.queryByText('Note fromA')).toBeNull();
    expect(within(sectionB).queryByRole('button', { name: 'Loading…' })).toBeNull();
  });

  test('A\'s first page answering after the move to B never appears under B', async () => {
    const releases: Array<() => void> = [];
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [BACKLINKS_SOURCE] }),
      '/api/knowledge-contents': (url) => respond(200, content(url.searchParams.get('handle') === 'kh.b' ? '# Note B page\n\nText.\n' : BODY)),
      '/api/knowledge-contents/links': () => respond(200, { ...linksAnswer, links: [{ handle: 'kh.b', title: 'Note b', contentKind: 'docs', category: 'shared', compartment: SHARED }] }),
      '/api/knowledge-contents/backlinks': (url) => (url.searchParams.get('handle') === 'kh.b'
        ? respond(200, backlinksPage([entry('fromB')]))
        : new Promise<Response>((resolve) => { releases.push(() => resolve(respond(200, backlinksPage([entry('lateA')])))); })),
    });
    open();
    await panel();
    await waitFor(() => expect(releases).toHaveLength(1));
    const links = (await screen.findByRole('heading', { level: 2, name: 'Links' })).closest('section')!;
    fireEvent.click(await within(links).findByRole('link', { name: 'Note b' }));
    await screen.findByRole('heading', { level: 1, name: 'Note B page' });
    const sectionB = await panel();
    await within(sectionB).findByRole('link', { name: 'Note fromB' });
    releases[0]();
    await settle();
    expect(within(sectionB).getAllByRole('link').map((a) => a.textContent)).toEqual(['Note fromB']);
    expect(screen.queryByText('Note lateA')).toBeNull();
  });
});

describe('without IntersectionObserver nothing is read automatically', () => {
  test('only the button reads the next page', async () => {
    serveBacklinks((url) => (url.searchParams.get('after') ? respond(200, backlinksPage([entry('p2')])) : respond(200, backlinksPage([entry('p1')], 'kc.1'))));
    open();
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note p1' });
    await settle();
    expect(backlinkReads()).toEqual([null]);
    fireEvent.click(within(section).getByRole('button', { name: BACKLINKS_MORE }));
    expect(await within(section).findByRole('link', { name: 'Note p2' })).toBeTruthy();
    expect(backlinkReads()).toEqual([null, 'kc.1']);
  });
});

describe('accessibility', () => {
  test('the page with the backlinks panel is axe-clean, the panel has its own heading, and every control is reachable by keyboard', async () => {
    serveBacklinks(() => respond(200, backlinksPage([entry('a'), entry('b')], 'kc.1', { status: 'partial', reasons: ['source_refused'] })));
    const { container } = open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    const section = await panel();
    await within(section).findByRole('link', { name: 'Note b' });
    expect(section.getAttribute('aria-labelledby')).toBe('knowledge-read-backlinks-title');
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
    for (const a of within(section).getAllByRole('link')) expect(a.tabIndex).toBe(0);
    const more = within(section).getByRole('button', { name: BACKLINKS_MORE });
    expect(more.tagName).toBe('BUTTON');
    expect(more).not.toBeDisabled();
  });
});
