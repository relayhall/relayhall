import { useEffect, useRef, useState } from 'react';
import { ConfirmationModal } from '../ConfirmationModal';
import { blueprintError, BlueprintRequestError, deleteBlueprint } from './api';

export interface BlueprintDeleteTarget {
  id: string;
  key: string;
  name: string;
}

export function BlueprintDeleteDialog({
  blueprint,
  onCancel,
  onDeleted,
  onBeforeDelete,
}: {
  blueprint: BlueprintDeleteTarget;
  onCancel: () => void;
  onDeleted: () => void | Promise<void>;
  onBeforeDelete?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<BlueprintRequestError | null>(null);
  const busyRef = useRef(false);
  const errorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const handleConfirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    onBeforeDelete?.();
    try {
      await deleteBlueprint(blueprint.id);
      await onDeleted();
    } catch (failure) {
      setError(blueprintError(failure));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <ConfirmationModal
      title={`Delete "${blueprint.name}"?`}
      confirmLabel="Delete Blueprint"
      cancelLabel="Cancel"
      danger
      confirmDisabled={busy}
      onCancel={() => {
        if (!busyRef.current) onCancel();
      }}
      onConfirm={handleConfirm}
      message={(
        <>
          <p>
            Permanently delete <strong>{blueprint.name}</strong> (<code>{blueprint.key}</code>)?
            This removes all draft, review, and retired versions and cannot be undone.
          </p>
          {error && (
            <div className="blueprint-error" role="alert" tabIndex={-1} ref={errorRef}>
              <strong>{error.code}</strong>: {error.message}
            </div>
          )}
        </>
      )}
    />
  );
}
