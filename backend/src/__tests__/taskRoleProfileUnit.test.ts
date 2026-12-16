import { ProfileValidationError, validateConnectorProfile } from '../utils/executionProfile';
import { toolRegistryService, ToolRegistryError } from '../services/ToolRegistryService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { taskRoleProfileService, validateRoleProfileInput } from '../services/TaskRoleProfileService';

jest.mock('../utils/executionProfile', () => {
  const actual = jest.requireActual('../utils/executionProfile');
  return {
    ...actual,
    validateConnectorProfile: jest.fn(),
  };
});

jest.mock('../services/ToolRegistryService', () => {
  const actual = jest.requireActual('../services/ToolRegistryService');
  return {
    ...actual,
    toolRegistryService: {
      ...actual.toolRegistryService,
      assertConnectorRunnable: jest.fn(),
    },
  };
});

jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizedIds: jest.fn(async (_a: unknown, _t: unknown, ids: string[]) => new Set(ids)),
  },
}));

describe('TaskRoleProfileService field mapping and inherited unit_ref re-check (db740cd6)', () => {
  const mockValidate = validateConnectorProfile as jest.MockedFunction<typeof validateConnectorProfile>;
  const mockRunnable = toolRegistryService.assertConnectorRunnable as jest.MockedFunction<typeof toolRegistryService.assertConnectorRunnable>;

  beforeEach(() => {
    jest.clearAllMocks();
    (authorizationRepository.authorizedIds as jest.Mock).mockImplementation(async (_a: unknown, _t: unknown, ids: string[]) => new Set(ids));
  });

  test.each([
    ['executionProfile', 'roleProfiles.verifier', 'executionProfile must be an object', 'roleProfiles.verifier must be an object'],
    ['executionProfile.serviceId', 'roleProfiles.verifier.serviceId', 'executionProfile.serviceId names no registered Service', 'roleProfiles.verifier.serviceId names no registered Service'],
    ['executionProfile.descriptorVersion', 'roleProfiles.verifier.descriptorVersion', 'executionProfile.descriptorVersion is retired', 'roleProfiles.verifier.descriptorVersion is retired'],
    ['executionProfile.options', 'roleProfiles.shepherd.options', 'executionProfile.options contains unknown field', 'roleProfiles.shepherd.options contains unknown field'],
    ['executionProfile.parameters.cmd', 'roleProfiles.implementer.parameters.cmd', 'executionProfile.parameters.cmd is invalid', 'roleProfiles.implementer.parameters.cmd is invalid'],
  ])('remaps %s to %s on validateRoleProfileInput refusal', async (rawField, expectedField, rawMsg, expectedMsg) => {
    const role = expectedField.split('.')[1] as 'implementer' | 'shepherd' | 'verifier';
    const prefix = `roleProfiles.${role}`;
    mockValidate.mockRejectedValueOnce(new ProfileValidationError(422, 'PROFILE_INVALID', rawMsg, rawField));

    const actor = { principalId: 'u1', handle: 'alice', role: 'user', scopes: ['services:invoke'], authenticated: true } as any;
    // ad038133 B5 (design C4): the switch is read in the caller's transaction; the row is OFF.
    const client = { query: jest.fn(async () => ({ rows: [{ execution_choices_enforced: false }] })) } as any;
    let caught: unknown;
    try {
      await validateRoleProfileInput(client, role, { serviceId: 'svc-1' }, actor, prefix);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProfileValidationError);
    expect((caught as ProfileValidationError).field).toBe(expectedField);
    expect((caught as ProfileValidationError).message).toBe(expectedMsg);
  });

  it('applyInheritedTaskRoleDefaults drops unrunnable unit_ref with DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE warning instead of failing creation', async () => {
    const inserts: unknown[][] = [];
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM scope_default_role_profiles')) {
          return {
            rows: [
              {
                role: 'shepherd',
                service_id: 'svc-1',
                descriptor_version: 2,
                unit_ref: 'build',
                options: { cmd: 'echo' },
                parameters: {},
                model: 'gpt-5',
                effort: 'high',
                personality_id: null,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO task_role_profiles')) {
          inserts.push(params ?? []);
        }
        return { rows: [] };
      }),
    } as any;

    mockRunnable.mockRejectedValueOnce(new ToolRegistryError(403, 'CONNECTOR_TOOL_DISABLED', 'disabled'));
    const warnings: Array<{ code: string }> = [];
    const actor = { principalId: 'u1', handle: 'alice', role: 'user', scopes: ['services:invoke'], authenticated: true } as any;

    await taskRoleProfileService.applyInheritedTaskRoleDefaults(
      client, 'task-1', 'proj-1', null, ['shepherd'], 'u1', { actor, warnings },
    );

    expect(mockRunnable).toHaveBeenCalledWith(client, actor, 'svc-1', 'build');
    expect(inserts).toHaveLength(1);
    expect(inserts[0][2]).toBe('svc-1');
    expect(inserts[0][3]).toBe(2);
    expect(inserts[0][4]).toBeNull();
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE',
        role: 'shepherd',
        source: 'inherited-project',
        unitRef: 'build',
        reasonCode: 'CONNECTOR_TOOL_DISABLED',
      }),
    ]);
  });

  it('applyInheritedTaskRoleDefaults drops unit_ref when pinned descriptor version is retired or omits the unit', async () => {
    const inserts: unknown[][] = [];
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM scope_default_role_profiles')) {
          return {
            rows: [
              {
                role: 'shepherd',
                service_id: 'svc-1',
                descriptor_version: 1,
                unit_ref: 'build',
                options: {},
                parameters: {},
                model: null,
                effort: null,
                personality_id: null,
              },
            ],
          };
        }
        if (sql.includes('FROM service_descriptor_versions')) {
          // Card e8abb985 OL-1 (repaired by name): the fake answers the columns
          // the SQL selects, as PostgreSQL would. The Connector itself is
          // published (`services.status`); only the pinned VERSION is retired
          // (`retired_at`). A check that reads `s.status` again sees 'published',
          // keeps the unit, and this test fails (the mutation proof).
          const row: Record<string, unknown> = { descriptor: { units: [{ unitRef: 'build', roles: ['shepherd'] }] } };
          if (/\bretired_at\b/.test(sql)) row.retired_at = '2026-12-01T00:00:00.000Z';
          if (/\bs\.status\b/.test(sql)) row.status = 'published';
          return { rows: [row] };
        }
        if (sql.includes('INSERT INTO task_role_profiles')) {
          inserts.push(params ?? []);
        }
        return { rows: [] };
      }),
    } as any;

    mockRunnable.mockResolvedValueOnce(undefined);
    const warnings: Array<{ code: string }> = [];

    await taskRoleProfileService.applyInheritedTaskRoleDefaults(
      client, 'task-2', 'proj-1', null, ['shepherd'], 'u1', { warnings },
    );

    expect(inserts).toHaveLength(1);
    expect(inserts[0][4]).toBeNull();
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE',
        reasonCode: 'PROFILE_DESCRIPTOR_RETIRED',
      }),
    ]);
  });

  it('X0: validateRoleProfileInput records presentFields and upsertTaskRoleProfile merges by named fields with exact Task projection', async () => {
    const actor = { principalId: 'u1', handle: 'alice', role: 'user', scopes: ['services:invoke'], authenticated: true } as any;
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params: params ?? [] });
        if (sql.includes('SELECT trp.*') && sql.includes('FROM task_role_profiles')) {
          return {
            rows: [
              {
                task_id: 'task-1',
                role: 'implementer',
                service_id: 'svc-1',
                connector_principal_id: 'p-conn-1',
                descriptor_version: 2,
                unit_ref: 'build',
                options: { flag: true },
                parameters: { flag: { k: 'v' } },
                model: 'old-model',
                effort: 'high',
                personality_id: '11111111-1111-4111-8111-111111111111',
                set_by_principal_id: 'u1',
                revision: 'rev-1',
                updated_at: '2026-12-04T00:00:00.000Z',
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO task_role_profiles')) {
          return {
            rows: [
              {
                task_id: 'task-1',
                role: 'implementer',
                service_id: params?.[2] ?? null,
                connector_principal_id: 'p-conn-1',
                descriptor_version: params?.[3] ?? null,
                unit_ref: params?.[4] ?? null,
                options: JSON.parse(String(params?.[5] ?? '{}')),
                parameters: JSON.parse(String(params?.[6] ?? '{}')),
                model: params?.[7] ?? null,
                effort: params?.[8] ?? null,
                personality_id: params?.[9] ?? null,
                set_by_principal_id: 'u1',
                revision: 'rev-2',
                updated_at: '2026-12-04T00:00:01.000Z',
              },
            ],
          };
        }
        return { rows: [] };
      }),
    } as any;

    // 1. Update only `effort: null` (absent fields keep stored values; only thinking_budget projected onto tasks)
    const clearEffort = await validateRoleProfileInput(client, 'implementer', { effort: null }, actor);
    expect([...(clearEffort.presentFields ?? [])]).toEqual(['effort']);
    const saved = await taskRoleProfileService.upsertTaskRoleProfile(client, 'task-1', clearEffort, 'u1', {
      skipPersonalityConsentHook: true,
    });
    expect(saved.serviceId).toBe('svc-1');
    expect(saved.descriptorVersion).toBe(2);
    expect(saved.unitRef).toBe('build');
    expect(saved.options).toEqual({ flag: true });
    expect(saved.model).toBe('old-model');
    expect(saved.effort).toBeNull();
    expect(saved.personalityId).toBe('11111111-1111-4111-8111-111111111111');

    const taskUpdates = queries.filter((q) => q.sql.startsWith('UPDATE tasks SET'));
    expect(taskUpdates).toHaveLength(1);
    expect(taskUpdates[0].params).toEqual([
      'task-1',
      false,
      'old-model',
      true,
      null,
      false,
      '11111111-1111-4111-8111-111111111111',
    ]);
  });

  it('X0: syncImplementerFromTaskFields clears unit_ref and Connector fields on unassign while preserving model/effort/personality', async () => {
    const upserts: unknown[][] = [];
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('SELECT * FROM task_role_profiles')) {
          return {
            rows: [
              {
                task_id: 'task-2',
                role: 'implementer',
                service_id: 'svc-1',
                descriptor_version: 3,
                unit_ref: 'build',
                options: { a: 1 },
                parameters: { a: { b: 2 } },
                model: 'kept-model',
                effort: 'medium',
                personality_id: '22222222-2222-4222-8222-222222222222',
                set_by_principal_id: 'u1',
                revision: 'rev-1',
                updated_at: '2026-12-04T00:00:00.000Z',
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO task_role_profiles')) {
          upserts.push(params ?? []);
        }
        return { rows: [] };
      }),
    } as any;

    await taskRoleProfileService.syncImplementerFromTaskFields(client, 'task-2', {
      serviceId: null,
      descriptorVersion: null,
      unitRef: null,
      options: {},
      parameters: null,
      actorPrincipalId: 'u1',
    });

    expect(upserts).toHaveLength(1);
    expect(upserts[0].slice(1, 10)).toEqual([
      null,
      null,
      null,
      '{}',
      '{}',
      'kept-model',
      'medium',
      '22222222-2222-4222-8222-222222222222',
      'u1',
    ]);
  });

  it('RELAYHAL-87: human owner may name their own Connector in roleProfiles without a separate service:invoke grant, while non-owners stay refused', async () => {
    const ownerId = '11111111-1111-4111-8111-111111111111';
    const otherOwnerId = '22222222-2222-4222-8222-222222222222';
    const ownServiceId = '33333333-3333-4333-8333-333333333333';
    const otherServiceId = '44444444-4444-4444-8444-444444444444';
    const ownConnPid = '55555555-5555-4555-8555-555555555555';
    const otherConnPid = '66666666-6666-4666-8666-666666666666';

    (authorizationRepository.authorizedIds as jest.Mock).mockResolvedValue(new Set());
    mockValidate.mockImplementation(async (input: any) => ({
      serviceId: input.serviceId,
      descriptorVersion: 1,
      options: {},
    }));

    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('execution_choices_settings')) {
          return { rows: [{ execution_choices_enforced: false }] };
        }
        if (sql.includes('FROM services') && params?.[0] === ownServiceId) {
          return { rows: [{ id: ownServiceId, slug: 'mujmok', name: 'MujMak', kind: 'connector', status: 'published', selectability: 'personal', principal_id: ownConnPid }] };
        }
        if (sql.includes('FROM services') && params?.[0] === otherServiceId) {
          return { rows: [{ id: otherServiceId, slug: 'other', name: 'Other', kind: 'connector', status: 'shared', selectability: 'shared', principal_id: otherConnPid }] };
        }
        if (sql.includes('WITH RECURSIVE up')) {
          const pid = params?.[0];
          if (pid === ownConnPid || pid === ownerId) return { rows: [{ id: ownerId, kind: 'human' }] };
          if (pid === otherConnPid || pid === otherOwnerId) return { rows: [{ id: otherOwnerId, kind: 'human' }] };
        }
        return { rows: [] };
      }),
    } as any;

    const ownerActor = { principalId: ownerId, handle: 'dithus', role: 'user', scopes: ['tasks:write', 'services:invoke'], authenticated: true } as any;

    const shep = await validateRoleProfileInput(client, 'shepherd', { serviceId: ownServiceId }, ownerActor, 'roleProfiles.shepherd');
    expect(shep.serviceId).toBe(ownServiceId);
    const ver = await validateRoleProfileInput(client, 'verifier', { serviceId: ownServiceId }, ownerActor, 'roleProfiles.verifier');
    expect(ver.serviceId).toBe(ownServiceId);

    await expect(
      validateRoleProfileInput(client, 'verifier', { serviceId: otherServiceId }, ownerActor, 'roleProfiles.verifier'),
    ).rejects.toMatchObject({ status: 403, code: 'SERVICE_INVOKE_REQUIRED' });

    const narrowedDelegatedActor = {
      principalId: ownConnPid,
      handle: 'mujmok',
      role: 'user',
      scopes: ['tasks:write', 'services:invoke'],
      authenticated: true,
      delegation: { links: [{ principalId: ownConnPid, parentPrincipalId: ownerId, kind: 'service', ownExpression: { scopes: 'parent', objects: [{ resourceType: 'task', selectorForm: 'all-of-type', verbs: ['read'] }] } }] },
    } as any;
    await expect(
      validateRoleProfileInput(client, 'shepherd', { serviceId: ownServiceId }, narrowedDelegatedActor, 'roleProfiles.shepherd'),
    ).rejects.toMatchObject({ status: 403, code: 'SERVICE_INVOKE_REQUIRED' });
  });
});
