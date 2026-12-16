/** Writer-bound whole-Task approval. Real point SQL and concurrency run in
 * taskProjectTargetAuthorization; this suite injects substrate failures. */
const query = jest.fn();
const release = jest.fn();
// Owner ruling E462 S4b: the Verifier identity check reads the chain guard in
// SQL (covered live by verificationModesLive); this suite models only the
// identity half of it.
jest.mock('../services/VerificationModes', () => ({
  ...jest.requireActual('../services/VerificationModes'),
  verifierStanding: jest.fn(async (_q: unknown, task: { verifier_principal_id?: string | null }, principalId: string | null) =>
    (principalId && task.verifier_principal_id === principalId ? 'exact' : null)),
}));
jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: async () => ({ query, release }) } }));
jest.mock('../services/LifecyclePolicyService', () => ({ lifecyclePolicyService: { evaluate: jest.fn() } }));
jest.mock('../services/FeedEventService', () => ({ feedEventService: { emit: jest.fn() } }));
jest.mock('../services/TaskHistoryService', () => ({ taskHistoryService: { recordChange: jest.fn() } }));
jest.mock('../utils/taskReadiness', () => ({ syncTaskReadiness: jest.fn(), syncDependentsReadiness: jest.fn() }));
import { TaskManagerDB } from '../services/TaskManagerDB';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { pointAuthorizationTarget } from '../middleware/sharedAuthorization';
import { isTaskCompletionPatch } from '../utils/taskLifecycle';
import { ForbiddenFault } from '../utils/httpErrors';
import type { TaskActor } from '../services/TaskHistoryService';

const id = '11111111-1111-4111-8111-111111111111';
const pid = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
let manager: TaskManagerDB;
let actor: TaskActor;
let row: any;
let chain: any[];
let children: string[];
let auth: jest.SpyInstance;
const statements = () => query.mock.calls.map(([sql]) => String(sql));
beforeEach(() => {
  actor = { principalId: pid, handle: 'verifier', role: 'agent', authorization: {
    principalId: pid, handle: 'verifier', role: 'user', scopes: ['tasks:read', 'tasks:write'], authenticated: true,
  } };
  row = { id, title: 'verify', status: 'review', auto_start: false, archived_at: null, verifier_principal_id: pid, owner_principal_id: other };
  chain = [{ id: pid, kind: 'human', role: 'user', status: 'active', parent_principal_id: null }];
  children = [];
  auth = jest.spyOn(authorizationRepository, 'authorizedIds').mockImplementation(async (_actor, _type, ids, action, client) => {
    expect(client).toMatchObject({ query, release });
    return action === 'verify' ? new Set(ids) : new Set();
  });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  query.mockReset(); release.mockClear();
  query.mockImplementation(async (sql: string, values: any[] = []) => {
    if (sql.includes('FROM tasks WHERE id = $1')) return { rows: [{ ...row }] };
    if (sql.startsWith('WITH RECURSIVE chain')) return { rows: chain.map(value => ({ ...value })) };
    if (sql.startsWith('SELECT id FROM principal_credentials')) return { rows: values[0] === 'credential' && values[1] === pid ? [{ id: 'credential' }] : [] };
    if (sql.startsWith('SELECT status FROM subtasks')) return { rows: children.map(status => ({ status })) };
    if (sql.startsWith('UPDATE tasks SET')) row.status = values[0];
    return { rows: [] };
  });
  manager = new TaskManagerDB();
  jest.spyOn(manager as any, 'hydrateTask').mockImplementation(async (value: any) => ({
    id: value.id, title: value.title, status: value.status, autoStart: value.auto_start,
  }));
});
afterEach(() => jest.restoreAllMocks());
async function denied(updates: any = { status: 'completed' }, who: TaskActor | undefined = actor) {
  await expect(manager.updateTask(id, updates, who)).rejects.toThrow();
  expect(statements().some(sql => sql.startsWith('UPDATE tasks'))).toBe(false);
  expect(statements()).not.toContain('COMMIT');
}
it.each([{ statuses: [] }, { statuses: ['completed'] }, { statuses: ['completed', 'skipped'] }])('allows independent Verifier with terminal children %j', async ({ statuses }) => {
  children = statuses;
  const result = await manager.updateTask(id, { status: 'completed' }, actor);
  expect(result).toMatchObject({ status: 'completed', autoStart: false });
  const parentLock = statements().indexOf('SELECT * FROM tasks WHERE id = $1 FOR UPDATE');
  const childLock = statements().indexOf('SELECT status FROM subtasks WHERE task_id = $1 ORDER BY id FOR UPDATE NOWAIT');
  const chainRead = statements().findIndex(sql => sql.startsWith('WITH RECURSIVE chain'));
  expect(parentLock).toBeGreaterThan(0); expect(childLock).toBeGreaterThan(parentLock); expect(chainRead).toBeGreaterThan(childLock);
  expect(auth.mock.calls.every(call => call[3] === 'verify')).toBe(true);
  expect(statements()).toContain('COMMIT');
});
it.each(['empty', 'in-progress', 'review', 'stuck'])('refuses nonterminal child %s', async status => { children = [status]; await denied(); });
it.each(['ideas', 'todo', 'in-progress', 'stuck', 'completed', 'archived'])('refuses source state %s', async status => { row.status = status; await denied(); });
it('refuses archived review rows', async () => { row.archived_at = '2026-09-26'; await denied(); });
it('requires exact current Verifier', async () => { row.verifier_principal_id = other; await denied(); });
it('requires independence from the current Assignee', async () => { row.owner_principal_id = pid; await denied(); });
it('does not use a system fallback for omitted actor', async () => {
  await expect(manager.updateTask(id, { status: 'completed' })).rejects.toBeInstanceOf(ForbiddenFault);
  expect(query).not.toHaveBeenCalled();
});
it('requires authenticated request authorization', async () => { delete actor.authorization; await denied(); });
it('binds request and live principal identity', async () => { actor.authorization!.principalId = other; await denied(); });
it('requires task-write route scope even with canonical verify', async () => { actor.authorization!.scopes = ['tasks:read']; await denied(); });
it('requires canonical verify in addition to current role equality', async () => { auth.mockResolvedValue(new Set()); await denied(); });
it('honors a fresh role downgrade', async () => { chain[0].role = 'viewer'; await denied(); });
it('honors current principal disablement', async () => { chain[0].status = 'disabled'; await denied(); });
it('honors exact presented credential revocation', async () => { actor.credentialId = 'revoked'; await denied(); });
it('checks both trusted and fresh canonical actors', async () => {
  chain[0].role = 'operator';
  await manager.updateTask(id, { status: 'completed' }, actor);
  expect(auth.mock.calls.map(call => call[0].role)).toEqual(['user', 'operator']);
});
it.each([{ title: 'mixed' }, { autoStart: false }, { subtasks: [] }, { role: 'reviewer' }, { id: 'ignored' }])('refuses mixed completion patch %j', async extra => {
  await denied({ status: 'completed', ...extra });
});
it('maps only the child NOWAIT conflict to a fixed retryable error and rolls back', async () => {
  const original = query.getMockImplementation()!;
  query.mockImplementation(async (sql, values) => {
    if (String(sql).endsWith('FOR UPDATE NOWAIT')) throw Object.assign(new Error('private SQL detail'), { code: '55P03' });
    return original(sql, values);
  });
  await expect(manager.updateTask(id, { status: 'completed' }, actor)).rejects.toMatchObject({
    status: 409, code: 'TASK_COMPLETION_BUSY', message: 'Task is being changed; retry completion',
  });
  expect(statements()).toContain('ROLLBACK'); expect(statements()).not.toContain('COMMIT');
  expect(statements().some(sql => sql.startsWith('UPDATE tasks'))).toBe(false);
});
it.each(['XX000', '08006'])('does not transmute child database fault %s', async code => {
  const original = query.getMockImplementation()!;
  const failure = Object.assign(new Error('database unavailable'), { code });
  query.mockImplementation(async (sql, values) => {
    if (String(sql).endsWith('FOR UPDATE NOWAIT')) throw failure;
    return original(sql, values);
  });
  await expect(manager.updateTask(id, { status: 'completed' }, actor)).rejects.toBe(failure);
  expect(statements()).toContain('ROLLBACK');
});
it('does not map an unrelated authority query 55P03 as a child retry', async () => {
  const failure = Object.assign(new Error('authority unavailable'), { code: '55P03' });
  auth.mockRejectedValue(failure);
  await expect(manager.updateTask(id, { status: 'completed' }, actor)).rejects.toBe(failure);
  expect(statements()).toContain('ROLLBACK');
});
it('preserves the explicit internal structured-review role path', async () => {
  actor.role = 'reviewer'; actor.authMethod = 'system'; actor.principalId = null; delete actor.authorization;
  row.verifier_principal_id = other; row.owner_principal_id = pid;
  children = ['completed'];
  expect((await manager.updateTask(id, { status: 'completed' }, actor)).status).toBe('completed');
  expect(auth).not.toHaveBeenCalled();
  expect(statements()).toContain('SELECT status FROM subtasks WHERE task_id = $1 ORDER BY id FOR UPDATE NOWAIT');
});
it('classifies only pure completed (with optional feedback) as verify', () => {
  for (const route of ['/tasks/' + id, '/TASKS/' + id + '/']) {
    expect(pointAuthorizationTarget('PATCH', route, { status: 'completed' })).toEqual({ type: 'task', identifier: id, action: 'verify' });
    expect(pointAuthorizationTarget('PATCH', route, { status: 'completed', feedback: 'Verifier accept' })).toEqual({ type: 'task', identifier: id, action: 'verify' });
  }
  for (const body of [{ status: 'todo' }, { status: 'completed', title: 'mixed' }, { status: 'completed', feedback: 'ok', title: 'mixed' }, { status: 'completed', id }]) {
    expect(pointAuthorizationTarget('PATCH', '/tasks/' + id, body)).toEqual({ type: 'task', identifier: id, action: 'write' });
    expect(isTaskCompletionPatch(body)).toBe(false);
  }
});

it.each(['reviewer','qa','orchestrator'])('external %s role still uses exact current Verifier and locked source', async role => {
  actor.role = role; actor.authorization!.role = role; chain[0].role = role;
  row.verifier_principal_id = other;
  await denied();
  expect(statements()).toContain('SELECT * FROM tasks WHERE id = $1 FOR UPDATE');
});
it('an internal-looking role without explicit system provenance cannot bypass current Verifier', async () => {
  actor.role = 'reviewer'; delete actor.authorization;
  await denied();
});

it('direct writer does not let raw pure shape hide mixed actual updates', async () => {
  await expect(manager.updateTask(id, { status: 'completed', title: 'mixed' }, actor, undefined, undefined, { status: 'completed' }))
    .rejects.toMatchObject({ code: 'TASK_COMPLETION_PATCH_REQUIRED' });
  expect(statements().some(sql => sql.startsWith('UPDATE tasks'))).toBe(false);
});
it('direct writer respects original ignored fields even when normalized updates are pure', async () => {
  await expect(manager.updateTask(id, { status: 'completed' }, actor, undefined, undefined, { status: 'completed', id: 'ignored' }))
    .rejects.toMatchObject({ code: 'TASK_COMPLETION_PATCH_REQUIRED' });
});
it('mixed unchanged Completed uses canonical write rather than verify', async () => {
  row.status = 'completed';
  auth.mockImplementation(async (_actor, _type, ids, action) => action === 'write' ? new Set(ids) : new Set());
  await manager.updateTask(id, { status: 'completed', title: 'metadata' }, actor);
  expect(auth.mock.calls.every(call => call[3] === 'write')).toBe(true);
  expect(statements()).toContain('COMMIT');
});
it('verify-only authority cannot edit metadata by repeating unchanged Completed', async () => {
  row.status = 'completed'; await denied({ status: 'completed', title: 'metadata' });
});
it('the classifier matrix retains task and subtask review, planning and mixed writes', () => {
  expect(pointAuthorizationTarget('POST', '/tasks/'+id+'/subtasks/by-id/1/approve')).toMatchObject({ action: 'verify' });
  expect(pointAuthorizationTarget('POST', '/tasks/reviewer/'+id+'/review')).toMatchObject({ action: 'verify' });
  expect(pointAuthorizationTarget('PATCH', '/tasks/'+id, { status: 'ideas' })).toMatchObject({ action: 'write' });
  expect(pointAuthorizationTarget('PATCH', '/tasks/'+id, { status: 'completed', notes: 'metadata' })).toMatchObject({ action: 'write' });
});

it('Q3c (E1417 option C): an appointed Main Connector\'s account control never substitutes for Verifier on Task or Subtask completion', async () => {
  const accountControl = require('../services/AccountControlService');
  // A Main Connector's account control answers its PARENT Account, never the acting principal.
  const controlSpy = jest.spyOn(accountControl, 'taskAccountControl').mockResolvedValue(other);
  try {
    row.verifier_principal_id = other;
    row.owner_principal_id = null;
    await expect(manager.updateTask(id, { status: 'completed' }, actor)).rejects.toMatchObject({
      status: 403, code: 'TASK_COMPLETION_FORBIDDEN',
    });
    expect(statements().some(sql => sql.startsWith('UPDATE tasks'))).toBe(false);

    const { assertSubtaskCompletionAuthority } = require('../services/TaskCompletionAuthority');
    const prevQuery = query.getMockImplementation()!;
    query.mockImplementation(async (sql: string, values?: any[]) => {
      if (sql.includes('FROM tasks WHERE id = $1 FOR UPDATE')) return { rows: [{ ...row }] };
      if (sql.includes('FROM subtasks s')) return { rows: [{ id: '7', index: 0, status: 'review', note: null }] };
      return prevQuery(sql, values);
    });
    await expect(manager.updateSubtaskStatusById(id, '7', 'completed', 'orchestrator', undefined, undefined, actor, false))
      .rejects.toMatchObject({ status: 403, code: 'TASK_COMPLETION_FORBIDDEN' });
    await expect(manager.updateSubtaskStatusById(id, '7', 'completed', 'orchestrator', undefined, undefined, actor, true))
      .rejects.toMatchObject({ status: 403, code: 'TASK_COMPLETION_FORBIDDEN' });

    // Assigned Verifier passes assertSubtaskCompletionAuthority when parent is review or in-progress (D-73) & subtask is review;
    // non-open/non-review parent (e.g. todo) or non-review subtask gets 409 conflict even for assigned Verifier.
    row.verifier_principal_id = pid;
    auth.mockResolvedValue(new Set([id]));
    await expect(assertSubtaskCompletionAuthority({ query } as any, row, actor, 'review')).resolves.toBeNull();
    await expect(assertSubtaskCompletionAuthority({ query } as any, { ...row, status: 'in-progress' }, actor, 'review')).resolves.toBeNull();
    await expect(assertSubtaskCompletionAuthority({ query } as any, row, actor, 'empty')).rejects.toMatchObject({
      status: 409, code: 'SUBTASK_NOT_IN_REVIEW',
    });
    await expect(assertSubtaskCompletionAuthority({ query } as any, { ...row, status: 'todo' }, actor, 'review')).rejects.toMatchObject({
      status: 409, code: 'SUBTASK_REVIEW_REQUIRES_TASK_REVIEW',
    });
  } finally {
    controlSpy.mockRestore();
  }
});

it('E1417 option C: the human Account Owner completes a Task and a Subtask directly, with or without a Verifier, from any open state', async () => {
  const accountControl = require('../services/AccountControlService');
  // A person acting for their own Account: account control answers the acting principal itself.
  const controlSpy = jest.spyOn(accountControl, 'taskAccountControl').mockResolvedValue(pid);
  const dispositionSpy = jest.spyOn(accountControl, 'recordAccountTaskDisposition').mockResolvedValue(undefined);
  try {
    const { assertSubtaskCompletionAuthority, humanAccountOwnerControl } = require('../services/TaskCompletionAuthority');
    row.verifier_principal_id = null;
    row.owner_principal_id = null;
    row.status = 'todo';
    auth.mockResolvedValue(new Set());
    expect(await manager.updateTask(id, { status: 'completed' }, actor)).toMatchObject({ status: 'completed' });
    expect(dispositionSpy).toHaveBeenCalledWith(expect.anything(), id, actor, pid, 'completed');
    expect(auth).not.toHaveBeenCalled();
    // Subtask: owner standing is returned for the caller to record, in any subtask/parent state.
    await expect(assertSubtaskCompletionAuthority({ query } as any, { ...row, status: 'in-progress' }, actor, 'empty')).resolves.toBe(pid);
    // completionMode owner (requireAccountControl) admits the person and records one disposition.
    const prevQuery = query.getMockImplementation()!;
    query.mockImplementation(async (sql: string, values?: any[]) => {
      if (sql.includes('FROM tasks WHERE id = $1 FOR UPDATE')) return { rows: [{ ...row, status: 'in-progress' }] };
      if (sql.includes('FROM subtasks s')) return { rows: [{ id: '7', index: 0, status: 'empty', note: null }] };
      return prevQuery(sql, values);
    });
    jest.spyOn(manager as any, 'getTask').mockResolvedValue({ id, status: 'in-progress' });
    for (const ownerMode of [false, true]) {
      dispositionSpy.mockClear();
      await expect(manager.updateSubtaskStatusById(id, '7', 'completed', 'orchestrator', undefined, undefined, actor, ownerMode))
        .resolves.toBeDefined();
      expect(dispositionSpy).toHaveBeenCalledWith(expect.anything(), id, actor, pid, 'completed', '7');
    }
    // An archived Task gives no owner shortcut; nor does a missing principal.
    await expect(humanAccountOwnerControl({ query } as any, id, { ...actor, principalId: null })).resolves.toBeNull();
    await expect(assertSubtaskCompletionAuthority({ query } as any, { ...row, archived_at: '2026-12-05' }, actor, 'review'))
      .rejects.toMatchObject({ status: 403, code: 'TASK_COMPLETION_FORBIDDEN' });
  } finally {
    controlSpy.mockRestore();
    dispositionSpy.mockRestore();
  }
});

it('E1417 option C: a Main Connector with completionMode owner is refused with a clear 403 before any write', async () => {
  const accountControl = require('../services/AccountControlService');
  const controlSpy = jest.spyOn(accountControl, 'taskAccountControl').mockResolvedValue(other);
  try {
    const prevQuery = query.getMockImplementation()!;
    query.mockImplementation(async (sql: string, values?: any[]) => {
      if (sql.includes('FROM tasks WHERE id = $1 FOR UPDATE')) return { rows: [{ ...row }] };
      if (sql.includes('FROM subtasks s')) return { rows: [{ id: '7', index: 0, status: 'review', note: null }] };
      return prevQuery(sql, values);
    });
    // Even as the exact assigned Verifier, owner mode is not the Connector's act.
    await expect(manager.updateSubtaskStatusById(id, '7', 'completed', 'orchestrator', undefined, undefined, actor, true))
      .rejects.toMatchObject({ status: 403, code: 'TASK_COMPLETION_FORBIDDEN', message: expect.stringContaining('human Account Owner') });
    expect(statements().some(sql => sql.startsWith('UPDATE subtasks'))).toBe(false);
  } finally {
    controlSpy.mockRestore();
  }
});

it('Q3c: subtask status completion maps to verify while owner completionMode stays write for T12 handshake', () => {
  expect(pointAuthorizationTarget('PATCH', '/tasks/' + id + '/subtasks/by-id/1/status', { status: 'completed' })).toMatchObject({ action: 'verify' });
  expect(pointAuthorizationTarget('PATCH', '/tasks/' + id + '/subtasks/by-id/1/status', { status: 'completed', completionMode: 'owner' })).toMatchObject({ action: 'write' });
  expect(pointAuthorizationTarget('PUT', '/tasks/' + id + '/subtasks/by-id/1', { completed: true })).toMatchObject({ action: 'verify' });
});

describe('Track 14D (d341b1cb): assigned Verifier subtask skip authority', () => {
  const setupByIdSubtask = (currentSubtaskStatus: string = 'empty') => {
    const prevQuery = query.getMockImplementation()!;
    query.mockImplementation(async (sql: string, values?: any[]) => {
      if (sql.includes('FROM tasks WHERE id = $1 FOR UPDATE')) return { rows: [{ ...row }] };
      if (sql.includes('FROM subtasks s')) return { rows: [{ id: '7', index: 0, status: currentSubtaskStatus, note: null }] };
      return prevQuery(sql, values);
    });
    jest.spyOn(manager as any, 'getTask').mockResolvedValue({ id, status: row.status });
  };

  it('(a) allows assigned independent Verifier (role=agent, not owner) to skip an empty subtask, preserves blockedReason in note, and passes verdictEligible: true', async () => {
    const accountControl = require('../services/AccountControlService');
    const { shepherdAcknowledgeService } = require('../services/ShepherdAcknowledgeService');
    const controlSpy = jest.spyOn(accountControl, 'taskAccountControl').mockResolvedValue(null);
    const ackSpy = jest.spyOn(shepherdAcknowledgeService, 'enforceByTaskId').mockResolvedValue(undefined);
    try {
      row.verifier_principal_id = pid;
      row.owner_principal_id = other;
      auth.mockResolvedValue(new Set([id]));
      setupByIdSubtask('empty');

      await expect(
        manager.updateSubtaskStatusById(
          id,
          '7',
          'skipped',
          'agent',
          undefined,
          'Superseded by verified slice',
          actor,
          false,
        ),
      ).resolves.toMatchObject({ id });

      expect(ackSpy).toHaveBeenCalledWith(expect.anything(), id, actor, {
        act: 'subtask',
        category: 'work',
        verdictEligible: true,
      });
      const updateCall = query.mock.calls.find(([sql]) => String(sql).includes('UPDATE subtasks'));
      expect(updateCall).toBeDefined();
      expect(updateCall![1]).toEqual([
        'skipped',
        'Superseded by verified slice',
        null,
        null,
        expect.any(String),
        id,
        '7',
      ]);
      expect(statements()).toContain('COMMIT');
    } finally {
      controlSpy.mockRestore();
      ackSpy.mockRestore();
    }
  });

  it('(b) refuses non-Verifier agent skipping with ForbiddenFault before any write', async () => {
    const accountControl = require('../services/AccountControlService');
    const controlSpy = jest.spyOn(accountControl, 'taskAccountControl').mockResolvedValue(null);
    try {
      row.verifier_principal_id = other;
      row.owner_principal_id = other;
      auth.mockResolvedValue(new Set([id]));
      setupByIdSubtask('empty');

      await expect(
        manager.updateSubtaskStatusById(id, '7', 'skipped', 'agent', undefined, 'unauthorized skip', actor, false),
      ).rejects.toBeInstanceOf(ForbiddenFault);
      expect(statements().some((sql) => sql.includes('UPDATE subtasks'))).toBe(false);
    } finally {
      controlSpy.mockRestore();
    }
  });

  it('(c) refuses Task owner/claimant without account control skipping as agent with ForbiddenFault', async () => {
    const accountControl = require('../services/AccountControlService');
    const controlSpy = jest.spyOn(accountControl, 'taskAccountControl').mockResolvedValue(null);
    try {
      row.verifier_principal_id = pid;
      row.owner_principal_id = pid;
      auth.mockResolvedValue(new Set([id]));
      setupByIdSubtask('empty');

      await expect(
        manager.updateSubtaskStatusById(id, '7', 'skipped', 'agent', undefined, 'owner skip as agent', actor, false),
      ).rejects.toBeInstanceOf(ForbiddenFault);
      expect(statements().some((sql) => sql.includes('UPDATE subtasks'))).toBe(false);
    } finally {
      controlSpy.mockRestore();
    }
  });

  it('(d) still throws 409 SUBTASK_NOT_IN_REVIEW when assigned Verifier tries to complete an empty subtask', async () => {
    const accountControl = require('../services/AccountControlService');
    const controlSpy = jest.spyOn(accountControl, 'taskAccountControl').mockResolvedValue(null);
    try {
      row.verifier_principal_id = pid;
      row.owner_principal_id = other;
      auth.mockResolvedValue(new Set([id]));
      setupByIdSubtask('empty');

      await expect(
        manager.updateSubtaskStatusById(id, '7', 'completed', 'agent', 'approve empty', undefined, actor, false),
      ).rejects.toMatchObject({ status: 409, code: 'SUBTASK_NOT_IN_REVIEW' });
      expect(statements().some((sql) => sql.includes('UPDATE subtasks'))).toBe(false);
    } finally {
      controlSpy.mockRestore();
    }
  });
});
