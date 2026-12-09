// @vitest-environment jsdom
// The agent-write line (task activity contract v2) on the Kanban card and in
// the Map tile's agent slot: the three sentences, the label as text, the
// exact time, and a state that never rests on colour alone.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import type { Task } from '../../types/task';
import { TaskAgentWriteLine } from './TaskAgentWriteLine';
import { TaskCard } from './TaskCard';

afterEach(cleanup);
beforeEach(() => { vi.restoreAllMocks(); vi.spyOn(performance, 'now').mockReturnValue(1_000); });

const AT = '2026-11-12T12:00:00.000Z';
const write = (state: TaskAgentWrite['state'], ageMs = 180_000, by: TaskAgentWrite['by'] = { kind: 'connector', label: 'Relay Connector' }): TaskAgentWrite =>
  state === 'none' ? { state, at: null, by: null } : { state, at: AT, by, ageAtRead: ageMs, readAt: 1_000 };
const task = (status = 'in-progress') => ({ id: '44444444-4444-4444-8444-444444444444', title: 'Cut over the proxy', description: '', autoStart: false,
  blockedBy: [], status, priority: 'normal', subtasks: [], tags: [], links: [], created: '', updated: '' }) as unknown as Task;
const card = (props: { agentWrite?: TaskAgentWrite; status?: string }) => render(
  <MemoryRouter><TaskCard task={task(props.status)} agentWrite={props.agentWrite} onDragStart={vi.fn()} onDragEnd={vi.fn()}
    onUpdate={vi.fn()} onSubtaskTransition={vi.fn()} onDelete={vi.fn()} /></MemoryRouter>);
const tile = (mapAgent: TaskAgentWrite | null, status = 'in-progress', mapGlowNowMs?: number) => render(
  <MemoryRouter><TaskCard task={task(status)} density="map-detail" mapAgent={mapAgent} mapGlowNowMs={mapGlowNowMs}
    mapDetail={{ title: true, meta: true, progress: true, agentName: true }} onOpen={vi.fn()}
    onDragStart={vi.fn()} onDragEnd={vi.fn()} onUpdate={vi.fn()} onSubtaskTransition={vi.fn()} onDelete={vi.fn()} disableDrag /></MemoryRouter>);
const lineText = (container: HTMLElement) => container.querySelector('.task-agent-write-text')?.textContent;

test.each([
  ['active', 180_000, 'Agent wrote 3 min ago · Relay Connector'],
  ['active', 20_000, 'Agent wrote just now · Relay Connector'],
  ['stale', 2 * 3_600_000 + 60_000, 'No agent write for 2 h'],
  ['stale', 540_000, 'No agent write for 9 min'],
  ['none', 0, 'No agent write recorded'],
] as const)('an In Progress card says the %s state in the design\'s words (%i ms)', (state, age, words) => {
  const { container } = card({ agentWrite: write(state, age) });
  expect(lineText(container)).toBe(words);
  expect(container.querySelector('.task-agent-write')).toHaveAttribute('data-state', state);
});

test('the state is said by the words and by the dot\'s form, never by colour alone', () => {
  const forms = (['active', 'stale', 'none'] as const).map(state => {
    const { container, unmount } = card({ agentWrite: write(state, state === 'stale' ? 3_600_000 : 60_000) });
    const dot = container.querySelector('.task-agent-write-dot') as HTMLElement;
    const result = { dot: dot.className, hidden: dot.getAttribute('aria-hidden'), words: lineText(container) };
    unmount();
    return result;
  });
  expect(forms.map(form => form.dot)).toEqual(['task-agent-write-dot task-agent-write-dot--filled',
    'task-agent-write-dot task-agent-write-dot--hollow', 'task-agent-write-dot task-agent-write-dot--hollow']);
  expect(forms.every(form => form.hidden === 'true')).toBe(true);
  expect(new Set(forms.map(form => form.words)).size).toBe(3);
});

test('a hidden writer reads "an agent", and the time still shows', () => {
  const { container } = card({ agentWrite: write('active', 120_000, { kind: 'hidden', label: null }) });
  expect(lineText(container)).toBe('Agent wrote 2 min ago · an agent');
  expect(container.querySelector('time')).toHaveAttribute('datetime', AT);
});

test('a markup-shaped label is rendered as text, never as markup or a link', () => {
  const hostile = '<img src=x onerror="window.pwned=1"><a href="https://example.invalid/">Relay</a>';
  const { container } = card({ agentWrite: write('active', 60_000, { kind: 'agent', label: hostile }) });
  const line = container.querySelector('.task-agent-write') as HTMLElement;
  expect(line.querySelector('.task-agent-write-label')?.textContent).toBe(hostile);
  expect(line.querySelectorAll('img, a, script')).toHaveLength(0);
  expect(line.innerHTML).toContain('&lt;img');
});

test('the exact time is on hover and in the spoken words; a details surface makes it a tab stop', () => {
  const { container } = card({ agentWrite: write('stale', 3_600_000) });
  const line = container.querySelector('.task-agent-write') as HTMLElement;
  expect(line.getAttribute('title')).toMatch(/^Last agent write \d{1,2} November 2026\D+\d\d:\d\d by Relay Connector$/);
  expect(line.querySelector('.sr-only')?.textContent).toMatch(/^, last write \d{1,2} November 2026\D+\d\d:\d\d$/);
  // The board keeps one roving tab stop: the card's line adds none.
  expect(line.querySelector('time')?.hasAttribute('tabindex')).toBe(false);
  cleanup();
  const details = render(<TaskAgentWriteLine write={write('active', 60_000)} focusableTime />);
  const time = details.container.querySelector('time') as HTMLElement;
  expect(time).toHaveAttribute('tabindex', '0');
  expect(time.getAttribute('data-exact')).toMatch(/November 2026/);
});

test('the words say wrote, never running, working or alive', () => {
  for (const state of ['active', 'stale', 'none'] as const) {
    const { container, unmount } = card({ agentWrite: write(state, 600_000) });
    const line = container.querySelector('.task-agent-write') as HTMLElement;
    expect(`${line.textContent} ${line.getAttribute('title') ?? ''}`).not.toMatch(/running|working|alive/i);
    unmount();
  }
});

test('a Task the read said nothing about shows no line on its card, not "No agent write recorded"', () => {
  const { container } = card({});
  expect(container.querySelector('.task-agent-write')).toBeNull();
  expect(screen.queryByText(/No agent write/)).toBeNull();
});

test('the card no longer carries the Assignee heartbeat badge', () => {
  const { container } = card({ agentWrite: write('active') });
  expect(container.querySelector('.task-activity')).toBeNull();
  expect(screen.queryByText(/^Task activity:/)).toBeNull();
});

test('the Map slot says the same words with a dot, and the tile\'s opener is named with them', () => {
  const { container } = tile(write('active', 180_000));
  const slot = container.querySelector('.task-card-map-agent') as HTMLElement;
  expect(slot.querySelector('.task-card-map-agent-name')?.textContent).toBe('Agent wrote 3 min ago · Relay Connector');
  expect(slot.querySelector('.task-card-map-agent-dot')).toHaveAttribute('aria-hidden', 'true');
  expect(slot.querySelector('.sr-only')?.textContent).toMatch(/^Agent wrote 3 min ago · Relay Connector, last write /);
  expect(screen.getByRole('link').getAttribute('aria-label')).toMatch(/, Agent wrote 3 min ago · Relay Connector$/);
  expect(slot.textContent).not.toMatch(/working|running|alive/i);
});

test('the Map slot turns grey with a hollow ring when no agent wrote in nine minutes', () => {
  for (const state of ['stale', 'none'] as const) {
    const { container, unmount } = tile(write(state, 3_600_000));
    const slot = container.querySelector('.task-card-map-agent') as HTMLElement;
    expect(slot.className).toBe('task-card-map-agent task-card-map-agent--quiet');
    expect(slot.querySelector('.task-card-map-agent-dot')?.className).toBe('task-card-map-agent-dot task-card-map-agent-dot--hollow');
    expect(slot.querySelector('.task-card-map-agent-name')?.textContent).toBe(state === 'stale' ? 'No agent write for 1 h' : 'No agent write recorded');
    unmount();
  }
});

test('a Map tile outside In Progress, or with nothing read, has no agent slot', () => {
  const { container, unmount } = tile(write('active'), 'review');
  expect(container.querySelector('.task-card-map-agent')).toBeNull();
  unmount();
  expect(tile(null).container.querySelector('.task-card-map-agent')).toBeNull();
});

test('active-agent glow state reflects live write activity on map-tile and map-detail cards', () => {
  const nowMs = Date.parse(AT) + 30_000;
  const activeDetail = tile(write('active'), 'in-progress', nowMs);
  expect(activeDetail.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
  expect(activeDetail.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
  activeDetail.unmount();

  const reviewDetail = tile(write('active'), 'review', nowMs);
  expect(reviewDetail.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
  expect(reviewDetail.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
  reviewDetail.unmount();

  const activeFar = render(
    <MemoryRouter><TaskCard task={task('in-progress')} density="map-tile" mapAgent={write('active')} mapGlowNowMs={nowMs}
      mapDetail={{ title: true, meta: false, progress: true, agentName: false }} onOpen={vi.fn()}
      onDragStart={vi.fn()} onDragEnd={vi.fn()} onUpdate={vi.fn()} onSubtaskTransition={vi.fn()} onDelete={vi.fn()} disableDrag /></MemoryRouter>,
  );
  expect(activeFar.container.querySelector('article')).toHaveAttribute('data-agent-active', 'true');
  expect(activeFar.container.querySelector('article')).toHaveAttribute('data-agent-glow', 'api-write');
  activeFar.unmount();

  for (const [label, row, status] of [
    ['stale', write('stale', 3_600_000), 'in-progress'],
    ['none', write('none', 3_600_000), 'in-progress'],
    ['null', null, 'in-progress'],
    ['expired', write('active'), 'in-progress'],
    ['archived', write('active'), 'archived'],
  ] as const) {
    const res = tile(row, status, label === 'expired' ? Date.parse(AT) + 200_000 : nowMs);
    expect(res.container.querySelector('article'), label).toHaveAttribute('data-agent-active', 'false');
    res.unmount();
  }
});
