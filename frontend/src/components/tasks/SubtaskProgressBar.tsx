import React from 'react';
import type { Subtask, SubtaskStatus } from '../../types/task';
import './SubtaskList.css';

/**
 * THE SUBTASK PROGRESS BAR: ONE STATUS MAPPING FOR EVERY SURFACE THAT DRAWS IT.
 *
 * Task detail draws its Subtasks as a bar of coloured segments, one per state,
 * and the Map card draws the same bar (E795). Both read the order, the class
 * (and so the colour) and the words of each segment from this table, so the
 * two cannot drift into two colour tables. The state with no segment of its
 * own ('empty', not started) is the unfilled track behind the segments.
 */
export interface SubtaskSegment {
  status: Exclude<SubtaskStatus, 'empty'>;
  /** The fill class; its colour lives in SubtaskList.css. */
  className: string;
  /** What a screen reader says after the count, e.g. "2 in progress". */
  word: string;
}

export const SUBTASK_PROGRESS_SEGMENTS: readonly SubtaskSegment[] = [
  { status: 'completed', className: 'subtask-progress-completed', word: 'completed' },
  { status: 'skipped', className: 'subtask-progress-skipped', word: 'skipped' },
  { status: 'review', className: 'subtask-progress-review', word: 'to be reviewed' },
  { status: 'in-progress', className: 'subtask-progress-in-progress', word: 'in progress' },
  { status: 'stuck', className: 'subtask-progress-blocked', word: 'stuck' },
];

/** The word for the unfilled track: Subtasks nobody has started. */
export const SUBTASK_NOT_STARTED_WORD = 'not started';

export type SubtaskStatusCounts = Record<SubtaskStatus, number>;

export const emptySubtaskCounts = (): SubtaskStatusCounts => ({
  empty: 0, 'in-progress': 0, review: 0, stuck: 0, skipped: 0, completed: 0,
});

/** A Subtask's effective state (handles the legacy field and old state names). */
export function subtaskStatusOf(subtask: Pick<Subtask, 'status' | 'completed'>): SubtaskStatus {
  const status = subtask.status as string | undefined;
  if (!status) return subtask.completed ? 'completed' : 'empty';
  if (status === 'in_review') return 'review';
  return status as SubtaskStatus;
}

/** Count Subtasks by state. */
export function countSubtaskStatuses(
  subtasks: ReadonlyArray<Pick<Subtask, 'status' | 'completed'>>,
): SubtaskStatusCounts {
  const counts = emptySubtaskCounts();
  for (const subtask of subtasks) {
    const status = subtaskStatusOf(subtask);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

/**
 * Counts from a progress summary (the Map's read carries counts, not rows).
 * A summary without per-state counts can only say how many are done: those
 * are drawn completed and the rest not started.
 */
export function subtaskCountsFromSummary(summary: {
  done: number; total: number; byStatus?: Partial<Record<string, number>> | null;
}): SubtaskStatusCounts {
  const counts = emptySubtaskCounts();
  if (summary.byStatus) {
    for (const status of Object.keys(counts) as SubtaskStatus[]) {
      const value = Number(summary.byStatus[status] ?? 0);
      counts[status] = Number.isFinite(value) && value > 0 ? value : 0;
    }
    return counts;
  }
  counts.completed = Math.max(0, summary.done);
  counts.empty = Math.max(0, summary.total - summary.done);
  return counts;
}

/** Done means finished either way: completed or skipped. */
export const subtasksDone = (counts: SubtaskStatusCounts): number => counts.completed + counts.skipped;

/**
 * The bar said out loud: "3 of 5 subtasks done: 2 completed, 1 skipped,
 * 1 in progress, 1 not started". States that are zero stay quiet.
 */
export function subtaskBarLabel(counts: SubtaskStatusCounts, total: number): string {
  const parts = SUBTASK_PROGRESS_SEGMENTS
    .filter(segment => counts[segment.status] > 0)
    .map(segment => `${counts[segment.status]} ${segment.word}`);
  if (counts.empty > 0) parts.push(`${counts.empty} ${SUBTASK_NOT_STARTED_WORD}`);
  const head = `${subtasksDone(counts)} of ${total} subtasks done`;
  return parts.length > 0 ? `${head}: ${parts.join(', ')}` : head;
}

/**
 * The bar itself. Hidden from assistive technology: each caller names it
 * (Task detail with its spoken counts beside it, the Map card with its label).
 */
export const SubtaskProgressBar: React.FC<{ counts: SubtaskStatusCounts; total: number }> = ({ counts, total }) => {
  let offset = 0;
  return (
    <div className="subtask-progress-bar" aria-hidden="true">
      {SUBTASK_PROGRESS_SEGMENTS.map(segment => {
        const left = offset;
        const count = counts[segment.status] ?? 0;
        offset += count;
        return (
          <div
            key={segment.status}
            className={`subtask-progress-fill ${segment.className}`}
            data-status={segment.status}
            style={{
              width: `${total > 0 ? (count / total) * 100 : 0}%`,
              left: `${total > 0 ? (left / total) * 100 : 0}%`,
            }}
          />
        );
      })}
    </div>
  );
};
