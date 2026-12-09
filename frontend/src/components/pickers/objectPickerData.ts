import { useEffect, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Card b9402baa (owner ruling E1237): the data behind the shared object
 * pickers that replace raw-UUID inputs.
 *
 * CONCEALMENT (binding): every list here is one the server has already
 * narrowed to what this viewer may read, and NONE of them is limited before
 * that narrowing:
 *   - Projects: GET /projects reads the whole collection and narrows it
 *     (no limit, no count), so every readable Project and nothing else.
 *   - Groups: GET /groups, the same principals:read directory the Groups page
 *     lists (no limit, no count).
 *   - Tasks: GET /tasks/board?q=. The board puts the authorization predicate
 *     INSIDE the SQL (TaskManagerDB.queryBoardColumns), so the per-column LIMIT
 *     is applied to admitted rows only. A Task the viewer cannot read can
 *     neither appear nor take a slot from one that can. GET /tasks?q=&limit=
 *     is deliberately NOT used: it limits first and narrows after.
 * The pickers show no count, no "more results" flag and no cursor.
 */

export interface PickerProject { id: string; name: string; status?: string }
export interface PickerGroup { id: string; name: string }
export interface PickerTask { id: string; title: string; status?: string; project?: string | null }

export type LoadState<T> =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; items: T[] }
  | { kind: 'failed' };

/** Statuses a Task search covers by default: everything except archived. */
export const TASK_SEARCH_STATUSES = ['todo', 'in-progress', 'review', 'stuck', 'ideas', 'completed'] as const;
/** Admitted rows per status column the search asks for. */
export const TASK_SEARCH_PER_STATUS = 8;
/** A search starts at this many characters. */
export const TASK_SEARCH_MIN_CHARS = 2;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const data = await response.json();
    return data && typeof data === 'object' ? data as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function useListRead<T>(url: string, pick: (data: Record<string, unknown>) => T[] | null, enabled = true): LoadState<T> {
  const [state, setState] = useState<LoadState<T>>(enabled ? { kind: 'loading' } : { kind: 'idle' });
  useEffect(() => {
    if (!enabled) { setState({ kind: 'idle' }); return undefined; }
    let live = true;
    setState({ kind: 'loading' });
    (async () => {
      try {
        const response = await authenticatedFetch(url);
        const data = await readJson(response);
        const items = response.ok && data.success !== false ? pick(data) : null;
        if (live) setState(items ? { kind: 'ready', items } : { kind: 'failed' });
      } catch {
        if (live) setState({ kind: 'failed' });
      }
    })();
    return () => { live = false; };
    // pick is a module-level function per caller; the url is the identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, enabled]);
  return state;
}

const pickProjects = (data: Record<string, unknown>): PickerProject[] | null => {
  if (!Array.isArray(data.projects)) return null;
  return (data.projects as Array<Record<string, unknown>>)
    .filter((row) => typeof row?.id === 'string')
    .map((row) => ({
      id: String(row.id),
      name: typeof row.name === 'string' && row.name ? row.name : String(row.id).slice(0, 8),
      status: typeof row.status === 'string' ? row.status : undefined,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

const pickGroups = (data: Record<string, unknown>): PickerGroup[] | null => {
  if (!Array.isArray(data.groups)) return null;
  return (data.groups as Array<Record<string, unknown>>)
    .filter((row) => typeof row?.id === 'string')
    .map((row) => {
      const name = [row.name, row.displayName, row.handle].find((v) => typeof v === 'string' && v) as string | undefined;
      return { id: String(row.id), name: name ?? String(row.id).slice(0, 8) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
};

/** Every Project this viewer may read (GET /projects, narrowed, unlimited). */
export function useReadableProjects(enabled = true): LoadState<PickerProject> {
  return useListRead(`${API_BASE_URL}/projects`, pickProjects, enabled);
}

/** Every Group in the directory this viewer may read (GET /groups). */
export function useReadableGroups(enabled = true): LoadState<PickerGroup> {
  return useListRead(`${API_BASE_URL}/groups`, pickGroups, enabled);
}

const pickWarrants = (data: Record<string, unknown>): PickerProject[] | null => {
  if (!Array.isArray(data.warrants)) return null;
  return (data.warrants as Array<Record<string, unknown>>)
    .filter((row) => typeof row?.id === 'string')
    .map((row) => {
      const name = typeof row.name === 'string' && row.name ? row.name : `Warrant ${String(row.id).slice(0, 8)}`;
      const status = typeof row.status === 'string' ? row.status : undefined;
      return { id: String(row.id), name: status && status !== 'active' ? `${name} (${status})` : name, status };
    });
};

/** The Warrants this session may see (GET /warrants: the viewer's own
 *  subtree, or every Warrant for root; unlimited, no count). */
export function useReadableWarrants(enabled = true): LoadState<PickerProject> {
  return useListRead(`${API_BASE_URL}/warrants`, pickWarrants, enabled);
}

const pickProfiles = (data: Record<string, unknown>): PickerProject[] | null => {
  if (!Array.isArray(data.profiles)) return null;
  return (data.profiles as Array<Record<string, unknown>>)
    .filter((row) => typeof row?.id === 'string')
    .map((row) => ({ id: String(row.id), name: typeof row.name === 'string' && row.name ? row.name : String(row.id).slice(0, 8) }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

/** The Access profile catalogue this caller may list (GET /access-profiles:
 *  the route's own gate, the whole catalogue, no limit, no count). */
export function useReadableAccessProfiles(enabled = true): LoadState<PickerProject> {
  return useListRead(`${API_BASE_URL}/access-profiles`, pickProfiles, enabled);
}

const pickPhases = (data: Record<string, unknown>): PickerProject[] | null => {
  if (!Array.isArray(data.phases)) return null;
  return (data.phases as Array<Record<string, unknown>>)
    .filter((row) => typeof row?.id === 'string')
    .map((row) => ({
      id: String(row.id),
      name: typeof row.name === 'string' && row.name ? row.name : String(row.id).slice(0, 8),
      status: typeof row.status === 'string' ? row.status : undefined,
    }));
};

/** The Phases of one Project this viewer may read (GET /projects/:id/phases,
 *  narrowed per Phase, unlimited). Not read until a Project is chosen. */
export function useReadablePhases(projectId: string): LoadState<PickerProject> {
  const id = projectId.trim();
  const enabled = UUID_PATTERN.test(id);
  const state = useListRead(`${API_BASE_URL}/projects/${encodeURIComponent(id)}/phases`, pickPhases, enabled);
  return enabled ? state : { kind: 'ready', items: [] };
}

/** The board's admitted-before-limit Task search, as one request URL. */
export function taskSearchUrl(term: string, statuses: readonly string[] = TASK_SEARCH_STATUSES): string {
  const query = new URLSearchParams({
    q: term,
    statuses: statuses.join(','),
    perColumn: String(TASK_SEARCH_PER_STATUS),
  });
  return `${API_BASE_URL}/tasks/board?${query.toString()}`;
}

/** Flatten the board's columns into picker rows, de-duplicated by id, in
 *  the order of `statuses`. Only id, title, status and project are kept: the
 *  board row's other fields are not the picker's to show. */
export function taskRowsFromBoard(data: Record<string, unknown>, statuses: readonly string[]): PickerTask[] | null {
  const columns = data.columns;
  if (!columns || typeof columns !== 'object') return null;
  const seen = new Set<string>();
  const rows: PickerTask[] = [];
  for (const status of statuses) {
    const column = (columns as Record<string, unknown>)[status] as { items?: unknown } | undefined;
    const items = Array.isArray(column?.items) ? column!.items as Array<Record<string, unknown>> : [];
    for (const item of items) {
      if (typeof item?.id !== 'string') continue;
      const key = item.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        id: item.id,
        title: typeof item.title === 'string' && item.title ? item.title : item.id.slice(0, 8),
        status: typeof item.status === 'string' ? item.status : status,
        project: typeof item.project === 'string' ? item.project : null,
      });
    }
  }
  return rows;
}

function useDebounced(value: string, delayMs: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

export type TaskSearchState =
  | { kind: 'idle' }
  | { kind: 'searching' }
  | { kind: 'ready'; items: PickerTask[] }
  | { kind: 'failed' };

/** Debounced Task search by id, title or part of the description (and the
 *  Project name), over Tasks the viewer may read. */
export function useTaskSearch(rawTerm: string, statuses: readonly string[] = TASK_SEARCH_STATUSES, delayMs = 250): TaskSearchState {
  const term = useDebounced(rawTerm.trim(), delayMs);
  const [state, setState] = useState<TaskSearchState>({ kind: 'idle' });
  const statusKey = statuses.join(',');
  useEffect(() => {
    if (term.length < TASK_SEARCH_MIN_CHARS) {
      setState({ kind: 'idle' });
      return undefined;
    }
    let live = true;
    setState({ kind: 'searching' });
    const list = statusKey.split(',');
    (async () => {
      try {
        const response = await authenticatedFetch(taskSearchUrl(term, list));
        const data = await readJson(response);
        const rows = response.ok && data.success !== false ? taskRowsFromBoard(data, list) : null;
        if (live) setState(rows ? { kind: 'ready', items: rows } : { kind: 'failed' });
      } catch {
        if (live) setState({ kind: 'failed' });
      }
    })();
    return () => { live = false; };
  }, [term, statusKey]);
  return state;
}

/** One Task's title for a value the picker did not choose itself (an edit
 *  form's existing value, or an id typed under Advanced). GET /tasks/:id
 *  conceals a Task the viewer cannot read as not found, so the picker then
 *  shows only the id it was given. */
export function useTaskTitle(taskId: string, known: PickerTask | null): string | null {
  const [title, setTitle] = useState<string | null>(null);
  const id = taskId.trim();
  const knownTitle = known && known.id.toLowerCase() === id.toLowerCase() ? known.title : null;
  useEffect(() => {
    setTitle(null);
    if (knownTitle || !UUID_PATTERN.test(id)) return undefined;
    let live = true;
    (async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(id)}`);
        const data = await readJson(response);
        const task = (data.task && typeof data.task === 'object' ? data.task : data) as Record<string, unknown>;
        if (live && response.ok && typeof task.title === 'string') setTitle(task.title);
      } catch {
        /* an unreadable Task stays an id */
      }
    })();
    return () => { live = false; };
  }, [id, knownTitle]);
  return knownTitle ?? title;
}

/** Split a pasted id list (comma, space, semicolon or newline). */
export function splitIdList(text: string): string[] {
  return text.split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean);
}
