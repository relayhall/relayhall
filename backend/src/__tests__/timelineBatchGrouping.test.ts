jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  query: jest.fn(),
  getClient: jest.fn(),
}));

import express from 'express';
import http from 'http';
import {
  TimelineService,
  TIMELINE_FEED_NAMES,
  type TimelineDb,
  type TimelineViewer,
} from '../services/TimelineService';
import { parseTimelineFilters } from '../routes/notifications';
import tasksRouter from '../routes/tasks';
import { taskManagerDB } from '../services/TaskManagerDB';
import { filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { currentBulkBatchId, runWithBulkBatch } from '../utils/bulkBatchContext';

jest.mock('../middleware/sharedAuthorization', () => {
  const actual = jest.requireActual('../middleware/sharedAuthorization');
  return {
    ...actual,
    filterAuthorizedResources: jest.fn(async (_req: unknown, _action: string, ids: string[]) => ids),
    actorFromRequest: jest.fn(() => ({
      principalId: '11111111-1111-4111-8111-111111111111',
      handle: 'alice',
      role: 'user',
      authMethod: 'session',
      sessionId: '22222222-2222-4222-8222-222222222222',
      authorization: { authenticated: true, principalId: '11111111-1111-4111-8111-111111111111' },
    })),
  };
});

jest.mock('../middleware/idempotency', () => ({
  idempotent: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  resumedAnswer: () => undefined,
}));

const ALICE_VIEWER: TimelineViewer = {
  principalId: '11111111-1111-4111-8111-111111111111',
  isRoot: false,
  isSession: true,
  isAdministrator: false,
  ceilings: { reports: true, phases: true, projects: true, skills: true },
  taskScope: {
    resourceType: 'task',
    from: 'tasks t',
    id: 't.id',
    conditions: ['TRUE'],
    values: [],
    unbounded: false,
    render: () => ({ sql: 'TRUE', params: [] }),
  } as never,
  reportScope: {
    resourceType: 'report',
    from: 'reports r',
    id: 'r.id',
    conditions: ['TRUE'],
    values: [],
    unbounded: false,
    render: () => ({ sql: 'TRUE', params: [] }),
  } as never,
  phaseScope: {
    resourceType: 'phase',
    from: 'phases ph',
    id: 'ph.id',
    conditions: ['TRUE'],
    values: [],
    unbounded: false,
    render: () => ({ sql: 'TRUE', params: [] }),
  } as never,
  projectScope: {
    resourceType: 'project',
    from: 'projects p',
    id: 'p.id',
    conditions: ['TRUE'],
    values: [],
    unbounded: false,
    render: () => ({ sql: 'TRUE', params: [] }),
  } as never,
  skillViewer: {
    principalId: '11111111-1111-4111-8111-111111111111',
    isRoot: false,
    isAdministrator: false,
    accountId: '11111111-1111-4111-8111-111111111111',
  } as never,
  skillScope: { resourceType: 'skill', from: 'skills s', id: 's.id', conditions: ['TRUE'], values: [], unbounded: false, render: () => ({ sql: 'TRUE', params: [] }) } as never,
  reportActor: { principalId: '11111111-1111-4111-8111-111111111111', isRoot: false, isAdministrator: false } as never,
};

const BATCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TASK_1 = '10000000-0000-4000-8000-000000000001';
const TASK_2 = '10000000-0000-4000-8000-000000000002';
const TASK_3 = '10000000-0000-4000-8000-000000000003';
const PROJ_1 = '90000000-0000-4000-8000-000000000009';

describe('5.4 Timeline batch grouping, task.unarchived, and bulk-unarchive contracts', () => {
  it('registers task.unarchived under TIMELINE_FEED_NAMES.task and attaches AsyncLocalStorage batch ids only to matching names', async () => {
    expect(TIMELINE_FEED_NAMES.task).toContain('task.archived');
    expect(TIMELINE_FEED_NAMES.task).toContain('task.unarchived');

    expect(currentBulkBatchId('task.archived')).toBeNull();
    await runWithBulkBatch(BATCH_A, async () => {
      expect(currentBulkBatchId('task.archived')).toBe(BATCH_A);
      expect(currentBulkBatchId('task.updated')).toBeNull();
    }, ['task.archived']);
    expect(currentBulkBatchId('task.archived')).toBeNull();
  });

  it('validates optional batch UUID parameter in parseTimelineFilters and threads fe.bulk_batch_id into buildFeedQuery', () => {
    const parsed = parseTimelineFilters({ batch: BATCH_A.toUpperCase(), type: 'task' });
    expect(parsed).toMatchObject({ batch: BATCH_A, types: ['task'] });

    const invalid = parseTimelineFilters({ batch: 'not-a-uuid' });
    expect(invalid).toEqual({ error: 'batch must be a UUID' });

    const svc = new TimelineService();
    const built = svc.buildFeedQuery(
      ALICE_VIEWER,
      { types: ['task'], acl: false, project: null, phase: null, person: null, since: null, until: null, scope: 'all', q: null, batch: BATCH_A, before: null, limit: 51 },
      { before: null, limit: 51 },
    );
    expect(built).not.toBeNull();
    expect(built!.sql).toContain('fe.bulk_batch_id::text AS bulk_batch_id');
    expect(built!.sql).toContain('fe.bulk_batch_id = $');
    expect(built!.params).toContain(BATCH_A);
  });

  it('collapses multiple authorized rows sharing bulk_batch_id into one TimelineItem with count strictly scoped to authorized rows (no 3 of 10 leak)', async () => {
    const svc = new TimelineService();
    const authorizedRows = [
      { cursor: '303', name: 'task.archived', object_type: 'task', object_id: TASK_3, at: '2026-12-07T14:00:03.000000Z', project_id: PROJ_1, payload: {}, bulk_batch_id: BATCH_A, actor_handle: 'alice' },
      { cursor: '302', name: 'task.archived', object_type: 'task', object_id: TASK_2, at: '2026-12-07T14:00:02.000000Z', project_id: PROJ_1, payload: {}, bulk_batch_id: BATCH_A, actor_handle: 'alice' },
      { cursor: '301', name: 'task.archived', object_type: 'task', object_id: TASK_1, at: '2026-12-07T14:00:01.000000Z', project_id: PROJ_1, payload: {}, bulk_batch_id: BATCH_A, actor_handle: 'alice' },
    ];
    const db: TimelineDb = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM feed_events fe')) {
          return { rows: authorizedRows };
        }
        if (sql.includes('FROM tasks WHERE id = ANY')) {
          return {
            rows: [
              { id: TASK_1, title: 'Task One', status: 'archived', archive_disposition: 'completed', project_id: PROJ_1 },
              { id: TASK_2, title: 'Task Two', status: 'archived', archive_disposition: 'completed', project_id: PROJ_1 },
              { id: TASK_3, title: 'Task Three', status: 'archived', archive_disposition: 'abandoned', project_id: PROJ_1 },
            ],
          };
        }
        if (sql.includes('FROM projects')) {
          return { rows: [{ id: PROJ_1, name: 'RelayHall' }] };
        }
        return { rows: [] };
      }),
    };

    const page = await svc.pageWith(db, ALICE_VIEWER, {
      types: ['task'],
      acl: false,
      project: null,
      phase: null,
      person: null,
      since: null,
      until: null,
      scope: 'all',
      q: null,
      batch: null,
      before: null,
      limit: 20,
    });

    expect(page.items).toHaveLength(1);
    const group = page.items[0];
    expect(group.key).toBe(`batch:${BATCH_A}:task.archived`);
    expect(group.batch).toMatchObject({
      batchId: BATCH_A,
      eventName: 'task.archived',
      count: 3,
    });
    expect(group.batch?.items.map((m) => m.id)).toEqual([TASK_3, TASK_2, TASK_1]);
    expect(JSON.stringify(group)).not.toContain('of 10');
  });

  it('POST /tasks/bulk-unarchive enforces BULK_ARCHIVE_CAP=200, conceals unauthorized ids as NOT_FOUND, and returns batchId + per-id outcomes', async () => {
    const app = express();
    app.use(express.json());
    app.use('/tasks', tasksRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const spyFilter = filterAuthorizedResources as jest.Mock;
    spyFilter.mockResolvedValueOnce([TASK_1]);
    const spyBulkUnarchive = jest.spyOn(taskManagerDB, 'bulkUnarchiveTasks').mockResolvedValueOnce({
      results: [{ id: TASK_1, restored: true, restoredTo: 'completed', derivedFrom: 'history', code: 'UNARCHIVED' }],
      restoredCount: 1,
      failedCount: 0,
    });

    try {
      const capRes = await fetch(`${baseUrl}/tasks/bulk-unarchive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskIds: Array.from({ length: 201 }, () => TASK_1) }),
      });
      expect(capRes.status).toBe(400);
      expect(await capRes.json()).toMatchObject({ code: 'BULK_CAP_EXCEEDED', cap: 200 });

      const okRes = await fetch(`${baseUrl}/tasks/bulk-unarchive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'test-bulk-unarchive-key-12345' },
        body: JSON.stringify({ taskIds: [TASK_1, TASK_2] }),
      });
      expect(okRes.status).toBe(200);
      const body = await okRes.json() as any;
      expect(typeof body.batchId).toBe('string');
      expect(body.restoredCount).toBe(1);
      expect(body.failedCount).toBe(1);
      expect(body.results).toEqual([
        { id: TASK_1, restored: true, restoredTo: 'completed', derivedFrom: 'history', code: 'UNARCHIVED' },
        { id: TASK_2, restored: false, code: 'NOT_FOUND', error: 'Task not found' },
      ]);
      expect(spyBulkUnarchive).toHaveBeenCalledTimes(1);
    } finally {
      spyBulkUnarchive.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('always emits SQL LIMIT on approval, skill-version, and usage-hold arms even when floor is null (last page)', async () => {
    const svc = new TimelineService();
    const baseQuery = {
      types: ['approval', 'skill-version', 'hold'] as ('approval' | 'skill-version' | 'hold')[],
      acl: false,
      project: null,
      phase: null,
      person: null,
      since: null,
      until: null,
      scope: 'all' as const,
      q: null,
      batch: null,
      before: null,
      limit: 5,
    };
    const lastPageWindow = { before: null, floor: null, key: null, limit: 6 };
    for (const [arm, built] of [
      ['approval', svc.buildApprovalQuery(ALICE_VIEWER, baseQuery, lastPageWindow)],
      ['skill-version', svc.buildSkillVersionQuery(ALICE_VIEWER, baseQuery, lastPageWindow)],
      ['usage-hold', svc.buildUsageHoldQuery(ALICE_VIEWER, baseQuery, lastPageWindow)],
    ] as const) {
      expect(built).not.toBeNull();
      expect(`${arm}: ${/LIMIT \$\d+\s*$/m.test(built!.sql)}`).toBe(`${arm}: true`);
      expect(built!.params[built!.params.length - 1]).toBe(6);
    }

    const executedSql: string[] = [];
    const db: TimelineDb = {
      query: jest.fn(async (sql: string) => {
        executedSql.push(sql);
        return { rows: [] };
      }),
    };
    await svc.pageWith(db, ALICE_VIEWER, baseQuery);
    const armQueries = executedSql.filter(
      (sql) => sql.includes('FROM approval_events') || sql.includes('FROM skill_version_events') || sql.includes('FROM connector_hold_events'),
    );
    expect(armQueries.length).toBeGreaterThanOrEqual(3);
    for (const sql of armQueries) {
      expect(sql).toMatch(/LIMIT \$\d+\s*$/m);
    }
  });
});
