import crypto from 'crypto';
import http from 'http';
import express from 'express';

jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  getPool: jest.fn(),
  connectDatabase: jest.fn(),
  closeDatabase: jest.fn(),
}));

jest.mock('../services/AuditService', () => ({
  auditService: {
    record: jest.fn().mockResolvedValue(undefined),
    recordAuthFailure: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../services/FeedEventService', () => ({
  feedEventService: {
    emit: jest.fn().mockResolvedValue(undefined),
  },
}));

import { TaskVerifyDispatchService } from '../services/TaskVerifyDispatchService';
import { NotificationActionsService } from '../services/NotificationActionsService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { authorizationService } from '../services/AuthorizationService';
import notificationsRouter from '../routes/notifications';
import { ForbiddenFault, ConflictFault, InvalidRequestFault } from '../utils/httpErrors';
import { pointAuthorizationTarget } from '../middleware/sharedAuthorization';
import { isVerifierRouteAct } from '../utils/taskRoleActShapes';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const CODEX_VERIFIER_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_VERIFIER_ID = '44444444-4444-4444-8444-444444444444';
const CODEX_SERVICE_ID = '55555555-5555-4555-8555-555555555555';
const CRED_ID = '66666666-6666-4666-8666-666666666666';
const REPORT_ID = '77777777-7777-4777-8777-777777777777';

interface MockState {
  task: Record<string, any>;
  subtasks: Array<Record<string, any>>;
  reports: Array<Record<string, any>>;
  nativeReviews: Array<Record<string, any>>;
  sessionWrites: Array<{ task_id: string; agent_id: string }>;
  services: Array<Record<string, any>>;
  principals: Map<string, Record<string, any>>;
  credentials: Array<Record<string, any>>;
  frames: Array<Record<string, any>>;
  holds: Array<Record<string, any>>;
  dispatches: Array<Record<string, any>>;
  events: Array<Record<string, any>>;
  streamEntries: Array<Record<string, any>>;
}

function makeFreshState(): MockState {
  const now = new Date();
  const future = new Date(Date.now() + 86_400_000);
  const principals = new Map<string, Record<string, any>>();
  principals.set(OWNER_ID, {
    id: OWNER_ID,
    kind: 'agent',
    role: 'implementer',
    status: 'active',
    harness: 'antigravity',
    handle: 'antigravity-dev',
    metadata: { harness: 'antigravity' },
    last_seen_at: now,
  });
  principals.set(CODEX_VERIFIER_ID, {
    id: CODEX_VERIFIER_ID,
    kind: 'agent',
    role: 'verifier',
    status: 'active',
    harness: 'codex',
    handle: 'codex-verifier',
    metadata: { harness: 'openai-codex', deviceOnline: true },
    last_seen_at: now,
  });
  principals.set(OTHER_VERIFIER_ID, {
    id: OTHER_VERIFIER_ID,
    kind: 'agent',
    role: 'verifier',
    status: 'active',
    harness: 'claude-code',
    handle: 'claude-shepherd',
    metadata: { harness: 'claude-code', deviceOnline: true },
    last_seen_at: now,
  });

  return {
    task: {
      id: TASK_ID,
      title: 'Implement isolated background verification dispatch',
      status: 'review',
      project_id: '88888888-8888-4888-8888-888888888888',
      owner_principal_id: OWNER_ID,
      intended_assignee_principal_id: OWNER_ID,
      verifier_principal_id: CODEX_VERIFIER_ID,
      attempt_count: 0,
      max_retries: 3,
      needs_review: true,
      blocked_reason: null,
      tags: ['verification', 'action-center'],
      success_criteria: [{ id: 'c1', text: 'Scope + ack + reconciliation' }],
      updated_at: now,
    },
    subtasks: [
      {
        id: 101,
        task_id: TASK_ID,
        index: 0,
        title: 'Build VerifyDispatch endpoint',
        status: 'review',
        blocked_reason: null,
        note: 'Ready for check',
        updated_at: now,
      },
      {
        id: 102,
        task_id: TASK_ID,
        index: 1,
        title: 'Write UI triage controls',
        status: 'in-progress',
        blocked_reason: null,
        note: 'Sibling still active',
        updated_at: now,
      },
    ],
    reports: [
      {
        id: REPORT_ID,
        source_task_id: TASK_ID,
        title: 'Verification run evidence',
        summary: 'Unit + API test receipts attached',
        content_hash: 'abc123def456',
        updated_at: now,
      },
    ],
    nativeReviews: [],
    sessionWrites: [{ task_id: TASK_ID, agent_id: OWNER_ID }],
    services: [
      {
        id: CODEX_SERVICE_ID,
        slug: 'openai-codex-verifier',
        name: 'OpenAI Codex CLI Verifier',
        kind: 'verifier',
        status: 'published',
        principal_id: CODEX_VERIFIER_ID,
        retired_at: null,
        current_descriptor_version: 1,
        descriptor: { runtime: { harness: 'codex' } },
        descriptor_retired_at: null,
        created_at: now,
      },
    ],
    principals,
    credentials: [
      {
        id: CRED_ID,
        principal_id: CODEX_VERIFIER_ID,
        credential_type: 'api_key',
        expires_at: future,
        revoked_at: null,
        created_at: now,
      },
    ],
    frames: [
      {
        principal_id: CODEX_VERIFIER_ID,
        received_at: now,
      },
    ],
    holds: [],
    dispatches: [],
    events: [],
    streamEntries: [],
  };
}

function createStatefulMockPool(state: MockState) {
  const runQuery = async (sqlRaw: string, params: any[] = []) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql)) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT * FROM tasks WHERE id = $1')) {
      const hit = state.task.id === params[0] ? [state.task] : [];
      return { rows: hit, rowCount: hit.length };
    }
    if (sql.startsWith('SELECT id FROM subtasks WHERE id = $1 AND task_id = $2')) {
      const hit = state.subtasks.filter((s) => Number(s.id) === Number(params[0]) && s.task_id === params[1]);
      return { rows: hit.map((s) => ({ id: s.id })), rowCount: hit.length };
    }
    if (sql.startsWith('SELECT * FROM subtasks WHERE task_id = $1')) {
      const rows = state.subtasks
        .filter((s) => s.task_id === params[0])
        .sort((a, b) => a.index - b.index || a.id - b.id);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT id FROM reports WHERE id = $1')) {
      const rows = state.reports.filter((r) => r.id === params[0] && r.source_task_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT id FROM task_stream_entries WHERE id = $1 AND task_id = $2')) {
      const rows = state.streamEntries.filter((e) => e.id === params[0] && e.task_id === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM reports')) {
      const rows = state.reports.filter((r) => r.source_task_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM task_native_reviews')) {
      const rows = state.nativeReviews.filter(
        (r) => r.task_id === params[0] && ['pending', 'leased', 'attested', 'uncertain'].includes(r.state),
      );
      return { rows: rows.slice(0, 1), rowCount: rows.length > 0 ? 1 : 0 };
    }
    if (sql.includes('FROM session_task_links')) {
      const rows = state.sessionWrites.filter((w) => w.task_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM services s')) {
      const [svcId, verifierId] = params;
      const rows = state.services.filter((s) => (svcId ? s.id === svcId : verifierId ? s.principal_id === verifierId : false));
      return { rows: rows.slice(0, 1), rowCount: rows.length > 0 ? 1 : 0 };
    }
    if (sql.includes('FROM principals WHERE id = $1')) {
      const p = state.principals.get(params[0]);
      return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
    }
    if (sql.includes('FROM principal_credentials')) {
      const rows = state.credentials.filter((c) => c.principal_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM telemetry_frames')) {
      const rows = state.frames.filter((f) => f.principal_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM connector_holds')) {
      const rows = state.holds.filter((h) => h.principal_id === params[0] && h.status === 'active');
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT * FROM task_verify_dispatch_requests WHERE task_id = $1 AND (request_key = $2')) {
      const [tid, rk, sk, ok] = params;
      const hit = state.dispatches.find(
        (d) => d.task_id === tid && (d.request_key === rk || (d.scope_key === sk && d.occurrence_key === ok)),
      );
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.startsWith("SELECT * FROM task_verify_dispatch_requests WHERE task_id = $1 AND scope_key = $2 AND state IN ('queued'")) {
      const [tid, sk] = params;
      const hit = state.dispatches.find(
        (d) => d.task_id === tid && d.scope_key === sk && ['queued', 'acknowledged', 'running'].includes(d.state),
      );
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.startsWith('SELECT * FROM task_verify_dispatch_requests WHERE id = $1 AND task_id = $2')) {
      const hit = state.dispatches.find((d) => d.id === params[0] && d.task_id === params[1]);
      return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.startsWith('SELECT * FROM task_verify_dispatch_requests WHERE task_id = $1 ORDER BY')) {
      const rows = [...state.dispatches].filter((d) => d.task_id === params[0]).reverse();
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("SELECT * FROM task_verify_dispatch_requests WHERE queue_bucket IN ('agent_pending'") || sql.startsWith("SELECT d.* FROM task_verify_dispatch_requests d WHERE d.queue_bucket IN ('agent_pending'")) {
      const onlyIds: string[] | null = Array.isArray(params[0]) ? params[0] : (typeof params[0] === 'string' ? [params[0]] : null);
      const rows = state.dispatches.filter(
        (d) =>
          ['agent_pending', 'agent_working', 'human_required'].includes(d.queue_bucket) &&
          (!onlyIds || onlyIds.includes(d.task_id)),
      );
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT * FROM task_verify_dispatch_events')) {
      const ids: string[] = params[0] ?? [];
      const rows = state.events.filter((e) => ids.includes(e.dispatch_id));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO task_verify_dispatch_requests')) {
      const [
        task_id, subtask_id, scope_kind, scope_key, occurrence_key, request_key,
        evidence_revision, evidence_digest, permitted_actions, parent_state,
        verifier_principal_id, service_id, requested_by_principal_id,
        dispatch_channel, codex_run_id, target_harness, execution_config, stateVal, queue_bucket, human_required_reason, checks_snapshot,
      ] = params;
      const row = {
        id: crypto.randomUUID(),
        task_id,
        subtask_id,
        scope_kind,
        scope_key,
        occurrence_key,
        request_key,
        evidence_revision,
        evidence_digest,
        permitted_actions: JSON.parse(permitted_actions),
        parent_state: JSON.parse(parent_state),
        verifier_principal_id,
        service_id,
        requested_by_principal_id,
        dispatch_channel,
        codex_run_id,
        target_harness,
        execution_config: execution_config ? JSON.parse(execution_config) : null,
        state: stateVal,
        queue_bucket,
        human_required_reason,
        checks_snapshot: JSON.parse(checks_snapshot),
        ack_count: 0,
        acked_at: null,
        acked_by_principal_id: null,
        started_at: null,
        finished_at: null,
        verdict: null,
        verdict_evidence: [],
        rework_feedback: null,
        reconciliation_reason: null,
        created_at: new Date(),
        updated_at: new Date(),
      };
      state.dispatches.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE task_verify_dispatch_requests SET codex_run_id = $2 WHERE id = $1')) {
      const row = state.dispatches.find((d) => d.id === params[0])!;
      row.codex_run_id = params[1];
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE task_verify_dispatch_requests SET state = $2, queue_bucket = $3, ack_count = 1')) {
      const [id, st, bucket, actorId, started] = params;
      const row = state.dispatches.find((d) => d.id === id)!;
      row.state = st;
      row.queue_bucket = bucket;
      row.ack_count = 1;
      row.acked_at = row.acked_at ?? new Date();
      row.acked_by_principal_id = row.acked_by_principal_id ?? actorId;
      if (started) row.started_at = row.started_at ?? new Date();
      row.updated_at = new Date();
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE task_verify_dispatch_requests SET state = $2, queue_bucket = $3, reconciliation_reason = $4')) {
      const [id, st, bucket, reason] = params;
      const row = state.dispatches.find((d) => d.id === id)!;
      row.state = st;
      row.queue_bucket = bucket;
      row.reconciliation_reason = reason;
      if (bucket === 'human_required') row.human_required_reason = reason;
      row.finished_at = new Date();
      row.updated_at = new Date();
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE task_verify_dispatch_requests SET state = $2, queue_bucket = $3, verdict = $4::jsonb')) {
      const [id, st, bucket, verdictJson, evidenceJson, feedback] = params;
      const row = state.dispatches.find((d) => d.id === id)!;
      row.state = st;
      row.queue_bucket = bucket;
      row.verdict = JSON.parse(verdictJson);
      row.verdict_evidence = JSON.parse(evidenceJson);
      row.rework_feedback = feedback;
      row.finished_at = new Date();
      row.updated_at = new Date();
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE subtasks SET status =')) {
      const subId = Number(params[0]);
      const st = state.subtasks.find((s) => Number(s.id) === subId && s.task_id === params[1])!;
      if (sql.includes("'completed'")) {
        st.status = 'completed';
        st.blocked_reason = null;
      } else if (sql.includes("'empty'")) {
        st.status = 'empty';
        st.blocked_reason = null;
      } else if (sql.includes("'stuck'")) {
        st.status = 'stuck';
        st.blocked_reason = params[2];
      }
      st.updated_at = new Date();
      return { rows: [st], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE tasks SET status = 'completed'")) {
      state.task.status = 'completed';
      state.task.needs_review = false;
      state.task.blocked_reason = null;
      state.task.updated_at = new Date();
      return { rows: [state.task], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE tasks SET status = $2, attempt_count = $3')) {
      const [, st, attempts, needsReview, reason] = params;
      state.task.status = st;
      state.task.attempt_count = attempts;
      state.task.needs_review = needsReview;
      state.task.blocked_reason = reason;
      state.task.updated_at = new Date();
      return { rows: [state.task], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE tasks SET status = 'stuck'")) {
      state.task.status = 'stuck';
      state.task.needs_review = true;
      state.task.blocked_reason = params[1];
      state.task.updated_at = new Date();
      return { rows: [state.task], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO task_verify_dispatch_events')) {
      const [dispatch_id, task_id, event_kind, actor_principal_id, actor_handle, detail] = params;
      const ev = {
        id: crypto.randomUUID(),
        dispatch_id,
        task_id,
        event_kind,
        actor_principal_id,
        actor_handle,
        detail: JSON.parse(detail),
        created_at: new Date(),
      };
      state.events.push(ev);
      return { rows: [ev], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO task_stream_entries')) {
      state.streamEntries.push({
        task_id: params[0],
        event_type: params[1],
        content: params[2],
        author_principal_id: params[3],
        metadata: params[4],
      });
      return { rows: [{ id: crypto.randomUUID() }], rowCount: 1 };
    }
    if (sql.includes('FROM tasks t') && sql.includes('LEFT JOIN task_role_profiles trp_impl')) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`Unhandled SQL in stateful mock: ${sql}`);
  };

  return {
    query: jest.fn((sql: string, params?: any[]) => runQuery(sql, params)),
    connect: jest.fn(async () => ({
      query: jest.fn((sql: string, params?: any[]) => runQuery(sql, params)),
      release: jest.fn(),
    })),
  } as any;
}

const ownerActor = {
  principalId: OWNER_ID,
  handle: 'antigravity-dev',
  isHuman: false,
  isOwnerOrAdmin: true,
  scopes: ['tasks:read', 'tasks:write', 'tasks:review'],
};

const humanOwnerActor = {
  principalId: '99999999-9999-4999-8999-999999999999',
  handle: 'owner-human',
  isHuman: true,
  isOwnerOrAdmin: true,
  scopes: ['*'],
};

const codexActor = {
  principalId: CODEX_VERIFIER_ID,
  handle: 'codex-verifier',
  isHuman: false,
  isOwnerOrAdmin: false,
  scopes: ['tasks:read', 'tasks:verify'],
  authorization: {
    principalId: CODEX_VERIFIER_ID,
    kind: 'agent',
    role: 'verifier',
    scopes: ['tasks:read', 'tasks:verify'],
    isAdmin: false,
  } as any,
};

describe('Task 89b72105 — Independent background verification dispatch (Tasks & isolated Subtasks)', () => {
  beforeEach(() => {
    jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set([TASK_ID]));
    jest.spyOn(authorizationService, 'authorizeRoute').mockReturnValue({ allowed: true } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('1. Dispatches isolated whole-Task Codex CLI verification, enforces ack-once, reconnects, and accepts with verified evidence', async () => {
    const state = makeFreshState();
    const svc = new TaskVerifyDispatchService(createStatefulMockPool(state));

    const inspected = await svc.inspectTarget(TASK_ID, ownerActor, { scopeKind: 'task' });
    expect(inspected.scope.scopeKind).toBe('task');
    expect(inspected.scope.neverCompleteParent).toBe(true);
    expect(inspected.scope.neverCompleteSiblings).toBe(true);
    expect(inspected.recommendedChannel).toBe('connector');
    expect(inspected.eligibility.independentFromImplementation).toBe(true);

    const dispatched = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'task',
      occurrenceKey: 'occ-task-001',
      requestKey: 'req-task-001',
      expectedEvidenceDigest: inspected.scope.evidenceDigest,
    });
    expect(dispatched.replayed).toBe(false);
    expect(dispatched.request.dispatchChannel).toBe('connector');
    expect(dispatched.request.queueBucket).toBe('agent_pending');
    expect(dispatched.request.runId).toMatch(/^verify-/);
    expect(dispatched.request.codexRunId).toMatch(/^verify-/);
    expect(dispatched.request.ackCount).toBe(0);

    // Duplicate delivery returns replayed=true without launching a second run
    const dup = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'task',
      occurrenceKey: 'occ-task-001',
      requestKey: 'req-task-001-retry',
    });
    expect(dup.replayed).toBe(true);
    expect(dup.request.id).toBe(dispatched.request.id);
    expect(state.dispatches).toHaveLength(1);

    // Simultaneous second occurrence on same task scope is rejected
    await expect(
      svc.dispatch(TASK_ID, ownerActor, {
        scopeKind: 'task',
        occurrenceKey: 'occ-task-002',
        requestKey: 'req-task-002',
      }),
    ).rejects.toThrow(ConflictFault);

    // Acknowledge once transitions queued -> running (agent_working), ackCount=1
    const ack1 = await svc.acknowledge(TASK_ID, dispatched.request.id, codexActor, {
      occurrenceKey: 'occ-task-001',
      startRun: true,
    });
    expect(ack1.replayed).toBe(false);
    expect(ack1.alreadyAcknowledged).toBe(false);
    expect(ack1.request.ackCount).toBe(1);
    expect(ack1.request.state).toBe('running');
    expect(ack1.request.queueBucket).toBe('agent_working');

    // Reconnect / duplicate ack returns replayed without second run
    const ack2 = await svc.acknowledge(TASK_ID, dispatched.request.id, codexActor, {
      occurrenceKey: 'occ-task-001',
      startRun: true,
    });
    expect(ack2.replayed).toBe(true);
    expect(ack2.alreadyAcknowledged).toBe(true);
    expect(ack2.request.ackCount).toBe(1);

    // Green build alone cannot pass as acceptance
    await expect(
      svc.reconcile(TASK_ID, dispatched.request.id, codexActor, { reason: 'green_build_only' }),
    ).rejects.toThrow(/green build/i);

    // Bare pass verdict without evidenceRefs is refused
    await expect(
      svc.recordVerdict(TASK_ID, dispatched.request.id, codexActor, {
        decision: 'pass',
        summary: 'Looks green',
        evidenceRefs: [],
      }),
    ).rejects.toThrow(InvalidRequestFault);

    // Independent pass verdict with Report evidence completes the Task
    const verdict = await svc.recordVerdict(TASK_ID, dispatched.request.id, codexActor, {
      decision: 'pass',
      summary: 'Verified all Task criteria and checked receipts independently',
      evidenceRefs: [{ type: 'report', id: REPORT_ID, summary: 'Verified test receipt' }],
    });
    expect(verdict.request.state).toBe('passed');
    expect(verdict.request.queueBucket).toBe('resolved');
    expect(state.task.status).toBe('completed');
    expect(state.streamEntries).toHaveLength(1);
  });

  test('2. Single-Subtask verification isolates verdict and NEVER completes siblings or parent Task', async () => {
    const state = makeFreshState();
    const svc = new TaskVerifyDispatchService(createStatefulMockPool(state));

    const inspected = await svc.inspectTarget(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
    });
    expect(inspected.scope.scopeKind).toBe('subtask');
    expect(inspected.scope.subtaskId).toBe(101);
    expect(inspected.scope.permittedActions).toEqual([
      'inspect',
      'approve_subtask',
      'reject_subtask',
      'escalate_subtask',
    ]);
    expect(inspected.scope.parentState.siblingStates).toEqual([{ id: 102, index: 1, status: 'in-progress' }]);

    const dispatched = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
      occurrenceKey: 'occ-sub-101',
      requestKey: 'req-sub-101',
    });
    await svc.acknowledge(TASK_ID, dispatched.request.id, codexActor, {
      occurrenceKey: 'occ-sub-101',
      startRun: true,
    });
    const passed = await svc.recordVerdict(TASK_ID, dispatched.request.id, codexActor, {
      decision: 'pass',
      summary: 'Subtask 101 endpoint validated in isolation',
      evidenceRefs: [{ type: 'test_receipt', id: 'jest-verifyDispatch89b72105' }],
    });
    expect(passed.request.state).toBe('passed');
    expect(state.subtasks.find((s) => s.id === 101)!.status).toBe('completed');
    // Sibling subtask 102 and parent Task MUST remain unchanged!
    expect(state.subtasks.find((s) => s.id === 102)!.status).toBe('in-progress');
    expect(state.task.status).toBe('review');
  });

  test('3. Blocks self-review at dispatch time and verdict time, and routes missing worker / offline device / human-only security approvals honestly', async () => {
    const state = makeFreshState();
    const svc = new TaskVerifyDispatchService(createStatefulMockPool(state));

    // Self-review at dispatch time
    state.task.verifier_principal_id = OWNER_ID;
    await expect(
      svc.dispatch(TASK_ID, ownerActor, {
        scopeKind: 'task',
        occurrenceKey: 'occ-self-01',
        requestKey: 'req-self-01',
      }),
    ).rejects.toThrow(ForbiddenFault);

    // Self-review when implementer wrote via session_task_links AFTER dispatch
    state.task.verifier_principal_id = CODEX_VERIFIER_ID;
    const d1 = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
      occurrenceKey: 'occ-self-verdict',
      requestKey: 'req-self-verdict',
    });
    state.sessionWrites.push({ task_id: TASK_ID, agent_id: CODEX_VERIFIER_ID });
    await expect(
      svc.recordVerdict(TASK_ID, d1.request.id, codexActor, {
        decision: 'pass',
        summary: 'Attempting self verdict',
        evidenceRefs: [{ type: 'test_receipt', id: 'self' }],
      }),
    ).rejects.toThrow(/self-review/i);

    // Clean state: Missing worker refuses blind Codex dispatch
    const s2 = makeFreshState();
    s2.task.owner_principal_id = null;
    s2.task.intended_assignee_principal_id = null;
    s2.task.status = 'in-progress';
    const svc2 = new TaskVerifyDispatchService(createStatefulMockPool(s2));
    await expect(
      svc2.dispatch(TASK_ID, ownerActor, {
        scopeKind: 'task',
        occurrenceKey: 'occ-noworker',
        requestKey: 'req-noworker',
      }),
    ).rejects.toThrow(/worker/i);

    // Owner-only / security / deployment stays human_only -> human_required and rejects Codex claim
    const s3 = makeFreshState();
    s3.task.title = 'Production deployment and security grant approval';
    const svc3 = new TaskVerifyDispatchService(createStatefulMockPool(s3));
    const humanItem = await svc3.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'task',
      occurrenceKey: 'occ-sec-01',
      requestKey: 'req-sec-01',
    });
    expect(humanItem.request.dispatchChannel).toBe('human_only');
    expect(humanItem.request.queueBucket).toBe('human_required');
    await expect(
      svc3.acknowledge(TASK_ID, humanItem.request.id, codexActor, { occurrenceKey: 'occ-sec-01' }),
    ).rejects.toThrow(ForbiddenFault);
    await expect(
      svc3.recordVerdict(TASK_ID, humanItem.request.id, codexActor, {
        decision: 'pass',
        summary: 'Agent attempting security approval',
        evidenceRefs: [{ type: 'report', id: REPORT_ID }],
      }),
    ).rejects.toThrow(ForbiddenFault);
    // Human owner resolves it cleanly
    const humanVerdict = await svc3.recordVerdict(TASK_ID, humanItem.request.id, humanOwnerActor, {
      decision: 'pass',
      summary: 'Owner manually verified deployment readiness',
      evidenceRefs: [{ type: 'report', id: REPORT_ID }],
    });
    expect(humanVerdict.request.state).toBe('passed');
  });

  test('4. Reconciles stale evidence, revoked credentials, role changes, owner interventions, and rejects vague rework feedback', async () => {
    const state = makeFreshState();
    const svc = new TaskVerifyDispatchService(createStatefulMockPool(state));

    // Stale evidence detected cleanly at verdict time and persisted to human_required
    const d1 = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
      occurrenceKey: 'occ-stale-01',
      requestKey: 'req-stale-01',
    });
    await svc.acknowledge(TASK_ID, d1.request.id, codexActor, { occurrenceKey: 'occ-stale-01', startRun: true });
    state.subtasks[0].updated_at = new Date(Date.now() + 5000);
    await expect(
      svc.recordVerdict(TASK_ID, d1.request.id, codexActor, {
        decision: 'pass',
        summary: 'Late verdict against old revision',
        evidenceRefs: [{ type: 'report', id: REPORT_ID }],
      }),
    ).rejects.toThrow(/stale/i);
    expect(state.dispatches[0].state).toBe('stale_evidence');
    expect(state.dispatches[0].queue_bucket).toBe('human_required');

    // Revoked credential at verdict time moves dispatch to revoked + human_required
    const sRev = makeFreshState();
    const svcRev = new TaskVerifyDispatchService(createStatefulMockPool(sRev));
    const dRev = await svcRev.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
      occurrenceKey: 'occ-rev-01',
      requestKey: 'req-rev-01',
    });
    sRev.credentials[0].revoked_at = new Date();
    await expect(
      svcRev.recordVerdict(TASK_ID, dRev.request.id, codexActor, {
        decision: 'pass',
        summary: 'Verdict with revoked cred',
        evidenceRefs: [{ type: 'report', id: REPORT_ID }],
      }),
    ).rejects.toThrow(/revoked/i);
    expect(sRev.dispatches[0].state).toBe('revoked');
    expect(sRev.dispatches[0].queue_bucket).toBe('human_required');

    // Reconnect after role change vs clean reconnect & owner intervention
    const sRec = makeFreshState();
    const svcRec = new TaskVerifyDispatchService(createStatefulMockPool(sRec));
    const dRec = await svcRec.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'task',
      occurrenceKey: 'occ-rec-01',
      requestKey: 'req-rec-01',
    });
    const cleanRec = await svcRec.reconcile(TASK_ID, dRec.request.id, codexActor, { reason: 'reconnect' });
    expect(cleanRec.reconciled).toBe(false);
    sRec.task.verifier_principal_id = OTHER_VERIFIER_ID;
    const roleChanged = await svcRec.reconcile(TASK_ID, dRec.request.id, codexActor, { reason: 'reconnect' });
    expect(roleChanged.reconciled).toBe(true);
    expect(roleChanged.request.state).toBe('role_changed');

    // Rework requires >= 12 chars specific feedback
    const sRej = makeFreshState();
    const svcRej = new TaskVerifyDispatchService(createStatefulMockPool(sRej));
    const dRej = await svcRej.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'task',
      occurrenceKey: 'occ-rej-01',
      requestKey: 'req-rej-01',
    });
    await expect(
      svcRej.recordVerdict(TASK_ID, dRej.request.id, codexActor, {
        decision: 'reject',
        summary: 'Needs fix',
        reworkFeedback: 'too short',
      }),
    ).rejects.toThrow(/specific feedback/i);
    const rejected = await svcRej.recordVerdict(TASK_ID, dRej.request.id, codexActor, {
      decision: 'reject',
      summary: 'Missing subtask isolation check',
      reworkFeedback: 'Add explicit parent Task untouched assertion in verifyDispatch test.',
    });
    expect(rejected.request.state).toBe('rejected');
    expect(sRej.task.status).toBe('in-progress');
    expect(sRej.task.attempt_count).toBe(1);
  });

  test('5. Action Center separates agent_pending, agent_working, and human_required without hiding unhandled work', async () => {
    const state = makeFreshState();
    const svc = new TaskVerifyDispatchService(createStatefulMockPool(state));

    // Pending dispatch (subtask 101)
    await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
      occurrenceKey: 'occ-bucket-01',
      requestKey: 'req-bucket-01',
    });
    // Working dispatch (subtask 102)
    const dWork = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 102,
      occurrenceKey: 'occ-bucket-02',
      requestKey: 'req-bucket-02',
    });
    await svc.acknowledge(TASK_ID, dWork.request.id, codexActor, { occurrenceKey: 'occ-bucket-02', startRun: true });
    // Human-required dispatch (whole Task security approval)
    await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'task',
      requiresOwnerOrSecurityApproval: true,
      humanApprovalReason: 'Owner release sign-off required',
      occurrenceKey: 'occ-bucket-03',
      requestKey: 'req-bucket-03',
    });

    const buckets = await svc.listOwnerBuckets();
    expect(buckets.counts).toEqual({ agentPending: 1, agentWorking: 1, humanRequired: 1 });
    expect(buckets.agentPending[0].scopeKey).toBe('subtask:101');
    expect(buckets.agentWorking[0].scopeKey).toBe('subtask:102');
    expect(buckets.humanRequired[0].dispatchChannel).toBe('human_only');
  });

  test('6. GET /notifications/actions/verify-buckets exposes owner triage buckets and route helpers classify verify-dispatch endpoints', async () => {
    const spy = jest.spyOn(NotificationActionsService.prototype, 'verifyBuckets').mockResolvedValue({
      counts: { agentPending: 1, agentWorking: 2, humanRequired: 1, totalUnhandled: 4 },
      agentPending: [],
      agentWorking: [],
      humanRequired: [],
    });

    expect(isVerifierRouteAct(`/tasks/${TASK_ID}/verify-dispatch/22222222-2222-4222-8222-222222222222/ack`, { method: 'POST', body: {} })).toBe(true);
    expect(isVerifierRouteAct(`/tasks/${TASK_ID}/verify-dispatch/22222222-2222-4222-8222-222222222222/reconcile`, { method: 'POST', body: {} })).toBe(true);
    expect(isVerifierRouteAct(`/tasks/${TASK_ID}/verify-dispatch/22222222-2222-4222-8222-222222222222/verdict`, { method: 'POST', body: {} })).toBe(true);
    expect(pointAuthorizationTarget('POST', `/tasks/${TASK_ID}/verify-dispatch`)?.action).toBe('write');
    expect(pointAuthorizationTarget('POST', `/tasks/${TASK_ID}/verify-dispatch/22222222-2222-4222-8222-222222222222/reconcile`)?.action).toBe('verify');
    expect(pointAuthorizationTarget('POST', `/tasks/${TASK_ID}/verify-dispatch/22222222-2222-4222-8222-222222222222/ack`)?.action).toBe('verify');
    expect(pointAuthorizationTarget('POST', `/tasks/${TASK_ID}/verify-dispatch/22222222-2222-4222-8222-222222222222/verdict`)?.action).toBe('verify');
    expect(pointAuthorizationTarget('GET', `/tasks/${TASK_ID}/verify-dispatch`)?.action).toBe('read');

    const app = express();
    app.use((req: any, _res, next) => {
      req.user = 'owner-human';
      req.userId = 'owner-human';
      req.principalId = OWNER_ID;
      req.principal = { id: OWNER_ID, kind: 'human', handle: 'owner-human', role: 'owner', status: 'active' };
      req.authMethod = 'session';
      req.scopes = ['tasks:read'];
      req.authorizationActor = {
        principalId: OWNER_ID,
        kind: 'human',
        role: 'owner',
        scopes: ['tasks:read'],
        isAdmin: true,
      };
      next();
    });
    app.use('/api/notifications', notificationsRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/notifications/actions/verify-buckets`);
      const body = await res.json() as Record<string, any>;
      expect(res.status).toBe(200);
      expect(body.counts).toEqual({ agentPending: 1, agentWorking: 2, humanRequired: 1, totalUnhandled: 4 });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    }
  });

  test('7. Enforces cross-project bucket isolation (B1), caller standing on dispatch/reconcile (B2), non-owner human refusal & strict validation (B3), and DB evidence validation', async () => {
    const state = makeFreshState();
    const mockPool = createStatefulMockPool(state);
    const svc = new TaskVerifyDispatchService(mockPool);

    const readOnlyCaller = {
      principalId: '77777777-1111-4111-8111-777777777777',
      handle: 'readonly-viewer',
      isHuman: true,
      isOwnerOrAdmin: false,
      scopes: ['tasks:read'],
    };
    const nonOwnerHuman = {
      principalId: '77777777-2222-4222-8222-777777777777',
      handle: 'non-owner-human',
      isHuman: true,
      isOwnerOrAdmin: false,
      scopes: ['tasks:read', 'tasks:verify'],
    };
    const nonOwnerImplementer = {
      principalId: OWNER_ID,
      handle: 'antigravity-dev',
      isHuman: false,
      isOwnerOrAdmin: false,
      scopes: ['tasks:read', 'tasks:write'],
    };

    // B2: read-only caller cannot dispatch
    await expect(
      svc.dispatch(TASK_ID, readOnlyCaller, {
        scopeKind: 'task',
        occurrenceKey: 'occ-ro-001',
        requestKey: 'req-ro-001',
      }),
    ).rejects.toThrow(ForbiddenFault);

    // Owner dispatches valid Codex CLI verification & human-only verification
    const codexDispatch = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
      occurrenceKey: 'occ-authz-01',
      requestKey: 'req-authz-01',
    });
    const humanDispatch = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'task',
      requiresOwnerOrSecurityApproval: true,
      humanApprovalReason: 'Production deploy approval',
      occurrenceKey: 'occ-authz-02',
      requestKey: 'req-authz-02',
    });

    // B2: read-only viewer & non-owner implementer cannot reconcile; verifier cannot call owner_intervention
    await expect(
      svc.reconcile(TASK_ID, codexDispatch.request.id, readOnlyCaller, { reason: 'owner_intervention' }),
    ).rejects.toThrow(ForbiddenFault);
    await expect(
      svc.reconcile(TASK_ID, codexDispatch.request.id, nonOwnerImplementer, { reason: 'stale_evidence' }),
    ).rejects.toThrow(ForbiddenFault);
    await expect(
      svc.reconcile(TASK_ID, codexDispatch.request.id, codexActor, { reason: 'owner_intervention' }),
    ).rejects.toThrow(ForbiddenFault);

    // B3: invalid reconcile reason / verdict decision rejected cleanly with 400 (never PG 23502 or silent escalate)
    await expect(
      svc.reconcile(TASK_ID, codexDispatch.request.id, ownerActor, { reason: 'bogus_reason' as any }),
    ).rejects.toThrow(InvalidRequestFault);
    await expect(
      svc.recordVerdict(TASK_ID, codexDispatch.request.id, codexActor, {
        decision: 'bogus_decision' as any,
        summary: 'Invalid decision',
      }),
    ).rejects.toThrow(InvalidRequestFault);

    // B3: non-owner human cannot pass human_only approval
    await expect(
      svc.recordVerdict(TASK_ID, humanDispatch.request.id, nonOwnerHuman, {
        decision: 'pass',
        summary: 'Non-owner human trying to approve deploy',
        evidenceRefs: [{ type: 'report', id: REPORT_ID }],
      }),
    ).rejects.toThrow(ForbiddenFault);

    // Nice-to-have: pass verdict with non-existent report ID rejected with 400
    await expect(
      svc.recordVerdict(TASK_ID, codexDispatch.request.id, codexActor, {
        decision: 'pass',
        summary: 'Passing with fabricated report UUID',
        evidenceRefs: [{ type: 'report', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
      }),
    ).rejects.toThrow(InvalidRequestFault);

    // B1: listOwnerBuckets & NotificationActionsService.verifyBuckets apply caller taskScope (never null)
    const foreignTaskId = '99999999-9999-4999-8999-999999999999';
    state.dispatches.push({
      ...state.dispatches[0],
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      task_id: foreignTaskId,
      scope_key: 'task',
      queue_bucket: 'human_required',
    });
    const scopedSql = {
      from: 'tasks scope_t',
      id: 'scope_t.id',
      render: (idx: number) => ({ sql: `scope_t.id = ANY($${idx}::uuid[])`, params: [[TASK_ID]] }),
    } as any;
    const scopedBuckets = await svc.listOwnerBuckets(scopedSql);
    expect(scopedBuckets.counts).toEqual({ agentPending: 1, agentWorking: 0, humanRequired: 1 });
    expect([...scopedBuckets.agentPending, ...scopedBuckets.humanRequired].some((d) => d.taskId === foreignTaskId)).toBe(false);

    // Confirm NotificationActionsService.verifyBuckets forwards viewer.taskScope rather than null
    const listSpy = jest.spyOn(NotificationActionsService.prototype, 'list').mockResolvedValue({
      items: [],
      counts: { decision: 0, verify: 0, stuck: 0, skill: 0, adjust: 0, credential_expiry: 0, connector_stale: 0, total: 0, unseen: 0 },
      capped: { decision: false, verify: false, stuck: false, skill: false, adjust: false, credential_expiry: false, connector_stale: false },
    });
    const bucketSvc = new NotificationActionsService(mockPool);
    const { taskVerifyDispatchService: defaultSvc } = await import('../services/TaskVerifyDispatchService');
    const origPool = (defaultSvc as any).pool;
    (defaultSvc as any).pool = mockPool;
    try {
      const vb = await bucketSvc.verifyBuckets({
        principalId: readOnlyCaller.principalId,
        isSession: true,
        taskScope: scopedSql,
        projectScope: null,
        hub: { principalId: readOnlyCaller.principalId, isRoot: false, administratorOk: false, principalKind: 'human', scopes: ['tasks:read'], actor: {} as any, authMethod: 'session' },
      });
      expect(vb.counts.totalUnhandled).toBe(2);
      expect(vb.humanRequired.some((item) => item.href.includes(foreignTaskId))).toBe(false);
    } finally {
      (defaultSvc as any).pool = origPool;
      listSpy.mockRestore();
    }
  });

  test('8. Routes any active non-Codex connector Verifier (connector-agnostic) and keeps human Verifier in human_only', async () => {
    const state = makeFreshState();
    state.task.verifier_principal_id = OTHER_VERIFIER_ID;
    state.credentials.push({
      id: '66666666-6666-4666-8666-666666666667',
      principal_id: OTHER_VERIFIER_ID,
      credential_type: 'api_key',
      expires_at: new Date(Date.now() + 86_400_000),
      revoked_at: null,
      created_at: new Date(),
    });
    state.frames.push({ principal_id: OTHER_VERIFIER_ID, received_at: new Date() });
    state.services.push({
      id: '55555555-5555-4555-8555-555555555556',
      slug: 'antigravity-verifier',
      name: 'Antigravity Verifier Connector',
      kind: 'connector',
      status: 'published',
      principal_id: OTHER_VERIFIER_ID,
      retired_at: null,
      current_descriptor_version: 1,
      descriptor: { runtime: { harness: 'antigravity' } },
      descriptor_retired_at: null,
      created_at: new Date(),
    });
    const svc = new TaskVerifyDispatchService(createStatefulMockPool(state));

    const inspected = await svc.inspectTarget(TASK_ID, ownerActor, { scopeKind: 'subtask', subtaskId: 101 });
    expect(inspected.recommendedChannel).toBe('connector');
    expect(inspected.eligibility.isCodexCliProfile).toBe(false);
    expect(inspected.eligibility.targetHarness).toBe('antigravity');
    expect(inspected.eligibility.executionConfig.connectorName).toBe('Antigravity Verifier Connector');

    const { feedEventService } = await import('../services/FeedEventService');
    const emitSpy = jest.mocked(feedEventService.emit);
    emitSpy.mockClear();

    const dispatched = await svc.dispatch(TASK_ID, ownerActor, {
      scopeKind: 'subtask',
      subtaskId: 101,
      occurrenceKey: 'occ-ag-sub-101',
      requestKey: 'req-ag-sub-101',
    });
    expect(dispatched.request.dispatchChannel).toBe('connector');
    expect(dispatched.request.runId).toMatch(/^verify-/);
    expect(dispatched.request.targetHarness).toBe('antigravity');
    expect(emitSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: 'subtask.review_requested' }));

    const agActor = {
      principalId: OTHER_VERIFIER_ID,
      handle: 'claude-shepherd',
      isHuman: false,
      isOwnerOrAdmin: false,
      scopes: ['tasks:read', 'tasks:verify'],
    };
    const acked = await svc.acknowledge(TASK_ID, dispatched.request.id, agActor, { occurrenceKey: 'occ-ag-sub-101', startRun: true });
    expect(acked.request.state).toBe('running');
    const verdict = await svc.recordVerdict(TASK_ID, dispatched.request.id, agActor, {
      decision: 'pass',
      summary: 'Non-Codex connector verified subtask cleanly',
      evidenceRefs: [{ type: 'report', id: REPORT_ID }],
    });
    expect(verdict.request.state).toBe('passed');
    expect(state.subtasks[0].status).toBe('completed');
    expect(state.task.status).toBe('review');

    // Human Verifier principal routes strictly to human_only
    const humanState = makeFreshState();
    const humanVerId = '99999999-1111-4111-8111-999999999999';
    humanState.principals.set(humanVerId, {
      id: humanVerId,
      kind: 'human',
      role: 'user',
      status: 'active',
      harness: null,
      handle: 'human-verifier',
      metadata: {},
      last_seen_at: new Date(),
    });
    humanState.task.verifier_principal_id = humanVerId;
    const svcHuman = new TaskVerifyDispatchService(createStatefulMockPool(humanState));
    const humanInsp = await svcHuman.inspectTarget(TASK_ID, ownerActor, { scopeKind: 'task' });
    expect(humanInsp.recommendedChannel).toBe('human_only');
  });
});
