import { AsyncLocalStorage } from 'node:async_hooks';

interface BulkBatchScope {
  batchId: string;
  eventNames?: ReadonlySet<string>;
}

const bulkBatchStorage = new AsyncLocalStorage<BulkBatchScope>();

/** Execute an async bulk operation so matching feed_events share one bulk_batch_id. */
export function runWithBulkBatch<T>(
  batchId: string,
  fn: () => Promise<T>,
  eventNames?: ReadonlyArray<string>,
): Promise<T> {
  return bulkBatchStorage.run(
    { batchId, eventNames: eventNames ? new Set(eventNames) : undefined },
    fn,
  );
}

/** Return the active bulk_batch_id when the current async context includes this event name. */
export function currentBulkBatchId(eventName?: string): string | null {
  const scope = bulkBatchStorage.getStore();
  if (!scope) return null;
  if (scope.eventNames && eventName && !scope.eventNames.has(eventName)) return null;
  return scope.batchId;
}
