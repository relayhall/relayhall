import React, { useLayoutEffect, useRef } from 'react';

/*
 * The home page's section cards in a masonry layout (owner ruling E825): each
 * card sits directly under the card above it in its column, so a short card
 * leaves no tall gap and the section ends where its longest column ends.
 *
 * How. Each card is rendered in an item wrapper that carries the card's id.
 * The grid keeps its columns (the page's container queries choose one, two or
 * three); once this component has measured, it marks the grid
 * `data-masonry="on"`, which the page's stylesheet turns into rows of
 * MASONRY_ROW_PX with no row gap. Each item goes in the column its id is given
 * for the current column count (`columnMap`), starts on the row right after
 * the item above it in that column ends, and spans its own height plus one
 * gap. An item whose card renders nothing (a card that is still loading, or
 * has nothing to show) is empty: the stylesheet hides it, and it takes no rows,
 * but its placement is still written, in its column on the row where it will
 * start, so when its card arrives it is drawn in place from its first frame
 * and only the cards below it in its own column move down. (Left to the
 * grid's auto-placement, a card arriving in an empty item was drawn in another
 * column for one layout pass: a measured 0.05-0.08 shift.)
 *
 * Why a fixed column per card. The cards load their data at different
 * moments. A "shortest column" rule lets a card that is still loading take a
 * column and then trade it with its neighbour when the data arrives (measured:
 * a 0.10 layout shift at 1440px). With the column fixed by the card's id a
 * card only ever moves down, when a card above it in its own column grows,
 * which the plain grid did too. The id, not the position, decides: a card
 * that appears or goes never moves another card to a different column. The
 * page chooses the map so the heavy cards (actions, active work, projects) do
 * not share a column (see DashboardPage).
 *
 * Reading order. Nothing is reordered or given a tabindex: the DOM order (tab
 * order, screen-reader order) is the items' order, as in the plain grid.
 *
 * When. Every layout runs in a ResizeObserver callback, which the browser
 * delivers after its own layout and before it paints: the first notification
 * for each item (on mount, and when a MutationObserver sees an item added or
 * removed and the items are observed afresh), then one whenever an item
 * changes size (a card that loads and grows, a column count change that alters
 * the item widths). Only the items are observed, never the grid whose height
 * the layout itself sets, so a layout never re-triggers the observer it runs
 * in. No timer, no polling, no measuring during the React commit.
 *
 * Without ResizeObserver (an old browser, jsdom) nothing is marked and the
 * page's plain grid stands, as it did before E825.
 */

/** Height of one masonry row, in px. One px keeps every gap exact. */
export const MASONRY_ROW_PX = 1;

/** Rows a card of `height` px spans: its height plus one gap, rounded up. */
export function masonrySpan(height: number, gap: number, row: number = MASONRY_ROW_PX): number {
  const rows = Math.ceil((Math.max(0, height) + Math.max(0, gap)) / row);
  return Math.max(1, rows);
}

/** For a column count, the 0-based column of each item id. */
export type MasonryColumnMap = Readonly<Record<number, Readonly<Record<string, number>>>>;

export interface MasonryCard {
  id: string;
  /** Outer height in px; null when the item is empty (it takes no place). */
  height: number | null;
}

export interface MasonryPlacement {
  /** 1-based grid column line. */
  column: number;
  /** 1-based grid row line the card starts on. */
  row: number;
  /** Rows the card spans. */
  span: number;
}

/** The 0-based column of item `id` (at list position `index`) among `columns`. */
export function masonryColumn(map: MasonryColumnMap, id: string, index: number, columns: number): number {
  const count = Math.max(1, Math.floor(columns) || 1);
  const mapped = map[count]?.[id];
  if (mapped !== undefined && Number.isInteger(mapped) && mapped >= 0 && mapped < count) return mapped;
  return index % count;
}

/**
 * Each card in its mapped column, stacked under the previous card of that
 * column. An empty card (height null) is held where it will start, in its
 * column on the row after the card above it, spanning one row and taking no
 * rows from the cards below it: when its data arrives it is already in place.
 */
export function masonryPlacements(cards: MasonryCard[], columns: number, gap: number, map: MasonryColumnMap = {}): MasonryPlacement[] {
  const count = Math.max(1, Math.floor(columns) || 1);
  const nextRow = Array.from({ length: count }, () => 1);
  return cards.map(({ id, height }, index) => {
    const column = masonryColumn(map, id, index, count);
    if (height === null) return { column: column + 1, row: nextRow[column], span: 1 };
    const span = masonrySpan(height, gap);
    const placement = { column: column + 1, row: nextRow[column], span };
    nextRow[column] += span;
    return placement;
  });
}

const px = (value: string | null | undefined) => {
  const n = Number.parseFloat(value ?? '');
  return Number.isFinite(n) ? n : 0;
};

/** The item's outer height: its border box plus its own vertical margins. */
const outerHeight = (element: HTMLElement) => {
  const style = window.getComputedStyle(element);
  return element.getBoundingClientRect().height + px(style.marginTop) + px(style.marginBottom);
};

/** Resolved column tracks of the grid ("312px 312px 312px" → 3). */
const columnCount = (grid: HTMLElement) => {
  const tracks = window.getComputedStyle(grid).gridTemplateColumns.trim();
  return tracks && tracks !== 'none' ? tracks.split(/\s+/).length : 1;
};

export const MASONRY_ITEM_ATTRIBUTE = 'data-masonry-item';

export interface MasonryItem {
  id: string;
  content: React.ReactNode;
}

interface MasonryGridProps {
  className: string;
  itemClassName: string;
  items: readonly MasonryItem[];
  columnMap?: MasonryColumnMap;
}

export const MasonryGrid: React.FC<MasonryGridProps> = ({ className, itemClassName, items, columnMap = {} }) => {
  const gridRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef(columnMap);
  mapRef.current = columnMap;

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || typeof ResizeObserver === 'undefined') return undefined;

    const cells = () => Array.from(grid.children) as HTMLElement[];
    const clear = (cell: HTMLElement) => {
      if (cell.style.gridRow) cell.style.gridRow = '';
      if (cell.style.gridColumn) cell.style.gridColumn = '';
    };
    const layout = () => {
      // Marked with the first placement, not before it: a marked grid with
      // unplaced cards collapses to 1px rows, the page gets shorter than the
      // window, and the placement that follows brings the scrollbar back and
      // changes every item's width inside this callback, a change the browser
      // must defer ("ResizeObserver loop completed with undelivered
      // notifications"; measured on every load at 1920px).
      if (grid.getAttribute('data-masonry') !== 'on') grid.setAttribute('data-masonry', 'on');
      // The vertical gap is the grid's own column gap, so the stylesheet's
      // gap token (and its phone value) stays the one source of the spacing.
      const gap = px(window.getComputedStyle(grid).columnGap);
      const current = cells();
      const placements = masonryPlacements(
        current.map((cell, index) => ({
          id: cell.getAttribute(MASONRY_ITEM_ATTRIBUTE) ?? String(index),
          // An empty item (its card renders nothing yet) is held in place and takes no rows.
          height: cell.hasChildNodes() ? outerHeight(cell) : null,
        })),
        columnCount(grid),
        gap,
        mapRef.current,
      );
      current.forEach((cell, index) => {
        const placement = placements[index];
        const gridRow = `${placement.row} / span ${placement.span}`;
        const gridColumn = String(placement.column);
        if (cell.style.gridRow !== gridRow) cell.style.gridRow = gridRow;
        if (cell.style.gridColumn !== gridColumn) cell.style.gridColumn = gridColumn;
      });
      // Every card spans one gap below itself, so the last card of each
      // column would leave that gap under the section: take it back.
      const trailing = gap > 0 ? `${-gap}px` : '';
      if (grid.style.marginBottom !== trailing) grid.style.marginBottom = trailing;
    };

    // Every layout runs in the ResizeObserver callback, in the browser's own
    // rendering step: observing an element queues its first notification,
    // which is delivered before the next paint. Nothing measures during the
    // React commit (a forced layout there made the page above the grid paint
    // a half-styled first frame: 8 of 40 phone and desktop loads shifted by
    // more than 0.05, against 1 of 40 without it).
    const resized = new ResizeObserver(() => layout());
    const observe = () => {
      resized.disconnect();
      for (const cell of cells()) resized.observe(cell);
    };
    const changed = new MutationObserver(() => observe());

    observe();
    changed.observe(grid, { childList: true });

    return () => {
      resized.disconnect();
      changed.disconnect();
      grid.removeAttribute('data-masonry');
      grid.style.marginBottom = '';
      for (const cell of cells()) clear(cell);
    };
  }, []);

  return (
    <div ref={gridRef} className={className}>
      {items.map(({ id, content }) => (
        <div key={id} className={itemClassName} data-masonry-item={id}>
          {content}
        </div>
      ))}
    </div>
  );
};
