import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Task } from '../../types/task';
import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import { EditableFrame } from './taskFieldEditors';
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/** Grows a textarea to its content, so the whole list is visible while editing. */
function useAutoGrow(value: string) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [value]);
  return ref;
}

/**
 * E1196.1: the Verifier's success criteria, laid out like Notes and
 * Description: a readable list (the same list style as Definition of done and
 * Subtasks) in the dotted edit frame when the server's hint allows it; the
 * edit mode is a label above a full-width auto-growing textarea with Save and
 * Cancel on one row. The server's hint controls presentation; the writer
 * rechecks authority.
 */
export interface DefaultCriteriaFallback {
  usingDefaultCriteria?: boolean;
  items?: string[];
}

export function TaskSuccessCriteria({
  task,
  defaultCriteria,
  onSaved,
}: {
  task: Task;
  defaultCriteria?: DefaultCriteriaFallback;
  onSaved: () => Promise<void>;
}) {
  const values = Array.isArray(task.successCriteria) ? task.successCriteria : task.successCriteria ? [task.successCriteria] : [];
  const usingDefault = values.length === 0
    && task.verificationNone !== true
    && Boolean(defaultCriteria?.usingDefaultCriteria)
    && (defaultCriteria?.items?.length ?? 0) > 0;
  const effectiveValues = values.length > 0 ? values : (usingDefault ? defaultCriteria!.items! : []);
  const allowed = task.successCriteriaAccess?.allowed === true;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const textareaRef = useAutoGrow(editing ? draft : '');
  useEffect(() => { setEditing(false); setError(''); }, [task.id, allowed]);
  const save = async () => {
    if (saving || !allowed) return;
    setSaving(true); setError('');
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(task.id)}/success-criteria`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ successCriteria: draft.split('\n').map(value => value.trim()).filter(Boolean) }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Success criteria could not be saved.');
      await onSaved(); setEditing(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Success criteria could not be saved.'); }
    finally { setSaving(false); }
  };
  const list = effectiveValues.length
    ? <>
        <p className="task-detail-advisory" data-testid="task-success-criteria-source">
          {usingDefault
            ? 'Built-in default baseline criteria active (save custom lines to override).'
            : 'Custom success criteria.'}
        </p>
        <ul className="task-detail-structured-list task-detail-criteria-list">
          {effectiveValues.map((value, index) => <li key={index}>{value}</li>)}
        </ul>
      </>
    : <p className="task-detail-empty-line">No success criteria are stored for the Verifier.</p>;
  return <div className="task-detail-verifier-block">
    <h3 className="task-detail-verifier-subheading">Success criteria</h3>
    {allowed && editing ? <div className="task-detail-section-editor task-detail-criteria-editor">
      <label htmlFor={`task-success-criteria-${task.id}`}>Success criteria (one check per line)</label>
      <textarea
        ref={textareaRef}
        id={`task-success-criteria-${task.id}`}
        value={draft}
        rows={3}
        disabled={saving}
        onChange={event => setDraft(event.target.value)}
      />
      <div className="task-detail-editor-actions">
        <Button variant="secondary" size="compact" type="button" disabled={saving} onClick={() => void save()}>Save success criteria</Button>
        <Button variant="secondary" size="compact" type="button" disabled={saving} onClick={() => { setEditing(false); setError(''); }}>Cancel success criteria</Button>
      </div>
    </div>
      : allowed
        ? <EditableFrame label="success criteria" onEdit={() => { setDraft(values.join('\n')); setError(''); setEditing(true); }}>{list}</EditableFrame>
        : list}
    {error && <p className="task-detail-section-error" role="alert">{error}</p>}
  </div>;
}
