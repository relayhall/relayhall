import React, { useCallback, useMemo, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Skill } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { usePrincipals } from '../../hooks/usePrincipals';
import { Button } from '../Button';
import { IdentityPicker } from '../principals/IdentityPicker';
import { PrincipalName } from '../principals/principalDirectory';
import './SkillPage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Card d67e6990 (D24 part 1): the owner assignment, for a registry
 * administrator only. The page mounts it behind `administersSkills`
 * (components/skills/skillPermissions.ts), so other sessions never load the
 * directory. The server is the authority: PUT /skills/{id}/owner with the
 * Skill's revision. This panel offers person Accounts; moving a Skill into or
 * out of a Group is a step-up act (AZ-A12 clause 9(e)) that the panel does not
 * perform. Moved unchanged out of the Skill pop-up (design SK-S2, section 4).
 */
export const SkillOwnerPanel: React.FC<{ skill: Skill; onSaved: () => void }> = ({ skill, onSaved }) => {
  const { principals } = usePrincipals();
  const directory = useMemo(() => new Map(principals.map((p) => [p.id, { ...p, displayName: p.displayName ?? null }])), [principals]);
  const accounts = principals.filter(principal => principal.kind === 'human'
    && !principal.parentPrincipalId && principal.status === 'active');
  const [target, setTarget] = useState(skill.owner_principal_id || '');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = useCallback(async () => {
    if (!target || !reason.trim()) { setError('Choose an owner and give a reason'); return; }
    setSaving(true); setError(null);
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/skills/${encodeURIComponent(skill.id)}/owner`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': skill.revision },
        body: JSON.stringify({ ownerPrincipalId: target, reason: reason.trim() }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Unable to change the owner');
      onSaved();
    } catch (err) { setError(err instanceof Error ? err.message : 'Unable to change the owner'); }
    finally { setSaving(false); }
  }, [skill, target, reason, onSaved]);
  return (
    <section className="skill-page-panel" aria-labelledby="skill-owner-heading">
      <h3 id="skill-owner-heading" className="skill-page-label">Owner</h3>
      <p className="skill-page-text">Current owner: <strong>{skill.owner_principal_id ? <PrincipalName id={skill.owner_principal_id} directory={directory} /> : 'Unassigned'}</strong></p>
      {error && <div className="skill-page-error" role="alert"><AlertTriangle size={16} aria-hidden="true" /> {error}</div>}
      <div className="form-row skill-page-form-row">
        <div className="form-group"><label htmlFor="skill-owner-select">New owner</label>
          <IdentityPicker
            id="skill-owner-select"
            value={target}
            onChange={setTarget}
            leadingOptions={[{ value: '', label: 'Choose an Account' }]}
            candidates={accounts}
            context={principals}
          />
        </div>
        <div className="form-group"><label htmlFor="skill-owner-reason">Reason</label>
          <input id="skill-owner-reason" className="form-input" value={reason} maxLength={2000}
            onChange={e => setReason(e.target.value)} />
        </div>
      </div>
      <div className="form-actions">
        <Button variant="secondary" size="compact" onClick={save}
          disabled={saving || !target || target === skill.owner_principal_id}>{saving ? 'Saving…' : 'Change owner'}</Button>
      </div>
    </section>
  );
};
