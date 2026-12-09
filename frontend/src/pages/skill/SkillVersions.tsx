import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Skill, SkillVersion } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { skillVersionPath, SKILL_CONCEALED_STATUSES } from '../../utils/skillRoutes';
import { shortPrincipalId } from '../../components/principals/principalDirectory';
import { Button } from '../../components/Button';
import { SkillVersionActions } from '../../components/skills/SkillVersionActions';
import { skillApiPath } from './skillReads';
import { ScrollTable } from '../../components/ui/ScrollTable';

type VersionsState =
  | { kind: 'loading' }
  | { kind: 'ready'; versions: SkillVersion[] }
  | { kind: 'error'; message: string };

/**
 * The Versions a session may see (`GET /skills/:id/versions`), read again on
 * `refreshKey`. A concealed answer means the Skill itself is gone for this
 * session, so the page switches to "Skill not found".
 */
export function useSkillVersions(skill: Pick<Skill, 'id'>, refreshKey: number, onUnavailable: () => void) {
  const [state, setState] = useState<VersionsState>({ kind: 'loading' });
  const generation = useRef(0);
  const skillId = skill.id;
  const unavailable = useRef(onUnavailable);
  unavailable.current = onUnavailable;
  const read = useCallback(async () => {
    const current = ++generation.current;
    setState(previous => (previous.kind === 'ready' ? previous : { kind: 'loading' }));
    try {
      const response = await authenticatedFetch(`${skillApiPath({ id: skillId })}/versions`);
      const data = await response.json().catch(() => null);
      if (current !== generation.current) return;
      if (response.ok && data?.success) setState({ kind: 'ready', versions: (data.versions || []) as SkillVersion[] });
      else if (SKILL_CONCEALED_STATUSES.includes(response.status)) unavailable.current();
      else setState({ kind: 'error', message: data?.error || 'The Versions could not be loaded.' });
    } catch {
      if (current === generation.current) setState({ kind: 'error', message: 'The Versions could not be loaded. Check your connection and try again.' });
    }
  }, [skillId]);
  useEffect(() => { void read(); }, [read, refreshKey]);
  return { state, retry: read };
}

/** The author of a Version as its short principal id; the full id is its accessible description (D-3: no directory read). */
export function SkillVersionAuthor({ version }: { version: SkillVersion }) {
  const id = version.created_by_principal_id;
  if (!id) return <span>Unknown</span>;
  const describedBy = `skill-version-author-${version.id}`;
  return (
    <>
      <code aria-describedby={describedBy}>{shortPrincipalId(id)}</code>
      <span id={describedBy} hidden>{id}</span>
    </>
  );
}

/**
 * VERSIONS (design SK-S2, section 4): one row per Version the server
 * answered (drafts only where it admits them; no client filter), each linking
 * to its own page by number and carrying the same lifecycle actions.
 */
export function SkillVersions({ skill, refreshKey, onChanged, onUnavailable }: {
  skill: Skill;
  refreshKey: number;
  onChanged: () => void;
  onUnavailable: () => void;
}) {
  const { state, retry } = useSkillVersions(skill, refreshKey, onUnavailable);
  if (state.kind === 'loading') return <p className="skill-page-note" role="status">Loading Versions…</p>;
  if (state.kind === 'error') {
    return (
      <div className="skill-page-error" role="alert">
        <span>{state.message}</span>
        <Button variant="secondary" size="compact" onClick={() => { void retry(); }}>Retry</Button>
      </div>
    );
  }
  if (state.versions.length === 0) return <p className="skill-page-note">No Versions available.</p>;
  return (
    <ScrollTable caption={`Versions of ${skill.name}`}>
      <table className="skill-page-versions">
        <caption className="sr-only">Versions of {skill.name}</caption>
        <thead>
          <tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Provenance</th><th scope="col">Author</th><th scope="col">Created</th><th scope="col">Actions</th></tr>
        </thead>
        <tbody>
          {state.versions.map(version => (
            <tr key={version.id}>
              <td><Link to={skillVersionPath(skill.id, version.version)}>v{version.version}</Link></td>
              <td>{version.status}</td>
              <td>{version.provenance}</td>
              <td><SkillVersionAuthor version={version} /></td>
              <td>{formatDateTime(version.created_at)}</td>
              <td><SkillVersionActions skill={skill} version={version} onChanged={onChanged} labelSuffix={`v${version.version}`} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollTable>
  );
}
