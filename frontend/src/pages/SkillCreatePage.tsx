import { RequestStatus } from '../components/RequestStatus';
import { useNavigate } from 'react-router-dom';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { ObjectPageShell } from '../components/objectPage/ObjectPageShell';
import { SkillDraftEditor } from '../components/skills/SkillDraftEditor';
import { mayWriteSkills } from '../components/skills/skillPermissions';
import { skillPath, skillVersionPath, SKILLS_PATH } from '../utils/skillRoutes';
import '../components/skills/SkillPage.css';
import { DRAFT_NEEDS_WRITE } from './skill/SkillDraftPage';

/**
 * CREATE A SKILL (design SK-S2, SK-D5 A): `/skills/new`, registered before the
 * id matcher. The shell's header with no section navigation and no View
 * context (nothing exists to preview yet). Behind `mayWriteSkills` (owner
 * ruling E988 Q-A A); Save sends `POST /skills` and moves to the new Skill's
 * first Version, by the id and number the server returned.
 */
export function SkillCreatePage() {
  const navigate = useNavigate();
  const { scopes, loading, failed, reload } = useMyPrincipal();
  const writer = mayWriteSkills(scopes);
  return (
    <ObjectPageShell<'new'>
      noun="Skill"
      header={{ backTo: SKILLS_PATH, backLabel: 'Skills', title: 'New Skill' }}
      sections={[]}
      pathFor={() => '/skills/new'}
      activeSection="new"
      titleFor={() => 'New Skill'}
      sectionHeading={false}
    >
      {loading ? (
        <p className="skill-page-note" role="status">Checking access…</p>
      ) : failed ? (
        // A failed access read is not a refusal (review l29 R1 B1 sweep).
        <RequestStatus loading={false} label="Checking access…" error="Your access could not be checked. Please try again." onRetry={reload} />
      ) : writer ? (
        <SkillDraftEditor
          mode="create"
          onSaved={saved => navigate(saved.current_version ? skillVersionPath(saved.id, saved.current_version.version) : skillPath(saved.id))}
          onCancel={() => navigate(SKILLS_PATH)}
        />
      ) : (
        <p className="skill-page-note">{DRAFT_NEEDS_WRITE}</p>
      )}
    </ObjectPageShell>
  );
}

export default SkillCreatePage;
