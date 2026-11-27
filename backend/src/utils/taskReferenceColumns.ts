/**
 * Card f3322b25 (E767, design section 3): the columns a Task Reference read
 * returns. A fixed list, the columns the table had before the unlink columns,
 * so the unlink columns (who unlinked, why) never leave through the generic
 * Reference surface or a review digest; they are read only through the
 * report-links list, which applies the Report read filter.
 */
export const TASK_REFERENCE_PUBLIC_COLUMNS =
  'id, task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id, original_task_link_id, created_at';
