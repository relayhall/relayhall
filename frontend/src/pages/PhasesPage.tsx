import { ContextPreview, ContextPreviewTrigger, ContextPreviewPanel } from '../components/BriefContextPreview';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { BlueprintCapture } from '../components/blueprints/BlueprintCapture';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Compass, Plus, Pencil, Archive, ArchiveRestore, Copy, Trash2, GripVertical, ChevronUp, ChevronDown } from 'lucide-react';
import { authenticatedFetch } from '../utils/auth';
import { useWebSocket } from '../hooks/useWebSocket';
import { PhaseForm, PHASE_STATUS_LABEL } from '../components/projects/PhaseForm';
import { phasePath } from '../utils/projectRoutes';
import { makeIdempotencyKey } from '../utils/resources';
import { IconButton } from '../components/ui/IconButton';
import './PhasesPage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

// Phases are the grouping layer between Project and Task (RH-P2.4). They are
// ordered within their Project and MAY OVERLAP — position orders them, it
// does not make them exclusive. A Phase carries a goal: an outcome statement,
// a property and never an object of its own (vocabulary D-6).
//
// Archive is the routine, reversible way a Phase leaves the board. Hard
// delete is the restricted admin verb (§4.4) — offered, but behind an explicit
// confirmation, and the database refuses it while Tasks still point at the
// Phase. The 409 is surfaced in place: the row is never removed from the list
// on a refusal, so the page can never imply a deletion that did not happen.

export type PhaseStatus = 'todo' | 'in-progress' | 'completed' | 'archived';

export interface Phase {
  id: string;
  projectId: string;
  name: string;
  goal: string | null;
  status: PhaseStatus;
  position: number;
  /** Card 41e24358: the Verifier new cards landing here inherit; null = the Project's. */
  defaultWorkerPrincipalId?: string | null;
  defaultVerifierPrincipalId?: string | null;
  defaultShepherdPrincipalId?: string | null;
  stallTimeoutMinutes?: number;
  revision: string;
  createdAt: string;
  updatedAt: string;
}

const STATUS_LABEL = PHASE_STATUS_LABEL;

/** Move the Phase at `from` to `to` in a copy of the list (card c3853d59). */
export function movePhase<T>(list: T[], from: number, to: number): T[] {
  const next = list.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function PhasesPage() {
  const { id } = useParams<{ id: string }>();
  const { subscribe, connected } = useWebSocket();
  const { scopes } = useMyPrincipal();
  // Card 41e24358: who owns the Project decides who may set a Phase default.
  const [projectOwnerPrincipalId, setProjectOwnerPrincipalId] = useState<string | null>(null);
  const [projectDefaultWorkerPrincipalId, setProjectDefaultWorkerPrincipalId] = useState<string | null | undefined>(undefined);
  const [projectDefaultShepherdPrincipalId, setProjectDefaultShepherdPrincipalId] = useState<string | null | undefined>(undefined);
  const [projectDefaultVerifierPrincipalId, setProjectDefaultVerifierPrincipalId] = useState<string | null | undefined>(undefined);
  const canCapture = scopes?.some(scope => ['root','*','blueprints:write'].includes(scope));
  const [capturePhase, setCapturePhase] = useState<Phase | null>(null);
  const [phases, setPhases] = useState<Phase[]>([]);
  const loadGeneration = useRef(0);
  const [projectName, setProjectName] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);

  const [editing, setEditing] = useState<Phase | null>(null);
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Phase | null>(null);
  const [deleting, setDeleting] = useState(false);
  // Card c3853d59 (owner ruling E832): reordering. `canReorder` is the
  // server's hint from GET /projects/:id/phases (viewer.canReorder); the
  // controls never decide authority themselves, and the act re-decides it.
  const [canReorder, setCanReorder] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const moveButtons = useRef(new Map<string, HTMLButtonElement | null>());
  // Where keyboard focus goes once a Move up / Move down has SETTLED: the
  // buttons are disabled while the request runs, so focus can only land after
  // it, on the moved Phase's control in the order the page then shows.
  const pendingFocus = useRef<{ phaseId: string; direction: 'up' | 'down' } | null>(null);
  const phaseList = useRef<HTMLUListElement | null>(null);

  const load = useCallback(() => {
    if (!id) return;
    const generation = ++loadGeneration.current;
    setLoading(true);
    setError(null);
    const query = includeArchived ? '?includeArchived=true' : '';
    void (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE_URL}/projects/${id}/phases${query}`);
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
        const projectRes = await authenticatedFetch(`${API_BASE_URL}/projects/${id}`);
        const projectData = await projectRes.json().catch(() => null);
        if (!projectRes.ok || !projectData?.success) throw new Error('Project access could not be verified');
        if (generation !== loadGeneration.current) return;
        setPhases(data?.phases ?? []);
        setCanReorder(data?.viewer?.canReorder === true);
        setProjectName(projectData.project?.name ?? '');
        setProjectOwnerPrincipalId(projectData.project?.ownerPrincipalId ?? null);
        setProjectDefaultWorkerPrincipalId(projectData.project?.defaultWorkerPrincipalId ?? null);
        setProjectDefaultShepherdPrincipalId(projectData.project?.defaultShepherdPrincipalId ?? null);
        setProjectDefaultVerifierPrincipalId(projectData.project?.defaultVerifierPrincipalId ?? null);
      } catch (err) {
        if (generation !== loadGeneration.current) return;
        setPhases([]); setProjectName(''); setCanReorder(false);
        setEditing(null); setCreating(false); setConfirmDelete(null); setCapturePhase(null);
        setError(err instanceof Error ? err.message : 'Failed to load phases');
      } finally {
        if (generation === loadGeneration.current) setLoading(false);
      }
    })();
  }, [id, includeArchived]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const unsubscribe = subscribe('project.authority_changed', load);
    const onFocus = () => load();
    if (typeof window === 'undefined') return;
    window.addEventListener('focus', onFocus);
    return () => { unsubscribe(); window.removeEventListener('focus', onFocus); };
  }, [subscribe, load]);
  useEffect(() => { if (connected) load(); }, [connected, load]);

  // The form itself (components/projects/PhaseForm) is shared with each
  // Phase's own page (E797): same fields, same validation, same routes.
  const nextPosition = phases.length > 0 ? Math.max(...phases.map(p => p.position)) + 1 : 0;
  const openCreate = () => {
    setEditing(null);
    setCreating(true);
  };

  const openEdit = (phase: Phase) => {
    setCreating(false);
    setEditing(phase);
  };

  const closeForm = () => { setCreating(false); setEditing(null); };

  const toggleArchive = async (phase: Phase) => {
    const verb = phase.status === 'archived' ? 'unarchive' : 'archive';
    setError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE_URL}/phases/${phase.id}/${verb}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: phase.revision }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${verb} the phase`);
    }
  };

  const deletePhase = async (phase: Phase) => {
    setDeleting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`${API_BASE_URL}/phases/${phase.id}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409 && data?.code === 'PHASE_IN_USE') {
          // The phase stays in the list: nothing was deleted, and the message
          // says what to do instead.
          throw new Error(data.message || 'This phase still holds tasks. Move or unphase them first, or archive the phase instead.');
        }
        if (res.status === 403) {
          throw new Error('Deleting a phase requires phases:admin; archive it instead.');
        }
        throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
      }
      setConfirmDelete(null);
      setNotice(`Phase "${phase.name}" deleted.`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete the phase');
    } finally {
      setDeleting(false);
    }
  };

  const copyBrief = async (phase: Phase) => {
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`${API_BASE_URL}/phases/${phase.id}/brief`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 403) {
          throw new Error('Compiling a phase brief also requires tasks:read on this credential.');
        }
        throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
      }
      await navigator.clipboard.writeText(data?.brief ?? '');
      setNotice('Phase brief copied to the clipboard.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to compile the phase brief');
    }
  };

  // Reorder is offered on the active Phases only: archived Phases are not
  // part of the order the server accepts, so the controls stay hidden while
  // "Show archived" is on.
  const reorderable = canReorder && !includeArchived && phases.length > 1;

  const reorder = async (from: number, to: number, focus?: 'up' | 'down') => {
    if (!id || reordering || from === to || to < 0 || to >= phases.length) return;
    const previous = phases;
    const moved = previous[from];
    const next = movePhase(previous, from, to).map((phase, index) => ({ ...phase, position: index }));
    setError(null);
    setNotice(null);
    setPhases(next);
    setReordering(true);
    setAnnouncement(`Moved ${moved.name} to position ${to + 1} of ${next.length}.`);
    if (focus) pendingFocus.current = { phaseId: moved.id, direction: focus };
    try {
      const res = await authenticatedFetch(`${API_BASE_URL}/projects/${id}/phases/reorder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': makeIdempotencyKey() },
        body: JSON.stringify({ order: next.map(phase => phase.id) }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        const message = res.status === 409 && data?.code === 'PHASE_ORDER_MISMATCH'
          ? 'The phases changed since this page loaded; the list has been refreshed. Try the move again.'
          : res.status === 403
            ? 'You may not reorder the phases of this project.'
            : (data?.message || data?.error || `HTTP ${res.status}`);
        throw Object.assign(new Error(message), { refresh: res.status === 409 || res.status === 403 });
      }
      if (Array.isArray(data.phases)) setPhases(data.phases);
    } catch (err) {
      // Roll back to the order the server still holds.
      setPhases(previous);
      // A stale set or a lost authority re-reads the list (and the hint) first;
      // the reload clears the error line, so the reason is set after it.
      if ((err as { refresh?: boolean })?.refresh) load();
      setError(err instanceof Error ? err.message : 'Failed to reorder the phases');
      setAnnouncement(`Could not move ${moved.name}. The previous order is restored.`);
    } finally {
      setReordering(false);
    }
  };

  // Restore keyboard focus after a keyboard move settles (review B1): on
  // success and on a rolled-back failure alike, once the request is over and
  // any reload has finished. The moved Phase keeps the direction the user
  // pressed; at the first or last position that direction's button is
  // legitimately disabled, so the other one takes focus. If the controls are
  // gone after a reload (the hint turned false), the Phase's own link does.
  // Focus the user has since put somewhere else on the page is left alone.
  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || reordering || loading) return;
    pendingFocus.current = null;
    const active = typeof document === 'undefined' ? null : document.activeElement;
    if (active && active !== document.body && !phaseList.current?.contains(active)) return;
    const index = phases.findIndex(phase => phase.id === pending.phaseId);
    if (index < 0) return;
    const blocked = pending.direction === 'up' ? index === 0 : index === phases.length - 1;
    const direction = blocked ? (pending.direction === 'up' ? 'down' : 'up') : pending.direction;
    const button = moveButtons.current.get(`${pending.phaseId}:${direction}`);
    const target: HTMLElement | null | undefined = button && !button.disabled
      ? button
      : phaseList.current?.querySelector<HTMLElement>(`li[data-phase-id="${pending.phaseId}"] .phases-name-link`);
    target?.focus();
  }, [reordering, loading, phases]);

  const onDrop = (targetId: string) => {
    const from = phases.findIndex(phase => phase.id === dragId);
    const to = phases.findIndex(phase => phase.id === targetId);
    setDragId(null);
    setDropId(null);
    if (from >= 0 && to >= 0) void reorder(from, to);
  };

  const formOpen = creating || editing !== null;

  return (
    <div className="phases-page">
      <div className="phases-header">
        {/* A sub-view of the Project page (E792): the page carries the
            Project's name, the way back and the section navigation. */}
        <h2><Compass size={20} aria-hidden="true" /> Phases</h2>
        <div className="phases-actions">
          <label className="phases-toggle">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={e => setIncludeArchived(e.target.checked)}
            />
            Show archived
          </label>
          <button type="button" className="phases-action-btn" onClick={openCreate}>
            <Plus size={16} /> New phase
          </button>
        </div>
      </div>

      <p className="phases-intro">
        A phase groups tasks under one outcome. Phases are ordered within the
        project and may overlap — position orders them, it does not make them
        exclusive. A task's phase is optional: unphased tasks are the project
        backlog.
      </p>

      {error && <div className="phases-error">{error}</div>}
      {/* Card c3853d59: where a reorder lands, said once for screen readers. */}
      <p className="sr-only" aria-live="polite" aria-atomic="true" data-testid="phases-reorder-status">{announcement}</p>
      {notice && <div className="phases-notice">{notice}</div>}

      {formOpen && id && (
        <PhaseForm
          key={editing ? editing.id : 'new'}
          projectId={id}
          projectName={projectName}
          projectOwnerPrincipalId={projectOwnerPrincipalId}
          projectDefaultWorkerPrincipalId={projectDefaultWorkerPrincipalId}
          projectDefaultShepherdPrincipalId={projectDefaultShepherdPrincipalId}
          projectDefaultVerifierPrincipalId={projectDefaultVerifierPrincipalId}
          editing={editing}
          nextPosition={nextPosition}
          onSaved={() => { closeForm(); load(); }}
          onCancel={closeForm}
          onPhaseChanged={next => {
            setEditing(next);
            setPhases(current => current.map(phase => (phase.id === next.id ? next : phase)));
          }}
          onMessage={setNotice}
        />
      )}

      {loading && <div className="phases-loading">Loading phases…</div>}

      {!loading && phases.length === 0 && !error && (
        <div className="phases-empty">
          <Compass size={48} aria-hidden="true" />
          <h2>This project has no phases yet</h2>
          <p>
            Every task in the project is currently in the backlog. Create a phase
            to group work under one outcome and give a harness a goal it can be
            steered by.
          </p>
        </div>
      )}

      {!loading && phases.length > 0 && (
        <ul className="phases-list" ref={phaseList}>
          {phases.map((phase, index) => (
            <ContextPreview key={phase.id} kind="phase" elementId={phase.id} elementName={phase.name}>
            <li
              className={`phases-row phases-row-${phase.status}${dragId === phase.id ? ' phases-row-dragging' : ''}${dropId === phase.id && dragId !== phase.id ? ' phases-row-drop-target' : ''}`}
              data-phase-id={phase.id}
              onDragOver={reorderable && dragId ? (e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dropId !== phase.id) setDropId(phase.id); }) : undefined}
              onDrop={reorderable && dragId ? (e => { e.preventDefault(); onDrop(phase.id); }) : undefined}
            >
              <div className="phases-row-main">
                {reorderable && (
                  <span
                    className="phases-drag-handle"
                    draggable={!reordering}
                    aria-hidden="true"
                    title="Drag to reorder (or use Move up and Move down)"
                    data-testid={`phases-drag-${phase.id}`}
                    onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', phase.id); setDragId(phase.id); }}
                    onDragEnd={() => { setDragId(null); setDropId(null); }}
                  >
                    <GripVertical size={16} />
                  </span>
                )}
                <span className="phases-position">#{phase.position}</span>
                {/* Each Phase has its own page inside the Project page (E797). */}
                <Link className="phases-name phases-name-link" to={phasePath(id!, phase.id)}>{phase.name}</Link>
                <span className="phases-status" data-status={phase.status}>{STATUS_LABEL[phase.status]}</span>
              </div>
              {phase.goal && <p className="phases-goal">{phase.goal}</p>}
              <div className="phases-row-actions">
                <ContextPreviewTrigger className="phases-action-btn" />
                {reorderable && (
                  <>
                    <IconButton
                      ref={element => { moveButtons.current.set(`${phase.id}:up`, element); }}
                      className="phases-move-btn"
                      ariaLabel={`Move ${phase.name} up`}
                      title="Move up"
                      icon={<ChevronUp size={16} />}
                      disabled={reordering || index === 0}
                      onClick={() => void reorder(index, index - 1, 'up')}
                    />
                    <IconButton
                      ref={element => { moveButtons.current.set(`${phase.id}:down`, element); }}
                      className="phases-move-btn"
                      ariaLabel={`Move ${phase.name} down`}
                      title="Move down"
                      icon={<ChevronDown size={16} />}
                      disabled={reordering || index === phases.length - 1}
                      onClick={() => void reorder(index, index + 1, 'down')}
                    />
                  </>
                )}
                {canCapture && <button type="button" className="phases-action-btn" onClick={() => setCapturePhase(phase)}>Save as Blueprint</button>}
                <button type="button" className="phases-action-btn" onClick={() => openEdit(phase)}>
                  <Pencil size={16} /> Edit
                </button>
                <button type="button" className="phases-action-btn" onClick={() => copyBrief(phase)}>
                  <Copy size={16} /> Copy brief
                </button>
                <button type="button" className="phases-action-btn" onClick={() => toggleArchive(phase)}>
                  {phase.status === 'archived'
                    ? <><ArchiveRestore size={16} /> Unarchive</>
                    : <><Archive size={16} /> Archive</>}
                </button>
                {confirmDelete?.id === phase.id ? (
                  <>
                    <span className="phases-confirm">Delete permanently?</span>
                    <button
                      type="button"
                      className="phases-action-btn phases-danger"
                      onClick={() => deletePhase(phase)}
                      disabled={deleting}
                    >
                      {deleting ? 'Deleting…' : 'Yes, delete'}
                    </button>
                    <button type="button" className="phases-action-btn" onClick={() => setConfirmDelete(null)} disabled={deleting}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="phases-action-btn"
                    onClick={() => { setError(null); setNotice(null); setConfirmDelete(phase); }}
                    title="Hard delete (phases:admin) — archive is the routine path"
                  >
                    <Trash2 size={16} /> Delete
                  </button>
                )}
              </div>
              <ContextPreviewPanel />
            </li>
            </ContextPreview>
          ))}
        </ul>
      )}
    {capturePhase && <BlueprintCapture phaseId={capturePhase.id} projectId={id!} phaseName={capturePhase.name} onClose={() => setCapturePhase(null)} />}
    </div>
  );
}
