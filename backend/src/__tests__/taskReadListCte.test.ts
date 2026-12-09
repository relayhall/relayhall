import { AuthorizationActor, authorizationService, AuthorizationSqlResource } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { TaskManagerDB } from '../services/TaskManagerDB';

const mockQuery = jest.fn();

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: any[]) => mockQuery(...args),
    connect: jest.fn(async () => ({
      query: (...args: any[]) => mockQuery(...args),
      release: jest.fn(),
    })),
  },
}));

const TASK_SQL_RESOURCE: AuthorizationSqlResource = {
  type: 'task',
  id: 't.id',
  owner: 't.owner_principal_id',
  claimant: 't.owner_principal_id',
  intendedAssignee: 't.intended_assignee_principal_id',
  directAccountOwner: 't.account_owner_principal_id',
  accountOwner: 'COALESCE(t.account_owner_principal_id, p.owner_principal_id)',
  projectOwner: 'p.owner_principal_id',
  shepherd: 't.shepherd_principal_id',
  verifier: 't.verifier_principal_id',
  creator: 't.creator_principal_id',
  visibility: 't.visibility',
  project: 't.project_id',
  phase: 't.phase_id',
  taskRestrictedAccess: 'COALESCE(t.restricted_access, FALSE)',
  restrictedAccess: '(COALESCE(t.restricted_access, FALSE) OR COALESCE(ph.restricted_access, FALSE))',
  inheritedVisibility: 'p.visibility',
  inheritanceAnchor: "p.id IS NOT NULL AND p.status != 'archived'",
  verificationNone: "(t.verification_mode IS NULL OR t.verification_mode = 'none')",
  assignedClaimPrincipal: 't.intended_assignee_principal_id',
};

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const CONNECTOR_ID = '00000000-0000-4000-8000-000000000002';
const AGENT_ID = '00000000-0000-4000-8000-000000000003';
const BOUND_TASK_ID = '00000000-0000-4000-8000-000000000010';
const PROJECT_ID = '00000000-0000-4000-8000-000000000020';

function humanActor(overrides: Partial<AuthorizationActor> = {}): AuthorizationActor {
  return {
    principalId: ACCOUNT_ID,
    handle: 'human-user',
    role: 'user',
    scopes: null,
    authenticated: true,
    ...overrides,
  };
}

describe('taskReadListWithCtes & TaskManagerDB.renderTaskScope', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('short-circuits cleanly for unauthenticated, root, and non-delegated admin callers without CTEs', () => {
    const unauth = authorizationService.taskReadListWithCtes(
      { principalId: null, handle: 'anon', role: 'user', scopes: null, authenticated: false },
      TASK_SQL_RESOURCE,
      1,
    );
    expect(unauth).toEqual({ ctes: [], from: 'tasks t', sql: 'FALSE', params: [] });

    const root = authorizationService.taskReadListWithCtes(humanActor({ scopes: ['root'] }), TASK_SQL_RESOURCE, 1);
    expect(root).toEqual({ ctes: [], from: 'tasks t', sql: 'TRUE', params: [] });

    const admin = authorizationService.taskReadListWithCtes(humanActor({ role: 'admin' }), TASK_SQL_RESOURCE, 1);
    expect(admin).toEqual({ ctes: [], from: 'tasks t', sql: 'TRUE', params: [] });
  });

  it('builds MATERIALIZED CTEs without unjoined p.* or ph.* references for regular Account callers', () => {
    const decision = authorizationService.taskReadListWithCtes(humanActor(), TASK_SQL_RESOURCE, 3);
    expect(decision.from).toBe('tasks t');
    expect(decision.ctes.length).toBeGreaterThanOrEqual(10);
    for (const cte of decision.ctes) {
      expect(cte).toContain(' AS MATERIALIZED (');
    }
    expect(decision.sql).not.toMatch(/\bp\./);
    expect(decision.sql).not.toMatch(/\bph\./);
    expect(decision.sql).not.toContain('p.owner_principal_id');
    expect(decision.sql).toContain('_tr_unrestricted_projects');
    expect(decision.sql).toContain('_tr_restricted_phases');
    expect(decision.sql).toContain('_tr_direct_task_ids');
    expect(decision.sql).not.toContain('$1');
    expect(decision.sql).not.toContain('$2');
    const maxPlaceholder = Math.max(
      ...[...`${decision.ctes.join('\n')}\n${decision.sql}`.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    expect(maxPlaceholder).toBe(2 + decision.params.length);
  });

  it('wires parented connector caps, bound agents, and syntheticOboLink project filters', () => {
    const connector: AuthorizationActor = {
      principalId: CONNECTOR_ID,
      handle: 'conn-exact',
      role: 'agent',
      scopes: null,
      authenticated: true,
      delegation: {
        links: [
          {
            principalId: CONNECTOR_ID,
            parentPrincipalId: ACCOUNT_ID,
            role: 'service',
            kind: 'service',
            boundTaskId: null,
            legacyIdentity: false,
            ownExpression: {
              scopes: 'parent',
              objects: [
                { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: [PROJECT_ID], verbs: ['read'] },
              ],
            },
          },
          {
            principalId: ACCOUNT_ID,
            parentPrincipalId: null,
            role: 'user',
            kind: 'human',
            boundTaskId: null,
            legacyIdentity: false,
            ownExpression: { scopes: 'parent', objects: 'parent' },
          },
        ],
      },
    };
    const connRes = authorizationService.taskReadListWithCtes(connector, TASK_SQL_RESOURCE, 1);
    expect(connRes.ctes.length).toBeGreaterThan(0);
    expect(connRes.sql).toContain('t.project_id = ANY(');
    expect(connRes.params).toContainEqual([PROJECT_ID]);

    const emptyAgent: AuthorizationActor = {
      principalId: AGENT_ID,
      handle: 'bound-shepherd',
      role: 'agent',
      scopes: null,
      authenticated: true,
      delegation: {
        links: [
          {
            principalId: AGENT_ID,
            parentPrincipalId: CONNECTOR_ID,
            role: 'agent',
            kind: 'agent',
            boundTaskId: BOUND_TASK_ID,
            boundTaskRole: 'shepherd',
            legacyIdentity: false,
            syntheticOboLink: true,
            venueProjectFilterIds: [PROJECT_ID],
            ownExpression: { scopes: 'parent', objects: [] },
          },
          {
            principalId: CONNECTOR_ID,
            parentPrincipalId: ACCOUNT_ID,
            role: 'service',
            kind: 'service',
            boundTaskId: null,
            legacyIdentity: false,
            ownExpression: { scopes: 'parent', objects: 'parent' },
          },
          {
            principalId: ACCOUNT_ID,
            parentPrincipalId: null,
            role: 'user',
            kind: 'human',
            boundTaskId: null,
            legacyIdentity: false,
            ownExpression: { scopes: 'parent', objects: 'parent' },
          },
        ],
      },
    };
    const agentRes = authorizationService.taskReadListWithCtes(emptyAgent, TASK_SQL_RESOURCE, 1);
    expect(agentRes.sql).toContain('t.id =');
    expect(agentRes.sql).toContain('access_vehicle_links');
    expect(agentRes.sql).toContain('t.project_id IS NOT NULL AND t.project_id = ANY(');
    expect(agentRes.params).toContain(BOUND_TASK_ID);

    // a45ca1dc: selectability parity guards across plain role arms, Agent arms, and role_link.
    expect(connRes.sql).toContain('sv_chk.principal_id = t.shepherd_principal_id');
    expect(connRes.sql).toContain('sv_chk.principal_id = t.verifier_principal_id');
    expect(agentRes.sql).toContain('sel_bt.shepherd_principal_id');
    expect(agentRes.sql).toContain('role_link.role = \'shepherd\'');
    const verAgent: AuthorizationActor = {
      ...emptyAgent,
      delegation: {
        links: [
          { ...emptyAgent.delegation!.links[0], boundTaskRole: 'verifier', ownExpression: { scopes: 'parent', objects: 'parent' } },
          emptyAgent.delegation!.links[1],
          emptyAgent.delegation!.links[2],
        ],
      },
    };
    const verRes = authorizationService.taskReadListWithCtes(verAgent, TASK_SQL_RESOURCE, 1);
    expect(verRes.sql).toContain('sel_bt.verifier_principal_id');
  });

  it('TaskManagerDB emits WITH CTEs, drops projects join unless filters.q is set, and keeps parameter offsets aligned', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const db = new TaskManagerDB();
    const scope = authorizationRepository.listScope(humanActor(), 'task', 'read');

    await db.queryReadableTasks({ status: 'todo', limit: 25 }, scope);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sqlNoQ, paramsNoQ] = mockQuery.mock.calls[0];
    expect(sqlNoQ).toMatch(/^WITH _tr_member_groups AS MATERIALIZED/);
    expect(sqlNoQ).toContain('FROM tasks t\n');
    expect(sqlNoQ).not.toContain('LEFT JOIN projects p ON p.id = t.project_id');
    const maxNoQ = Math.max(...[...sqlNoQ.matchAll(/\$(\d+)/g)].map((m: RegExpMatchArray) => Number(m[1])));
    expect(maxNoQ).toBe(paramsNoQ.length);

    mockQuery.mockClear();
    await db.queryReadableTasks({ q: 'needle', limit: 25 }, scope);
    const [sqlWithQ, paramsWithQ] = mockQuery.mock.calls[0];
    expect(sqlWithQ).toMatch(/^WITH _tr_member_groups AS MATERIALIZED/);
    expect(sqlWithQ).toContain('FROM tasks t LEFT JOIN projects p ON p.id = t.project_id');
    const maxWithQ = Math.max(...[...sqlWithQ.matchAll(/\$(\d+)/g)].map((m: RegExpMatchArray) => Number(m[1])));
    expect(maxWithQ).toBe(paramsWithQ.length);

    mockQuery.mockClear();
    mockQuery.mockImplementation(async (sql: string) => (
      sql.includes('COUNT(*)::int AS total') ? { rows: [{ total: 0 }] } : { rows: [] }
    ));
    await db.queryBoardColumns(['todo', 'stuck'], {}, 6, {}, scope);
    expect(mockQuery).toHaveBeenCalledTimes(4);
    for (const [sql, params] of mockQuery.mock.calls) {
      expect(sql).toMatch(/^WITH _tr_member_groups AS MATERIALIZED/);
      expect(sql).not.toContain('LEFT JOIN projects p ON p.id = t.project_id');
      const maxP = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m: RegExpMatchArray) => Number(m[1])));
      expect(maxP).toBe(params.length);
    }

    mockQuery.mockClear();
    mockQuery.mockResolvedValue({
      rows: [{ todo: 0, claimed: 0, in_progress: 0, review: 0, stuck: 0, completed: 0, total: 0 }],
    });
    await db.getDashboardSummary(scope);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [dashSql, dashParams] = mockQuery.mock.calls[0];
    expect(dashSql).toMatch(/^WITH _tr_member_groups AS MATERIALIZED/);
    expect(dashSql).not.toContain('LEFT JOIN projects p ON p.id = t.project_id');
    const maxDash = Math.max(...[...dashSql.matchAll(/\$(\d+)/g)].map((m: RegExpMatchArray) => Number(m[1])));
    expect(maxDash).toBe(dashParams.length);
  });
});
