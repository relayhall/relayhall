// @vitest-environment jsdom
/**
 * E795: the Map card's Subtask bar is Task detail's bar.
 *
 * The outside anchor is Task detail itself: SubtaskList is rendered from real
 * Subtask rows and its bar is read back from the DOM; the Map card is rendered
 * from the per-state counts the graph read sends for the same rows, and its
 * bar must carry the same segments, classes, widths and offsets. The states
 * and their classes are taken from SUBTASK_PROGRESS_SEGMENTS, never a list
 * written here.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test } from 'vitest';

import type { Subtask, SubtaskStatus, Task } from '../../types/task';
import { SubtaskList } from './SubtaskList';
import {
  SUBTASK_NOT_STARTED_WORD,
  SUBTASK_PROGRESS_SEGMENTS,
  countSubtaskStatuses,
  subtaskBarLabel,
  subtaskCountsFromSummary,
  subtasksDone,
} from './SubtaskProgressBar';
import { TaskCard } from './TaskCard';

afterEach(cleanup);

/** Every state: each segment's state once more than the one before, plus empty. */
const STATES: SubtaskStatus[] = [...SUBTASK_PROGRESS_SEGMENTS.map(segment => segment.status), 'empty'];
const ROWS: Subtask[] = STATES.flatMap((status, index) => Array.from({ length: index + 1 }, (_, n) => ({
  id: `${status}-${n}`, text: `${status} ${n}`, status,
}) as unknown as Subtask));

const TASK = {
  id: '00000000-0000-4000-8000-0000000000e7', title: 'Segmented bar', status: 'in-progress',
  priority: 'normal', project: 'Example', subtasks: [],
} as unknown as Task;

/** The bar's segments as drawn: class list, width and offset, in DOM order. */
const segmentsOf = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('.subtask-progress-bar > .subtask-progress-fill')]
  .map(element => ({ className: element.className, width: element.style.width, left: element.style.left }));

const renderMapCard = (progress: { done: number; total: number; byStatus?: Record<string, number> }) => render(
  <MemoryRouter>
    <TaskCard task={TASK} density="map-detail" mapProgress={progress}
      mapDetail={{ title: true, meta: true, progress: true, agentName: true }}
      onOpen={() => {}} onDragStart={() => {}} onDragEnd={() => {}}
      onUpdate={() => {}} onSubtaskTransition={async () => {}} onDelete={() => {}} disableDrag />
  </MemoryRouter>,
);

/** What the graph read sends for ROWS: done (completed or skipped), total and a count per state. */
const wireProgress = () => {
  const byStatus: Record<string, number> = {};
  for (const row of ROWS) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  return {
    done: ROWS.filter(row => row.status === 'completed' || row.status === 'skipped').length,
    total: ROWS.length,
    byStatus,
  };
};

describe('the Map card draws the Task detail bar (E795)', () => {
  test('same segments, classes, widths and offsets as Task detail, for every state', () => {
    const detail = render(<SubtaskList subtasks={ROWS} readOnly />);
    const expected = segmentsOf(detail.container);
    detail.unmount();
    // Non-vacuity: Task detail draws one segment per state of the shared table,
    // each with a share of its own.
    expect(expected.map(segment => segment.className))
      .toEqual(SUBTASK_PROGRESS_SEGMENTS.map(segment => `subtask-progress-fill ${segment.className}`));
    expect(new Set(expected.map(segment => segment.width)).size).toBe(SUBTASK_PROGRESS_SEGMENTS.length);

    const card = renderMapCard(wireProgress());
    expect(segmentsOf(card.container)).toEqual(expected);
  });

  test('the card names the bar with every state it shows, in Task detail\'s words', () => {
    renderMapCard(wireProgress());
    const bar = document.querySelector('.task-card-map-progress')!;
    expect(bar).toHaveAttribute('role', 'img');
    const label = bar.getAttribute('aria-label') ?? '';
    const counts = countSubtaskStatuses(ROWS);
    expect(label.startsWith(`${subtasksDone(counts)} of ${ROWS.length} subtasks done`)).toBe(true);
    for (const segment of SUBTASK_PROGRESS_SEGMENTS) {
      expect(label).toContain(`${counts[segment.status]} ${segment.word}`);
    }
    expect(label).toContain(`${counts.empty} ${SUBTASK_NOT_STARTED_WORD}`);
    expect(label).toBe(subtaskBarLabel(counts, ROWS.length));
  });

  test('the words Task detail says for each count are the shared table\'s words', () => {
    render(<SubtaskList subtasks={ROWS} readOnly />);
    const spoken = [...document.querySelectorAll('.subtask-progress-text .sr-only')].map(node => node.textContent?.trim());
    for (const segment of SUBTASK_PROGRESS_SEGMENTS) expect(spoken).toContain(segment.word);
    expect(spoken).toContain(SUBTASK_NOT_STARTED_WORD);
  });

  test('a moved Subtask moves its segment: in progress to review keeps done, changes the bar', () => {
    const before = renderMapCard({ done: 1, total: 3, byStatus: { completed: 1, 'in-progress': 1, empty: 1 } });
    const first = segmentsOf(before.container);
    before.unmount();
    const after = renderMapCard({ done: 1, total: 3, byStatus: { completed: 1, review: 1, empty: 1 } });
    expect(segmentsOf(after.container)).not.toEqual(first);
    const review = SUBTASK_PROGRESS_SEGMENTS.find(segment => segment.status === 'review')!;
    expect(after.container.querySelector(`.${review.className}`)).toHaveStyle({ width: `${(1 / 3) * 100}%` });
  });

  test('a summary without per-state counts still draws its done share as completed', () => {
    const counts = subtaskCountsFromSummary({ done: 2, total: 5 });
    expect(counts.completed).toBe(2);
    expect(counts.empty).toBe(3);
    expect(Object.values(counts).reduce((sum, value) => sum + value, 0)).toBe(5);
  });
});
