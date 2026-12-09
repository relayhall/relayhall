/**
 * Dependency-free in-process wake signal (E1085): ApprovalService and
 * ChangeRequestService call emitDecisionWakeSignal() after committing an
 * approval lifecycle change so ConnectorWakeService wakes immediately rather
 * than waiting for its next poll interval.
 */
const listeners = new Set<() => void>();

export function registerDecisionWakeSignal(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitDecisionWakeSignal(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Never propagate signal callback failures into approval commits.
    }
  }
}
