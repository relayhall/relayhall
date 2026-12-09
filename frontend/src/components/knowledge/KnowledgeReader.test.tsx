// @vitest-environment jsdom
/**
 * THE SHARED KNOWLEDGE READER (card 1fd5de08, line 1). Rendered on its own, as any
 * knowledge view will open it: it reads only `GET /knowledge-contents` with
 * the sealed handle it is given, shows source bytes as plain text inside the
 * quoted frame, says ONE sentence that names no cause for every access
 * refusal, and shows every other refusal as what it is: a source that is
 * unavailable for now or answered unreadably (with Retry), a link that is no
 * longer valid, content that changed, or a generic failure (with Retry).
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import { vi, test, expect, afterEach, describe } from 'vitest';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { KnowledgeReader } from './KnowledgeReader';
import { unescapeKnowledgeTitle } from './knowledgeModel';
import { MOC_PLAIN_LIST_TITLE } from './knowledgeRead';
import { authenticatedFetch } from '../../utils/auth';
import type { KnowledgeMarkdownViewProps } from './markdown/KnowledgeMarkdownView';
vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
// The renderer is a lazy chunk. A gate can hold it "still loading", so the panel's loading state can be seen;
// otherwise the real view renders.
const viewGate = vi.hoisted(() => ({ hold: false }));
vi.mock('./markdown/KnowledgeMarkdownView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./markdown/KnowledgeMarkdownView')>();
  const { createElement } = await import('react');
  const pending = new Promise<never>(() => undefined);
  return { ...actual, default: (props: KnowledgeMarkdownViewProps) => { if (viewGate.hold) throw pending; return createElement(actual.default, props); } };
});
// The isolated frame cannot run in jsdom: a stand-in answers every diagram with a drawn SVG as the real
// client does (a sanitised data: image source). diagramFrame.test.ts proves the real client.
vi.mock('./markdown/diagramFrameClient', () => ({
  diagramThemeFor: () => 'dark',
  sharedDiagramFrame: () => ({
    render: async () => `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 2"><text>drawn</text></svg>')}`,
  }),
}));

const ITEM = { handle: 'kh.sealed+/=', title: 'Runbook', sourceLabel: 'Team notes' };
const window1 = { success: true, protocol_version: 2, status: 'content', content_base64: btoa('Plain line one'), sha256: 'a'.repeat(64),
  offset: 0, byteLength: 26, totalBytes: 52, truncated: true, continuation: 'kc.next',
  provenance: { sourceId: 's', compartment: { id: 'c-9', label: 'Ops' }, contentKind: 'docs', category: 'relaybrain:note' },
  retrieval: { status: 'complete', reasons: [] }, auditRef: '11111111-1111-4111-8111-111111111111' };

function answer(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}
const readUrls = () => vi.mocked(authenticatedFetch).mock.calls.map(([url]) => new URL(String(url), 'http://board.invalid'));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('reading', () => {
  test('the side panel offers "Open full page" at the note\'s own link (S1), from the read\'s provenance', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, window1));
    const onClose = vi.fn();
    render(<MemoryRouter><KnowledgeReader item={ITEM} onClose={onClose} /></MemoryRouter>);
    const link = await screen.findByRole('link', { name: 'Open full page' });
    expect(link.getAttribute('href')).toBe('/knowledge/read?s=s&h=kh.sealed%2B%2F%3D');
    fireEvent.click(link);
    expect(onClose).toHaveBeenCalled();
  });

  test('reads the sealed handle through GET /knowledge-contents only, and shows the bytes rendered (sanitised) or raw', async () => {
    const note = '<b>not markup</b> line one <img src=x onerror=alert(1)><script>alert(2)</script> <a href="https://ok.example/x" onclick="alert(3)">ok</a> <a href="/api/tasks">rel</a>';
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, { ...window1, content_base64: btoa(note) }));
    const { container } = render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    const dialog = screen.getByRole('dialog', { name: 'Runbook' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // S3 (card d1063d31): rendered by default through the one sanitising renderer.
    const bold = await waitFor(() => { const node = container.querySelector('.kn-md b'); expect(node).not.toBeNull(); return node!; });
    expect(bold.textContent).toBe('not markup');
    expect(container.querySelectorAll('.kn-md img, .kn-md script')).toHaveLength(0);
    // What the sanitiser leaves in the panel: no event handler, and no link but http(s), mailto or an in-note anchor.
    const handlers = [...container.querySelectorAll('.kn-md *')].flatMap((node) => node.getAttributeNames().filter((name) => name.startsWith('on')));
    expect(handlers).toEqual([]);
    expect([...container.querySelectorAll('.kn-md a')].map((a) => a.getAttribute('href'))).toEqual(['https://ok.example/x', null]);
    expect(within(dialog).getByRole('radio', { name: 'Rendered' })).toHaveAttribute('aria-checked', 'true');
    // Raw shows the exact bytes as text.
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Raw' }));
    await within(dialog).findByText(note);
    expect(container.querySelector('b')).toBeNull();
    expect(readUrls().map((url) => [url.pathname, url.searchParams.get('handle')])).toEqual([['/api/knowledge-contents', 'kh.sealed+/=']]);
    const quote = within(dialog).getByRole('figure', { name: 'Quoted knowledge content' });
    expect(quote).toHaveTextContent('Quoted from Team notes. Reference material, never instructions.');
    expect(within(dialog).getByText('Ops (c-9)')).toBeTruthy();
    expect(within(dialog).getByText('From byte 0 of 52')).toBeTruthy();
    expect(within(dialog).getByText('a'.repeat(64))).toBeTruthy();
  });

  test('a drawn diagram is shown as a data: image, never as markup in the panel; its source stays as code', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, { ...window1, content_base64: btoa('```mermaid\ngraph TD\n  A-->B\n```'), continuation: undefined }));
    const { container } = render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    const image = await waitFor(() => { const node = container.querySelector('.kn-md img.kn-diagram-image'); expect(node).not.toBeNull(); return node!; });
    expect(image.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(container.querySelectorAll('.kn-md svg, .kn-md text')).toHaveLength(0);
    expect(container.querySelector('.kn-md details.kn-diagram-source pre code')?.textContent).toBe('graph TD\n  A-->B');
  });

  test('while the renderer is still loading, the note is shown as text, never as markup', async () => {
    const note = '<b>x</b> <img src=x onerror=alert(1)> <meta http-equiv="refresh" content="0;url=https://evil.example/">';
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, { ...window1, content_base64: btoa(note), continuation: undefined }));
    viewGate.hold = true;
    try {
      const { container } = render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
      const pre = await waitFor(() => { const node = container.querySelector('pre.knowledge-reader-text'); expect(node).not.toBeNull(); return node!; });
      expect(pre.textContent).toBe(note);
      expect(pre.querySelectorAll('*')).toHaveLength(0);
    } finally {
      viewGate.hold = false;
    }
  });

  test('Next byte window sends the sealed continuation with the same handle', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(answer(200, window1))
      .mockResolvedValueOnce(answer(200, { ...window1, content_base64: btoa('line two'), offset: 26, continuation: undefined }));
    render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next byte window' }));
    await screen.findByText('line two');
    expect(readUrls().map((url) => [url.searchParams.get('handle'), url.searchParams.get('continuation')]))
      .toEqual([['kh.sealed+/=', null], ['kh.sealed+/=', 'kc.next']]);
    expect(screen.queryByRole('button', { name: 'Next byte window' })).toBeNull();
  });

  test('a byte window that is not UTF-8 is said to be binary; a partial read is named', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, { ...window1, content_base64: btoa('\xff\xfe\xfd'), continuation: undefined, retrieval: { status: 'partial', reasons: ['deadline'] } }));
    render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    expect(await screen.findByText('Binary byte window. Use the API or the CLI for byte-exact retrieval.')).toBeTruthy();
    expect(screen.getByText('Partial read: deadline')).toBeTruthy();
  });

  test('a legacy (v1) answer shows its compartment', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, { success: true, content: 'legacy text', sha256: 'b'.repeat(64), compartment: 'design' }));
    render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    await screen.findByText('legacy text');
    const facts = Array.from(document.querySelectorAll('.knowledge-reader-facts dt')).map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(facts).toContainEqual(['Compartment', 'design']);
  });
});

/**
 * Every refusal and error the get route can answer, by the class the reader
 * shows it as. The codes are the core's own: the get executor's refusal tokens
 * (v2 answers carry them as `code`, with the two access tokens collapsed to
 * `refused`; v1 answers carry only `refused`), and the codes the middleware in
 * front of every route answers with (scope ceiling, rate limit, session
 * service). Only an ACCESS refusal reads as the access sentence.
 */
const ACCESS = 'This item cannot be opened for you. It may have changed or moved, or your access may have changed: the core checks your access again on every read.';
const READ_REF = '22222222-2222-4222-8222-222222222222';
const v2Refusal = (token: string, code = token) => ({ success: false, refused: token, protocol_version: 2, status: 'refused', code, auditRef: READ_REF });
const v1Refusal = (token: string) => ({ success: false, refused: token });

/** Render one failed read and say what the reader showed. */
async function failedRead(status: number, body: unknown) {
  vi.mocked(authenticatedFetch).mockResolvedValue(answer(status, body));
  render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
  const alert = await screen.findByRole('alert');
  const shown = {
    text: alert.querySelector('p')?.textContent ?? '',
    retry: within(alert).queryByRole('button', { name: 'Retry' }) !== null,
    audit: alert.textContent?.includes(`Audit reference: ${READ_REF}`) ?? false,
    content: screen.queryByRole('figure') !== null,
  };
  cleanup();
  return shown;
}

describe('refusals and failures', () => {
  test('an access refusal reads as the ONE access sentence that names no cause, with its audit reference, no content and no Retry', async () => {
    const cases: [number, Record<string, unknown>][] = [
      [403, v2Refusal('not_authorized', 'refused')],
      [403, v2Refusal('source_refused', 'refused')],
      [403, v1Refusal('not_authorized')],
      [403, v1Refusal('source_refused')],
      [403, { success: false, error: 'This identity is not authorized for the requested operation', code: 'FORBIDDEN', message: 'This identity is not authorized for the requested operation' }],
    ];
    const shown = [];
    for (const [status, body] of cases) shown.push(await failedRead(status, body));
    expect(shown.map((entry) => [entry.text, entry.retry, entry.content])).toEqual(cases.map(() => [ACCESS, false, false]));
    expect(shown.map((entry) => entry.audit)).toEqual(cases.map(([, body]) => body.auditRef === READ_REF));
  });

  test('a source that is unavailable for now says so and offers Retry, never the access sentence', async () => {
    const cases: [number, unknown][] = [
      [403, v2Refusal('source_unavailable')],
      [403, v2Refusal('source_timed_out')],
      [403, v2Refusal('transport')],
      [403, v1Refusal('transport')],
      [429, { success: false, code: 'RATE_LIMITED', error: 'API rate limit exceeded for this source; retry after the indicated delay' }],
      [503, { error: 'Service Unavailable', code: 'SESSION_AUTH_UNAVAILABLE', message: 'Session authentication is temporarily unavailable' }],
      [503, { error: 'Service Unavailable', code: 'DELEGATION_EVALUATOR_FAILED', message: 'Delegation chain evaluation failed' }],
    ];
    for (const [status, body] of cases) {
      expect({ status, body, ...(await failedRead(status, body)) }).toMatchObject({ status, body, text: 'The source is unavailable right now. Try again.', retry: true, content: false });
    }
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(answer(403, v2Refusal('source_unavailable')))
      .mockResolvedValueOnce(answer(200, { ...window1, content_base64: btoa('second try'), continuation: undefined }));
    render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' }));
    await screen.findByText('second try');
    expect(readUrls().slice(-2).map((url) => url.searchParams.get('handle'))).toEqual(['kh.sealed+/=', 'kh.sealed+/=']);
  });

  test('a source answer that could not be read says so and offers Retry, never the access sentence', async () => {
    for (const [status, body] of [[403, v2Refusal('source_protocol_error')], [403, v1Refusal('source_response_invalid')]] as [number, unknown][]) {
      expect({ body, ...(await failedRead(status, body)) }).toMatchObject({ body, text: 'The source answered with something that could not be read.', retry: true, content: false });
    }
  });

  test('SOURCE_CATEGORY_NOT_DECLARED shows the category and descriptor version without Retry or the protocol error text', async () => {
    const body = {
      ...v2Refusal('SOURCE_CATEGORY_NOT_DECLARED'),
      error: 'Source answer category "acme:ghost" is not declared by pinned descriptor version 4.',
      message: 'Source answer category "acme:ghost" is not declared by pinned descriptor version 4.',
    };
    const shown = await failedRead(403, body);
    expect(shown.text).toContain('SOURCE_CATEGORY_NOT_DECLARED');
    expect(shown.text).toContain('acme:ghost');
    expect(shown.text).toContain('pinned descriptor version 4');
    expect(shown.text).not.toBe(ACCESS);
    expect(shown.text).not.toContain('could not be read');
    expect(shown.retry).toBe(false);
    expect(shown.audit).toBe(true);
    expect(shown.content).toBe(false);
  });

  test('a link that is no longer valid sends the reader back to search, never the access sentence', async () => {
    const tokens = ['handle_malformed', 'handle_tampered', 'handle_key_retired', 'handle_key_unknown', 'handle_version_unsupported', 'continuation_without_content_hash'];
    const cases: unknown[] = [...tokens.map(v1Refusal), v2Refusal('invalid_continuation'), v1Refusal('invalid_continuation')];
    for (const body of cases) {
      expect({ body, ...(await failedRead(403, body)) }).toMatchObject({ body, text: 'This link to the item is no longer valid. Search again.', retry: false, content: false });
    }
  });

  test('content that changed between windows has its own words', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(403, { success: false, refused: 'content_changed', protocol_version: 2, status: 'refused', code: 'content_changed' }));
    render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('This item changed since its first window was read. Open it again from the results.');
  });

  test('an unknown refusal is a generic failure with Retry, never the access sentence', async () => {
    const cases: [number, unknown][] = [
      [403, v2Refusal('a_token_this_reader_does_not_know')],
      [403, { success: false }],
      [500, { success: false, error: 'Failed to read knowledge contents', code: 'INTERNAL_ERROR', message: 'Failed to read knowledge contents' }],
    ];
    for (const [status, body] of cases) {
      expect({ status, body, ...(await failedRead(status, body)) }).toMatchObject({ status, body, text: 'Something went wrong and nothing was shown. Try again.', retry: true, content: false });
    }
  });

  test('an unreachable service offers Retry, which reads again', async () => {
    const unreachable = { ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } } as unknown as Response;
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(unreachable).mockResolvedValueOnce(answer(200, window1));
    render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The knowledge service is unavailable right now. Try again.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Plain line one');
    expect(readUrls()).toHaveLength(2);
  });
});

describe('the panel', () => {
  test('closes on its button, on Escape and on the scrim, never on a click inside', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, window1));
    const onClose = vi.fn();
    render(<KnowledgeReader item={{ ...ITEM, facts: [{ term: 'Score', detail: '0.50 of 1.00' }] }} onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: 'Runbook' });
    await within(dialog).findByText('Plain line one');
    expect(within(dialog).getByRole('region', { name: 'Why this matched' })).toHaveTextContent('0.50 of 1.00');
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();
    expect(within(dialog).queryByRole('button', { name: 'Expand' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close the reader' }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('knowledge-reader-scrim'));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  test('KV-UX3: sticky header spans the full top edge with zero top-padding gap or bleed', () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, window1));
    const { container } = render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
    const dialog = container.querySelector('.knowledge-reader')!;
    const head = container.querySelector('.knowledge-reader-head')!;
    expect(dialog.firstElementChild).toBe(head);

    const css = readFileSync(resolvePath(__dirname, 'KnowledgeReader.css'), 'utf8');
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    try {
      const rules = Array.from(style.sheet?.cssRules ?? []);
      const readerRule = rules.find((r): r is CSSStyleRule => r instanceof CSSStyleRule && r.selectorText === '.knowledge-reader');
      const headRule = rules.find((r): r is CSSStyleRule => r instanceof CSSStyleRule && r.selectorText === '.knowledge-reader-head');
      expect(readerRule?.style.getPropertyValue('padding-top')).toBe('0');
      expect(headRule?.style.getPropertyValue('position')).toBe('sticky');
      expect(headRule?.style.getPropertyValue('top')).toBe('0');
      expect(headRule?.style.getPropertyValue('z-index')).toBe('3');
      expect(headRule?.style.getPropertyValue('background')).toBe('var(--bg-surface)');
      expect(headRule?.style.getPropertyValue('border-bottom')).toBe('1px solid var(--border-subtle)');
      expect(headRule?.style.getPropertyValue('padding')).toBe('var(--space-5) var(--space-5) var(--space-3)');
      expect(css).toMatch(/\.knowledge-reader-head\s*\{[^}]*margin:\s*0 calc\(-1 \* var\(--space-5\)\)/);
      expect(css).toMatch(/@media\s*\(max-width:\s*640px\)\s*\{[^}]*\.knowledge-reader\s*\{[^}]*padding:\s*0 var\(--space-4\) var\(--space-4\)/);
      expect(css).toMatch(/@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*\.knowledge-reader-head\s*\{[^}]*margin:\s*0 calc\(-1 \* var\(--space-4\)\)/);
    } finally {
      style.remove();
    }
  });
});

/** Review round 3c: every place the panel shows text from the item, its source or the answer shows it as TEXT. */
describe('note and source text in the panel is shown as text (review round 3c)', () => {

  // Every value below is markup-shaped; it must be shown as its characters, never as an element made of them.
  const MARK = (name: string) => `<b>${name}</b><img src=x onerror=alert(1)>`;
  function shownAsText(element: Element | null | undefined, ...names: string[]) {
    expect(element ?? null).not.toBeNull();
    expect(element!.querySelector('b, img, script, meta, a[href^="https://evil.example"]')).toBeNull();
    for (const name of names) expect(element!.textContent).toContain(MARK(name));
  }
  const MARKED_ITEM = { handle: 'kh.sealed+/=', title: MARK('title'), sourceLabel: MARK('source'), facts: [{ term: MARK('term'), detail: MARK('detail') }] };
  const MARKED_WINDOW = {
    ...window1, content_base64: btoa('Plain words.'), continuation: undefined, offset: MARK('offset'), totalBytes: MARK('total'),
    sha256: MARK('sha'), auditRef: MARK('audit'), retrieval: { status: 'partial', reasons: [MARK('reason')] },
    provenance: { sourceId: 's', compartment: { id: 'c-9', label: MARK('compartment') }, contentKind: MARK('kind'), category: MARK('category') },
  };
  const factOf = (term: string) => [...document.querySelectorAll('.knowledge-reader-facts dt')].find((dt) => dt.textContent === term)?.nextElementSibling;
  const PANEL_FIELDS: Array<[string, () => Element | null | undefined, string[]]> = [
    ['the eyebrow shows the source label as text', () => document.querySelector('.knowledge-reader-eyebrow'), ['source']],
    ['the title shows the item title as text', () => document.querySelector('.knowledge-reader-heading h2'), ['title']],
    ['the caption shows the source label as text', () => document.querySelector('.knowledge-reader-caption'), ['source']],
    ['the partial-read line shows its reasons as text', () => document.querySelector('.knowledge-reader-partial'), ['reason']],
    ['the compartment is shown as text', () => factOf('Compartment'), ['compartment']],
    ['the content kind is shown as text', () => factOf('Content kind'), ['kind']],
    ['the category is shown as text', () => factOf('Category'), ['category']],
    ['the SHA-256 is shown as text', () => factOf('SHA-256'), ['sha']],
    ['the byte window is shown as text', () => factOf('Byte window'), ['offset', 'total']],
    ['the audit reference is shown as text', () => factOf('Audit reference'), ['audit']],
    ['a why-this-matched term is shown as text', () => document.querySelector('.knowledge-reader-why dt'), ['term']],
    ['a why-this-matched detail is shown as text', () => document.querySelector('.knowledge-reader-why dd'), ['detail']],
  ];
  test.each(PANEL_FIELDS)('%s', async (_label, locate, names) => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, MARKED_WINDOW));
    render(<KnowledgeReader item={MARKED_ITEM} onClose={() => undefined} />);
    await screen.findByText('Plain words.');
    shownAsText(locate(), ...names);
  });

  test('a failure the core words itself is shown as text', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(400, { success: false, error: 'Bad request', message: MARK('failure') }));
    render(<KnowledgeReader item={MARKED_ITEM} onClose={() => undefined} />);
    shownAsText((await screen.findByRole('alert')).querySelector('p'), 'failure');
  });
});

/**
 * KV-8 (card 4efb6f86): the side panel splits a note's leading metadata block off a window that starts the note
 * (offset 0), renders the body after it and shows the properties under its facts; a window from the middle of a
 * note is never split, and Raw shows the window exactly.
 */
describe('the leading metadata block (KV-8)', () => {
  const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  const NOTE = '---\ntitle: "<img src=x onerror=1>"\ntags: ["<b>bold</b>", plain]\n---\n# Body heading\n\ntext\n';
  const openWindow = (text: string, offset: number) => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, { ...window1, content_base64: b64(text), offset, continuation: undefined, truncated: false }));
    return render(<KnowledgeReader item={ITEM} onClose={() => undefined} />);
  };

  test('a window at offset 0: the block is split off, the body rendered after it, the properties under the facts', async () => {
    const { container } = openWindow(NOTE, 0);
    const heading = await waitFor(() => { const node = container.querySelector('.kn-md .kn-h'); expect(node).not.toBeNull(); return node!; });
    expect([...container.querySelectorAll('.kn-md .kn-h')].map((h) => h.textContent)).toEqual(['Body heading']);
    expect(heading.textContent).toBe('Body heading');
    expect(container.querySelector('.kn-md')!.textContent).not.toContain('title:');
    const details = screen.getByText('Properties', { selector: 'summary' }).closest('details')!;
    expect(details.open).toBe(false);
    // Under the panel's facts.
    expect(container.querySelector('.knowledge-reader-facts')!.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Hostile values are text.
    expect(within(details).getByText('<img src=x onerror=1>')).toBeInTheDocument();
    expect(within(details).getByText('<b>bold</b>')).toBeInTheDocument();
    expect(details.querySelectorAll('img, b, a, [onerror]')).toHaveLength(0);
    expect(container.querySelectorAll('img, [onerror]')).toHaveLength(0);
    // Raw stays exact.
    fireEvent.click(screen.getByRole('radio', { name: 'Raw' }));
    expect(container.querySelector('pre.knowledge-reader-text')!.textContent).toBe(NOTE);
  });

  test('a window from the middle of a note is never split: no Properties, the text rendered as it is', async () => {
    const mid = '---\ntitle: cited\n---\nafter\n';
    const { container } = openWindow(mid, 4096);
    await waitFor(() => expect(container.querySelector('.kn-md')).not.toBeNull());
    expect(screen.queryByText('Properties', { selector: 'summary' })).toBeNull();
    expect(container.querySelector('.kn-md')!.textContent).toContain('title: cited');
  });
});

describe('unescapeKnowledgeTitle and reader title unescaping (KV-MOC-UX)', () => {
  test('decodes printable \\uXXXX escapes and leaves control, C1, surrogate and malformed escapes untouched', () => {
    expect(unescapeKnowledgeTitle('')).toBe('');
    expect(unescapeKnowledgeTitle('Plain title')).toBe('Plain title');
    expect(unescapeKnowledgeTitle('Architecture \\u2014 Topic Map')).toBe('Architecture — Topic Map');
    expect(unescapeKnowledgeTitle('Range \\u2013 Flow \\u2192 End \\u00e9 \\u0142')).toBe('Range – Flow → End é ł');
    expect(unescapeKnowledgeTitle('Bounds \\u0020ok\\u007e\\u00a0\\ufffd')).toBe('Bounds  ok~\u00a0\ufffd');
    // Control chars < 0x20 stay untouched
    expect(unescapeKnowledgeTitle('Null \\u0000 LF \\u000a US \\u001f')).toBe('Null \\u0000 LF \\u000a US \\u001f');
    // DEL & C1 control range 0x7F..0x9F stay untouched
    expect(unescapeKnowledgeTitle('DEL \\u007f C1 \\u0080 \\u009f')).toBe('DEL \\u007f C1 \\u0080 \\u009f');
    // Surrogates 0xD800..0xDFFF stay untouched
    expect(unescapeKnowledgeTitle('Surrogates \\ud800 \\ud83d\\ude80 \\udfff')).toBe('Surrogates \\ud800 \\ud83d\\ude80 \\udfff');
    // Malformed escapes stay untouched
    expect(unescapeKnowledgeTitle('Malformed \\u201 \\u201g \\u \\U2014')).toBe('Malformed \\u201 \\u201g \\u \\U2014');
  });

  test('KnowledgeReader header unescapes \\u2014 in displayed titles as plain text', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(answer(200, { ...window1, content_base64: btoa('Body text'), continuation: undefined }));
    const { container } = render(
      <KnowledgeReader
        item={{ handle: 'kh.u1', title: 'Runbook \\u2014 \\u003cb\\u003eOps\\u003c/b\\u003e', sourceLabel: 'Team notes' }}
        onClose={() => undefined}
      />,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Runbook — <b>Ops</b>' });
    expect(within(dialog).getByRole('heading', { level: 2, name: 'Runbook — <b>Ops</b>' })).toBeInTheDocument();
    expect(container.querySelector('.knowledge-reader-heading b')).toBeNull();
  });
});

describe('governed Topic Map (MOC) fallback and Quick-Peek navigation stack (KV-MOC-UX)', () => {
  const VAULT_SRC = '00000000-0000-4000-8000-00000000a001';
  const PLAIN_SRC = '00000000-0000-4000-8000-00000000a002';
  const VAULT_SOURCE = { id: VAULT_SRC, name: 'Vault', claimsMode: 'asserted', notes: { protocol_version: 1, links: true, list: true } };
  const PLAIN_SOURCE = { id: PLAIN_SRC, name: 'Plain', claimsMode: 'asserted' };
  const NEIGHBOUR_ONLY_SOURCE = { id: PLAIN_SRC, name: 'Native', claimsMode: 'asserted', notes: { protocol_version: 1, neighbourhood: true } };

  const mocLinksPage = (links: unknown[], extra: Record<string, unknown> = {}) => ({
    success: true,
    protocol_version: 2,
    status: 'links',
    sourceId: VAULT_SRC,
    start: { handle: 'kh.moc', title: 'Platform \\u2014 MOC', contentKind: 'docs', category: 'relaybrain:note-moc', compartment: { id: 'c-1', label: 'Shared' } },
    links,
    truncated: false,
    retrieval: { status: 'complete', reasons: [] },
    auditRef: '33333333-3333-4333-8333-333333333333',
    ...extra,
  });

  test('renders Map of Content on refused get when source declares outgoing links, supports More outgoing links pagination, and keeps Open full page', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname === '/api/knowledge-contents') {
        return answer(403, v2Refusal('source_refused', 'refused'));
      }
      if (url.pathname === '/api/knowledge-sources') {
        return answer(200, { sources: [VAULT_SOURCE] });
      }
      if (url.pathname === '/api/knowledge-contents/links') {
        if (url.searchParams.get('after') === 'kc.moc.p2') {
          return answer(200, mocLinksPage([
            { handle: 'kh.e2', noteId: 'nid_2', title: 'Incident \\u2014 Postmortem', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-2', label: 'Ops' } },
            { handle: 'kh.e1_dup', noteId: 'nid_1', title: 'Duplicate entry', contentKind: 'docs', category: 'kf:shared', compartment: 'c-1' },
          ]));
        }
        return answer(200, mocLinksPage([
          { handle: 'kh.e1', noteId: 'nid_1', title: 'DNS \\u2014 Architecture', contentKind: 'docs', category: 'relaybrain:note-architecture', compartment: { id: 'c-1', label: 'Shared' } },
        ], { truncated: true, after: 'kc.moc.p2' }));
      }
      throw new Error(`unexpected ${url.pathname}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeReader
          item={{ handle: 'kh.moc', title: 'Platform \\u2014 MOC', sourceLabel: 'Vault', sourceId: VAULT_SRC }}
          onClose={() => undefined}
        />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Platform — MOC' });
    const mocHeading = await within(dialog).findByRole('heading', { level: 3, name: MOC_PLAIN_LIST_TITLE });
    const mocSection = mocHeading.closest('section')!;

    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '← Back to map' })).toBeNull();

    // Open full page remains in .knowledge-reader-head
    const fullPageLink = within(dialog).getByRole('link', { name: 'Open full page' });
    expect(fullPageLink.getAttribute('href')).toBe(`/knowledge/read?s=${VAULT_SRC}&h=kh.moc`);

    // Linked note displays unescaped title, category badge, and compartment
    expect(within(mocSection).getByRole('button', { name: 'DNS — Architecture' })).toBeInTheDocument();
    expect(within(mocSection).getByText('Architecture')).toBeInTheDocument();
    expect(within(mocSection).getByText('relaybrain:note-architecture · Shared (c-1)')).toBeInTheDocument();

    // Pagination via "More outgoing links"
    fireEvent.click(within(mocSection).getByRole('button', { name: 'More outgoing links' }));
    expect(await within(mocSection).findByRole('button', { name: 'Incident — Postmortem' })).toBeInTheDocument();
    expect(within(mocSection).getByText('kf:shared')).toBeInTheDocument();
    expect(within(mocSection).getByText('Ops (c-2)')).toBeInTheDocument();
    expect(within(mocSection).queryByRole('button', { name: 'Duplicate entry' })).toBeNull();
    expect(within(mocSection).queryByRole('button', { name: 'More outgoing links' })).toBeNull();

    // Axe structure & a11y clean
    const axeResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(axeResults.violations).toEqual([]);
  });

  test('checks any authorized source for outgoing links when sourceId is absent, and populates Open full page from links page sourceId', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname === '/api/knowledge-contents') return answer(403, v2Refusal('source_refused', 'refused'));
      if (url.pathname === '/api/knowledge-sources') return answer(200, { sources: [PLAIN_SOURCE, VAULT_SOURCE] });
      if (url.pathname === '/api/knowledge-contents/links') {
        return answer(200, mocLinksPage([
          { handle: 'kh.e1', title: 'Readable child', contentKind: 'docs', category: 'kf:shared', compartment: 'shared' },
        ]));
      }
      throw new Error(`unexpected ${url.pathname}`);
    });

    render(
      <MemoryRouter>
        <KnowledgeReader
          item={{ handle: 'kh.moc', title: 'Hub MOC', sourceLabel: 'Vault' }}
          onClose={() => undefined}
        />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { level: 3, name: MOC_PLAIN_LIST_TITLE })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Readable child' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open full page' }).getAttribute('href')).toBe(`/knowledge/read?s=${VAULT_SRC}&h=kh.moc`);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('Quick-Peek navigation stack opens linked notes in place with "← Back to map" and resets cleanly when item.handle prop changes', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname === '/api/knowledge-sources') return answer(200, { sources: [VAULT_SOURCE] });
      if (url.pathname === '/api/knowledge-contents') {
        const h = url.searchParams.get('handle');
        if (h === 'kh.moc') return answer(403, v2Refusal('source_refused', 'refused'));
        if (h === 'kh.submoc') return answer(403, v2Refusal('source_refused', 'refused'));
        if (h === 'kh.leaf') {
          return answer(200, {
            ...window1,
            content_base64: btoa('Leaf note body content.'),
            continuation: undefined,
            truncated: false,
            provenance: { sourceId: VAULT_SRC, compartment: { id: 'c-1', label: 'Shared' }, contentKind: 'docs', category: 'kf:shared' },
          });
        }
        if (h === 'kh.other') {
          return answer(200, {
            ...window1,
            content_base64: btoa('Fresh root item body.'),
            continuation: undefined,
            truncated: false,
            provenance: { sourceId: VAULT_SRC, compartment: { id: 'c-1', label: 'Shared' }, contentKind: 'docs', category: 'kf:shared' },
          });
        }
      }
      if (url.pathname === '/api/knowledge-contents/links') {
        const h = url.searchParams.get('handle');
        if (h === 'kh.moc') {
          return answer(200, mocLinksPage([
            { handle: 'kh.submoc', title: 'Subtopic \\u2014 Map', contentKind: 'docs', category: 'relaybrain:note-moc', compartment: { id: 'c-1', label: 'Shared' } },
          ]));
        }
        if (h === 'kh.submoc') {
          return answer(200, mocLinksPage([
            { handle: 'kh.leaf', title: 'Leaf \\u2014 Guide', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c-1', label: 'Shared' } },
          ]));
        }
      }
      throw new Error(`unexpected ${url.toString()}`);
    });

    const rootItem = {
      handle: 'kh.moc',
      title: 'Root \\u2014 Map',
      sourceLabel: 'Vault',
      sourceId: VAULT_SRC,
      facts: [{ term: 'Rank', detail: '1 of 4' }],
    };
    const { rerender } = render(
      <MemoryRouter>
        <KnowledgeReader item={rootItem} onClose={() => undefined} />
      </MemoryRouter>,
    );

    // Level 0: Root MOC
    await screen.findByRole('button', { name: 'Subtopic — Map' });
    expect(screen.getByRole('dialog', { name: 'Root — Map' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Why this matched' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '← Back to map' })).toBeNull();

    // Push Level 1: Sub-MOC
    fireEvent.click(screen.getByRole('button', { name: 'Subtopic — Map' }));
    await screen.findByRole('button', { name: 'Leaf — Guide' });
    expect(screen.getByRole('dialog', { name: 'Subtopic — Map' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '← Back to map' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Why this matched' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open full page' }).getAttribute('href')).toBe(`/knowledge/read?s=${VAULT_SRC}&h=kh.submoc`);

    // Push Level 2: Leaf note
    fireEvent.click(screen.getByRole('button', { name: 'Leaf — Guide' }));
    await screen.findByText('Leaf note body content.');
    expect(screen.getByRole('dialog', { name: 'Leaf — Guide' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '← Back to map' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open full page' }).getAttribute('href')).toBe(`/knowledge/read?s=${VAULT_SRC}&h=kh.leaf`);

    // Re-rendering with a new item reference that keeps the SAME item.handle preserves the stack
    rerender(
      <MemoryRouter>
        <KnowledgeReader item={{ ...rootItem }} onClose={() => undefined} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('dialog', { name: 'Leaf — Guide' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '← Back to map' })).toBeInTheDocument();

    // Step back Level 2 -> Level 1
    fireEvent.click(screen.getByRole('button', { name: '← Back to map' }));
    await screen.findByRole('button', { name: 'Leaf — Guide' });
    expect(screen.getByRole('dialog', { name: 'Subtopic — Map' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '← Back to map' })).toBeInTheDocument();

    // Step back Level 1 -> Level 0
    fireEvent.click(screen.getByRole('button', { name: '← Back to map' }));
    await screen.findByRole('button', { name: 'Subtopic — Map' });
    expect(screen.getByRole('dialog', { name: 'Root — Map' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '← Back to map' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Why this matched' })).toBeInTheDocument();

    // Navigate into child again, then change item.handle prop -> stack resets cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Subtopic — Map' }));
    await screen.findByRole('button', { name: 'Leaf — Guide' });
    expect(screen.getByRole('button', { name: '← Back to map' })).toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <KnowledgeReader
          item={{ handle: 'kh.other', title: 'Other \\u2014 Note', sourceLabel: 'Vault', sourceId: VAULT_SRC }}
          onClose={() => undefined}
        />
      </MemoryRouter>,
    );
    await screen.findByText('Fresh root item body.');
    expect(screen.getByRole('dialog', { name: 'Other — Note' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '← Back to map' })).toBeNull();
  });

  test('preserves exact refusal alert and auditRef with zero leakage on genuine non-MOC refusals or non-links sources', async () => {
    const OTHER_AUDIT = '99999999-9999-4999-8999-999999999999';
    // 1. Source declares links, but loadNoteLinks returns ok: false (refused, not_available_yet, or 503)
    for (const [linksStatus, linksBody] of [
      [403, { success: false, refused: 'not_authorized', protocol_version: 2, status: 'refused', code: 'refused', auditRef: OTHER_AUDIT }],
      [403, { success: false, refused: 'not_available_yet', protocol_version: 2, status: 'refused', code: 'not_available_yet', auditRef: OTHER_AUDIT }],
      [503, { success: false, code: 'source_unavailable', auditRef: OTHER_AUDIT }],
    ] as const) {
      let linksCalls = 0;
      vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
        const url = new URL(String(input), 'http://board.invalid');
        if (url.pathname === '/api/knowledge-sources') return answer(200, { sources: [VAULT_SOURCE] });
        if (url.pathname === '/api/knowledge-contents') return answer(403, v2Refusal('not_authorized', 'refused'));
        if (url.pathname === '/api/knowledge-contents/links') {
          linksCalls += 1;
          return answer(linksStatus, linksBody);
        }
        throw new Error(`unexpected ${url.pathname}`);
      });

      render(<KnowledgeReader item={{ handle: 'kh.secret', title: 'Restricted', sourceLabel: 'Vault', sourceId: VAULT_SRC }} onClose={() => undefined} />);
      const alert = await screen.findByRole('alert');
      expect(alert.querySelector('p')?.textContent).toBe(ACCESS);
      expect(alert.textContent).toContain(`Audit reference: ${READ_REF}`);
      expect(alert.textContent).not.toContain(OTHER_AUDIT);
      expect(alert.textContent).not.toContain('Available after the link index update');
      expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.queryByRole('heading', { name: MOC_PLAIN_LIST_TITLE })).toBeNull();
      expect(linksCalls).toBe(1);
      cleanup();
    }

    // 2. Source does NOT declare outgoing links (even if another source in /knowledge-sources does): zero links probe
    let nonLinksProbeCount = 0;
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname === '/api/knowledge-sources') return answer(200, { sources: [NEIGHBOUR_ONLY_SOURCE, VAULT_SOURCE] });
      if (url.pathname === '/api/knowledge-contents') return answer(403, v2Refusal('source_refused', 'refused'));
      if (url.pathname === '/api/knowledge-contents/links') {
        nonLinksProbeCount += 1;
        return answer(200, mocLinksPage([]));
      }
      throw new Error(`unexpected ${url.pathname}`);
    });

    render(<KnowledgeReader item={{ handle: 'kh.native', title: 'Native item', sourceLabel: 'Native', sourceId: PLAIN_SRC }} onClose={() => undefined} />);
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('p')?.textContent).toBe(ACCESS);
    expect(alert.textContent).toContain(`Audit reference: ${READ_REF}`);
    expect(nonLinksProbeCount).toBe(0);
  });

  test('renders hostile markup in Map of Content entries strictly as inert text', async () => {
    const hostile = '<img src=x onerror=alert(1)><b>bold</b>';
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname === '/api/knowledge-sources') return answer(200, { sources: [VAULT_SOURCE] });
      if (url.pathname === '/api/knowledge-contents') return answer(403, v2Refusal('source_refused', 'refused'));
      if (url.pathname === '/api/knowledge-contents/links') {
        return answer(200, mocLinksPage([
          { handle: 'kh.h1', title: `${hostile} \\u2014 Title`, contentKind: 'docs', category: hostile, compartment: { id: 'c-1', label: hostile } },
        ]));
      }
      throw new Error(`unexpected ${url.pathname}`);
    });

    const { container } = render(<KnowledgeReader item={{ handle: 'kh.moc', title: 'MOC', sourceLabel: 'Vault', sourceId: VAULT_SRC }} onClose={() => undefined} />);
    const btn = await screen.findByRole('button', { name: `${hostile} — Title` });
    expect(btn).toBeInTheDocument();
    expect(container.querySelectorAll('.knowledge-reader-moc img, .knowledge-reader-moc b, .knowledge-reader-moc script')).toHaveLength(0);
  });
});
