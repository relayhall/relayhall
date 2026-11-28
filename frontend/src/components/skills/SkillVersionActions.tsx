import React, { useCallback, useState } from 'react';
import { AlertTriangle, Ban, Check, Send } from 'lucide-react';
import type { Skill, SkillVersion } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { Button } from '../Button';
import { administersSkills, mayPublishVersion, mayWriteSkills } from './skillPermissions';
import './SkillPage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export type SkillLifecycleOperation = 'submit-review' | 'reject' | 'publish' | 'retire';

/**
 * THE LIFECYCLE ACTIONS OF ONE VERSION (design SK-S2, section 4): drawn on the
 * Version page and on each row of the Versions list. Each control mounts
 * behind its named guard (section 6.2, owner ruling E988 Q-A A): Submit for
 * review and Return to draft behind `mayWriteSkills`, Publish behind
 * `mayPublishVersion` (never on a Version this person created), Retire behind
 * `administersSkills`. The act addresses the Version by the number the server
 * returned and sends the Skill's revision; the server decides.
 */
export const SkillVersionActions: React.FC<{
  skill: Skill;
  version: SkillVersion;
  /** The act succeeded: the page re-reads what it shows. */
  onChanged: () => void;
  /** Names the Version in each control's accessible name (rows of a list). */
  labelSuffix?: string;
}> = ({ skill, version, onChanged, labelSuffix }) => {
  const { me, scopes } = useMyPrincipal();
  const [action, setAction] = useState<SkillLifecycleOperation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const writer = mayWriteSkills(scopes);
  const administrator = administersSkills(scopes);
  const publisher = mayPublishVersion(scopes, me, version);

  const lifecycle = useCallback(async (operation: SkillLifecycleOperation) => {
    setAction(operation); setError(null);
    try {
      const response = await authenticatedFetch(
        `${API_BASE_URL}/skills/${encodeURIComponent(skill.id)}/versions/${encodeURIComponent(String(version.version))}/${operation}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', 'If-Match': skill.revision },
          body: JSON.stringify({}) },
      );
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success) throw new Error(data?.error || `Unable to ${operation}`);
      onChanged();
    } catch (err) { setError(err instanceof Error ? err.message : `Unable to ${operation}`); }
    finally { setAction(null); }
  }, [skill, version, onChanged]);

  const label = (text: string) => (labelSuffix ? `${text} ${labelSuffix}` : undefined);
  const showSubmit = writer && version.status === 'draft';
  const showReturn = writer && version.status === 'review';
  const showPublish = publisher && version.status === 'review';
  const showRetire = administrator && version.status !== 'retired';
  if (!showSubmit && !showReturn && !showPublish && !showRetire && !error) return null;

  return (
    <div className="skill-page-actions">
      {error && <div className="skill-page-error" role="alert"><AlertTriangle size={16} aria-hidden="true" /> {error}</div>}
      {showSubmit && <Button variant="primary" size="compact" icon={<Send size={16} />} ariaLabel={label('Submit for review')} onClick={() => lifecycle('submit-review')} disabled={!!action}>Submit for review</Button>}
      {showReturn && <Button variant="secondary" size="compact" ariaLabel={label('Return to draft')} onClick={() => lifecycle('reject')} disabled={!!action}>Return to draft</Button>}
      {showPublish && <Button variant="primary" size="compact" icon={<Check size={16} />} ariaLabel={label('Publish')} onClick={() => lifecycle('publish')} disabled={!!action}>Publish</Button>}
      {showRetire && <Button variant="danger" size="compact" icon={<Ban size={16} />} ariaLabel={label('Retire')} onClick={() => lifecycle('retire')} disabled={!!action}>Retire</Button>}
    </div>
  );
};
