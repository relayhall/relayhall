import type { Principal, Task, TaskPriority } from '../../types/task';
import { phaseFilterLabel, type PhaseFilterOption, type PhaseFilterProject } from './phaseFilterScope';

export type TaskSortField = 'recent_activity' | 'time_added' | 'priority' | 'project';
export type TaskSortDirection = 'asc' | 'desc';
export type TaskGroupBy = 'none' | 'person' | 'phase' | 'project-phase';

export const DEFAULT_TASK_SORT_BY: TaskSortField = 'time_added';
export const DEFAULT_TASK_SORT_DIR: TaskSortDirection = 'desc';
export const DEFAULT_TASK_GROUP_BY: TaskGroupBy = 'none';

export const TASK_SORT_FIELDS: readonly TaskSortField[] = [
  'recent_activity',
  'time_added',
  'priority',
  'project',
];

export const TASK_SORT_DIRS: readonly TaskSortDirection[] = ['asc', 'desc'];
export const TASK_GROUP_BYS: readonly TaskGroupBy[] = ['none', 'person', 'phase', 'project-phase'];

const PRIORITY_WEIGHT: Record<TaskPriority, number> = {
  urgent: 4,
  high: 3,
  normal: 2,
  low: 1,
  someday: 0,
};

function timestampOf(iso: string | undefined | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function createdOf(task: Task): string | undefined {
  return task.created || (task as Task & { createdAt?: string }).createdAt;
}

function updatedOf(task: Task): string | undefined {
  return task.updated || (task as Task & { updatedAt?: string }).updatedAt;
}

/**
 * Deterministic task ordering matching the server's `/tasks/board` ORDER BY
 * clauses so client-side sorting, optimistic mutations, and WS updates agree.
 */
export function sortTasks(
  tasks: readonly Task[],
  sortBy: TaskSortField = DEFAULT_TASK_SORT_BY,
  sortDir: TaskSortDirection = DEFAULT_TASK_SORT_DIR,
): Task[] {
  if (tasks.length <= 1) return [...tasks];
  const sign = sortDir === 'asc' ? 1 : -1;
  return [...tasks].sort((a, b) => {
    let cmp = 0;
    if (sortBy === 'recent_activity') {
      cmp = (timestampOf(updatedOf(a)) - timestampOf(updatedOf(b))) * sign;
    } else if (sortBy === 'priority') {
      const wa = PRIORITY_WEIGHT[a.priority] ?? -1;
      const wb = PRIORITY_WEIGHT[b.priority] ?? -1;
      cmp = (wa - wb) * sign;
    } else if (sortBy === 'project') {
      const pa = (a.project ?? '').trim();
      const pb = (b.project ?? '').trim();
      if (Boolean(pa) !== Boolean(pb)) return pa ? -1 : 1;
      cmp = pa.localeCompare(pb, undefined, { sensitivity: 'base' }) * sign;
    } else {
      cmp = (timestampOf(createdOf(a)) - timestampOf(createdOf(b))) * sign;
    }
    if (cmp !== 0) return cmp;
    const createdTie = timestampOf(createdOf(b)) - timestampOf(createdOf(a));
    if (createdTie !== 0) return createdTie;
    return b.id.localeCompare(a.id);
  });
}

export interface PersonTaskGroup {
  key: string;
  label: string;
  isUnassigned: boolean;
  tasks: Task[];
}

function resolveHumanOrWorker(
  principalId: string,
  principalsById?: Map<string, Principal>,
): { key: string; label: string } {
  const direct = principalsById?.get(principalId);
  if (!direct) {
    return { key: `principal:${principalId}`, label: `Worker ${principalId.slice(0, 8)}` };
  }
  const seen = new Set<string>([direct.id]);
  let cursor: Principal = direct;
  let human: Principal | null = cursor.kind === 'human' ? cursor : null;
  while (!human && cursor.parentPrincipalId && !seen.has(cursor.parentPrincipalId)) {
    seen.add(cursor.parentPrincipalId);
    const parent: Principal | undefined = principalsById?.get(cursor.parentPrincipalId);
    if (!parent) break;
    cursor = parent;
    if (cursor.kind === 'human') human = cursor;
  }
  const owner = human ?? direct;
  return {
    key: `principal:${owner.id}`,
    label: owner.displayName?.trim() || owner.handle,
  };
}

/**
 * Group column tasks by owning person (resolving Connectors/Agents up to their
 * Human account when present) with Unassigned placed last.
 */
export function groupTasksByPerson(
  tasks: readonly Task[],
  principalsById?: Map<string, Principal>,
): PersonTaskGroup[] {
  const groups = new Map<string, PersonTaskGroup>();
  for (const task of tasks) {
    const workerId = task.assigneePrincipalId ?? task.ownerPrincipalId ?? null;
    const resolved = workerId
      ? { ...resolveHumanOrWorker(workerId, principalsById), isUnassigned: false }
      : { key: '__unassigned__', label: 'Unassigned', isUnassigned: true };
    let bucket = groups.get(resolved.key);
    if (!bucket) {
      bucket = { ...resolved, tasks: [] };
      groups.set(resolved.key, bucket);
    }
    bucket.tasks.push(task);
  }
  return Array.from(groups.values()).sort((a, b) => {
    if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
}

export interface TaskGroupSection {
  key: string;
  label: string;
  isFallback: boolean;
  tasks: Task[];
  subgroups?: TaskGroupSection[];
}

/**
 * Group column tasks by Phase (ordered by Phase position, then name) with
 * unphased tasks placed last under `No phase`.
 */
export function groupTasksByPhase(
  tasks: readonly Task[],
  phasesById?: Map<string, PhaseFilterOption>,
): TaskGroupSection[] {
  interface PhaseBucket extends TaskGroupSection {
    position: number;
    name: string;
  }
  const groups = new Map<string, PhaseBucket>();
  for (const task of tasks) {
    const phaseId = task.phaseId ?? null;
    const phase = phaseId ? phasesById?.get(phaseId) : undefined;
    const key = phaseId ? `phase:${phaseId}` : '__no_phase__';
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = phaseId
        ? {
            key,
            label: phase ? phaseFilterLabel(phase) : `Phase ${phaseId.slice(0, 8)}`,
            isFallback: false,
            tasks: [],
            position: phase ? phase.position : Number.MAX_SAFE_INTEGER,
            name: phase ? phase.name : phaseId,
          }
        : {
            key,
            label: 'No phase',
            isFallback: true,
            tasks: [],
            position: Number.MAX_SAFE_INTEGER,
            name: '',
          };
      groups.set(key, bucket);
    }
    bucket.tasks.push(task);
  }
  return Array.from(groups.values())
    .sort((a, b) => {
      if (a.isFallback !== b.isFallback) return a.isFallback ? 1 : -1;
      if (a.position !== b.position) return a.position - b.position;
      const byName = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      if (byName !== 0) return byName;
      return a.key.localeCompare(b.key);
    })
    .map(({ key, label, isFallback, tasks: bucketTasks }) => ({ key, label, isFallback, tasks: bucketTasks }));
}

/**
 * Group column tasks by Project (alphabetically, `No project` last), nesting
 * each Project's Tasks by Phase inside `subgroups`.
 */
export function groupTasksByProjectPhase(
  tasks: readonly Task[],
  phasesById?: Map<string, PhaseFilterOption>,
  projectsById?: Map<string, PhaseFilterProject>,
): TaskGroupSection[] {
  const projects = new Map<string, TaskGroupSection>();
  for (const task of tasks) {
    const directName = (task.project ?? '').trim();
    const phaseProjectId = !directName && task.phaseId ? phasesById?.get(task.phaseId)?.projectId ?? null : null;
    const resolvedName = directName || (phaseProjectId ? (projectsById?.get(phaseProjectId)?.name ?? '').trim() : '');
    const key = resolvedName ? `project:${resolvedName}` : '__no_project__';
    let bucket = projects.get(key);
    if (!bucket) {
      bucket = {
        key,
        label: resolvedName || 'No project',
        isFallback: !resolvedName,
        tasks: [],
      };
      projects.set(key, bucket);
    }
    bucket.tasks.push(task);
  }
  return Array.from(projects.values())
    .sort((a, b) => {
      if (a.isFallback !== b.isFallback) return a.isFallback ? 1 : -1;
      return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
    })
    .map(group => ({
      ...group,
      subgroups: groupTasksByPhase(group.tasks, phasesById),
    }));
}

/**
 * Unified column grouping dispatcher across every `TaskGroupBy` mode; returns
 * `null` when ungrouped (`none`).
 */
export function groupColumnTasks(
  groupBy: TaskGroupBy,
  tasks: readonly Task[],
  context: {
    principalsById?: Map<string, Principal>;
    phasesById?: Map<string, PhaseFilterOption>;
    projectsById?: Map<string, PhaseFilterProject>;
  } = {},
): TaskGroupSection[] | null {
  if (groupBy === 'none') return null;
  if (groupBy === 'person') {
    return groupTasksByPerson(tasks, context.principalsById).map(({ key, label, isUnassigned, tasks: groupTasks }) => ({
      key,
      label,
      isFallback: isUnassigned,
      tasks: groupTasks,
    }));
  }
  if (groupBy === 'phase') return groupTasksByPhase(tasks, context.phasesById);
  return groupTasksByProjectPhase(tasks, context.phasesById, context.projectsById);
}
