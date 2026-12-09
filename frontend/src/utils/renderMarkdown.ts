// Sanitized Markdown rendering (review a2b2f742 F2).
//
// Stored board content is data, never trusted markup: `marked` preserves raw
// HTML verbatim, so every dangerouslySetInnerHTML sink fed from it must pass
// through DOMPurify first or pasted/imported content can execute in every
// reader's dashboard (the auth token is JS-readable). USE_PROFILES html keeps
// ordinary formatting (headings, tables, links, code) while stripping
// scripts, event-handler attributes and javascript:-class URL schemes.
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import {
  SCROLL_TABLE_EXPAND_ATTR, SCROLL_TABLE_EXPAND_CLASS, SCROLL_TABLE_EXPAND_LABEL,
} from '../components/ui/scrollTableFrame';
import { SCROLL_TABLE_EXPAND_TOKEN_ATTR, wrapMarkdownTables } from './markdownTables';

// Form controls, action attributes, dialog overlays, and inline style can spoof
// interactive dashboard UI or exfiltrate values from stored Markdown (V-23).
const BOARD_FORBID_TAGS_COMMON = [
  'form', 'input', 'select', 'textarea', 'option', 'optgroup',
  'fieldset', 'legend', 'label', 'datalist', 'output', 'meter', 'progress',
  'dialog',
];
const BOARD_FORBID_TAGS = [...BOARD_FORBID_TAGS_COMMON, 'button'];
const BOARD_FORBID_ATTR = [
  'style', 'action', 'form', 'formaction', 'formmethod', 'formenctype', 'formtarget', 'formnovalidate',
];
const TRUSTED_EXPAND_BUTTON_ATTRS = new Set([
  'type', 'class', SCROLL_TABLE_EXPAND_ATTR, SCROLL_TABLE_EXPAND_TOKEN_ATTR,
]);

let boardPurifier: ReturnType<typeof DOMPurify> | null = null;
let activeTableExpandToken: string | null = null;

function isTrustedExpandButton(element: Element, token: string | null): boolean {
  if (!token) return false;
  if (element.getAttribute(SCROLL_TABLE_EXPAND_TOKEN_ATTR) !== token) return false;
  if (element.getAttribute('type') !== 'button') return false;
  if (element.getAttribute('class') !== SCROLL_TABLE_EXPAND_CLASS) return false;
  if (element.getAttribute(SCROLL_TABLE_EXPAND_ATTR) !== '') return false;
  if (
    element.childNodes.length !== 1
    || element.firstChild?.nodeType !== 3
    || element.textContent !== SCROLL_TABLE_EXPAND_LABEL
  ) {
    return false;
  }
  return element.getAttributeNames().every((name) => TRUSTED_EXPAND_BUTTON_ATTRS.has(name));
}

function getBoardPurifier(): ReturnType<typeof DOMPurify> {
  if (boardPurifier) return boardPurifier;
  const instance = DOMPurify(window);
  instance.addHook('uponSanitizeElement', (node) => {
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.tagName.toUpperCase() === 'BUTTON' && !isTrustedExpandButton(element, activeTableExpandToken)) {
      element.parentNode?.removeChild(element);
    }
  });
  instance.addHook('afterSanitizeAttributes', (node) => {
    const element = node as Element;
    if (typeof element.removeAttribute === 'function') {
      element.removeAttribute(SCROLL_TABLE_EXPAND_TOKEN_ATTR);
    }
  });
  boardPurifier = instance;
  return instance;
}

function nextTableExpandToken(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * The one sanitization pass every stored-content HTML sink must end with.
 * Exported separately (task da1209f5) so callers that post-process the
 * rendered markup — like TaskDetailModal's file-link rewrite — can run their
 * transforms BEFORE this pass: nothing may run after the sanitizer.
 * data-* attributes survive (DOMPurify default), so data-file-link is kept.
 */
export function sanitizeRenderedHtml(html: string): string {
  return getBoardPurifier().sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: BOARD_FORBID_TAGS,
    FORBID_ATTR: BOARD_FORBID_ATTR,
  }) as string;
}

/**
 * Frames Markdown tables with `<ScrollTable>`-parity controls using an
 * unforgeable per-render token so only our table-expand button survives the
 * hardened board sanitizer (never user-authored `<button>` markup).
 */
export function wrapAndSanitizeMarkdownHtml(html: string): string {
  const token = nextTableExpandToken();
  const framed = wrapMarkdownTables(html, token);
  const previousToken = activeTableExpandToken;
  activeTableExpandToken = token;
  try {
    return getBoardPurifier().sanitize(framed, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: BOARD_FORBID_TAGS_COMMON,
      FORBID_ATTR: BOARD_FORBID_ATTR,
    }) as string;
  } finally {
    activeTableExpandToken = previousToken;
  }
}

export function renderMarkdownSafe(text: string): string {
  marked.setOptions({ breaks: true, gfm: true });
  const html = marked.parse(text) as string;
  // E1185: table frames are added before the sanitizer, never after it.
  return wrapAndSanitizeMarkdownHtml(html);
}
