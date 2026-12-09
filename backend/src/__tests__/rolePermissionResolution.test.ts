import {
  resolveRolePermissionEntry,
  rolePermissionService,
  type RolePermissionWarrantSummary,
  type WarrantCallerContext,
} from '../services/RolePermissionService';
import { credentialLifecycleService } from '../services/CredentialLifecycleService';

const TASK_1 = '11111111-1111-4111-8111-111111111111';
const TASK_2 = '22222222-2222-4222-8222-222222222222';
const PHASE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const IMPL_PID = '33333333-3333-4333-8333-333333333333';
const IMPL_PARENT_ACCT = '44444444-4444-4444-8444-444444444444';
const SHEP_PID = '55555555-5555-4555-8555-555555555555';
const VER_PID = '66666666-6666-4666-8666-666666666666';

const W_1 = '77777777-7777-4777-8777-777777777771';
const W_2 = '77777777-7777-4777-8777-777777777772';
const W_3 = '77777777-7777-4777-8777-777777777773';
const W_4 = '77777777-7777-4777-8777-777777777774';

function makeWarrant(
  id: string,
  name: string,
  holderPrincipalId: string,
  expiresAt: string | null = '2030-01-01T00:00:00.000Z',
): RolePermissionWarrantSummary & { holderPrincipalId: string } {
  return {
    id,
    name,
    status: 'active',
    expiresAt,
    holderPrincipalId,
  };
}

describe('RolePermissionService — resolveRolePermissionEntry (v3.8 §8.3 & §18 row 17)', () => {
  test('0 covering warrants resolves role-specific state for visible callers and { mode: auto } only for concealed readers', async () => {
    const seeAll = async () => true;
    const seeNone = async () => false;

    expect(await resolveRolePermissionEntry({
      role: 'implementer',
      connectorPrincipalId: IMPL_PID,
      connectorActive: true,
      candidates: [],
      canSeeHolder: seeAll,
    })).toEqual({ mode: 'auto', state: 'will ask for approval' });

    expect(await resolveRolePermissionEntry({
      role: 'shepherd',
      connectorPrincipalId: SHEP_PID,
      connectorActive: true,
      candidates: [],
      canSeeHolder: seeAll,
    })).toEqual({ mode: 'auto', state: 'cannot run: no Warrant covers this Task' });

    expect(await resolveRolePermissionEntry({
      role: 'verifier',
      connectorPrincipalId: VER_PID,
      connectorActive: true,
      candidates: [],
      canSeeHolder: seeAll,
    })).toEqual({ mode: 'auto', state: 'cannot run: no Warrant covers this Task' });

    for (const role of ['implementer', 'shepherd', 'verifier'] as const) {
      const hidden = await resolveRolePermissionEntry({
        role,
        connectorPrincipalId: IMPL_PID,
        connectorActive: true,
        candidates: [],
        canSeeHolder: seeNone,
      });
      expect(hidden).toEqual({ mode: 'auto' });
      expect(Object.keys(hidden)).toEqual(['mode']);
    }
  });

  test('1 covering warrant returns under a Warrant + summary for visible caller and strips both state and identity for concealed caller', async () => {
    const w = makeWarrant(W_1, 'Worker Warrant', IMPL_PID);
    const visible = await resolveRolePermissionEntry({
      role: 'implementer',
      connectorPrincipalId: IMPL_PID,
      connectorActive: true,
      candidates: [w],
      canSeeHolder: async (hid) => hid === IMPL_PID,
    });
    expect(visible).toEqual({
      mode: 'auto',
      state: 'under a Warrant',
      warrant: {
        id: W_1,
        name: 'Worker Warrant',
        status: 'active',
        expiresAt: '2030-01-01T00:00:00.000Z',
      },
    });

    const hidden = await resolveRolePermissionEntry({
      role: 'implementer',
      connectorPrincipalId: IMPL_PID,
      connectorActive: true,
      candidates: [w],
      canSeeHolder: async () => false,
    });
    expect(hidden).toEqual({ mode: 'auto' });
  });

  test('2+ covering warrants return two Warrants cover this Task: pick one when all visible, and strip when any holder is concealed', async () => {
    const w1 = makeWarrant(W_1, 'Own Warrant', IMPL_PID);
    const w2 = makeWarrant(W_2, 'Account Warrant', IMPL_PARENT_ACCT);

    const allVisible = await resolveRolePermissionEntry({
      role: 'implementer',
      connectorPrincipalId: IMPL_PID,
      connectorActive: true,
      candidates: [w1, w2],
      canSeeHolder: async () => true,
    });
    expect(allVisible).toEqual({
      mode: 'auto',
      state: 'two Warrants cover this Task: pick one',
      candidateCount: 2,
      warrants: [
        { id: W_1, name: 'Own Warrant', status: 'active', expiresAt: '2030-01-01T00:00:00.000Z' },
        { id: W_2, name: 'Account Warrant', status: 'active', expiresAt: '2030-01-01T00:00:00.000Z' },
      ],
    });

    const partialHidden = await resolveRolePermissionEntry({
      role: 'implementer',
      connectorPrincipalId: IMPL_PID,
      connectorActive: true,
      candidates: [w1, w2],
      canSeeHolder: async (hid) => hid === IMPL_PID,
    });
    expect(partialHidden).toEqual({ mode: 'auto' });
  });

  test('inactive connector ignores candidate warrants and falls back to 0-warrant state', async () => {
    const w = makeWarrant(W_1, 'Warrant', VER_PID);
    const entry = await resolveRolePermissionEntry({
      role: 'verifier',
      connectorPrincipalId: VER_PID,
      connectorActive: false,
      candidates: [w],
      canSeeHolder: async () => true,
    });
    expect(entry).toEqual({ mode: 'auto', state: 'cannot run: no Warrant covers this Task' });
  });
});

describe('RolePermissionService — resolveForTasks filtering, role strictness, and batching', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('enforces role-specific holder/scope rules, anchor matching, verification_none omission, and O(1) query batching', async () => {
    const queries: string[] = [];
    const mockQueryable = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('FROM tasks t')) {
          return {
            rows: [
              {
                task_id: TASK_1,
                phase_id: PHASE_1,
                project_id: PROJECT_1,
                verification_none: false,
                impl_principal_id: IMPL_PID,
                impl_status: 'active',
                impl_parent_id: IMPL_PARENT_ACCT,
                impl_parent_kind: 'service',
                impl_parent_parent_id: null,
                shep_principal_id: SHEP_PID,
                shep_status: 'active',
                ver_principal_id: VER_PID,
                ver_status: 'active',
              },
              {
                // Task 2: human/no connectors + verification_none
                task_id: TASK_2,
                phase_id: null,
                project_id: PROJECT_1,
                verification_none: true,
                impl_principal_id: null,
                impl_status: null,
                impl_parent_id: null,
                impl_parent_kind: null,
                impl_parent_parent_id: null,
                shep_principal_id: null,
                shep_status: null,
                ver_principal_id: null,
                ver_status: null,
              },
            ],
          };
        }
        if (sql.includes('FROM warrants w')) {
          return {
            rows: [
              // Implementer: parent account warrant covering TASK_1 via project
              {
                id: W_1,
                name: 'Parent Project Warrant',
                status: 'active',
                expires_at: null,
                created_at: '2026-12-01T00:00:00.000Z',
                holder_principal_id: IMPL_PARENT_ACCT,
                allows_shepherd: true,
                allows_verifier: true,
              },
              // Shepherd: own warrant covering PHASE_1 WITHOUT tasks:shepherd scope -> ignored!
              {
                id: W_2,
                name: 'Shepherd Missing Scope',
                status: 'active',
                expires_at: null,
                created_at: '2026-12-01T01:00:00.000Z',
                holder_principal_id: SHEP_PID,
                allows_shepherd: false,
                allows_verifier: true,
              },
              // Verifier: own warrant covering OTHER_ID (non-matching anchor) -> ignored
              {
                id: W_3,
                name: 'Verifier Other Task',
                status: 'active',
                expires_at: null,
                created_at: '2026-12-01T02:00:00.000Z',
                holder_principal_id: VER_PID,
                allows_shepherd: false,
                allows_verifier: true,
              },
              // Verifier: own warrant covering TASK_1 via task anchor WITH allows_verifier -> matches!
              {
                id: W_4,
                name: 'Verifier Live Task Warrant',
                status: 'active',
                expires_at: null,
                created_at: '2026-12-01T03:00:00.000Z',
                holder_principal_id: VER_PID,
                allows_shepherd: false,
                allows_verifier: true,
              },
            ],
          };
        }
        if (sql.includes('FROM warrant_anchors')) {
          return {
            rows: [
              { warrant_id: W_1, anchor_type: 'project', anchor_id: PROJECT_1 },
              { warrant_id: W_2, anchor_type: 'phase', anchor_id: PHASE_1 },
              { warrant_id: W_3, anchor_type: 'task', anchor_id: OTHER_ID },
              { warrant_id: W_4, anchor_type: 'task', anchor_id: TASK_1 },
            ],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const visSpy = jest.spyOn(credentialLifecycleService, 'warrantVisibleToCaller')
      .mockImplementation(async (caller, holderId) => {
        if (caller.isRoot) return true;
        return caller.principalKind === 'service' && !caller.legacyIdentity && caller.principalId === holderId;
      });

    const rootCaller: WarrantCallerContext = { principalId: '00000000-0000-4000-8000-000000000001', authMethod: 'session', isRoot: true };
    const rootMap = await rolePermissionService.resolveForTasks(mockQueryable, [TASK_1, TASK_2], rootCaller);

    // Bounded O(1) queries (3 queries total for 2 tasks)
    expect(queries).toHaveLength(3);
    expect(rootMap.get(TASK_1)).toEqual({
      implementer: {
        mode: 'auto',
        state: 'under a Warrant',
        warrant: { id: W_1, name: 'Parent Project Warrant', status: 'active', expiresAt: null },
      },
      shepherd: {
        mode: 'auto',
        state: 'cannot run: no Warrant covers this Task',
      },
      verifier: {
        mode: 'auto',
        state: 'under a Warrant',
        warrant: { id: W_4, name: 'Verifier Live Task Warrant', status: 'active', expiresAt: null },
      },
    });
    expect(rootMap.get(TASK_2)).toEqual({});

    // Foreign Connector sees ONLY { mode: 'auto' } across every role
    const foreignConnector: WarrantCallerContext = {
      principalId: '99999999-9999-4999-8999-999999999999',
      principalKind: 'service',
      legacyIdentity: false,
      authMethod: 'principal_api_key',
      isRoot: false,
    };
    const foreignMap = await rolePermissionService.resolveForTasks(mockQueryable, [TASK_1], foreignConnector);
    expect(foreignMap.get(TASK_1)).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: { mode: 'auto' },
    });

    // Holding Verifier Connector sees its own Warrant & state, and only { mode: 'auto' } for other roles
    const verifierCaller: WarrantCallerContext = {
      principalId: VER_PID,
      principalKind: 'service',
      legacyIdentity: false,
      authMethod: 'principal_api_key',
      isRoot: false,
    };
    const verifierMap = await rolePermissionService.resolveForTasks(mockQueryable, [TASK_1], verifierCaller);
    expect(verifierMap.get(TASK_1)).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: {
        mode: 'auto',
        state: 'under a Warrant',
        warrant: { id: W_4, name: 'Verifier Live Task Warrant', status: 'active', expiresAt: null },
      },
    });

    expect(visSpy).toHaveBeenCalled();
  });
});
