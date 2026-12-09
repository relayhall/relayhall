/**
 * "Show a few, +N, arrow to unfold" for a list in a table cell (Sessions table
 * design, card 3e6f46b8).
 *
 * Collapsed: one line, the first `visible` items, then ONE button "+N" with a
 * chevron. Expanded: every item, wrapping inside the cell's maximum width, and
 * the button reads "Show fewer". Per cell: the row grows, the table does not
 * widen. Hidden items are not rendered at all while collapsed, so Tab never
 * walks thirty links the reader cannot see. The open state lives here, in the
 * row's subtree: a row keyed by its identity keeps it across polls.
 *
 * The button is a native button (Enter and Space toggle it, focus stays on
 * it); its accessible name starts with the visible "+N" text for WCAG 2.5.3
 * label-in-name: "+29, show all 32 linked Tasks" / "Show fewer linked Tasks".
 * There is no live region: the reader asked.
 */
import React, { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import './OverflowList.css';

export interface OverflowListProps {
  items: React.ReactNode[];
  /** How many items show while collapsed. */
  visible: number;
  /** What the items are, in the button's name: "models", "linked Tasks". */
  label: string;
  /** The list's DOM id (the button's aria-controls); unique on the page. */
  id: string;
}

export function OverflowList({ items, visible, label, id }: OverflowListProps) {
  const [open, setOpen] = useState(false);
  const hidden = Math.max(items.length - visible, 0);
  const shown = open || hidden === 0 ? items : items.slice(0, visible);
  return (
    <div className="overflow-list" data-expanded={open ? 'true' : 'false'}>
      <ul className="overflow-list-items" id={id} role="list">
        {shown.map((item, index) => (
          <li key={index} className="overflow-list-item">{item}</li>
        ))}
      </ul>
      {hidden > 0 && (
        <button
          type="button"
          className="overflow-list-toggle"
          aria-expanded={open}
          aria-controls={id}
          aria-label={open ? `Show fewer ${label}` : `+${hidden}, show all ${items.length} ${label}`}
          onClick={() => setOpen((was) => !was)}
        >
          {open ? (
            <>Show fewer<ChevronUp size={16} aria-hidden="true" /></>
          ) : (
            <>{`+${hidden}`}<ChevronDown size={16} aria-hidden="true" /></>
          )}
        </button>
      )}
    </div>
  );
}
