// The ONE scroll-table frame (E1185, owner ruling E1196): class names and the
// Expand control, shared by the React component (ScrollTable.tsx) and by the
// Markdown renderers, which emit the same frame as HTML before the sanitizer
// (utils/markdownTables.ts). Styles: ScrollTable.css.

export const SCROLL_TABLE_CLASS = 'scroll-table';
export const SCROLL_TABLE_TOOLBAR_CLASS = 'scroll-table-toolbar';
export const SCROLL_TABLE_EXPAND_CLASS = 'scroll-table-expand';
export const SCROLL_TABLE_VIEWPORT_CLASS = 'scroll-table-viewport';
/** Marks the Expand control in HTML frames, where click delegation (MarkdownHtml) wires it. */
export const SCROLL_TABLE_EXPAND_ATTR = 'data-scroll-table-expand';
export const SCROLL_TABLE_EXPAND_LABEL = 'Expand table';
export const SCROLL_TABLE_DEFAULT_LABEL = 'Table, scrolls sideways when wide';
// Sessions table design (card 3e6f46b8): opt-in pinned leading columns and a
// height-bounded inline frame. Written on the frame AND on the host that
// carries the one live table (the host moves into the full-screen dialog).
/** How many leading columns stay pinned while the table scrolls sideways (1 or 2). */
export const SCROLL_TABLE_STICKY_ATTR = 'data-sticky-columns';
/** The inline frame is bounded in height (from 768 px of frame width), so its header can stick. */
export const SCROLL_TABLE_BOUNDED_ATTR = 'data-bounded';
/** Present while the table is scrolled sideways: the pinned edge shows its rule. */
export const SCROLL_TABLE_SCROLLED_X_ATTR = 'data-scrolled-x';
/** Written by ScrollTable on the current scroller: the first column's width (column 2's pin offset). */
export const SCROLL_TABLE_STICKY_OFFSET_VAR = '--scroll-table-sticky-1';
/** Written on the current scroller: the pinned columns' width and the header's height (scroll padding, C2). */
export const SCROLL_TABLE_PINNED_VAR = '--scroll-table-pinned';
export const SCROLL_TABLE_HEAD_VAR = '--scroll-table-head';
