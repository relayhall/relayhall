import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const mockConnect = jest.fn();
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(async () => ({ rows: [] })), connect: (...args: unknown[]) => mockConnect(...args) },
}));

jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizedIds: jest.fn(async (_actor: unknown, _type: unknown, ids: string[]) => ids),
    authorizePoint: jest.fn(async () => ({ allowed: true, exists: true })),
  },
}));
jest.mock('../services/AuthorizationService', () => ({
  authorizationService: {
    authorizeRoute: jest.fn(() => ({ allowed: true })),
    authorizeResource: jest.fn(() => ({ allowed: true })),
  },
}));
jest.mock('../db/dependencyGraph', () => ({
  lockDependencyGraph: jest.fn(async () => undefined),
}));
jest.mock('../services/LifecyclePolicyService', () => ({
  ...(jest.requireActual('../services/LifecyclePolicyService') as Record<string, unknown>),
  lifecyclePolicyService: { evaluate: jest.fn(async () => undefined) },
}));
jest.mock('../services/FeedEventService', () => ({
  feedEventService: { emit: jest.fn(async () => undefined) },
}));
jest.mock('../services/AccessVehicleService', () => ({
  ...(jest.requireActual('../services/AccessVehicleService') as Record<string, unknown>),
  accessVehicleService: { detach: jest.fn(async () => undefined) },
}));
jest.mock('../utils/accessRequestTerminal', () => ({
  reapAccessRequestsAtTerminal: jest.fn(async () => undefined),
  lockRelatedApprovalsAtTerminal: jest.fn(async () => undefined),
}));
jest.mock('../services/AuditService', () => ({
  auditService: { record: jest.fn(async () => undefined) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ConflictFault } = require('../utils/httpErrors');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { taskManagerDB } = require('../services/TaskManagerDB');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const tasksRouter = require('../routes/tasks').default;

let server: http.Server;
let base: string;

beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).userId = 'delete-tester';
    (req as any).principal = { id: '99999999-9999-4999-8999-999999999999', role: 'admin' };
    (req as any).scopes = ['tasks:read', 'tasks:write'];
    next();
  });
  app.use('/tasks', tasksRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>(resolve => {
  server.closeAllConnections?.();
  server.close(() => resolve());
}));

afterEach(() => {
  jest.restoreAllMocks();
  mockConnect.mockReset();
});

describe('DELETE /tasks/:id FK restriction handling (TASK_DELETE_RESTRICTED)', () => {
  it('translates PG 23503 on DELETE FROM tasks into ConflictFault(409, TASK_DELETE_RESTRICTED) and rolls back', async () => {
    const queries: string[] = [];
    const fakeClient = {
      query: jest.fn(async (sql: string) => {
        const text = String(sql).replace(/\s+/g, ' ').trim();
        queries.push(text);
        if (text.startsWith('SELECT id, status, updated_at, project_id, owner_principal_id FROM tasks')) {
          return { rows: [{ id: TASK_ID, status: 'completed', updated_at: '2026-12-02T12:00:00Z', project_id: null, owner_principal_id: null }] };
        }
        if (text.startsWith('DELETE FROM tasks')) {
          const fkErr = Object.assign(new Error('update or delete on table "tasks" violates foreign key constraint "task_stream_entries_task_id_fkey"'), {
            code: '23503',
            table: 'task_stream_entries',
            constraint: 'task_stream_entries_task_id_fkey',
          });
          throw fkErr;
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    mockConnect.mockResolvedValueOnce(fakeClient);

    let caught: unknown;
    try {
      await taskManagerDB.deleteTask(TASK_ID, { principalId: '99999999-9999-4999-8999-999999999999', handle: 'admin', authMethod: 'session' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ConflictFault);
    expect((caught as InstanceType<typeof ConflictFault>).status).toBe(409);
    expect((caught as InstanceType<typeof ConflictFault>).code).toBe('TASK_DELETE_RESTRICTED');
    expect((caught as Error).message).toContain('append-only activity or linked records');
    expect(queries).toContain('ROLLBACK');
    expect(fakeClient.release).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP 409 TASK_DELETE_RESTRICTED envelope from DELETE /tasks/:id', async () => {
    const spy = jest.spyOn(taskManagerDB, 'deleteTask').mockRejectedValueOnce(
      new ConflictFault(
        'This Task has append-only activity or linked records (such as stream entries, reports, or sessions) and cannot be permanently deleted. Archive the Task instead to remove it from active views.',
        'TASK_DELETE_RESTRICTED',
      ),
    );

    const res = await fetch(`${base}/tasks/${TASK_ID}`, { method: 'DELETE' });
    const body = await res.json();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(409);
    expect(body).toEqual({
      success: false,
      code: 'TASK_DELETE_RESTRICTED',
      error: 'This Task has append-only activity or linked records (such as stream entries, reports, or sessions) and cannot be permanently deleted. Archive the Task instead to remove it from active views.',
    });
  });
});
