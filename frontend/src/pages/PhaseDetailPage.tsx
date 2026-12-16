import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useOutletContext, useParams } from 'react-router-dom';
import { ChevronLeft, Compass } from 'lucide-react';
import { authenticatedFetch } from '../utils/auth';
import { isIntentionalAbort } from '../utils/fetchAbort';
import { useWebSocket } from '../hooks/useWebSocket';
import { CONCEALED_STATUSES, projectPath } from '../utils/projectRoutes';
import { PhaseForm, PHASE_STATUS_LABEL } from '../components/projects/PhaseForm';
import { ProjectTaskList } from '../components/projects/ProjectTaskList';
import { Button } from '../components/Button';
import { ShareButton } from '../components/access/ShareButton';
import { OpenInAccessMapLink } from '../components/accessMap/OpenInAccessMapLink';
import type { Project } from '../types/project';
import type { Task } from '../types/task';
import type { Phase } from './PhasesPage';
import './PhasesPage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/** A Phase as `GET /phases/{id}` returns it; `description` is optional on older servers. */
type PhaseRecord = Phase & { description?: string | null; restrictedAccess?: boolean };

type PageState =
  | { kind: 'loading' }
  | { kind: 'ready'; phase: PhaseRecord }
  | { kind: 'not-found' }
  | { kind: 'error' };

type TasksState =
  | { kind: 'loading' }
  | { kind: 'ready'; tasks: Task[] }
  | { kind: 'error' };

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * ONE PHASE'S OWN PAGE (E797), drawn inside its Project's page at
 * `/projects/<id>/phases/<phaseId>`: the Phase's name, goal and description,
 * its Tasks, and the shared Phase form. It reads with the routes the board
 * already has (`GET /phases/{id}`, `GET /tasks?project=…&phaseId=…`) and edits
 * through the same `PATCH /phases/{id}` the Phases list uses, so it adds no
 * route and no authority. A Phase the reader cannot read, an unknown id and a
 * Phase of another Project are all "not found", and nothing of them is drawn.
 */
export function PhaseDetailPage() {
  const { id: routeProjectId = '', phaseId = '' } = useParams<{ id: string; phaseId: string }>();
  const project = useOutletContext<Project>();
  const projectId = project?.id ?? routeProjectId;
  const projectName = project?.name ?? '';
  const { subscribe, connected } = useWebSocket();
  const [state, setState] = useState<PageState>({ kind: 'loading' });
  const [tasks, setTasks] = useState<TasksState>({ kind: 'loading' });
  const [notice, setNotice] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0);
  const generation = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    const current = ++generation.current;
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/phases/${encodeURIComponent(phaseId)}`);
      const data = await response.json().catch(() => null);
      if (current !== generation.current) return;
      const phase = response.ok && data?.success ? (data.phase as PhaseRecord | undefined) : undefined;
      if (phase && typeof phase.projectId === 'string' && sameId(phase.projectId, projectId)) {
        setState({ kind: 'ready', phase });
      } else if (phase || CONCEALED_STATUSES.includes(response.status)) {
        // A Phase of another Project is not this Project's Phase: the same
        // answer as one the reader cannot read, and nothing of it is kept.
        setState({ kind: 'not-found' });
        setTasks({ kind: 'loading' });
        return;
      } else {
        setState({ kind: 'error' });
        return;
      }
    } catch (error) {
      if (current !== generation.current) return;
      if (!isIntentionalAbort(error)) console.error('Failed to load phase:', error);
      setState({ kind: 'error' });
      return;
    }
    // The Project's Work view read, narrowed to this Phase.
    try {
      const query = `project=${encodeURIComponent(projectName)}&phaseId=${encodeURIComponent(phaseId)}`;
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks?${query}`);
      const data = await response.json().catch(() => null);
      if (current !== generation.current) return;
      setTasks(response.ok && data?.success ? { kind: 'ready', tasks: (data.tasks ?? []) as Task[] } : { kind: 'error' });
    } catch (error) {
      if (current !== generation.current) return;
      if (!isIntentionalAbort(error)) console.error('Failed to load phase tasks:', error);
      setTasks({ kind: 'error' });
    }
  }, [phaseId, projectId, projectName]);

  useEffect(() => {
    setState({ kind: 'loading' });
    setTasks({ kind: 'loading' });
    setNotice(null);
    void load();
  }, [load]);
  useEffect(() => subscribe('project.authority_changed', () => { void load(); }), [subscribe, load]);
  useEffect(() => { if (connected) void load(); }, [connected, load]);

  // Focus moves to this page's heading once it knows what it shows; the
  // title never names a Phase the page does not draw.
  const settled = state.kind !== 'loading';
  const shownName = state.kind === 'ready' ? state.phase.name : null;
  useEffect(() => {
    if (settled) headingRef.current?.focus();
  }, [settled, phaseId]);
  useEffect(() => {
    if (typeof document === 'undefined' || !settled) return;
    document.title = shownName !== null
      ? `${shownName} · Phase · ${projectName}`
      : `Phase not found · ${projectName}`;
  }, [settled, shownName, projectName]);

  const backToPhases = (
    <Link className="phase-page-back" to={projectPath(projectId, 'phases')}>
      <ChevronLeft size={16} aria-hidden="true" /> Back to Phases
    </Link>
  );

  if (state.kind === 'loading') {
    return <div className="phases-loading" role="status">Loading phase…</div>;
  }

  if (state.kind === 'not-found' || state.kind === 'error') {
    const notFound = state.kind === 'not-found';
    return (
      <section className="phase-page-state" aria-labelledby="phase-page-state-heading">
        <h2 id="phase-page-state-heading" ref={headingRef} tabIndex={-1}>
          {notFound ? 'Phase not found' : 'Phase could not be loaded'}
        </h2>
        <p role="alert">
          {notFound ? 'The requested phase does not exist in this project.' : 'The phase could not be loaded. Check your connection and try again.'}
        </p>
        {!notFound && <Button variant="secondary" size="compact" onClick={() => { void load(); }}>Retry</Button>}
        {backToPhases}
      </section>
    );
  }

  const { phase } = state;
  return (
    <div className="phases-page phase-page">
      {backToPhases}
      <div className="phases-header">
        <h2 id="phase-page-heading" ref={headingRef} tabIndex={-1}>
          <Compass size={20} aria-hidden="true" /> {phase.name}
        </h2>
        <span className="phases-status">{PHASE_STATUS_LABEL[phase.status] ?? phase.status}</span>
        <ShareButton objectType="phase" objectId={phase.id} objectTitle={phase.name} isConfidentialPhase={Boolean(phase.restrictedAccess)} parentProjectId={projectId} parentProjectName={projectName} onChanged={() => { void load(); }} />
        <OpenInAccessMapLink nodeId={`phase:${phase.id}`} />
      </div>

      {notice && <div className="phases-notice" role="status">{notice}</div>}

      <section className="phase-page-section" aria-labelledby="phase-page-goal">
        <h3 id="phase-page-goal">Phase goal <span className="share-button-inline-helper">· Follows Project access</span></h3>
        {phase.goal
          ? <p className="phases-goal">{phase.goal}</p>
          : <p className="phase-page-empty">No goal set yet.</p>}
        {phase.description && <p className="phases-goal">{phase.description}</p>}
      </section>

      <section className="phase-page-section" aria-labelledby="phase-page-tasks">
        <h3 id="phase-page-tasks">
          Tasks{tasks.kind === 'ready' ? ` (${tasks.tasks.length})` : ''}
        </h3>
        {tasks.kind === 'loading' && <div className="phases-loading">Loading tasks…</div>}
        {tasks.kind === 'error' && <div className="phases-error">The phase's tasks could not be loaded.</div>}
        {tasks.kind === 'ready' && tasks.tasks.length === 0 && (
          <p className="phase-page-empty">No tasks in this phase yet.</p>
        )}
        {tasks.kind === 'ready' && tasks.tasks.length > 0 && <ProjectTaskList tasks={tasks.tasks} />}
      </section>

      <section className="phase-page-section" aria-label="Edit phase">
        <PhaseForm
          key={`${phase.id}:${formKey}`}
          projectId={projectId}
          projectName={projectName}
          projectOwnerPrincipalId={project?.ownerPrincipalId ?? null}
          projectDefaultWorkerPrincipalId={project?.defaultWorkerPrincipalId ?? null}
          projectDefaultShepherdPrincipalId={project?.defaultShepherdPrincipalId ?? null}
          projectDefaultVerifierPrincipalId={project?.defaultVerifierPrincipalId ?? null}
          editing={phase}
          onSaved={() => { setNotice('Phase saved.'); void load().then(() => setFormKey(key => key + 1)); }}
          onCancel={() => { setNotice(null); setFormKey(key => key + 1); }}
          onPhaseChanged={next => setState({ kind: 'ready', phase: { ...phase, ...next } })}
          onMessage={setNotice}
        />
      </section>
    </div>
  );
}

export default PhaseDetailPage;
