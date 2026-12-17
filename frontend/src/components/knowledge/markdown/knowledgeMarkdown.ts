/**
 * THE KNOWLEDGE MARKDOWN RENDERER (card d1063d31, knowledge views design v5 §6, slice S3).
 *
 * One shared renderer for the side panel and the full-page reader:
 *
 *   marked (GFM) -> extensions -> DOMPurify (explicit allow-list) -> DOM
 *
 * The extensions run INSIDE marked, before the sanitiser: heading ids, callouts
 * (`> [!note]`), footnotes (marked-footnote), read-only task lists, code
 * highlighting (highlight.js, loaded lazily), Mermaid placeholders and the link
 * rewrite. NOTHING RUNS AFTER THE SANITISER on this markup: the sanitiser is
 * the last pass over source-authored bytes, and its hooks are part of it.
 *
 * Source text is data. The sanitiser keeps an explicit list of formatting tags
 * and attributes and nothing else: no script, no event handler, no `style`,
 * no form control except a disabled checkbox, no element that fetches (no
 * `img`, media, frame, object or `link`), no URL other than http(s), mailto
 * and an in-page `#` anchor, and no `id` or class outside the reader's own
 * `kn-`/`hljs` namespace (a note cannot restyle or reach the dashboard). An id
 * after `kn-` may hold letters of any script and percent escapes, so headings
 * and footnotes in any language keep their anchors (knowledgeAnchors.ts).
 *
 * External images are NEVER fetched (owner answer Q7 A): an http(s) image is
 * shown as a link that says it is an image, anything else as "Image (not shown
 * here)". Mermaid blocks become placeholders that keep the source as code; the
 * reader draws them through the isolated frame (diagramFrameClient.ts) and
 * shows the code whenever drawing is refused or fails.
 */
import { Marked, type Tokens, type Token } from 'marked';
import markedFootnote from 'marked-footnote';
import DOMPurify from 'dompurify';
import { DIAGRAM_MAX_CHARS, DIAGRAM_MAX_PER_NOTE } from './diagramProtocol';
import { KNOWLEDGE_ANCHOR_ID } from './knowledgeAnchors';

export interface KnowledgeHeading {
  id: string;
  level: number;
  text: string;
}

/** A highlighter: given a registered language and source, highlighted HTML (spans and classes only). */
export interface KnowledgeHighlighter {
  has: (language: string) => boolean;
  highlight: (language: string, source: string) => string;
}

export interface RenderedKnowledge {
  html: string;
  headings: KnowledgeHeading[];
  /** Mermaid sources that passed the pre-check, by placeholder index. */
  diagrams: string[];
  /** Wikilinks rewritten into grey "unavailable" text (only when `wikilinks` was given). */
  unresolvedLinks: number;
}

/**
 * LINK BROWSING (knowledge views design v5 §5, slice S2). The reader passes the
 * targets its `links` pages released, keyed by the wikilink body EXACTLY as the
 * source released it (`raw`): the renderer never resolves a link name itself.
 * `hrefFor` returns the reader page of that target (a path the reader built
 * from a sealed handle), or null.
 */
export interface KnowledgeWikilinks {
  hrefFor: (raw: string) => string | null;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function stripHtmlTags(html: string): string {
  let out = html;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<[^>]*>/g, '');
  } while (out !== prev);
  return out;
}

/** A heading's anchor: `kn-h-` plus a lower-case slug, made unique in the note. */
export function slugOf(text: string): string {
  const slug = text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return slug || 'section';
}

/** The callout families the reader draws; every Obsidian kind maps onto one. */
const CALLOUT_FAMILY: Record<string, string> = {
  note: 'note', info: 'note', abstract: 'note', summary: 'note', tldr: 'note', todo: 'note', example: 'note',
  tip: 'tip', hint: 'tip', important: 'tip', success: 'tip', check: 'tip', done: 'tip',
  question: 'note', help: 'note', faq: 'note',
  warning: 'warning', caution: 'warning', attention: 'warning',
  danger: 'danger', error: 'danger', failure: 'danger', fail: 'danger', missing: 'danger', bug: 'danger',
  quote: 'quote', cite: 'quote',
};
const CALLOUT_RE = /^\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*([^\n]*)(?:\n|$)/;

interface CalloutBlockquote extends Tokens.Blockquote {
  knCallout?: { kind: string; family: string; title: string; fold: '' | '+' | '-' };
}

/** Strip a leading `[!kind] Title` line from a blockquote's first paragraph and mark the token. */
function markCallout(token: CalloutBlockquote): void {
  const paragraph = token.tokens[0];
  if (!paragraph || paragraph.type !== 'paragraph') return;
  const inline = (paragraph as Tokens.Paragraph).tokens;
  const first = inline[0];
  if (!first || first.type !== 'text') return;
  const match = CALLOUT_RE.exec((first as Tokens.Text).text);
  if (!match) return;
  const kind = match[1].toLowerCase();
  token.knCallout = {
    kind,
    family: CALLOUT_FAMILY[kind] ?? 'note',
    title: match[3].trim() || kind.charAt(0).toUpperCase() + kind.slice(1),
    fold: match[2] as '' | '+' | '-',
  };
  const rest = (first as Tokens.Text).text.slice(match[0].length);
  if (rest) {
    (first as Tokens.Text).text = rest;
    (first as Tokens.Text).raw = rest;
    (first as Tokens.Text).tokens = undefined;
  } else {
    inline.shift();
    if (inline[0]?.type === 'br') inline.shift();
  }
  if (inline.length === 0) token.tokens.shift();
}

const EXTERNAL_RE = /^(?:https?:\/\/|mailto:)/i;
const EXTERNAL_LINK_ATTRS = 'rel="noopener noreferrer" referrerpolicy="no-referrer" target="_blank"';
const UNAVAILABLE_TITLE = 'Not available to you, or not found';

/** The sanitiser's explicit allow-list (design §6: html profile plus an explicit allow-list). */
export const KNOWLEDGE_ALLOWED_TAGS: readonly string[] = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em',
  'button', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'input', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 's',
  'section', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'tr', 'u', 'ul',
];
export const KNOWLEDGE_ALLOWED_ATTR: readonly string[] = [
  'href', 'id', 'class', 'title', 'colspan', 'rowspan', 'align', 'type', 'checked', 'disabled', 'start',
  'rel', 'referrerpolicy', 'target', 'open', 'aria-label', 'aria-describedby', 'aria-hidden', 'role', 'data-kn-doc-sha',
  'data-kn-diagram', 'data-kn-link',
];
/** The only link targets a note keeps (enforced on every href in the sanitiser hook). */
const ALLOWED_HREF = /^(?:https?:|mailto:|#)/i;
const OWN_TOKEN = /^(?:kn-[\w-]+|hljs(?:-[\w-]+)?)$/;
/**
 * The reader-page hrefs the link rewrite of THIS render produced (S2). The
 * sanitiser keeps a reader href (and its `data-kn-link` marker) only when it is
 * one of them, so a note cannot write its own link into the reader or mark one
 * of its anchors as a link the source released. Set only for the duration of
 * one synchronous sanitise call.
 */
let rewrittenHrefs: ReadonlySet<string> = new Set();

let purifier: ReturnType<typeof DOMPurify> | null = null;

/** The reader's own DOMPurify instance, so its hooks never touch another sink. */
function knowledgePurifier(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  const instance = DOMPurify(window);
  instance.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName === 'input' && (node as Element).getAttribute?.('type') !== 'checkbox') {
      node.parentNode?.removeChild(node);
    }
    if (data.tagName === 'button') {
      const el = node as Element;
      const sha = el.getAttribute?.('data-kn-doc-sha') ?? '';
      if (el.getAttribute?.('type') !== 'button' || !/^[0-9a-f]{64}$/.test(sha)) {
        node.parentNode?.removeChild(node);
      }
    }
  });
  instance.addHook('afterSanitizeAttributes', (node) => {
    const element = node as Element;
    if (!element.getAttribute) return;
    const id = element.getAttribute('id');
    if (id !== null && !KNOWLEDGE_ANCHOR_ID.test(id)) element.removeAttribute('id');
    const cls = element.getAttribute('class');
    if (cls !== null) {
      const kept = cls.split(/\s+/).filter((name) => OWN_TOKEN.test(name));
      if (kept.length) element.setAttribute('class', kept.join(' '));
      else element.removeAttribute('class');
    }
    const role = element.getAttribute('role');
    if (role !== null && role !== 'note') element.removeAttribute('role');
    if (element.tagName === 'INPUT') element.setAttribute('disabled', '');
    const target = element.getAttribute('href');
    const rewritten = element.tagName === 'A' && target !== null && rewrittenHrefs.has(target);
    if (target !== null && !rewritten && !ALLOWED_HREF.test(target.trim())) element.removeAttribute('href');
    if (!rewritten) element.removeAttribute('data-kn-link');
    if (element.tagName === 'A') {
      const href = element.getAttribute('href') ?? '';
      if (EXTERNAL_RE.test(href)) {
        element.setAttribute('rel', 'noopener noreferrer');
        element.setAttribute('referrerpolicy', 'no-referrer');
        element.setAttribute('target', '_blank');
      } else {
        element.removeAttribute('target');
        element.removeAttribute('rel');
        element.removeAttribute('referrerpolicy');
      }
    }
  });
  purifier = instance;
  return instance;
}

/**
 * The last pass over rendered note markup. Nothing may run after it.
 * `readerHrefs` are the reader-page links this render's link rewrite made
 * (S2); every other href still has to be http(s), mailto or an in-note `#`.
 */
export function sanitizeKnowledgeHtml(html: string, readerHrefs: ReadonlySet<string> = new Set()): string {
  rewrittenHrefs = readerHrefs;
  try {
    return knowledgePurifier().sanitize(html, {
      ALLOWED_TAGS: [...KNOWLEDGE_ALLOWED_TAGS],
      ALLOWED_ATTR: [...KNOWLEDGE_ALLOWED_ATTR],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      KEEP_CONTENT: true,
    }) as string;
  } finally {
    rewrittenHrefs = new Set();
  }
}

/** Unescape `\`, `\[`, and `\]` in Markdown link labels produced by E1471 #3 escaping. */
function unescapeMarkdownLinkLabel(label: string): string {
  return label.replace(/\\([\\\[\]])/g, '$1');
}

function resolveRbLinkHref(
  wikilinks: KnowledgeWikilinks | undefined,
  rawText: string,
): { base: string | null; unescapedRaw: string } {
  const unescapedRaw = unescapeMarkdownLinkLabel(rawText);
  if (!wikilinks) return { base: null, unescapedRaw };
  const candidates = [rawText, rawText.trim(), unescapedRaw, unescapedRaw.trim()];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const resolved = wikilinks.hrefFor(candidate);
    if (resolved !== null) return { base: resolved, unescapedRaw };
  }
  return { base: null, unescapedRaw };
}

/** A wikilink's own text: the alias after `|`, else the name as written (`#heading` shown as " › heading"). */
export function wikilinkText(raw: string): string {
  const pipe = raw.indexOf('|');
  if (pipe >= 0 && raw.slice(pipe + 1).trim()) return raw.slice(pipe + 1).trim();
  const name = (pipe >= 0 ? raw.slice(0, pipe) : raw).trim();
  const hash = name.indexOf('#');
  return hash > 0 ? `${name.slice(0, hash).trim()} › ${name.slice(hash + 1).trim()}` : name.replace(/^#/, '');
}

const VAULT_IMAGE_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i;
/** `[[body]]` or `![[body]]`, the vault's link grammar (no `]` inside, as the source's own scan). */
const WIKILINK_RE = /^(!?)\[\[([^\]]+)\]\]/;

/**
 * Render note Markdown to sanitised HTML, with its headings (for the table of
 * contents) and the Mermaid sources that passed the pre-check. A fresh marked
 * instance per call: extension state (footnotes, heading ids) never leaks
 * between notes or into the board's other Markdown sinks.
 */
export function renderKnowledgeMarkdown(
  text: string,
  highlighter?: KnowledgeHighlighter | null,
  options: { headingOffset?: number; wikilinks?: KnowledgeWikilinks } = {},
): RenderedKnowledge {
  // A host that already has its own headings (the side panel's h2) shifts the note's outline down, so
  // the page keeps one heading order; the class keeps the note's own level for the type scale.
  const offset = Math.max(0, Math.min(5, options.headingOffset ?? 0));
  const headings: KnowledgeHeading[] = [];
  const diagrams: string[] = [];
  const usedIds = new Map<string, number>();
  const readerHrefs = new Set<string>();
  const wikilinks = options.wikilinks;
  let unresolvedLinks = 0;
  let mermaidSeen = 0;
  const uniqueId = (base: string): string => {
    const count = usedIds.get(base) ?? 0;
    usedIds.set(base, count + 1);
    return count === 0 ? `kn-h-${base}` : `kn-h-${base}-${count + 1}`;
  };

  const marked = new Marked({ gfm: true, breaks: true, async: false });
  marked.use(markedFootnote({
    prefixId: 'kn-fn-', description: 'Footnotes', sectionClass: 'kn-footnotes', headingClass: 'kn-sr-only',
  }));
  if (wikilinks) {
    // S2: the link rewrite, INSIDE marked and so BEFORE the sanitiser (design v5 §5, NTH 4). A wikilink whose exact
    // body a links page released becomes a reader link; anything else (a note the reader cannot read, a link to
    // nothing, a page not read yet, a vault image before K3) is plain grey text. Code spans and fences never reach
    // an inline extension, as the source's own scan strips code.
    marked.use({
      extensions: [{
        name: 'knWikilink',
        level: 'inline',
        start(src: string) { const at = src.search(/!?\[\[/); return at < 0 ? undefined : at; },
        tokenizer(src: string) {
          const match = WIKILINK_RE.exec(src);
          if (!match) return undefined;
          return { type: 'knWikilink', raw: match[0], embed: match[1] === '!', body: match[2] };
        },
        renderer(token) {
          const body = String(token.body);
          const name = body.split('|')[0];
          if (token.embed && VAULT_IMAGE_RE.test(name.trim())) {
            return `<span class="kn-image-unavailable">Image (not shown here): ${escapeHtml(name.trim())}</span>`;
          }
          const text = escapeHtml(wikilinkText(body));
          const base = wikilinks.hrefFor(body);
          if (base === null) {
            unresolvedLinks += 1;
            return `<span class="kn-link-unavailable kn-wikilink-unavailable" title="${UNAVAILABLE_TITLE}">${text}</span>`;
          }
          const hash = name.indexOf('#');
          const href = hash >= 0 && name.slice(hash + 1).trim() ? `${base}#kn-h-${slugOf(name.slice(hash + 1).trim())}` : base;
          readerHrefs.add(href);
          return `<a href="${escapeHtml(href)}" class="kn-wikilink" data-kn-link="">${text}</a>`;
        },
      }],
    });
  }
  marked.use({
    walkTokens(token: Token) {
      if (token.type === 'blockquote') markCallout(token as CalloutBlockquote);
    },
    renderer: {
      heading(token: Tokens.Heading) {
        const inner = this.parser.parseInline(token.tokens);
        // The text renderer still runs the link rewrite's own renderer (S2): its tags are the renderer's, never the
        // note's (note text arrives escaped), so they are dropped before the entities are decoded.
        const plain = stripHtmlTags(this.parser.parseInline(token.tokens, this.parser.textRenderer))
          .replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" } as Record<string, string>)[e]);
        const id = uniqueId(slugOf(plain));
        headings.push({ id, level: token.depth, text: plain.trim() });
        const tag = `h${Math.min(6, token.depth + offset)}`;
        return `<${tag} id="${id}" class="kn-h kn-h--${token.depth}">${inner}</${tag}>\n`;
      },
      blockquote(token: Tokens.Blockquote) {
        const body = this.parser.parse(token.tokens);
        const callout = (token as CalloutBlockquote).knCallout;
        if (!callout) return `<blockquote>\n${body}</blockquote>\n`;
        const cls = `kn-callout kn-callout--${callout.family}`;
        const title = escapeHtml(callout.title);
        if (callout.fold) {
          return `<details class="${cls}"${callout.fold === '+' ? ' open' : ''}><summary class="kn-callout-title">${title}</summary><div class="kn-callout-body">${body}</div></details>\n`;
        }
        return `<div class="${cls}" role="note"><p class="kn-callout-title">${title}</p><div class="kn-callout-body">${body}</div></div>\n`;
      },
      code(token: Tokens.Code) {
        const language = (token.lang ?? '').trim().split(/\s+/)[0].toLowerCase();
        const source = token.text;
        if (language === 'mermaid') {
          mermaidSeen += 1;
          const code = `<pre class="kn-code"><code>${escapeHtml(source)}</code></pre>`;
          if (mermaidSeen > DIAGRAM_MAX_PER_NOTE || source.length > DIAGRAM_MAX_CHARS) {
            return `<div class="kn-diagram kn-diagram--code">${code}<p class="kn-diagram-note">Diagram shown as code: it is too large to draw here.</p></div>\n`;
          }
          diagrams.push(source);
          return `<div class="kn-diagram" data-kn-diagram="${diagrams.length - 1}">${code}</div>\n`;
        }
        const highlighted = language && highlighter?.has(language) ? highlighter.highlight(language, source) : null;
        return `<pre class="kn-code"><code class="hljs">${highlighted ?? escapeHtml(source)}</code></pre>\n`;
      },
      link(token: Tokens.Link) {
        const inner = this.parser.parseInline(token.tokens);
        const href = token.href.trim();
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        if (EXTERNAL_RE.test(href)) return `<a href="${escapeHtml(href)}"${title} ${EXTERNAL_LINK_ATTRS}>${inner}</a>`;
        if (href.startsWith('#kn-')) return `<a href="${escapeHtml(href)}"${title}>${inner}</a>`;
        if (href.startsWith('#') && href.length > 1) {
          let target = href.slice(1);
          try { target = decodeURIComponent(target); } catch { /* keep the raw fragment */ }
          return `<a href="#kn-h-${slugOf(target)}"${title}>${inner}</a>`;
        }
        const shaMatch = /^sha256:([0-9a-f]{64})$/i.exec(href);
        if (shaMatch) {
          const shaHex = shaMatch[1].toLowerCase();
          return `<button type="button" class="kn-doc-sha-link" data-kn-doc-sha="${shaHex}"${title}>${inner}</button>`;
        }
        const rbMatch = /^rb:link\/([0-9a-f-]{8,64})(?:#(.+))?$/i.exec(href);
        if (rbMatch) {
          const { base, unescapedRaw } = resolveRbLinkHref(wikilinks, token.text);
          const displayText = escapeHtml(wikilinkText(unescapedRaw));
          if (!wikilinks) {
            return `<span class="kn-link-unavailable" title="${UNAVAILABLE_TITLE}">${displayText}</span>`;
          }
          if (base === null) {
            unresolvedLinks += 1;
            return `<span class="kn-link-unavailable kn-wikilink-unavailable" title="${UNAVAILABLE_TITLE}">${displayText}</span>`;
          }
          let frag = rbMatch[2] ? rbMatch[2].trim() : '';
          if (frag) {
            try { frag = decodeURIComponent(frag); } catch { /* keep the raw fragment */ }
          } else {
            const rawName = unescapedRaw.split('|')[0];
            const hash = rawName.indexOf('#');
            if (hash >= 0) frag = rawName.slice(hash + 1).trim();
          }
          const finalHref = frag ? `${base}#kn-h-${slugOf(frag)}` : base;
          readerHrefs.add(finalHref);
          return `<a href="${escapeHtml(finalHref)}" class="kn-wikilink" data-kn-link="">${displayText}</a>`;
        }
        return `<span class="kn-link-unavailable" title="${UNAVAILABLE_TITLE}">${inner}</span>`;
      },
      image(token: Tokens.Image) {
        const alt = escapeHtml(token.text || 'image');
        const href = token.href.trim();
        if (/^https?:\/\//i.test(href)) {
          return `<a class="kn-image-link" href="${escapeHtml(href)}" ${EXTERNAL_LINK_ATTRS}>Image: ${alt}</a>`;
        }
        return `<span class="kn-image-unavailable">Image (not shown here): ${alt}</span>`;
      },
      checkbox(token: Tokens.Checkbox) {
        return `<input type="checkbox" disabled${token.checked ? ' checked' : ''} class="kn-task-box"> `;
      },
    },
  });
  const raw = marked.parse(text) as string;
  return { html: sanitizeKnowledgeHtml(raw, readerHrefs), headings, diagrams, unresolvedLinks };
}

/** Whether a note has a fenced code block in a language the highlighter would need. */
export function needsHighlighter(text: string): boolean {
  return /^[ \t]{0,3}(?:```|~~~)[ \t]*(?!mermaid\b)[A-Za-z][\w+#-]*/m.test(text);
}
