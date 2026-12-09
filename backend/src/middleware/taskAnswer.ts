/**
 * Card 1528ae7b (V-78 B1): THE ONE SERIALISER EVERY TASK ANSWER PASSES THROUGH.
 *
 * A loaded Task carries its relations: `parentId` (one Task id), `dependsOn`
 * and `blockedBy` (Task ids) and, where a route adds them, `blockingTasks` and
 * `dependentTasks` ({ id, title, ... }). Those name OTHER Tasks, and the caller may not be
 * admitted to them. Every answer that returns a whole Task - REST, and through
 * the in-process ingress every MCP tool, and the CLI that renders REST - hands
 * its Task(s) to `narrowTaskAnswers` / `narrowTaskAnswer` first. A related
 * Task the caller cannot read is ABSENT from all of them: no id, no title. A
 * hidden parent reads `parentId: null`, the value of a Task without a parent.
 *
 * The decision is the shared Task point predicate (`filterAuthorizedResources`,
 * action `read`), taken ONCE for the union of related ids across every Task in
 * the answer, so a list or a board column costs one authorization query.
 * Nothing else in the Task changes; `blocked` is the Task's own state and is
 * left as it is (a policy question, not this serialiser's).
 *
 * `taskAnswerCensus.test.ts` proves every `res.json` under routes/ that carries
 * a Task takes it from here. Reusable for any other Task-carrying answer (the
 * board's column items included): pass the request and the Tasks.
 *
 * Card 55646349 (F1): the `/ws` Task stream is the other door a whole Task
 * leaves by. It has no request, only one subscriber actor at a time, so it
 * takes the read decision itself, per subscriber, over `taskAnswerRelatedIds`
 * (the same union), and then applies `narrowTaskAnswerWithReadable` - the
 * SAME rule (`narrowed`) these request-bound forms apply. There is one rule;
 * the census proves the socket payload comes from here too.
 */
import type { AuthRequest } from './auth';
import { filterAuthorizedResources } from './sharedAuthorization';
import { scopesSatisfy } from '../utils/scopeMap';
import { pool } from '../db/connection';

/** Fields that hold one related Task id (null when there is none). */
const SCALAR_FIELDS = ['parentId'] as const;
/** Fields that hold related Task ids. */
const ID_FIELDS = ['dependsOn', 'blockedBy'] as const;
/** Fields that hold related Task summaries ({ id, ... }). */
const ROW_FIELDS = ['blockingTasks', 'dependentTasks'] as const;

/** Task ids compare case-insensitively (a UUID's text form is not unique). */
const idKey = (id: unknown): string => String(id ?? '').trim().toLowerCase();

/**
 * The OTHER Tasks one Task names, across all five relation fields: the ids a
 * read decision must cover before `narrowTaskAnswerWithReadable` is applied.
 */
export function taskAnswerRelatedIds(task: object): string[] {
  return task && typeof task === 'object' ? relatedIds(task as Record<string, unknown>) : [];
}

function relatedIds(task: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const field of SCALAR_FIELDS) {
    const value = task[field];
    if (typeof value === 'string' && value) ids.push(value);
  }
  for (const field of ID_FIELDS) {
    const value = task[field];
    if (Array.isArray(value)) for (const id of value) ids.push(String(id));
  }
  for (const field of ROW_FIELDS) {
    const value = task[field];
    if (Array.isArray(value)) {
      for (const row of value) if (row && typeof row === 'object' && 'id' in row) ids.push(String((row as { id: unknown }).id));
    }
  }
  return ids;
}

/** THE rule: a related Task outside `readable` is absent; a hidden parent reads null. */
function narrowed<T extends object>(task: T, readableIds: ReadonlySet<string>): T {
  const readable = new Set([...readableIds].map(idKey));
  const reads = (id: unknown): boolean => readable.has(idKey(id));
  const source = task as Record<string, unknown>;
  const out: Record<string, unknown> = { ...source };
  for (const field of SCALAR_FIELDS) {
    const value = source[field];
    if (typeof value === 'string' && value && !reads(value)) out[field] = null;
  }
  for (const field of ID_FIELDS) {
    const value = source[field];
    if (Array.isArray(value)) out[field] = value.filter((id) => reads(id));
  }
  for (const field of ROW_FIELDS) {
    const value = source[field];
    if (Array.isArray(value)) {
      out[field] = value.filter((row) => row && typeof row === 'object' && reads((row as { id: unknown }).id));
    }
  }
  return out as T;
}

const TASK_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Card 55646349 (V-92 C1): the related Task ids THIS caller may read, and
 * that still RESOLVE to a Task row. `tasks.parent_id` carries no foreign key,
 * so a deleted parent leaves a dangling id; the shared predicate admits
 * root/administrator callers without a query and would keep it, while the
 * /ws stream's per-subscriber decision (`authorizedIds`, over rows) cannot.
 * An id that no longer resolves is not readable, for anyone: both planes
 * answer `parentId: null` for it. One extra query, over the admitted ids only.
 */
export async function readableTaskIds(req: AuthRequest, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const admitted = await filterAuthorizedResources(req, 'read', [...ids], (id) => ({ type: 'task', id }));
  const candidates = [...new Set(admitted.map(idKey).filter((id) => TASK_ID_SHAPE.test(id)))];
  if (candidates.length === 0) return new Set();
  const existing = await pool.query('SELECT id::text AS id FROM tasks WHERE id = ANY($1::uuid[])', [candidates]);
  return new Set((existing?.rows ?? []).map((row: { id: string }) => idKey(row.id)));
}

/** Narrow the relation fields of many Tasks for THIS caller, with one read decision. */
export async function narrowTaskAnswers<T extends object>(req: AuthRequest, tasks: readonly T[]): Promise<T[]> {
  const ids = [...new Set(tasks.flatMap((task) => taskAnswerRelatedIds(task)))];
  const readable = await readableTaskIds(req, ids);
  return tasks.map((task) => (task && typeof task === 'object' ? narrowed(task, readable) : task));
}

/**
 * Card 55646349 (F1): narrow ONE Task for a caller whose read decision over
 * `taskAnswerRelatedIds(task)` is already taken - the `/ws` stream, which
 * decides once per subscriber (its own actor, the shared Task read predicate)
 * for a whole envelope. `readable` must be that subscriber's decision; the
 * rule applied is the one every REST answer gets.
 */
export function narrowTaskAnswerWithReadable<T extends object>(task: T, readable: ReadonlySet<string>): T {
  return narrowed(task, readable);
}

/**
 * Card ccd3939c: the board answers a MAP of columns whose `items` are plain
 * Tasks (`GET /tasks/board`). Every item of every column goes through
 * `narrowTaskAnswers` in ONE call (one read decision for the whole board);
 * the columns are then rebuilt in their own order with their own counts.
 * Narrowing removes no item - it rewrites relation fields - so `total`,
 * `offset`, `limit` and `hasMore` are carried unchanged: they were already
 * taken over readable rows only, in the query (card 08f42f36).
 */
export async function narrowTaskColumns<C extends { items: readonly object[] }>(
  req: AuthRequest,
  columns: Readonly<Record<string, C>>,
): Promise<Record<string, C>> {
  const keys = Object.keys(columns);
  const narrowedItems = await narrowTaskAnswers(req, keys.flatMap((key) => columns[key].items));
  const out: Record<string, C> = {};
  let at = 0;
  for (const key of keys) {
    const count = columns[key].items.length;
    out[key] = { ...columns[key], items: narrowedItems.slice(at, at + count) };
    at += count;
  }
  return out;
}

/** Narrow one Task (or pass a null/undefined answer through unchanged). */
export async function narrowTaskAnswer<T extends object | null | undefined>(req: AuthRequest, task: T): Promise<T> {
  if (!task || typeof task !== 'object') return task;
  return (await narrowTaskAnswers(req, [task as object]))[0] as T;
}

/**
 * Card 1528ae7b (V-78 B2): a Report's `task_ids` names Tasks. Of them THIS
 * caller sees only the Tasks it may read, decided by the shared Task point
 * predicate (the one GET /tasks/{id} asks), behind the `tasks:read` ceiling
 * every Task read rides. A Task it cannot read is ABSENT: neither named nor
 * counted. Every answer that returns a whole Report (GET/PATCH /reports, the
 * Task progress-Report read, save and operation replay) takes it from
 * `narrowReportAnswer(s)`; `taskAnswerCensus.test.ts` proves it.
 */
export async function readableLinkedTaskIds(req: AuthRequest, reports: ReadonlyArray<{ task_ids?: unknown }>): Promise<Set<string>> {
  if (!scopesSatisfy(req.scopes, 'tasks:read')) return new Set();
  const ids = [...new Set(reports.flatMap((report) => (Array.isArray(report?.task_ids) ? report.task_ids : []).map((id) => String(id))))];
  if (ids.length === 0) return new Set();
  return new Set(await filterAuthorizedResources(req, 'read', ids, (id) => ({ type: 'task', id })));
}

/** Narrow the `task_ids` of many Reports for THIS caller, with one read decision. */
export async function narrowReportAnswers<T extends object>(req: AuthRequest, reports: readonly T[]): Promise<T[]> {
  const readable = await readableLinkedTaskIds(req, reports as ReadonlyArray<{ task_ids?: unknown }>);
  return reports.map((report) => {
    const value = (report as { task_ids?: unknown } | null)?.task_ids;
    return Array.isArray(value)
      ? { ...report, task_ids: value.filter((id) => readable.has(String(id))) }
      : report;
  });
}

/** Narrow one Report (or pass a null/undefined answer through unchanged). */
export async function narrowReportAnswer<T extends object | null | undefined>(req: AuthRequest, report: T): Promise<T> {
  if (!report || typeof report !== 'object') return report;
  return (await narrowReportAnswers(req, [report as object]))[0] as T;
}
