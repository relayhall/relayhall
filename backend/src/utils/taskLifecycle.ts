// taskLifecycle.ts — lifecycle-gate helpers for task creation/status moves.
//
// Part of the "Lifecycle gates" work (task 557acae8):
//  - autoStart must be an explicit opt-in (default FALSE) so freshly created
//    tasks are never silently picked up by the orchestration loop.
//  - Moving ideas -> todo without a definitionOfDone yields a WARNING (not a
//    block) so humans/agents are nudged to define done-ness before a task
//    becomes eligible for pickup.

/**
 * Resolve the autoStart value for task creation.
 * Missing / null / anything not explicitly true resolves to FALSE.
 * Accepts boolean true or the string 'true' (lenient for CLI/HTTP clients).
 */
export function resolveCreateAutoStart(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * True when a definitionOfDone value is meaningfully present:
 * a non-empty string or a non-empty array of non-empty strings.
 */
export function hasDefinitionOfDone(dod: unknown): boolean {
  if (typeof dod === 'string') return dod.trim().length > 0;
  if (Array.isArray(dod)) return dod.some(item => typeof item === 'string' ? item.trim().length > 0 : item != null);
  return false;
}

/**
 * Returns a warning string when a task is being moved ideas -> todo without a
 * definitionOfDone; undefined otherwise. Non-blocking by design.
 */
export function dodWarningForStatusChange(
  oldStatus: string | undefined,
  newStatus: string | undefined,
  definitionOfDone: unknown
): string | undefined {
  if (oldStatus !== 'ideas' || newStatus !== 'todo') return undefined;
  if (hasDefinitionOfDone(definitionOfDone)) return undefined;
  return 'Task moved ideas -> todo without a definitionOfDone. Add one (relayhall update <id> --definition-of-done ...) so pickup/review gates have acceptance criteria.';
}

/** Only a pure planning status write can use the bounded Shepherd exception.
 * This classifies shape, never authority; current source state is checked under
 * the task row lock. Same-state retries still require the full authority. */
export function isPlanningTaskStatusPatch(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 1 && Object.prototype.hasOwnProperty.call(row, 'status')
    && (row.status === 'ideas' || row.status === 'todo');
}

/** Shape only: the manager rechecks actual human authority under the Task lock. */
export function isTaskArchivePatch(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const row = value as Record<string, unknown>;
  return row.status === 'archived' && Object.keys(row).every(key => key === 'status' || key === 'archiveReason')
    && (row.archiveReason === undefined || typeof row.archiveReason === 'string');
}

/** Shape-only classification for whole-Task approval. Mixed payloads retain
 * ordinary write authorization and cannot use the bounded Verifier path. */
export function isTaskCompletionPatch(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const row = value as Record<string, unknown>;
  return row.status === 'completed'
    && Object.keys(row).every((key) => key === 'status' || key === 'feedback')
    && (row.feedback === undefined || typeof row.feedback === 'string');
}

/** Shape-only classification for Verifier return from review to the worker
 *  with feedback in one atomic write (CC-5 §3.6). Mixed payloads retain
 *  ordinary write authorization (VERIFIER_ACT_CAP for verifier Agents). */
export function isTaskVerifierReturnPatch(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  return keys.length === 2
    && Object.prototype.hasOwnProperty.call(row, 'status')
    && Object.prototype.hasOwnProperty.call(row, 'feedback')
    && (row.status === 'todo' || row.status === 'in-progress')
    && typeof row.feedback === 'string'
    && row.feedback.trim().length > 0;
}
