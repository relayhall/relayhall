/**
 * Review-evidence supersession link (review fix RF-2, owner ruling E762).
 *
 * The automated Verifier treats an older failing Report as superseded only
 * through a Task Reference of kind `report` whose `metadata` carries this key,
 * naming the superseded Report. Recording one is a VERIFY act: only the
 * Task's Verifier or the account owner/Main may write it, never an identity
 * that implements or executes the Task. The point stage classifies the write
 * as `verify` from this predicate; the handler repeats the exact rule.
 */
export const SUPERSEDES_REPORT_METADATA_KEY = 'supersedesReportId';

/** Does this Task Reference request body ask to record a supersession link? */
export function isSupersessionLinkBody(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const metadata = (body as { metadata?: unknown }).metadata;
  return Boolean(metadata) && typeof metadata === 'object' && !Array.isArray(metadata)
    && Object.prototype.hasOwnProperty.call(metadata, SUPERSEDES_REPORT_METADATA_KEY);
}
