import { Button } from '../../components/Button';
import { skillContentReadable, type SkillContentAnswer } from '../../components/skills/skillPermissions';

/**
 * A Version's SKILL.md, drawn only behind `skillContentReadable` (design SK-S2,
 * section 6.2): the content read answered 200. A session that may read the
 * Skill but not its content (403, the skills:use ceiling) is told so; a 404
 * says nothing was readable; any other failure offers Retry. Never derived
 * from scopes.
 */
export function SkillContentPanel({ answer, onRetry }: { answer: SkillContentAnswer; onRetry: () => void }) {
  const content = skillContentReadable(answer) ? answer.version.skill_md ?? '' : null;
  return (
    <section className="skill-page-panel" aria-labelledby="skill-content-heading">
      <h3 id="skill-content-heading" className="skill-page-label">Immutable SKILL.md</h3>
      {content !== null ? (
        <pre className="skill-page-instructions">{content}</pre>
      ) : answer.kind === 'loading' ? (
        <p className="skill-page-note" role="status">Loading content…</p>
      ) : answer.kind === 'failed' && answer.status === 403 ? (
        <p className="skill-page-note">You can see this Skill but not its content.</p>
      ) : answer.kind === 'failed' && answer.status === 404 ? (
        <p className="skill-page-note">No published content could be read.</p>
      ) : (
        <div className="skill-page-error" role="alert">
          <span>{answer.kind === 'failed' && answer.message ? answer.message : 'The content could not be read.'}</span>
          <Button variant="secondary" size="compact" onClick={onRetry}>Retry</Button>
        </div>
      )}
    </section>
  );
}
