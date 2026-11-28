import { RequestStatus } from '../../components/RequestStatus';
import { useEffect, useRef, useState } from 'react';
import type { Skill, SkillVersion } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { SkillDraftEditor } from '../../components/skills/SkillDraftEditor';
import { mayWriteSkills } from '../../components/skills/skillPermissions';
import { skillApiPath, skillVersionApiPath } from './skillReads';

/** The sentence drawn instead of an editor for a session without Skill write access. */
export const DRAFT_NEEDS_WRITE = 'Drafting a Skill needs Skill write access.';

type SourceState = { kind: 'loading' } | { kind: 'ready'; source: SkillVersion | null; note: string | null };

/**
 * THE NEW-DRAFT PAGE (design SK-S2, section 3.1): `/skills/<id>/draft`,
 * pre-filled from the newest Version this session can see. Behind
 * `mayWriteSkills` (owner ruling E988 Q-A A); below it the page says so and
 * reads nothing more. Save sends `PUT /skills/:id` with the Skill's revision;
 * the caller moves to the new Version's page.
 */
export function SkillDraftPage({ skill, onSaved, onCancel }: {
  skill: Skill;
  onSaved: (saved: Skill) => void;
  onCancel: () => void;
}) {
  const { scopes, loading, failed, reload } = useMyPrincipal();
  const writer = mayWriteSkills(scopes);
  if (loading) return <p className="skill-page-note" role="status">Checking access…</p>;
  // A failed access read is not a refusal (review l29 R1 B1 sweep).
  if (failed) return <RequestStatus loading={false} label="Checking access…" error="Your access could not be checked. Please try again." onRetry={reload} />;
  if (!writer) return <p className="skill-page-note">{DRAFT_NEEDS_WRITE}</p>;
  return <SkillDraftSource skill={skill} onSaved={onSaved} onCancel={onCancel} />;
}

function SkillDraftSource({ skill, onSaved, onCancel }: { skill: Skill; onSaved: (saved: Skill) => void; onCancel: () => void }) {
  const [state, setState] = useState<SourceState>({ kind: 'loading' });
  const generation = useRef(0);
  const skillId = skill.id;
  useEffect(() => {
    const current = ++generation.current;
    void (async () => {
      try {
        const listed = await authenticatedFetch(`${skillApiPath({ id: skillId })}/versions`);
        const list = await listed.json().catch(() => null);
        const newest = (listed.ok && list?.success ? (list.versions || []) as SkillVersion[] : [])[0] ?? null;
        if (!newest) {
          if (current === generation.current) setState({ kind: 'ready', source: null, note: null });
          return;
        }
        const read = await authenticatedFetch(`${skillVersionApiPath({ id: skillId }, newest.version)}/content`);
        const data = await read.json().catch(() => null);
        if (current !== generation.current) return;
        if (read.ok && data?.success && data.version) setState({ kind: 'ready', source: data.version as SkillVersion, note: null });
        else setState({ kind: 'ready', source: newest, note: `The content of v${newest.version} could not be read, so the SKILL.md starts empty.` });
      } catch {
        if (current === generation.current) setState({ kind: 'ready', source: null, note: 'The newest Version could not be read, so the form starts empty.' });
      }
    })();
  }, [skillId]);
  if (state.kind === 'loading') return <p className="skill-page-note" role="status">Loading the newest Version…</p>;
  return (
    <div className="skill-page-body">
      <h2 className="skill-page-version-heading">New draft</h2>
      {state.note && <p className="skill-page-note">{state.note}</p>}
      <SkillDraftEditor mode="draft" skill={skill} source={state.source} onSaved={onSaved} onCancel={onCancel} />
    </div>
  );
}
