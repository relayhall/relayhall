import express from 'express';
import http from 'http';
import crypto from 'crypto';

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const OWNER_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OWNER_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const VERIFIER_SVC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SHEPHERD_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const HUMAN_ADMIN = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const DEVICE_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';

const TASK_ACTIVE_REVIEW = '10000000-0000-4000-8000-000000000001';
const TASK_NO_VERIFIER = '10000000-0000-4000-8000-000000000002';
const TASK_DEP_WAIT = '10000000-0000-4000-8000-000000000003';
const TASK_OPEN_ESCALATION = '10000000-0000-4000-8000-000000000004';
const TASK_EXPIRED_AUTH = '10000000-0000-4000-8000-000000000005';

jest.mock('../services/NotificationActionsService', () => {
  const actual = jest.requireActual('../services/NotificationActionsService');
  return {
    ...actual,
    notificationActionsService: {
      list: jest.fn(async () => ({
        items: [
          {
            key: `verify:${TASK_ACTIVE_REVIEW}`,
            kind: 'verify',
            seen: true,
            reasons: ['verifier'],
            since: '2026-12-12T10:00:00Z',
            object: { type: 'task', id: TASK_ACTIVE_REVIEW, title: 'Active Review Task' },
            project: { id: PROJECT_A, name: 'RelayHall' },
            href: `/tasks/${TASK_ACTIVE_REVIEW}`,
            detail: {},
          },
          {
            key: `verify:${TASK_NO_VERIFIER}`,
            kind: 'verify',
            seen: false,
            reasons: ['no-verifier'],
            since: '2026-12-12T08:00:00Z',
            object: { type: 'task', id: TASK_NO_VERIFIER, title: 'Needs Verifier Task' },
            project: { id: PROJECT_A, name: 'RelayHall' },
            href: `/tasks/${TASK_NO_VERIFIER}`,
            detail: {},
          },
          {
            key: `stuck:${TASK_DEP_WAIT}`,
            kind: 'stuck',
            seen: false,
            reasons: ['episode'],
            since: '2026-12-12T09:00:00Z',
            object: { type: 'task', id: TASK_DEP_WAIT, title: 'Blocked On Upstream' },
            project: { id: PROJECT_A, name: 'RelayHall' },
            href: `/tasks/${TASK_DEP_WAIT}`,
            detail: {},
          },
          {
            key: `stuck:${TASK_OPEN_ESCALATION}`,
            kind: 'stuck',
            seen: false,
            reasons: ['status'],
            since: '2026-12-12T07:00:00Z',
            object: { type: 'task', id: TASK_OPEN_ESCALATION, title: 'Human Question Task' },
            project: { id: PROJECT_A, name: 'RelayHall' },
            href: `/tasks/${TASK_OPEN_ESCALATION}`,
            detail: {},
          },
          {
            key: `verify:${TASK_EXPIRED_AUTH}`,
            kind: 'verify',
            seen: false,
            reasons: ['no-verifier'],
            since: '2026-12-12T06:00:00Z',
            object: { type: 'task', id: TASK_EXPIRED_AUTH, title: 'Held Verifier Task' },
            project: { id: PROJECT_A, name: 'RelayHall' },
            href: `/tasks/${TASK_EXPIRED_AUTH}`,
            detail: {},
          },
          {
            key: 'decision:99999999-9999-4999-8999-999999999999',
            kind: 'decision',
            seen: false,
            reasons: ['budget-approval'],
            since: '2026-12-12T05:00:00Z',
            object: { type: 'approval', id: '99999999-9999-4999-8999-999999999999', title: 'Approve access' },
            project: { id: PROJECT_B, name: 'Infra' },
            href: '/notifications?tab=approvals&approval=99999999',
            detail: {},
          },
        ],
        counts: { decision: 1, verify: 3, stuck: 2, skill: 0, adjust: 0, total: 6, unseen: 5 },
        capped: { decision: false, verify: false, stuck: false, skill: false, adjust: false },
      })),
    },
  };
});

jest.mock('../services/VerifierUsability', () => ({
  usableVerifierPrincipalIds: jest.fn(async () => [VERIFIER_SVC]),
  verifierUsabilityOf: jest.fn(async (_q: unknown, card: { verifierPrincipalId: string | null; ownerPrincipalId: string | null }) => {
    if (!card.verifierPrincipalId) return { usable: false, failedArm: 'none', principalId: null };
    if (card.verifierPrincipalId === OWNER_1) return { usable: false, failedArm: 'independence', principalId: card.verifierPrincipalId };
    if (card.verifierPrincipalId === VERIFIER_SVC) return { usable: true, principalId: VERIFIER_SVC };
    return { usable: false, failedArm: 'chain', principalId: card.verifierPrincipalId };
  }),
  verifierUnusableSql: () => 'FALSE',
}));

import { ActionQueueReconciliationService, BASELINE_REFERENCE_2026_12_12 } from '../services/ActionQueueReconciliationService';
import notificationsRouter from '../routes/notifications';
import type { ActionsViewer } from '../services/NotificationActionsService';

function createMockPool() {
  let savedPolicy: any = null;
  const snapshots: any[] = [];
  const audits: any[] = [];

  const taskRows = [
    {
      id: TASK_ACTIVE_REVIEW,
      title: 'Active Review Task',
      status: 'review',
      project_id: PROJECT_A,
      project_name: 'RelayHall',
      owner_principal_id: OWNER_1,
      owner_handle: 'worker-1',
      account_owner_principal_id: HUMAN_ADMIN,
      account_owner_handle: 'admin-human',
      effective_owner_id: HUMAN_ADMIN,
      verifier_principal_id: VERIFIER_SVC,
      verifier_handle: 'verifier-bot',
      verifier_kind: 'agent',
      shepherd_principal_id: SHEPHERD_1,
      shepherd_handle: 'shepherd-bot',
      attempt_count: 0,
      max_retries: 3,
      run_attempt_count: 0,
      max_run_retries: 3,
      success_criteria: ['Tests pass'],
      definition_of_done: null,
      needs_review: false,
      review_status: 'pending',
      verification_none: false,
      latest_activity_at: '2026-12-12T10:00:00Z',
    },
    {
      id: TASK_NO_VERIFIER,
      title: 'Needs Verifier Task',
      status: 'review',
      project_id: PROJECT_A,
      project_name: 'RelayHall',
      owner_principal_id: OWNER_1,
      owner_handle: 'worker-1',
      account_owner_principal_id: OWNER_2,
      account_owner_handle: 'owner-no-grant',
      effective_owner_id: OWNER_2,
      verifier_principal_id: OWNER_1,
      verifier_handle: 'worker-1',
      verifier_kind: 'agent',
      shepherd_principal_id: SHEPHERD_1,
      shepherd_handle: 'shepherd-bot',
      attempt_count: 0,
      max_retries: 3,
      run_attempt_count: 0,
      max_run_retries: 3,
      success_criteria: ['Independent review'],
      definition_of_done: null,
      needs_review: false,
      review_status: 'pending',
      verification_none: false,
      latest_activity_at: '2026-12-12T08:00:00Z',
    },
    {
      id: TASK_DEP_WAIT,
      title: 'Blocked On Upstream',
      status: 'in-progress',
      project_id: PROJECT_A,
      project_name: 'RelayHall',
      owner_principal_id: OWNER_1,
      owner_handle: 'worker-1',
      account_owner_principal_id: HUMAN_ADMIN,
      account_owner_handle: 'admin-human',
      effective_owner_id: HUMAN_ADMIN,
      verifier_principal_id: VERIFIER_SVC,
      verifier_handle: 'verifier-bot',
      verifier_kind: 'agent',
      shepherd_principal_id: null,
      shepherd_handle: null,
      attempt_count: 0,
      max_retries: 3,
      run_attempt_count: 0,
      max_run_retries: 3,
      success_criteria: ['Step 1'],
      definition_of_done: null,
      needs_review: false,
      review_status: 'pending',
      verification_none: false,
      latest_activity_at: '2026-12-12T09:00:00Z',
    },
    {
      id: TASK_OPEN_ESCALATION,
      title: 'Human Question Task',
      status: 'stuck',
      project_id: PROJECT_A,
      project_name: 'RelayHall',
      owner_principal_id: OWNER_1,
      owner_handle: 'worker-1',
      account_owner_principal_id: HUMAN_ADMIN,
      account_owner_handle: 'admin-human',
      effective_owner_id: HUMAN_ADMIN,
      verifier_principal_id: VERIFIER_SVC,
      verifier_handle: 'verifier-bot',
      verifier_kind: 'agent',
      shepherd_principal_id: SHEPHERD_1,
      shepherd_handle: 'shepherd-bot',
      attempt_count: 0,
      max_retries: 3,
      run_attempt_count: 0,
      max_run_retries: 3,
      success_criteria: ['Question answered'],
      definition_of_done: null,
      needs_review: false,
      review_status: 'pending',
      verification_none: false,
      latest_activity_at: '2026-12-12T07:00:00Z',
    },
    {
      id: TASK_EXPIRED_AUTH,
      title: 'Held Verifier Task',
      status: 'review',
      project_id: PROJECT_A,
      project_name: 'RelayHall',
      owner_principal_id: OWNER_1,
      owner_handle: 'worker-1',
      account_owner_principal_id: HUMAN_ADMIN,
      account_owner_handle: 'admin-human',
      effective_owner_id: HUMAN_ADMIN,
      verifier_principal_id: 'ffffffff-ffff-4fff-8fff-fffffffffff9',
      verifier_handle: 'held-bot',
      verifier_kind: 'service',
      shepherd_principal_id: SHEPHERD_1,
      shepherd_handle: 'shepherd-bot',
      attempt_count: 0,
      max_retries: 3,
      run_attempt_count: 0,
      max_run_retries: 3,
      success_criteria: ['Held check'],
      definition_of_done: null,
      needs_review: false,
      review_status: 'pending',
      verification_none: false,
      latest_activity_at: '2026-12-12T06:00:00Z',
    },
  ];

  const pool = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      if (sql.includes('FROM projects') && sql.includes('owner_principal_id') && !sql.includes('LEFT JOIN project_agent_rollout_policies')) {
        const id = String(params[0]);
        if (id === PROJECT_A) return { rows: [{ id: PROJECT_A, name: 'RelayHall', owner_principal_id: HUMAN_ADMIN }] };
        if (id === PROJECT_B) return { rows: [{ id: PROJECT_B, name: 'Infra', owner_principal_id: HUMAN_ADMIN }] };
        return { rows: [] };
      }
      if (sql.includes('AS worker_id')) {
        return { rows: [{ worker_id: OWNER_1, shepherd_id: SHEPHERD_1, verifier_id: VERIFIER_SVC }] };
      }
      if (sql.includes('FROM tasks t') && sql.includes('t.project_id = $1::uuid') && sql.includes('t.status NOT IN')) {
        return { rows: taskRows.map((t) => ({ id: t.id })) };
      }
      if (sql.includes('FROM tasks t') && sql.includes('LEFT JOIN projects p') && sql.includes('t.id = ANY')) {
        return { rows: taskRows };
      }
      if (sql.includes('FROM task_dependencies td')) {
        return { rows: [{ task_id: TASK_DEP_WAIT, incomplete_count: 2 }] };
      }
      if (sql.includes('FROM task_stuck_escalations e')) {
        return { rows: [{ task_id: TASK_OPEN_ESCALATION, open_count: 1, latest_question: 'Which env should we deploy?' }] };
      }
      if (sql.includes('AS has_report')) {
        return { rows: taskRows.map((t) => ({ task_id: t.id, has_report: t.id === TASK_ACTIVE_REVIEW })) };
      }
      if (sql.includes('FROM principal_credentials pc')) {
        return { rows: [{ task_id: TASK_EXPIRED_AUTH, reasons: ['Connector hold active on held-bot'] }] };
      }
      if (sql.includes('FROM project_agent_rollout_policies pol')) {
        return { rows: savedPolicy ? [savedPolicy] : [] };
      }
      if (sql.includes('INSERT INTO project_agent_rollout_policies')) {
        savedPolicy = {
          project_id: params[0],
          rollout_mode: params[1],
          approved_test_device_id: params[2],
          approved_test_device_name: params[2] ? 'lab-device-1' : null,
          allow_verifier_role: params[3],
          allow_shepherd_role: params[4],
          allow_worker_role: params[5],
          preserve_explicit_human_requests: params[6],
          updated_by_principal_id: params[7],
          updated_by_handle: params[8],
          update_reason: params[9],
          updated_at: '2026-12-13T10:00:00Z',
        };
        return { rows: [] };
      }
      if (sql.includes('FROM principals WHERE id = ANY')) {
        return {
          rows: [
            { id: HUMAN_ADMIN, handle: 'admin-human', kind: 'human', status: 'active', role: 'admin' },
            { id: OWNER_2, handle: 'owner-no-grant', kind: 'human', status: 'active', role: 'user' },
          ],
        };
      }
      if (sql.includes('FROM grants')) return { rows: [] };
      if (sql.includes('FROM object_role_grants')) return { rows: [] };
      if (sql.includes('INSERT INTO action_queue_reconciliation_snapshots')) {
        const rec = {
          id: crypto.randomUUID(),
          project_id: params[0],
          captured_by_principal_id: params[1],
          captured_by_handle: params[2],
          snapshot_kind: params[3],
          total_items: params[4],
          human_required_count: params[5],
          agent_eligible_count: params[6],
          bucket_counts: JSON.parse(params[7]),
          summary: JSON.parse(params[8]),
          created_at: '2026-12-13T10:00:00Z',
        };
        snapshots.unshift(rec);
        return { rows: [rec] };
      }
      if (sql.includes('FROM action_queue_reconciliation_snapshots s')) {
        if (sql.includes('s.captured_by_principal_id =') && params.length > 0) {
          const callerId = String(params[0]);
          return { rows: snapshots.filter((s) => s.project_id !== null || s.captured_by_principal_id === callerId) };
        }
        return { rows: snapshots };
      }
      if (sql.includes('INSERT INTO project_agent_rollout_audit')) {
        const row = {
          id: crypto.randomUUID(),
          project_id: params[0],
          actor_principal_id: params[1],
          actor_handle: params[2],
          action: params[3],
          previous_policy: JSON.parse(params[4]),
          next_policy: JSON.parse(params[5]),
          affected_task_ids: JSON.parse(params[6]),
          reason: params[7],
          created_at: '2026-12-13T10:00:00Z',
        };
        audits.unshift(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM project_agent_rollout_audit')) {
        return { rows: audits };
      }
      if (sql.includes('FROM services WHERE id = $1::uuid')) {
        if (params[0] === DEVICE_1) return { rows: [{ id: DEVICE_1, status: 'published', retired_at: null }] };
        return { rows: [] };
      }
      if (sql.includes('LEFT JOIN project_agent_rollout_policies pol')) {
        return { rows: [{ id: PROJECT_B, rollout_mode: 'disabled' }] };
      }
      if (sql.includes('FROM notification_action_seen')) {
        return { rows: [{ cnt: 1 }] };
      }
      return { rows: [] };
    }),
  };
  return pool;
}

const dummyViewer: ActionsViewer = {
  principalId: HUMAN_ADMIN,
  isSession: true,
  taskScope: {
    type: 'task',
    from: 'tasks scope_t',
    id: 'scope_t.id',
    render: () => ({ sql: 'TRUE', params: [] }),
  } as any,
  projectScope: {
    type: 'project',
    from: 'projects p',
    id: 'p.id',
    render: () => ({ sql: 'TRUE', params: [] }),
  } as any,
  hub: {
    principalId: HUMAN_ADMIN,
    isRoot: true,
    administratorOk: true,
    principalKind: 'human',
    scopes: ['root'],
    actor: { principalId: HUMAN_ADMIN } as any,
    authMethod: 'session',
  },
};

describe('ActionQueueReconciliationService', () => {
  test('reconciles items into classification buckets, separates human vs agent, preserves seen marks, and compares baseline', async () => {
    const svc = new ActionQueueReconciliationService(createMockPool() as any);
    const result = await svc.reconcile(dummyViewer);

    expect(result.readOnly).toBe(true);
    expect(result.mutatedRows).toBe(0);
    expect(result.preservedSeenCount).toBe(1);
    expect(result.baseline.total).toBe(BASELINE_REFERENCE_2026_12_12.total);
    expect(result.deltaVsBaseline.totalDelta).toBe(6 - 102);

    expect(result.totals.total).toBe(6);
    expect(result.totals.humanRequired).toBe(3);
    expect(result.totals.agentEligible).toBe(3);
    expect(result.totals.byBucket).toEqual({
      active_review: 1,
      needs_routing: 1,
      dependency_wait: 1,
      open_human_question: 2,
      expired_authority: 1,
      real_retries: 0,
      unclassified_idle: 0,
    });
  });

  test('previewProjectRollout groups by owner, separates missing grants, preserves human items and role independence with 0 writes', async () => {
    const svc = new ActionQueueReconciliationService(createMockPool() as any);
    const preview = await svc.previewProjectRollout(dummyViewer, PROJECT_A);

    expect(preview.dryRun).toBe(true);
    expect(preview.mutatedRows).toBe(0);
    expect(preview.currentPolicy.rolloutMode).toBe('disabled');
    expect(preview.summary.roleIndependenceViolations).toBe(1);
    expect(preview.summary.agentEligibleTasks).toBe(2);
    expect(preview.summary.humanPreservedTasks).toBe(3);
    expect(preview.missingOwnerGrants).toHaveLength(1);
    expect(preview.missingOwnerGrants[0].principalId).toBe(OWNER_2);
  });

  test('updateProjectRolloutPolicy requires session & approved test device for enabled, then rollback resets to disabled cleanly', async () => {
    const svc = new ActionQueueReconciliationService(createMockPool() as any);
    const actor = { principalId: HUMAN_ADMIN, handle: 'admin-human', isSession: true, isRootOrAdmin: true };

    await expect(svc.updateProjectRolloutPolicy(dummyViewer, { ...actor, isSession: false }, PROJECT_A, {
      rolloutMode: 'enabled',
      approvedTestDeviceId: DEVICE_1,
      reason: 'Should fail for non-session',
    })).rejects.toThrow(/login session/i);

    await expect(svc.updateProjectRolloutPolicy(dummyViewer, actor, PROJECT_A, {
      rolloutMode: 'enabled',
      reason: 'Missing device must refuse',
    })).rejects.toThrow(/approvedTestDeviceId/i);

    const enabled = await svc.updateProjectRolloutPolicy(dummyViewer, actor, PROJECT_A, {
      rolloutMode: 'enabled',
      approvedTestDeviceId: DEVICE_1,
      allowVerifierRole: true,
      allowShepherdRole: true,
      allowWorkerRole: true,
      preserveExplicitHumanRequests: true,
      reason: 'Isolated pilot rollout test',
    });
    expect(enabled.policy.rolloutMode).toBe('enabled');
    expect(enabled.audit.action).toBe('opt_in_enabled');

    const isolation = await svc.verifyProjectIsolationAndNonDrain(dummyViewer, PROJECT_A, { actor });
    expect(isolation.isolation.targetProjectIsolated).toBe(true);
    expect(isolation.roles.allThreeDistinct).toBe(true);
    expect(isolation.approvedTestDevice.valid).toBe(true);
    expect(isolation.nonDrainCheck.silentDrainBlocked).toBe(true);

    const rolled = await svc.rollbackProjectRollout(dummyViewer, actor, PROJECT_A, 'Done verifying pilot');
    expect(rolled.policy.rolloutMode).toBe('disabled');
    expect(rolled.audit.action).toBe('disabled_rollback');
  });

  test('enforces B1 snapshot cross-viewer isolation and B2 project-admin standing on project-scoped captureSnapshot & verify', async () => {
    const mockPool = createMockPool();
    const svc = new ActionQueueReconciliationService(mockPool as any);
    const adminActor = { principalId: HUMAN_ADMIN, handle: 'admin-human', isSession: true, isRootOrAdmin: true };
    const restrictedActor = { principalId: OWNER_2, handle: 'owner-no-grant', isSession: true, isRootOrAdmin: false };
    const restrictedViewer: ActionsViewer = {
      ...dummyViewer,
      principalId: OWNER_2,
      hub: {
        ...dummyViewer.hub,
        principalId: OWNER_2,
        isRoot: false,
        administratorOk: false,
      },
    };

    // Admin captures estate-wide snapshot (project_id IS NULL)
    await svc.captureSnapshot(dummyViewer, adminActor, { projectId: null, snapshotKind: 'baseline' });
    // B1: Restricted non-admin viewer MUST NOT see admin's project_id IS NULL snapshot
    const restrictedList = await svc.listSnapshots(restrictedViewer, null);
    expect(restrictedList).toHaveLength(0);

    // B2: Non-admin reader without project admin/owner/manager standing is refused on project-scoped capture & verify
    await expect(
      svc.captureSnapshot(restrictedViewer, restrictedActor, { projectId: PROJECT_A, snapshotKind: 'pre_rollout' }),
    ).rejects.toThrow(/project owners, project admins/i);

    await expect(
      svc.verifyProjectIsolationAndNonDrain(restrictedViewer, PROJECT_A, { actor: restrictedActor, recordAudit: true }),
    ).rejects.toThrow(/project owners, project admins/i);

    await expect(
      svc.verifyProjectIsolationAndNonDrain(restrictedViewer, PROJECT_A, {
        actor: { ...adminActor, isSession: false },
        recordAudit: false,
      }),
    ).rejects.toThrow(/login session/i);
  });

  test('REST /notifications/actions/reconcile rejects non-UUID projectId with 400 INVALID_PROJECT_ID', async () => {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.principal = { id: HUMAN_ADMIN, handle: 'admin-human', kind: 'human', role: 'admin' };
      req.authMethod = 'session';
      req.scopes = ['root'];
      req.userId = 'admin-human';
      req.authorizationActor = {
        principalId: HUMAN_ADMIN,
        isRoot: true,
        scopes: ['root'],
        authMethod: 'session',
      };
      next();
    });
    app.use('/notifications', notificationsRouter);

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address() as any;
      const res = await fetch(`http://127.0.0.1:${addr.port}/notifications/actions/reconcile?projectId=not-a-uuid`);
      expect(res.status).toBe(400);
      const body: any = await res.json();
      expect(body.code).toBe('INVALID_PROJECT_ID');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
