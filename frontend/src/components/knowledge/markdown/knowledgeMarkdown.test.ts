// @vitest-environment jsdom
/**
 * THE KNOWLEDGE MARKDOWN RENDERER (card d1063d31, design v5 §6, slice S3).
 *
 * What a note renders to, and what can never survive: the sanitiser is the
 * last pass, so every check below reads the FINAL markup, parsed back into a
 * DOM the way the reader inserts it.
 */
import { describe, expect, test } from 'vitest';
import { renderKnowledgeMarkdown, sanitizeKnowledgeHtml, slugOf, needsHighlighter, wikilinkText } from './knowledgeMarkdown';
import { knowledgeHighlighter } from './knowledgeHighlight';
import { DIAGRAM_MAX_CHARS, DIAGRAM_MAX_PER_NOTE } from './diagramProtocol';
import { KNOWLEDGE_ANCHOR_ID, anchorIdsOf, findAnchorTarget } from './knowledgeAnchors';

function dom(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}
const render = (text: string) => dom(renderKnowledgeMarkdown(text, knowledgeHighlighter).html);

describe('rendering', () => {
  test('headings get unique kn-h- ids and are reported for the table of contents', () => {
    const out = renderKnowledgeMarkdown('# Runbook\n\n## Restore *the* database\n\n### Steps\n\n## Steps\n\ntext');
    expect(out.headings).toEqual([
      { id: 'kn-h-runbook', level: 1, text: 'Runbook' },
      { id: 'kn-h-restore-the-database', level: 2, text: 'Restore the database' },
      { id: 'kn-h-steps', level: 3, text: 'Steps' },
      { id: 'kn-h-steps-2', level: 2, text: 'Steps' },
    ]);
    const host = dom(out.html);
    expect([...host.querySelectorAll('h1,h2,h3')].map((h) => h.id)).toEqual(out.headings.map((h) => h.id));
    expect(host.querySelector('h2 em')?.textContent).toBe('the');
  });

  test('a host with its own headings shifts the note outline down; the class keeps the note level', () => {
    const out = renderKnowledgeMarkdown('# Top\n\n## Next\n\n###### Deep', null, { headingOffset: 2 });
    const host = dom(out.html);
    expect([...host.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((h) => [h.tagName, h.className])).toEqual([
      ['H3', 'kn-h kn-h--1'], ['H4', 'kn-h kn-h--2'], ['H6', 'kn-h kn-h--6'],
    ]);
    expect(out.headings.map((h) => h.level)).toEqual([1, 2, 6]);
  });

  test('GFM tables, strikethrough, lists and read-only task lists', () => {
    const host = render('| a | b |\n|---|---|\n| 1 | ~~2~~ |\n\n- [x] done\n- [ ] open\n\n1. one\n2. two');
    expect(host.querySelectorAll('table th')).toHaveLength(2);
    expect(host.querySelector('td del')?.textContent).toBe('2');
    const boxes = [...host.querySelectorAll('input')];
    expect(boxes.map((box) => [box.type, box.disabled, box.checked])).toEqual([['checkbox', true, true], ['checkbox', true, false]]);
    expect(host.querySelectorAll('ol li')).toHaveLength(2);
  });

  test('callouts: kind, title, family, and foldable callouts as details', () => {
    const host = render('> [!warning] Mind the gap\n> Body **text**\n\n> [!tip]\n> Short\n\n> [!faq]- Folded\n> Hidden\n\n> plain quote');
    const callouts = [...host.querySelectorAll('.kn-callout')];
    expect(callouts.map((c) => [c.tagName, c.className, c.querySelector('.kn-callout-title')?.textContent])).toEqual([
      ['DIV', 'kn-callout kn-callout--warning', 'Mind the gap'],
      ['DIV', 'kn-callout kn-callout--tip', 'Tip'],
      ['DETAILS', 'kn-callout kn-callout--note', 'Folded'],
    ]);
    expect(callouts[0].getAttribute('role')).toBe('note');
    expect(callouts[0].querySelector('strong')?.textContent).toBe('text');
    expect(callouts[0].textContent).not.toContain('[!warning]');
    expect((callouts[2] as HTMLDetailsElement).open).toBe(false);
    expect(host.querySelectorAll('blockquote')).toHaveLength(1);
  });

  test('footnotes link both ways inside the kn- namespace', () => {
    const host = render('Claim[^1].\n\n[^1]: The source.');
    const ref = host.querySelector('sup a');
    expect(ref?.getAttribute('href')).toBe('#kn-fn-1');
    const note = host.querySelector('.kn-footnotes li');
    expect(note?.id).toBe('kn-fn-1');
    expect(note?.textContent).toContain('The source.');
    expect(host.querySelector('.kn-footnotes h2')?.className).toBe('kn-sr-only');
  });

  test('code is highlighted with spans and classes only; an unknown language stays plain', () => {
    const host = render('```ts\nconst x: number = 1;\n```\n\n```nosuchlang\n<b>x</b>\n```');
    const [ts, other] = [...host.querySelectorAll('pre.kn-code code')];
    expect(ts.querySelector('span.hljs-keyword')?.textContent).toBe('const');
    expect([...ts.querySelectorAll('*')].every((el) => el.tagName === 'SPAN' && /^hljs-/.test(el.className))).toBe(true);
    expect(other.textContent).toBe('<b>x</b>');
    expect(other.querySelector('b')).toBeNull();
    expect(needsHighlighter('```ts\nx\n```')).toBe(true);
    expect(needsHighlighter('```mermaid\ngraph TD\n```')).toBe(false);
    expect(needsHighlighter('plain')).toBe(false);
  });

  test('external links open without a referrer; relative and unknown links are shown unavailable', () => {
    const host = render('[site](https://example.com/x) [mail](mailto:a@example.com) [rel](other-note.md) [api](/api/tasks) [h](#Restore the db)');
    const links = [...host.querySelectorAll('a')];
    expect(links.map((a) => [a.getAttribute('href'), a.getAttribute('rel'), a.getAttribute('referrerpolicy'), a.getAttribute('target')])).toEqual([
      ['https://example.com/x', 'noopener noreferrer', 'no-referrer', '_blank'],
      ['mailto:a@example.com', 'noopener noreferrer', 'no-referrer', '_blank'],
    ]);
    const unavailable = [...host.querySelectorAll('.kn-link-unavailable')];
    expect(unavailable.map((s) => [s.textContent, s.getAttribute('title')])).toEqual([
      ['rel', 'Not available to you, or not found'], ['api', 'Not available to you, or not found'],
    ]);
    expect(render('[h](#Restore%20the%20db)').querySelector('a')?.getAttribute('href')).toBe('#kn-h-restore-the-db');
  });

  test('external images are never fetched (Q7 A): a link that says it is an image; others are not shown', () => {
    const host = render('![chart](https://example.com/c.png) ![local](attachments/x.png) ![](data:image/png;base64,AAAA)');
    expect(host.querySelectorAll('img')).toHaveLength(0);
    const link = host.querySelector('a.kn-image-link');
    expect(link?.textContent).toBe('Image: chart');
    expect(link?.getAttribute('href')).toBe('https://example.com/c.png');
    expect([...host.querySelectorAll('.kn-image-unavailable')].map((s) => s.textContent)).toEqual([
      'Image (not shown here): local', 'Image (not shown here): image',
    ]);
    expect(host.innerHTML).not.toMatch(/\ssrc=/);
  });

  test('raw HTML images and media are removed, so nothing is fetched', () => {
    const host = render('<img src="https://tracker.example/p.gif"> <picture><source srcset="x.png"></picture> <video src="v.mp4"></video> <audio src="a.mp3"></audio> <link rel="stylesheet" href="x.css">');
    expect(host.querySelectorAll('img, picture, source, video, audio, link')).toHaveLength(0);
    expect(host.innerHTML).not.toMatch(/src|href/);
  });

  test('slugs are lower-case, accent-free and never empty', () => {
    expect(slugOf('Zażółć Gęślą!')).toBe('zazołc-gesla');
    expect(slugOf('***')).toBe('section');
  });
});

/**
 * Review round 1, B2: anchors in any language. The ids a note makes for its
 * headings and footnotes survive the sanitiser, a link or an address finds them
 * as written or percent-decoded, and a malformed escape never throws.
 */
describe('in-note anchors in any language (B2)', () => {
  const NOTE = [
    '# Główne kroki', '', 'See[^źródło] and [the last part](#Wyłączenie) and [broken](#%E0%A4%A).', '',
    '## Wyłączenie', '', 'one', '', '## \u{1F680} Launch \u{1F680}', '', '## \u{1F389}', '', '## Wyłączenie', '', 'two', '',
    '[^źródło]: A footnote whose label is not ASCII.',
  ].join('\n');

  test('non-ASCII, emoji and duplicate headings and a non-ASCII footnote keep their ids through the sanitiser', () => {
    const out = renderKnowledgeMarkdown(NOTE);
    expect(out.headings.map((h) => h.id)).toEqual([
      'kn-h-głowne-kroki', 'kn-h-wyłaczenie', 'kn-h-launch', 'kn-h-section', 'kn-h-wyłaczenie-2',
    ]);
    const host = dom(out.html);
    expect([...host.querySelectorAll('.kn-h')].map((h) => h.id)).toEqual(out.headings.map((h) => h.id));
    const ref = host.querySelector('sup a')!;
    expect(ref.getAttribute('href')).toBe('#kn-fn-%C5%BAr%C3%B3d%C5%82o');
    expect(ref.id).toBe('kn-fn-ref-%C5%BAr%C3%B3d%C5%82o');
    expect(host.querySelector('.kn-footnotes li')?.id).toBe('kn-fn-%C5%BAr%C3%B3d%C5%82o');
    const [, last, broken] = [...host.querySelectorAll('p a')];
    expect(last.getAttribute('href')).toBe('#kn-h-wyłaczenie');
    expect(broken.getAttribute('href')).toBe('#kn-h-e0-a4-a');
  });

  test('every in-note link finds its target by id, as written or percent-decoded; a malformed escape finds nothing and never throws', () => {
    const host = dom(renderKnowledgeMarkdown(NOTE).html);
    document.body.appendChild(host);
    try {
      expect(findAnchorTarget(host, '#kn-h-wyłaczenie')?.textContent).toBe('Wyłączenie');
      expect(findAnchorTarget(host, '#kn-h-wy%C5%82aczenie')?.textContent).toBe('Wyłączenie');
      expect(findAnchorTarget(host, '#kn-h-wy%C5%82aczenie-2')?.textContent).toBe('Wyłączenie');
      expect(findAnchorTarget(host, '#kn-h-launch')?.tagName).toBe('H2');
      expect(findAnchorTarget(host, '#kn-fn-%C5%BAr%C3%B3d%C5%82o')?.tagName).toBe('LI');
      expect(findAnchorTarget(host, '#kn-fn-ref-%C5%BAr%C3%B3d%C5%82o')?.tagName).toBe('A');
      for (const a of host.querySelectorAll('a[href^="#kn-fn"]')) expect(findAnchorTarget(host, a.getAttribute('href')!), a.getAttribute('href')!).not.toBeNull();
      expect(() => anchorIdsOf('#kn-h-%E0%A4%A')).not.toThrow();
      expect(anchorIdsOf('#kn-h-%E0%A4%A')).toEqual(['kn-h-%E0%A4%A']);
      expect(findAnchorTarget(host, '#kn-h-%E0%A4%A')).toBeNull();
      expect(findAnchorTarget(host, '#%E0%A4%A')).toBeNull();
      // Only the reader's own namespace: a fragment naming the page's ids finds nothing.
      const own = document.createElement('div');
      own.id = 'root';
      document.body.appendChild(own);
      expect(findAnchorTarget(document.body, '#root')).toBeNull();
      own.remove();
    } finally {
      host.remove();
    }
  });

  test('the same note open twice (page and side panel): each finds its own copy', () => {
    const one = dom(renderKnowledgeMarkdown(NOTE).html);
    const two = dom(renderKnowledgeMarkdown(NOTE).html);
    document.body.append(one, two);
    try {
      expect(one.contains(findAnchorTarget(one, '#kn-h-launch'))).toBe(true);
      expect(two.contains(findAnchorTarget(two, '#kn-h-launch'))).toBe(true);
    } finally {
      one.remove(); two.remove();
    }
  });

  test('the id rule keeps the kn- namespace: no other id, and nothing outside letters, digits and escapes', () => {
    for (const id of ['kn-h-wyłaczenie', 'kn-fn-%C5%BA', 'kn-h-é-2', "kn-fn-a'b(c)"]) expect(KNOWLEDGE_ANCHOR_ID.test(id), id).toBe(true);
    for (const id of ['root', 'kn-', 'h-kn-x', 'kn-a b', 'kn-a"b', 'kn-a<b', 'kn-a/b', 'kn-\u{1F680}']) expect(KNOWLEDGE_ANCHOR_ID.test(id), id).toBe(false);
    const host = dom(sanitizeKnowledgeHtml('<span id="root">a</span><span id="kn-a b">b</span><span id="kn-ok-ł">c</span><span id="xkn-1">d</span>'));
    expect([...host.querySelectorAll('span')].map((x) => x.getAttribute('id'))).toEqual([null, null, 'kn-ok-ł', null]);
  });
});

/**
 * Review round 1, surviving mutants m1 and m3: raw HTML links get the same
 * link rules as Markdown links.
 */
describe('raw HTML links (m1, m3)', () => {
  test('an external raw link is forced to open without opener or referrer, whatever rel and target it wrote', () => {
    const a = dom(sanitizeKnowledgeHtml('<a href="https://example.com/x" rel="opener" target="_self" referrerpolicy="unsafe-url">x</a>')).querySelector('a')!;
    expect([a.getAttribute('rel'), a.getAttribute('referrerpolicy'), a.getAttribute('target')]).toEqual(['noopener noreferrer', 'no-referrer', '_blank']);
  });

  test('a raw link to anything but http(s), mailto or an in-note anchor loses its href', () => {
    const links = [...dom(sanitizeKnowledgeHtml('<a href="/api/tasks">a</a><a href="tel:+100">b</a><a href="other-note.md">c</a><a href="ftp://files.example/f">d</a><a href="https://ok.example/">e</a>')).querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([null, null, null, null, 'https://ok.example/']);
  });

  test('an in-page raw link loses target, rel and referrerpolicy, so it can never aim at another browsing context', () => {
    const a = dom(sanitizeKnowledgeHtml('<a href="#kn-h-x" target="_top" rel="opener" referrerpolicy="unsafe-url">x</a>')).querySelector('a')!;
    expect(a.getAttribute('href')).toBe('#kn-h-x');
    expect([a.getAttribute('target'), a.getAttribute('rel'), a.getAttribute('referrerpolicy')]).toEqual([null, null, null]);
  });
});

describe('diagram pre-check (design §6.1 control 3)', () => {
  test('a Mermaid block becomes a placeholder that keeps its code', () => {
    const out = renderKnowledgeMarkdown('```mermaid\ngraph TD\n  A-->B\n```');
    expect(out.diagrams).toEqual(['graph TD\n  A-->B']);
    const host = dom(out.html);
    expect(host.querySelector('[data-kn-diagram="0"] pre code')?.textContent).toBe('graph TD\n  A-->B');
  });

  test('a diagram keeps its source as text in the placeholder, whatever markup it holds', () => {
    const source = 'graph TD\n  A["<b>bold</b> <i>x</i>"]-->B';
    const code = dom(renderKnowledgeMarkdown('```mermaid\n' + source + '\n```').html).querySelector('[data-kn-diagram="0"] pre code')!;
    expect(code.textContent).toBe(source);
    expect(code.querySelectorAll('*')).toHaveLength(0);
  });

  test('an over-size diagram is not sent to the frame and is shown as code', () => {
    const big = `graph TD\n${'  A-->B\n'.repeat(Math.ceil(DIAGRAM_MAX_CHARS / 8))}`;
    expect(big.length).toBeGreaterThan(DIAGRAM_MAX_CHARS);
    const out = renderKnowledgeMarkdown('```mermaid\n' + big + '\n```');
    expect(out.diagrams).toEqual([]);
    const host = dom(out.html);
    expect(host.querySelector('[data-kn-diagram]')).toBeNull();
    expect(host.querySelector('.kn-diagram--code pre')).not.toBeNull();
    expect(host.querySelector('.kn-diagram-note')?.textContent).toBe('Diagram shown as code: it is too large to draw here.');
  });

  test('at most ten diagrams per note are drawn; the rest stay code', () => {
    const text = Array.from({ length: DIAGRAM_MAX_PER_NOTE + 2 }, (_, i) => '```mermaid\ngraph TD\n  N' + i + '-->M\n```').join('\n\n');
    const out = renderKnowledgeMarkdown(text);
    expect(out.diagrams).toHaveLength(DIAGRAM_MAX_PER_NOTE);
    const host = dom(out.html);
    expect(host.querySelectorAll('[data-kn-diagram]')).toHaveLength(DIAGRAM_MAX_PER_NOTE);
    expect(host.querySelectorAll('.kn-diagram--code')).toHaveLength(2);
  });
});

/**
 * XSS corpus: OWASP filter-evasion payloads in note text. After the renderer
 * and its sanitiser, no script element, no event handler, no `javascript:`
 * (or other non-allowed) URL, no style, no form, no frame, and no id or class
 * outside the reader's namespace may remain.
 */
const OWASP_PAYLOADS = [
  '<script>alert(1)</script>',
  '<SCRIPT SRC=https://xss.example/xss.js></SCRIPT>',
  '<IMG SRC="javascript:alert(\'XSS\');">',
  '<IMG SRC=javascript:alert(&quot;XSS&quot;)>',
  '<IMG """><SCRIPT>alert("XSS")</SCRIPT>">',
  '<IMG SRC=# onmouseover="alert(\'xxs\')">',
  '<img src=x onerror="&#0000106&#0000097&#0000118&#0000097&#0000115&#0000099&#0000114&#0000105&#0000112&#0000116&#0000058alert(1)">',
  '<a href="jav&#x09;ascript:alert(1)">tab</a>',
  '<a href=" &#14;  javascript:alert(1)">space</a>',
  '<a href="JaVaScRiPt:alert(1)">case</a>',
  '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">data</a>',
  '<a href="vbscript:msgbox(1)">vb</a>',
  '<svg onload=alert(1)>',
  '<svg><script>alert(1)</script></svg>',
  '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
  '<BODY ONLOAD=alert(\'XSS\')>',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<object data="javascript:alert(1)"></object>',
  '<embed src="javascript:alert(1)">',
  '<form action="javascript:alert(1)"><button>go</button></form>',
  '<input type="text" value="x" onfocus="alert(1)" autofocus>',
  '<div style="background:url(javascript:alert(1))">style</div>',
  '<details open ontoggle=alert(1)>',
  '<a href="#" onclick="alert(1)">click</a>',
  '<div id="root" class="modal-overlay">clobber</div>',
  '<base href="https://evil.example/">',
  '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
  '<style>body{display:none}</style>',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  '[x](javascript:alert(1))',
  '[x](JAVASCRIPT:alert(1))',
  '[x](  javascript:alert(1))',
  '[x](data:text/html,<script>alert(1)</script>)',
  '![x](javascript:alert(1))',
  '[x]: javascript:alert(1)\n\n[click][x]',
  '<a href="https://ok.example" onmouseover="alert(1)">ok</a>',
];

function assertInert(host: HTMLElement): void {
  expect(host.querySelectorAll('script, style, iframe, object, embed, form, button, base, meta, link, svg, math, img, noscript, body')).toHaveLength(0);
  for (const element of host.querySelectorAll('*')) {
    for (const attribute of element.getAttributeNames()) {
      expect(attribute.startsWith('on'), `${element.tagName} ${attribute}`).toBe(false);
      expect(attribute).not.toBe('style');
    }
    const href = element.getAttribute('href');
    if (href !== null) expect(href).toMatch(/^(?:https?:|mailto:|#)/i);
    if (element.id) expect(element.id).toMatch(/^kn-/);
    for (const name of element.classList) expect(name).toMatch(/^(?:kn-|hljs)/);
    if (element.tagName === 'INPUT') {
      expect((element as HTMLInputElement).type).toBe('checkbox');
      expect((element as HTMLInputElement).disabled).toBe(true);
    }
  }
  for (const element of host.querySelectorAll('*')) {
    for (const attribute of element.getAttributeNames()) expect(element.getAttribute(attribute)!.toLowerCase()).not.toContain('javascript:');
  }
}

describe('sanitisation (no script execution, no javascript: links)', () => {
  test.each(OWASP_PAYLOADS)('payload is inert after rendering: %s', (payload) => {
    assertInert(render(payload));
    assertInert(render(`> [!note] ${payload}\n> ${payload}`));
    assertInert(render(`# ${payload}\n\n| ${payload} |\n|---|\n| x |\n\nfoot[^1]\n\n[^1]: ${payload}`));
  });

  test('the sanitiser is the last pass: a javascript: link written by an extension is still dead', () => {
    const host = dom(sanitizeKnowledgeHtml('<a href="javascript:alert(1)" class="kn-x" rel="x">x</a><span data-kn-diagram="0" data-other="1">y</span>'));
    expect(host.querySelector('a')?.getAttribute('href')).toBeNull();
    expect(host.querySelector('span')?.getAttribute('data-kn-diagram')).toBe('0');
    expect(host.querySelector('span')?.getAttribute('data-other')).toBeNull();
  });

  test('the board-wide Markdown sink keeps its own behaviour (separate sanitiser instance)', async () => {
    const { sanitizeRenderedHtml } = await import('../../../utils/renderMarkdown');
    render('<a href="https://example.com">warm the knowledge instance</a>');
    expect(dom(sanitizeRenderedHtml('<a href="/tasks/1" class="link">t</a>')).querySelector('a')?.getAttribute('class')).toBe('link');
  });

  test('V-23: drops form, action, non-checkbox controls, dialog, and style attributes', () => {
    const hostile = [
      '<form action="https://evil.example/post"><input type="password"><select><option>x</option></select>',
      '<textarea>s</textarea><button type="submit">Go</button></form>',
      '<dialog open style="position:fixed">Modal</dialog>',
      '<a href="https://example.com" action="https://evil.example" formaction="https://evil.example" style="color:red">ok</a>',
    ].join('');
    const host = render(hostile);
    assertInert(host);
    expect(host.querySelector('form, button, select, textarea, dialog, input:not([type="checkbox"])')).toBeNull();
    const link = host.querySelector('a');
    expect(link?.getAttribute('action')).toBeNull();
    expect(link?.getAttribute('formaction')).toBeNull();
    expect(link?.getAttribute('style')).toBeNull();
  });
});

/**
 * LINK BROWSING (card dc72ced5, knowledge views design v5 §5, slice S2): the link rewrite runs inside marked, BEFORE
 * the sanitiser, from the targets the links pages released (by the exact `raw`); the sanitiser keeps a reader
 * href only when this render's rewrite made it, so a note can never write its own reader link or mark one.
 */
describe('link browsing: the wikilink rewrite (S2)', () => {
  const READER = '/knowledge/read?s=s1&h=kh.target';
  const released = new Map<string, string>([['roadmap|the plan', READER], ['javascript:alert(1)', '/knowledge/read?s=s1&h=kh.odd'], ['Later#Part two', '/knowledge/read?s=s1&h=kh.later']]);
  const wikilinks = { hrefFor: (raw: string) => released.get(raw) ?? null };
  const renderLinks = (text: string) => {
    const out = renderKnowledgeMarkdown(text, null, { wikilinks });
    return { host: dom(out.html), out };
  };

  test('a released wikilink becomes a reader link with its alias as text; anything else is grey text that says why', () => {
    const { host, out } = renderLinks('See [[roadmap|the plan]], [[roadmap]] and [[nowhere]].');
    expect([...host.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.hasAttribute('data-kn-link'), a.className])).toEqual([
      ['the plan', READER, true, 'kn-wikilink'],
    ]);
    // Only the exact released spelling opens: the renderer never resolves a name, so [[roadmap]] stays grey.
    expect([...host.querySelectorAll('.kn-link-unavailable')].map((s) => [s.tagName, s.textContent, s.getAttribute('title')])).toEqual([
      ['SPAN', 'roadmap', 'Not available to you, or not found'], ['SPAN', 'nowhere', 'Not available to you, or not found'],
    ]);
    expect(out.unresolvedLinks).toBe(2);
  });

  test('a javascript: raw stays dead: it opens the reader page the source released, never a javascript: URL', () => {
    const { host } = renderLinks('[[javascript:alert(1)]] and [[javascript:alert(2)]]');
    const links = [...host.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/knowledge/read?s=s1&h=kh.odd']);
    expect(host.querySelector('[href^="javascript"]')).toBeNull();
    expect(host.querySelector('.kn-link-unavailable')?.textContent).toBe('javascript:alert(2)');
  });

  test('a heading link opens the target at its heading; code keeps its brackets; a vault image is not shown (before K3)', () => {
    const { host } = renderLinks('[[Later#Part two]] `[[roadmap|the plan]]`\n\n```\n[[roadmap|the plan]]\n```\n\n![[pic.png|200]]');
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/knowledge/read?s=s1&h=kh.later#kn-h-part-two');
    expect(host.querySelector('a')?.textContent).toBe('Later › Part two');
    expect([...host.querySelectorAll('code')].map((c) => c.textContent?.trim())).toEqual(['[[roadmap|the plan]]', '[[roadmap|the plan]]']);
    expect(host.querySelector('.kn-image-unavailable')?.textContent).toBe('Image (not shown here): pic.png');
    expect(host.querySelector('img')).toBeNull();
  });

  test("a wikilink's text is shown as text, whatever markup it holds", () => {
    const { host } = renderLinks('[[roadmap|<b>x</b><img src=x onerror=alert(1)>]] and [[x|<b>y</b><img src=x onerror=alert(1)>]]');
    expect(host.querySelectorAll('b, img')).toHaveLength(0);
    expect([...host.querySelectorAll('.kn-link-unavailable')].map((s) => s.textContent)).toEqual([
      '<b>x</b><img src=x onerror=alert(1)>', '<b>y</b><img src=x onerror=alert(1)>',
    ]);
    // A heading with a wikilink lists its text in the table of contents, never the rewrite's tags.
    expect(renderKnowledgeMarkdown('# See [[roadmap|the plan]] &lt;b&gt;', null, { wikilinks }).headings[0].text).toBe('See the plan <b>');
    expect(wikilinkText('a|b')).toBe('b');
  });

  test('a vault image name is shown as text, whatever markup it holds', () => {
    const { host } = renderLinks('![[<b>x</b><img src=x onerror=alert(1)>.png]]');
    expect(host.querySelectorAll('b, img')).toHaveLength(0);
    expect(host.querySelector('.kn-image-unavailable')?.textContent).toBe('Image (not shown here): <b>x</b><img src=x onerror=alert(1)>.png');
    expect(wikilinkText('a#h')).toBe('a › h');
    expect(wikilinkText('#h')).toBe('h');
  });

  test('the rewrite runs before the sanitiser: a note cannot write its own reader link or mark an anchor as released', () => {
    const forged = `<a href="${READER}" data-kn-link="">forged</a> <a href="/knowledge/read?s=s1&h=kh.other" data-kn-link>other</a> <span data-kn-link="">s</span>`;
    const { host } = renderLinks(`${forged}\n\n[[roadmap|the plan]]`);
    const anchors = [...host.querySelectorAll('a')];
    // Raw HTML with a reader href the rewrite did not make loses its href and marker; the marker on any other
    // element is dropped. The one released link keeps both. (The same href written by hand to a target the
    // source released is the same link and is kept.)
    expect(anchors.map((a) => [a.textContent, a.getAttribute('href'), a.hasAttribute('data-kn-link')])).toEqual([
      ['forged', READER, true], ['other', null, false], ['the plan', READER, true],
    ]);
    expect(host.querySelector('span[data-kn-link]')).toBeNull();
    // Without wikilinks (the side panel), the brackets stay as written and no reader link is ever kept.
    const plain = dom(renderKnowledgeMarkdown(`${forged}\n\n[[roadmap|the plan]]`, null).html);
    expect([...plain.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([null, null]);
    expect(plain.textContent).toContain('[[roadmap|the plan]]');
    expect(plain.querySelector('[data-kn-link]')).toBeNull();
  });

  test('renders sha256:<hex> document links as resolve buttons and strips invalid button markup', () => {
    const hex = 'aB'.repeat(32);
    const rendered = renderKnowledgeMarkdown(
      `[Download PDF](sha256:${hex}) <button type="button" onclick="alert(1)" data-kn-doc-sha="nothex">bad</button> <button type="submit" data-kn-doc-sha="${'c'.repeat(64)}">bad2</button>`,
      null,
    );
    const host = dom(rendered.html);
    const buttons = [...host.querySelectorAll('button')];
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toBe('Download PDF');
    expect(buttons[0].getAttribute('type')).toBe('button');
    expect(buttons[0].getAttribute('class')).toBe('kn-doc-sha-link');
    expect(buttons[0].getAttribute('data-kn-doc-sha')).toBe(hex.toLowerCase());
    expect(buttons[0].hasAttribute('onclick')).toBe(false);
  });

  test('E1539: rb:link/* governed note links resolve through wikilinks, strip id| prefix, unescape E1471 #3 brackets, handle fragments, and keep DOMPurify XSS/zero-leakage guarantees', () => {
    const ID_WG = '0123456789abcdef0123456789abcdef';
    const ID_ESC = 'abcdef0123456789abcdef0123456789';
    const ID_FRAG = '11112222333344445555666677778888';
    const ID_MISS = '99998888777766665555444433332222';
    const H_WG = '/knowledge/read?s=s1&h=kh.wg';
    const H_ESC = '/knowledge/read?s=s1&h=kh.esc';
    const H_FRAG = '/knowledge/read?s=s1&h=kh.frag';
    const rbMap = new Map<string, string>([
      ['20260710T205230--c4c4f3c1|Aga Persistent WireGuard Access Implementation', H_WG],
      ['20260710T205500--d4d4e4e4|Aga [WireGuard] Setup', H_ESC],
      ['Plain Note', H_FRAG],
    ]);
    const rbLinks = { hrefFor: (raw: string) => rbMap.get(raw) ?? null };

    const md = [
      `See [20260710T205230--c4c4f3c1|Aga Persistent WireGuard Access Implementation](rb:link/${ID_WG}),`,
      `[20260710T205500--d4d4e4e4|Aga \\[WireGuard\\] Setup](rb:link/${ID_ESC}),`,
      `[Plain Note](rb:link/${ID_FRAG}#Part%20two),`,
      `[20260710T205900--f1f1f1f1|Missing Secret Note](rb:link/${ID_MISS}),`,
      `[20260710T205901--f2f2f2f2|<b>XSS</b><img src=x onerror=alert(1)>](rb:link/${ID_MISS}),`,
      `[Bad](javascript:alert(1)) and <a href="rb:link/${ID_WG}" data-kn-link="">forged-rb</a>.`,
    ].join('\n');

    const res = renderKnowledgeMarkdown(md, null, { wikilinks: rbLinks });
    const host = dom(res.html);

    expect([...host.querySelectorAll('a')].map((a) => [
      a.textContent,
      a.getAttribute('href'),
      a.hasAttribute('data-kn-link'),
      a.className,
    ])).toEqual([
      ['Aga Persistent WireGuard Access Implementation', H_WG, true, 'kn-wikilink'],
      ['Aga [WireGuard] Setup', H_ESC, true, 'kn-wikilink'],
      ['Plain Note', `${H_FRAG}#kn-h-part-two`, true, 'kn-wikilink'],
      ['forged-rb', null, false, ''],
    ]);

    expect([...host.querySelectorAll('.kn-wikilink-unavailable')].map((s) => [s.tagName, s.textContent, s.getAttribute('title')])).toEqual([
      ['SPAN', 'Missing Secret Note', 'Not available to you, or not found'],
      ['SPAN', '<b>XSS</b><img src=x onerror=alert(1)>', 'Not available to you, or not found'],
    ]);
    expect(res.unresolvedLinks).toBe(2);
    expect(host.querySelector('b, img')).toBeNull();
    expect(host.querySelector('[href^="javascript"]')).toBeNull();

    // Without wikilinks (side panel): strips id| prefix cleanly into grey span with unresolvedLinks === 0 and zero reader links
    const side = renderKnowledgeMarkdown(`[20260710T205230--c4c4f3c1|Aga Persistent WireGuard Access Implementation](rb:link/${ID_WG})`, null);
    const sideHost = dom(side.html);
    expect(side.unresolvedLinks).toBe(0);
    expect(sideHost.querySelectorAll('a')).toHaveLength(0);
    const unavailable = sideHost.querySelector('.kn-link-unavailable')!;
    expect(unavailable.tagName).toBe('SPAN');
    expect(unavailable.className).toBe('kn-link-unavailable');
    expect(unavailable.textContent).toBe('Aga Persistent WireGuard Access Implementation');
  });
});

describe('heading plain text sanitization', () => {
  test('strips renderer markup cleanly when heading contains angle brackets', () => {
    const out = renderKnowledgeMarkdown('# <sc<script>ript>alert(1)</sc</script>ript> [Link](https://example.com)');
    expect(out.headings).toHaveLength(1);
    expect(out.headings[0].text).toBe('ript>alert(1)ript> Link');
    expect(out.headings[0].text).not.toMatch(/<[^>]*>/);
  });
});
