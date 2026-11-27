import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { RequestChangeButton } from '../approvals/RequestChangeDialog';
import { ShareButton } from '../access/ShareButton';
import { SharedWritersPanel } from '../access/SharedWritersPanel';
import { StepUpDialog } from '../access/StepUpDialog';
import type { StepUpRequest } from '../access/accessShared';
import { usePrincipals } from '../../hooks/usePrincipals';
import { useRelayHallConfig } from '../../contexts/RelayHallConfigContext';
import { formatDateTime } from '../../utils/dateFormat';
import { loadSourcesView } from './knowledgeSources';
import {
  APPROVAL_EXPORT_TEXT, NOT_DELIVERED_TEXT, addedByText, externalSources, loadSourceAccess,
  type AccessExport, type AccessGrant, type AccessProject, type AccessResult, type SourceAccess,
} from './knowledgeAccess';
import '../../pages/AccessManagerPage.css';
import './KnowledgeAccess.css';

const when = (value: string) => formatDateTime(value, value);

interface Choice { id: string; name: string }

function ExportLine({ value, administrator, consents }: { value: AccessExport | null; administrator: boolean; consents: number | null }) {
  if (!value || !value.live) {
    return <p className="knowledge-access-export">No live export: this core is not exporting this source, or has not
      written a snapshot since it started. Every Project shows as not exported.</p>;
  }
  return <div className="knowledge-access-export">
    <p>As of the last signed snapshot, {value.recordedAt ? when(value.recordedAt) : 'at an unknown time'}.
      {value.stale ? ` Stale: the snapshot is more than ${value.staleAfterSeconds} seconds old.` : ''}</p>
    {value.projectSelection === 'all-projects' && <p>All Projects are exported.</p>}
    {administrator && value.accountSelection && <p>{value.accountSelection.mode === 'all-human'
      ? "Every person's Account is exported."
      : `${value.accountSelection.count ?? 0} Account${value.accountSelection.count === 1 ? ' is' : 's are'} exported.`}</p>}
    {administrator && consents !== null && <p>Personal consents: {consents}, carried over; not editable.</p>}
  </div>;
}

function GrantRow({ grant }: { grant: AccessGrant }) {
  const approvalId = grant.approval?.id ?? grant.approvalId ?? null;
  return <li className="knowledge-access-grant">
    <p className="knowledge-access-subject"><strong>{grant.subject.label ?? 'An identity that no longer exists'}</strong>
      {' '}({grant.subject.type === 'group' ? 'Group' : 'Account'}) &middot; {grant.operation}</p>
    <p className="knowledge-access-meta">Added by {addedByText(grant.addedBy)}{grant.addedAt ? ` on ${when(grant.addedAt)}` : ''}
      {' '}&middot; {grant.expiresAt ? `expires ${when(grant.expiresAt)}` : 'does not expire'}</p>
    {approvalId && <p className="knowledge-access-meta">Approval {approvalId.slice(0, 8)}
      {grant.approval ? `: ${APPROVAL_EXPORT_TEXT[grant.approval.export]}` : ''}</p>}
    {grant.delivered !== undefined && <p className={`knowledge-access-delivered${grant.delivered ? '' : ' knowledge-access-delivered--no'}`}>
      {grant.delivered ? 'Delivered: yes' : `Delivered: no, ${grant.notDeliveredReason ? NOT_DELIVERED_TEXT[grant.notDeliveredReason] : 'not carried'}`}</p>}
  </li>;
}

function ProjectCard({ project, sourceId }: { project: AccessProject; sourceId: string }) {
  const headingId = `knowledge-access-project-${project.id}`;
  return <li className="knowledge-access-project">
    <div className="knowledge-access-project-head">
      <h4 id={headingId}>{project.name}</h4>
      <span className={`knowledge-access-badge${project.exported ? '' : ' knowledge-access-badge--off'}`}>
        {project.exported ? 'Exported' : 'Not exported'}{project.active ? '' : ', not active'}</span>
    </div>
    {project.grants.length === 0
      ? <p className="knowledge-access-meta">No compartment grants on this Project.</p>
      : <ul className="knowledge-access-grants" aria-labelledby={headingId}>
        {project.grants.map((grant, index) => <GrantRow key={`${grant.subject.type}-${grant.subject.id ?? grant.subject.label}-${grant.operation}-${index}`} grant={grant} />)}
      </ul>}
    <div className="knowledge-access-actions">
      <ShareButton objectType="project" objectId={project.id} objectTitle={project.name} label="Manage Project access" />
      <span className="knowledge-access-meta">Sharing this Project automatically grants Project Knowledge read (User) or read &amp; write (Manager / Admin).</span>
    </div>
    {project.exported
      ? <RequestChangeButton target={{ kind: 'project', projectId: project.id, projectName: project.name, knowledgeSourceId: sourceId }} />
      : <p className="knowledge-access-meta">Not exported to this source, so a request for its compartment would be refused.</p>}
  </li>;
}

function SourceAccessView({ source, administrator }: { source: Choice; administrator: boolean }) {
  const [result, setResult] = useState<AccessResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { principals } = usePrincipals();
  const { config } = useRelayHallConfig();
  const [stepUp, setStepUp] = useState<StepUpRequest | null>(null);
  const [outcome, setOutcome] = useState<{ kind: 'notice' | 'error'; message: string } | null>(null);
  const surface = useCallback((kind: 'notice' | 'error', message: string) => setOutcome({ kind, message }), []);
  useEffect(() => {
    let live = true;
    setResult(null);
    void loadSourceAccess(source.id).then((value) => { if (live) setResult(value); });
    return () => { live = false; };
  }, [source.id, attempt]);
  if (result === null) return <p role="status">Reading who may use {source.name}…</p>;
  if (!result.ok && result.reason === 'not-found') return <p>Access to {source.name} is not available to you.</p>;
  if (!result.ok) {
    return <div role="alert" className="knowledge-sources-error">
      <p>Who may use {source.name} could not be read just now.</p>
      <Button variant="secondary" size="compact" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
    </div>;
  }
  const access: SourceAccess = result.access;
  const isAdministrator = administrator && access.viewer === 'administrator';
  return <div className="knowledge-access-source">
    <ExportLine value={access.export} administrator={isAdministrator} consents={access.personalConsents} />
    <h3>{isAdministrator ? 'Projects and their compartment grants' : 'Your Projects and their compartment grants'}</h3>
    {access.projects.length === 0
      ? <p>{isAdministrator ? 'No Project is exported to this source and none holds a grant.' : 'You own no Project here.'}</p>
      : <ul className="knowledge-access-projects">{access.projects.map((project) => <ProjectCard key={project.id} project={project} sourceId={source.id} />)}</ul>}
    {access.truncated && <p className="knowledge-access-meta">The list was cut short; not every Project or grant is shown.</p>}
    <p className="knowledge-access-meta">A grant ends at its expiry; there is no removal request yet.</p>
    {isAdministrator
      ? <SharedWritersPanel key={source.id} sourceId={source.id} principals={principals} requestStepUp={setStepUp} surface={surface}
        auditTrailAvailable={config.features.auditLog} />
      : <section className="knowledge-access-writers" aria-labelledby="knowledge-access-writers-heading">
        <h3 id="knowledge-access-writers-heading">Shared-area writers</h3>
        {access.writers.length === 0 ? <p>Nobody can write this source&apos;s shared area.</p>
          : <ul>{access.writers.map((writer) => <li key={writer.accountId}>{writer.label}</li>)}</ul>}
      </section>}
    {outcome && <div className={outcome.kind === 'error' ? 'axm-error' : 'axm-notice'} role={outcome.kind === 'error' ? 'alert' : 'status'}>{outcome.message}</div>}
    {stepUp && <StepUpDialog
      action={stepUp.action}
      targetId={stepUp.targetId}
      description={stepUp.description}
      onToken={(token) => { const request = stepUp; setStepUp(null); request.onToken(token); }}
      onCancel={() => { const request = stepUp; setStepUp(null); request.onCancel?.(); }}
    />}
  </div>;
}

/**
 * THE ACCESS TAB (card 1fd5de08, F14 line 3, slice F14-3b; design ratified as
 * E497, section 3.2, choice C4).
 *
 * Per knowledge source, read-only: the Projects exported to it and each one's
 * compartment grants, whether each grant is delivered to the source, the
 * shared-area writers and (for administrators) the personal-consent count. The
 * paths to change things are the existing ones: "Request a change" on an
 * exported Project (a knowledge.compartment request decided on the approvals
 * hub) and, for administrators, the shared-writer act with its step-up. The
 * core decides what each viewer receives.
 */
export function KnowledgeAccess({ viewer, sources }: {
  viewer: 'administrator' | 'owner';
  sources: ReadonlyArray<{ id: string; name: string; inProcess?: boolean; slug?: string }>;
}) {
  const [listed, setListed] = useState<Choice[] | null>(viewer === 'owner' ? externalSources(sources).map(({ id, name }) => ({ id, name })) : null);
  const [chosen, setChosen] = useState('');
  useEffect(() => {
    if (viewer !== 'administrator') return undefined;
    let live = true;
    loadSourcesView()
      .then((view) => { if (live) setListed(externalSources(view.sources).map(({ id, name }) => ({ id, name }))); })
      .catch(() => { if (live) setListed(externalSources(sources).map(({ id, name }) => ({ id, name }))); });
    return () => { live = false; };
  }, [viewer, sources]);
  const current = useMemo(() => listed?.find((s) => s.id === chosen) ?? listed?.[0] ?? null, [listed, chosen]);
  return <section className="knowledge-access" aria-labelledby="knowledge-access-heading">
    <h2 id="knowledge-access-heading">Access</h2>
    <p className="knowledge-sources-intro">{viewer === 'administrator'
      ? "Who may read and write each source's Project compartments and its shared area, as the source receives it. Read-only: a change is a request decided on the approvals hub, or the shared-writer act."
      : 'The Projects you own, who may read their knowledge compartments, and who writes the shared area. Read-only: ask for a change with Request a change.'}</p>
    {listed === null && <p role="status">Loading sources…</p>}
    {listed !== null && listed.length === 0 && <p>No knowledge source takes compartment grants here.</p>}
    {listed !== null && listed.length > 1 && <div className="form-group knowledge-access-picker">
      <label htmlFor="knowledge-access-source">Knowledge source</label>
      <Select id="knowledge-access-source" value={current?.id ?? ''} onChange={(event) => setChosen(event.target.value)}>
        {listed.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
      </Select>
    </div>}
    {current && <SourceAccessView key={current.id} source={current} administrator={viewer === 'administrator'} />}
  </section>;
}
