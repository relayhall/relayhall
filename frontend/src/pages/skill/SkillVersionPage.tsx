import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Skill, SkillVersion } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { parseVersionNumber, skillPath } from '../../utils/skillRoutes';
import { skillOwnerLabel } from '../../components/skills/skillOwner';
import { SkillVersionActions } from '../../components/skills/SkillVersionActions';
import { SkillFilesPanel } from '../../components/skills/SkillFilesPanel';
import { Button } from '../../components/Button';
import { SkillContentPanel } from './SkillContentPanel';
import { SkillVersionAuthor } from './SkillVersions';
import { skillVersionApiPath, useSkillContent } from './skillReads';

type VersionState =
  | { kind: 'loading' }
  | { kind: 'ready'; version: SkillVersion }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

/** The one "Version not found" state: an invalid number, an absent Version and a hidden draft all draw it. */
function VersionNotFound({ skill }: { skill: Skill }) {
  return (
    <section className="skill-page-panel" aria-labelledby="skill-version-missing">
      <h2 id="skill-version-missing">Version not found</h2>
      <p className="skill-page-note">The requested Version does not exist.</p>
      <Link to={skillPath(skill.id, 'versions')}>Back to Versions</Link>
    </section>
  );
}

/**
 * ONE VERSION'S PAGE (design SK-S2, section 3.1): `/skills/<id>/versions/<n>`,
 * drawn inside the Skill loader, so a concealed Skill never falls through to
 * "Version not found". The number must be a positive integer (rule 4) before
 * any Version request; an absent Version and a draft this session may not see
 * both answer 404 and draw the same state.
 */
export function SkillVersionPage({ skill, versionText, refreshKey, onChanged }: {
  skill: Skill;
  versionText: string;
  refreshKey: number;
  onChanged: () => void;
}) {
  const versionNumber = parseVersionNumber(versionText);
  const [state, setState] = useState<VersionState>(versionNumber === null ? { kind: 'not-found' } : { kind: 'loading' });
  const generation = useRef(0);
  const skillId = skill.id;
  const read = useCallback(async () => {
    const current = ++generation.current;
    if (versionNumber === null) { setState({ kind: 'not-found' }); return; }
    setState(previous => (previous.kind === 'ready' && previous.version.version === versionNumber ? previous : { kind: 'loading' }));
    try {
      const response = await authenticatedFetch(skillVersionApiPath({ id: skillId }, versionNumber));
      const data = await response.json().catch(() => null);
      if (current !== generation.current) return;
      if (response.ok && data?.success && data.version) setState({ kind: 'ready', version: data.version as SkillVersion });
      else if ([400, 403, 404].includes(response.status)) setState({ kind: 'not-found' });
      else setState({ kind: 'error', message: data?.error || 'The Version could not be loaded.' });
    } catch {
      if (current === generation.current) setState({ kind: 'error', message: 'The Version could not be loaded. Check your connection and try again.' });
    }
  }, [skillId, versionNumber]);
  useEffect(() => { void read(); }, [read, refreshKey]);
  const readable = state.kind === 'ready' ? state.version.version : null;
  const { answer, retry } = useSkillContent(skill, readable, refreshKey);

  if (state.kind === 'not-found') return <VersionNotFound skill={skill} />;
  if (state.kind === 'loading') return <p className="skill-page-note" role="status">Loading Version…</p>;
  if (state.kind === 'error') {
    return (
      <div className="skill-page-error" role="alert">
        <span>{state.message}</span>
        <Button variant="secondary" size="compact" onClick={() => { void read(); }}>Retry</Button>
      </div>
    );
  }
  const version = state.version;
  return (
    <div className="skill-page-body">
      <h2 className="skill-page-version-heading">Version {version.version}</h2>
      <div className="skill-page-badges">
        <span className="skill-page-badge">v{version.version} · {version.status}</span>
      </div>
      <SkillVersionActions skill={skill} version={version} onChanged={onChanged} />
      {version.description && (
        <section className="skill-page-panel" aria-labelledby="skill-version-description">
          <h3 id="skill-version-description" className="skill-page-label">Description</h3>
          <p className="skill-page-text">{version.description}</p>
        </section>
      )}
      <SkillFilesPanel
        skillId={skill.id}
        version={answer.kind === 'ready' ? answer.version : version}
        compareWith={skill.published_version && skill.published_version.version !== version.version ? skill.published_version : null}
      />
      <SkillContentPanel answer={answer} onRetry={() => { void retry(); }} />
      {version.config && Object.keys(version.config).length > 0 && (
        <section className="skill-page-panel" aria-labelledby="skill-version-config">
          <h3 id="skill-version-config" className="skill-page-label">Config</h3>
          <pre className="skill-page-instructions">{JSON.stringify(version.config, null, 2)}</pre>
        </section>
      )}
      <dl className="skill-page-meta">
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Created</dt><dd className="skill-page-meta-value">{formatDateTime(version.created_at)}</dd></div>
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">SHA-256</dt><dd className="skill-page-meta-value">{version.content_sha256.slice(0, 12)}…</dd></div>
        {version.bundle_sha256 && <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Bundle SHA-256</dt><dd className="skill-page-meta-value">{version.bundle_sha256.slice(0, 12)}…</dd></div>}
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Provenance</dt><dd className="skill-page-meta-value">{version.provenance}</dd></div>
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Author</dt><dd className="skill-page-meta-value"><SkillVersionAuthor version={version} /></dd></div>
        <div className="skill-page-meta-item"><dt className="skill-page-meta-label">Owner</dt><dd className="skill-page-meta-value">{skillOwnerLabel(skill)}</dd></div>
      </dl>
    </div>
  );
}
