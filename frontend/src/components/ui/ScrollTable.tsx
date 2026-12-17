import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import {
  SCROLL_TABLE_BOUNDED_ATTR, SCROLL_TABLE_CLASS, SCROLL_TABLE_DEFAULT_LABEL, SCROLL_TABLE_EXPAND_CLASS,
  SCROLL_TABLE_EXPAND_LABEL, SCROLL_TABLE_HEAD_VAR, SCROLL_TABLE_PINNED_VAR, SCROLL_TABLE_SCROLLED_X_ATTR,
  SCROLL_TABLE_STICKY_ATTR, SCROLL_TABLE_STICKY_OFFSET_VAR, SCROLL_TABLE_TOOLBAR_CLASS, SCROLL_TABLE_VIEWPORT_CLASS,
} from './scrollTableFrame';
import './ScrollTable.css';

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** Puts focus back on the control that opened a dialog, once the dialog is gone. */
export function returnFocusTo(trigger: HTMLElement | null): void {
  if (trigger) window.setTimeout(() => { if (trigger.isConnected) trigger.focus(); }, 0);
}

/**
 * The full-screen dialog's keyboard contract, shared by every full-screen view
 * (the table dialog here; the Task page's Details and Work panels, E1198):
 * Escape closes, and Tab / Shift+Tab stay inside the dialog. Install it with
 * `installDialogKeyboard` while the dialog is open.
 *
 * A key pressed inside ANOTHER modal dialog (a confirmation over it) belongs
 * to that dialog: this one leaves it alone. Between the dialogs installed with
 * `installDialogKeyboard` only the topmost answers at all (see there).
 */
export function handleDialogKeydown(event: KeyboardEvent, container: HTMLElement | null, onClose: () => void): void {
  const target = event.target instanceof Element ? event.target : null;
  const owner = target?.closest('[aria-modal="true"]') ?? null;
  if (owner && container && owner !== container) return;
  if (event.key === 'Escape') {
    event.stopPropagation();
    onClose();
    return;
  }
  if (event.key !== 'Tab' || !container) return;
  const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((element) => !element.hasAttribute('disabled') && element.getAttribute('aria-hidden') !== 'true');
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!container.contains(active)) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

/** The dialogs whose keyboard contract is installed, oldest first. */
const OPEN_DIALOGS: object[] = [];

/**
 * Installs the dialog keyboard contract on the document; returns the remover.
 * Tab is trapped in the capture phase, before anything inside can move focus
 * out. Escape is read in the bubble phase, AFTER the focused control: an
 * inner editor that handles Escape itself (cancel an edit, close a menu) and
 * calls preventDefault or stops the event keeps the dialog open.
 */
export function installDialogKeyboard(container: () => HTMLElement | null, onClose: () => void): () => void {
  // The open-dialog stack (V-59 B2): a dialog opened over another (a table
  // opened full screen from a full-screen column) is pushed last, and only
  // the last one answers. So one Escape closes only the topmost dialog even
  // when focus has fallen to the page body and no dialog owns the target.
  const entry = {};
  OPEN_DIALOGS.push(entry);
  const topmost = () => OPEN_DIALOGS[OPEN_DIALOGS.length - 1] === entry;
  const onTab = (event: KeyboardEvent) => {
    if (event.key === 'Tab' && topmost()) handleDialogKeydown(event, container(), onClose);
  };
  const onEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !event.defaultPrevented && topmost()) handleDialogKeydown(event, container(), onClose);
  };
  document.addEventListener('keydown', onTab, true);
  document.addEventListener('keydown', onEscape);
  return () => {
    document.removeEventListener('keydown', onTab, true);
    document.removeEventListener('keydown', onEscape);
    const index = OPEN_DIALOGS.indexOf(entry);
    if (index >= 0) OPEN_DIALOGS.splice(index, 1);
  };
}

export interface TableExpandDialogProps {
  /** The dialog's accessible name and heading. */
  title: string;
  /** The table to show, as React content (ScrollTable). */
  children?: React.ReactNode;
  /** Or an already rendered (sanitized) table node: shown as a deep clone, never re-parsed (Markdown). */
  table?: HTMLTableElement;
  /** Or the node that holds the ONE live table (ScrollTable): moved into the dialog body, never copied. */
  host?: HTMLElement;
  onClose: () => void;
}

/**
 * THE full-screen table view (E1185, owner ruling E1196): labelled modal
 * dialog, focus trapped inside, Escape and the backdrop close it. The caller
 * returns focus to its trigger on close (`returnFocusTo`).
 */
export function TableExpandDialog({ title, children, table, host, onClose }: TableExpandDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    const body = bodyRef.current;
    if (!body || !table) return;
    body.replaceChildren(table.cloneNode(true));
    return () => { body.replaceChildren(); };
  }, [table]);

  // The host leaves with the dialog; its owner (ScrollTable) puts it back.
  useLayoutEffect(() => {
    if (host) bodyRef.current?.appendChild(host);
  }, [host]);

  useEffect(() => { closeRef.current?.focus(); }, []);

  // Read through a ref (V-64 C1): a new onClose never re-installs the
  // contract, so the dialog keeps its place in the open-dialog stack.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => installDialogKeyboard(() => dialogRef.current, () => onCloseRef.current()), []);

  const dialog = (
    <div className="table-expand-dialog-backdrop" onClick={(event) => { event.stopPropagation(); onClose(); }}>
      <div
        ref={dialogRef}
        className="table-expand-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="table-expand-dialog-header">
          <h2 id={titleId} className="table-expand-dialog-title">{title}</h2>
          <button ref={closeRef} type="button" className="table-expand-dialog-close" onClick={onClose} aria-label="Close table">
            <X size={16} aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>
        <div ref={bodyRef} className="table-expand-dialog-body" tabIndex={0} aria-label={`${title}: contents`}>
          {table || host ? null : children}
        </div>
      </div>
    </div>
  );
  return typeof document !== 'undefined' && document.body ? createPortal(dialog, document.body) : dialog;
}

/** The scroll region's name for a captioned table. */
export const scrollTableRegionLabel = (caption: string): string => `${caption} (table)`;

export interface ScrollTableProps {
  /** One <table>. */
  children: React.ReactNode;
  /**
   * Names the table: the expanded dialog's title, and the scroll region's
   * label as "<caption> (table)" so the region never repeats the name of the
   * section it sits in (axe landmark-unique; E1196).
   */
  caption?: string;
  /** The scroll region's accessible label when it should differ from the caption. */
  label?: string;
  /**
   * Pins the first N columns while the table scrolls sideways, inline and in
   * the full-screen view (card 3e6f46b8). Under a 600 px scroller only the
   * first stays pinned. A row-spanning cell is never pinned. Default 0.
   */
  stickyColumns?: 0 | 1 | 2;
  /**
   * Bounds the inline frame's height (from 768 px of frame width) so its
   * header row sticks inline too. Below that the frame stays unbounded (no
   * scroll trap on a phone): the full-screen view is the phone's answer.
   */
  bounded?: boolean;
}

/**
 * Keeps the pinned geometry of a sticky table current on its scroller (the
 * inline viewport, or the dialog body while expanded): column 2's offset, the
 * pinned width and the header height. The last two are the scroller's scroll
 * padding, so a focused cell never lands under the pinned header or columns
 * (Verifier C2). Also marks the host while the table is scrolled sideways.
 */
function trackStickyGeometry(host: HTMLElement, columns: number): () => void {
  const scroller = host.parentElement;
  if (!scroller) return () => {};
  const measure = () => {
    const table = host.querySelector(':scope > table');
    const head = table?.querySelector(':scope > thead');
    const cells = head ? Array.from(head.querySelectorAll<HTMLElement>(':scope > tr:first-child > th, :scope > tr:first-child > td')) : [];
    const first = cells[0];
    let pinned = 0;
    for (const cell of cells.slice(0, columns)) {
      // Pinned sideways = sticky with an inline-start offset (a header cell may stick only upwards).
      const style = window.getComputedStyle(cell);
      if (style.position === 'sticky' && style.left !== 'auto') pinned += cell.getBoundingClientRect().width;
    }
    scroller.style.setProperty(SCROLL_TABLE_STICKY_OFFSET_VAR, `${first ? first.getBoundingClientRect().width : 0}px`);
    scroller.style.setProperty(SCROLL_TABLE_PINNED_VAR, `${pinned}px`);
    scroller.style.setProperty(SCROLL_TABLE_HEAD_VAR, `${head ? head.getBoundingClientRect().height : 0}px`);
  };
  const onScroll = () => {
    if (scroller.scrollLeft > 0) host.setAttribute(SCROLL_TABLE_SCROLLED_X_ATTR, '');
    else host.removeAttribute(SCROLL_TABLE_SCROLLED_X_ATTR);
  };
  // Verifier C2: a control that takes focus under the pinned columns or the
  // pinned header row is scrolled clear of them (the scroll padding alone is
  // not honoured by every browser's focus scrolling).
  const clearOfPins = (target: HTMLElement) => {
    const cell = target.closest('td, th');
    if (!cell) return;
    const frame = scroller.getBoundingClientRect();
    const left = frame.left + scroller.clientLeft;
    const top = frame.top + scroller.clientTop;
    const box = target.getBoundingClientRect();
    const cellStyle = window.getComputedStyle(cell);
    const cellPinned = cellStyle.position === 'sticky' && cellStyle.left !== 'auto';
    const pinned = parseFloat(scroller.style.getPropertyValue(SCROLL_TABLE_PINNED_VAR)) || 0;
    // A full-width detail panel is already aligned with the scrollport.
    const fullWidthDetail = target.closest('[data-scroll-table-full-width]');
    if (!cellPinned && !fullWidthDetail && box.left < left + pinned) scroller.scrollLeft -= left + pinned - box.left + 4;
    const headCell = host.querySelector<HTMLElement>(':scope > table > thead > tr > th');
    const headStyle = headCell ? window.getComputedStyle(headCell) : null;
    const headSticks = Boolean(headStyle && headStyle.position === 'sticky' && headStyle.top !== 'auto');
    const head = parseFloat(scroller.style.getPropertyValue(SCROLL_TABLE_HEAD_VAR)) || 0;
    if (headSticks && !cell.closest('thead') && box.top < top + head) scroller.scrollTop -= top + head - box.top + 4;
  };
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !host.contains(target)) return;
    clearOfPins(target);
    // Again after the browser's own focus scrolling, which may run after this event.
    window.requestAnimationFrame(() => { if (document.activeElement === target) clearOfPins(target); });
  };
  measure();
  onScroll();
  scroller.addEventListener('scroll', onScroll, { passive: true });
  host.addEventListener('focusin', onFocusIn);
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  if (observer) {
    observer.observe(scroller);
    const table = host.querySelector(':scope > table');
    if (table) observer.observe(table);
  }
  return () => {
    scroller.removeEventListener('scroll', onScroll);
    host.removeEventListener('focusin', onFocusIn);
    observer?.disconnect();
    for (const name of [SCROLL_TABLE_STICKY_OFFSET_VAR, SCROLL_TABLE_PINNED_VAR, SCROLL_TABLE_HEAD_VAR]) scroller.style.removeProperty(name);
    host.removeAttribute(SCROLL_TABLE_SCROLLED_X_ATTR);
  };
}

function stickyHeaderHeight(host: HTMLElement): number {
  const headCell = host.querySelector<HTMLElement>(':scope > table > thead > tr > th');
  const headStyle = headCell ? window.getComputedStyle(headCell) : null;
  if (!headStyle || headStyle.position !== 'sticky' || headStyle.top === 'auto') return 0;
  const head = host.querySelector<HTMLElement>(':scope > table > thead');
  return head ? head.getBoundingClientRect().height : 0;
}

/**
 * THE shared table wrapper (E1185, owner ruling E1196). Wraps any <table>: it
 * scrolls sideways inside its own frame instead of squeezing columns, and an
 * "Expand table" control opens it in a full-screen accessible dialog.
 *
 *   <ScrollTable caption="Releases"><table>…</table></ScrollTable>
 *
 * Markdown tables get the same frame as HTML (utils/markdownTables.ts) and the
 * same dialog through MarkdownHtml.
 */
export function ScrollTable({ children, caption, label, stickyColumns = 0, bounded = false }: ScrollTableProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  // V-59 B1: the table is ONE live React subtree, portalled into this host
  // node. Expand moves the host into the dialog and Close moves it back, so
  // the dialog never shows a second copy: ids and label/for pairs inside a
  // table stay unique, a label click focuses the control in the dialog, and
  // row state survives the move. The emptied inline frame is inert meanwhile.
  const [host] = useState(() => document.createElement('div'));
  const savedScroll = useRef<{
    left: number;
    top: number;
    stickyHead: number;
    panes: Array<{ element: HTMLElement; left: number; top: number }>;
  } | null>(null);
  const rememberScroll = useCallback(() => {
    const scroller = host.parentElement;
    const panes = Array.from(host.querySelectorAll<HTMLElement>('[data-scroll-table-preserve-scroll]'));
    if (!scroller || (panes.length === 0 && scroller.scrollLeft === 0 && scroller.scrollTop === 0)) return;
    savedScroll.current = {
      left: scroller.scrollLeft,
      top: scroller.scrollTop,
      stickyHead: stickyHeaderHeight(host),
      panes: panes.map((element) => ({ element, left: element.scrollLeft, top: element.scrollTop })),
    };
  }, [host]);
  useLayoutEffect(() => {
    if (!open) viewportRef.current?.appendChild(host);
    const scroll = savedScroll.current;
    if (scroll && host.parentElement) {
      const targetStickyHead = stickyHeaderHeight(host);
      host.parentElement.scrollLeft = scroll.left;
      host.parentElement.scrollTop = scroll.top > 0
        ? Math.max(0, scroll.top + scroll.stickyHead - targetStickyHead)
        : 0;
      for (const { element, left, top } of scroll.panes) {
        if (host.contains(element)) {
          element.scrollLeft = left;
          element.scrollTop = top;
        }
      }
      savedScroll.current = null;
    }
    const frame = frameRef.current;
    if (!frame) return;
    if (open) frame.setAttribute('inert', '');
    else frame.removeAttribute('inert');
  }, [open, host]);
  // The pinned columns ride on the host, so they hold inline and expanded.
  useLayoutEffect(() => {
    if (stickyColumns > 0) host.setAttribute(SCROLL_TABLE_STICKY_ATTR, String(stickyColumns));
    else host.removeAttribute(SCROLL_TABLE_STICKY_ATTR);
  }, [host, stickyColumns]);
  // Runs after the dialog (a child) has moved the host: its parent is the scroller of the moment.
  useEffect(() => (stickyColumns > 0 ? trackStickyGeometry(host, stickyColumns) : undefined), [host, stickyColumns, open]);
  const close = useCallback(() => {
    rememberScroll();
    setOpen(false);
    returnFocusTo(triggerRef.current);
  }, [rememberScroll]);
  return (
    <div
      ref={frameRef}
      className={SCROLL_TABLE_CLASS}
      {...(stickyColumns > 0 ? { [SCROLL_TABLE_STICKY_ATTR]: String(stickyColumns) } : {})}
      {...(bounded ? { [SCROLL_TABLE_BOUNDED_ATTR]: '' } : {})}
    >
      <div className={SCROLL_TABLE_TOOLBAR_CLASS}>
        <button ref={triggerRef} type="button" className={SCROLL_TABLE_EXPAND_CLASS} onClick={() => { rememberScroll(); setOpen(true); }}>
          {SCROLL_TABLE_EXPAND_LABEL}
        </button>
      </div>
      <div ref={viewportRef} className={SCROLL_TABLE_VIEWPORT_CLASS} role="region" tabIndex={0} aria-label={label ?? (caption ? scrollTableRegionLabel(caption) : SCROLL_TABLE_DEFAULT_LABEL)} />
      {createPortal(children, host)}
      {open && <TableExpandDialog title={caption ?? label ?? 'Table'} host={host} onClose={close} />}
    </div>
  );
}
