/**
 * Lightweight in-process trigger bus so Dashboard actions (`verify-dispatch`,
 * role assignments, guidance, arming) immediately nudge active background
 * RingBell (`ConnectorWakeService`) and Webhook (`WebhookDeliveryWorker`)
 * passes without creating circular service dependencies.
 */

const listeners = new Set<() => void>();

export function registerWakeTriggerListener(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitWakeTrigger(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Never let background doorbell nudge break caller mutations.
    }
  }
}
