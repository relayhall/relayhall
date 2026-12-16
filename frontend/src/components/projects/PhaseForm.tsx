import { useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { canSetDefaultVerifier } from './DefaultVerifierField';
import { DefaultRolesSection } from './DefaultRolesSection';
import { RequestChangeDrawerButton } from '../approvals/RequestChangeDrawer';
import type { Phase, PhaseStatus } from '../../pages/PhasesPage';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export const SETTABLE_PHASE_STATUSES: PhaseStatus[] = ['todo', 'in-progress', 'completed'];

export const PHASE_STATUS_LABEL: Record<PhaseStatus, string> = {
  'todo': 'To do',
  'in-progress': 'In progress',
  'completed': 'Completed',
  'archived': 'Archived',
};

interface DraftState {
  name: string;
  goal: string;
  status: PhaseStatus;
  position: string;
}

interface PhaseFormProps {
  /** The Project the Phase belongs to (the route's Project id). */
  projectId: string;
  /** Shown in the default-Verifier field's "inherit" option. */
  projectName: string;
  /** The Project's owner, for the default-Verifier display hint only (card 41e24358). */
  projectOwnerPrincipalId: string | null;
  projectDefaultWorkerPrincipalId?: string | null;
  projectDefaultShepherdPrincipalId?: string | null;
  projectDefaultVerifierPrincipalId?: string | null;
  /** The Phase being edited; null opens the form for a new Phase. */
  editing: Phase | null;
  /** The position a new Phase starts at. */
  nextPosition?: number;
  /** The write succeeded (PATCH /phases/{id} or POST /phases). */
  onSaved: () => void;
  onCancel: () => void;
  /** The default-Verifier write rotated the Phase's revision. */
  onPhaseChanged?: (next: Phase) => void;
  onMessage?: (message: string) => void;
}

/**
 * The ONE Phase form (RH-P2.4): the Phases list and each Phase's own page
 * (E797) both edit through it, so both send the same fields with the same
 * validation to the same routes, offer the same change request for the goal,
 * and read the same refusals back. It adds no route and no authority: the
 * server decides every write.
 */
export function PhaseForm({
  projectId, projectName, projectOwnerPrincipalId, projectDefaultWorkerPrincipalId, projectDefaultShepherdPrincipalId, projectDefaultVerifierPrincipalId, editing, nextPosition = 0,
  onSaved, onCancel, onPhaseChanged, onMessage,
}: PhaseFormProps) {
  const { me, scopes } = useMyPrincipal();
  // Defaults are materialised into the draft when the form OPENS and when the
  // edited phase changes — never shown-but-not-submitted (review 66c78a1d F3).
  // The host remounts the form (key) when it opens it for another Phase.
  const [draft, setDraft] = useState<DraftState>(() => editing ? {
    name: editing.name,
    goal: editing.goal ?? '',
    status: editing.status === 'archived' ? 'todo' : editing.status,
    position: String(editing.position),
  } : { name: '', goal: '', status: 'todo', position: String(nextPosition) });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const positionValue = Number(draft.position);
      if (!Number.isInteger(positionValue) || positionValue < 0) {
        throw new Error('Position must be a whole number of 0 or more.');
      }
      const body: Record<string, unknown> = {
        name: draft.name.trim(),
        goal: draft.goal.trim() === '' ? null : draft.goal,
        status: draft.status,
        position: positionValue,
      };
      let res: Response;
      if (editing) {
        res = await authenticatedFetch(`${API_BASE_URL}/phases/${editing.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, revision: editing.revision }),
        });
      } else {
        res = await authenticatedFetch(`${API_BASE_URL}/phases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, projectId }),
        });
      }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409 && data?.code === 'REVISION_MISMATCH') {
          throw new Error('The phase changed since it was loaded — close, reload and retry.');
        }
        if (res.status === 403) {
          throw new Error('This credential cannot write phases (phases:write is required).');
        }
        throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
      }
      onSaved();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save the phase');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="phases-form">
      <h3>{editing ? 'Edit phase' : 'New phase'}</h3>
      <div className="form-group">
        <label htmlFor="phase-name">Name</label>
        <input
          id="phase-name"
          className="form-input"
          value={draft.name}
          onChange={e => setDraft({ ...draft, name: e.target.value })}
        />
      </div>
      <div className="form-group">
        <label htmlFor="phase-goal">Phase goal</label>
        <textarea
          id="phase-goal"
          className="form-textarea"
          value={draft.goal}
          placeholder="The outcome this group of tasks serves"
          onChange={e => setDraft({ ...draft, goal: e.target.value })}
        />
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor="phase-status">Status</label>
          <select
            id="phase-status"
            className="form-select"
            value={draft.status}
            onChange={e => setDraft({ ...draft, status: e.target.value as PhaseStatus })}
          >
            {SETTABLE_PHASE_STATUSES.map(s => (
              <option key={s} value={s}>{PHASE_STATUS_LABEL[s]}</option>
            ))}
          </select>
        </div>
        <div className="form-group">
          <label htmlFor="phase-position">Position</label>
          <input
            id="phase-position"
            className="form-input"
            value={draft.position}
            onChange={e => setDraft({ ...draft, position: e.target.value })}
          />
        </div>
      </div>
      {editing && (
        <DefaultRolesSection
          target="phases"
          objectId={editing.id}
          projectId={projectId}
          revision={editing.revision}
          projectName={projectName}
          workerPrincipalId={editing.defaultWorkerPrincipalId}
          shepherdPrincipalId={editing.defaultShepherdPrincipalId}
          verifierPrincipalId={editing.defaultVerifierPrincipalId}
          inheritedWorkerPrincipalId={projectDefaultWorkerPrincipalId}
          inheritedShepherdPrincipalId={projectDefaultShepherdPrincipalId}
          inheritedVerifierPrincipalId={projectDefaultVerifierPrincipalId}
          canEdit={editing.status !== 'archived' && canSetDefaultVerifier(me, scopes, projectOwnerPrincipalId)}
          onWorkerSaved={saved => {
            onPhaseChanged?.({ ...editing, revision: saved.revision, defaultWorkerPrincipalId: saved.defaultWorkerPrincipalId });
          }}
          onShepherdSaved={saved => {
            onPhaseChanged?.({ ...editing, revision: saved.revision, defaultShepherdPrincipalId: saved.defaultShepherdPrincipalId });
          }}
          onVerifierSaved={saved => {
            onPhaseChanged?.({ ...editing, revision: saved.revision, defaultVerifierPrincipalId: saved.defaultVerifierPrincipalId });
          }}
          onProfileSaved={saved => {
            onPhaseChanged?.({ ...editing, revision: saved.revision });
          }}
          onConflict={() => setSaveError('The phase changed since it was loaded; reload and retry')}
          onMessage={message => onMessage?.(message)}
        />
      )}
      {editing && (
        <RequestChangeDrawerButton
          target={{ kind: 'phase', phaseId: editing.id, phaseName: editing.name, initialGoal: draft.goal }}
        />
      )}
      {saveError && <div className="phases-error">{saveError}</div>}
      <div className="form-actions">
        <button type="button" className="phases-action-btn" onClick={onCancel} disabled={saving}>Cancel</button>
        <button type="button" className="phases-action-btn phases-primary" onClick={handleSave} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  );
}
