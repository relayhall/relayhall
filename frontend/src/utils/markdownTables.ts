// Markdown tables (E1185, owner ruling E1196): every table the shared Markdown
// renderers emit is wrapped in THE scroll-table frame (components/ui/
// ScrollTable), as HTML. The wrap runs on the marked output BEFORE the
// sanitizer (renderMarkdown.ts / renderTaskMarkdown.ts): nothing may transform
// the HTML after the sanitizer, and the frame uses only elements and
// attributes the sanitizer keeps (div, button, class, type, role, tabindex,
// aria-label, data-*). MarkdownHtml wires the Expand control.
import {
  SCROLL_TABLE_CLASS, SCROLL_TABLE_DEFAULT_LABEL, SCROLL_TABLE_EXPAND_ATTR, SCROLL_TABLE_EXPAND_CLASS, SCROLL_TABLE_EXPAND_LABEL,
  SCROLL_TABLE_TOOLBAR_CLASS, SCROLL_TABLE_VIEWPORT_CLASS,
} from '../components/ui/scrollTableFrame';

const TABLE_OPEN_RE = /<table(\s[^>]*)?>/gi;
const TABLE_CLOSE_RE = /<\/table\s*>/gi;

const FRAME_CLOSE = '</div></div>';
/** Internal per-render nonce attribute stripped by the board sanitizer. */
export const SCROLL_TABLE_EXPAND_TOKEN_ATTR = 'data-scroll-table-expand-token';

function frameOpen(expandToken?: string): string {
  const tokenAttr = expandToken ? ` ${SCROLL_TABLE_EXPAND_TOKEN_ATTR}="${expandToken}"` : '';
  return `<div class="${SCROLL_TABLE_CLASS}">`
    + `<div class="${SCROLL_TABLE_TOOLBAR_CLASS}">`
    + `<button type="button" class="${SCROLL_TABLE_EXPAND_CLASS}" ${SCROLL_TABLE_EXPAND_ATTR}=""${tokenAttr}>${SCROLL_TABLE_EXPAND_LABEL}</button>`
    + '</div>'
    + `<div class="${SCROLL_TABLE_VIEWPORT_CLASS}" role="region" tabindex="0" aria-label="${SCROLL_TABLE_DEFAULT_LABEL}">`;
}

/**
 * Wraps each `<table>` of rendered Markdown in the scroll-table frame.
 * Unbalanced markup (raw HTML in the source) is left for the sanitizer to
 * repair; the wrap only adds whole elements around each table, never inside a cell.
 */
export function wrapMarkdownTables(html: string, expandToken?: string): string {
  if (!html || !/<table[\s>]/i.test(html)) return html;
  const open = frameOpen(expandToken);
  return html
    .replace(TABLE_OPEN_RE, (match) => `${open}${match}`)
    .replace(TABLE_CLOSE_RE, (match) => `${match}${FRAME_CLOSE}`);
}
