import { TaskManagerDB } from '../services/TaskManagerDB';
import type { TaskActor } from '../services/TaskHistoryService';
import { requestActor } from '../routes/tasks';
import { toolByName } from '../mcp/registry';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { grantService } from '../services/GrantService';
import { lifecyclePolicyService } from '../services/LifecyclePolicyService';
import { feedEventService } from '../services/FeedEventService';
import { auditService } from '../services/AuditService';
import { taskHistoryService } from '../services/TaskHistoryService';
import { taskRoleProfileService } from '../services/TaskRoleProfileService';
import { autoTaskRoleWarrantService } from '../services/AutoTaskRoleWarrantService';
import { connectorSelectabilityService } from '../services/ConnectorSelectabilityService';
import { executionDriftService } from '../services/ExecutionDriftService';
import { taskContentConsentService } from '../services/TaskContentConsentService';
import { shepherdAcknowledgeService } from '../services/ShepherdAcknowledgeService';
import * as taskAuthoritySnapshotMod from '../services/TaskAuthoritySnapshot';
import * as taskReadinessMod from '../utils/taskReadiness';
import * as accountControlMod from '../services/AccountControlService';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const SERVICE_ID = '33333333-3333-4333-8333-333333333333';
const HUMAN_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_WORKER_ID = '55555555-5555-4555-8555-555555555555';
const VERIFIER_ID = '66666666-6666-4666-8666-666666666666';
const GROUP_ID = '77777777-7777-4777-8777-777777777777';

interface FakeTaskState {
  row: Record<string, any>;
  hasActiveLease: boolean;
  actingNonlegacyRole: string | null;
  actingBoundTaskId: string | null;
  intendedGroupMember: boolean;
  streamEntries: Array<{ eventType: string; content: string; authorPrincipalId: string | null; metadata: any }>;
  auditEvents: Array<{ action: string; resourceId?: string; metadata?: any }>;
  feedEvents: Array<{ name: string; ownerPrincipalId?: string | null; payload?: any }>;
}

const mockPoolQuery = jest.fn();
const mockPoolConnect = jest.fn();

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: any[]) => mockPoolQuery(...args),
    connect: (...args: any[]) => mockPoolConnect(...args),
  },
}));

function makeActor(
  principalId: string,
  principalKind: 'agent' | 'service' | 'human' | 'group',
  opts?: {
    role?: string;
    boundTaskRole?: 'implementer' | 'verifier' | 'shepherd' | null;
    boundTaskId?: string | null;
    authMethod?: 'principal_api_key' | 'session';
  },
): TaskActor {
  const role = opts?.role ?? (principalKind === 'human' ? 'user' : 'agent');
  const authMethod = opts?.authMethod ?? (principalKind === 'human' ? 'session' : 'principal_api_key');
  const delegationLinks = opts?.boundTaskRole
    ? [{
        principalId,
        kind: principalKind,
        role,
        parentPrincipalId: HUMAN_ID,
        boundTaskId: opts.boundTaskId ?? TASK_ID,
        boundTaskRole: opts.boundTaskRole,
        legacyIdentity: false,
        ownExpression: null,
      }]
    : null;
  return {
    principalId,
    principalKind,
    handle: `${principalKind}-${principalId.slice(0, 4)}`,
    role,
    authMethod,
    authorization: {
      principalId,
      handle: `${principalKind}-${principalId.slice(0, 4)}`,
      role,
      scopes: ['tasks:read', 'tasks:write', 'tasks:claim'],
      authenticated: true,
      authMethod,
      delegation: delegationLinks ? { links: delegationLinks } : null,
    },
  };
}

function baseTaskRow(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: TASK_ID,
    title: 'Auto-claim test task',
    description: 'Testing auto-claim behavior',
    status: 'todo',
    priority: 'normal',
    project_id: null,
    thinking_budget: 'medium',
    thinking_auto_estimated: true,
    model: null,
    execution_mode: null,
    execution_profile: null,
    execution_service_id: null,
    execution_descriptor_version: null,
    execution_warrant_id: null,
    success_criteria: null,
    review_history: [],
    max_retries: 3,
    max_run_retries: 3,
    definition_of_done: null,
    constraints: null,
    auto_start: false,
    blocked_reason: null,
    status_reason: null,
    attempt_count: 0,
    parent_id: null,
    personality_id: null,
    phase_id: null,
    created_at: '2026-12-16T00:00:00.000Z',
    updated_at: '2026-12-16T00:00:00.000Z',
    started_at: null,
    completed_at: null,
    archived_at: null,
    archive_disposition: null,
    notes: null,
    due_at: null,
    due_at_iso: null,
    owner_principal_id: null,
    intended_assignee_principal_id: null,
    account_owner_principal_id: HUMAN_ID,
    creator_principal_id: HUMAN_ID,
    shepherd_principal_id: null,
    shepherd_source: null,
    verifier_principal_id: null,
    verifier_source: null,
    verification_none: false,
    possibly_stalled_at: null,
    possibly_stalled_reason: null,
    needs_review: false,
    ...overrides,
  };
}

function attachFakeDatabase(state: FakeTaskState) {
  let savedRowSnapshot: Record<string, any> | null = null;

  const handleQuery = async (rawSql: string, params: any[] = []) => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [] };
    }
    if (sql === 'SAVEPOINT rh_auto_claim') {
      savedRowSnapshot = { ...state.row };
      return { rows: [] };
    }
    if (sql === 'RELEASE SAVEPOINT rh_auto_claim') {
      savedRowSnapshot = null;
      return { rows: [] };
    }
    if (sql === 'ROLLBACK TO SAVEPOINT rh_auto_claim') {
      if (savedRowSnapshot) state.row = { ...savedRowSnapshot };
      return { rows: [] };
    }
    if (sql.includes('FROM pg_attribute') && sql.includes('attname = $1')) {
      return { rows: [{ present: 1 }] };
    }
    if (sql.includes('FROM principals WHERE id = $1')) {
      const pid = String(params[0]);
      const kind = pid === GROUP_ID ? 'group' : pid === AGENT_ID ? 'agent' : pid === SERVICE_ID ? 'service' : 'human';
      return { rows: [{ id: pid, kind, status: 'active', parent_principal_id: null, legacy_identity: false, bound_task_id: null }] };
    }
    if (sql.startsWith('INSERT INTO tasks (')) {
      state.row = baseTaskRow({
        id: TASK_ID,
        title: params[0],
        description: params[1],
        status: params[2],
        priority: params[3],
        project_id: params[4],
        auto_start: params[18],
        started_at: params[27],
        account_owner_principal_id: params[33] ?? HUMAN_ID,
        intended_assignee_principal_id: params[34] ?? null,
      });
      return { rows: [{ ...state.row }] };
    }
    if (sql === 'UPDATE tasks SET creator_principal_id = $2 WHERE id = $1') {
      state.row.creator_principal_id = params[1];
      return { rows: [] };
    }
    if (sql === 'SELECT id FROM tasks WHERE id=$1 FOR UPDATE') {
      return state.row.id === params[0] ? { rows: [{ id: state.row.id }] } : { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM tasks WHERE id = $1') || sql.startsWith('SELECT *, to_char(due_at')) {
      return state.row.id === params[0] ? { rows: [{ ...state.row }] } : { rows: [] };
    }
    if (sql.startsWith('SELECT t.*, e.epoch::text AS assignment_epoch')) {
      const claimantId = String(params[1]);
      const actorKind = claimantId === AGENT_ID ? 'agent' : claimantId === SERVICE_ID ? 'service' : 'human';
      return {
        rows: [{
          ...state.row,
          assignment_epoch: '1',
          project_status: null,
          assigned_binding: false,
          assigned_eligible: false,
          assigned_principal: null,
          actor_kind: actorKind,
          intended_assignee_group_member: state.intendedGroupMember,
          acting_nonlegacy_agent_role: state.actingNonlegacyRole,
          acting_bound_task_id: state.actingBoundTaskId,
        }],
      };
    }
    if (sql.includes('FROM task_execution_leases') && sql.includes("status = 'active'") && sql.includes('expires_at > NOW()')) {
      return state.hasActiveLease ? { rows: [{ '?column?': 1 }] } : { rows: [] };
    }
    if (sql.startsWith('UPDATE tasks SET owner_principal_id = $2, intended_assignee_principal_id = NULL')) {
      const targetId = params[0];
      const claimantId = params[1];
      if (
        state.row.id === targetId
        && (state.row.owner_principal_id === null || state.row.owner_principal_id === claimantId)
        && (!state.row.verifier_principal_id || state.row.verifier_principal_id !== claimantId)
      ) {
        state.row.owner_principal_id = claimantId;
        state.row.intended_assignee_principal_id = null;
        return { rows: [{ id: state.row.id, project_id: state.row.project_id }] };
      }
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE tasks SET ') && sql.includes('WHERE id = $')) {
      if (params.includes('in-progress')) {
        state.row.status = 'in-progress';
      }
      return { rows: [{ id: state.row.id }] };
    }
    if (sql.includes('INSERT INTO task_stream_entries') && sql.includes("'task.claimed'")) {
      state.streamEntries.push({
        eventType: 'task.claimed',
        content: 'unassigned -> claimed',
        authorPrincipalId: params[1] ?? null,
        metadata: params[2],
      });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO task_stream_entries')) {
      return { rows: [] };
    }
    if (sql.includes('FROM task_role_profiles') || sql.includes('FROM subtasks') || sql.includes('FROM task_dependencies')
      || sql.includes('FROM task_tags') || sql.includes('FROM task_links') || sql.includes('FROM task_review_')) {
      return { rows: [] };
    }
    return { rows: [] };
  };

  mockPoolQuery.mockImplementation((sql: string, params?: any[]) => handleQuery(sql, params));
  mockPoolConnect.mockImplementation(async () => ({
    query: (sql: string, params?: any[]) => handleQuery(sql, params),
    release: jest.fn(),
  }));
}

describe('TaskManagerDB Option A auto-claim on in-progress create/move', () => {
  let state: FakeTaskState;
  let db: TaskManagerDB;

  beforeEach(() => {
    jest.restoreAllMocks();
    state = {
      row: baseTaskRow(),
      hasActiveLease: false,
      actingNonlegacyRole: null,
      actingBoundTaskId: null,
      intendedGroupMember: false,
      streamEntries: [],
      auditEvents: [],
      feedEvents: [],
    };
    attachFakeDatabase(state);

    jest.spyOn(lifecyclePolicyService, 'evaluate').mockResolvedValue(undefined as never);
    jest.spyOn(grantService, 'createForTaskCreator').mockResolvedValue(undefined as never);
    jest.spyOn(taskRoleProfileService, 'applyInheritedTaskRoleDefaults').mockResolvedValue(undefined as never);
    jest.spyOn(taskRoleProfileService, 'syncImplementerFromTaskFields').mockResolvedValue(undefined as never);
    jest.spyOn(taskRoleProfileService, 'assertShepherdProfileConnectorMatch').mockResolvedValue(undefined as never);
    jest.spyOn(autoTaskRoleWarrantService, 'syncTaskRoleWarrants').mockResolvedValue(undefined as never);
    jest.spyOn(taskHistoryService, 'recordChange').mockResolvedValue(undefined as never);
    jest.spyOn(taskReadinessMod, 'syncTaskReadiness').mockResolvedValue(undefined as never);
    jest.spyOn(taskReadinessMod, 'syncDependentsReadiness').mockResolvedValue(undefined as never);
    jest.spyOn(connectorSelectabilityService, 'invalidRolesForTask').mockResolvedValue([]);
    jest.spyOn(executionDriftService, 'blockingRolesForTask').mockResolvedValue([]);
    jest.spyOn(taskContentConsentService, 'assertTaskRoleConfirmedWithin').mockResolvedValue(undefined as never);
    jest.spyOn(taskContentConsentService, 'recordClaimFingerprintsWithin').mockResolvedValue(undefined as never);
    jest.spyOn(taskContentConsentService, 'syncCreationConsentWithin').mockResolvedValue(undefined as never);
    jest.spyOn(taskContentConsentService, 'resolveActiveProtectedClaimLock').mockResolvedValue({ locked: false } as never);
    jest.spyOn(taskContentConsentService, 'readSealedTaskSnapshot').mockResolvedValue(null as never);
    jest.spyOn(taskContentConsentService, 'confirmEditedFieldsByChainWithin').mockResolvedValue(undefined as never);
    jest.spyOn(shepherdAcknowledgeService, 'enforceInTransaction').mockResolvedValue(undefined as never);
    jest.spyOn(accountControlMod, 'taskAccountControl').mockResolvedValue(null as never);
    jest.spyOn(taskAuthoritySnapshotMod, 'taskAuthoritySnapshot').mockImplementation(
      async (_c, actor) => actor.authorization ? [actor.authorization] : null,
    );
    jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set([TASK_ID]));
    jest.spyOn(auditService, 'record').mockImplementation(async (entry: any) => {
      state.auditEvents.push({ action: entry.action, resourceId: entry.resourceId, metadata: entry.metadata });
      return undefined as never;
    });
    jest.spyOn(feedEventService, 'emit').mockImplementation(async (_client: any, event: any) => {
      state.feedEvents.push({ name: event.name, ownerPrincipalId: event.ownerPrincipalId, payload: event.payload });
      return undefined as never;
    });

    db = new TaskManagerDB();
  });

  test('(a) agent/service creating a task in in-progress auto-claims and records task.claimed', async () => {
    const agentActor = makeActor(AGENT_ID, 'agent');
    const created = await db.createTask(
      { title: 'Start right away', status: 'in-progress' },
      agentActor,
      async () => null,
    );

    expect(created.status).toBe('in-progress');
    expect(created.assigneePrincipalId).toBe(AGENT_ID);
    expect(state.row.owner_principal_id).toBe(AGENT_ID);
    expect(state.auditEvents.some((e) => e.action === 'task.claim' && e.metadata?.assigneePrincipalId === AGENT_ID)).toBe(true);
    expect(state.streamEntries).toHaveLength(1);
    expect(state.streamEntries[0]).toMatchObject({
      eventType: 'task.claimed',
      authorPrincipalId: AGENT_ID,
      metadata: { assigneePrincipalId: AGENT_ID },
    });
  });

  test('(a2) agent creating in-progress with intendedAssigneePrincipalId keeps intended worker intact', async () => {
    const serviceActor = makeActor(SERVICE_ID, 'service');
    const created = await db.createTask(
      { title: 'For group/human triage', status: 'in-progress', intendedAssigneePrincipalId: GROUP_ID } as any,
      serviceActor,
      async () => null,
    );

    expect(created.status).toBe('in-progress');
    expect(created.assigneePrincipalId).toBeNull();
    expect(created.intendedAssigneePrincipalId).toBe(GROUP_ID);
    expect(state.streamEntries).toHaveLength(0);
  });

  test('(b) service/agent move todo -> in-progress auto-claims unassigned, unleased task (even when unarmed)', async () => {
    const serviceActor = makeActor(SERVICE_ID, 'service');
    const updated = await db.moveTask(TASK_ID, 'in-progress', serviceActor);

    expect(updated.status).toBe('in-progress');
    expect(updated.assigneePrincipalId).toBe(SERVICE_ID);
    expect(state.row.owner_principal_id).toBe(SERVICE_ID);
    expect(state.auditEvents.some((e) => e.action === 'task.claim' && e.metadata?.assigneePrincipalId === SERVICE_ID)).toBe(true);
    expect(state.streamEntries).toHaveLength(1);
  });

  test('(c) already-claimed task or active unexpired lease is never hijacked on move -> in-progress', async () => {
    state.row.owner_principal_id = OTHER_WORKER_ID;
    const agentActor = makeActor(AGENT_ID, 'agent');
    const updatedClaimed = await db.moveTask(TASK_ID, 'in-progress', agentActor);

    expect(updatedClaimed.assigneePrincipalId).toBe(OTHER_WORKER_ID);
    expect(state.row.owner_principal_id).toBe(OTHER_WORKER_ID);
    expect(state.streamEntries).toHaveLength(0);

    // Unassigned owner, but active unexpired orchestration lease present -> do not hijack
    state.row.owner_principal_id = null;
    state.row.status = 'todo';
    state.hasActiveLease = true;
    const updatedLeased = await db.moveTask(TASK_ID, 'in-progress', agentActor);

    expect(updatedLeased.assigneePrincipalId).toBeNull();
    expect(state.row.owner_principal_id).toBeNull();
    expect(state.streamEntries).toHaveLength(0);
  });

  test('(d) Shepherd/Verifier separation-of-duties prevents self-claim on in-progress move', async () => {
    // 1. Assigned Verifier connector returning or moving task to in-progress cannot self-claim
    state.row.verifier_principal_id = VERIFIER_ID;
    const verifierActor = makeActor(VERIFIER_ID, 'service');
    const afterVerifierMove = await db.moveTask(TASK_ID, 'in-progress', verifierActor);
    expect(afterVerifierMove.assigneePrincipalId).toBeNull();
    expect(state.row.owner_principal_id).toBeNull();
    expect(state.streamEntries).toHaveLength(0);

    // 2. Shepherd-bound non-legacy agent cannot self-claim past conflict rules
    state.row.verifier_principal_id = null;
    state.row.status = 'todo';
    state.actingNonlegacyRole = 'shepherd';
    state.actingBoundTaskId = TASK_ID;
    const shepherdAgentActor = makeActor(AGENT_ID, 'agent', { boundTaskRole: 'shepherd', boundTaskId: TASK_ID });
    const afterShepherdMove = await db.moveTask(TASK_ID, 'in-progress', shepherdAgentActor);
    expect(afterShepherdMove.assigneePrincipalId).toBeNull();
    expect(state.row.owner_principal_id).toBeNull();
    expect(state.streamEntries).toHaveLength(0);
  });

  test('(e) human move todo -> in-progress and human create in-progress remain unassigned', async () => {
    const humanActor = makeActor(HUMAN_ID, 'human');
    const movedByHuman = await db.moveTask(TASK_ID, 'in-progress', humanActor);
    expect(movedByHuman.status).toBe('in-progress');
    expect(movedByHuman.assigneePrincipalId).toBeNull();
    expect(state.streamEntries).toHaveLength(0);

    const createdByHuman = await db.createTask(
      { title: 'Human manual triage', status: 'in-progress' },
      humanActor,
      async () => null,
    );
    expect(createdByHuman.status).toBe('in-progress');
    expect(createdByHuman.assigneePrincipalId).toBeNull();
    expect(state.streamEntries).toHaveLength(0);
  });

  test('routes/tasks requestActor propagates principalKind and MCP tools document claim-first + auto-claim', () => {
    const actor = requestActor({
      principal: { id: SERVICE_ID, kind: 'service', role: 'agent', status: 'active' },
      userId: 'svc-conn',
      authMethod: 'principal_api_key',
      scopes: ['tasks:write'],
    } as any);
    expect(actor.principalKind).toBe('service');

    const createDesc = toolByName('relayhall_task_create')?.description ?? '';
    const moveDesc = toolByName('relayhall_task_move')?.description ?? '';
    expect(createDesc).toContain('relayhall_task_claim');
    expect(createDesc).toContain('auto-claims');
    expect(moveDesc).toContain('relayhall_task_claim');
    expect(moveDesc).toContain('auto-claims');
  });
});
