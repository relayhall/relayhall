import { Link } from 'react-router-dom';
import type { Skill } from '../../types/skill';
import { skillOwnerLabel } from '../../components/skills/skillOwner';
import { skillPath, skillVersionPath } from '../../utils/skillRoutes';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { mayWriteSkills } from '../../components/skills/skillPermissions';
import { SkillLinkedToolsPanel } from '../../components/skills/SkillLinkedToolsPanel';
import { SkillFilesPanel } from '../../components/skills/SkillFilesPanel';
import { SkillContentPanel } from './SkillContentPanel';
import { useSkillContent } from './skillReads';

/**
 * OVERVIEW (design SK-S2, section 4): the Skill's published Version at full
 * height, with its description, category, tags, provenance, owner and
 * audience. A newer Version this session can see is linked by number.
 */
export function SkillOverview({ skill, refreshKey }: { skill: Skill; refreshKey: number }) {
  const published = skill.published_version;
  const { scopes } = useMyPrincipal();
  const { answer, retry } = useSkillContent(skill, published ? published.version : null, refreshKey);
  const newer = skill.current_version && (!published || skill.current_version.version > published.version)
    ? skill.current_version : null;
  const description = published?.description ?? skill.description;
  const tags = published?.tags ?? skill.tags ?? [];

  return (
    <div className="skill-page-body">
      {!published && (
        <p className="skill-page-note">
          No published Version yet. <Link to={skillPath(skill.id, 'versions')}>See every Version</Link>
        </p>
      )}
      {newer && (
        <p className="skill-page-note">
          A newer Version exists: <Link to={skillVersionPath(skill.id, newer.version)}>v{newer.version} · {newer.status}</Link>
        </p>
      )}
      {description && (
        <section className="skill-page-panel" aria-labelledby="skill-description-heading">
          <h3 id="skill-description-heading" className="skill-page-label">Description</h3>
          <p className="skill-page-text">{description}</p>
        </section>
      )}
      <dl className="skill-page-meta">
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Category</dt><dd className="skill-page-meta-value">{(published?.category ?? skill.category) || 'None'}</dd></div>
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Tags</dt><dd className="skill-page-meta-value">{tags.length ? tags.join(', ') : 'None'}</dd></div>
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Provenance</dt><dd className="skill-page-meta-value">{(published?.provenance ?? skill.provenance) || 'None'}</dd></div>
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Owner</dt><dd className="skill-page-meta-value">{skillOwnerLabel(skill)}</dd></div>
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Audience</dt><dd className="skill-page-meta-value">{skill.is_global ? 'Global' : 'Shared readers only'}</dd></div>
        {published && <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Published Version</dt><dd className="skill-page-meta-value"><Link to={skillVersionPath(skill.id, published.version)}>v{published.version}</Link></dd></div>}
      </dl>
      <SkillLinkedToolsPanel
        skillId={skill.id}
        skillName={skill.name}
        canWrite={mayWriteSkills(scopes)}
        refreshKey={refreshKey}
      />
      {published && (
        <SkillFilesPanel
          skillId={skill.id}
          version={answer.kind === 'ready' ? answer.version : published}
        />
      )}
      {published && <SkillContentPanel answer={answer} onRetry={() => { void retry(); }} />}
    </div>
  );
}
