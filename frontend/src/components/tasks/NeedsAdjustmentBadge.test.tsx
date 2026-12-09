// @vitest-environment jsdom
/**
 * Card e8abb985 OL-2c (design v0.2 §4.4, C2): the small "Needs adjustment"
 * badge on the board card. It reads only the list flag
 * `executionNeedsAdjustment` (true/false, no detail), so it says nothing of
 * which role or why. Audited with axe (contrast is judged by the theme gates).
 */
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Task } from '../../types/task';
import { TaskCard } from './TaskCard';
import { NEEDS_ADJUSTMENT_BADGE_TEXT } from './RoleNeedsAdjustmentNotice';

vi.setConfig({ testTimeout: 30_000 });
afterEach(cleanup);

const baseTask = (fields: Partial<Task>): Task => ({
  id: '11111111-1111-4111-8111-111111111111', title: 'Run the playbook', description: '', sessionRefs: [], autoCreated: false,
  autoStart: true, blockedBy: [], status: 'todo', priority: 'normal', subtasks: [], tags: [], links: [], created: '', updated: '',
  ...fields,
} as Task);
const card = (task: Task) => render(<MemoryRouter><TaskCard task={task} onDragStart={vi.fn()} onDragEnd={vi.fn()} onUpdate={vi.fn()} onSubtaskTransition={vi.fn()} onDelete={vi.fn()} /></MemoryRouter>);

describe('Needs adjustment badge on the board card (OL-2c)', () => {
  test('shows for a flagged Task, with no role or descriptor detail', async () => {
    const { container } = card(baseTask({ executionNeedsAdjustment: true }));
    const badge = screen.getByText(NEEDS_ADJUSTMENT_BADGE_TEXT);
    expect(badge).toHaveClass('needs-adjustment-badge');
    expect(badge.textContent).toBe('Needs adjustment');
    expect(badge.getAttribute('title') ?? '').not.toMatch(/Assignee|Shepherd|Verifier|v\d/);
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(result.violations).toEqual([]);
  });

  test('is absent when the flag is false or missing', () => {
    card(baseTask({ executionNeedsAdjustment: false }));
    expect(screen.queryByText(NEEDS_ADJUSTMENT_BADGE_TEXT)).toBeNull();
    cleanup();
    card(baseTask({}));
    expect(screen.queryByText(NEEDS_ADJUSTMENT_BADGE_TEXT)).toBeNull();
  });
});
