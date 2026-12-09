// @vitest-environment jsdom
/**
 * THE FULL-PAGE KNOWLEDGE READER (card d1063d31, knowledge views design v5 §4, slice S1).
 *
 * A deep link loads the note through GET /knowledge-contents alone; the page's
 * refusal comes only from that read and is one state for every access code;
 * the links panel is asked for only when the source declares the capability,
 * and a links failure never refuses the page.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import axe from 'axe-core';
import KnowledgeReadPage, { AUTO_PAGE_READ_CEILING, LINKS_MORE_FAILED, LINKS_STALLED, LINKS_UNAVAILABLE, LINK_NOT_LOADED, PROPERTIES_UNREAD } from './KnowledgeReadPage';
import { KnowledgeReader } from '../components/knowledge/KnowledgeReader';
import { formatDateTime } from '../utils/dateFormat';
import { KEY_RETIRED_TEXT, MOC_PLAIN_LIST_TITLE, PAGE_REFUSED_TEXT, READ_JOIN_LIMIT, READ_ORIGIN_MAX_CHARS, knowledgeReadPath } from '../components/knowledge/knowledgeRead';
import { LINK_INDEX_PENDING_TEXT } from '../components/knowledge/knowledgeModel';
import { authenticatedFetch } from '../utils/auth';
import type { KnowledgeMarkdownViewProps } from '../components/knowledge/markdown/KnowledgeMarkdownView';
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
// The renderer is a lazy chunk. A gate can hold it "still loading", so the page's loading state can be seen;
// otherwise the real view renders.
const viewGate = vi.hoisted(() => ({ hold: false }));
vi.mock('../components/knowledge/markdown/KnowledgeMarkdownView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/knowledge/markdown/KnowledgeMarkdownView')>();
  const { createElement } = await import('react');
  const pending = new Promise<never>(() => undefined);
  return { ...actual, default: (props: KnowledgeMarkdownViewProps) => { if (viewGate.hold) throw pending; return createElement(actual.default, props); } };
});
// Census 9b761f09: a file that runs axe carries a bounded per-file time budget.
vi.setConfig({ testTimeout: 60000 });

const SRC = '00000000-0000-4000-8000-00000000a001';
const PLAIN_SOURCE = { id: SRC, name: 'Team notes', claimsMode: 'none' };
const NOTE_SOURCE = { ...PLAIN_SOURCE, notes: { protocol_version: 1, neighbourhood: true } };
const NOTE = '# Release runbook\n\nIntro.\n\n## Build\n\ntext\n\n### Check the digest\n\n## Ship\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
// Source bytes that would act if they ever reached the page as markup: a script, an image that fetches, a
// refresh that navigates away, and a link elsewhere.
const MARKUP = '<script>alert(1)</script> <img src=x onerror=alert(2)> <meta http-equiv="refresh" content="0;url=https://evil.example/"> <a href="https://evil.example/">elsewhere</a>';
const MARKED_NOTE = `${NOTE}\n${MARKUP}\n`;
const ACTIVE = '.knowledge-read-article script, .knowledge-read-article img, .knowledge-read-article meta, .knowledge-read-article a[href^="https://evil.example"]';
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const content = (text: string, extra: Record<string, unknown> = {}) => ({
  success: true, protocol_version: 2, status: 'content', content_base64: b64(text), sha256: 'c'.repeat(64), offset: 0,
  byteLength: text.length, totalBytes: text.length, truncated: false,
  provenance: { sourceId: SRC, compartment: { id: 'kf:shared', label: 'Shared' }, contentKind: 'docs', category: 'relaybrain:note' },
  retrieval: { status: 'complete', reasons: [] }, auditRef: '11111111-1111-4111-8111-111111111111', ...extra,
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
const paths = () => vi.mocked(authenticatedFetch).mock.calls.map(([input]) => new URL(String(input), 'http://board.invalid').pathname);

/** The app shell's own <main> landmark, and where the router says the reader is. */
function Where() { const location = useLocation(); return <p data-testid="where">{location.pathname + location.search + location.hash}</p>; }
function open(handle = 'kh.sealed+/=') {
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

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('a deep link', () => {
  test('loads the note through GET /knowledge-contents with the handle from the link, rendered, with a table of contents', async () => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(NOTE)) });
    const { container } = open();
    const heading = await screen.findByRole('heading', { level: 1, name: 'Release runbook' }, { timeout: 5000 });
    expect(heading.id).toBe('kn-h-release-runbook');
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1));
    const contentCalls = vi.mocked(authenticatedFetch).mock.calls.map(([input]) => new URL(String(input), 'http://board.invalid')).filter((url) => url.pathname === '/api/knowledge-contents');
    expect(contentCalls.map((url) => url.searchParams.get('handle'))).toEqual(['kh.sealed+/=']);
    const toc = screen.getByRole('navigation', { name: 'Table of contents' });
    const anchors = within(toc).getAllByRole('link');
    // Each entry is the page's OWN link plus the anchor (the document's <base href> would send a bare #id elsewhere).
    const page = knowledgeReadPath(SRC, 'kh.sealed+/=');
    expect(anchors.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Release runbook', `${page}#kn-h-release-runbook`], ['Build', `${page}#kn-h-build`], ['Check the digest', `${page}#kn-h-check-the-digest`], ['Ship', `${page}#kn-h-ship`],
    ]);
    for (const a of anchors) expect(container.querySelector(`[id="${a.getAttribute('href')!.split('#')[1]}"]`)).not.toBeNull();
    expect(container.querySelector('.kn-md table')).not.toBeNull();
    const facts = screen.getByRole('region', { name: 'About this note' });
    expect(within(facts).getByText('Shared (kf:shared)')).toBeTruthy();
    expect(within(facts).getByText('c'.repeat(64))).toBeTruthy();
    expect(within(facts).getByText('11111111-1111-4111-8111-111111111111')).toBeTruthy();
    expect(await screen.findByText('Knowledge · Team notes')).toBeTruthy();
  });

  test('Raw shows the exact text, and the page title comes back as its own heading', async () => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(MARKED_NOTE)) });
    open();
    await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
    fireEvent.click(screen.getByRole('radio', { name: 'Raw' }));
    // The markup in the note is shown as text: the exact source, and not one element made from it.
    const raw = document.querySelector('pre.knowledge-read-raw')!;
    expect(raw.textContent).toBe(MARKED_NOTE);
    expect(raw.querySelectorAll('*')).toHaveLength(0);
    expect(document.querySelectorAll(ACTIVE)).toHaveLength(0);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.queryByRole('navigation', { name: 'Table of contents' })).toBeNull();
  });

  test('while the renderer is still loading, the note is shown as text, never as markup', async () => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(MARKED_NOTE)) });
    viewGate.hold = true;
    try {
      open();
      const pre = await waitFor(() => { const node = document.querySelector('pre.knowledge-read-raw'); expect(node).not.toBeNull(); return node!; });
      expect(pre.textContent).toBe(MARKED_NOTE);
      expect(pre.querySelectorAll('*')).toHaveLength(0);
      expect(document.querySelectorAll(ACTIVE)).toHaveLength(0);
    } finally {
      viewGate.hold = false;
    }
  });

  test('windows are joined as bytes up to 2 MiB, then "Load the rest" continues; a character split across windows survives', async () => {
    const chunk = 'é'.repeat(300 * 1024); // 600 KiB of two-byte characters
    const one = new TextEncoder().encode(chunk);
    const stream = new Uint8Array(one.length * 6);
    for (let i = 0; i < 6; i += 1) stream.set(one, i * one.length);
    const size = one.length - 1; // an odd window size: every window boundary cuts a character
    const windows = Math.ceil(stream.length / size);
    const encode = (bytes: Uint8Array) => { let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); };
    let served = 0;
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }),
      '/api/knowledge-contents': (url) => {
        served += 1;
        const n = url.searchParams.get('continuation') ? Number(url.searchParams.get('continuation')!.slice(1)) : 0;
        const body = stream.subarray(n * size, (n + 1) * size);
        return respond(200, { ...content(''), content_base64: encode(body), continuation: n + 1 < windows ? `c${n + 1}` : undefined });
      },
    });
    open();
    const more = await screen.findByRole('button', { name: 'Load the rest' }, { timeout: 20000 });
    expect(served).toBe(Math.ceil(READ_JOIN_LIMIT / size));
    fireEvent.click(more);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load the rest' })).toBeNull(), { timeout: 20000 });
    expect(served).toBe(windows);
    fireEvent.click(screen.getByRole('radio', { name: 'Raw' }));
    const raw = document.querySelector('pre.knowledge-read-raw')?.textContent ?? '';
    expect(raw.length).toBe(chunk.length * 6);
    expect(raw).not.toContain('\uFFFD');
  }, 60000);
});


describe('the page refusal comes only from the get read', () => {
  const READ_REF = '22222222-2222-4222-8222-222222222222';
  const REFUSALS: Array<[number, Record<string, unknown>]> = [
    [403, { success: false, refused: 'not_authorized', protocol_version: 2, status: 'refused', code: 'refused', auditRef: READ_REF }],
    [403, { success: false, refused: 'source_refused' }],
    [403, { success: false, refused: 'not_authorized' }],
    [403, { success: false, code: 'FORBIDDEN', error: 'This identity is not authorized for the requested operation' }],
    [404, { success: false, code: 'RESOURCE_NOT_FOUND', error: 'Not found' }],
  ];
  test.each(REFUSALS)('five refused codes are one page state that names no code (%i %j)', async (status, body) => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [NOTE_SOURCE] }), '/api/knowledge-contents': () => respond(status, body) });
    open();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(PAGE_REFUSED_TEXT)).toBeTruthy();
    const text = document.body.textContent ?? '';
    for (const code of ['not_authorized', 'source_refused', 'FORBIDDEN', 'RESOURCE_NOT_FOUND', 'refused', READ_REF]) expect(text).not.toContain(code);
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(paths()).not.toContain('/api/knowledge-contents/neighbourhood');
  });

  test('a retired handle key says to search again (Q11 A)', async () => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(400, { success: false, refused: 'handle_key_retired' }) });
    open();
    expect(within(await screen.findByRole('alert')).getByText(KEY_RETIRED_TEXT)).toBeTruthy();
  });

  test('SOURCE_CATEGORY_NOT_DECLARED shows the undeclared category and descriptor version plainly without Retry', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [NOTE_SOURCE] }),
      '/api/knowledge-contents': () => respond(403, {
        success: false,
        refused: 'SOURCE_CATEGORY_NOT_DECLARED',
        protocol_version: 2,
        status: 'refused',
        code: 'SOURCE_CATEGORY_NOT_DECLARED',
        error: 'Source answer category "acme:ghost" is not declared by pinned descriptor version 6.',
        message: 'Source answer category "acme:ghost" is not declared by pinned descriptor version 6.',
        auditRef: READ_REF,
      }),
    });
    open();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('SOURCE_CATEGORY_NOT_DECLARED');
    expect(alert.textContent).toContain('acme:ghost');
    expect(alert.textContent).toContain('pinned descriptor version 6');
    expect(alert.textContent).not.toContain(PAGE_REFUSED_TEXT);
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(paths()).not.toContain('/api/knowledge-contents/links');
  });

  test('a source that is unavailable for now offers Retry, not the refusal', async () => {
    let calls = 0;
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }),
      '/api/knowledge-contents': () => { calls += 1; return calls === 1 ? respond(503, { success: false, code: 'source_unavailable' }) : respond(200, content(NOTE)); },
    });
    open();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toContain(PAGE_REFUSED_TEXT);
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
  });
});

describe('the links panel is capability-aware (design B6)', () => {
  test('a source without notes makes no links request and still shows the page', async () => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(NOTE)) });
    open();
    await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(paths().filter((p) => p.startsWith('/api/knowledge-contents/'))).toEqual([]);
    expect(screen.queryByRole('heading', { name: 'Links' })).toBeNull();
  });

  test.each(['not_supported', 'source_unavailable', 'source_timed_out', 'refused'])('%s from links: the page renders and the panel says links are not available', async (code) => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [NOTE_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, content(NOTE)),
      '/api/knowledge-contents/neighbourhood': () => respond(code === 'refused' ? 403 : 502, { success: false, code, refused: code }),
    });
    open();
    await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
    const panel = (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;
    expect(await within(panel).findByText(LINKS_UNAVAILABLE)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(PAGE_REFUSED_TEXT)).toBeNull();
  });

  test('a declaring source gets outgoing links, backlinks and references, each note at its own full-page link', async () => {
    const node = (i: number, linked: boolean, backlinked: boolean) => ({ handle: `kh.n${i}`, title: `Note ${i}`, contentKind: 'docs', category: 'relaybrain:note-note', compartment: 'kf:shared', depth: 1, linked, backlinked });
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [NOTE_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, content(NOTE)),
      '/api/knowledge-contents/neighbourhood': (url) => respond(200, url.searchParams.get('after')
        ? { sourceId: SRC, start: { handle: 'kh.sealed+/=', title: 'Release runbook', references: [] }, nodes: [node(3, true, false)], truncated: false }
        : { sourceId: SRC, start: { handle: 'kh.sealed+/=', title: 'Release runbook', references: [{ kind: 'task', id: '33333333-3333-4333-8333-333333333333', revision: '9' }, { kind: 'report', id: 'javascript:alert(1)', revision: 'x' }] }, nodes: [node(1, true, false), node(2, false, true)], truncated: true, after: 'kc.after' }),
    });
    open();
    const panel = (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;
    const one = await within(panel).findByRole('link', { name: 'Note 1' });
    expect(one.getAttribute('href')).toBe(knowledgeReadPath(SRC, 'kh.n1'));
    expect(within(panel).getByRole('link', { name: 'Note 2' })).toBeTruthy();
    expect(within(panel).getByRole('link', { name: /Task 33333333/ }).getAttribute('href')).toBe('/tasks/33333333-3333-4333-8333-333333333333');
    expect(within(panel).getByText(/^Report javascript:alert\(1\)/).closest('a')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'More links' }));
    expect(await within(panel).findByRole('link', { name: 'Note 3' })).toBeTruthy();
    const neighbourhood = vi.mocked(authenticatedFetch).mock.calls.map(([input]) => new URL(String(input), 'http://board.invalid')).filter((url) => url.pathname === '/api/knowledge-contents/neighbourhood');
    expect(neighbourhood.map((url) => [url.searchParams.get('handle'), url.searchParams.get('depth'), url.searchParams.get('after')])).toEqual([['kh.sealed+/=', '1', null], ['kh.sealed+/=', '1', 'kc.after']]);
  });
});

describe('in-page anchors', () => {
  test('a table-of-contents entry and an in-note footnote link stay on this page, push the anchor and scroll to it', async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this.id); } as typeof original;
    try {
      serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(NOTE + '\nSee[^1].\n\n[^1]: The note.\n')) });
      const { container } = open();
      await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
      const page = knowledgeReadPath(SRC, 'kh.sealed+/=');
      // The table of contents follows the rendered note (the view reports its headings in an effect): wait for it.
      fireEvent.click(within(await screen.findByRole('navigation', { name: 'Table of contents' })).getByRole('link', { name: 'Ship' }));
      await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`${page}#kn-h-ship`));
      await waitFor(() => expect(scrolled).toContain('kn-h-ship'));
      const ref = container.querySelector('.kn-md sup a')!;
      expect(ref.getAttribute('href')).toBe('#kn-fn-1');
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      ref.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`${page}#kn-fn-1`));
      await waitFor(() => expect(scrolled).toContain('kn-fn-1'));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});

/**
 * Review round 1, B2: anchors whose ids are not ASCII. The table of contents,
 * an in-note link and a footnote stay on this page and scroll to their
 * targets; an address with a percent-encoded or malformed anchor never throws;
 * back and forward walk the anchors.
 */
describe('in-page anchors in any language (B2)', () => {
  const POLISH = [
    '# Główne kroki', '', 'See[^źródło], [the last part](#Wyłączenie) and [broken](#%E0%A4%A).', '',
    '## Wyłączenie', '', 'one', '', '## \u{1F680} Launch \u{1F680}', '', 'two', '', '## Wyłączenie', '', 'three', '',
    '[^źródło]: A footnote whose label is not ASCII.',
  ].join('\n');
  const page = knowledgeReadPath(SRC, 'kh.sealed+/=');
  function Walk() {
    const navigate = useNavigate();
    return <p><button type="button" onClick={() => navigate(-1)}>Walk back</button><button type="button" onClick={() => navigate(1)}>Walk forward</button></p>;
  }
  function openAt(entry: string) {
    return render(
      <MemoryRouter initialEntries={[entry]}>
        <main>
          <Routes><Route path="/knowledge/read" element={<KnowledgeReadPage />} /></Routes>
          <Where />
          <Walk />
        </main>
      </MemoryRouter>,
    );
  }
  let scrolled: string[] = [];
  const original = Element.prototype.scrollIntoView;
  beforeEach(() => {
    scrolled = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this.id); } as typeof original;
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(POLISH)) });
  });
  afterEach(() => { Element.prototype.scrollIntoView = original; });
  const click = (element: Element) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    element.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const where = () => screen.getByTestId('where').textContent;

  test('the table of contents reaches a non-ASCII, an emoji and a duplicate heading on this page', async () => {
    openAt(page);
    await screen.findByRole('heading', { level: 1, name: 'Główne kroki' });
    const toc = await screen.findByRole('navigation', { name: 'Table of contents' });
    const [first, second] = within(toc).getAllByRole('link', { name: 'Wyłączenie' });
    fireEvent.click(first);
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-h-wyłaczenie'));
    expect(where()).toBe(`${page}#kn-h-wyłaczenie`);
    fireEvent.click(second);
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-h-wyłaczenie-2'));
    fireEvent.click(within(toc).getByRole('link', { name: '\u{1F680} Launch \u{1F680}' }));
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-h-launch'));
  });

  test('an in-note link and a non-ASCII footnote stay on this page and scroll; a malformed one goes nowhere and throws nothing', async () => {
    const { container } = openAt(page);
    await screen.findByRole('heading', { level: 1, name: 'Główne kroki' });
    const [ref, last, broken] = [...container.querySelectorAll('.kn-md p a')];
    expect(click(last)).toBe(true);
    await waitFor(() => expect(where()).toBe(`${page}#kn-h-wyłaczenie`));
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-h-wyłaczenie'));
    expect(click(ref)).toBe(true);
    await waitFor(() => expect(where()).toBe(`${page}#kn-fn-%C5%BAr%C3%B3d%C5%82o`));
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-fn-%C5%BAr%C3%B3d%C5%82o'));
    const back = container.querySelector('.kn-footnotes a[href^="#kn-fn-ref-"]')!;
    expect(click(back)).toBe(true);
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-fn-ref-%C5%BAr%C3%B3d%C5%82o'));
    const before = where();
    expect(click(broken)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(where()).toBe(before);
    expect(screen.getByRole('heading', { level: 1, name: 'Główne kroki' })).toBeTruthy();
  });

  test('back and forward walk the anchors and scroll to each one again', async () => {
    const { container } = openAt(page);
    await screen.findByRole('heading', { level: 1, name: 'Główne kroki' });
    const [ref, last] = [...container.querySelectorAll('.kn-md p a')];
    click(last);
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-h-wyłaczenie'));
    click(ref);
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-fn-%C5%BAr%C3%B3d%C5%82o'));
    fireEvent.click(screen.getByRole('button', { name: 'Walk back' }));
    await waitFor(() => expect(where()).toBe(`${page}#kn-h-wyłaczenie`));
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-h-wyłaczenie'));
    fireEvent.click(screen.getByRole('button', { name: 'Walk forward' }));
    await waitFor(() => expect(scrolled.at(-1)).toBe('kn-fn-%C5%BAr%C3%B3d%C5%82o'));
  });

  test('while the reader is open it places the page itself (manual scroll restoration), and gives it back on close', async () => {
    window.history.scrollRestoration = 'auto';
    const { unmount } = openAt(page);
    await screen.findByRole('heading', { level: 1, name: 'Główne kroki' });
    expect(window.history.scrollRestoration).toBe('manual');
    unmount();
    expect(window.history.scrollRestoration).toBe('auto');
  });

  test('an address with a percent-encoded anchor opens at it; a malformed anchor opens the note without throwing', async () => {
    openAt(`${page}#kn-h-wy%C5%82aczenie`);
    await screen.findByRole('heading', { level: 1, name: 'Główne kroki' });
    await waitFor(() => expect(scrolled).toContain('kn-h-wyłaczenie'));
    cleanup();
    scrolled = [];
    openAt(`${page}#kn-h-%E0%A4%A`);
    await screen.findByRole('heading', { level: 1, name: 'Główne kroki' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(scrolled).toEqual([]);
  });
});

describe('"Load the rest" failure (review round 1, leftover 6)', () => {
  test('a failed continuation keeps the part already read and says so beside the button', async () => {
    const big = `# Big note\n\n${'a'.repeat(READ_JOIN_LIMIT)}\n`;
    let continued = 0;
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }),
      '/api/knowledge-contents': (url) => {
        if (!url.searchParams.get('continuation')) return respond(200, { ...content(''), content_base64: Buffer.from(big, 'utf-8').toString('base64'), continuation: 'c1' });
        continued += 1;
        return respond(503, { success: false, code: 'source_unavailable' });
      },
    });
    open();
    const more = await screen.findByRole('button', { name: 'Load the rest' }, { timeout: 20000 });
    fireEvent.click(more);
    const alert = await screen.findByRole('alert', {}, { timeout: 20000 });
    expect(alert.textContent).toContain('The rest of the note could not be loaded.');
    expect(continued).toBe(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Big note' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Load the rest' })).toBeTruthy();
    expect(screen.queryByText(PAGE_REFUSED_TEXT)).toBeNull();
  }, 60000);
});

describe('actions', () => {
  test('Copy link copies the page address; Open in side panel is retired', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(NOTE)) });
    open();
    await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await screen.findByText('Link copied.');
    expect(writeText).toHaveBeenCalledWith(window.location.href);
    expect(screen.queryByRole('button', { name: 'Open in side panel' })).toBeNull();
  });
});

describe('accessibility', () => {
  test('the page with its table of contents, facts and links panel is axe-clean (structure: landmarks, headings, names, ids)', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [NOTE_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, content(NOTE + '\n> [!note] A callout\n> body\n\nFoot[^1]\n\n[^1]: note\n\n```ts\nconst a = 1;\n```\n\n![pic](https://images.example/p.png)\n')),
      '/api/knowledge-contents/neighbourhood': () => respond(200, { sourceId: SRC, start: { handle: 'kh.sealed+/=', title: 'Release runbook', references: [] }, nodes: [{ handle: 'kh.n1', title: 'Note 1', contentKind: 'docs', category: 'relaybrain:note', compartment: 'kf:shared', depth: 1, linked: true, backlinked: true }], truncated: false }),
    });
    const { container } = open();
    await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
    const panel = (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;
    await within(panel).findAllByRole('link', { name: 'Note 1' });
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
    // Keyboard: every table-of-contents entry is a real link in reading order.
    const toc = screen.getByRole('navigation', { name: 'Table of contents' });
    for (const a of within(toc).getAllByRole('link')) expect(a.tabIndex).toBe(0);
  });
});

/**
 * Review round 3c: every place the full page shows text from the note, its source or the answer shows it as
 * TEXT. Heading text reaches the table of contents and the title with its entities decoded, so a heading
 * written `&lt;meta …&gt;` arrives as `<meta …>`.
 */
describe('note and source text on the full page is shown as text (review round 3c)', () => {

  // Every value below is markup-shaped; it must be shown as its characters, never as an element made of them.
  const MARK = (name: string) => `<b>${name}</b><img src=x onerror=alert(1)>`;
  function shownAsText(element: Element | null | undefined, ...names: string[]) {
    expect(element ?? null).not.toBeNull();
    expect(element!.querySelector('b, img, script, meta, a[href^="https://evil.example"]')).toBeNull();
    for (const name of names) expect(element!.textContent).toContain(MARK(name));
  }
  const HEADED = [
    '# &lt;script&gt;alert(1)&lt;/script&gt; Runbook', '', 'Intro.', '',
    '## &lt;img src=x onerror=alert(2)&gt; Restore', '', 'one', '',
    '## &lt;meta http-equiv="refresh" content="0;url=https://evil.example/toc"&gt; Ship', '', 'two', '',
    '### &lt;a href="https://evil.example/"&gt;away&lt;/a&gt;', '', 'three', '',
  ].join('\n');
  const HEADED_TEXT = [
    '<script>alert(1)</script> Runbook', '<img src=x onerror=alert(2)> Restore',
    '<meta http-equiv="refresh" content="0;url=https://evil.example/toc"> Ship', '<a href="https://evil.example/">away</a>',
  ];
  const serveHeaded = () => serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(HEADED)) });

  test('the table of contents shows markup-shaped headings as text', async () => {
    serveHeaded();
    open();
    const toc = await screen.findByRole('navigation', { name: 'Table of contents' });
    const entries = [...toc.querySelectorAll('li')];
    expect(entries.map((li) => li.textContent)).toEqual(HEADED_TEXT);
    expect(toc.querySelectorAll('script, img, meta, b')).toHaveLength(0);
    expect(entries.map((li) => li.querySelectorAll('a').length)).toEqual(HEADED_TEXT.map(() => 1));
  });

  test('the page title shows a markup-shaped heading as text, and so does the document title', async () => {
    serveHeaded();
    open();
    await screen.findByRole('navigation', { name: 'Table of contents' });
    fireEvent.click(screen.getByRole('radio', { name: 'Raw' }));
    const title = document.querySelector('.knowledge-read-head h1')!;
    expect(title.textContent).toBe(HEADED_TEXT[0]);
    expect(title.children).toHaveLength(0);
    expect(document.title).toBe(`${HEADED_TEXT[0]} · Knowledge`);
  });

  const MARKED_SOURCE = { ...NOTE_SOURCE, name: MARK('source') };
  const MARKED_CONTENT = {
    ...content('Plain note text.\n'), totalBytes: MARK('size'), sha256: MARK('sha'), auditRef: MARK('audit'),
    provenance: { sourceId: SRC, compartment: { id: 'c-1', label: MARK('compartment') }, contentKind: MARK('kind'), category: MARK('category') },
  };
  const MARKED_LINKS = {
    sourceId: SRC,
    start: { handle: 'kh.sealed+/=', title: 'Plain', references: [
      { kind: 'task', id: '33333333-3333-4333-8333-333333333333', revision: MARK('ref-linked') },
      { kind: 'report', id: 'not-a-uuid', revision: MARK('ref-text') },
    ] },
    nodes: [{ handle: 'kh.n1', title: MARK('node'), contentKind: 'docs', category: 'relaybrain:note-note', compartment: MARK('node-compartment'), depth: 1, linked: true, backlinked: false }],
    truncated: false,
  };
  const factOf = (term: string) => [...document.querySelectorAll('.knowledge-read-facts dt')].find((dt) => dt.textContent === term)?.nextElementSibling;
  const referenceItem = (prefix: string) => [...document.querySelectorAll('.knowledge-read-links li')].find((li) => li.textContent?.startsWith(prefix));
  const PAGE_FIELDS: Array<[string, () => Element | null | undefined, string[]]> = [
    ['the eyebrow shows the source name as text', () => document.querySelector('.knowledge-read-eyebrow'), ['source']],
    ['the caption shows the source name as text', () => document.querySelector('.knowledge-read-caption'), ['source']],
    ['the kind is shown as text', () => factOf('Kind'), ['kind']],
    ['the category is shown as text', () => factOf('Category'), ['category']],
    ['the compartment is shown as text', () => factOf('Compartment'), ['compartment']],
    ['the size is shown as text', () => factOf('Size'), ['size']],
    ['the SHA-256 is shown as text', () => factOf('SHA-256'), ['sha']],
    ['the audit reference is shown as text', () => factOf('Audit reference'), ['audit']],
    ['a linked note title is shown as text', () => document.querySelector('.knowledge-read-link-list a'), ['node']],
    ['a linked note compartment is shown as text', () => document.querySelector('.knowledge-read-link-meta'), ['node-compartment']],
    ['a reference shown as a link has text only', () => referenceItem('Task ')?.querySelector('a'), ['ref-linked']],
    ['a reference shown as text has text only', () => referenceItem('Report '), ['ref-text']],
  ];
  test.each(PAGE_FIELDS)('%s', async (_label, locate, names) => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [MARKED_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, MARKED_CONTENT),
      '/api/knowledge-contents/neighbourhood': () => respond(200, MARKED_LINKS),
    });
    open();
    await screen.findByText('Plain note text.');
    await waitFor(() => expect(document.querySelectorAll('.knowledge-read-link-list')).toHaveLength(2));
    shownAsText(locate(), ...names);
  });

  test('a failure the core words itself is shown as text', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }),
      '/api/knowledge-contents': () => respond(400, { success: false, error: 'Bad request', message: MARK('failure') }),
    });
    open();
    shownAsText((await screen.findByRole('alert')).querySelector('p'), 'failure');
  });

  // S2 (card dc72ced5): the new places link browsing shows source text.
  const MARKED_OUTGOING = {
    sourceId: SRC, start: { handle: 'kh.sealed+/=', title: 'Plain', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-1' } },
    links: [{ handle: 'kh.o1', raw: 'o1', title: MARK('outgoing'), contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-2', label: MARK('outgoing-compartment') } }],
    truncated: false, retrieval: { status: 'complete', reasons: [] },
  };
  const VAULT_MARKED_SOURCE = { ...MARKED_SOURCE, notes: { protocol_version: 1, neighbourhood: true, links: true, list: true } };
  const S2_FIELDS: Array<[string, () => Element | null | undefined, string[]]> = [
    ['an outgoing link title is shown as text', () => document.querySelector('.knowledge-read-links .knowledge-read-link-list a'), ['outgoing']],
    ['an outgoing link compartment is shown as text', () => document.querySelector('.knowledge-read-links .knowledge-read-link-meta'), ['outgoing-compartment']],
  ];
  test.each(S2_FIELDS)('%s', async (_label, locate, names) => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_MARKED_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, MARKED_CONTENT),
      '/api/knowledge-contents/neighbourhood': () => respond(403, { success: false, code: 'not_available_yet', refused: 'not_available_yet' }),
      '/api/knowledge-contents/links': () => respond(200, MARKED_OUTGOING),
    });
    open();
    await screen.findByText('Plain note text.');
    await waitFor(() => expect(document.querySelector('.knowledge-read-links .knowledge-read-link-list')).not.toBeNull());
    shownAsText(locate(), ...names);
  });

  test('a map of content entry title is shown as text', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_MARKED_SOURCE] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'source_refused', code: 'refused' }),
      '/api/knowledge-contents/links': () => respond(200, { ...MARKED_OUTGOING, links: [{ ...MARKED_OUTGOING.links[0], title: MARK('entry') }] }),
    });
    open();
    const section = (await screen.findByRole('heading', { level: 1, name: MOC_PLAIN_LIST_TITLE })).closest('section');
    shownAsText(section?.querySelector('.knowledge-read-link-list a'), 'entry');
  });

  test('the map of content eyebrow shows the source name as text', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_MARKED_SOURCE] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'source_refused', code: 'refused' }),
      '/api/knowledge-contents/links': () => respond(200, MARKED_OUTGOING),
    });
    open();
    const section = (await screen.findByRole('heading', { level: 1, name: MOC_PLAIN_LIST_TITLE })).closest('section');
    shownAsText(section?.querySelector('.knowledge-read-eyebrow'), 'source');
  });

  const openWithTrail = (text: string) => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(text)) });
    render(
      <MemoryRouter initialEntries={[{ pathname: '/knowledge/read', search: `?s=${SRC}&h=kh.two`, state: { knReadTrail: [{ title: MARK('trail'), path: knowledgeReadPath(SRC, 'kh.one') }] } }]}>
        <Routes><Route path="/knowledge/read" element={<KnowledgeReadPage />} /></Routes>
      </MemoryRouter>,
    );
  };
  test('a trail step title is shown as text', async () => {
    openWithTrail('Plain note text.\n');
    shownAsText(within(await screen.findByRole('navigation', { name: 'Link trail' })).getByRole('link'), 'trail');
  });

  test('the trail shows the current note title (decoded heading text) as text', async () => {
    openWithTrail('# &lt;b&gt;current&lt;/b&gt;&lt;img src=x onerror=alert(1)&gt;\n\nPlain note text.\n');
    const trail = await screen.findByRole('navigation', { name: 'Link trail' });
    await waitFor(() => expect(trail.querySelector('li[aria-current="page"]')?.textContent).toBe(MARK('current')));
    shownAsText(trail.querySelector('li[aria-current="page"]'), 'current');
  });

  test('a "Load the rest" failure the core words itself is shown as text', async () => {
    const big = `# Big note\n\n${'a'.repeat(READ_JOIN_LIMIT)}\n`;
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }),
      '/api/knowledge-contents': (url) => (url.searchParams.get('continuation')
        ? respond(400, { success: false, error: 'Bad request', message: MARK('more') })
        : respond(200, { ...content(''), content_base64: Buffer.from(big, 'utf-8').toString('base64'), continuation: 'c1' })),
    });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Load the rest' }, { timeout: 20000 }));
    shownAsText(await screen.findByRole('alert', {}, { timeout: 20000 }), 'more');
  }, 60000);
});

/**
 * LINK BROWSING (card dc72ced5, knowledge views design v5 §5, slice S2, as amended by v6 items b, d and f).
 * The reader asks the outgoing links read of a source that declares it, rewrites the note's own wikilinks from
 * the released pages (by the exact `raw` the source released, never by resolving a name), shows the rest as grey
 * text, pages on demand, walks hops through history with a trail, says when backlinks wait for the link index
 * update, and opens a map of content a reader cannot get whole as its plain list.
 */
describe('link browsing (S2)', () => {
  const VAULT_SOURCE = { ...PLAIN_SOURCE, notes: { protocol_version: 1, neighbourhood: true, links: true, list: true } };
  const LINKS_ONLY_SOURCE = { ...PLAIN_SOURCE, notes: { protocol_version: 1, links: true } };
  const entry = (handle: string, title: string, raw?: string) => ({
    handle, title, contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444', label: 'Shared' }, ...(raw !== undefined ? { raw } : {}),
  });
  const page = (links: unknown[], extra: Record<string, unknown> = {}) => ({
    success: true, protocol_version: 2, status: 'links', sourceId: SRC,
    start: { handle: 'kh.sealed+/=', title: 'Start', contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444' } },
    links, truncated: false, retrieval: { status: 'complete', reasons: [] }, auditRef: '11111111-1111-4111-8111-111111111111', ...extra,
  });
  const BODY = [
    '# Start', '',
    'See [[roadmap|the plan]], [[hidden note]], [[javascript:alert(1)]] and `[[in code]]`.', '',
    'Again [[roadmap|the plan]], then [[Later]] and [[Later#Part two]] and ![[diagram.png]]. Also [[roadmap]].', '',
  ].join('\n');
  const linksCalls = () => vi.mocked(authenticatedFetch).mock.calls.map(([input]) => new URL(String(input), 'http://board.invalid'))
    .filter((url) => url.pathname === '/api/knowledge-contents/links');
  const serveVault = (overrides: Record<string, Handler> = {}) => serve({
    '/api/knowledge-sources': () => respond(200, { sources: [VAULT_SOURCE] }),
    '/api/knowledge-contents': () => respond(200, content(BODY)),
    '/api/knowledge-contents/neighbourhood': () => respond(403, { success: false, refused: 'not_available_yet', code: 'not_available_yet' }),
    '/api/knowledge-contents/links': (url) => respond(200, url.searchParams.get('after') === 'kc.links'
      ? page([entry('kh.later', 'Later note', 'Later'), entry('kh.part', 'Later note, part two', 'Later#Part two')])
      : page([entry('kh.roadmap', 'Roadmap', 'roadmap|the plan'), entry('kh.odd', 'Odd name', 'javascript:alert(1)')], { truncated: true, after: 'kc.links' })),
    ...overrides,
  });
  const wikilinks = (container: HTMLElement) => [...container.querySelectorAll('.kn-md a[data-kn-link]')]
    .map((a) => [a.textContent, a.getAttribute('href')]);

  test('wikilinks a links page released become reader links before the sanitiser; the rest is grey; a javascript: raw stays dead', async () => {
    serveVault();
    const { container } = open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    await waitFor(() => expect(wikilinks(container)).toEqual([
      ['the plan', `/${knowledgeReadPath(SRC, 'kh.roadmap').slice(1)}`],
      ['javascript:alert(1)', `/${knowledgeReadPath(SRC, 'kh.odd').slice(1)}`],
      ['the plan', `/${knowledgeReadPath(SRC, 'kh.roadmap').slice(1)}`],
    ]));
    expect(container.querySelector('.kn-md a[href^="javascript"], .kn-md [href*="javascript:"]')).toBeNull();
    const grey = [...container.querySelectorAll('.kn-md .kn-link-unavailable')];
    expect(grey.map((span) => [span.textContent, span.getAttribute('title')])).toEqual([
      ['hidden note', 'Not available to you, or not found'], ['Later', 'Not available to you, or not found'], ['Later › Part two', 'Not available to you, or not found'],
      // Another spelling of a released target is not the released text: the reader resolves no name, so it stays grey.
      ['roadmap', 'Not available to you, or not found'],
    ]);
    expect(grey.every((span) => span.tagName === 'SPAN' && !span.hasAttribute('href'))).toBe(true);
    expect(container.querySelector('.kn-md code')!.textContent).toBe('[[in code]]');
    expect(container.querySelector('.kn-md .kn-image-unavailable')!.textContent).toBe('Image (not shown here): diagram.png');
    // One links read for the first page: the reader resolves no name and reads no note per link.
    expect(linksCalls().map((url) => [url.searchParams.get('handle'), url.searchParams.get('after')])).toEqual([['kh.sealed+/=', null]]);
    expect(paths().filter((p) => p === '/api/knowledge-contents')).toHaveLength(1);
  });

  test('E1539: MOC rb:link/* governed note links strip id| prefix, navigate on click, and leave unresolved links grey', async () => {
    const ID_WG = '0123456789abcdef0123456789abcdef';
    const ID_MISS = '99998888777766665555444433332222';
    const MOC_BODY = [
      '# MOC: Aga Homelab Support', '',
      `- [20260710T205230--c4c4f3c1|Aga Persistent WireGuard Access Implementation](rb:link/${ID_WG})`,
      `- [20260710T999999--deadbeef|Restricted Vault Note](rb:link/${ID_MISS})`,
    ].join('\n');

    serveVault({
      '/api/knowledge-contents': (url) => {
        const handle = url.searchParams.get('handle');
        if (handle === 'kh.wg') return respond(200, content('# Aga Persistent WireGuard Access Implementation\n\nWireGuard tunnel details.\n'));
        return respond(200, content(MOC_BODY));
      },
      '/api/knowledge-contents/links': (url) => {
        const handle = url.searchParams.get('handle');
        if (handle === 'kh.wg') return respond(200, page([]));
        return respond(200, page([
          entry('kh.wg', 'Aga Persistent WireGuard Access Implementation', '20260710T205230--c4c4f3c1|Aga Persistent WireGuard Access Implementation'),
        ]));
      },
    });

    const { container } = open('kh.moc');
    await screen.findByRole('heading', { level: 1, name: 'MOC: Aga Homelab Support' });

    const resolved = await waitFor(() => {
      const link = [...container.querySelectorAll('.kn-md a.kn-wikilink[data-kn-link]')].find(
        (el) => el.textContent === 'Aga Persistent WireGuard Access Implementation',
      );
      expect(link).toBeTruthy();
      return link as HTMLAnchorElement;
    });
    expect(resolved.getAttribute('href')).toBe(`/${knowledgeReadPath(SRC, 'kh.wg').slice(1)}`);

    const unresolved = container.querySelector('.kn-md .kn-link-unavailable.kn-wikilink-unavailable')!;
    expect(unresolved).toBeTruthy();
    expect(unresolved.textContent).toBe('Restricted Vault Note');

    fireEvent.click(resolved);
    await screen.findByRole('heading', { level: 1, name: 'Aga Persistent WireGuard Access Implementation' });
    expect(screen.getByText('WireGuard tunnel details.')).toBeTruthy();
  });

  test('a grey link says it is not loaded yet; the next links page then opens a later link, at its heading', async () => {
    serveVault();
    const { container } = open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    await waitFor(() => expect(wikilinks(container)).toHaveLength(3));
    fireEvent.click([...container.querySelectorAll('.kn-md .kn-link-unavailable')].find((span) => span.textContent === 'Later')!);
    expect(await screen.findByText(LINK_NOT_LOADED)).toBeTruthy();
    expect(linksCalls()).toHaveLength(1);
    fireEvent.click(within((await screen.findByRole('heading', { name: 'Links' })).closest('section')!).getByRole('button', { name: 'More outgoing links' }));
    await waitFor(() => expect(wikilinks(container).map(([text]) => text)).toEqual(['the plan', 'javascript:alert(1)', 'the plan', 'Later', 'Later › Part two']));
    expect(linksCalls().map((url) => url.searchParams.get('after'))).toEqual([null, 'kc.links']);
    expect(wikilinks(container)[4][1]).toBe(`/${knowledgeReadPath(SRC, 'kh.part').slice(1)}#kn-h-part-two`);
    // The panel lists every released link once, at its own page, and offers no more pages.
    const panel = (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;
    expect(within(panel).getAllByRole('link').map((a) => a.textContent)).toEqual(['Roadmap', 'Odd name', 'Later note', 'Later note, part two']);
    expect(within(panel).queryByRole('button', { name: 'More outgoing links' })).toBeNull();
  });

  test('the backlinks part says the link index update is pending; outgoing links and the page still show', async () => {
    serveVault();
    open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    const panel = (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;
    expect(await within(panel).findByText(LINK_INDEX_PENDING_TEXT)).toBeTruthy();
    expect(within(panel).getByRole('heading', { name: 'Backlinks' })).toBeTruthy();
    expect(await within(panel).findByRole('link', { name: 'Roadmap' })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'More outgoing links' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('back and forward walk three hops, each a history entry, with the trail of the hops behind', async () => {
    const notes: Record<string, string> = {
      'kh.sealed+/=': '# Start\n\nGo to [[roadmap|the plan]].\n',
      'kh.roadmap': '# Roadmap\n\nThen [[Later]].\n',
      'kh.later': '# Later\n\nThe end.\n',
    };
    const linksOf: Record<string, unknown[]> = {
      'kh.sealed+/=': [entry('kh.roadmap', 'Roadmap', 'roadmap|the plan')],
      'kh.roadmap': [entry('kh.later', 'Later', 'Later')],
      'kh.later': [],
    };
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [LINKS_ONLY_SOURCE] }),
      '/api/knowledge-contents': (url) => respond(200, content(notes[url.searchParams.get('handle')!])),
      '/api/knowledge-contents/links': (url) => respond(200, page(linksOf[url.searchParams.get('handle')!])),
    });
    function Walk() {
      const navigate = useNavigate();
      return <p><button type="button" onClick={() => navigate(-1)}>Walk back</button><button type="button" onClick={() => navigate(1)}>Walk forward</button></p>;
    }
    const { container } = render(
      <MemoryRouter initialEntries={[knowledgeReadPath(SRC, 'kh.sealed+/=')]}>
        <main><Routes><Route path="/knowledge/read" element={<KnowledgeReadPage />} /></Routes><Where /><Walk /></main>
      </MemoryRouter>,
    );
    const where = () => screen.getByTestId('where').textContent;
    const follow = async (text: string) => {
      const link = await waitFor(() => {
        const found = [...container.querySelectorAll('.kn-md a[data-kn-link]')].find((a) => a.textContent === text);
        expect(found).toBeTruthy();
        return found!;
      });
      fireEvent.click(link);
    };
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    await follow('the plan');
    await screen.findByRole('heading', { level: 1, name: 'Roadmap' });
    expect(where()).toBe(knowledgeReadPath(SRC, 'kh.roadmap'));
    await follow('Later');
    await screen.findByRole('heading', { level: 1, name: 'Later' });
    expect(where()).toBe(knowledgeReadPath(SRC, 'kh.later'));
    // The trail's newest label settles after the page's own read lands, so it is awaited, not sampled once.
    const trail = await waitFor(() => {
      const nav = screen.getByRole('navigation', { name: 'Link trail' });
      expect([...nav.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Start', 'Roadmap', 'Later']);
      return nav;
    });
    expect(within(trail).getByRole('link', { name: 'Start' }).getAttribute('href')).toBe(knowledgeReadPath(SRC, 'kh.sealed+/='));
    fireEvent.click(screen.getByRole('button', { name: 'Walk back' }));
    await screen.findByRole('heading', { level: 1, name: 'Roadmap' });
    fireEvent.click(screen.getByRole('button', { name: 'Walk back' }));
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    expect(where()).toBe(knowledgeReadPath(SRC, 'kh.sealed+/='));
    expect(screen.queryByRole('navigation', { name: 'Link trail' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Walk forward' }));
    await screen.findByRole('heading', { level: 1, name: 'Roadmap' });
    await waitFor(() => expect([...screen.getByRole('navigation', { name: 'Link trail' }).querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Start', 'Roadmap']));
  });

  test('the trail keeps the last ten hops', async () => {
    const steps = Array.from({ length: 12 }, (_, i) => ({ title: `Hop ${i}`, path: knowledgeReadPath(SRC, `kh.h${i}`) }));
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content('# Here\n\ntext\n')) });
    render(
      <MemoryRouter initialEntries={[{ pathname: '/knowledge/read', search: `?s=${SRC}&h=kh.here`, state: { knReadTrail: [...steps, { title: 'Elsewhere', path: '/tasks/1' }] } }]}>
        <Routes><Route path="/knowledge/read" element={<KnowledgeReadPage />} /></Routes>
      </MemoryRouter>,
    );
    const trail = await screen.findByRole('navigation', { name: 'Link trail' });
    // A step off the reader's own path is dropped; the ten newest of the rest are kept.
    expect(within(trail).getAllByRole('link').map((a) => a.textContent)).toEqual(steps.slice(2).map((step) => step.title));
  });

  test('a map of content the get refuses: the links read is asked once for the same handle, and its titles are the page', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_SOURCE] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'source_refused', protocol_version: 2, status: 'refused', code: 'refused' }),
      '/api/knowledge-contents/links': (url) => respond(200, url.searchParams.get('after')
        ? page([entry('kh.e3', 'Entry three')])
        : page([entry('kh.e1', 'Entry one'), entry('kh.e2', 'Topic hub')], { truncated: true, after: 'kc.moc' })),
    });
    open();
    const heading = await screen.findByRole('heading', { level: 1, name: MOC_PLAIN_LIST_TITLE });
    const section = heading.closest('section')!;
    expect(within(section).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Entry one', knowledgeReadPath(SRC, 'kh.e1')], ['Topic hub', knowledgeReadPath(SRC, 'kh.e2')],
    ]);
    // Titles only: no compartment, no count, no curator text, and no refusal.
    expect(section.querySelector('.knowledge-read-link-meta')).toBeNull();
    expect(screen.queryByText(PAGE_REFUSED_TEXT)).toBeNull();
    expect(linksCalls().map((url) => [url.searchParams.get('handle'), url.searchParams.get('after')])).toEqual([['kh.sealed+/=', null]]);
    expect(paths()).not.toContain('/api/knowledge-contents/neighbourhood');
    fireEvent.click(within(section).getByRole('button', { name: 'More entries' }));
    expect(await within(section).findByRole('link', { name: 'Entry three' })).toBeTruthy();
    expect(document.title).toBe(`${MOC_PLAIN_LIST_TITLE} · Knowledge`);
  });

  test('a refused get whose links read also refuses shows the one refusal, after one links read', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_SOURCE] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'not_authorized', protocol_version: 2, status: 'refused', code: 'refused' }),
      '/api/knowledge-contents/links': () => respond(403, { success: false, refused: 'source_refused', protocol_version: 2, status: 'refused', code: 'refused' }),
    });
    open();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(PAGE_REFUSED_TEXT)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: MOC_PLAIN_LIST_TITLE })).toBeNull();
    expect(linksCalls()).toHaveLength(1);
  });

  test('a refused get on a source without the links read asks no links read; a retired key or an outage never does', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [NOTE_SOURCE] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'source_refused', code: 'refused' }),
    });
    open();
    expect(within(await screen.findByRole('alert')).getByText(PAGE_REFUSED_TEXT)).toBeTruthy();
    cleanup();
    const failures: Array<[number, Record<string, unknown>]> = [[400, { success: false, refused: 'handle_key_retired' }], [503, { success: false, code: 'source_unavailable' }]];
    for (const [status, body] of failures) {
      serve({ '/api/knowledge-sources': () => respond(200, { sources: [VAULT_SOURCE] }), '/api/knowledge-contents': () => respond(status, body) });
      open();
      await screen.findByRole('alert');
      cleanup();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(linksCalls()).toEqual([]);
  });

  test('a links failure leaves the note and its wikilinks grey, with the panel saying links are not available', async () => {
    serveVault({ '/api/knowledge-contents/links': () => respond(503, { success: false, code: 'source_unavailable' }) });
    const { container } = open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    const panel = (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;
    expect((await within(panel).findAllByText(LINKS_UNAVAILABLE)).length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.kn-md a[data-kn-link]')).toHaveLength(0);
    expect(container.querySelectorAll('.kn-md .kn-link-unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/**
 * A vault source whose link index is not present answers not_available_yet to every link read (outgoing links,
 * backlinks), alike for every reader (KV-5 review, steering note for dc72ced5). The reader shows the "link index
 * update" state for each, never an error and never an empty list that reads as "no links"; a map of content the
 * get refuses whose links read answers not_available_yet is the normal refusal, never an empty map.
 */
describe('link browsing before the link index is present (not_available_yet)', () => {
  const VAULT_SOURCE = { ...PLAIN_SOURCE, notes: { protocol_version: 1, neighbourhood: true, links: true, list: true } };
  const NOT_YET = () => respond(403, { success: false, refused: 'not_available_yet', protocol_version: 2, status: 'refused', code: 'not_available_yet', auditRef: '11111111-1111-4111-8111-111111111111' });

  test('outgoing links and backlinks both say they come with the link index update; body links stay grey; no error, no "no links"', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, content('# Start\n\nSee [[roadmap]].\n')),
      '/api/knowledge-contents/neighbourhood': NOT_YET,
      '/api/knowledge-contents/links': NOT_YET,
    });
    const { container } = open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    const panel = (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;
    await waitFor(() => expect(within(panel).getAllByText(LINK_INDEX_PENDING_TEXT)).toHaveLength(2));
    expect(within(panel).queryByText(LINKS_UNAVAILABLE)).toBeNull();
    expect(within(panel).queryByText('No outgoing links you can read.')).toBeNull();
    expect(within(panel).queryByText('No backlinks you can read.')).toBeNull();
    expect(within(panel).queryAllByRole('link')).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container.querySelector('.kn-md .kn-link-unavailable')?.textContent).toBe('roadmap');
    expect(container.querySelectorAll('.kn-md a[data-kn-link]')).toHaveLength(0);
  });

  test('a map of content the get refuses, whose links read answers not_available_yet, is the normal refusal', async () => {
    let linkReads = 0;
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_SOURCE] }),
      '/api/knowledge-contents': () => respond(403, { success: false, refused: 'source_refused', protocol_version: 2, status: 'refused', code: 'refused' }),
      '/api/knowledge-contents/links': () => { linkReads += 1; return NOT_YET(); },
    });
    open();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(PAGE_REFUSED_TEXT)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: MOC_PLAIN_LIST_TITLE })).toBeNull();
    expect(screen.queryByText(LINK_INDEX_PENDING_TEXT)).toBeNull();
    expect(linkReads).toBe(1);
  });
});

/**
 * Every descriptor combination of the notes block (KV-5 round 2: the vault source declares {links, list} and no
 * neighbourhood). Link browsing follows `links`; the neighbourhood panels follow `neighbourhood` (the native store);
 * a source with links and no neighbourhood shows its outgoing links and says backlinks come with the link index
 * update; a source with neither makes no link read and shows no panel.
 */
describe('the links panel for each notes declaration', () => {
  const NOTES_BODY = '# Start\n\nSee [[roadmap]].\n';
  const linksAnswer = {
    success: true, protocol_version: 2, status: 'links', sourceId: SRC,
    start: { handle: 'kh.sealed+/=', title: 'Start', contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444' } },
    links: [{ handle: 'kh.roadmap', raw: 'roadmap', title: 'Roadmap', contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444', label: 'Shared' } }],
    truncated: false, retrieval: { status: 'complete', reasons: [] },
  };
  const neighbourhoodAnswer = {
    sourceId: SRC, start: { handle: 'kh.sealed+/=', title: 'Start', references: [] },
    nodes: [
      { handle: 'kh.out', title: 'Linked note', contentKind: 'docs', category: 'relaybrain:note-note', compartment: 'kf:shared', depth: 1, linked: true, backlinked: false },
      { handle: 'kh.back', title: 'Backlinking note', contentKind: 'docs', category: 'relaybrain:note-note', compartment: 'kf:shared', depth: 1, linked: false, backlinked: true },
    ],
    truncated: false,
  };
  type Case = [string, Record<string, unknown> | undefined, { outgoing: string[]; backlinks: string[] | 'pending' | 'none'; reads: string[]; wikilink: boolean }];
  const CASES: Case[] = [
    ['none', undefined, { outgoing: [], backlinks: 'none', reads: [], wikilink: false }],
    ['links only', { protocol_version: 1, links: true }, { outgoing: ['Roadmap'], backlinks: 'pending', reads: ['/api/knowledge-contents/links'], wikilink: true }],
    ['links and list (the vault source)', { protocol_version: 1, links: true, list: true }, { outgoing: ['Roadmap'], backlinks: 'pending', reads: ['/api/knowledge-contents/links'], wikilink: true }],
    ['all three', { protocol_version: 1, neighbourhood: true, links: true, list: true }, { outgoing: ['Roadmap'], backlinks: ['Backlinking note'], reads: ['/api/knowledge-contents/links', '/api/knowledge-contents/neighbourhood'], wikilink: true }],
    ['neighbourhood only (the native store)', { protocol_version: 1, neighbourhood: true }, { outgoing: ['Linked note'], backlinks: ['Backlinking note'], reads: ['/api/knowledge-contents/neighbourhood'], wikilink: false }],
  ];
  test.each(CASES)('%s', async (_label, notes, expected) => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [{ ...PLAIN_SOURCE, ...(notes ? { notes } : {}) }] }),
      '/api/knowledge-contents': () => respond(200, content(NOTES_BODY)),
      '/api/knowledge-contents/links': () => respond(200, linksAnswer),
      '/api/knowledge-contents/neighbourhood': () => respond(200, neighbourhoodAnswer),
    });
    const { container } = open();
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const reads = [...new Set(paths().filter((p) => p.startsWith('/api/knowledge-contents/')))].sort();
    expect(reads).toEqual([...expected.reads].sort());
    expect(container.querySelectorAll('.kn-md a[data-kn-link]').length > 0).toBe(expected.wikilink);
    const heading = screen.queryByRole('heading', { name: 'Links' });
    if (!notes) { expect(heading).toBeNull(); return; }
    const panel = heading!.closest('section')!;
    await waitFor(() => expect(within(panel).getAllByRole('link').length).toBeGreaterThan(0));
    const lists = [...panel.querySelectorAll('h3')];
    expect(lists.map((h) => h.textContent)).toEqual(expect.arrayContaining(['Outgoing links', 'Backlinks']));
    const after = (title: string) => {
      const h3 = lists.find((h) => h.textContent === title)!;
      const items: string[] = [];
      for (let el = h3.nextElementSibling; el && el.tagName !== 'H3'; el = el.nextElementSibling) items.push(...[...el.querySelectorAll('a')].map((a) => a.textContent ?? ''), ...(el.tagName === 'P' ? [el.textContent ?? ''] : []));
      return items;
    };
    expect(after('Outgoing links')).toEqual(expected.outgoing);
    expect(after('Backlinks')).toEqual(expected.backlinks === 'pending' ? [LINK_INDEX_PENDING_TEXT] : expected.backlinks);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/**
 * BOUNDED LINK PAGING (review round 1 of dc72ced5, B1). With the end of the note in view, the reader reads the next
 * outgoing links page automatically at most once per cursor, never again after a failure or a looping cursor, and
 * at most AUTO_PAGE_READ_CEILING times per view; after a failure only a click reads. IntersectionObserver is defined
 * here (jsdom has none): every observer reports the end of the note in view as soon as it observes it, as a real
 * browser does for a short note.
 */
describe('bounded link paging (review round 1, B1)', () => {
  const VAULT = { ...PLAIN_SOURCE, notes: { protocol_version: 1, links: true, list: true } };
  const SHORT = '# Short\n\nSee [[p1]], [[p2]] and [[p3]].\n';
  const entry = (n: string) => ({ handle: `kh.${n}`, raw: n, title: `Note ${n}`, contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444', label: 'Shared' } });
  const page = (links: unknown[], after?: string) => ({
    success: true, protocol_version: 2, status: 'links', sourceId: SRC,
    start: { handle: 'kh.sealed+/=', title: 'Short', contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444' } },
    links, truncated: after !== undefined, ...(after !== undefined ? { after } : {}), retrieval: { status: 'complete', reasons: [] },
  });
  let observers = 0;
  const original = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  beforeEach(() => {
    observers = 0;
    class EndInView {
      constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) { observers += 1; }
      observe() { queueMicrotask(() => this.callback([{ isIntersecting: true }])); }
      unobserve() { /* nothing */ }
      disconnect() { /* nothing */ }
      takeRecords() { return []; }
    }
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = EndInView;
  });
  afterEach(() => { (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = original; });
  const linkReads = () => vi.mocked(authenticatedFetch).mock.calls.map(([input]) => new URL(String(input), 'http://board.invalid'))
    .filter((url) => url.pathname === '/api/knowledge-contents/links').map((url) => url.searchParams.get('after'));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  const serveLinks = (links: Handler) => serve({
    '/api/knowledge-sources': () => respond(200, { sources: [VAULT] }),
    '/api/knowledge-contents': () => respond(200, content(SHORT)),
    '/api/knowledge-contents/links': links,
  });
  const panel = async () => (await screen.findByRole('heading', { name: 'Links' })).closest('section')!;

  test('a failing next page is read automatically exactly once; the pages already read stay; the button retries', async () => {
    let failures = 0;
    serveLinks((url) => {
      const after = url.searchParams.get('after');
      if (!after) return respond(200, page([entry('p1')], 'kc.1'));
      if (failures === 0) { failures += 1; return respond(503, { success: false, code: 'source_unavailable' }); }
      return respond(200, page([entry('p2')]));
    });
    const { container } = open();
    const links = await panel();
    expect(await within(links).findByText(LINKS_MORE_FAILED)).toBeTruthy();
    await settle();
    expect(linkReads()).toEqual([null, 'kc.1']);
    expect(observers).toBeGreaterThan(0);
    // Page 1 stays usable: its link is listed and opens; its body link is live.
    expect(within(links).getByRole('link', { name: 'Note p1' })).toBeTruthy();
    expect(container.querySelector('.kn-md a[data-kn-link]')?.textContent).toBe('p1');
    expect(within(links).queryByText(LINKS_UNAVAILABLE)).toBeNull();
    fireEvent.click(within(links).getByRole('button', { name: 'More outgoing links' }));
    expect(await within(links).findByRole('link', { name: 'Note p2' })).toBeTruthy();
    await settle();
    expect(linkReads()).toEqual([null, 'kc.1', 'kc.1']);
    expect(within(links).queryByText(LINKS_MORE_FAILED)).toBeNull();
  });

  test('a protocol error on page 2 keeps page 1 and says the rest could not be read', async () => {
    serveLinks((url) => (url.searchParams.get('after')
      ? respond(502, { success: false, refused: 'source_protocol_error', code: 'source_protocol_error' })
      : respond(200, page([entry('p1')], 'kc.1'))));
    open();
    const links = await panel();
    expect(await within(links).findByText(LINKS_MORE_FAILED)).toBeTruthy();
    await settle();
    expect(linkReads()).toEqual([null, 'kc.1']);
    expect(within(links).getByRole('link', { name: 'Note p1' })).toBeTruthy();
    expect(within(links).queryByText(LINKS_UNAVAILABLE)).toBeNull();
    expect(within(links).getByRole('button', { name: 'More outgoing links' })).toBeTruthy();
  });

  test('a source that gives the same cursor again stops the walk: no loop, no button', async () => {
    serveLinks((url) => (url.searchParams.get('after')
      ? respond(200, page([entry('p2')], 'kc.1'))
      : respond(200, page([entry('p1')], 'kc.1'))));
    open();
    const links = await panel();
    expect(await within(links).findByText(LINKS_STALLED)).toBeTruthy();
    await settle();
    expect(linkReads()).toEqual([null, 'kc.1']);
    expect(within(links).getByRole('link', { name: 'Note p2' })).toBeTruthy();
    expect(within(links).queryByRole('button', { name: 'More outgoing links' })).toBeNull();
  });

  test('a cursor already seen earlier in the walk stops it too', async () => {
    const next: Record<string, [string, string]> = { 'kc.1': ['p2', 'kc.2'], 'kc.2': ['p3', 'kc.1'] };
    serveLinks((url) => {
      const after = url.searchParams.get('after');
      if (!after) return respond(200, page([entry('p1')], 'kc.1'));
      const [name, cursor] = next[after];
      return respond(200, page([entry(name)], cursor));
    });
    open();
    const links = await panel();
    expect(await within(links).findByText(LINKS_STALLED)).toBeTruthy();
    await settle();
    expect(linkReads()).toEqual([null, 'kc.1', 'kc.2']);
  });

  test.each([[2], [3]])('an honest note of %i pages is read in exactly that many reads', async (pages) => {
    serveLinks((url) => {
      const after = url.searchParams.get('after');
      const n = after ? Number(after.slice(3)) : 0;
      return respond(200, page([entry(`p${n + 1}`)], n + 1 < pages ? `kc.${n + 1}` : undefined));
    });
    open();
    const links = await panel();
    expect(await within(links).findByRole('link', { name: `Note p${pages}` })).toBeTruthy();
    await settle();
    expect(linkReads()).toEqual([null, ...Array.from({ length: pages - 1 }, (_, i) => `kc.${i + 1}`)]);
    expect(within(links).queryByText(LINKS_STALLED)).toBeNull();
    expect(within(links).queryByText(LINKS_MORE_FAILED)).toBeNull();
  });

  test('automatic reads stop at the ceiling; the button reads on', async () => {
    serveLinks((url) => {
      const after = url.searchParams.get('after');
      const n = after ? Number(after.slice(3)) : 0;
      return respond(200, page([entry(`p${n + 1}`)], n < 40 ? `kc.${n + 1}` : undefined));
    });
    open();
    const links = await panel();
    expect(await within(links).findByRole('link', { name: `Note p${AUTO_PAGE_READ_CEILING + 1}` })).toBeTruthy();
    await settle();
    expect(linkReads()).toHaveLength(1 + AUTO_PAGE_READ_CEILING);
    fireEvent.click(within(links).getByRole('button', { name: 'More outgoing links' }));
    expect(await within(links).findByRole('link', { name: `Note p${AUTO_PAGE_READ_CEILING + 2}` })).toBeTruthy();
    await settle();
    expect(linkReads()).toHaveLength(2 + AUTO_PAGE_READ_CEILING);
  });

  test('leaving the page mid-read cancels the read', async () => {
    let pending: AbortSignal | undefined;
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT] }),
      '/api/knowledge-contents': () => respond(200, content(SHORT)),
      '/api/knowledge-contents/links': (url) => (url.searchParams.get('after')
        ? new Promise<Response>(() => undefined)
        : respond(200, page([entry('p1')], 'kc.1'))),
    });
    const inner = vi.mocked(authenticatedFetch).getMockImplementation()!;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      if (new URL(String(input), 'http://board.invalid').searchParams.get('after')) pending = (init as RequestInit | undefined)?.signal ?? undefined;
      return inner(input, init);
    });
    const { unmount } = open();
    await panel();
    await waitFor(() => expect(pending).toBeDefined());
    expect(pending!.aborted).toBe(false);
    unmount();
    expect(pending!.aborted).toBe(true);
  });

  test('a grey link while more pages remain says plainly it is not loaded yet, and reads nothing for it', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    serveLinks((url) => (url.searchParams.get('after')
      ? respond(200, page([entry('p2'), entry('p3')]))
      : respond(200, page([entry('p1')], 'kc.1'))));
    const { container } = open();
    const links = await panel();
    await within(links).findByRole('link', { name: 'Note p1' });
    const grey = [...container.querySelectorAll('.kn-md .kn-link-unavailable')].find((span) => span.textContent === 'p3');
    expect(grey).toBeTruthy();
    fireEvent.click(grey!);
    expect(await screen.findByText(LINK_NOT_LOADED)).toBeTruthy();
    expect(linkReads()).toEqual([null]);
    fireEvent.click(within(links).getByRole('button', { name: 'More outgoing links' }));
    await within(links).findByRole('link', { name: 'Note p3' });
    expect(linkReads()).toEqual([null, 'kc.1']);
  });

  test('a failing next page of backlinks keeps the backlinks already read and offers the button again', async () => {
    const node = (i: number) => ({ handle: `kh.n${i}`, title: `Note ${i}`, contentKind: 'docs', category: 'relaybrain:note-note', compartment: 'kf:shared', depth: 1, linked: true, backlinked: false });
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [NOTE_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, content(SHORT)),
      '/api/knowledge-contents/neighbourhood': (url) => (url.searchParams.get('after')
        ? respond(503, { success: false, code: 'source_unavailable' })
        : respond(200, { sourceId: SRC, start: { handle: 'kh.sealed+/=', title: 'Short', references: [] }, nodes: [node(1)], truncated: true, after: 'kc.n' })),
    });
    open();
    const links = await panel();
    fireEvent.click(await within(links).findByRole('button', { name: 'More links' }));
    expect(await within(links).findByText(LINKS_MORE_FAILED)).toBeTruthy();
    expect(within(links).getByRole('link', { name: 'Note 1' })).toBeTruthy();
    expect(within(links).getByRole('button', { name: 'More links' })).toBeTruthy();
  });
});

/**
 * KV-8 (card 4efb6f86), part 1: a note's leading metadata block is split off before rendering. No heading and no
 * "On this page" entry comes from it; the title falls back body h1, then the metadata title, then as before; the
 * properties are shown under "About this note" as text; the Raw view is the exact text.
 */
describe('the leading metadata block (KV-8)', () => {
  const HEAD = [
    '---',
    'title: "Client DNS: Windows, Linux and VPN"',
    'date: 2026-09-06T21:01:15Z',
    'updated: 2026-09-06T21:01:15Z',
    'type: canonical',
    'tags: ["canonical", "dns", "templates"]',
    'visibility: shared',
    'authority: user-stated',
    'confidence: stated',
    'captured-by: broker/EXAMPLE_CREDENTIAL_NAME',
    'ai-first: true',
    'reviewer-note: plain words',
    '---',
  ].join('\n');
  const WITH_HEAD = `${HEAD}\n# Client DNS: Windows, Linux and VPN\n\nIntro.\n\n## Windows\n\ntext\n`;
  const openNote = (text: string) => {
    serve({ '/api/knowledge-sources': () => respond(200, { sources: [PLAIN_SOURCE] }), '/api/knowledge-contents': () => respond(200, content(text)) });
    return open();
  };
  const properties = () => screen.getByText('Properties', { selector: 'summary' }).closest('details')!;

  test('no heading and no "On this page" entry comes from the block; its properties are listed under About this note', async () => {
    const { container } = openNote(WITH_HEAD);
    await screen.findByRole('heading', { level: 1, name: 'Client DNS: Windows, Linux and VPN' });
    await waitFor(() => expect(container.querySelectorAll('.kn-md .kn-h')).toHaveLength(2));
    // Only the body's own headings: the block made none (it used to be one big setext heading).
    expect([...container.querySelectorAll('.kn-md .kn-h')].map((h) => h.textContent)).toEqual(['Client DNS: Windows, Linux and VPN', 'Windows']);
    expect(container.querySelector('.kn-md hr')).toBeNull();
    expect(container.querySelector('.kn-md')!.textContent).not.toContain('captured-by');
    const toc = await screen.findByRole('navigation', { name: 'Table of contents' });
    expect(within(toc).getAllByRole('link').map((a) => a.textContent)).toEqual(['Client DNS: Windows, Linux and VPN', 'Windows']);
    await waitFor(() => expect(document.title).toBe('Client DNS: Windows, Linux and VPN · Knowledge'));

    const details = properties();
    expect(details.tagName).toBe('DETAILS');
    expect(details.open).toBe(false);
    expect(within(screen.getByRole('region', { name: 'About this note' })).getByText('Properties')).toBeTruthy();
    const rows = [...details.querySelectorAll('dt')].map((dt) => [dt.textContent, (dt.nextElementSibling as HTMLElement).textContent]);
    const date = formatDateTime('2026-09-06T21:01:15Z');
    expect(rows).toEqual([
      ['Title', 'Client DNS: Windows, Linux and VPN'], ['Date', date], ['Updated', date], ['Type', 'canonical'],
      ['Tags', 'canonicaldnstemplates'], ['Visibility', 'shared'], ['Authority', 'user-stated'], ['Confidence', 'stated'],
      ['Captured by', 'broker/EXAMPLE_CREDENTIAL_NAME'], ['AI-first', 'Yes'], ['reviewer-note', 'plain words'],
    ]);
    // Tags are chips; a moment keeps its raw value in <time dateTime> and its title.
    expect([...details.querySelectorAll('.knowledge-properties-chip')].map((chip) => chip.textContent)).toEqual(['canonical', 'dns', 'templates']);
    const time = details.querySelector('time')!;
    expect(time.getAttribute('dateTime')).toBe('2026-09-06T21:01:15Z');
    expect(time.getAttribute('title')).toBe('2026-09-06T21:01:15Z');
    // The summary toggles it (a native <details>: the keyboard reaches and toggles the summary).
    const summary = details.querySelector('summary')!;
    fireEvent.click(summary);
    expect(details.open).toBe(true);
  });

  test('the title falls back: the body h1, then the metadata title, then the first heading, then "Knowledge note"', async () => {
    openNote('---\ntitle: Meta title\n---\n# Body title\n\ntext\n');
    await screen.findByRole('heading', { level: 1, name: 'Body title' });
    // The document title follows the rendered headings one effect later.
    await waitFor(() => expect(document.title).toBe('Body title · Knowledge'));
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Body title']);
    cleanup();
    openNote('---\ntitle: Meta title\n---\n## Section\n\ntext\n');
    expect(await screen.findByRole('heading', { level: 1, name: 'Meta title' })).toBeTruthy();
    await waitFor(() => expect(document.title).toBe('Meta title · Knowledge'));
    cleanup();
    openNote('---\ntype: canonical\n---\n## Section\n\ntext\n');
    expect(await screen.findByRole('heading', { level: 1, name: 'Section' })).toBeTruthy();
    cleanup();
    openNote('---\ntype: canonical\n---\nOnly text.\n');
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge note' })).toBeTruthy();
  });

  test('hostile values are shown as text: never markup, never a link, never Markdown', async () => {
    const hostile = '---\ntitle: "<img src=x onerror=1>"\nlink: "[x](javascript:alert(1))"\ntags: ["<b>bold</b>", "**strong**"]\n---\nPlain body.\n';
    const { container } = openNote(hostile);
    expect(await screen.findByRole('heading', { level: 1, name: '<img src=x onerror=1>' })).toBeTruthy();
    const details = properties();
    expect(within(details).getByText('[x](javascript:alert(1))')).toBeTruthy();
    expect(within(details).getByText('<b>bold</b>')).toBeTruthy();
    expect(within(details).getByText('**strong**')).toBeTruthy();
    expect(details.querySelectorAll('img, a, b, strong, script')).toHaveLength(0);
    expect(container.querySelectorAll('img, [href^="javascript"], [onerror]')).toHaveLength(0);
  });

  test('an unreadable block holding markup is shown as text in the panel and nowhere else', async () => {
    const block = '<img src=x onerror=1>: [\n<b>bold</b> [x](javascript:alert(1))';
    const { container } = openNote(`---\n${block}\n---\nPlain body.\n`);
    await screen.findByText('Plain body.');
    const details = properties();
    expect(details.querySelector('pre')!.textContent).toBe(block);
    expect(details.querySelectorAll('img, b, a, [onerror]')).toHaveLength(0);
    expect(container.querySelectorAll('img, b, [href^="javascript"], [onerror]')).toHaveLength(0);
    expect(container.querySelector('.kn-md')!.textContent).not.toContain('bold');
  });

  // Review round 1, B1: each of these used to come back as "no block", and the renderer drew the block as one giant
  // heading that was also the page title.
  test.each([
    ['more than 1000 key lines', `---\n${Array.from({ length: 1001 }, (_, i) => `k${i}: v`).join('\n')}\n---\n`],
    ['a 70 KB value', `---\ntitle: ${'x'.repeat(70 * 1024)}\n---\n`],
    ['a closing line of four dashes', '---\ntitle: Four\ntype: x\n----\n'],
    ['an indented closing line', '---\ntitle: Four\ntype: x\n  ---\n'],
  ])('%s: no heading, no "On this page" entry and no title come from the block', async (_label, head) => {
    const { container } = openNote(`${head}Plain body.\n`);
    await screen.findByText('Plain body.');
    // Let the headings reach the page (one effect after the render) before asserting nothing came of them.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.querySelectorAll('.kn-md .kn-h, .kn-md h1, .kn-md h2')).toHaveLength(0);
    expect(screen.queryByRole('navigation', { name: 'Table of contents' })).toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Knowledge note']);
    await waitFor(() => expect(document.title).toBe('Knowledge note · Knowledge'));
    expect(within(properties()).getByText(PROPERTIES_UNREAD)).toBeTruthy();
  });

  test('a block that cannot be read is shown as written, in a <pre>, with a plain line; never a heading', async () => {
    const { container } = openNote('---\nouter:\n  inner: value\n---\n# Body\n\ntext\n');
    await screen.findByRole('heading', { level: 1, name: 'Body' });
    const details = properties();
    expect(within(details).getByText(PROPERTIES_UNREAD)).toBeTruthy();
    expect(details.querySelector('pre')!.textContent).toBe('outer:\n  inner: value');
    expect(details.querySelector('dl')).toBeNull();
    expect([...container.querySelectorAll('.kn-md .kn-h')].map((h) => h.textContent)).toEqual(['Body']);
    expect(container.querySelector('.kn-md')!.textContent).not.toContain('inner');
  });

  test('the Raw view still shows the exact text, block and all', async () => {
    const text = `﻿${WITH_HEAD.replace(/\n/g, '\r\n')}`;
    openNote(text);
    await screen.findByRole('heading', { level: 1, name: 'Client DNS: Windows, Linux and VPN' });
    fireEvent.click(screen.getByRole('radio', { name: 'Raw' }));
    // Byte for byte as the page decodes the note (the decoder drops a leading BOM, as it did before KV-8); CRLF and
    // the whole block stay.
    expect(document.querySelector('pre.knowledge-read-raw')!.textContent).toBe(decodeAsPage(text));
    expect(decodeAsPage(text)).toBe(text.slice(1));
  });

  test('a note without a block has no Properties', async () => {
    openNote(NOTE);
    await screen.findByRole('heading', { level: 1, name: 'Release runbook' });
    expect(screen.queryByText('Properties', { selector: 'summary' })).toBeNull();
  });

  test('passes axe with the Properties shown', async () => {
    const { container } = openNote(WITH_HEAD);
    await screen.findByRole('heading', { level: 1, name: 'Client DNS: Windows, Linux and VPN' });
    properties();
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });
});

/** What the page shows for a text with a BOM: TextDecoder drops a leading BOM, as it always has. */
function decodeAsPage(text: string): string {
  return new TextDecoder().decode(new TextEncoder().encode(text));
}

/**
 * KV-8 part 2: the back arrow returns to the Knowledge view the note was opened from, carried along every hop;
 * a cold open, or any origin that is not the Knowledge page itself, goes to /knowledge as before.
 */
describe('the back arrow (KV-8)', () => {
  const LINKS_ONLY_SOURCE = { ...PLAIN_SOURCE, notes: { protocol_version: 1, links: true } };
  const entry = (handle: string, title: string, raw: string) => ({
    handle, title, raw, contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444', label: 'Shared' },
  });
  const linksPage = (links: unknown[]) => ({
    success: true, protocol_version: 2, status: 'links', sourceId: SRC,
    start: { handle: 'kh.start', title: 'Start', contentKind: 'docs', category: 'kf:shared', compartment: { id: '44444444-4444-4444-8444-444444444444' } },
    links, truncated: false, retrieval: { status: 'complete', reasons: [] }, auditRef: '11111111-1111-4111-8111-111111111111',
  });
  const ORIGIN = `/knowledge?tab=notes&source=${SRC}&show=all`;
  const back = () => screen.getByRole('link', { name: 'Knowledge' });
  const openAt = (state: unknown, handle = 'kh.start') => {
    const notes: Record<string, string> = {
      'kh.start': '# Start\n\nGo to [[roadmap]].\n\n## Part\n\ntext\n',
      'kh.roadmap': '# Roadmap\n\nThen [[Later]].\n',
      'kh.later': '# Later\n\nThe end.\n',
    };
    const linksOf: Record<string, unknown[]> = {
      'kh.start': [entry('kh.roadmap', 'Roadmap', 'roadmap')],
      'kh.roadmap': [entry('kh.later', 'Later', 'Later')],
      'kh.later': [],
    };
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [LINKS_ONLY_SOURCE] }),
      '/api/knowledge-contents': (url) => respond(200, content(notes[url.searchParams.get('handle')!])),
      '/api/knowledge-contents/links': (url) => respond(200, linksPage(linksOf[url.searchParams.get('handle')!])),
    });
    return render(
      <MemoryRouter initialEntries={[{ pathname: '/knowledge/read', search: `?s=${SRC}&h=${handle}`, state }]}>
        <main>
          <Routes>
            <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
            <Route path="/knowledge" element={<p>Knowledge page</p>} />
          </Routes>
          <Where />
        </main>
      </MemoryRouter>,
    );
  };
  const follow = async (container: HTMLElement, text: string) => {
    const link = await waitFor(() => {
      const found = [...container.querySelectorAll('.kn-md a[data-kn-link]')].find((a) => a.textContent === text);
      expect(found).toBeTruthy();
      return found!;
    });
    fireEvent.click(link);
  };

  test('opened from the Notes view, the arrow returns there, and still does after two hops and an anchor', async () => {
    const { container } = openAt({ knReadOrigin: ORIGIN });
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    expect(back().getAttribute('href')).toBe(ORIGIN);
    // An in-note anchor (the table of contents) keeps the origin.
    fireEvent.click(within(await screen.findByRole('navigation', { name: 'Table of contents' })).getByRole('link', { name: 'Part' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toContain('#kn-h-part'));
    expect(back().getAttribute('href')).toBe(ORIGIN);
    await follow(container, 'roadmap');
    await screen.findByRole('heading', { level: 1, name: 'Roadmap' });
    expect(back().getAttribute('href')).toBe(ORIGIN);
    await follow(container, 'Later');
    await screen.findByRole('heading', { level: 1, name: 'Later' });
    expect(back().getAttribute('href')).toBe(ORIGIN);
    // A trail step carries it too.
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Link trail' })).getByRole('link', { name: 'Roadmap' }));
    await screen.findByRole('heading', { level: 1, name: 'Roadmap' });
    expect(back().getAttribute('href')).toBe(ORIGIN);
    fireEvent.click(back());
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(ORIGIN));
    expect(screen.getByText('Knowledge page')).toBeTruthy();
  });

  test('an origin is kept up to READ_ORIGIN_MAX_CHARS and refused one character past it', async () => {
    const atLimit = `/knowledge?q=${'a'.repeat(READ_ORIGIN_MAX_CHARS - '/knowledge?q='.length)}`;
    expect(atLimit).toHaveLength(READ_ORIGIN_MAX_CHARS);
    openAt({ knReadOrigin: atLimit });
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    expect(back().getAttribute('href')).toBe(atLimit);
    cleanup();
    openAt({ knReadOrigin: `${atLimit}a` });
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    expect(back().getAttribute('href')).toBe('/knowledge');
  });

  test('"Open full page" in the side panel keeps the origin', async () => {
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [LINKS_ONLY_SOURCE] }),
      '/api/knowledge-contents': () => respond(200, content('# Start\n\ntext\n')),
      '/api/knowledge-contents/links': () => respond(200, linksPage([])),
    });
    render(
      <MemoryRouter initialEntries={[ORIGIN]}>
        <main>
          <Routes>
            <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
            <Route path="/knowledge" element={<KnowledgeReader item={{ handle: 'kh.start', title: 'Start', sourceLabel: 'Shared notes', sourceId: SRC }} onClose={() => undefined} fullPageState={{ knReadOrigin: ORIGIN }} />} />
          </Routes>
          <Where />
        </main>
      </MemoryRouter>,
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('link', { name: 'Open full page' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    expect(back().getAttribute('href')).toBe(ORIGIN);
  });

  test('a cold open (a copied link, no state) goes to /knowledge', async () => {
    openAt(undefined);
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    expect(back().getAttribute('href')).toBe('/knowledge');
  });

  test.each([
    ['protocol-relative', '//evil.example/knowledge'],
    ['absolute', 'https://evil.example/knowledge?tab=notes'],
    ['another page', '/other'],
    ['a path past the page', '/knowledge/../admin'],
    ['a script URL', 'javascript:alert(1)'],
    ['a backslash', '/knowledge?tab=notes\\@evil.example'],
    ['a fragment', '/knowledge?tab=notes#x'],
    ['not a string', { pathname: '/knowledge' }],
  ])('a forged origin (%s) is ignored: the arrow goes to /knowledge', async (_label, forged) => {
    const { container } = openAt({ knReadOrigin: forged });
    await screen.findByRole('heading', { level: 1, name: 'Start' });
    expect(back().getAttribute('href')).toBe('/knowledge');
    await follow(container, 'roadmap');
    await screen.findByRole('heading', { level: 1, name: 'Roadmap' });
    expect(back().getAttribute('href')).toBe('/knowledge');
  });
});

describe('escaped Unicode titles (KV-MOC-UX)', () => {
  const VAULT_SOURCE = { ...PLAIN_SOURCE, notes: { protocol_version: 1, links: true, list: true, backlinks: true } };

  test('unescapes \\u2014 in page title, table of contents, trail, outgoing links, backlinks and MOC entries', async () => {
    const docText = "---\ntitle: 'Runbook \\u2014 Edge'\n---\n## Step \\u2014 One\n\nBody.\n\n## Step \\u2014 Two\n\nMore.\n";
    serve({
      '/api/knowledge-sources': () => respond(200, { sources: [VAULT_SOURCE] }),
      '/api/knowledge-contents': (url) => (url.searchParams.get('handle') === 'kh.moc'
        ? respond(403, { success: false, refused: 'source_refused', protocol_version: 2, status: 'refused', code: 'refused' })
        : respond(200, content(docText))),
      '/api/knowledge-contents/links': (url) => respond(200, {
        success: true,
        protocol_version: 2,
        status: 'links',
        sourceId: SRC,
        start: { handle: url.searchParams.get('handle'), title: 'Start', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-1' } },
        links: [{ handle: 'kh.out1', title: 'Linked \\u2014 Outgoing', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-1', label: 'Shared' } }],
        truncated: false,
        retrieval: { status: 'complete', reasons: [] },
      }),
      '/api/knowledge-contents/backlinks': () => respond(200, {
        success: true,
        protocol_version: 2,
        status: 'backlinks',
        sourceId: SRC,
        start: { handle: 'kh.note', title: 'Start', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-1' } },
        backlinks: [{ handle: 'kh.back1', title: 'Caller \\u2014 Backlink', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-1', label: 'Shared' } }],
        truncated: false,
        retrieval: { status: 'complete', reasons: [] },
      }),
    });

    render(
      <MemoryRouter initialEntries={[{
        pathname: '/knowledge/read',
        search: `?s=${SRC}&h=kh.note`,
        state: { knReadTrail: [{ title: 'Origin \\u2014 Hub', path: knowledgeReadPath(SRC, 'kh.prev') }] },
      }]}
      >
        <Routes><Route path="/knowledge/read" element={<KnowledgeReadPage />} /></Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { level: 1, name: 'Runbook — Edge' })).toBeInTheDocument();
    await waitFor(() => expect(document.title).toBe('Runbook — Edge · Knowledge'));
    const toc = await screen.findByRole('navigation', { name: 'Table of contents' });
    expect(within(toc).getByRole('link', { name: 'Step — One' })).toBeInTheDocument();
    expect(within(toc).getByRole('link', { name: 'Step — Two' })).toBeInTheDocument();
    const trail = screen.getByRole('navigation', { name: 'Link trail' });
    expect(within(trail).getByRole('link', { name: 'Origin — Hub' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Linked — Outgoing' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Caller — Backlink' })).toBeInTheDocument();

    cleanup();
    open('kh.moc');
    const mocHeading = await screen.findByRole('heading', { level: 1, name: MOC_PLAIN_LIST_TITLE });
    expect(within(mocHeading.closest('section')!).getByRole('link', { name: 'Linked — Outgoing' })).toBeInTheDocument();
  });
});
