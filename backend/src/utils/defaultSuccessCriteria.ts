/**
 * Built-in baseline success criteria synthesis (`f4c8c785`).
 *
 * When a Task stores no custom `success_criteria` or `definition_of_done`,
 * synthesize deterministic generic review criteria comparing deliverables
 * against the Task Description, Subtasks (if any), and linked evidence while
 * keeping custom vs default provenance explicit (`usingDefaultCriteria`).
 */

export interface ResolvedSuccessCriteria {
  items: string[];
  customCount: number;
  usingDefaultCriteria: boolean;
}

export function normalizeCriteriaList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return normalizeCriteriaList(parsed);
        }
      } catch {
        // Fall through to delimiter splitting for plain text strings.
      }
    }
    return trimmed
      .split(/\n|;/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function buildDefaultSuccessCriteria(task: {
  title?: string | null;
  description?: string | null;
  subtasks?: ReadonlyArray<unknown> | null;
  subtaskCount?: number | null;
}): string[] {
  const hasDescription = typeof task.description === 'string' && task.description.trim().length > 0;
  const subtaskCount = typeof task.subtaskCount === 'number' && Number.isFinite(task.subtaskCount)
    ? Math.max(0, Math.floor(task.subtaskCount))
    : Array.isArray(task.subtasks)
      ? task.subtasks.length
      : 0;

  const criteria: string[] = [
    hasDescription
      ? 'Compare deliverables against the Task Description and confirm all stated requirements are met.'
      : 'Verify deliverables match the stated Task goal and scope.',
  ];
  if (subtaskCount > 0) {
    criteria.push(`Verify all ${subtaskCount} Subtask(s) are completed, skipped, or scoped accurately for review.`);
  }
  criteria.push('Confirm linked Report / evidence clearly documents changes and checks run.');
  return criteria;
}

export function resolveEffectiveSuccessCriteria(input: {
  successCriteria?: unknown;
  success_criteria?: unknown;
  definitionOfDone?: unknown;
  definition_of_done?: unknown;
  title?: string | null;
  description?: string | null;
  subtasks?: ReadonlyArray<unknown> | null;
  subtaskCount?: number | null;
}): ResolvedSuccessCriteria {
  const fromSuccess = normalizeCriteriaList(input.successCriteria ?? input.success_criteria);
  const custom = fromSuccess.length > 0
    ? fromSuccess
    : normalizeCriteriaList(input.definitionOfDone ?? input.definition_of_done);

  if (custom.length > 0) {
    return {
      items: custom,
      customCount: custom.length,
      usingDefaultCriteria: false,
    };
  }

  return {
    items: buildDefaultSuccessCriteria(input),
    customCount: 0,
    usingDefaultCriteria: true,
  };
}
