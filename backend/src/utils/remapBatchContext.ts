/**
 * remapBatchContext — card e8abb985 OL-4 (design v0.2 section 6.3): "each
 * timeline entry names the batch id". A bulk remap writes every item through
 * the ordinary writer of its holder kind; those writers record the cleared
 * settings themselves (`recordConnectorSettingsClearedEffects`). The batch id
 * reaches that recorder through this async context, so no writer signature
 * changes and a single edit (no context) records exactly what it did before.
 */
import { AsyncLocalStorage } from 'async_hooks';

const storage = new AsyncLocalStorage<{ batchId: string }>();

export function runInRemapBatch<T>(batchId: string, fn: () => Promise<T>): Promise<T> {
  return storage.run({ batchId }, fn);
}

/** The remap batch the current call runs in, or null outside one. */
export function currentRemapBatchId(): string | null {
  return storage.getStore()?.batchId ?? null;
}
