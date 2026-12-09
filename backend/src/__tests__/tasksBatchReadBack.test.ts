/**
 * Gap B (card 2bc7b303): Post-commit readBack verification and drift
 * reporting on PATCH /tasks/batch.
 *
 * Covers both:
 *  - TaskManagerDB.batchUpdateSnapshot + batchUpdateReadBack directly against
 *    mocked pool responses (multi-field verification, project UUID/name/null,
 *    concealment of TASK_NOT_FOUND / FORBIDDEN rows, failed writable rollback
 *    verification, and field-level drift reporting);
 *  - The production tasksBatch router over HTTP (writable-only snapshot scope,
 *    200/422 readBack attachment, and isolated read-back query failure reporting
 *    without discarding per-Task results).
 */
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

const poolQuery: jest.Mock = jest.fn(async () => ({ rows: [] as any[] }));
jest.mock('../db/connection', () => ({
  pool: { query: (...args: unknown[]) => poolQuery(...args), connect: jest.fn() },
}));

const VALID = (n: string) =>
  `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;
const ID_A = VALID('a');
const ID_B = VALID('b');
const ID_C = VALID('c');
const ID_D = VALID('d');
const PROJ_1 = VALID('1');
const PROJ_2 = VALID('2');

describe('TaskManagerDB.batchUpdateReadBack (card 2bc7b303, Gap B)', () => {
  const { taskManagerDB } = jest.requireActual('../services/TaskManagerDB');
  const STARTED = new Date('2026-12-09T09:00:00.000Z');
  const AFTER = new Date('2026-12-09T09:00:01.000Z');
  const BEFORE_ACT = new Date('2026-12-09T08:00:00.000Z');

  afterEach(() => {
    poolQuery.mockReset();
    poolQuery.mockImplementation(async () => ({ rows: [] }));
  });

  const before = new Map([
    [ID_A, {
      status: 'todo',
      priority: 'normal',
      projectId: PROJ_1,
      projectName: 'Project One',
      phaseId: 'phase-1',
      autoStart: false,
      notes: null,
      blockedReason: null,
      tags: ['old'],
    }],
    [ID_B, {
      status: 'in-progress',
      priority: 'high',
      projectId: PROJ_1,
      projectName: 'Project One',
      phaseId: null,
      autoStart: true,
      notes: 'keep-me',
      blockedReason: null,
      tags: ['alpha', 'beta'],
    }],
  ]);

  test('clean succeeded + failed writable rows pass, and TASK_NOT_FOUND / FORBIDDEN rows are never read back', async () => {
    poolQuery
      .mockImplementationOnce(async () => ({
        rows: [
          {
            id: ID_A,
            status: 'in-progress',
            priority: 'urgent',
            project_id: PROJ_2,
            project_name: 'Project Two',
            phase_id: 'phase-1',
            auto_start: true,
            notes: 'updated notes',
            blocked_reason: 'waiting on dependency',
            updated_at: AFTER,
          },
          {
            id: ID_B,
            status: 'in-progress',
            priority: 'high',
            project_id: PROJ_1,
            project_name: 'Project One',
            phase_id: null,
            auto_start: true,
            notes: 'keep-me',
            blocked_reason: null,
            updated_at: BEFORE_ACT,
          },
        ],
      }))
      .mockImplementationOnce(async () => ({
        rows: [
          { task_id: ID_A, tag: 'one' },
          { task_id: ID_A, tag: 'two' },
          { task_id: ID_B, tag: 'alpha' },
          { task_id: ID_B, tag: 'beta' },
        ],
      }));

    const readBack = await taskManagerDB.batchUpdateReadBack(
      [
        { id: ID_A, success: true },
        { id: ID_B, success: false, code: 'TASK_TEXT_LOCKED_WHILE_CLAIMED', error: 'locked' },
        { id: ID_C, success: false, error: 'FORBIDDEN' },
        { id: ID_D, success: false, error: 'TASK_NOT_FOUND' },
      ],
      {
        status: 'in-progress',
        priority: 'urgent',
        project: 'Project Two',
        autoStart: true,
        tags: ['two', 'one'],
        notes: 'updated notes',
        blockedReason: 'waiting on dependency',
      },
      before,
      STARTED,
    );

    expect(readBack).toEqual({ checked: 2, clean: true, drift: [] });
    expect(poolQuery.mock.calls[0][1]).toEqual([[ID_A, ID_B]]);
    expect(poolQuery.mock.calls[1][1]).toEqual([[ID_A, ID_B]]);
  });

  test('detects field-level drift on succeeded rows and unexpected mutation on failed writable rows', async () => {
    poolQuery
      .mockImplementationOnce(async () => ({
        rows: [
          {
            id: ID_A,
            status: 'todo',
            priority: 'low',
            project_id: PROJ_1,
            project_name: 'Project One',
            phase_id: 'phase-2',
            auto_start: false,
            notes: 'wrong note',
            blocked_reason: null,
            updated_at: BEFORE_ACT,
          },
          {
            id: ID_B,
            status: 'completed',
            priority: 'high',
            project_id: PROJ_1,
            project_name: 'Project One',
            phase_id: null,
            auto_start: true,
            notes: 'keep-me',
            blocked_reason: null,
            updated_at: AFTER,
          },
        ],
      }))
      .mockImplementationOnce(async () => ({
        rows: [
          { task_id: ID_A, tag: 'stale' },
          { task_id: ID_B, tag: 'alpha' },
          { task_id: ID_B, tag: 'beta' },
        ],
      }));

    const readBack = await taskManagerDB.batchUpdateReadBack(
      [
        { id: ID_A, success: true },
        { id: ID_B, success: false, error: 'TASK_UPDATE_FAILED' },
      ],
      {
        status: 'in-progress',
        priority: 'urgent',
        project: PROJ_2,
        autoStart: true,
        tags: ['fresh'],
        notes: null,
        blockedReason: 'waiting',
      },
      before,
      STARTED,
    );

    expect(readBack.checked).toBe(2);
    expect(readBack.clean).toBe(false);
    expect(readBack.drift).toEqual([
      { id: ID_A, field: 'status', expected: 'in-progress', actual: 'todo' },
      { id: ID_A, field: 'priority', expected: 'urgent', actual: 'low' },
      { id: ID_A, field: 'project', expected: PROJ_2, actual: PROJ_1 },
      { id: ID_A, field: 'autoStart', expected: 'true', actual: 'false' },
      { id: ID_A, field: 'notes', expected: null, actual: 'wrong note' },
      { id: ID_A, field: 'blockedReason', expected: 'waiting', actual: null },
      { id: ID_A, field: 'tags', expected: '["fresh"]', actual: '["stale"]' },
      { id: ID_A, field: 'phaseId', expected: 'phase-1', actual: 'phase-2' },
      { id: ID_A, field: 'updatedAt', expected: `>= ${STARTED.toISOString()}`, actual: BEFORE_ACT.toISOString() },
      { id: ID_B, field: 'status', expected: 'in-progress', actual: 'completed' },
    ]);
  });

  test('reports missing row and handles null project clearing cleanly', async () => {
    poolQuery
      .mockImplementationOnce(async () => ({
        rows: [
          {
            id: ID_A,
            status: 'todo',
            priority: 'normal',
            project_id: null,
            project_name: null,
            phase_id: 'phase-1',
            auto_start: false,
            notes: null,
            blocked_reason: null,
            updated_at: AFTER,
          },
        ],
      }))
      .mockImplementationOnce(async () => ({ rows: [] }));

    const readBack = await taskManagerDB.batchUpdateReadBack(
      [
        { id: ID_A, success: true },
        { id: ID_B, success: true },
      ],
      { project: null },
      before,
      STARTED,
    );

    expect(readBack.checked).toBe(2);
    expect(readBack.clean).toBe(false);
    expect(readBack.drift).toEqual([
      { id: ID_B, field: 'status', expected: 'in-progress', actual: 'missing' },
    ]);
  });
});

describe('PATCH /tasks/batch route readBack contracts', () => {
  let server: http.Server;
  let base: string;

  const updateTask = jest.fn();
  const getTask = jest.fn();
  const batchUpdateSnapshot = jest.fn();
  const batchUpdateReadBack = jest.fn();

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../db/connection', () => ({
      pool: {
        query: jest.fn(async () => ({ rows: [] })),
        connect: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [] })), release: jest.fn() })),
      },
    }));
    jest.doMock('../middleware/sharedAuthorization', () => ({
      actorFromRequest: jest.fn(() => ({ authenticated: true, principalId: VALID('9'), role: 'admin', scopes: ['tasks:read', 'tasks:write'] })),
      authorizedProjectTarget: jest.fn(() => undefined),
      filterAuthorizedResources: jest.fn(async (_req: any, action: string, items: any[]) => {
        if (action === 'read') return items.filter((t) => t.id !== ID_C);
        return items.filter((t) => t.id === ID_A);
      }),
    }));
    jest.doMock('../services/ShepherdAcknowledgeService', () => ({
      shepherdAcknowledgeService: { enforceBatchInTransaction: jest.fn(async () => undefined) },
      sendShepherdAcknowledgeError: jest.fn(() => false),
    }));
    jest.doMock('../services/TaskContentConsentService', () => ({
      TaskTextLockedWhileClaimedError: class extends Error { code = 'TASK_TEXT_LOCKED_WHILE_CLAIMED'; details = {}; },
      taskContentConsentService: { warningsForSealedEdit: jest.fn(async () => []) },
    }));
    jest.doMock('../services/TaskManagerDB', () => ({
      ...(jest.requireActual('../services/TaskManagerDB') as Record<string, unknown>),
      taskManagerDB: {
        getTask: (...args: unknown[]) => getTask(...args),
        updateTask: (...args: unknown[]) => updateTask(...args),
        batchUpdateSnapshot: (...args: unknown[]) => batchUpdateSnapshot(...args),
        batchUpdateReadBack: (...args: unknown[]) => batchUpdateReadBack(...args),
      },
    }));
    jest.doMock('./tasks', () => ({ consentCallerOf: jest.fn(() => null) }), { virtual: true });
    jest.doMock('../routes/tasks', () => ({ consentCallerOf: jest.fn(() => null) }));

    const tasksBatchRouter = require('../routes/tasksBatch').default;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).principal = { id: VALID('9'), role: 'admin' };
      (req as any).userId = 'alice';
      next();
    });
    app.use('/tasks', tasksBatchRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    getTask.mockImplementation(async (id: string) =>
      (id === ID_A || id === ID_B || id === ID_C ? { id, status: 'todo' } : null));
    updateTask.mockResolvedValue({ id: ID_A, status: 'in-progress' });
    batchUpdateSnapshot.mockResolvedValue(new Map([[ID_A, { status: 'todo' }]]));
    batchUpdateReadBack.mockResolvedValue({ checked: 1, clean: true, drift: [] });
  });

  async function patchBatch(ids: string[], updates: Record<string, unknown>) {
    const res = await fetch(`${base}/tasks/batch`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, updates }),
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  test('snapshots only writable IDs and attaches readBack on 200', async () => {
    const { status, json } = await patchBatch([ID_A, ID_B, ID_C, ID_D], { priority: 'high' });
    expect(status).toBe(200);
    expect(batchUpdateSnapshot).toHaveBeenCalledWith([ID_A]);
    expect(batchUpdateReadBack).toHaveBeenCalledWith(
      [
        { id: ID_A, success: true },
        { id: ID_B, success: false, error: 'FORBIDDEN' },
        { id: ID_C, success: false, error: 'TASK_NOT_FOUND' },
        { id: ID_D, success: false, error: 'TASK_NOT_FOUND' },
      ],
      { priority: 'high' },
      expect.any(Map),
      expect.any(Date),
    );
    expect(json.readBack).toEqual({ checked: 1, clean: true, drift: [] });
  });

  test('attaches readBack on 422 when all rows fail and isolates readBack query failures', async () => {
    updateTask.mockRejectedValueOnce(new Error('write refused'));
    batchUpdateReadBack.mockRejectedValueOnce(new Error('read-back query timeout'));
    const { status, json } = await patchBatch([ID_A], { status: 'completed' });
    expect(status).toBe(422);
    expect(json.success).toBe(false);
    expect(json.results).toEqual([
      { id: ID_A, success: false, error: 'TASK_UPDATE_FAILED', errorId: expect.any(String) },
    ]);
    expect(json.readBack).toEqual({
      checked: 0,
      clean: false,
      drift: [],
      unavailable: true,
      errorId: expect.any(String),
    });
  });
});


describe('E1546 M2 — task.batch.patch resumable predicate, carried readBack, and OpenAPI header', () => {
  const { taskManagerDB } = jest.requireActual('../services/TaskManagerDB');
  const { RESUMABLE_OPERATIONS, IDEMPOTENT_OPERATIONS } = jest.requireActual('../middleware/idempotency');
  const { buildOpenApiSpec } = jest.requireActual('../openapi/spec');
  const resumes = RESUMABLE_OPERATIONS['task.batch.patch'] as (body: string) => boolean;

  test('declares task.batch.patch credential-scoped return and resumes only on incomplete results', () => {
    expect(IDEMPOTENT_OPERATIONS['task.batch.patch']).toEqual({ scope: 'credential', replay: 'return' });
    expect(resumes(JSON.stringify({ results: [{ id: ID_A, success: true }, { id: ID_B, success: false, error: 'FORBIDDEN' }] }))).toBe(true);
    expect(resumes(JSON.stringify({ results: [{ id: ID_A, success: true }, null] }))).toBe(true);
    expect(resumes(JSON.stringify({ results: [{ id: ID_A, success: true }] }))).toBe(false);
    expect(resumes('not json')).toBe(false);
  });

  test('batchUpdateReadBack verifies field values on carried rows without flagging stale updatedAt drift', async () => {
    const oldUpdate = new Date('2026-12-09T09:00:00Z');
    const startedAt = new Date('2026-12-09T10:00:00Z');
    const nowUpdate = new Date('2026-12-09T10:00:01Z');
    const fetchBatchTaskState = jest.spyOn(taskManagerDB, 'fetchBatchTaskState').mockResolvedValue({
      snapshots: new Map([
        [ID_A, { status: 'in-progress', priority: 'high', projectId: null, projectName: null, autoStart: false, tags: [], notes: null, blockedReason: null, phaseId: null }],
        [ID_B, { status: 'in-progress', priority: 'high', projectId: null, projectName: null, autoStart: false, tags: [], notes: null, blockedReason: null, phaseId: null }],
      ]),
      updatedAtById: new Map([
        [ID_A, oldUpdate],
        [ID_B, nowUpdate],
      ]),
    });

    const before = new Map([
      [ID_A, { status: 'in-progress', priority: 'high', projectId: null, projectName: null, autoStart: false, tags: [], notes: null, blockedReason: null, phaseId: null }],
      [ID_B, { status: 'todo', priority: 'low', projectId: null, projectName: null, autoStart: false, tags: [], notes: null, blockedReason: null, phaseId: null }],
    ]);
    const rb = await taskManagerDB.batchUpdateReadBack(
      [
        { id: ID_A, success: true, carried: true },
        { id: ID_B, success: true },
      ],
      { status: 'in-progress', priority: 'high' },
      before,
      startedAt,
    );
    fetchBatchTaskState.mockRestore();
    expect(rb).toEqual({ checked: 2, clean: true, drift: [] });
  });

  test('OpenAPI documents Idempotency-Key header on PATCH /tasks/batch', () => {
    const spec = buildOpenApiSpec() as { paths: Record<string, { patch?: { parameters?: Array<{ name: string; in: string }> } }> };
    const patchOp = spec.paths['/tasks/batch']?.patch;
    expect(patchOp?.parameters?.some((p) => p.name === 'Idempotency-Key' && p.in === 'header')).toBe(true);
  });
});
