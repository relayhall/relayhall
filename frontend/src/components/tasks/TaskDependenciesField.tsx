import { useEffect, useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';
import type { Task, TaskStatus } from '../../types/task';
import { TASK_SEARCH_STATUSES, taskRowsFromBoard, taskSearchUrl } from '../pickers/objectPickerData';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Card a5ff4546 (owner ruling E766): the Relations panel's Dependencies, as
 * links to each Task's own page, with add and remove controls.
 *
 * Authority is the SERVER'S. The controls show only when the Task read's
 * caller-scoped `dependencyAccess` says this caller may add (POST, Task write)
 * or remove (DELETE, Task admin or account control); an absent hint hides
 * them. That hint is a display decision, never a gate: each act is the same
 * REST request the CLI and the MCP tools send, so the door repeats every check
 * and its refusal is shown here in plain words. The picker lists only Tasks
 * the board answers to this caller's search, which it narrows to Tasks the
 * caller can read.
 */
export type DependencyAccess = NonNullable<Task['dependencyAccess']>;
export interface DependencyRow { id: string; title: string; status?: TaskStatus | string }

const STATUS_DOT: Record<string, string> = {
  ideas: 'task-detail-status-dot--ideas',
  todo: 'task-detail-status-dot--todo',
  'in-progress': 'task-detail-status-dot--in-progress',
  review: 'task-detail-status-dot--review',
  stuck: 'task-detail-status-dot--stuck',
  completed: 'task-detail-status-dot--completed',
  archived: 'task-detail-status-dot--archived',
};
const statusDot = (status?: string) => (status && STATUS_DOT[status]) || 'task-detail-status-dot--unknown';

/** The board's refusal, in plain words. Unknown codes keep the server's own message. */
const REFUSALS: Record<string, string> = {
  SELF_DEPENDENCY: 'A Task cannot depend on itself.',
  CIRCULAR_DEPENDENCY: 'That would make a cycle: the chosen Task already depends on this Task, directly or through other Tasks.',
  DEPENDENCY_EXISTS: 'This Task already depends on the chosen Task.',
  UNKNOWN_DEPENDENCY: 'The chosen Task was not found.',
  RESOURCE_NOT_FOUND: 'The Task was not found.',
  TASK_NOT_FOUND: 'The Task was not found.',
  DEPENDENCY_NOT_FOUND: 'That Dependency was already removed.',
  FORBIDDEN: 'You are not allowed to change this Task’s Dependencies.',
};

export function dependencyRefusalMessage(status: number, data: { code?: unknown; error?: unknown; message?: unknown }): string {
  const code = typeof data.code === 'string' ? data.code : '';
  if (REFUSALS[code]) return REFUSALS[code];
  if (status === 403) return REFUSALS.FORBIDDEN;
  if (status === 404) return REFUSALS.RESOURCE_NOT_FOUND;
  const text = typeof data.message === 'string' ? data.message : typeof data.error === 'string' ? data.error : '';
  return text || 'The Dependency change was not saved.';
}

async function readEnvelope(response: Response) {
  return response.json().catch(() => ({}));
}

function useDebounced(value: string, delayMs: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

export function TaskDependenciesField({ taskId, access, dependencies, blocked, blockingTasks, loading, failed }: {
  taskId: string;
  access?: Task['dependencyAccess'] | null;
  dependencies: DependencyRow[];
  blocked?: boolean;
  blockingTasks?: Task['blockingTasks'];
  loading: boolean;
  failed: boolean;
}) {
  const queryClient = useQueryClient();
  const canAdd = access?.add?.allowed === true;
  const canRemove = access?.remove?.allowed === true;
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState('');
  const [notice, setNotice] = useState('');
  const searchId = useId();
  const term = useDebounced(search.trim(), 250);
  const candidates = useQuery({
    queryKey: ['task-detail-dependency-candidates', taskId, term],
    enabled: adding && canAdd && term.length >= 2,
    queryFn: async () => {
      // E1237: the board's search admits rows BEFORE it limits them, so a Task
      // this caller cannot read never takes a result slot (GET /tasks?q=&limit=
      // limits first). The Task itself is dropped below.
      const response = await authenticatedFetch(taskSearchUrl(term));
      const data = await readEnvelope(response);
      const rows = response.ok && data.success !== false ? taskRowsFromBoard(data, TASK_SEARCH_STATUSES) : null;
      if (!rows) throw new Error('Tasks could not be searched.');
      return rows as DependencyRow[];
    },
  });
  const listed = new Set(dependencies.map(dependency => dependency.id.toLowerCase()));
  const offered = (candidates.data || []).filter(candidate => candidate.id.toLowerCase() !== taskId.toLowerCase() && !listed.has(candidate.id.toLowerCase()));
  // E1244 ("A now, C later"): `blocked` is one bit across all upstream edges
  // (including concealed blockers). Show the plain non-identifying marker only
  // after dependencies load when no visible dependency already explains it.
  const hasVisibleBlocker =
    (blockingTasks?.length ?? 0) > 0 ||
    dependencies.some(
      (dependency) =>
        Boolean(dependency.status) &&
        dependency.status !== 'completed' &&
        dependency.status !== 'archived',
    );
  const hiddenBlocker = Boolean(blocked) && !loading && !failed && !hasVisibleBlocker;

  const changed = async (message: string) => {
    setNotice(message);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['task-detail-dependencies', taskId] }),
      queryClient.invalidateQueries({ queryKey: ['task-detail'] }),
    ]);
  };
  const send = async (method: 'POST' | 'DELETE', path: string, body: unknown, done: string) => {
    if (busy) return;
    setBusy(true); setRefusal(''); setNotice('');
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}${path}`, method === 'POST'
        ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { method });
      const data = await readEnvelope(response);
      if (!response.ok || data.success === false) { setRefusal(dependencyRefusalMessage(response.status, data)); return; }
      await changed(done);
    } catch {
      setRefusal('The Dependency change could not be sent.');
    } finally { setBusy(false); }
  };
  const add = (candidate: DependencyRow) => send('POST', `/tasks/${encodeURIComponent(taskId)}/dependencies`,
    { dependsOn: candidate.id }, `This Task now depends on ${candidate.title}.`).then(() => setSearch(''));
  const remove = (dependency: DependencyRow) => send('DELETE',
    `/tasks/${encodeURIComponent(taskId)}/dependencies/${encodeURIComponent(dependency.id)}`, undefined,
    `This Task no longer depends on ${dependency.title}.`);

  return <div className="task-detail-field-value">
    {loading ? 'Loading…' : failed ? <span role="alert">Dependencies could not be loaded.</span> : <>
      {dependencies.length
        ? <ul className="task-detail-relation-list task-detail-links-editor-list">{dependencies.map(dependency => <li key={dependency.id}>
          <span><span className={`task-detail-status-dot ${statusDot(dependency.status)}`} aria-hidden="true" /><Link className="task-detail-inline-link" to={`/tasks/${dependency.id}`}>{dependency.title}</Link></span>
          {canRemove ? <Button variant="secondary" size="compact" disabled={busy} ariaLabel={`Remove dependency on ${dependency.title}`} onClick={() => { void remove(dependency); }}>Remove</Button> : null}
        </li>)}</ul>
        : hiddenBlocker ? null : 'No Dependencies'}
      {hiddenBlocker ? <p className="task-detail-empty-line">Blocked by work you cannot see.</p> : null}
    </>}
    {canAdd && !loading && !failed ? (adding ? <div className="task-detail-field-editor">
      <label htmlFor={searchId}>Find a Task to depend on</label>
      <input id={searchId} type="search" value={search} autoComplete="off" onChange={event => setSearch(event.target.value)} />
      {term.length < 2 ? <p className="task-detail-empty-line">Type at least two characters of a title or id.</p>
        : candidates.isLoading ? <p className="task-detail-empty-line" role="status">Searching…</p>
          : candidates.isError ? <p className="task-detail-inline-error" role="alert">Tasks could not be searched.</p>
            : offered.length ? <ul className="task-detail-links-editor-list" aria-label="Matching Tasks">{offered.map(candidate => <li key={candidate.id}>
              <span>{candidate.title} <code>{candidate.id.slice(0, 8)}</code></span>
              <Button variant="secondary" size="compact" disabled={busy} ariaLabel={`Add dependency on ${candidate.title}`} onClick={() => { void add(candidate); }}>Add</Button>
            </li>)}</ul>
              : <p className="task-detail-empty-line" role="status">No matching Tasks you can read.</p>}
      <div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { setAdding(false); setSearch(''); setRefusal(''); }}>Done adding Dependencies</Button></div>
    </div> : <div className="task-detail-editor-actions"><Button variant="secondary" size="compact" onClick={() => { setAdding(true); setNotice(''); }}>Add Dependency</Button></div>) : null}
    {refusal ? <p className="task-detail-inline-error" role="alert">{refusal}</p> : null}
    {notice ? <p className="task-detail-empty-line" role="status">{notice}</p> : null}
  </div>;
}

/** Tasks that depend on this one, as links. Read-only: the edge belongs to the dependent Task. */
export function TaskDependentsList({ dependents }: { dependents: DependencyRow[] }) {
  return dependents.length
    ? <ul className="task-detail-relation-list">{dependents.map(dependent => <li key={dependent.id}><span className={`task-detail-status-dot ${statusDot(dependent.status)}`} aria-hidden="true" /><Link className="task-detail-inline-link" to={`/tasks/${dependent.id}`}>{dependent.title}</Link></li>)}</ul>
    : <>No Dependents</>;
}
