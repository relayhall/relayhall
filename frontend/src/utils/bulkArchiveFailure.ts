const MESSAGES: Record<string, string> = {
  FORBIDDEN: 'Lifecycle authority does not permit archival',
  LIFECYCLE_POLICY_DENIED: 'Lifecycle policy denied archival',
  ASSIGNMENT_REFERENCE_BUSY: 'Assignment references are busy',
  TASK_REVIEW_EVIDENCE_BUSY: 'Review evidence is busy',
  NOT_FOUND: 'Task not found', NOT_COMPLETED: 'Task is no longer completed',
  ERROR: 'Archive failed', BULK_ARCHIVE_FAILED: 'Bulk archive failed',
  REQUEST_FAILED: 'Request failed',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function bulkArchiveReason(code: unknown): { code: string; message: string } {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(MESSAGES, code)
    ? { code, message: MESSAGES[code] } : { code: 'ERROR', message: MESSAGES.ERROR };
}
export function bulkArchiveReference(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}
export function describeBulkArchiveFailures(failures: Array<{ code?: unknown; errorId?: unknown }>): string {
  const counts = new Map<string, number>();
  for (const failure of failures) {
    const { code } = bulkArchiveReason(failure.code);
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const groups = [...counts];
  return groups.slice(0, 3).map(([code, count]) => `${bulkArchiveReason(code).message}: ${count}`).join('; ')
    + (groups.length > 3 ? `; ${groups.slice(3).reduce((n, [, count]) => n + count, 0)} other failures` : '');
}
export type BulkArchiveOutcome = { id: string; archived: boolean; confirmed: boolean; code: string; references: string[] };
export function bulkArchiveOutcome(id: string, result: { archived?: unknown; code?: unknown; errorId?: unknown }, extraReferences: unknown[] = []): BulkArchiveOutcome {
  const archived = result.archived === true;
  return { id, archived, confirmed: typeof result.archived === 'boolean', code: archived ? (result.code === 'ALREADY_ARCHIVED' ? 'ALREADY_ARCHIVED' : 'ARCHIVED') : bulkArchiveReason(result.code).code,
    references: [...new Set([result.errorId, ...extraReferences].map(bulkArchiveReference).filter((ref): ref is string => ref !== null))] };
}
/** One tab-separated line per Task; the title leads when the page knew it (card 861605b5). */
export function copyBulkArchiveOutcomes(outcomes: BulkArchiveOutcome[], titles: Record<string, string> = {}): string {
  return outcomes.map(row => `${titles[row.id] ? `${titles[row.id]}\t` : ''}${row.id}\t${bulkArchiveOutcomeLabel(row)}\t${row.code}\t${row.references.join(', ')}`).join('\n');
}
/** Card 2bc7b303 (E960 item 3): one retry token per batch; the board keeps the
 * per-Task answer under it, so a same-key retry archives only what is left. */
export function bulkArchiveRetryKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `dashboard-bulk-archive-${crypto.randomUUID()}`
    : `dashboard-bulk-archive-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
const RETRYABLE = new Set(['ERROR', 'ASSIGNMENT_REFERENCE_BUSY', 'TASK_REVIEW_EVIDENCE_BUSY']);
function hasRetryableBulkFailure(data: unknown, doneKey: 'archived' | 'restored'): boolean {
  const results = data && typeof data === 'object' ? (data as { results?: unknown }).results : undefined;
  return Array.isArray(results) && results.some(row => row !== null && typeof row === 'object'
    && (row as Record<string, unknown>)[doneKey] !== true && RETRYABLE.has(String((row as { code?: unknown }).code)));
}
/** A batch answer worth one same-key retry: a Task failed for a passing reason. */
export function bulkArchiveShouldRetry(data: unknown): boolean {
  return hasRetryableBulkFailure(data, 'archived');
}
/** A bulk-unarchive answer worth one same-key retry: a Task failed for a passing reason. */
export function bulkUnarchiveShouldRetry(data: unknown): boolean {
  return hasRetryableBulkFailure(data, 'restored');
}
/** The expected-vs-actual read-back of one batch answer, as display lines (E537). */
export function bulkArchiveDriftLines(data: unknown): string[] {
  const readBack = data && typeof data === 'object' ? (data as { readBack?: unknown }).readBack : undefined;
  if (!readBack || typeof readBack !== 'object') return [];
  if ((readBack as { unavailable?: unknown }).unavailable === true) return ['Read-back unavailable: re-read these tasks'];
  const drift = (readBack as { drift?: unknown }).drift;
  if (!Array.isArray(drift)) return [];
  const text = (value: unknown) => (typeof value === 'string' ? value : value === null ? 'none' : '?');
  return drift.filter(row => row !== null && typeof row === 'object').map(row => {
    const r = row as { id?: unknown; field?: unknown; expected?: unknown; actual?: unknown };
    const id = bulkArchiveReference(r.id) ?? 'unknown task';
    const field = ['status', 'phaseId', 'updatedAt', 'history'].includes(String(r.field)) ? String(r.field) : 'field';
    return `${id} ${field}: expected ${text(r.expected)}, found ${text(r.actual)}`;
  });
}
export function bulkArchiveOutcomeLabel(row: BulkArchiveOutcome): string {
  return !row.confirmed ? 'Outcome not confirmed' : row.archived ? (row.code === 'ALREADY_ARCHIVED' ? 'Already archived' : 'Archived') : 'Not archived';
}
