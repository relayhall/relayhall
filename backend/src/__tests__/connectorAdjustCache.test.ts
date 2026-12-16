import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { authorizationRepository } from '../services/AuthorizationRepository';
import type { AuthorizationActor } from '../services/AuthorizationService';
import { BlueprintRegistryService } from '../services/BlueprintRegistryService';
import { ConnectorDriftQueueService, DRIFT_TASK_SCAN_CAP } from '../services/ConnectorDriftQueueService';
import { executionDriftService, type DriftedRole } from '../services/ExecutionDriftService';

const ACTOR: AuthorizationActor = {
  principalId: '10000000-0000-4000-8000-000000000001',
  handle: 'fixture-reader', role: 'user', authenticated: true,
  scopes: ['services:read', 'tasks:read', 'tasks:write', 'blueprints:write', 'phases:read', 'projects:read'],
};
const SERVICE = '20000000-0000-4000-8000-000000000002';
const TASK = '30000000-0000-4000-8000-000000000003';
const BLUEPRINT = '40000000-0000-4000-8000-000000000004';
const PROJECT = '50000000-0000-4000-8000-000000000005';
const PHASE = '60000000-0000-4000-8000-000000000006';
const PUBLISHED = '2026-12-01T00:00:00.000Z';

// A scripted pool drives real admission, grouping, cache and projection. Only
// the SQL, resource grants and expensive judgment calls are replaced.
function fixture() {
  const service = new ConnectorDriftQueueService();
  const db = new Pool();
  const state = {
    tasks: [TASK], denied: new Set<string>(), draft: 'v1', revision: 'a',
    descriptor: 'v2', enforced: false, blocked: true, owner: ACTOR.principalId, draftEntries: 1,
  };
  const authorization = jest.spyOn(authorizationRepository, 'authorizedIds')
    .mockImplementation(async (_actor, kind, ids, action) =>
      new Set(ids.filter((id) => !state.denied.has(`${kind}:${action}:${id}`))));
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT t.id::text AS id, t.title')) return {
      rows: state.tasks.map((id) => ({ id, title: 'private task' })),
    };
    if (sql.includes('SELECT DISTINCT d.scope_type')) return {
      rows: [['project', PROJECT], ['phase', PHASE]].map(([scope_type, scope_id]) =>
        ({ scope_type, scope_id, owner_id: state.owner, name: 'private default' })),
    };
    if (sql.includes('FROM blueprint_versions')) return { rows: [{ id: BLUEPRINT, version: 1, content_sha256: state.draft }] };
    if (sql.includes('AS revision') && sql.includes('task_role_profiles')) return {
      rows: params.flat().map((id) => ({ id, revision: state.revision })),
    };
    if (sql.includes('FROM services s')) return { rows: [{
      id: SERVICE, name: 'fixture connector', version: 2, current_descriptor_version: 2,
      created_at: PUBLISHED, content_hash: state.descriptor,
    }] };
    if (sql.includes('FROM execution_choices_settings')) return { rows: [{ execution_choices_enforced: state.enforced }] };
    throw new Error('Unexpected poll query');
  });
  Object.assign(db, { query });
  const role = (): DriftedRole => ({
    role: 'implementer', serviceId: SERVICE, classes: ['CHOICE_WITHDRAWN'], items: [],
    pinnedVersion: 1, currentVersion: 2, blocksAutoRun: state.blocked || state.enforced,
  });
  const tasks = jest.spyOn(executionDriftService, 'driftedRolesForTasks')
    .mockImplementation(async (_q, ids) => new Map(ids.map((id) => [id, [role(), role()]])));
  const defaults = jest.spyOn(executionDriftService, 'driftedScopeDefaults')
    .mockImplementation(async () => [{ ...role(), role: 'verifier' }]);
  const drafts = jest.spyOn(BlueprintRegistryService.prototype, 'driftHolders')
    .mockImplementation(async () => [{
      blueprintId: BLUEPRINT, versionId: 'version', key: 'fixture', version: 1, status: 'draft', name: 'private draft',
      marks: Array.from({ length: state.draftEntries }, (_, i) => ({
        ...role(), taskKey: `private-key-${i}`, field: 'model', checkedAtSetup: false, items: [],
      })),
    }]);
  const poll = (actor = ACTOR) => service.adjustSummaries(db, actor);
  return { state, authorization, poll, tasks, defaults, drafts, service, db, query };
}

afterEach(() => jest.restoreAllMocks());

describe('Action Center adjustment polls', () => {
  test('a warm poll rechecks authority without reclassifying any holder or carrying mutable response data', async () => {
    const { poll, tasks, defaults, drafts, authorization } = fixture();
    const first = await poll();
    expect(first[0].counts).toEqual({ task: 1, projectDefault: 1, phaseDefault: 1, blueprintDraft: 1, total: 4 });
    first[0].counts.total = 99;
    authorization.mockClear();
    const second = await poll();
    expect(second[0].counts.total).toBe(4);
    expect(JSON.stringify(second)).not.toMatch(/private|CHOICE_WITHDRAWN/);
    expect(authorization.mock.calls.map((c) => c[1] + ':' + c[3])).toEqual([
      'task:read', 'task:write', 'project:read', 'phase:read', 'blueprint:write', 'service:read',
    ]);
    expect(tasks).toHaveBeenCalledTimes(1);
    expect(defaults).toHaveBeenCalledTimes(2);
    expect(drafts).toHaveBeenCalledTimes(1);
  });

  test('revoked holder writes, owner changes, Blueprint access, connector visibility and scope loss take effect immediately', async () => {
    const { state, poll } = fixture();
    await poll();
    state.denied.add(`task:write:${TASK}`);
    expect((await poll())[0].counts.task).toBe(0);
    state.owner = null;
    expect((await poll())[0].counts.total).toBe(1);
    state.denied.add(`blueprint:write:${BLUEPRINT}`);
    expect(await poll()).toEqual([]);
    state.denied.clear();
    expect((await poll())[0].counts.total).toBe(2);
    state.denied.add(`service:read:${SERVICE}`);
    expect(await poll()).toEqual([]);
    state.denied.clear();
    expect(await poll({ ...ACTOR, scopes: ['tasks:read', 'tasks:write'] })).toEqual([]);
    expect((await poll())[0].counts.total).toBe(2);
  });

  test('new Task, profile revision, document change, descriptor and enforcement each invalidate the previous result', async () => {
    const { poll, state, tasks } = fixture();
    await poll();
    state.tasks.push('70000000-0000-4000-8000-000000000007');
    expect((await poll())[0].counts.task).toBe(2);
    state.revision = 'b';
    await poll();
    state.draft = 'v2';
    await poll();
    state.descriptor = 'v3';
    state.blocked = false;
    expect(await poll()).toEqual([]);
    expect(await poll()).toEqual([]);
    expect(tasks).toHaveBeenCalledTimes(5);
    state.enforced = true;
    expect((await poll())[0].counts.total).toBe(5);
    expect(tasks).toHaveBeenCalledTimes(6);
    expect(tasks.mock.calls[4][2]).toBe(false);
    expect(tasks.mock.calls[5][2]).toBe(true);
  });

  test('privately packs every distinct role in canonical order and never reuses a mutable projection', async () => {
    const { service, db, tasks } = fixture();
    const packed = async (actor: AuthorizationActor) => {
      let result: Buffer = Buffer.alloc(0);
      const answer = await service.adjustSummaries(db, actor, (_, value) => { result = value; });
      expect(Object.keys(answer[0]).sort()).toEqual(['connectorName', 'counts', 'serviceId', 'since']);
      return result;
    };
    const members = [
      ['task', TASK, 'implementer', null, null],
      ['projectDefault', PROJECT, 'verifier', null, null],
      ['phaseDefault', PHASE, 'verifier', null, null],
      ['blueprintDraft', BLUEPRINT, 'implementer', 'private-key-0', 1],
    ].map((holder) => createHash('sha256').update(JSON.stringify([
      'relayhall:adjust-holder:v1', ACTOR.principalId, SERVICE, 2, ...holder,
    ])).digest()).sort(Buffer.compare);
    const first = await packed(ACTOR);
    expect(first.equals(Buffer.concat(members))).toBe(true);
    first.fill(0);
    expect((await packed(ACTOR)).equals(Buffer.concat(members))).toBe(true);
    expect(tasks).toHaveBeenCalledTimes(1);
    await packed({ ...ACTOR, authMethod: 'principal_api_key' });
    expect(tasks).toHaveBeenCalledTimes(2);
    expect((await packed({ ...ACTOR, principalId: 'other-viewer' })).equals(Buffer.concat(members))).toBe(false);
  });

  test('serves large draft populations without truncating or retaining an oversized result', async () => {
    const { poll, state, tasks } = fixture();
    state.draftEntries = 32_768;
    expect((await poll())[0].counts.total).toBe(32_771);
    expect((await poll())[0].counts.total).toBe(32_771);
    expect(tasks).toHaveBeenCalledTimes(2);
  });

  test('preserves the Task cap, separates actors and pools and never reuses a transaction client result', async () => {
    const { poll, state, tasks, service, query } = fixture();
    state.tasks = Array.from({ length: DRIFT_TASK_SCAN_CAP + 1 }, (_, i) => String(i));
    expect((await poll())[0].counts.task).toBe(DRIFT_TASK_SCAN_CAP);
    state.tasks = [TASK];
    await poll();
    await poll({ ...ACTOR, principalId: 'other-viewer' });
    await service.adjustSummaries(Object.assign(new Pool(), { query }), ACTOR);
    const client = { query };
    await service.adjustSummaries(client, ACTOR);
    await service.adjustSummaries(client, ACTOR);
    expect(tasks).toHaveBeenCalledTimes(6);
  });

  test('expires entries and keeps the per-pool working set bounded', async () => {
    const { poll, state, tasks } = fixture();
    const now = jest.spyOn(Date, 'now').mockReturnValue(100);
    await poll();
    now.mockReturnValue(60_101);
    await poll();
    expect(tasks).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 32; i++) {
      state.revision = String(i);
      await poll();
    }
    state.revision = 'a';
    await poll();
    expect(tasks).toHaveBeenCalledTimes(35);
  });
});
