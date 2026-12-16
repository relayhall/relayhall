// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DashboardPage, HOME_SECTION_COLUMNS } from './DashboardPage';
import { MASONRY_ROW_PX, masonryPlacements } from '../components/dashboard/MasonryGrid';

const authenticatedFetch = vi.fn();
const dashboardCss = readFileSync(resolve(process.cwd(), 'src/pages/DashboardPage.css'), 'utf8');
const legacyResponsiveCss = readFileSync(resolve(process.cwd(), 'src/styles/responsive-phase3.css'), 'utf8');
vi.mock('../utils/auth', () => ({ authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args) }));
vi.mock('../components/dashboard/HeroCard', () => ({ HeroCard: () => null }));
// The section cards are stubbed as empty markers (no reads of their own): the
// section grid test below reads their place and order on the page.
vi.mock('../components/dashboard/ActiveWorkPreview', () => ({ ActiveWorkPreview: () => <div data-section="active-work" /> }));
vi.mock('../components/dashboard/ActivityFeed', () => ({ ActivityFeed: () => <div data-section="activity" /> }));
vi.mock('../components/dashboard/ProjectOverview', () => ({ ProjectOverview: () => <div data-section="projects" /> }));
vi.mock('../components/dashboard/SystemStatus', () => ({ SystemStatus: () => <div data-section="system-status" /> }));
vi.mock('../components/dashboard/ReportsCard', () => ({ ReportsCard: () => <div data-section="reports" /> }));
vi.mock('../components/dashboard/NotificationsCard', () => ({ NotificationsCard: () => <div data-section="notifications" /> }));
// Card 653be44f. Stubbed like every other child card, and for the same reason:
// this suite pins the PAGE'S OWN summary fallback, and the call count below is
// evidence only while the page's children are not reading on their own behalf.
// The day-one card has its own suite (components/dashboard/ConnectAgentCard.test.tsx).
vi.mock('../components/dashboard/ConnectAgentCard', () => ({ ConnectAgentCard: () => null }));
// Card b1e3b16d (lane L1). The decision notice reads the approval queue on its
// own behalf, so it is stubbed for the same reason as the cards above; its
// states are pinned in components/approvals/DecisionNotice.test.tsx, and its
// place on this page by the test below.
vi.mock('../components/approvals/DecisionNotice', () => ({ DecisionNotice: () => <div data-testid="decision-notice" /> }));
vi.mock('../components/connections/ConnectorHealthNotice', () => ({ ConnectorHealthNotice: () => <div data-testid="connector-health-notice" /> }));

beforeEach(() => {
  vi.clearAllMocks();
  authenticatedFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({
      success: true,
      summary: { ideas: 1, todo: 2, inProgress: 3, review: 4, stuck: 5, completed: 6, archived: 7, recentCompleted: 2 },
    }),
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('DashboardPage lifecycle summary', () => {
  test('renders seven ordered cards and never folds Review into Stuck', async () => {
    const { container } = render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await screen.findByRole('link', { name: /Review 4 awaiting verification/i });
    expect(screen.getByRole('link', { name: /Stuck 5 needs attention/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Review 4/i })).toHaveAttribute('href', '/tasks?focus=review');
    const lifecycleGrid = container.querySelector('.dashboard-page-dashboard-stats-grid');
    expect(lifecycleGrid).toBeInTheDocument();
    expect(lifecycleGrid).not.toHaveClass('dashboard-stats-grid');
    const labels = Array.from(container.querySelectorAll('.stats-card-label')).map(node => node.textContent);
    expect(labels).toEqual(['Ideas', 'Todo', 'Progress', 'Review', 'Stuck', 'Completed', 'Archived']);
    expect(container.querySelector('.stats-card-yellow')).toBeInTheDocument();
  });

  test('E938: maps all 7 lifecycle summary cards to their coherent status colour variants', async () => {
    const { container } = render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await screen.findByRole('link', { name: /Ideas 1/i });
    const cards = Array.from(container.querySelectorAll('.dashboard-page-dashboard-stats-grid .stats-card'));
    expect(cards).toHaveLength(7);
    const expected = [
      ['Ideas', 'stats-card-cyan'],
      ['Todo', 'stats-card-blue'],
      ['Progress', 'stats-card-yellow'],
      ['Review', 'stats-card-orange'],
      ['Stuck', 'stats-card-red'],
      ['Completed', 'stats-card-green'],
      ['Archived', 'stats-card-emerald'],
    ] as const;
    expected.forEach(([label, colorClass], idx) => {
      expect(cards[idx].querySelector('.stats-card-label')?.textContent).toBe(label);
      expect(cards[idx]).toHaveClass(colorClass);
    });
  });

  test('falls back to task rows and counts review separately', async () => {
    authenticatedFetch
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ success: true, tasks: [
        { id: 'r1', status: 'review' }, { id: 'r2', status: 'review' }, { id: 's1', status: 'stuck' },
      ] }) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ success: true, tasks: [] }) });
    render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: /Review 2 awaiting verification/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Stuck 1 needs attention/i })).toBeInTheDocument();
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(3));
  });

  test('keeps the page-owned mobile grid out of the legacy six-column stylesheet', () => {
    expect(dashboardCss).toMatch(/@media\s*\(max-width:\s*640px\)[\s\S]*?\.dashboard-page-dashboard-stats-grid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(2,/);
    expect(legacyResponsiveCss).not.toContain('.dashboard-page-dashboard-stats-grid');
  });

  test('mounts the decision notice at the top of the page, before the lifecycle summary (b1e3b16d)', async () => {
    const { container } = render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await screen.findByRole('link', { name: /Review 4 awaiting verification/i });
    const notice = screen.getByTestId('decision-notice');
    const grid = container.querySelector('.dashboard-page-dashboard-stats-grid')!;
    expect(notice.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

/*
 * The home page's section grid. vitest applies no stylesheet, so the column
 * count is computed from the rules on disk: the page width the shell leaves
 * at a viewport (App.css page inset, the sidebar token, the page's own
 * max-width and padding), then the container-query blocks of
 * DashboardPage.css. The old layout stacked every section as one full-width
 * card; a layout that falls back to one column at desktop width fails here.
 */
const appCss = readFileSync(resolve(process.cwd(), 'src/App.css'), 'utf8');
const tokensCss = readFileSync(resolve(process.cwd(), 'src/styles/variables.css'), 'utf8');
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const bodyFrom = (css: string, open: number) => {
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}' && --depth === 0) return css.slice(open + 1, i);
  }
  throw new Error('unbalanced braces');
};
// Top-level rules only: a rule nested in an @media/@container block is not the base rule.
const topLevelRule = (css: string, selector: string) => {
  let depth = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
    else if (depth === 0 && css.startsWith(`${selector} {`, i) && !/[\w-]/.test(css[i - 1] ?? '')) {
      return bodyFrom(css, i + selector.length + 1);
    }
  }
  return null;
};
const ruleIn = (block: string, selector: string) => {
  const at = block.search(new RegExp(`(^|[\\s}])${selector.replace(/\./g, '\\.')}\\s*\\{`));
  return at < 0 ? null : bodyFrom(block, block.indexOf('{', at));
};
const declaredIn = (body: string | null, property: string) =>
  body?.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`))?.[1].trim() ?? null;
const tokenPx = (name: string) => {
  const match = tokensCss.match(new RegExp(`--${name}:\\s*([0-9.]+)(rem|px);`));
  if (!match) throw new Error(`--${name} is missing from variables.css`);
  return Number(match[1]) * (match[2] === 'rem' ? 16 : 1);
};
const lengthPx = (value: string | null) => {
  if (value === null || value === '0') return 0;
  const token = value.match(/^var\(--([a-z0-9-]+)\)$/);
  if (token) return tokenPx(token[1]);
  const length = value.match(/^([0-9.]+)(px|rem)$/);
  if (!length) throw new Error(`unsupported length ${value}`);
  return Number(length[1]) * (length[2] === 'rem' ? 16 : 1);
};
const maxWidthBlocks = (css: string) => [...css.matchAll(/@media\s*\(max-width:\s*(\d+)px\)\s*\{/g)]
  .map((m) => ({ max: Number(m[1]), body: bodyFrom(css, m.index! + m[0].length - 1) }));

const app = stripComments(appCss);
const page = stripComments(dashboardCss);

// The shell: the sidebar pushes `.app` right until the block that zeroes its margin;
// `.main-content` pads the page by --page-inset, narrowed by its own max-width blocks.
const shellAt = (viewport: number) => {
  let inset = lengthPx(declaredIn(topLevelRule(app, '.main-content'), '--page-inset'));
  let sidebar = tokenPx('sidebar-width');
  for (const { max, body } of maxWidthBlocks(app)) {
    if (viewport > max) continue;
    const mainInset = declaredIn(ruleIn(body, '.main-content'), '--page-inset');
    if (mainInset) inset = Math.min(inset, lengthPx(mainInset));
    if (/margin-left:\s*0\b/.test(ruleIn(body, '.app') ?? '')) sidebar = 0;
  }
  return viewport - sidebar - 2 * inset;
};
const pageWidthAt = (viewport: number) => {
  const base = topLevelRule(page, '.dashboard-page');
  let padding = lengthPx(declaredIn(base, 'padding'));
  for (const { max, body } of maxWidthBlocks(page)) {
    const own = declaredIn(ruleIn(body, '.dashboard-page'), 'padding');
    if (viewport <= max && own !== null) padding = lengthPx(own);
  }
  return Math.min(shellAt(viewport), lengthPx(declaredIn(base, 'max-width'))) - 2 * padding;
};
const columnsOf = (body: string | null) => {
  const value = declaredIn(body, 'grid-template-columns');
  if (value === null) return null;
  if (/^minmax\(0,\s*1fr\)$/.test(value)) return 1;
  const repeat = value.match(/^repeat\((\d+),\s*minmax\(0,\s*1fr\)\)$/);
  if (!repeat) throw new Error(`unexpected section columns ${value}`);
  return Number(repeat[1]);
};
const sectionColumnsAt = (viewport: number) => {
  const container = declaredIn(topLevelRule(page, '.dashboard-page-sections'), 'container');
  const name = container?.match(/^([a-z][\w-]*)\s*\/\s*inline-size$/)?.[1];
  expect(name, 'the section wrapper is a named inline-size container').toBeTruthy();
  const width = pageWidthAt(viewport);
  let columns = columnsOf(topLevelRule(page, '.dashboard-page-section-grid'));
  const queries = [...page.matchAll(new RegExp(`@container\\s+${name}\\s+\\(min-width:\\s*([0-9.]+)rem\\)\\s*\\{`, 'g'))]
    .map((m) => ({ min: Number(m[1]) * 16, body: bodyFrom(page, m.index! + m[0].length - 1) }))
    .sort((a, b) => a.min - b.min);
  for (const { min, body } of queries) {
    const own = columnsOf(ruleIn(body, '.dashboard-page-section-grid'));
    if (width >= min && own !== null) columns = own;
  }
  return { width, columns: columns ?? 1 };
};

describe('DashboardPage section grid (E802 item 5)', () => {
  const SECTIONS = ['notifications', 'reports', 'active-work', 'activity', 'projects', 'system-status'];

  test('the six section cards sit in one grid, in reading order, never as page-wide rows', async () => {
    const { container } = render(<MemoryRouter><DashboardPage /></MemoryRouter>);
    await screen.findByRole('link', { name: /Review 4 awaiting verification/i });
    const grid = container.querySelector('.dashboard-page-sections > .dashboard-page-section-grid');
    expect(grid, 'the section grid is rendered inside its container').toBeInTheDocument();
    // One grid item per card (MasonryGrid's item wrapper, named by the card's id), in reading order.
    expect([...grid!.children].map((child) => child.getAttribute('data-masonry-item'))).toEqual(SECTIONS);
    expect([...grid!.children].map((child) => child.firstElementChild?.getAttribute('data-section'))).toEqual(SECTIONS);
    const pageRoot = container.querySelector('.dashboard-page')!;
    for (const child of pageRoot.children) expect(child.getAttribute('data-section')).toBeNull();
    // The lifecycle summary stays above the grid, the decision notice above both.
    const stats = container.querySelector('.dashboard-page-dashboard-stats-grid')!;
    expect(stats.compareDocumentPosition(grid!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('cards keep their own height instead of stretching to the tallest in the row', () => {
    expect(declaredIn(topLevelRule(page, '.dashboard-page-section-grid'), 'align-items')).toBe('start');
    expect(declaredIn(topLevelRule(page, '.dashboard-page-section-grid'), 'display')).toBe('grid');
  });

  test.each([
    [375, 1], [390, 1], [768, 2], [1024, 2], [1280, 2], [1440, 2], [1920, 3],
  ])('lays the sections out at %ipx in %i column(s)', (viewport, expected) => {
    const { width, columns } = sectionColumnsAt(viewport);
    expect(width).toBeGreaterThan(0);
    expect(width).toBeLessThanOrEqual(viewport);
    expect(columns, `columns at ${viewport}px (page ${width}px)`).toBe(expected);
  });

  test('at desktop width no section card spans the whole page', () => {
    for (const viewport of [1280, 1440, 1680, 1920]) {
      const { width, columns } = sectionColumnsAt(viewport);
      const gap = lengthPx(declaredIn(topLevelRule(page, '.dashboard-page-section-grid'), 'gap'));
      const card = (width - gap * (columns - 1)) / columns;
      expect(card, `card width at ${viewport}px`).toBeLessThanOrEqual(width / 2);
    }
  });

  test('a phone keeps one column and no fixed width that could scroll the page sideways', () => {
    expect(sectionColumnsAt(375).columns).toBe(1);
    expect(sectionColumnsAt(320).columns).toBe(1);
    expect(page).not.toMatch(/\.dashboard-page-section-grid[^{]*\{[^}]*min-width:\s*[1-9]/);
  });
});

/*
 * Masonry (owner ruling E825). MasonryGrid measures the cards and marks the
 * grid; the page's stylesheet turns the marked grid into 1px rows with no row
 * gap, which is what lets each card's placement (a fixed column by its id,
 * HOME_SECTION_COLUMNS; its rows under the card above it, see
 * MasonryGrid.test.tsx) pack it. The page stylesheet itself must not place or
 * reorder the cards: MasonryGrid is the one writer of their placement, and the
 * DOM order stays the reading order.
 */
describe('DashboardPage section cards pack as masonry (E825)', () => {
  const SECTIONS = ['notifications', 'reports', 'active-work', 'activity', 'projects', 'system-status'];
  const masonryRule = () => {
    const at = page.search(/\.dashboard-page-section-grid\[data-masonry=(['"])on\1\]\s*\{/);
    return at < 0 ? null : bodyFrom(page, page.indexOf('{', at));
  };
  const GAP = 20; // --space-5, the section grid's gap at desktop width
  /** The section's height for cards of these heights (null = renders nothing), as MasonryGrid places them. */
  const sectionHeight = (heights: (number | null)[], columns: number) => {
    const cards = heights.map((height, index) => ({ id: SECTIONS[index], height }));
    const placed = masonryPlacements(cards, columns, GAP, HOME_SECTION_COLUMNS);
    // An empty item holds one row where its card will start; it adds no height of its own.
    return Math.max(...placed.map((p, i) => (heights[i] === null ? 0 : p.row - 1 + p.span))) - GAP;
  };
  const plainGridHeight = (heights: (number | null)[], columns: number) => {
    const shown = heights.filter((h): h is number => h !== null);
    let total = 0;
    for (let start = 0; start < shown.length; start += columns) total += Math.max(...shown.slice(start, start + columns)) + (start ? GAP : 0);
    return total;
  };
  // Card heights measured in Chromium (review round 1, E825), in SECTIONS order.
  // Busy: 8 action items, 7 in progress, 7 projects. Typical: 2 action items, 3 in progress, 3 projects.
  const BUSY = [553, 240, 877, 301, 492, 233];
  const BUSY_FULL_ACTIVITY = [553, 240, 877, 661, 492, 233];
  const TYPICAL = [229, 240, 453, 661, 350, 233];
  const QUIET = [93, 240, 169, 661, null, 233];

  test('the section grid is a MasonryGrid: marked once measured, cards in reading order, no tabindex', async () => {
    // Like the browser: observing queues a first notification, delivered after the current task.
    class Observer {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { queueMicrotask(() => this.callback([], this as unknown as ResizeObserver)); }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', Observer);
    try {
      const { container } = render(<MemoryRouter><DashboardPage /></MemoryRouter>);
      await screen.findByRole('link', { name: /Review 4 awaiting verification/i });
      const grid = container.querySelector('.dashboard-page-sections > .dashboard-page-section-grid')!;
      expect(grid).toHaveAttribute('data-masonry', 'on');
      expect([...grid.children].map((child) => child.firstElementChild?.getAttribute('data-section'))).toEqual(SECTIONS);
      for (const child of grid.children) {
        expect(child).toHaveClass('dashboard-page-section-item');
        expect(child).not.toHaveAttribute('tabindex');
        expect((child as HTMLElement).style.gridRow).toMatch(/^\d+ \/ span \d+$/);
        expect((child as HTMLElement).style.gridColumn).toMatch(/^\d+$/);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('the marked grid has 1px rows and no row gap; the columns and their gap are the plain grid\'s', () => {
    const rule = masonryRule();
    expect(rule, 'the masonry rule for the marked grid').not.toBeNull();
    expect(declaredIn(rule, 'grid-auto-rows')).toBe(`${MASONRY_ROW_PX}px`);
    expect(declaredIn(rule, 'row-gap')).toBe('0');
    // Columns, column gap and alignment come from the plain grid and its container queries.
    expect(declaredIn(rule, 'grid-template-columns')).toBeNull();
    expect(declaredIn(rule, 'column-gap')).toBeNull();
    expect(declaredIn(rule, 'gap')).toBeNull();
    expect(declaredIn(rule, 'align-items')).toBeNull();
    expect(lengthPx(declaredIn(topLevelRule(page, '.dashboard-page-section-grid'), 'gap'))).toBe(GAP);
  });

  test('an empty item takes no cell in either grid; nothing changes its display when the grid is marked', () => {
    expect(declaredIn(topLevelRule(page, '.dashboard-page-section-item'), 'min-width')).toBe('0');
    expect(declaredIn(topLevelRule(page, '.dashboard-page-section-item:empty'), 'display')).toBe('none');
    // A display that follows the mark would change item sizes inside the observer callback that sets it.
    expect(page).not.toMatch(/\[data-masonry[^\]]*\][^{]*\.dashboard-page-section-item[^{]*\{[^}]*display\s*:/);
  });

  test('the stylesheet neither places nor reorders the cards: no dense flow, order or explicit rows', () => {
    expect(page).not.toMatch(/grid-auto-flow:[^;]*dense/);
    expect(page).not.toMatch(/\.dashboard-page-section-grid[^{]*\{[^}]*[{;\s](?:grid-auto-flow|order|grid-row-start|grid-area)\s*:/);
    expect(page).not.toMatch(/\.dashboard-page-section-grid\s*>[^{]*\{[^}]*[{;\s](?:order|grid-row|grid-column|grid-area)\s*:/);
    expect(page).not.toMatch(/\.dashboard-page-section-item[^{]*\{[^}]*[{;\s](?:order|grid-row|grid-column|grid-area)\s*:/);
  });

  test('every column count maps every card, in range, with the first cards as the top row', () => {
    for (const columns of [2, 3]) {
      const map = HOME_SECTION_COLUMNS[columns];
      expect(Object.keys(map).sort(), `${columns} columns`).toEqual([...SECTIONS].sort());
      for (const id of SECTIONS) expect(map[id]).toBeGreaterThanOrEqual(0);
      for (const id of SECTIONS) expect(map[id]).toBeLessThan(columns);
      expect(SECTIONS.slice(0, columns).map((id) => map[id])).toEqual([...Array(columns).keys()]);
    }
    expect(HOME_SECTION_COLUMNS[1]).toBeUndefined(); // one column: every card in order
  });

  test('the cards that grow with a busy board never all share a column', () => {
    for (const columns of [2, 3]) {
      const map = HOME_SECTION_COLUMNS[columns];
      expect(new Set(['notifications', 'active-work', 'projects'].map((id) => map[id])).size, `${columns} columns`).toBeGreaterThan(1);
    }
  });

  test('a busy board packs shorter: 1962 to 1390px at two columns, 1389 to 1005px at three', () => {
    expect(plainGridHeight(BUSY, 2)).toBe(1962);
    expect(sectionHeight(BUSY, 2)).toBe(1390);
    expect(plainGridHeight(BUSY, 3)).toBe(1389);
    expect(sectionHeight(BUSY, 3)).toBe(1005);
    // Column = index mod n (the round-1 placement) put all three heavy cards in one column at two columns.
    const byIndex = Math.max(...masonryPlacements(BUSY.map((height, i) => ({ id: String(i), height })), 2, GAP)
      .map((p) => p.row - 1 + p.span)) - GAP;
    expect(byIndex).toBe(1962);
  });

  test('on every measured board the section is never taller than the plain grid', () => {
    for (const heights of [BUSY, BUSY_FULL_ACTIVITY, TYPICAL, QUIET]) {
      for (const columns of [1, 2, 3]) {
        expect(sectionHeight(heights, columns), `${heights} at ${columns}`).toBeLessThanOrEqual(plainGridHeight(heights, columns));
      }
    }
    expect(sectionHeight(BUSY_FULL_ACTIVITY, 2)).toBe(1746);
    expect(sectionHeight(TYPICAL, 2)).toBe(1280);
    expect(sectionHeight(QUIET, 2)).toBe(774);
  });

  test('a card that renders nothing is held in its own column where it will start, and moves no other card', () => {
    const placementsOf = (heights: (number | null)[], columns: number) =>
      masonryPlacements(heights.map((height, i) => ({ id: SECTIONS[i], height })), columns, GAP, HOME_SECTION_COLUMNS);
    for (const columns of [2, 3]) {
      const all = placementsOf(TYPICAL, columns);
      const noProjects = placementsOf([...TYPICAL.slice(0, 4), null, TYPICAL[5]], columns);
      expect(noProjects.map((p) => p.column)).toEqual(all.map((p) => p.column));
      // Held on the row where it will start, one row, taking none from the cards below it.
      expect(noProjects[4]).toEqual({ ...all[4], span: 1 });
      const below = SECTIONS.map((_, i) => i).filter((i) => i > 4 && all[i].column === all[4].column);
      for (const i of below) expect(noProjects[i].row).toBe(all[i].row - all[4].span);
    }
  });
});

/*
 * A long unbroken title in "Currently working on" (E802 round 2).
 *
 * A flex item may not shrink below its min-content width unless it says so,
 * and an unbroken token (a URL, a long identifier) makes that width the whole
 * token. The title row is a flex row of title + priority badge, so a title
 * without `min-width: 0` and a way to break or clip the token widens the row
 * past the card and pushes the badge out. The rule for every long text in the
 * item: it can shrink, and its token breaks (or is clipped with an ellipsis);
 * the badge keeps its own width.
 */
const activeWorkCss = stripComments(readFileSync(resolve(process.cwd(), 'src/components/dashboard/ActiveWorkPreview.css'), 'utf8'));
const sidebarCss = stripComments(readFileSync(resolve(process.cwd(), 'src/components/Sidebar.css'), 'utf8'));
const breaksOrClips = (body: string | null) => {
  const wrap = declaredIn(body, 'overflow-wrap') ?? declaredIn(body, 'word-wrap');
  const wraps = wrap === 'anywhere' || wrap === 'break-word' || declaredIn(body, 'word-break') === 'break-all';
  const clips = declaredIn(body, 'overflow') === 'hidden' && declaredIn(body, 'text-overflow') === 'ellipsis'
    && (declaredIn(body, 'white-space') === 'nowrap' || declaredIn(body, '-webkit-line-clamp') !== null);
  return wraps || clips;
};

describe('Active work keeps a long unbroken title inside its card (E802 round 2)', () => {
  test('the title row is title + badge in one flex row', () => {
    expect(declaredIn(topLevelRule(activeWorkCss, '.active-work-task-item-header'), 'display')).toBe('flex');
  });

  test('the title can shrink below its longest token and breaks or clips it', () => {
    const title = topLevelRule(activeWorkCss, '.active-work-task-item-title');
    expect(declaredIn(title, 'min-width'), 'title min-width').toBe('0');
    expect(breaksOrClips(title), 'title breaks or clips an unbroken token').toBe(true);
    for (const { body } of maxWidthBlocks(activeWorkCss)) {
      const own = ruleIn(body, '.active-work-task-item-title');
      const min = declaredIn(own, 'min-width');
      expect(min === null || min === '0', 'no breakpoint gives the title a minimum back').toBe(true);
      expect(declaredIn(own, 'white-space') === 'nowrap' && !breaksOrClips(own)).toBe(false);
    }
  });

  test('the priority badge keeps its width, so it is the title that gives way', () => {
    expect(declaredIn(topLevelRule(activeWorkCss, '.active-work-preview-priority'), 'flex-shrink')).toBe('0');
  });

  test('a long project name and a long subtask step break inside the card too', () => {
    const badge = topLevelRule(activeWorkCss, '.active-work-project-badge');
    expect(declaredIn(badge, 'max-width')).toBe('100%');
    expect(breaksOrClips(badge)).toBe(true);
    expect(breaksOrClips(topLevelRule(activeWorkCss, '.active-work-subtask-item'))).toBe(true);
  });
});

describe('below 1280px the hero clears the floating menu bar (E802 round 2)', () => {
  test('the gap is derived from the bar\'s own top and height, plus --space-2, measured from the viewport', () => {
    const bar = topLevelRule(sidebarCss, '.sidebar-hamburger');
    const top = declaredIn(bar, 'top');
    const height = declaredIn(bar, 'height');
    expect(top).toMatch(/^\d+px$/);
    expect(height).toMatch(/^\d+px$/);
    const offCanvas = maxWidthBlocks(page).find(({ max }) => max === 1279);
    expect(offCanvas, 'the off-canvas block').toBeTruthy();
    const padTop = declaredIn(ruleIn(offCanvas!.body, '.dashboard-page'), 'padding-top');
    expect(padTop).toBe(`max(0px, calc(${top} + ${height} + var(--space-2) - var(--page-inset, 0px)))`);
  });
});
