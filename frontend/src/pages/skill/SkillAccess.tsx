import { useCallback, useState } from 'react';
import { AlertTriangle, Globe } from 'lucide-react';
import type { Skill } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { ShareDialog } from '../../components/access/ShareDialog';
import { Button } from '../../components/Button';
import { SkillOwnerPanel } from '../../components/skills/SkillOwnerPanel';
import { administersSkills } from '../../components/skills/skillPermissions';
import { skillApiPath } from './skillReads';

/**
 * ACCESS & SHARING (design SK-S2, sections 4 and 6.2): the embedded Share
 * dialog, which reads `GET /object-access/skill/:id` when this tab opens and
 * draws what the server answers; the Owner panel and the audience switch,
 * each behind `administersSkills` (the Owner panel alone loads the principal
 * directory, so only an administrator's session ever reads it here).
 */
export function SkillAccess({ skill, onChanged }: { skill: Skill; onChanged: () => void }) {
  const { scopes } = useMyPrincipal();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setAudience = useCallback(async () => {
    setBusy(true); setError(null);
    try {
      const response = await authenticatedFetch(`${skillApiPath(skill)}/audience`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': skill.revision },
        body: JSON.stringify({ is_global: !skill.is_global }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success) throw new Error(data?.error || 'Unable to change audience');
      onChanged();
    } catch (err) { setError(err instanceof Error ? err.message : 'Unable to change audience'); }
    finally { setBusy(false); }
  }, [skill, onChanged]);

  return (
    <div className="skill-page-body">
      <div>
        <h2 className="skill-page-version-heading">Access &amp; sharing</h2>
        <p className="skill-page-note">Share this Skill with specific people and groups, inspect who has access, or change its owner and audience.</p>
      </div>
      <ShareDialog objectType="skill" objectId={skill.id} objectTitle={skill.name} embedded onChanged={onChanged} />
      {administersSkills(scopes) && <SkillOwnerPanel skill={skill} onSaved={onChanged} />}
      {administersSkills(scopes) && skill.current_published_version_id && (
        <section className="skill-page-panel" aria-labelledby="skill-audience-heading">
          <h3 id="skill-audience-heading" className="skill-page-label">Audience</h3>
          {error && <div className="skill-page-error" role="alert"><AlertTriangle size={16} aria-hidden="true" /> {error}</div>}
          <div className="skill-page-actions">
            <Button variant="secondary" size="compact" icon={<Globe size={16} />} onClick={setAudience} disabled={busy}>{skill.is_global ? 'Remove global audience' : 'Make global'}</Button>
          </div>
        </section>
      )}
    </div>
  );
}
