import React, { useCallback, useRef, useState } from 'react';
import { TableExpandDialog, returnFocusTo } from '../ui/ScrollTable';
import { SCROLL_TABLE_CLASS, SCROLL_TABLE_EXPAND_ATTR } from '../ui/scrollTableFrame';

/**
 * Renders sanitized Markdown HTML (from renderMarkdownSafe / renderTaskMarkdown)
 * and wires the "Expand table" control of every table frame (E1185) by click
 * delegation to the shared TableExpandDialog, which shows a deep clone of the
 * sanitized table node. The html prop MUST already be sanitized; this
 * component never transforms it.
 */
export function MarkdownHtml({ html, className, as = 'div' }: { html: string; className?: string; as?: 'div' | 'article' }) {
  const [openTable, setOpenTable] = useState<HTMLTableElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const onClick = useCallback((event: React.MouseEvent<HTMLElement>) => {
    const target = event.target as Element | null;
    // V-10 B2: only the frame's own button counts. Board markup can carry the frame's class
    // and attribute; on anything but a button (a link, a div) the click is left alone.
    const control = target?.closest?.(`button[${SCROLL_TABLE_EXPAND_ATTR}]`) as HTMLButtonElement | null;
    if (!control || !event.currentTarget.contains(control)) return;
    const table = control.closest(`.${SCROLL_TABLE_CLASS}`)?.querySelector('table');
    if (!table) return;
    event.preventDefault();
    event.stopPropagation();
    triggerRef.current = control;
    setOpenTable(table);
  }, []);

  const close = useCallback(() => {
    setOpenTable(null);
    returnFocusTo(triggerRef.current);
    triggerRef.current = null;
  }, []);

  return (
    <>
      {as === 'article'
        ? <article className={className} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
        : <div className={className} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />}
      {/* V-10 B2: a fixed title; a caption in board markup is content (it is in the cloned table), never the dialog's name. */}
      {openTable && <TableExpandDialog title="Table" table={openTable} onClose={close} />}
    </>
  );
}
