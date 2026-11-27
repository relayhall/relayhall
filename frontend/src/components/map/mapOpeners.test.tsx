// @vitest-environment jsdom
/**
 * E795/E796/E797: every Map tile that opens a page is a real link to it.
 *
 * - A Task card (and its far-zoom shape) links to the Task's page, a Project
 *   tile to the Project's page, a Phase tile to the Phase's page; the hrefs are
 *   derived from the routes' own builders and carry the dashboard's base path.
 * - A plain left click opens in place, exactly as before (the Map's opener).
 * - Middle-click, Ctrl+click, Cmd+click and Shift+click are left to the browser:
 *   nothing is prevented and nothing opens in place.
 * - A drag that pans the Map opens nothing, and the link is not natively
 *   draggable, so the drag stays a pan.
 * - Middle-click arrives as `auxclick`; no opener cancels it.
 * - At reading zoom the header and chip links take the pointer while the boxes
 *   around them stay passive (jsdom does no hit-testing, so this is read from
 *   the stylesheet's own cascade).
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ComponentProps, ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authenticatedFetch } from '../../utils/auth';
import { ThemeProvider } from '../../contexts/ThemeContext';
import { isPlainLeftClick } from '../../utils/openInPlace';
import { phasePath, projectPath } from '../../utils/projectRoutes';
import type { Task } from '../../types/task';
import { TaskCard } from '../tasks/TaskCard';
import graphTaskFixture from './__fixtures__/graph.task.json';
import { MapCardTitle, MapPageLink } from './MapCardTitle';
import { MapView } from './MapView';
import { UNASSIGNED_LANE, UNPHASED_BAND, type MapPhase, type MapTaskNode } from './mapGraphModel';
import { aggregatePagePath, mapPageIndex } from './mapPageLinks';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => {}, connected: false, send: () => {} }),
}));
const fetchMock = vi.mocked(authenticatedFetch);

const BASE = '/dashboard';
const VIEW_STORAGE_KEY = 'relayhall_map_view_v2';

afterEach(() => { cleanup(); sessionStorage.clear(); });

/** The modified and non-primary clicks a browser turns into "open elsewhere". */
const ELSEWHERE: ReadonlyArray<[string, MouseEventInit]> = [
  ['Ctrl+click', { button: 0, ctrlKey: true }],
  ['Cmd+click', { button: 0, metaKey: true }],
  ['Shift+click', { button: 0, shiftKey: true }],
  ['middle click', { button: 1 }],
];

/**
 * Dispatch a click and report whether the page cancelled it. Read at the
 * document, after every handler of the page ran; the test then cancels it
 * itself, because jsdom cannot follow a link (the browser would).
 */
const click = (element: Element, init: MouseEventInit = { button: 0 }): boolean => {
  let reached = false;
  let prevented = false;
  const observe = (event: Event) => { reached = true; prevented = event.defaultPrevented; event.preventDefault(); };
  document.addEventListener('click', observe, { once: true });
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
  element.dispatchEvent(event);
  document.removeEventListener('click', observe);
  // A click stopped before it reached the document (the Map's drag swallow) was cancelled there.
  return reached ? prevented : event.defaultPrevented;
};

/**
 * A middle-click fires `auxclick` (not `click`), and the browser opens the new
 * tab only when nothing cancelled it. Reports whether the page cancelled it.
 */
const auxclick = (element: Element): boolean => {
  let reached = false;
  let prevented = false;
  const observe = (event: Event) => { reached = true; prevented = event.defaultPrevented; event.preventDefault(); };
  document.addEventListener('auxclick', observe, { once: true });
  const event = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1, buttons: 0 });
  element.dispatchEvent(event);
  document.removeEventListener('auxclick', observe);
  return reached ? prevented : event.defaultPrevented;
};

const TASK = {
  id: '00000000-0000-4000-8000-0000000000a1', title: 'Open me', status: 'todo',
  priority: 'normal', project: 'Example', subtasks: [],
} as unknown as Task;

const renderCard = (onOpen: () => void) => render(
  <MemoryRouter basename={BASE} initialEntries={[`${BASE}/tasks`]}>
    <TaskCard task={TASK} density="map-tile" onOpen={onOpen}
      onDragStart={() => {}} onDragEnd={() => {}} onUpdate={() => {}}
      onSubtaskTransition={async () => {}} onDelete={() => {}} disableDrag />
  </MemoryRouter>,
);

describe('the click rule', () => {
  test('only an unmodified, uncancelled primary click opens in place', () => {
    const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
    expect(isPlainLeftClick(plain)).toBe(true);
    for (const [, init] of [...ELSEWHERE, ['Alt+click', { button: 0, altKey: true }] as [string, MouseEventInit]]) {
      expect(isPlainLeftClick({ ...plain, ...init } as typeof plain)).toBe(false);
    }
    expect(isPlainLeftClick({ ...plain, defaultPrevented: true })).toBe(false);
  });
});

describe('a Task card on the Map is a link to the Task (E795)', () => {
  test('it links to the Task\'s page under the dashboard base path and is not draggable', () => {
    renderCard(() => {});
    const opener = document.querySelector('.task-card-map-open')!;
    expect(opener.tagName).toBe('A');
    expect(opener).toHaveAttribute('href', `${BASE}/tasks/${TASK.id}`);
    expect(opener).toHaveAttribute('draggable', 'false');
    expect(opener).toHaveAttribute('data-task-id', TASK.id);
  });

  test('a plain click opens in place, as before', () => {
    const onOpen = vi.fn();
    renderCard(onOpen);
    expect(click(document.querySelector('.task-card-map-open')!)).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  test.each(ELSEWHERE)('%s is left to the browser', (_name, init) => {
    const onOpen = vi.fn();
    renderCard(onOpen);
    expect(click(document.querySelector('.task-card-map-open')!, init)).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe('a Project or Phase title is a link to its page (E796/E797)', () => {
  const OPEN = { href: `${BASE}${phasePath('p-1', 'ph-1')}`, accessibleName: 'Open phase One of project P' };

  test('it links to the page, opens in place on a plain click and selects on focus', () => {
    const onOpen = vi.fn();
    const onSelect = vi.fn();
    render(<MapCardTitle label="One" accessibleName="Select phase One of project P" onSelect={onSelect}
      open={{ ...OPEN, onOpen }} />);
    const link = screen.getByRole('link', { name: OPEN.accessibleName });
    expect(link).toHaveAttribute('href', OPEN.href);
    expect(link).toHaveAttribute('draggable', 'false');
    fireEvent.focus(link);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(click(link)).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  test.each(ELSEWHERE)('%s is left to the browser', (_name, init) => {
    const onOpen = vi.fn();
    render(<MapCardTitle label="One" accessibleName="Select" onSelect={() => {}} open={{ ...OPEN, onOpen }} />);
    expect(click(screen.getByRole('link'), init)).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('without a page it stays the selection control it was', () => {
    const onSelect = vi.fn();
    render(<MapCardTitle label="No phase" accessibleName="Select phase No phase of project P" onSelect={onSelect} />);
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Select phase No phase of project P' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('which page a Project or Phase tile opens', () => {
  const node = (id: string, project: string | null, phaseId: string | null): MapTaskNode => ({
    id, title: id, status: 'todo', priority: 'normal', project, phaseId, updated: '2026-09-01T00:00:00.000Z',
  });
  const phase = (id: string, projectId: string): MapPhase => ({ id, name: id, goal: null, projectId, position: 0 });

  test('a Phase opens its page inside its own Project; a Project opens its page', () => {
    const index = mapPageIndex({ nodes: [node('t1', 'Alpha', 'ph-a')], phases: [phase('ph-a', 'p-alpha')] }, null);
    expect(aggregatePagePath(`phase:Alpha\u0000ph-a`, index)).toBe(phasePath('p-alpha', 'ph-a'));
    expect(aggregatePagePath('project:Alpha', index)).toBe(projectPath('p-alpha'));
  });

  test('a lane with no phased Task takes its Project from the directory, by one exact name', () => {
    const graph = { nodes: [node('t1', 'Beta', null), node('t2', 'Twin', null)], phases: [] };
    const index = mapPageIndex(graph, [
      { id: 'p-beta', name: 'Beta' }, { id: 'p-twin-1', name: 'Twin' }, { id: 'p-twin-2', name: 'Twin' },
    ]);
    expect(aggregatePagePath('project:Beta', index)).toBe(projectPath('p-beta'));
    // Two Projects share the name: nothing is guessed.
    expect(aggregatePagePath('project:Twin', index)).toBeNull();
  });

  test('no Project, no Phase or an unknown Phase opens nothing', () => {
    const index = mapPageIndex({
      nodes: [node('t1', null, null), node('t2', 'Gamma', null), node('t3', 'Gamma', 'gone')],
      phases: [],
    }, null);
    expect(aggregatePagePath(`project:${UNASSIGNED_LANE}`, index)).toBeNull();
    expect(aggregatePagePath(`phase:Gamma\u0000${UNPHASED_BAND}`, index)).toBeNull();
    expect(aggregatePagePath('phase:Gamma\u0000gone', index)).toBeNull();
    expect(aggregatePagePath('project:Gamma', index)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The Map itself, on the recorded graph.
// ---------------------------------------------------------------------------

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly isPrimary = true;
  readonly pointerType = 'mouse';
  constructor(type: string, init: MouseEventInit & { pointerId: number }) {
    super(type, init);
    this.pointerId = init.pointerId;
  }
}
const pointer = (type: string, x: number, y: number) => new TestPointerEvent(type, {
  bubbles: true, cancelable: true, pointerId: 7, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y,
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter basename={BASE} initialEntries={[`${BASE}/tasks?view=map`]}>
        <ThemeProvider authenticated={false}>{children}</ThemeProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const graph = graphTaskFixture as unknown as { nodes: MapTaskNode[]; phases: MapPhase[] };

const renderMap = async (scale: number, props: Partial<ComponentProps<typeof MapView>> = {}) => {
  sessionStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify({ scale, offsetX: 0, offsetY: 0, organization: 'horizontal' }));
  const onOpenTask = vi.fn();
  const onOpenPath = vi.fn();
  render(<MapView query={{}} onOpenTask={onOpenTask} onOpenPath={onOpenPath} {...props} />, { wrapper });
  await waitFor(() => expect(document.querySelectorAll('.map-tile, .map-container').length).toBeGreaterThan(0));
  return { onOpenTask, onOpenPath };
};

describe('the Map\'s openers on the recorded graph', () => {
  beforeEach(() => {
    fetchMock.mockImplementation(async () => ({
      ok: true, status: 200, headers: new Headers({ ETag: '"g-openers"' }), json: async () => graphTaskFixture,
    }) as unknown as Response);
  });

  test('every Task card links to its own Task, and a plain click still opens it in place', async () => {
    const { onOpenTask } = await renderMap(1);
    const openers = [...document.querySelectorAll('.task-card-map-open')];
    expect(openers.length).toBeGreaterThan(0);
    for (const opener of openers) {
      const id = opener.getAttribute('data-task-id')!;
      expect(graph.nodes.some(node => node.id === id)).toBe(true);
      expect(opener).toHaveAttribute('href', `${BASE}/tasks/${id}`);
    }
    const first = openers[0];
    expect(click(first)).toBe(true);
    expect(onOpenTask).toHaveBeenCalledWith(first.getAttribute('data-task-id'));
    expect(click(first, { button: 0, ctrlKey: true })).toBe(false);
    expect(onOpenTask).toHaveBeenCalledTimes(1);
  });

  test('a drag that pans the Map opens nothing, even when it ends on a card', async () => {
    const { onOpenTask } = await renderMap(1);
    const canvas = document.querySelector('.map-canvas')!;
    const opener = document.querySelector('.task-card-map-open')!;
    opener.dispatchEvent(pointer('pointerdown', 100, 100));
    canvas.dispatchEvent(pointer('pointermove', 160, 130));
    canvas.dispatchEvent(pointer('pointerup', 160, 130));
    // The click a drag ends with is swallowed before the link sees it.
    expect(click(opener)).toBe(true);
    expect(onOpenTask).not.toHaveBeenCalled();
    // The next, real click opens again.
    expect(click(opener)).toBe(true);
    expect(onOpenTask).toHaveBeenCalledTimes(1);
  });

  test('far-zoom Task shapes link to their Tasks', async () => {
    await renderMap(0.64);
    const shapes = [...document.querySelectorAll('.map-tile--shape')];
    expect(shapes.length).toBeGreaterThan(0);
    for (const shape of shapes) {
      expect(shape.tagName).toBe('A');
      expect(shape).toHaveAttribute('href', `${BASE}/tasks/${shape.getAttribute('data-task')}`);
      expect(shape).toHaveAttribute('draggable', 'false');
    }
  });

  test('a lane with no phased Task takes its Project from the directory the page passes', async () => {
    const phaseById = new Map(graph.phases.map(phase => [phase.id, phase]));
    const lanes = [...new Set(graph.nodes.filter(node => node.project
      && !graph.nodes.some(other => other.project === node.project && other.phaseId && phaseById.has(other.phaseId)))
      .map(node => node.project!))];
    expect(lanes.length).toBeGreaterThan(0);
    const directory = lanes.map((name, index) => ({ id: `dir-${index}`, name }));
    await renderMap(0.2, { projects: directory });
    for (const entry of directory) {
      const link = screen.queryByRole('link', { name: `Open project ${entry.name}` });
      if (link) expect(link).toHaveAttribute('href', `${BASE}${projectPath(entry.id)}`);
    }
    expect(screen.queryAllByRole('button', { name: new RegExp(`^Select project (${lanes.join('|')})$`) })).toHaveLength(0);
  });

  test('at reading zoom, the Project header and Phase chips beside the Task cards link to their pages', async () => {
    const { onOpenPath } = await renderMap(1);
    const phaseById = new Map(graph.phases.map(phase => [phase.id, phase]));
    const chips = [...document.querySelectorAll<HTMLAnchorElement>('.map-band-chip a.map-band-name')];
    const headers = [...document.querySelectorAll<HTMLAnchorElement>('.map-lane-header a.map-lane-name')];
    expect(chips.length).toBeGreaterThan(0);
    expect(headers.length).toBeGreaterThan(0);
    const phaseHrefs = new Set(graph.phases.filter(phase => phase.projectId).map(phase => `${BASE}${phasePath(phase.projectId!, phase.id)}`));
    const projectHrefs = new Set(graph.nodes.filter(node => node.phaseId && phaseById.get(node.phaseId)?.projectId)
      .map(node => `${BASE}${projectPath(phaseById.get(node.phaseId!)!.projectId!)}`));
    for (const chip of chips) expect(phaseHrefs.has(chip.getAttribute('href')!)).toBe(true);
    for (const header of headers) expect(projectHrefs.has(header.getAttribute('href')!)).toBe(true);
    expect(click(headers[0])).toBe(true);
    expect(onOpenPath).toHaveBeenCalledWith(headers[0].getAttribute('href')!.slice(BASE.length));
    expect(click(chips[0], { button: 0, ctrlKey: true })).toBe(false);
    expect(onOpenPath).toHaveBeenCalledTimes(1);
  });

  test('Phase and Project tiles link to their pages, from the read\'s own Phase rows', async () => {
    const { onOpenPath } = await renderMap(0.2);
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a.map-aggregate-select')];
    expect(links.length).toBeGreaterThan(0);
    // A tile stays a select-only button only when the Map cannot name its
    // page: a lane with no phased Task (and no directory given here) or the
    // lane of Tasks with no Project. Every other card or caption is a link.
    const unnamed = new Set(graph.nodes
      .filter(node => !graph.nodes.some(other => other.project === node.project
        && graph.phases.some(phase => phase.id === other.phaseId)))
      .map(node => `Select project ${node.project ?? 'No project'}`));
    expect(unnamed.size).toBeGreaterThan(0);
    const buttons = [...document.querySelectorAll('.map-container button.map-aggregate-select')]
      .map(button => button.getAttribute('aria-label')!);
    for (const label of buttons) expect(unnamed.has(label), label).toBe(true);
    const phaseById = new Map(graph.phases.map(phase => [phase.id, phase]));
    const expected = new Set<string>([
      ...graph.phases.filter(phase => phase.projectId).map(phase => `${BASE}${phasePath(phase.projectId!, phase.id)}`),
      ...[...new Set(graph.nodes.filter(node => node.phaseId && phaseById.get(node.phaseId)?.projectId)
        .map(node => phaseById.get(node.phaseId!)!.projectId!))].map(id => `${BASE}${projectPath(id)}`),
    ]);
    for (const link of links) expect(expected.has(link.getAttribute('href')!)).toBe(true);
    const link = links[0];
    expect(click(link)).toBe(true);
    expect(onOpenPath).toHaveBeenCalledWith(link.getAttribute('href')!.slice(BASE.length));
    expect(click(link, { button: 1 })).toBe(false);
    expect(onOpenPath).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Round 2 (E795/E796): middle-click is never cancelled, and at reading zoom a
// real pointer reaches the header and chip links.
// ---------------------------------------------------------------------------

describe('a middle-click (auxclick) on a Map opener is left to the browser', () => {
  const OPEN = { href: `${BASE}${phasePath('p-1', 'ph-1')}`, accessibleName: 'Open phase One of project P' };

  test('on a Task card', () => {
    const onOpen = vi.fn();
    renderCard(onOpen);
    expect(auxclick(document.querySelector('.task-card-map-open')!)).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('on a Project or Phase title and on a header or chip name', () => {
    const onOpen = vi.fn();
    render(<>
      <MapCardTitle label="One" accessibleName="Select" onSelect={() => {}} open={{ ...OPEN, onOpen }} />
      <MapPageLink className="map-band-name" open={{ ...OPEN, accessibleName: 'Open phase Two', onOpen }}>Two</MapPageLink>
    </>);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    for (const link of links) expect(auxclick(link)).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
  });

  test.each([
    ['reading zoom: Task cards, Project headers and Phase chips', 1, 'a.task-card-map-open, .map-lane-header a[href], .map-band-chip a[href]'],
    ['far zoom: Task shapes', 0.64, 'a.map-tile--shape'],
    ['overview: Project and Phase tiles', 0.2, 'a.map-aggregate-select'],
  ] as const)('on the recorded graph, %s', async (_name, scale, selector) => {
    fetchMock.mockImplementation(async () => ({
      ok: true, status: 200, headers: new Headers({ ETag: '"g-openers"' }), json: async () => graphTaskFixture,
    }) as unknown as Response);
    const { onOpenTask, onOpenPath } = await renderMap(scale);
    const openers = [...document.querySelectorAll(selector)];
    expect(openers.length).toBeGreaterThan(0);
    for (const opener of openers) expect(auxclick(opener), opener.className).toBe(false);
    expect(onOpenTask).not.toHaveBeenCalled();
    expect(onOpenPath).not.toHaveBeenCalled();
  });
});

/**
 * MapView.css's own cascade for `pointer-events`, resolved per element the way
 * the browser resolves it: among the rules whose selector the element matches,
 * the highest specificity wins, then the later rule; an element no rule names
 * inherits its parent's value; the initial value is `auto`. Selectors are
 * matched by the DOM itself (`Element.matches`); specificity counts ids,
 * classes, attributes and pseudo-classes, and element names.
 */
const MAP_CSS = readFileSync(join(__dirname, 'MapView.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function splitSelectorList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of list) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function specificity(selector: string): number {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)(?!is\(|where\(|not\()[\w-]+/g) ?? []).length;
  const types = (selector.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return ids * 10_000 + classes * 100 + types;
}

type PointerRule = { selector: string; value: string; specificity: number; order: number };
const POINTER_RULES: PointerRule[] = [];
{
  let order = 0;
  for (const block of MAP_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    order += 1;
    const declaration = /(?:^|;)\s*pointer-events\s*:\s*([^;!]+)/.exec(block[2]);
    if (!declaration) continue;
    for (const selector of splitSelectorList(block[1])) {
      POINTER_RULES.push({ selector, value: declaration[1].trim(), specificity: specificity(selector), order });
    }
  }
}

function pointerEventsOf(element: Element): string {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const inline = (node as HTMLElement).style?.pointerEvents;
    if (inline) return inline;
    let best: PointerRule | null = null;
    for (const rule of POINTER_RULES) {
      let hit = false;
      try { hit = node.matches(rule.selector); } catch { continue; }
      if (!hit) continue;
      if (!best || rule.specificity > best.specificity
        || (rule.specificity === best.specificity && rule.order > best.order)) best = rule;
    }
    if (best && best.value !== 'inherit') return best.value;
  }
  return 'auto';
}

describe('at reading zoom a real pointer reaches the header and chip links (E796)', () => {
  beforeEach(() => {
    fetchMock.mockImplementation(async () => ({
      ok: true, status: 200, headers: new Headers({ ETag: '"g-openers"' }), json: async () => graphTaskFixture,
    }) as unknown as Response);
  });

  test('every page link in a Project header or Phase chip takes the pointer; the boxes and their other ink stay passive', async () => {
    await renderMap(1);
    const boxes = [...document.querySelectorAll('.map-lane-header, .map-band-chip')];
    const links = boxes.flatMap(box => [...box.querySelectorAll('a[href]')]);
    // Both families are on screen, so neither half of the rule is vacuous.
    expect(links.some(link => link.closest('.map-lane-header'))).toBe(true);
    expect(links.some(link => link.closest('.map-band-chip'))).toBe(true);
    for (const box of boxes) expect(pointerEventsOf(box), box.className).toBe('none');
    for (const link of links) expect(pointerEventsOf(link), link.className).toBe('auto');
    // Only the links: a press on a counter, the ring or the goal still pans.
    for (const box of boxes) {
      for (const ink of box.querySelectorAll('*')) {
        if (ink.closest('a[href]')) continue;
        expect(pointerEventsOf(ink), ink.className).toBe('none');
      }
    }
  });

  test('the resolver reads the cascade it claims to read', () => {
    const box = document.createElement('div');
    box.className = 'map-lane-header';
    box.innerHTML = '<a class="map-lane-name" href="/x">x</a><span class="map-lane-count">1</span>';
    document.body.appendChild(box);
    expect(pointerEventsOf(box)).toBe('none');
    expect(pointerEventsOf(box.querySelector('span')!)).toBe('none');
    expect(pointerEventsOf(box.querySelector('a')!)).toBe('auto');
    box.querySelector('a')!.className = 'map-other-name';
    expect(pointerEventsOf(box.querySelector('a')!)).toBe('none');
    box.remove();
  });
});
