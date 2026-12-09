// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ACTIVE_WORK_VISIBLE, ActiveWorkPreview } from './ActiveWorkPreview';

let tasks: unknown[] = [];
/** The agent-writes answer (contract v2) per Task id; an id absent here is omitted from the answer. */
let writes: Record<string, unknown> = {};
let writesStatus = 200;

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes('/tasks/agent-writes?ids=')) {
      if (writesStatus !== 200) return new Response(JSON.stringify({ success: false, code: 'TASK_AGENT_WRITES_UNAVAILABLE' }), { status: writesStatus });
      const ids = url.split('ids=')[1].split(',');
      return new Response(JSON.stringify({ success: true, observedAt: OBSERVED, staleAfterMs: 540000,
        writes: ids.filter(id => id in writes).map(id => writes[id]) }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, tasks }), { status: 200 });
  }),
}));

const OBSERVED = '2026-11-12T12:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(OBSERVED) - minutes * 60_000).toISOString();
const wrote = (taskId: string, minutes: number, label = 'Relay') => ({ taskId, state: minutes < 9 ? 'active' : 'stale', at: at(minutes), by: { kind: 'connector', label } });
const none = (taskId: string) => ({ taskId, state: 'none', at: null, by: null });

const makeTasks = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `task-${i + 1}`,
    title: `Working task ${i + 1}`,
    status: 'in-progress',
    priority: 'normal',
    project: 'RelayHall',
    subtasks: [],
    updated: '2026-11-10T10:00:00.000Z',
  }));

async function renderPanel(count: number) {
  tasks = makeTasks(count);
  const view = render(
    <MemoryRouter>
      <ActiveWorkPreview />
    </MemoryRouter>
  );
  await screen.findByText('Working task 1');
  return view;
}

const titles = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('.active-work-task-item-title')).map(n => n.textContent);

afterEach(() => { cleanup(); writes = {}; writesStatus = 200; });

describe('Currently working on caps its list (E828)', () => {
  test('the cap is 8', () => {
    expect(ACTIVE_WORK_VISIBLE).toBe(8);
  });

  test.each([1, 8])('%i item(s): all shown, no toggle button', async (count) => {
    const { container } = await renderPanel(count);
    expect(titles(container)).toHaveLength(count);
    expect(screen.queryByRole('button', { name: /show/i })).toBeNull();
  });

  test('9 items: 8 shown and "Show 1 more"', async () => {
    const { container } = await renderPanel(9);
    expect(titles(container)).toHaveLength(8);
    expect(screen.getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
  });

  test('31 items: heading keeps the full total, 8 shown in order, "Show 23 more"', async () => {
    const { container } = await renderPanel(31);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Currently working on (31)');
    expect(titles(container)).toEqual(Array.from({ length: 8 }, (_, i) => `Working task ${i + 1}`));
    const button = screen.getByRole('button', { name: 'Show 23 more' });
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  test('click expands to all 31 and offers "Show fewer"; a second click collapses', async () => {
    const user = userEvent.setup();
    const { container } = await renderPanel(31);
    await user.click(screen.getByRole('button', { name: 'Show 23 more' }));

    expect(titles(container)).toHaveLength(31);
    expect(titles(container)[30]).toBe('Working task 31');
    const fewer = screen.getByRole('button', { name: 'Show fewer' });
    expect(fewer).toHaveAttribute('aria-expanded', 'true');
    expect(fewer).toHaveFocus();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('(31)');
    expect(fewer.getAttribute('aria-controls')).toBe(container.querySelector('.active-work-task-list')?.id);

    await user.click(fewer);
    expect(titles(container)).toHaveLength(8);
    const more = screen.getByRole('button', { name: 'Show 23 more' });
    expect(more).toHaveFocus();
    expect(within(container).getAllByRole('heading', { level: 3 })).toHaveLength(8);
  });

  test('the toggle is keyboard operable', async () => {
    const user = userEvent.setup();
    const { container } = await renderPanel(12);
    screen.getByRole('button', { name: 'Show 4 more' }).focus();
    await user.keyboard('{Enter}');
    expect(titles(container)).toHaveLength(12);
  });
});
describe('Currently working on, by agent write (contract v2)', () => {
  const rowsOf = (container: HTMLElement) => Array.from(container.querySelectorAll('.active-work-task-list > *'))
    .map(node => node.classList.contains('active-work-agent-divider') ? '|divider|'
      : `${node.querySelector('.active-work-task-item-title')?.textContent}: ${node.querySelector('.task-agent-write-text')?.textContent ?? '-'}`);

  test('freshest agent write first, with the writer named on each row', async () => {
    writes = { 'task-1': none('task-1'), 'task-2': wrote('task-2', 120), 'task-3': wrote('task-3', 5, 'Hermes'), 'task-4': wrote('task-4', 1) };
    const { container } = await renderPanel(4);
    await waitFor(() => expect(container.querySelector('.task-agent-write')).not.toBeNull());
    expect(titles(container)).toEqual(['Working task 4', 'Working task 3', 'Working task 2', 'Working task 1']);
    expect(rowsOf(container).filter(row => row !== '|divider|')).toEqual([
      'Working task 4: Agent wrote 1 min ago · Relay',
      'Working task 3: Agent wrote 5 min ago · Hermes',
      'Working task 2: No agent write for 2 h',
      'Working task 1: No agent write recorded',
    ]);
  });

  test('a divider sits at nine minutes, between the fresh writes and the rest', async () => {
    writes = { 'task-1': wrote('task-1', 2), 'task-2': wrote('task-2', 8), 'task-3': wrote('task-3', 9), 'task-4': none('task-4') };
    const { container } = await renderPanel(4);
    await waitFor(() => expect(container.querySelector('.task-agent-write')).not.toBeNull());
    expect(rowsOf(container)).toEqual([
      'Working task 1: Agent wrote 2 min ago · Relay',
      'Working task 2: Agent wrote 8 min ago · Relay',
      '|divider|',
      'Working task 3: No agent write for 9 min',
      'Working task 4: No agent write recorded',
    ]);
    expect(screen.getByRole('separator', { name: 'No agent write in the last 9 minutes' })).toBeInTheDocument();
  });

  test('a Task the answer omitted shows no line and sorts after what was answered', async () => {
    writes = { 'task-2': wrote('task-2', 3) };
    const { container } = await renderPanel(3);
    await waitFor(() => expect(container.querySelector('.task-agent-write')).not.toBeNull());
    expect(rowsOf(container)).toEqual(['Working task 2: Agent wrote 3 min ago · Relay', 'Working task 1: -', 'Working task 3: -']);
    expect(screen.queryByText('No agent write recorded')).toBeNull();
  });

  test('the fixed 503 leaves the list in the server order with no line and no divider', async () => {
    writesStatus = 503;
    const { container } = await renderPanel(3);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(rowsOf(container)).toEqual(['Working task 1: -', 'Working task 2: -', 'Working task 3: -']);
  });

  test('the exact time of each write is reachable from the keyboard', async () => {
    writes = { 'task-1': wrote('task-1', 4) };
    const { container } = await renderPanel(1);
    await waitFor(() => expect(container.querySelector('.task-agent-write')).not.toBeNull());
    const time = container.querySelector('.task-agent-write time') as HTMLElement;
    expect(time).toHaveAttribute('tabindex', '0');
    expect(time).toHaveAttribute('datetime', at(4));
    expect(time.getAttribute('data-exact')).toMatch(/November 2026/);
  });

  test('E1489: active task items link via real <a href> anchors for middle-click and Ctrl-click', async () => {
    writes = { 'task-1': wrote('task-1', 2) };
    await renderPanel(2);
    const link = await screen.findByRole('link', { name: 'Working task 1' });
    expect(link).toHaveAttribute('href', '/tasks/task-1');
  });
});