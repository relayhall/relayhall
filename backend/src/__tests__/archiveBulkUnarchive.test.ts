/**
 * archiveBulkUnarchive.test.ts — candidate A2 (design 986be411 §4, E3/E5;
 * runbook daf703a6 §4-A2; resolves 7092b73d).
 *
 * Route contracts run the PRODUCTION tasks router over HTTP: GET /tasks/ids
 * (enumerated statuses, 400 on unknown), POST /tasks/bulk-archive (shape,
 * cap, full-UUID validation, per-Task result passthrough), and
 * POST /tasks/:id/unarchive (invalid-id 400, not-archived 409, not-found
 * 404, success envelope with restoredTo/derivedFrom).
 *
 * Service behavior drives the REAL TaskManagerDB methods: unarchive-target
 * derivation from the newest status→archived history row with the enumerated
 * restorable set and Completed fallback; the bulk loop's per-Task honesty
 * (NOT_FOUND / ALREADY_ARCHIVED / NOT_COMPLETED / ERROR never silently
 * skip) and its single end-of-run board emit.
 */
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

const poolQuery: jest.Mock = jest.fn(async () => ({ rows: [] as any[] }));
jest.mock('../db/connection', () => ({
  pool: { query: (...args: unknown[]) => poolQuery(...args), connect: jest.fn() },
}));
const priorStatusSpy: jest.Mock = jest.fn(async () => null);
jest.mock('../services/TaskHistoryService', () => ({
  taskHistoryService: {
    recordChange: jest.fn(),
    priorStatusBeforeArchive: (...args: unknown[]) => priorStatusSpy(...args),
  },
}));

const VALID = (n: string) => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;
const ID_A = VALID('a');
const ID_B = VALID('b');
const ID_C = VALID('c');
const ID_D = VALID('d');

describe('TaskManagerDB unarchive-target derivation (E5)', () => {
  // The real service instance; the history read is the history service's
  // (variant-aware) and is mocked at that boundary here.
  const { taskManagerDB } = jest.requireActual('../services/TaskManagerDB');

  afterEach(() => {
    priorStatusSpy.mockReset();
    priorStatusSpy.mockImplementation(async () => null);
  });

  test('derives the prior state from the history service', async () => {
    priorStatusSpy.mockResolvedValueOnce('in-progress');
    await expect(taskManagerDB.getUnarchiveTarget(ID_A)).resolves.toEqual({
      target: 'in-progress',
      derivedFrom: 'history',
    });
    expect(priorStatusSpy).toHaveBeenCalledWith(ID_A);
  });

  test('falls back to Completed when history has no answer (legacy rows)', async () => {
    await expect(taskManagerDB.getUnarchiveTarget(ID_A)).resolves.toEqual({
      target: 'completed',
      derivedFrom: 'fallback',
    });
  });

  test('a history value outside the enumerated restorable set falls back, never passes through', async () => {
    priorStatusSpy.mockResolvedValueOnce('archived');
    await expect(taskManagerDB.getUnarchiveTarget(ID_A)).resolves.toEqual({
      target: 'completed',
      derivedFrom: 'fallback',
    });
  });

  test('a derivation error degrades to the fallback instead of failing the unarchive', async () => {
    priorStatusSpy.mockRejectedValueOnce(new Error('history table on vacation'));
    await expect(taskManagerDB.getUnarchiveTarget(ID_A)).resolves.toEqual({
      target: 'completed',
      derivedFrom: 'fallback',
    });
  });
});

describe('TaskHistoryService.priorStatusBeforeArchive schema variants (found live on DEV)', () => {
  // Drives the REAL history service against both task_history variants via
  // the mocked shared pool: the newer schema carries the changed field in
  // 'field', the older live-compatibility schema in 'event_type'. A query
  // pinned to one variant silently degraded every unarchive on the other.
  const loadFreshService = () => {
    // requireActual: the file-level TaskHistoryService mock must NOT satisfy
    // this require; resetModules gives each variant test a fresh column
    // cache. The db/connection mock still applies through the registry.
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return jest.requireActual('../services/TaskHistoryService').taskHistoryService;
  };

  afterEach(() => {
    poolQuery.mockReset();
    poolQuery.mockImplementation(async () => ({ rows: [] }));
  });

  test.each([
    ['newer field variant', ['task_id', 'task_title', 'field', 'old_value', 'new_value', 'changed_by', 'created_at'], "field = 'status'"],
    ['older event_type variant', ['task_id', 'event_type', 'old_value', 'new_value', 'note', 'created_at'], "event_type = 'status'"],
  ])('%s: queries the variant column and returns the prior value', async (_label, columns, expectedClause) => {
    const service = loadFreshService();
    poolQuery.mockImplementationOnce(async () => ({ rows: (columns as string[]).map(name => ({ column_name: name })) }));
    poolQuery.mockImplementationOnce(async () => ({ rows: [{ old_value: 'in-progress' }] }));
    await expect(service.priorStatusBeforeArchive(ID_A)).resolves.toBe('in-progress');
    const sql = String(poolQuery.mock.calls[1][0]);
    expect(sql).toContain(expectedClause as string);
    expect(sql).toContain("new_value = 'archived'");
    expect(sql).toContain('DENSE_RANK() OVER (ORDER BY created_at DESC NULLS FIRST)');
    expect(sql).toContain('recency = 1 AND same_time = 1 AND created_at IS NOT NULL');
    expect(sql.indexOf("new_value = 'archived'")).toBeGreaterThan(sql.indexOf(') AS status_history'));
  });

  test('no recognizable variant returns null instead of guessing', async () => {
    const service = loadFreshService();
    poolQuery.mockImplementationOnce(async () => ({ rows: [{ column_name: 'task_id' }, { column_name: 'created_at' }] }));
    await expect(service.priorStatusBeforeArchive(ID_A)).resolves.toBeNull();
  });
});

describe('TaskManagerDB.unarchiveTask (E5)', () => {
  const { taskManagerDB } = jest.requireActual('../services/TaskManagerDB');

  afterEach(() => jest.restoreAllMocks());

  test('restores the history-derived prior state through updateTask', async () => {
    jest.spyOn(taskManagerDB, 'getTask').mockResolvedValue({ id: ID_A, status: 'archived', title: 'T' } as any);
    jest.spyOn(taskManagerDB, 'getUnarchiveTarget').mockResolvedValue({ target: 'review', derivedFrom: 'history' });
    const updateSpy = jest.spyOn(taskManagerDB, 'updateTask').mockResolvedValue({ id: ID_A, status: 'review' } as any);

    const result = await taskManagerDB.unarchiveTask(ID_A, { handle: 'tester', principalId: null } as any);
    expect(updateSpy).toHaveBeenCalledWith(ID_A, { status: 'review' }, expect.anything());
    expect(result.restoredTo).toBe('review');
    expect(result.derivedFrom).toBe('history');
    expect(result.task.status).toBe('review');
  });

  test('refuses a Task that is not archived', async () => {
    jest.spyOn(taskManagerDB, 'getTask').mockResolvedValue({ id: ID_A, status: 'todo' } as any);
    await expect(taskManagerDB.unarchiveTask(ID_A)).rejects.toThrow('not archived');
  });

  test('refuses a missing Task', async () => {
    jest.spyOn(taskManagerDB, 'getTask').mockResolvedValue(undefined);
    await expect(taskManagerDB.unarchiveTask(ID_A)).rejects.toThrow('not found');
  });
});

describe('TaskManagerDB.bulkArchiveCompleted (E3)', () => {
  const { taskManagerDB } = jest.requireActual('../services/TaskManagerDB');

  afterEach(() => jest.restoreAllMocks());

  test('per-Task results are honest: found/missing/already-archived/non-completed each report their code', async () => {
    const tasks: Record<string, any> = {
      [ID_A]: { id: ID_A, status: 'completed', title: 'done' },
      [ID_B]: { id: ID_B, status: 'in-progress', title: 'active' },
      [ID_C]: { id: ID_C, status: 'archived', title: 'gone' },
    };
    jest.spyOn(taskManagerDB, 'getTask').mockImplementation(async (id: any) => tasks[id as string]);
    const archiveSpy = jest.spyOn(taskManagerDB, 'archiveTask').mockResolvedValue({
      success: true, archived: true, disposition: 'completed', task: tasks[ID_A],
    } as any);
    jest.spyOn(taskManagerDB, 'getAllTasks').mockResolvedValue([] as any);
    const emitSpy = jest.spyOn(taskManagerDB, 'emit');

    const outcome = await taskManagerDB.bulkArchiveCompleted([ID_A, ID_B, ID_C, ID_D], { reason: 'sweep' });

    expect(outcome.results).toEqual([
      { id: ID_A, archived: true, code: 'ARCHIVED' },
      { id: ID_B, archived: false, code: 'NOT_COMPLETED', error: 'Task is in-progress, not completed' },
      { id: ID_C, archived: true, code: 'ALREADY_ARCHIVED' },
      { id: ID_D, archived: false, code: 'NOT_FOUND', error: 'Task not found' },
    ]);
    expect(outcome.archivedCount).toBe(2);
    expect(outcome.failedCount).toBe(2);
    // The one real archive ran through archiveTask with the board emit
    // suppressed; the board refresh emitted exactly once, at the end.
    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(archiveSpy).toHaveBeenCalledWith(ID_A, { reason: 'sweep', suppressBoardEmit: true }, undefined, expect.any(Symbol));
    const operation = archiveSpy.mock.calls[0][3];
    if (typeof operation !== 'symbol') throw new Error('Bulk archive must carry a private operation symbol');
    expect(operation.description).toBe('archive-completed');
    expect(Symbol.keyFor(operation)).toBeUndefined(); // not constructible through Symbol.for or a JSON flag
    const boardEmits = emitSpy.mock.calls.filter(call => call[0] === 'tasks.updated');
    expect(boardEmits).toHaveLength(1);
  });

  test('a thrown archive error becomes a FIXED per-Task ERROR result — the exception never reaches response data (review f98d127b B1)', async () => {
    const MARKER = 'RH_SECRET_MARKER_TEST_4c11';
    jest.spyOn(taskManagerDB, 'getTask').mockResolvedValue({ id: ID_A, status: 'completed' } as any);
    jest.spyOn(taskManagerDB, 'archiveTask').mockRejectedValue(new Error(MARKER));
    jest.spyOn(taskManagerDB, 'getAllTasks').mockResolvedValue([] as any);

    const outcome = await taskManagerDB.bulkArchiveCompleted([ID_A]);
    expect(outcome.results[0]).toEqual({ id: ID_A, archived: false, code: 'ERROR', error: 'The Task could not be archived', errorId: expect.any(String) });
    expect(JSON.stringify(outcome)).not.toContain(MARKER);
    expect(outcome.failedCount).toBe(1);
  });
});

describe('TaskManagerDB.bulkArchiveReadBack (card 2bc7b303, E537)', () => {
  const { taskManagerDB } = jest.requireActual('../services/TaskManagerDB');
  const STARTED = new Date('2026-11-21T10:00:00.000Z');
  const AFTER = new Date('2026-11-21T10:00:01.000Z');
  const BEFORE_ACT = new Date('2026-11-21T09:00:00.000Z');

  afterEach(() => {
    poolQuery.mockReset();
    poolQuery.mockImplementation(async () => ({ rows: [] }));
    priorStatusSpy.mockReset();
    priorStatusSpy.mockImplementation(async () => null);
  });

  const before = new Map([
    [ID_A, { status: 'completed', phaseId: 'phase-1' }],
    [ID_B, { status: 'in-progress', phaseId: null }],
    [ID_C, { status: 'archived', phaseId: 'phase-1' }],
  ]);

  test('a clean run reports zero drift, and NOT_FOUND rows are never read back', async () => {
    poolQuery.mockImplementationOnce(async () => ({ rows: [
      { id: ID_A, status: 'archived', phase_id: 'phase-1', updated_at: AFTER },
      { id: ID_B, status: 'in-progress', phase_id: null, updated_at: BEFORE_ACT },
      { id: ID_C, status: 'archived', phase_id: 'phase-1', updated_at: BEFORE_ACT },
    ] }));
    priorStatusSpy.mockResolvedValue('completed');
    const readBack = await taskManagerDB.bulkArchiveReadBack([
      { id: ID_A, archived: true, code: 'ARCHIVED' },
      { id: ID_B, archived: false, code: 'NOT_COMPLETED' },
      { id: ID_C, archived: true, code: 'ALREADY_ARCHIVED' },
      { id: ID_D, archived: false, code: 'NOT_FOUND' },
    ], before, STARTED);
    expect(readBack).toEqual({ checked: 3, clean: true, drift: [] });
    expect(poolQuery.mock.calls[0][1]).toEqual([[ID_A, ID_B, ID_C]]);
    expect(priorStatusSpy).toHaveBeenCalledTimes(1);
    expect(priorStatusSpy).toHaveBeenCalledWith(ID_A);
  });

  test('a dirty run reports each expected-versus-actual difference', async () => {
    poolQuery.mockImplementationOnce(async () => ({ rows: [
      { id: ID_A, status: 'completed', phase_id: 'phase-2', updated_at: BEFORE_ACT },
      { id: ID_B, status: 'todo', phase_id: null, updated_at: BEFORE_ACT },
    ] }));
    priorStatusSpy.mockResolvedValue(null);
    const readBack = await taskManagerDB.bulkArchiveReadBack([
      { id: ID_A, archived: true, code: 'ARCHIVED' },
      { id: ID_B, archived: false, code: 'NOT_COMPLETED' },
      { id: ID_C, archived: true, code: 'ARCHIVED', carried: true },
    ], before, STARTED);
    expect(readBack.clean).toBe(false);
    expect(readBack.checked).toBe(3);
    expect(readBack.drift).toEqual([
      { id: ID_A, field: 'status', expected: 'archived', actual: 'completed' },
      { id: ID_A, field: 'phaseId', expected: 'phase-1', actual: 'phase-2' },
      { id: ID_A, field: 'updatedAt', expected: `>= ${STARTED.toISOString()}`, actual: BEFORE_ACT.toISOString() },
      { id: ID_A, field: 'history', expected: 'status archived', actual: 'no archive history row' },
      { id: ID_B, field: 'status', expected: 'in-progress', actual: 'todo' },
      { id: ID_C, field: 'status', expected: 'archived', actual: 'missing' },
    ]);
  });
});

describe('TaskManagerDB.bulkUnarchiveReadBack (card 2bc7b303 / 1bab9d95 parity)', () => {
  const { taskManagerDB } = jest.requireActual('../services/TaskManagerDB');
  const STARTED = new Date('2026-11-21T10:00:00.000Z');
  const AFTER = new Date('2026-11-21T10:00:01.000Z');
  const BEFORE_ACT = new Date('2026-11-21T09:00:00.000Z');

  afterEach(() => {
    poolQuery.mockReset();
    poolQuery.mockImplementation(async () => ({ rows: [] }));
    priorStatusSpy.mockReset();
    priorStatusSpy.mockImplementation(async () => null);
  });

  const before = new Map([
    [ID_A, { status: 'archived', phaseId: 'phase-1' }],
    [ID_B, { status: 'todo', phaseId: null }],
    [ID_C, { status: 'archived', phaseId: 'phase-1' }],
  ]);

  test('a clean unarchive run reports zero drift and skips NOT_FOUND rows', async () => {
    poolQuery.mockImplementationOnce(async () => ({ rows: [
      { id: ID_A, status: 'review', phase_id: 'phase-1', updated_at: AFTER },
      { id: ID_B, status: 'todo', phase_id: null, updated_at: BEFORE_ACT },
      { id: ID_C, status: 'completed', phase_id: 'phase-1', updated_at: BEFORE_ACT },
    ] }));
    priorStatusSpy.mockResolvedValue(null);
    const readBack = await taskManagerDB.bulkUnarchiveReadBack([
      { id: ID_A, restored: true, restoredTo: 'review', code: 'UNARCHIVED' },
      { id: ID_B, restored: false, code: 'NOT_ARCHIVED' },
      { id: ID_C, restored: true, restoredTo: 'completed', code: 'UNARCHIVED', carried: true },
      { id: ID_D, restored: false, code: 'NOT_FOUND' },
    ], before, STARTED);
    expect(readBack).toEqual({ checked: 3, clean: true, drift: [] });
    expect(poolQuery.mock.calls[0][1]).toEqual([[ID_A, ID_B, ID_C]]);
  });

  test('a dirty unarchive run reports status, phase, updatedAt, missing, and stale archive history drift', async () => {
    poolQuery.mockImplementationOnce(async () => ({ rows: [
      { id: ID_A, status: 'archived', phase_id: 'phase-2', updated_at: BEFORE_ACT },
      { id: ID_B, status: 'completed', phase_id: null, updated_at: BEFORE_ACT },
    ] }));
    priorStatusSpy.mockResolvedValue('review');
    const readBack = await taskManagerDB.bulkUnarchiveReadBack([
      { id: ID_A, restored: true, restoredTo: 'review', code: 'UNARCHIVED' },
      { id: ID_B, restored: false, code: 'NOT_ARCHIVED' },
      { id: ID_C, restored: true, restoredTo: 'completed', code: 'UNARCHIVED', carried: true },
    ], before, STARTED);
    expect(readBack.clean).toBe(false);
    expect(readBack.checked).toBe(3);
    expect(readBack.drift).toEqual([
      { id: ID_A, field: 'status', expected: 'review', actual: 'archived' },
      { id: ID_A, field: 'phaseId', expected: 'phase-1', actual: 'phase-2' },
      { id: ID_A, field: 'updatedAt', expected: `>= ${STARTED.toISOString()}`, actual: BEFORE_ACT.toISOString() },
      { id: ID_A, field: 'history', expected: 'status review', actual: 'archive history row still newest' },
      { id: ID_B, field: 'status', expected: 'todo', actual: 'completed' },
      { id: ID_C, field: 'status', expected: 'completed', actual: 'missing' },
    ]);
  });
});

describe('the bulk archive is a RESUMABLE retry operation (card 2bc7b303, E960 item 3)', () => {
  const { RESUMABLE_OPERATIONS, IDEMPOTENT_OPERATIONS } = jest.requireActual('../middleware/idempotency');
  const resumes = RESUMABLE_OPERATIONS['task.bulk.archive'] as (body: string) => boolean;

  test('declared credential-scoped with return replay, and resumable', () => {
    expect(IDEMPOTENT_OPERATIONS['task.bulk.archive']).toEqual({ scope: 'credential', replay: 'return' });
    expect(Object.keys(RESUMABLE_OPERATIONS)).toEqual(['task.bulk.archive', 'task.bulk.unarchive', 'task.batch.patch']);
  });

  test('an answer with a Task not archived resumes; a complete or unreadable one replays', () => {
    expect(resumes(JSON.stringify({ results: [{ id: ID_A, archived: true }, { id: ID_B, archived: false, code: 'ERROR' }] }))).toBe(true);
    expect(resumes(JSON.stringify({ results: [{ id: ID_A, archived: true }, null] }))).toBe(true);
    expect(resumes(JSON.stringify({ results: [{ id: ID_A, archived: true, code: 'ARCHIVED' }] }))).toBe(false);
    expect(resumes(JSON.stringify({ success: false }))).toBe(false);
    expect(resumes('not json')).toBe(false);
  });
});

describe('route contracts (production tasks router over HTTP)', () => {
  let server: http.Server;
  let base: string;
  let storedAnswer: string | undefined;
  const manager = {
    queryTaskIds: jest.fn(async () => [ID_A, ID_B]),
    bulkArchiveCompleted: jest.fn(async () => ({
      results: [{ id: ID_A, archived: true, code: 'ARCHIVED' }],
      archivedCount: 1,
      failedCount: 0,
    })),
    unarchiveTask: jest.fn(async () => ({
      success: true, task: { id: ID_A, status: 'review' }, restoredTo: 'review', derivedFrom: 'history',
    })),
    bulkArchiveSnapshot: jest.fn(async () => new Map()),
    bulkArchiveReadBack: jest.fn(async () => ({ checked: 0, clean: true, drift: [] })),
    bulkUnarchiveTasks: jest.fn(async () => ({
      results: [{ id: ID_A, restored: true, restoredTo: 'completed', derivedFrom: 'history', code: 'UNARCHIVED' }],
      restoredCount: 1,
      failedCount: 0,
    })),
    bulkUnarchiveReadBack: jest.fn(async () => ({ checked: 0, clean: true, drift: [] })),
  };

  beforeAll(async () => {
    jest.resetModules();
    // The routes narrow through the shared authorization adapter (review
    // d2ed1775 B2); this describe pins the ROUTE contracts, so the grant
    // boundary authorizes everything. archiveAuthzChain.test.ts pins the
    // narrowing itself.
    jest.doMock('../services/AuthorizationService', () => ({
      authorizationService: {
        authorizeRoute: jest.fn(() => ({ allowed: true })),
        authorizeResource: jest.fn(() => ({ allowed: true })),
      },
    }));
    jest.doMock('../services/AuthorizationRepository', () => ({
      authorizationRepository: {
        authorizedIds: jest.fn(async (_a: unknown, _t: unknown, ids: string[]) => ids),
        authorizePoint: jest.fn(async () => ({ allowed: true, exists: true })),
      },
    }));
    // The resumed stored answer the middleware would hand the route (card
    // 2bc7b303); the middleware's own resume is measured live.
    jest.doMock('../middleware/idempotency', () => ({
      ...(jest.requireActual('../middleware/idempotency') as Record<string, unknown>),
      resumedAnswer: () => storedAnswer,
    }));
    jest.doMock('../services/TaskManagerDB', () => ({
      ...(jest.requireActual('../services/TaskManagerDB') as Record<string, unknown>),
      taskManagerDB: manager,
      SubtaskStatus: {},
      DependencyValidationError: class extends Error {},
      archiveWarningForStatus: jest.fn(() => null),
      computeArchiveDisposition: jest.fn(),
      archiveReasonNote: jest.fn(),
    }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const tasksRouter = require('../routes/tasks').default;
    const app = express();
    app.use(express.json());
    app.use('/tasks', tasksRouter);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
  afterEach(() => { jest.clearAllMocks(); storedAnswer = undefined; });

  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: (await response.json()) as any };
  };

  test('GET /tasks/ids defaults to completed and returns the id set with a total', async () => {
    const { status, json } = await request('GET', '/tasks/ids?projects=RelayHall&tags=frontend');
    expect(status).toBe(200);
    expect(json).toEqual({ success: true, ids: [ID_A, ID_B], total: 2 });
    expect(manager.queryTaskIds).toHaveBeenCalledWith(['completed'], expect.objectContaining({
      projects: ['RelayHall'],
      tags: ['frontend'],
      includeArchived: false,
    }));
  });

  test('GET /tasks/ids rejects unknown statuses with a 400, never a silent empty set', async () => {
    const { status, json } = await request('GET', '/tasks/ids?statuses=finished');
    expect(status).toBe(400);
    expect(json.success).toBe(false);
    expect(json.error).toContain('finished');
    expect(manager.queryTaskIds).not.toHaveBeenCalled();
  });

  test('POST /tasks/bulk-archive validates the body shape', async () => {
    expect((await request('POST', '/tasks/bulk-archive', {})).status).toBe(400);
    expect((await request('POST', '/tasks/bulk-archive', { taskIds: [] })).status).toBe(400);
    expect((await request('POST', '/tasks/bulk-archive', { taskIds: ['not-a-uuid'] })).status).toBe(400);
    expect(manager.bulkArchiveCompleted).not.toHaveBeenCalled();
  });

  test('POST /tasks/bulk-archive enforces the server cap with a typed 400', async () => {
    const many = Array.from({ length: 201 }, () => ID_A);
    const { status, json } = await request('POST', '/tasks/bulk-archive', { taskIds: many });
    expect(status).toBe(400);
    expect(json.code).toBe('BULK_CAP_EXCEEDED');
    expect(json.cap).toBe(200);
    expect(manager.bulkArchiveCompleted).not.toHaveBeenCalled();
  });

  test('POST /tasks/bulk-archive passes the id list and reason through and returns per-Task results', async () => {
    const { status, json } = await request('POST', '/tasks/bulk-archive', { taskIds: [ID_A], reason: 'sweep' });
    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.results).toEqual([{ id: ID_A, archived: true, code: 'ARCHIVED' }]);
    expect(json.archivedCount).toBe(1);
    expect(manager.bulkArchiveCompleted).toHaveBeenCalledWith([ID_A], { reason: 'sweep' }, expect.anything());
    expect(json.readBack).toEqual({ checked: 0, clean: true, drift: [] });
    expect(json.retry).toBeUndefined();
  });

  test('a resumed retry carries the archived Tasks and sends only the rest to the archive', async () => {
    storedAnswer = JSON.stringify({ success: true, results: [
      { id: ID_A, archived: true, code: 'ARCHIVED' },
      { id: ID_B, archived: false, code: 'ERROR', errorId: 'x' },
      { id: ID_C, archived: true, code: 'ALREADY_ARCHIVED' },
    ] });
    manager.bulkArchiveCompleted.mockResolvedValueOnce({
      results: [{ id: ID_B, archived: true, code: 'ARCHIVED' }], archivedCount: 1, failedCount: 0,
    });
    const { status, json } = await request('POST', '/tasks/bulk-archive', { taskIds: [ID_A, ID_B, ID_C] });
    expect(status).toBe(200);
    expect(manager.bulkArchiveCompleted).toHaveBeenCalledWith([ID_B], { reason: undefined }, expect.anything());
    expect(manager.bulkArchiveSnapshot).toHaveBeenCalledWith([ID_A, ID_B, ID_C]);
    expect(json.results).toEqual([
      { id: ID_A, archived: true, code: 'ARCHIVED', carried: true },
      { id: ID_B, archived: true, code: 'ARCHIVED' },
      { id: ID_C, archived: true, code: 'ALREADY_ARCHIVED', carried: true },
    ]);
    expect(json.retry).toEqual({ resumed: true, carried: 2 });
    expect(json.archivedCount).toBe(3);
  });

  test('a read-back that cannot run is reported, never a 500 that would lose the per-Task results', async () => {
    manager.bulkArchiveReadBack.mockRejectedValueOnce(new Error('read-back down'));
    const { status, json } = await request('POST', '/tasks/bulk-archive', { taskIds: [ID_A] });
    expect(status).toBe(200);
    expect(json.results).toEqual([{ id: ID_A, archived: true, code: 'ARCHIVED' }]);
    expect(json.readBack).toEqual({ checked: 0, clean: false, drift: [], unavailable: true, errorId: expect.any(String) });
  });

  test('POST /tasks/bulk-unarchive resumes carried items, runs readBack, and isolates readBack failures', async () => {
    storedAnswer = JSON.stringify({ success: true, results: [
      { id: ID_A, restored: true, restoredTo: 'review', derivedFrom: 'history', code: 'UNARCHIVED' },
      { id: ID_B, restored: false, code: 'ERROR', errorId: 'y' },
    ] });
    manager.bulkUnarchiveTasks.mockResolvedValueOnce({
      results: [{ id: ID_B, restored: true, restoredTo: 'completed', derivedFrom: 'fallback', code: 'UNARCHIVED' }],
      restoredCount: 1,
      failedCount: 0,
    });
    const { status, json } = await request('POST', '/tasks/bulk-unarchive', { taskIds: [ID_A, ID_B] });
    expect(status).toBe(200);
    expect(manager.bulkUnarchiveTasks).toHaveBeenCalledWith([ID_B], { reason: undefined }, expect.anything());
    expect(manager.bulkArchiveSnapshot).toHaveBeenCalledWith([ID_A, ID_B]);
    expect(manager.bulkUnarchiveReadBack).toHaveBeenCalledTimes(1);
    expect(json.results).toEqual([
      { id: ID_A, restored: true, restoredTo: 'review', derivedFrom: 'history', code: 'UNARCHIVED', carried: true },
      { id: ID_B, restored: true, restoredTo: 'completed', derivedFrom: 'fallback', code: 'UNARCHIVED' },
    ]);
    expect(json.retry).toEqual({ resumed: true, carried: 1 });
    expect(json.readBack).toEqual({ checked: 0, clean: true, drift: [] });

    storedAnswer = undefined;
    manager.bulkUnarchiveReadBack.mockRejectedValueOnce(new Error('unarchive read-back down'));
    const failReadBack = await request('POST', '/tasks/bulk-unarchive', { taskIds: [ID_A] });
    expect(failReadBack.status).toBe(200);
    expect(failReadBack.json.results).toEqual([
      { id: ID_A, restored: true, restoredTo: 'completed', derivedFrom: 'history', code: 'UNARCHIVED' },
    ]);
    expect(failReadBack.json.readBack).toEqual({
      checked: 0, clean: false, drift: [], unavailable: true, errorId: expect.any(String),
    });
  });

  test('POST /tasks/:id/unarchive returns restoredTo/derivedFrom on success', async () => {
    const { status, json } = await request('POST', `/tasks/${ID_A}/unarchive`);
    expect(status).toBe(200);
    expect(json.restoredTo).toBe('review');
    expect(json.derivedFrom).toBe('history');
  });

  test('POST /tasks/:id/unarchive maps invalid id, not-archived and not-found to typed errors', async () => {
    expect((await request('POST', '/tasks/short/unarchive')).status).toBe(400);

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { TaskNotFoundError, TaskNotArchivedError } = jest.requireActual('../services/TaskManagerDB');
    manager.unarchiveTask.mockRejectedValueOnce(new TaskNotArchivedError(ID_A));
    const conflict = await request('POST', `/tasks/${ID_A}/unarchive`);
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe('NOT_ARCHIVED');

    manager.unarchiveTask.mockRejectedValueOnce(new TaskNotFoundError(ID_A));
    expect((await request('POST', `/tasks/${ID_A}/unarchive`)).status).toBe(404);
  });
});
