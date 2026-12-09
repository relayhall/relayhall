import { useEffect, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { IdentityPicker } from '../principals/IdentityPicker';
import { canSetDefaultVerifier, candidateIdentity, type DefaultVerifierCandidate } from './DefaultVerifierField';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface DefaultShepherdSaved {
  revision: string;
  defaultShepherdPrincipalId: string | null;
}

interface DefaultShepherdFieldProps {
  target: 'projects' | 'phases';
  objectId: string;
  projectId: string;
  revision: string;
  value: string | null | undefined;
  canEdit: boolean;
  emptyLabel: string;
  onSaved: (saved: DefaultShepherdSaved) => void;
  embedded?: boolean;
  onConflict: () => void;
  onMessage: (message: string) => void;
}

export const canSetDefaultShepherd = canSetDefaultVerifier;

const labelOf = (candidate: DefaultVerifierCandidate): string =>
  `${candidate.displayName || candidate.handle}${candidate.kind === 'service' ? ' (Connector)' : ''}`;

export function DefaultShepherdField({
  target, objectId, projectId, revision, value, canEdit, emptyLabel, embedded = false, onSaved, onConflict, onMessage,
}: DefaultShepherdFieldProps) {
  const [candidates, setCandidates] = useState<DefaultVerifierCandidate[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const stored = value ?? '';

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE_URL}/projects/${projectId}/default-shepherd/candidates`);
        const data = await response.json().catch(() => ({}));
        if (cancelled) return;
        if (response.ok && Array.isArray(data.candidates)) {
          setCandidates(data.candidates as DefaultVerifierCandidate[]);
          setLoadFailed(false);
        } else {
          setLoadFailed(true);
        }
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  const save = async (next: string) => {
    if (next === stored) return;
    setSaving(true);
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/${target}/${objectId}/default-shepherd`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': revision },
        body: JSON.stringify({ principalId: next === '' ? null : next }),
      });
      const data = await response.json().catch(() => ({}));
      const saved = target === 'projects' ? data.project : data.phase;
      if (response.ok && data.success && saved) {
        onSaved({ revision: String(saved.revision), defaultShepherdPrincipalId: saved.defaultShepherdPrincipalId ?? null });
        onMessage(next === '' ? 'Default Shepherd cleared' : 'Default Shepherd updated');
      } else if (data.code === 'REVISION_MISMATCH') {
        onConflict();
      } else {
        onMessage(data.message || data.error || 'Failed to update the default Shepherd');
      }
    } catch {
      onMessage('Failed to update the default Shepherd');
    } finally {
      setSaving(false);
    }
  };

  const storedIsCandidate = stored === '' || candidates.some(candidate => candidate.id === stored);
  const fieldId = `default-shepherd-${target}-${objectId}`;

  return (
    <div className={embedded ? 'default-role-identity' : 'overview-fact'}>
      <label className={embedded ? 'default-role-field-label' : 'overview-fact-label'} htmlFor={fieldId}>Default Shepherd</label>
      <span className={embedded ? 'default-role-identity-control' : 'overview-fact-value'}>
        <IdentityPicker
          id={fieldId}
          value={stored}
          disabled={!canEdit || saving}
          title={canEdit
            ? 'New tasks inherit this Shepherd; existing tasks are never changed'
            : 'Only the Project owner or an administrator can change the default Shepherd'}
          onChange={next => { void save(next); }}
          leadingOptions={[{ value: '', label: emptyLabel }]}
          candidates={candidates.map(candidateIdentity)}
          labelFor={labelOf}
          trailingOptions={storedIsCandidate ? [] : [{ value: stored, label: 'Current default (unavailable)' }]}
        />
        {loadFailed && <span className={embedded ? 'default-role-status-note' : undefined} role="status"> Candidates could not be loaded.</span>}
      </span>
    </div>
  );
}
