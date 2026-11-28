// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { Task } from '../../types/task';
import type { TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import { TaskActivityBadge } from './TaskActivityBadge';
import { TaskCard } from './TaskCard';
afterEach(cleanup);
const badgeOf = (phrase: string) => screen.getByText(phrase).closest('.task-activity') as HTMLElement;
test.each(['active', 'idle', 'stale', 'unknown', 'unavailable'] as const)('activity %s has accessible words and observation evidence only when present', state => {
  const receivedAt = state === 'unknown' || state === 'unavailable' ? null : '2026-10-06T12:00:00Z';
  const { container } = render(<TaskActivityBadge activity={{ state, receivedAt }} />);
  expect(badgeOf(`Task activity: ${state[0].toUpperCase()+state.slice(1)}`)).toBeInTheDocument();
  expect(container.querySelector('time')?.getAttribute('datetime') ?? null).toBe(receivedAt);
});
// Owner answer Q2 A: the board card shows the agent-write line (contract v2)
// in place of this badge, which stays on Task details. The card cases below
// keep their names and now hold the card to the line.
const write = (state: 'active' | 'stale' | 'none'): TaskAgentWrite => state === 'none'
  ? { state, at: null, by: null }
  : { state, at: '2026-10-06T12:00:00Z', by: { kind: 'connector', label: 'Relay' }, ageAtRead: state === 'active' ? 60_000 : 3_600_000, readAt: performance.now() };
const cardProps = { onDragStart: vi.fn(), onDragEnd: vi.fn(), onUpdate: vi.fn(), onSubtaskTransition: vi.fn(), onDelete: vi.fn() };

test('legacy session and lifecycle cannot turn a board card into running', () => {
  const task = { id: '11111111-1111-4111-8111-111111111111', title: 'Legacy worker', description: '', sessionRefs: [], autoCreated: false, autoStart: false, blockedBy: [], status: 'in-progress', priority: 'high', subtasks: [], tags: [], links: [], created: '', updated: '', executionMode: 'interactive', acpSessionKey: 'old-session', activeAgent: { name: 'Old agent', sessionKey: 'old-session' } } as Task;
  const { container, rerender } = render(<MemoryRouter><TaskCard task={task} {...cardProps} /></MemoryRouter>);
  // Nothing read: no line at all, and nothing inferred from the session or the status.
  expect(container.querySelector('.task-agent-write')).toBeNull();
  expect(screen.queryByText(/Agent wrote|Running|Old agent/)).toBeNull();
  rerender(<MemoryRouter><TaskCard task={task} agentWrite={write('stale')} {...cardProps} /></MemoryRouter>);
  expect(screen.getByText('No agent write for')).toBeInTheDocument();
  expect(screen.queryByText(/Agent wrote|Running/)).toBeNull();
});

test('the agent-write line adds no tab stop to a card and reads as words with its write time', () => {
  const task = { id: '22222222-2222-4222-8222-222222222222', title: 'Keyboard card', description: '', autoCreated: false, autoStart: false, blockedBy: [], status: 'in-progress', priority: 'high', subtasks: [], tags: [], links: [], created: '', updated: '' } as unknown as Task;
  const { container, rerender } = render(<MemoryRouter><TaskCard task={task} {...cardProps} /></MemoryRouter>);
  const focusable = 'a[href],button,input,select,textarea,[tabindex]';
  const before = [...container.querySelectorAll(focusable)].length;
  rerender(<MemoryRouter><TaskCard task={task} agentWrite={write('active')} {...cardProps} /></MemoryRouter>);
  const line = container.querySelector('.task-agent-write') as HTMLElement;
  expect(line.querySelectorAll(focusable)).toHaveLength(0);
  expect([...container.querySelectorAll(focusable)]).toHaveLength(before);
  expect(line).toHaveTextContent(/^Agent wrote 1 min ago · Relay, last write /);
  expect(line.querySelector('time')).toHaveAttribute('datetime', '2026-10-06T12:00:00Z');
});
// Card 30d198df (3). ARIA 1.2 prohibits aria-label on a role-less (generic)
// element, so a screen reader may not announce it; the words carry the name.
test('no element of the badge names itself with aria-label without a role; its words name it once', () => {
  for (const state of ['active', 'idle', 'stale', 'unknown', 'unavailable'] as const) {
    const { container, unmount } = render(<TaskActivityBadge activity={{ state, receivedAt: null }} />);
    const badge = container.querySelector('.task-activity') as HTMLElement;
    expect([badge, ...badge.querySelectorAll('*')].filter(node => node.hasAttribute('aria-label') && !node.hasAttribute('role'))).toEqual([]);
    const label = state[0].toUpperCase() + state.slice(1);
    expect(badge.querySelector('.sr-only')).toHaveTextContent(`Task activity: ${label}`);
    // The short visible word is hidden from assistive technology, so the name is read once.
    expect([...badge.querySelectorAll('[aria-hidden="true"]')].map(node => node.textContent)).toEqual(['', label]);
    unmount();
  }
});

// Card 30d198df (2). Outside In Progress no worker holds the Task, so the
// board does not read it and the card shows no line and no badge, whatever
// value it is handed.
test.each(['ideas', 'todo', 'review', 'stuck', 'completed', 'archived'])('a %s card shows no activity badge and takes no activity style', status => {
  const task = { id: '33333333-3333-4333-8333-333333333333', title: 'Not in progress', description: '', autoStart: false, blockedBy: [], status, priority: 'normal', subtasks: [], tags: [], links: [], created: '', updated: '' } as unknown as Task;
  for (const state of ['active', 'stale', 'none'] as const) {
    const { container, unmount } = render(<MemoryRouter><TaskCard task={task} agentWrite={write(state)} {...cardProps} /></MemoryRouter>);
    expect(container.querySelector('.task-agent-write, .task-activity')).toBeNull();
    expect(screen.queryByText(/agent write|Agent wrote|^Task activity:/)).toBeNull();
    unmount();
  }
});

test('an In Progress card shows its agent-write line', () => {
  const task = { id: '44444444-4444-4444-8444-444444444444', title: 'Working', description: '', autoStart: false, blockedBy: [], status: 'in-progress', priority: 'normal', subtasks: [], tags: [], links: [], created: '', updated: '' } as unknown as Task;
  const { container } = render(<MemoryRouter><TaskCard task={task} agentWrite={write('active')} {...cardProps} /></MemoryRouter>);
  expect(container.querySelector('.task-agent-write--active')).not.toBeNull();
  expect(container.querySelector('.task-activity')).toBeNull();
});
test('at narrow width the badge wraps instead of overflowing the card', () => {
  const css = readFileSync(resolve(__dirname, 'TaskActivityBadge.css'), 'utf8').replace(/\s+/g, ' ');
  expect(css).toMatch(/\.task-activity \{[^}]*flex-wrap: wrap;[^}]*min-width: 0;/);
  expect(css).toMatch(/\.task-activity time \{[^}]*overflow-wrap: anywhere;/);
});
