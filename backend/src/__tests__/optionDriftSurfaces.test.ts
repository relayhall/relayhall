/**
 * Card e8abb985 OL-2c (Connector option lifecycle, design v0.2 §2.3, §4.2 C2,
 * §4.4): the drift reads behind the board badge and the Blueprint builder
 * marks, over a scripted database (the live proofs are in
 * optionLifecycleLive.test.ts, `npm run test:option-lifecycle`).
 */
jest.mock('../services/ConnectorSelectabilityService', () => ({
  canReadConnectorService: jest.fn(async (_q: unknown, actor: { principalId?: string }, serviceId: string) =>
    actor?.principalId === 'reader' || (actor?.principalId === 'partial' && serviceId === 'b0000000-0000-4000-8000-00000000000b')),
}));

import { Pool } from 'pg';
import { executionDriftService } from '../services/ExecutionDriftService';

const SVC_A = 'a0000000-0000-4000-8000-00000000000a';
const SVC_B = 'b0000000-0000-4000-8000-00000000000b';
const T1 = '10000000-0000-4000-8000-000000000001';
const T2 = '20000000-0000-4000-8000-000000000002';
const T3 = '30000000-0000-4000-8000-000000000003';

const V1 = { options: [{ key: 'model', label: 'Model', type: 'enum', values: [{ value: 'old', label: 'Old model' }, { value: 'new', label: 'New model' }] }] };
const V2 = { options: [{ key: 'model', label: 'Model', type: 'enum', values: [{ value: 'new', label: 'New model' }] }] };

interface Script { tasks?: any[]; profiles?: any[]; services?: any[] }

function db(script: Script) {
  const calls: string[] = [];
  const versions = (sids: string[]) => sids.flatMap((sid) => [
    { service_id: sid, current_descriptor_version: 2, version: 1, created_at: '2026-12-01T00:00:00Z', retired_at: null, descriptor: V1 },
    { service_id: sid, current_descriptor_version: 2, version: 2, created_at: '2026-12-03T00:00:00Z', retired_at: null, descriptor: V2 },
  ]);
  return {
    calls,
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push(sql);
      if (/FROM tasks t/.test(sql)) return { rows: script.tasks ?? [] };
      if (/FROM task_role_profiles/.test(sql)) return { rows: script.profiles ?? [] };
      if (/SELECT s\.id::text AS service_id, s\.current_descriptor_version/.test(sql)) return { rows: versions(params[0]) };
      if (/SELECT service_id::text AS service_id, version, descriptor/.test(sql)) return { rows: versions(params[0]) };
      if (/FROM services\s+WHERE kind = 'connector'/.test(sql)) return { rows: script.services ?? [] };
      if (/execution_choices/.test(sql)) return { rows: [{ execution_choices_enforced: false }] };
      throw new Error(`unscripted query: ${sql}`);
    }),
  };
}

const taskRow = (id: string, sid: string | null) => ({
  task_id: id, execution_service_id: sid, execution_descriptor_version: sid ? 1 : null,
  task_model: null, task_effort: null, thinking_auto_estimated: false, execution_profile: {},
  shepherd_kind: null, shepherd_service_id: null, verifier_kind: null, verifier_service_id: null,
});
const workerProfile = (taskId: string, sid: string, model: string, version = 1) => ({
  task_id: taskId, role: 'implementer', service_id: sid, descriptor_version: version, unit_ref: null,
  options: {}, parameters: {}, unit_inputs: {}, model, effort: null,
});

describe('OL-2c list flag: executionNeedsAdjustmentForTasks', () => {
  it('flags exactly the Tasks whose drift holds runs, in three statements for the whole page', async () => {
    const q = db({
      tasks: [taskRow(T1, SVC_A), taskRow(T2, SVC_A), taskRow(T3, null)],
      profiles: [workerProfile(T1, SVC_A, 'old'), workerProfile(T2, SVC_A, 'new')],
    });
    const flagged = await executionDriftService.executionNeedsAdjustmentForTasks(q as any, [T1, T2, T3.toUpperCase(), 'not-a-uuid']);
    expect([...flagged]).toEqual([T1]);
    // One Tasks read, one profiles read, one versions read (+ bodies once): never a query per Task.
    expect(q.calls.filter((s) => /FROM tasks t/.test(s))).toHaveLength(1);
    expect(q.calls.filter((s) => /FROM task_role_profiles/.test(s))).toHaveLength(1);
    expect(q.calls.length).toBeLessThanOrEqual(4);
  });

  it('a Task pinned behind (PIN_BEHIND only) is not flagged: the badge means runs are held', async () => {
    const q = db({ tasks: [taskRow(T1, SVC_A)], profiles: [workerProfile(T1, SVC_A, 'new', 1)] });
    expect([...(await executionDriftService.executionNeedsAdjustmentForTasks(q as any, [T1]))]).toEqual([]);
  });

  it('C2: the answer is a set of Task ids and nothing else - no role, class, address or label can ride it', async () => {
    const q = db({ tasks: [taskRow(T1, SVC_A)], profiles: [workerProfile(T1, SVC_A, 'old')] });
    const flagged = await executionDriftService.executionNeedsAdjustmentForTasks(q as any, [T1]);
    expect(flagged).toBeInstanceOf(Set);
    expect(JSON.stringify([...flagged])).toBe(JSON.stringify([T1]));
  });

  it('no ids, no query', async () => {
    const q = db({});
    expect((await executionDriftService.executionNeedsAdjustmentForTasks(q as any, [])).size).toBe(0);
    expect(q.calls).toHaveLength(0);
  });
});

describe('OL-2c Blueprint drafts: judgeBlueprintDocument', () => {
  const doc = {
    tasks: [
      { key: 'a', title: 'A', defaults: { model: 'old', executionProfile: { service: 'svc-a', options: {} } } },
      { key: 'b', title: 'B', roleProfiles: { verifier: { service: 'svc-b', model: 'old' }, shepherd: { service: '{{conn}}', model: 'old' } } },
      { key: 'c', title: 'C', roleProfiles: { verifier: { service: 'svc-b', model: 'new' } } },
    ],
  };
  const services = [{ id: SVC_A, slug: 'svc-a', name: 'Connector A' }, { id: SVC_B, slug: 'svc-b', name: 'Connector B' }];

  it('marks each drifted entry under its builder field, with labels for a reader of the Connector and no held value (C3)', async () => {
    const marks = await executionDriftService.judgeBlueprintDocument(db({ services }) as any, doc, { principalId: 'reader' } as any);
    expect(marks.map((m) => `${m.taskKey}:${m.role}`).sort()).toEqual(['a:implementer', 'b:shepherd', 'b:verifier']);
    const worker = marks.find((m) => m.taskKey === 'a')!;
    expect(worker).toEqual(expect.objectContaining({ field: 'defaults.executionProfile.service', classes: ['CHOICE_WITHDRAWN'], connectorName: 'Connector A', currentVersion: 2 }));
    expect(worker.items).toEqual([expect.objectContaining({ field: 'defaults.model', legacyLabel: 'Old model', retiredInVersion: 2 })]);
    expect(marks.find((m) => m.taskKey === 'b' && m.role === 'verifier')!.items![0].field).toBe('roleProfiles.verifier.model');
    expect(marks.find((m) => m.role === 'shepherd')).toEqual({ taskKey: 'b', role: 'shepherd', field: 'roleProfiles.shepherd.service', checkedAtSetup: true, classes: [], blocksAutoRun: false });
    expect(JSON.stringify(marks)).not.toContain('heldValue');
  });

  it('C2: a Connector the reader cannot read is not judged at all - no mark, class, id or name', async () => {
    const marks = await executionDriftService.judgeBlueprintDocument(db({ services }) as any, doc, { principalId: 'partial' } as any);
    expect(marks.map((m) => `${m.taskKey}:${m.role}`).sort()).toEqual(['b:shepherd', 'b:verifier']);
    const text = JSON.stringify(marks);
    for (const f of [SVC_A, 'Connector A', 'svc-a']) expect(text).not.toContain(f);
    const none = await executionDriftService.judgeBlueprintDocument(db({ services }) as any, doc, { principalId: 'stranger' } as any);
    expect(none).toEqual([{ taskKey: 'b', role: 'shepherd', field: 'roleProfiles.shepherd.service', checkedAtSetup: true, classes: [], blocksAutoRun: false }]);
  });

  it('field placement: unit inputs, options and parameters land under their own builder field; a value after = may hold dots', async () => {
    const V_UNITS = {
      options: [{ key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'a.b', label: 'Dotted' }], parameters: [{ key: 'depth', label: 'Depth', type: 'number' }] }],
      units: [{ unitRef: 'flow:x.y', kind: 'workflow', title: 'Flow', roles: ['verifier'], inputs: [{ key: 'env', label: 'Env', type: 'enum', values: [{ value: 'prod.eu', label: 'Prod EU' }] }] }],
    };
    const V_EMPTY = { options: [{ key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'z', label: 'Z' }] }], units: [{ unitRef: 'flow:x.y', kind: 'workflow', title: 'Flow', roles: ['verifier'], inputs: [] }] };
    const q = {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (/FROM services\s+WHERE kind = 'connector'/.test(sql)) return { rows: [{ id: SVC_B.replace('b0', 'c0'), slug: 'svc-c', name: 'C' }] };
        if (/service_descriptor_versions/.test(sql)) {
          return { rows: [
            { service_id: params[0][0], current_descriptor_version: 2, version: 1, created_at: '2026-12-01T00:00:00Z', retired_at: null, descriptor: V_UNITS },
            { service_id: params[0][0], current_descriptor_version: 2, version: 2, created_at: '2026-12-03T00:00:00Z', retired_at: null, descriptor: V_EMPTY },
          ] };
        }
        return { rows: [] };
      }),
    };
    const marks = await executionDriftService.judgeBlueprintDocument(q as any, {
      tasks: [{ key: 'u', title: 'U', roleProfiles: { verifier: { service: 'svc-c', unitRef: 'flow:x.y', unitInputs: { env: 'prod.eu' }, executionProfile: { service: 'svc-c', options: { mode: 'a.b' }, parameters: { mode: { depth: 3 } } } } } }],
    }, { principalId: 'reader' } as any);
    const fields = (marks[0].items ?? []).map((i) => i.field).sort();
    expect(fields).toEqual(expect.arrayContaining([
      'roleProfiles.verifier.executionProfile.options.mode',
      'roleProfiles.verifier.executionProfile.unitInputs.env',
    ]));
    for (const f of fields) expect(f.startsWith('roleProfiles.verifier.')).toBe(true);
  });

  it('V-199: concrete Connector skips {{...}} values while still judging concrete choices; >100 refs reports truncation metadata', async () => {
    const q = db({ services: [{ id: SVC_A, slug: 'svc-a', name: 'Connector A' }] });
    const concreteWithSubstitutedValue = {
      tasks: [
        {
          key: 'sub-val',
          title: 'SubVal',
          defaults: { model: '{{chosen_model}}', executionProfile: { service: 'svc-a', options: { tone: 'retired' } } },
        },
      ],
    };
    const q2 = {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (/FROM services\s+WHERE kind = 'connector'/.test(sql)) {
          return { rows: [{ id: SVC_A, slug: 'svc-a', name: 'Connector A' }] };
        }
        if (/service_descriptor_versions/.test(sql)) {
          return {
            rows: [
              { service_id: SVC_A, current_descriptor_version: 2, version: 1, created_at: '2026-12-01T00:00:00Z', retired_at: null, descriptor: { options: [{ key: 'tone', label: 'Tone', type: 'enum', values: [{ value: 'retired', label: 'Retired tone' }] }] } },
              { service_id: SVC_A, current_descriptor_version: 2, version: 2, created_at: '2026-12-03T00:00:00Z', retired_at: null, descriptor: { options: [{ key: 'tone', label: 'Tone', type: 'enum', values: [{ value: 'crisp', label: 'Crisp' }] }] } },
            ],
          };
        }
        return q.query(sql, params);
      }),
    };
    const subMarks = await executionDriftService.judgeBlueprintDocument(q2 as any, concreteWithSubstitutedValue, { principalId: 'reader' } as any);
    expect(subMarks).toHaveLength(1);
    expect(subMarks[0].checkedAtSetup).toBe(false);
    // This reader's v1 declares the enum value. A prior fixture using the
    // same service id has no tone option and must not determine this answer.
    expect(subMarks[0].classes).toEqual(['CHOICE_WITHDRAWN']);
    expect(subMarks[0].items?.map((i) => i.address)).toEqual(['option:tone=retired']);
    expect(subMarks[0].items?.[0]).not.toHaveProperty('heldValue');
    expect(JSON.stringify(subMarks)).not.toContain('chosen_model');

    // Same service and version numbers, different reader. Neither of this
    // reader's descriptors declares tone, so the value stays concealed.
    const undeclared = await executionDriftService.judgeBlueprintDocument(
      q as any, concreteWithSubstitutedValue, { principalId: 'reader' } as any);
    expect(undeclared).toHaveLength(1);
    expect(undeclared[0].classes).toEqual(['NEVER_OFFERED']);
    expect(undeclared[0].items?.map((i) => i.address)).toEqual(['option:tone']);
    expect(undeclared[0].items?.[0]).not.toHaveProperty('heldValue');
    expect(JSON.stringify(undeclared)).not.toMatch(/chosen_model|retired|Retired tone/);

    const manyTasks = Array.from({ length: 105 }, (_, i) => ({
      key: `t-${i}`,
      title: `Task ${i}`,
      defaults: { executionProfile: { service: `svc-cap-${i}`, options: {} } },
    }));
    const judged = await executionDriftService.judgeBlueprintDocumentWithMeta(db({ services: [] }) as any, { tasks: manyTasks }, { principalId: 'reader' } as any);
    expect(judged.truncated).toBe(true);
    expect(judged.evaluatedRefCount).toBe(100);
    expect(judged.totalRefCount).toBe(105);
    expect(judged.cap).toBe(100);
    expect(Array.isArray(judged.marks)).toBe(true);
  });

  it('V-199: BlueprintRegistryService.save passes validated document (not raw input) and truncation metadata identically to get', async () => {
    const { pool } = require('../db/connection');
    const { blueprintRegistry } = require('../routes/blueprints');
    const spy = jest.spyOn(executionDriftService, 'judgeBlueprintDocumentWithMeta').mockResolvedValueOnce({
      marks: [],
      truncated: true,
      evaluatedRefCount: 100,
      totalRefCount: 104,
      cap: 100,
    });
    const fakeClient = {
      query: jest.fn(async (sql: string) => {
        if (/SELECT COALESCE\(MAX\(version\),0\)\+1/.test(sql)) return { rows: [{ version: 1 }] };
        if (/INSERT INTO blueprints/.test(sql)) return { rows: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', key: 'v199-save-test', owner_principal_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }] };
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const connectSpy = jest.spyOn(pool, 'connect').mockResolvedValueOnce(fakeClient as any);
    try {
      const rawInput = {
        schemaVersion: 'rh.blueprint/1.0',
        blueprint: {
          key: 'v199-save-test',
          version: 1,
          name: 'V199 Test',
          summary: 'Summary',
          description: 'Desc',
          tags: [],
          provenance: 'imported',
        },
        target: { mode: 'new-project', project: { name: 'New P' } },
        parameters: [],
        references: [],
        phases: [{ key: 'build', name: 'Build' }],
        tasks: [{ key: 't1', title: 'Task 1', phase: 'build', status: 'todo', priority: 'normal', roles: {} }],
        humanGates: [],
        reports: [],
        dependencies: [],
      };
      const saved = await blueprintRegistry.save(
        { actor: { authenticated: true, principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', role: 'admin', scopes: ['blueprints:write'] } as any, audit: { handle: 'paulina', authMethod: 'session' } as any, rootSession: false },
        rawInput,
      );
      expect(spy).toHaveBeenCalledTimes(1);
      const judgedDoc = spy.mock.calls[0][1] as any;
      expect(judgedDoc).not.toBe(rawInput);
      expect(judgedDoc.blueprint.provenance).toBe('agent-drafted');
      expect(saved.needsAdjustmentTruncated).toBe(true);
      expect(saved.needsAdjustmentRefCap).toBe(100);
      expect(saved.needsAdjustmentWarning).toContain('100 of 104');
    } finally {
      spy.mockRestore();
      connectSpy.mockRestore();
    }
  });
});

// Exercise the real versionsFor and classifier through their public list read.
// Pool identity is real. Only SQL results are scripted.
describe('immutable descriptor bodies during adjustment reads', () => {
  function source(secondVersion = V2, longHistory = false) {
    const histories = new Map([
      [SVC_A, [V1, secondVersion]],
      [SVC_B, longHistory ? [V1, ...Array(1023).fill(V2)] : [V1, V2]],
    ]);
    const bodyReads: number[] = [];
    const state = { omitCurrent: false };
    const query = jest.fn(async (sql: string, [ids, versions]: [string[], number[]?]) => {
      const tasks = [taskRow(T1, SVC_A), taskRow(T2, SVC_B)].filter((row) => ids.includes(row.task_id));
      if (sql.includes('FROM tasks t')) return { rows: tasks };
      if (sql.includes('FROM task_role_profiles')) return {
        rows: tasks.map((row) => workerProfile(row.task_id, row.execution_service_id!, 'old')),
      };
      if (!sql.includes('service_descriptor_versions')) throw new Error('unexpected descriptor query');
      const bodies = sql.includes('version, descriptor');
      const rows = [...new Set(ids)].flatMap((sid) => {
        const history = histories.get(sid)!;
        return history.map((descriptor, i) => ({
          service_id: sid, version: i + 1, current_descriptor_version: history.length,
          ...(bodies ? { descriptor } : {}),
        }));
      }).filter((row) => !bodies || !versions ||
        ids.some((id, i) => id === row.service_id && versions[i] === row.version));
      if (bodies) bodyReads.push(rows.length);
      return { rows: bodies && state.omitCurrent ? rows.filter((row) => row.version !== 2) : rows };
    });
    const pool = Object.assign(new Pool(), { query });
    const flagged = async (ids: string[], db: Pick<Pool, 'query'> = pool) =>
      [...await executionDriftService.executionNeedsAdjustmentForTasks(db, ids)];
    return { pool, bodyReads, state, flagged };
  }

  it('isolates equal service/version pairs in two pools and reuses each committed body on a warm poll', async () => {
    const offered = source(V1);
    const withdrawn = source(V2);
    for (let i = 0; i < 2; i++) {
      expect(await offered.flagged([T1])).toEqual([]);
      expect(await withdrawn.flagged([T1])).toEqual([T1]);
    }
    expect(offered.bodyReads).toEqual([2]);
    expect(withdrawn.bodyReads).toEqual([2]);
  });

  it('a missing current body stays absent for that call, without falling back to another reader or caching a miss', async () => {
    const { state, bodyReads, flagged, pool } = source();
    state.omitCurrent = true;
    expect(await flagged([T1])).toEqual([]);
    state.omitCurrent = false;
    expect(await flagged([T1])).toEqual([T1]);
    expect(await flagged([T1])).toEqual([T1]);
    expect(bodyReads).toEqual([2, 1]);
    state.omitCurrent = true;
    expect(await flagged([T1], { query: pool.query })).toEqual([]);
    expect(await flagged([T1])).toEqual([T1]);
  });

  it.each([false, true])('retains early current bodies across 1,026 versions, partial hit = %s', async (warm) => {
    const { bodyReads, flagged } = source(V2, true);
    if (warm) expect(await flagged([T1])).toEqual([T1]);
    expect(await flagged([T1, T2])).toEqual([T1, T2]);
    expect(await flagged([T1, T2])).toEqual([T1, T2]);
    // A bounded 1,024-entry pool map needs two fresh bodies on the next pass.
    expect(bodyReads).toEqual(warm ? [2, 1024, 2] : [1026, 2]);
  });
});
