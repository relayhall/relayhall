// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  MASONRY_ROW_PX, MasonryGrid, masonryColumn, masonryPlacements, masonrySpan,
  type MasonryColumnMap, type MasonryItem,
} from './MasonryGrid';

/*
 * MasonryGrid (owner ruling E825). jsdom does no layout, so the item heights,
 * the grid's gap and its resolved column tracks are given here
 * (getBoundingClientRect and getComputedStyle), and ResizeObserver is a
 * recording stand-in whose callback the test fires. What is pinned: each
 * card sits in the column its id is mapped to (index mod n when unmapped),
 * directly under the card above it in that column, spanning its height plus
 * one gap; the column never depends on any height; a card that renders
 * nothing is held in its column where it will start and takes no rows; only the items are
 * observed (never the grid whose height the layout sets); a card that grows,
 * or appears, is re-measured; a column count change re-places; the DOM order
 * is never changed; nothing runs on a timer; without ResizeObserver the plain
 * grid stands; unmounting disconnects both observers and leaves nothing behind.
 */

const heights = new Map<string, number>();
const GAP = 20;
let tracks = '100px 100px';
let observers: RecordingObserver[] = [];

class RecordingObserver {
  observed = new Set<Element>();
  pending = false;
  constructor(private readonly callback: ResizeObserverCallback) { observers.push(this); }
  // Like the browser: observing queues a first notification for the next rendering step.
  observe(target: Element) { this.observed.add(target); this.pending = true; }
  unobserve(target: Element) { this.observed.delete(target); }
  disconnect() { this.observed.clear(); this.pending = false; }
  fire() { this.pending = false; this.callback([], this as unknown as ResizeObserver); }
}

const realComputedStyle = window.getComputedStyle.bind(window);
const GRID = 'dashboard-page-section-grid';
const ITEM = 'dashboard-page-section-item';

beforeEach(() => {
  observers = [];
  heights.clear();
  tracks = '100px 100px';
  vi.stubGlobal('ResizeObserver', RecordingObserver);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const height = heights.get(this.dataset.masonryItem ?? '') ?? 0;
    return { x: 0, y: 0, top: 0, left: 0, right: 100, bottom: height, width: 100, height, toJSON: () => ({}) } as DOMRect;
  });
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element, pseudo?: string | null) => {
    const style = realComputedStyle(element, pseudo);
    if ((element as HTMLElement).classList?.contains(GRID)) {
      return new Proxy(style, {
        get: (target, key) => {
          if (key === 'columnGap') return `${GAP}px`;
          if (key === 'gridTemplateColumns') return tracks;
          return Reflect.get(target, key);
        },
      });
    }
    return style;
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const fireResize = () => act(() => { for (const observer of observers) observer.fire(); });
/** The browser's rendering step before a paint: queued first notifications are delivered. */
const paint = () => act(() => { for (const observer of observers) if (observer.pending) observer.fire(); });
const placed = (grid: Element) => [...grid.children].map((cell) => {
  const style = (cell as HTMLElement).style;
  return `${style.gridColumn} @ ${style.gridRow}`;
});
const order = (grid: Element) => [...grid.children].map((cell) => (cell as HTMLElement).dataset.masonryItem);
const card = (id: string) => <section data-card={id}><a href={`#${id}`}>{id}</a></section>;
const itemsOf = (ids: string[], hidden: string[] = []): MasonryItem[] =>
  ids.map((id) => ({ id, content: hidden.includes(id) ? null : card(id) }));

describe('masonrySpan', () => {
  test('a card spans its height plus one gap, in whole rows', () => {
    expect(masonrySpan(100, 20)).toBe(120);
    expect(masonrySpan(100.2, 20)).toBe(121);
    expect(masonrySpan(0, 20)).toBe(20);
    expect(masonrySpan(0, 0)).toBe(1);
    expect(masonrySpan(-5, -5)).toBe(1);
    expect(masonrySpan(95, 5, 10)).toBe(10);
    expect(MASONRY_ROW_PX).toBe(1);
  });
});

describe('masonryColumn', () => {
  const map: MasonryColumnMap = { 2: { a: 1, b: 0, bad: 2, frac: 0.5 } };
  test('a mapped id takes its column; an unmapped id, a missing count or an out-of-range value falls back to index mod n', () => {
    expect(masonryColumn(map, 'a', 0, 2)).toBe(1);
    expect(masonryColumn(map, 'b', 1, 2)).toBe(0);
    expect(masonryColumn(map, 'z', 3, 2)).toBe(1);
    expect(masonryColumn(map, 'bad', 2, 2)).toBe(0);
    expect(masonryColumn(map, 'frac', 1, 2)).toBe(1);
    expect(masonryColumn(map, 'a', 4, 3)).toBe(1);
    expect(masonryColumn(map, 'a', 5, 0)).toBe(0);
    expect(masonryColumn(map, 'a', 5, Number.NaN)).toBe(0);
  });
});

describe('masonryPlacements', () => {
  const cards = (hs: (number | null)[]) => hs.map((height, i) => ({ id: `c${i}`, height }));

  test('unmapped: card i in column i mod n, stacked under the previous card of that column', () => {
    expect(masonryPlacements(cards([300, 100, 50, 80, 40, 10]), 3, 20)).toEqual([
      { column: 1, row: 1, span: 320 }, { column: 2, row: 1, span: 120 }, { column: 3, row: 1, span: 70 },
      { column: 1, row: 321, span: 100 }, { column: 2, row: 121, span: 60 }, { column: 3, row: 71, span: 30 },
    ]);
  });

  test('mapped: each card in its id\'s column, in DOM order within the column', () => {
    const map: MasonryColumnMap = { 2: { c0: 0, c1: 1, c2: 1, c3: 0 } };
    expect(masonryPlacements(cards([100, 50, 30, 10]), 2, 20, map)).toEqual([
      { column: 1, row: 1, span: 120 }, { column: 2, row: 1, span: 70 },
      { column: 2, row: 71, span: 50 }, { column: 1, row: 121, span: 30 },
    ]);
  });

  test('a card\'s column depends only on its id and position, never on any height', () => {
    const map: MasonryColumnMap = { 3: { c0: 0, c1: 1, c2: 2, c3: 0, c4: 1, c5: 1 } };
    const columnsFor = (hs: number[]) => masonryPlacements(cards(hs), 3, 20, map).map((p) => p.column);
    expect(columnsFor([10, 900, 10, 10, 10, 10])).toEqual([1, 2, 3, 1, 2, 2]);
    expect(columnsFor([900, 10, 10, 10, 10, 900])).toEqual([1, 2, 3, 1, 2, 2]);
  });

  test('a card that renders nothing is held in its column where it will start, takes no rows, moves no other card', () => {
    const map: MasonryColumnMap = { 2: { c0: 0, c1: 1, c2: 1, c3: 0, c4: 1 } };
    const all = masonryPlacements(cards([100, 50, 30, 10, 5]), 2, 20, map);
    const without = masonryPlacements(cards([100, 50, null, 10, 5]), 2, 20, map);
    expect(without[2]).toEqual({ column: 2, row: 71, span: 1 });
    expect(all[2]).toEqual({ column: 2, row: 71, span: 50 });
    expect(without.map((p) => p.column)).toEqual(all.map((p) => p.column));
    expect(without[3]).toEqual(all[3]);
    // The card below it in its column starts where it would have started.
    expect(without[4]).toEqual({ column: 2, row: 71, span: 25 });
  });

  test('a column count it cannot read falls back to one column', () => {
    expect(masonryPlacements(cards([10, 10]), 0, 0).map((p) => p.column)).toEqual([1, 1]);
    expect(masonryPlacements(cards([10, 10]), Number.NaN, 0).map((p) => p.row)).toEqual([1, 11]);
  });
});

describe('MasonryGrid', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const Grid = ({ items = itemsOf(ids), map }: { items?: MasonryItem[]; map?: MasonryColumnMap }) => (
    <MasonryGrid className={GRID} itemClassName={ITEM} items={items} columnMap={map} />
  );

  test('measures nothing during the React commit: the first placement is the observer\'s first notification', () => {
    heights.set('a', 300); heights.set('b', 120); heights.set('c', 80.5); heights.set('d', 0);
    const measured = HTMLElement.prototype.getBoundingClientRect as unknown as ReturnType<typeof vi.fn>;
    measured.mockClear();
    const { container } = render(<Grid />);
    const grid = container.querySelector(`.${GRID}`)!;
    expect(measured).not.toHaveBeenCalled();
    // Marked with the first placement, not before it (a marked grid with unplaced cards collapses).
    expect(grid).not.toHaveAttribute('data-masonry');
    expect(placed(grid)).toEqual([' @ ', ' @ ', ' @ ', ' @ ']);
    expect(observers[0].pending).toBe(true);
    paint();
    expect(measured).toHaveBeenCalled();
    expect(grid).toHaveAttribute('data-masonry', 'on');
    expect(placed(grid)).toEqual(['1 @ 1 / span 320', '2 @ 1 / span 140', '1 @ 321 / span 101', '2 @ 141 / span 20']);
  });

  test('renders one item per card, named by its id, and places every card before the first paint', () => {
    heights.set('a', 300); heights.set('b', 120); heights.set('c', 80.5); heights.set('d', 0);
    const { container } = render(<Grid />);
    paint();
    const grid = container.querySelector(`.${GRID}`)!;
    expect(grid).toHaveAttribute('data-masonry', 'on');
    expect(order(grid)).toEqual(ids);
    for (const cell of grid.children) expect(cell).toHaveClass(ITEM);
    expect([...grid.children].map((cell) => cell.firstElementChild?.getAttribute('data-card'))).toEqual(ids);
    expect(placed(grid)).toEqual(['1 @ 1 / span 320', '2 @ 1 / span 140', '1 @ 321 / span 101', '2 @ 141 / span 20']);
    // The last card of each column would leave one gap under the section.
    expect((grid as HTMLElement).style.marginBottom).toBe(`-${GAP}px`);
    for (const cell of grid.children) {
      expect(cell).not.toHaveAttribute('tabindex');
      expect((cell as HTMLElement).style.order).toBe('');
    }
  });

  test('uses the column map for the current column count', () => {
    heights.set('a', 100); heights.set('b', 50); heights.set('c', 30); heights.set('d', 10);
    const { container } = render(<Grid map={{ 2: { a: 0, b: 1, c: 1, d: 0 } }} />);
    paint();
    expect(placed(container.querySelector(`.${GRID}`)!))
      .toEqual(['1 @ 1 / span 120', '2 @ 1 / span 70', '2 @ 71 / span 50', '1 @ 121 / span 30']);
  });

  test('observes only the items, never the grid whose height the layout sets', () => {
    heights.set('a', 40); heights.set('b', 40); heights.set('c', 40); heights.set('d', 40);
    const { container } = render(<Grid />);
    paint();
    const grid = container.querySelector(`.${GRID}`)!;
    expect(observers).toHaveLength(1);
    expect([...observers[0].observed]).toEqual([...grid.children]);
    expect(observers[0].observed.has(grid)).toBe(false);
  });

  test('re-measures a card that grows after its data loads; no card changes column', () => {
    heights.set('a', 40); heights.set('b', 40); heights.set('c', 40); heights.set('d', 40);
    const { container } = render(<Grid />);
    paint();
    const grid = container.querySelector(`.${GRID}`)!;
    heights.set('a', 400);
    fireResize();
    expect(placed(grid)).toEqual(['1 @ 1 / span 420', '2 @ 1 / span 60', '1 @ 421 / span 60', '2 @ 61 / span 60']);
  });

  test('a column count change re-places the cards', () => {
    heights.set('a', 10); heights.set('b', 10); heights.set('c', 10); heights.set('d', 10);
    const { container } = render(<Grid />);
    paint();
    const grid = container.querySelector(`.${GRID}`)!;
    tracks = '300px';
    fireResize();
    expect(placed(grid)).toEqual(['1 @ 1 / span 30', '1 @ 31 / span 30', '1 @ 61 / span 30', '1 @ 91 / span 30']);
    tracks = '100px 100px 100px';
    fireResize();
    expect(placed(grid)).toEqual(['1 @ 1 / span 30', '2 @ 1 / span 30', '3 @ 1 / span 30', '1 @ 31 / span 30']);
  });

  test('a card that renders nothing is held in its column; when it appears it is already in place, others stay', () => {
    heights.set('a', 10); heights.set('b', 10); heights.set('c', 200); heights.set('d', 10);
    const map: MasonryColumnMap = { 2: { a: 0, b: 1, c: 0, d: 1 } };
    let show: (value: boolean) => void = () => undefined;
    const Late = () => {
      const [visible, setVisible] = useState(false);
      show = setVisible;
      return <Grid items={itemsOf(ids, visible ? [] : ['c'])} map={map} />;
    };
    const { container } = render(<Late />);
    paint();
    const grid = container.querySelector(`.${GRID}`)!;
    expect(order(grid)).toEqual(ids);
    // c is empty: held in column 1 on the row after a, one row, taking none from the cards below.
    expect(placed(grid)).toEqual(['1 @ 1 / span 30', '2 @ 1 / span 30', '1 @ 31 / span 1', '2 @ 31 / span 30']);
    act(() => { show(true); });
    fireResize(); // the item's size changes from nothing to the card's
    expect(order(grid)).toEqual(ids);
    expect(placed(grid)).toEqual(['1 @ 1 / span 30', '2 @ 1 / span 30', '1 @ 31 / span 220', '2 @ 31 / span 30']);
  });

  test('an item added to the list later is observed and placed, in its source place', async () => {
    heights.set('a', 10); heights.set('b', 10); heights.set('c', 10); heights.set('d', 10);
    let show: (value: boolean) => void = () => undefined;
    const Late = () => {
      const [visible, setVisible] = useState(false);
      show = setVisible;
      return <Grid items={itemsOf(visible ? ids : ['a', 'b', 'd'])} />;
    };
    const { container } = render(<Late />);
    paint();
    const grid = container.querySelector(`.${GRID}`)!;
    await act(async () => { show(true); });
    // The MutationObserver callback is a microtask after the commit; it observes the items afresh,
    // and the next rendering step delivers their first notifications.
    await act(async () => { await Promise.resolve(); });
    paint();
    expect(order(grid)).toEqual(ids);
    expect(placed(grid)).toEqual(['1 @ 1 / span 30', '2 @ 1 / span 30', '1 @ 31 / span 30', '2 @ 31 / span 30']);
    expect([...observers[0].observed]).toEqual([...grid.children]);
  });

  test('starts no timer: the layout is driven by observers only', () => {
    vi.useFakeTimers();
    try {
      heights.set('a', 10);
      render(<Grid items={itemsOf(['a'])} />);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('without ResizeObserver the plain grid stands: no mark, no placement', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { container } = render(<Grid />);
    paint();
    const grid = container.querySelector(`.${GRID}`)!;
    expect(grid).not.toHaveAttribute('data-masonry');
    expect(placed(grid)).toEqual([' @ ', ' @ ', ' @ ', ' @ ']);
    expect((grid as HTMLElement).style.marginBottom).toBe('');
  });

  test('unmounting disconnects both observers and leaves no mark, placement or margin behind', async () => {
    const mutationDisconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    heights.set('a', 50);
    const { container, unmount } = render(<Grid items={itemsOf(['a'])} />);
    paint();
    const grid = container.querySelector(`.${GRID}`) as HTMLElement;
    const cell = grid.firstElementChild as HTMLElement;
    expect(cell.style.gridRow).toBe('1 / span 70');
    expect(mutationDisconnect).not.toHaveBeenCalled();
    unmount();
    expect(mutationDisconnect).toHaveBeenCalled();
    expect(grid).not.toHaveAttribute('data-masonry');
    expect(grid.style.marginBottom).toBe('');
    expect(cell.style.gridRow).toBe('');
    expect(cell.style.gridColumn).toBe('');
    expect(observers[0].observed.size).toBe(0);
    // A child added to the detached grid after unmount is not laid out: the MutationObserver is gone.
    const stray = document.createElement('div');
    stray.setAttribute('data-masonry-item', 'a');
    stray.textContent = 'x';
    grid.appendChild(stray);
    await act(async () => { await Promise.resolve(); });
    paint();
    expect(stray.style.gridRow).toBe('');
    expect(observers[0].pending).toBe(false);
    expect(grid).not.toHaveAttribute('data-masonry');
  });
});
