import {
  TaskShepherdRecoveryService,
  SHEPHERD_RECOVERY_MAX_ATTEMPTS,
  type RecoveryActor,
} from '../services/TaskShepherdRecoveryService';
import { TaskReviewControlService, type ReviewControlActor } from '../services/TaskReviewControlService';
import { NotificationActionsService } from '../services/NotificationActionsService';
import { isShepherdRouteAct } from '../utils/taskRoleActShapes';
import { pointAuthorizationTarget } from '../middleware/sharedAuthorization';
import { connectorHoldRefuses } from '../utils/connectorHoldClassifier';
import { approvalHubService } from '../services/ApprovalHubService';
import { connectorDriftQueueService } from '../services/ConnectorDriftQueueService';
import { connectorSelectabilityService } from '../services/ConnectorSelectabilityService';

jest.mock('../services/AuditService', () => ({
  auditService: { record: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
}));

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const ASSIGNEE_ID = '33333333-3333-4333-8333-333333333333';
const VERIFIER_ID = '44444444-4444-4444-8444-444444444444';
const SHEPHERD_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_SHEPHERD_ID = '66666666-6666-4666-8666-666666666666';
const REPORT_ID = '77777777-7777-4777-8777-777777777777';
const SERVICE_ID = '88888888-8888-4888-8888-888888888888';
const DEP_TASK_ID = '99999999-9999-4999-8999-999999999999';

function makeActor(overrides: Partial<RecoveryActor> = {}): RecoveryActor {
  return {
    principalId: SHEPHERD_ID,
    handle: 'claude-shepherd',
    isHuman: false,
    mainConnector: false,
    accountPrincipalId: OWNER_ID,
    accountHandle: 'owner',
    isAccountOwner: false,
    isAdmin: false,
    scopes: ['tasks:read', 'tasks:shepherd'],
    ...overrides,
  };
}

function makeReviewActor(overrides: Partial<ReviewControlActor> = {}): ReviewControlActor {
  return {
    principalId: OWNER_ID,
    handle: 'owner',
    kind: 'human',
    boundTaskId: null,
    boundTaskRole: null,
    mainConnector: false,
    accountPrincipalId: OWNER_ID,
    accountHandle: 'owner',
    ownerOrAdmin: true,
    canRead: true,
    canWrite: true,
    canEditCriteria: true,
    ...overrides,
  };
}

interface MockState {
  task: Record<string, any>;
  principals: Map<string, Record<string, any>>;
  leases: Array<Record<string, any>>;
  sessionLinks: Array<Record<string, any>>;
  dependencies: Array<{ task_id: string; depends_on_task_id: string; title: string; status: string }>;
  refusals: Array<Record<string, any>>;
  reports: Set<string>;
  services: Map<string, Record<string, any>>;
  telemetryFrames: Array<{ principal_id: string; received_at: Date }>;
  escalations: Array<Record<string, any>>;
  episodes: Array<Record<string, any>>;
  attempts: Array<Record<string, any>>;
  streamEntries: Array<Record<string, any>>;
  feedEvents: Array<Record<string, any>>;
  seenMarks: Map<string, Date>;
}

function createStatefulMockPool(initialTask?: Partial<Record<string, any>>) {
  const state: MockState = {
    task: {
      id: TASK_ID,
      title: 'Recover stalled work safely',
      project_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'in-progress',
      auto_start: true,
      owner_principal_id: ASSIGNEE_ID,
      account_owner_principal_id: OWNER_ID,
      verifier_principal_id: VERIFIER_ID,
      shepherd_principal_id: SHEPHERD_ID,
      creator_principal_id: OWNER_ID,
      attempt_count: 1,
      max_retries: 3,
      run_attempt_count: 2,
      max_run_retries: 4,
      needs_review: false,
      blocked_reason: null,
      possibly_stalled_at: new Date(Date.now() - 45 * 60_000),
      possibly_stalled_reason: 'status_stale',
      updated_at: new Date(Date.now() - 45 * 60_000),
      created_at: new Date(Date.now() - 120 * 60_000),
      success_criteria: ['Criterion 1'],
      review_history: [],
      ...initialTask,
    },
    principals: new Map([
      [OWNER_ID, { id: OWNER_ID, kind: 'human', role: 'admin', status: 'active', harness: null, handle: 'owner', metadata: {} }],
      [ASSIGNEE_ID, { id: ASSIGNEE_ID, kind: 'agent', role: 'agent', status: 'active', harness: 'openclaw', handle: 'worker', metadata: {} }],
      [VERIFIER_ID, { id: VERIFIER_ID, kind: 'agent', role: 'reviewer', status: 'active', harness: 'openclaw', handle: 'verifier', metadata: {} }],
      [SHEPHERD_ID, { id: SHEPHERD_ID, kind: 'agent', role: 'orchestrator', status: 'active', harness: null, handle: 'claude-shepherd', metadata: { harness: 'claude-code', claudeCodeShepherd: true } }],
      [OTHER_SHEPHERD_ID, { id: OTHER_SHEPHERD_ID, kind: 'agent', role: 'orchestrator', status: 'active', harness: 'openclaw', handle: 'other-shepherd', metadata: { harness: 'openclaw' } }],
    ]),
    leases: [],
    sessionLinks: [],
    dependencies: [],
    refusals: [],
    reports: new Set([REPORT_ID]),
    services: new Map([[SERVICE_ID, { id: SERVICE_ID, status: 'draft', name: 'Runner Win11' }]]),
    telemetryFrames: [],
    escalations: [],
    episodes: [],
    attempts: [],
    streamEntries: [],
    feedEvents: [],
    seenMarks: new Map(),
  };

  let idSeq = 1;
  let feedCursor = 1;
  const nextUuid = () => {
    const hex = (idSeq++).toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${hex}`;
  };

  // Mutex serialize FOR UPDATE inside mock pool so concurrency races behave like PG row lock.
  let lockPromise: Promise<void> = Promise.resolve();

  const runQuery = async (sql: string, params: unknown[] = []): Promise<{ rows: any[]; rowCount: number }> => {
    const q = sql.trim();

    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.startsWith('SELECT pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 };
    }

    if (q.startsWith('SELECT * FROM tasks WHERE id = $1')) {
      return params[0] === state.task.id ? { rows: [{ ...state.task }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (q.includes('FROM task_execution_leases')) {
      const sorted = [...state.leases].sort((a, b) => b.acquired_at.getTime() - a.acquired_at.getTime());
      return { rows: sorted.slice(0, 1), rowCount: Math.min(sorted.length, 1) };
    }

    if (q.includes('FROM session_task_links')) {
      const sorted = [...state.sessionLinks].sort((a, b) => b.last_event_at.getTime() - a.last_event_at.getTime());
      return { rows: sorted, rowCount: sorted.length };
    }

    if (q.includes('FROM task_dependencies td')) {
      const open = state.dependencies
        .filter((d) => d.task_id === params[0] && d.status !== 'completed')
        .map((d) => ({ id: d.depends_on_task_id, title: d.title, status: d.status }));
      return { rows: open, rowCount: open.length };
    }

    if (q.includes('FROM task_dependencies WHERE task_id = $1::uuid AND depends_on_task_id = $2::uuid')) {
      const match = state.dependencies.filter((d) => d.task_id === params[0] && d.depends_on_task_id === params[1]);
      return { rows: match, rowCount: match.length };
    }

    if (q.includes('FROM task_stuck_escalations') && q.includes('request_key = $2')) {
      const found = state.escalations.filter((e) => e.task_id === params[0] && e.request_key === params[1]);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes('FROM task_stuck_escalations') && q.includes('resolved_at IS NULL') && q.includes('WHERE task_id = $1')) {
      const found = state.escalations.filter((e) => e.task_id === params[0] && e.resolved_at === null);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes('SELECT * FROM task_stuck_escalations WHERE id = $1 AND task_id = $2')) {
      const found = state.escalations.filter((e) => e.id === params[0] && e.task_id === params[1]);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes('FROM task_stuck_escalations WHERE task_id = $1 ORDER BY')) {
      const sorted = [...state.escalations].sort((a, b) => b.raised_at.getTime() - a.raised_at.getTime());
      return { rows: sorted, rowCount: sorted.length };
    }

    if (q.includes('FROM task_review_limit_extensions') || q.includes('FROM task_review_attempts') || q.includes('FROM subtasks WHERE task_id = $1')) {
      return { rows: [], rowCount: 0 };
    }

    if (q.includes("FROM task_stream_entries") && q.includes("task.refusal")) {
      return { rows: state.refusals.slice(-1), rowCount: Math.min(state.refusals.length, 1) };
    }

    if (q.includes('resumeRequestKey')) {
      const found = state.streamEntries.filter((e) => e.event_type === 'task.transitioned' && e.metadata?.resumeRequestKey === params[1]);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes("FROM task_stream_entries") && q.includes("event_type = 'task.transitioned'")) {
      const trans = state.streamEntries.filter((e) => e.event_type === 'task.transitioned' && e.metadata?.to === 'stuck');
      return { rows: trans.slice(-1), rowCount: Math.min(trans.length, 1) };
    }

    if (q.includes('SELECT 1 FROM task_stream_entries WHERE id = $1::uuid AND task_id = $2::uuid')) {
      const found = state.streamEntries.filter((e) => e.id === params[0] && e.task_id === params[1]);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes('SELECT id, kind, role, status, harness, handle, metadata') && q.includes('FROM principals WHERE id = $1')) {
      const p = state.principals.get(String(params[0]));
      return p ? { rows: [p], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (q.includes('SELECT id::text AS id, handle FROM principals')) {
      const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
      const rows = ids.map((id) => state.principals.get(id)).filter(Boolean).map((p: any) => ({ id: p.id, handle: p.handle }));
      return { rows, rowCount: rows.length };
    }

    if (q.includes('FROM task_shepherd_recovery_episodes') && q.includes("status IN ('open', 'escalated')")) {
      const active = state.episodes.filter((e) => e.task_id === params[0] && (e.status === 'open' || e.status === 'escalated'));
      return { rows: active, rowCount: active.length };
    }

    if (q.includes('FROM task_shepherd_recovery_episodes') && q.includes('ORDER BY episode_no DESC LIMIT 1')) {
      const sorted = [...state.episodes].sort((a, b) => b.episode_no - a.episode_no);
      return { rows: sorted.slice(0, 1), rowCount: Math.min(sorted.length, 1) };
    }

    if (q.includes('SELECT COALESCE(MAX(episode_no), 0)::int AS max_no FROM task_shepherd_recovery_episodes')) {
      const maxNo = state.episodes.reduce((m, e) => Math.max(m, e.episode_no), 0);
      return { rows: [{ max_no: maxNo }], rowCount: 1 };
    }

    if (q.includes('FROM task_shepherd_recovery_attempts WHERE episode_id = $1 AND notification_key = $2')) {
      const found = state.attempts.filter((a) => a.episode_id === params[0] && a.notification_key === params[1]);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes('FROM task_shepherd_recovery_attempts WHERE task_id = $1 AND request_key = $2')) {
      const found = state.attempts.filter((a) => a.task_id === params[0] && a.request_key === params[1]);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes('FROM task_shepherd_recovery_attempts') && q.includes('WHERE episode_id = $1')) {
      const found = state.attempts.filter((a) => a.episode_id === params[0]).sort((a, b) => a.attempt_no - b.attempt_no);
      return { rows: found, rowCount: found.length };
    }

    if (q.includes("FROM feed_events") && q.includes("name = 'task.stuck'")) {
      const found = state.feedEvents.filter((f) => f.object_id === params[0] && f.name === 'task.stuck');
      return { rows: found.slice(-1), rowCount: Math.min(found.length, 1) };
    }

    if (q.includes('FROM reports r')) {
      const rep = state.reports.has(String(params[0]));
      if (!rep) return { rows: [], rowCount: 0 };
      if (params[2]) {
        const sinceMs = Date.parse(String(params[2]));
        const repTime = state.task.reportUpdatedAt ? new Date(state.task.reportUpdatedAt).getTime() : Date.now();
        if (repTime < sinceMs) return { rows: [], rowCount: 0 };
      }
      return { rows: [{ ok: 1 }], rowCount: 1 };
    }

    if (q.includes('FROM services WHERE id = $1')) {
      const svc = state.services.get(String(params[0]));
      return svc ? { rows: [svc], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (q.includes('FROM telemetry_frames')) {
      const cutoff = Date.parse(String(params[1]));
      const ok = state.telemetryFrames.some((f) => f.principal_id === params[0] && f.received_at.getTime() >= cutoff);
      return ok ? { rows: [{ ok: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (q.startsWith('INSERT INTO task_shepherd_recovery_episodes')) {
      const ep = {
        id: nextUuid(),
        task_id: params[0],
        episode_no: Number(params[1]),
        status: 'open',
        trigger_kind: params[2],
        attempts_used: 0,
        max_attempts: 3,
        cooldown_until: null,
        remaining_blocker: null,
        next_eligible_action: null,
        escalated_escalation_id: null,
        verified_progress_kind: null,
        verified_progress_ref: null,
        verified_progress_at: null,
        verified_progress_by_principal_id: null,
        last_ack_at: null,
        last_ack_by_principal_id: null,
        opened_by_principal_id: params[3],
        opened_at: new Date(),
        closed_at: null,
        updated_at: new Date(),
      };
      state.episodes.push(ep);
      return { rows: [{ ...ep }], rowCount: 1 };
    }

    if (q.startsWith('INSERT INTO task_shepherd_recovery_attempts')) {
      const attemptNo = Number(params[2]);
      if (attemptNo < 1 || attemptNo > 3) {
        throw Object.assign(new Error('attempt_no check constraint violated'), { code: '23514' });
      }
      if (state.attempts.some((a) => a.episode_id === params[0] && a.attempt_no === attemptNo)) {
        throw Object.assign(new Error('uq_tsra_episode_attempt_no violated'), { code: '23505' });
      }
      if (state.attempts.some((a) => a.task_id === params[1] && a.request_key === params[3])) {
        throw Object.assign(new Error('uq_tsra_task_request_key violated'), { code: '23505' });
      }
      const row = {
        id: nextUuid(),
        episode_id: params[0],
        task_id: params[1],
        attempt_no: attemptNo,
        request_key: params[3],
        notification_key: params[4],
        actor_principal_id: params[5],
        actor_handle: params[6],
        actor_harness: params[7],
        action_kind: params[8],
        outcome: params[9],
        summary: params[10],
        question: params[11],
        remaining_blocker: params[12],
        next_eligible_action: params[13],
        evidence_refs: JSON.parse(String(params[14])),
        created_at: new Date(),
      };
      state.attempts.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (q.startsWith('UPDATE task_shepherd_recovery_episodes') && q.includes('last_ack_at = NOW()')) {
      const ep = state.episodes.find((e) => e.id === params[0]);
      if (ep) {
        ep.last_ack_at = new Date();
        ep.last_ack_by_principal_id = params[1];
        ep.updated_at = new Date();
      }
      return { rows: [], rowCount: ep ? 1 : 0 };
    }

    if (q.startsWith('UPDATE task_shepherd_recovery_episodes') && q.includes("status = 'escalated'")) {
      const ep = state.episodes.find((e) => e.id === params[0]);
      if (ep) {
        ep.attempts_used = Number(params[1]);
        ep.status = 'escalated';
        ep.cooldown_until = null;
        ep.remaining_blocker = params[2];
        ep.next_eligible_action = params[3];
        ep.escalated_escalation_id = params[4];
        ep.updated_at = new Date();
      }
      return { rows: [], rowCount: ep ? 1 : 0 };
    }

    if (q.startsWith('UPDATE task_shepherd_recovery_episodes') && q.includes("status = 'recovered'") && q.includes('WHERE task_id = $1')) {
      let count = 0;
      for (const ep of state.episodes) {
        if (ep.task_id === params[0] && (ep.status === 'open' || ep.status === 'escalated')) {
          ep.status = 'recovered';
          ep.cooldown_until = null;
          ep.remaining_blocker = null;
          ep.next_eligible_action = null;
          ep.verified_progress_kind = 'human_resumed';
          ep.verified_progress_ref = params[1];
          ep.verified_progress_at = new Date();
          ep.verified_progress_by_principal_id = params[2];
          ep.closed_at = new Date();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (q.startsWith('UPDATE task_shepherd_recovery_episodes') && q.includes("status = 'recovered'")) {
      const ep = state.episodes.find((e) => e.id === params[0]);
      if (ep) {
        if (q.includes('attempts_used = $2')) {
          ep.attempts_used = Number(params[1]);
          ep.verified_progress_kind = 'shepherd_recovery';
          ep.verified_progress_ref = params[2];
          ep.verified_progress_by_principal_id = params[3];
        } else {
          ep.verified_progress_kind = params[1];
          ep.verified_progress_ref = params[2];
          ep.verified_progress_by_principal_id = params[3];
        }
        ep.status = 'recovered';
        ep.cooldown_until = null;
        ep.remaining_blocker = null;
        ep.next_eligible_action = null;
        ep.verified_progress_at = new Date();
        ep.closed_at = new Date();
      }
      return { rows: [], rowCount: ep ? 1 : 0 };
    }

    if (q.startsWith('UPDATE task_shepherd_recovery_episodes') && q.includes('cooldown_until =')) {
      const ep = state.episodes.find((e) => e.id === params[0]);
      if (ep) {
        ep.attempts_used = Number(params[1]);
        ep.cooldown_until = params[2] ? new Date(String(params[2])) : null;
        ep.remaining_blocker = params[3];
        ep.next_eligible_action = params[4];
        ep.updated_at = new Date();
      }
      return { rows: [], rowCount: ep ? 1 : 0 };
    }

    if (q.startsWith('INSERT INTO task_stuck_escalations') && q.includes('origin,')) {
      const row = {
        id: nextUuid(),
        task_id: params[0],
        origin: params[1],
        status_before: params[2],
        reason: params[3],
        question: params[4],
        evidence: params[5],
        safe_next_step: params[6],
        blocker_category: params[7],
        required_authority_hint: params[8],
        target_service_id: params[9],
        support_guidance: null,
        grant_reference: null,
        raised_by_principal_id: params[10],
        raised_by_handle: params[11],
        request_key: params[12],
        raised_at: new Date(),
        response: null,
        responded_by_principal_id: null,
        responded_by_handle: null,
        responded_at: null,
        resolved_at: null,
        resolved_by_principal_id: null,
        resolved_by_handle: null,
      };
      state.escalations.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (q.startsWith('INSERT INTO task_stuck_escalations') && !q.includes('origin,')) {
      const row = {
        id: nextUuid(),
        task_id: params[0],
        origin: 'assignee_blocker',
        status_before: params[1],
        reason: params[2],
        question: params[3],
        evidence: params[4],
        safe_next_step: params[5],
        blocker_category: params[6] ?? null,
        required_authority_hint: params[7] ?? null,
        target_service_id: params[8] ?? null,
        support_guidance: null,
        grant_reference: null,
        raised_by_principal_id: params[9],
        raised_by_handle: params[10],
        request_key: params[11],
        raised_at: new Date(),
        response: null,
        responded_by_principal_id: null,
        responded_by_handle: null,
        responded_at: null,
        resolved_at: null,
        resolved_by_principal_id: null,
        resolved_by_handle: null,
      };
      state.escalations.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (q.startsWith('UPDATE task_stuck_escalations') && q.includes('SET response = $2')) {
      const esc = state.escalations.find((e) => e.id === params[0] && e.response === null);
      if (!esc) return { rows: [], rowCount: 0 };
      esc.response = params[1];
      esc.responded_by_principal_id = params[2];
      esc.responded_by_handle = params[3];
      esc.responded_at = new Date();
      esc.support_guidance = esc.support_guidance ?? params[4] ?? null;
      esc.grant_reference = esc.grant_reference ?? params[5] ?? null;
      return { rows: [{ ...esc }], rowCount: 1 };
    }

    if (q.startsWith('UPDATE task_stuck_escalations SET grant_reference = $2')) {
      const esc = state.escalations.find((e) => e.id === params[0]);
      if (esc) esc.grant_reference = params[1];
      return { rows: esc ? [esc] : [], rowCount: esc ? 1 : 0 };
    }

    if (q.startsWith('UPDATE task_stuck_escalations SET resolved_at = NOW()')) {
      const esc = state.escalations.find((e) => e.id === params[0]);
      if (esc) {
        esc.resolved_at = new Date();
        esc.resolved_by_principal_id = params[1];
        esc.resolved_by_handle = params[2];
      }
      return { rows: [], rowCount: esc ? 1 : 0 };
    }

    if (q.startsWith('UPDATE tasks') && q.includes("status = 'stuck'")) {
      state.task.status = 'stuck';
      state.task.blocked_reason = params[1];
      state.task.possibly_stalled_at = null;
      state.task.possibly_stalled_reason = null;
      state.task.updated_at = new Date();
      return { rows: [], rowCount: 1 };
    }

    if (q.startsWith('UPDATE tasks') && q.includes("status = 'todo'")) {
      state.task.status = 'todo';
      state.task.blocked_reason = null;
      state.task.needs_review = false;
      state.task.possibly_stalled_at = null;
      state.task.possibly_stalled_reason = null;
      state.task.updated_at = new Date();
      return { rows: [], rowCount: 1 };
    }

    if (q.startsWith('INSERT INTO task_stream_entries')) {
      const entry = {
        id: nextUuid(),
        task_id: params[0],
        event_type: q.match(/'(task\.[^']+)'/)?.[1] ?? 'task.event',
        content: params[1],
        author_principal_id: params[2],
        metadata: params[3] ?? {},
        created_at: new Date(),
      };
      state.streamEntries.push(entry);
      return { rows: [entry], rowCount: 1 };
    }

    if (q.startsWith('INSERT INTO feed_events')) {
      const jsonParam = params.find((p) => typeof p === 'string' && p.trim().startsWith('{')) as string | undefined;
      const ev = {
        cursor: feedCursor++,
        name: params[0],
        object_type: params[1],
        object_id: params[2],
        occurred_at: new Date(),
        payload: jsonParam ? JSON.parse(jsonParam) : (params.find((p) => typeof p === 'object' && p !== null) ?? {}),
      };
      state.feedEvents.push(ev);
      return { rows: [{ cursor: ev.cursor, occurred_at: ev.occurred_at }], rowCount: 1 };
    }

    if (q.includes('taskRoleNamings') || q.includes('task_role_namings') || q.includes('sync_task_readiness') || q.includes('task_dependencies WHERE')) {
      return { rows: [], rowCount: 0 };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockPool: any = {
    query: (sql: string, params?: unknown[]) => runQuery(sql, params),
    connect: async () => {
      // Serialize transactions so concurrent attempt races behave authentically under FOR UPDATE.
      let releaseLock!: () => void;
      const myTurn = lockPromise;
      lockPromise = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await myTurn;
      return {
        query: (sql: string, params?: unknown[]) => runQuery(sql, params),
        release: () => releaseLock(),
      };
    },
  };

  return { state, mockPool };
}

describe('Task 1083e8af — Shepherd bounded recovery & escalation controls', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('1. Preflight cleanly classifies & protects active sessions, deliberate parks, dependencies, and permission refusals', async () => {
    const { state, mockPool } = createStatefulMockPool();
    const svc = new TaskShepherdRecoveryService(mockPool);
    const shepherd = makeActor();

    // Active lease blocks takeover
    state.leases.push({
      id: 'lease-1', harness: 'hermes', session_key: 'sess-live', status: 'active',
      acquired_at: new Date(), heartbeat_at: new Date(), expires_at: new Date(Date.now() + 600_000),
    });
    const activeInspect = await svc.inspect(TASK_ID, shepherd);
    expect(activeInspect.condition).toBe('active_session');
    expect(activeInspect.eligibleForAttempt).toBe(false);
    await expect(svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge', summary: 'Check lease', requestKey: 'req-active-001',
    })).rejects.toMatchObject({ code: 'ACTIVE_SESSION_PROTECTED', status: 409 });

    // Expired lease -> inactivity_in_progress
    state.leases[0].status = 'expired';
    state.leases[0].expires_at = new Date(Date.now() - 60_000);
    const staleInspect = await svc.inspect(TASK_ID, shepherd);
    expect(staleInspect.condition).toBe('inactivity_in_progress');
    expect(staleInspect.eligibleForAttempt).toBe(true);

    // Deliberate park (todo + auto_start = false)
    state.task.status = 'todo';
    state.task.auto_start = false;
    state.task.owner_principal_id = null;
    await expect(svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'unclaimed_todo_rearm', summary: 'Try resume park', requestKey: 'req-park-0001',
    })).rejects.toMatchObject({ code: 'DELIBERATE_PARK_PROTECTED', status: 409 });

    // Dependency block
    state.task.auto_start = true;
    state.dependencies.push({ task_id: TASK_ID, depends_on_task_id: DEP_TASK_ID, title: 'Prereq', status: 'in-progress' });
    await expect(svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'unclaimed_todo_rearm', summary: 'Bypass dep', requestKey: 'req-dep-00001',
    })).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED', status: 409 });

    // Permission refusal is never retried
    state.dependencies.length = 0;
    state.refusals.push({ event_type: 'task.refusal', metadata: { code: 'POLICY_REFUSED' }, created_at: new Date() });
    await expect(svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'unclaimed_todo_rearm', summary: 'Retry refusal', requestKey: 'req-refusal-01',
    })).rejects.toMatchObject({ code: 'REFUSAL_NOT_RETRIED', status: 409 });
  });

  test('2. Preserves worker/verifier roles, requires verified Claude Code Shepherd, requires evidence, limits unattended rearm to unclaimed To Do, and uses narrowest tasks:shepherd authority', async () => {
    const { state, mockPool } = createStatefulMockPool({
      status: 'in-progress',
      owner_principal_id: ASSIGNEE_ID,
    });
    const svc = new TaskShepherdRecoveryService(mockPool);

    // Narrowest credential posture: tasks:shepherd passes route act shape without tasks:write; held connector still refused
    expect(SHEPHERD_RECOVERY_MAX_ATTEMPTS).toBe(3);
    expect(isShepherdRouteAct(`/tasks/${TASK_ID}/shepherd-recovery/attempts`, { method: 'POST', body: { actionKind: 'diagnostic_nudge' } })).toBe(true);
    expect(isShepherdRouteAct(`/tasks/${TASK_ID}/shepherd-recovery/ack`, { method: 'POST', body: {} })).toBe(true);
    expect(pointAuthorizationTarget('GET', `/tasks/${TASK_ID}/shepherd-recovery`)).toMatchObject({ action: 'read' });
    expect(pointAuthorizationTarget('POST', `/tasks/${TASK_ID}/shepherd-recovery/attempts`)).toMatchObject({ action: 'shepherd' });
    expect(pointAuthorizationTarget('POST', `/tasks/${TASK_ID}/shepherd-recovery/progress`)).toMatchObject({ action: 'verify', alternativeAction: 'shepherd' });
    expect(connectorHoldRefuses('POST', `/tasks/${TASK_ID}/shepherd-recovery/attempts`, {})).toBe(true);

    // Role conflicts: assignee and independent verifier cannot act as Shepherd
    await expect(svc.recordAttempt(TASK_ID, makeActor({ principalId: ASSIGNEE_ID, handle: 'worker' }), {
      actionKind: 'diagnostic_nudge', summary: 'Self shepherd', requestKey: 'req-role-0001',
    })).rejects.toMatchObject({ code: 'SHEPHERD_ROLE_CONFLICT', status: 403 });
    await expect(svc.recordAttempt(TASK_ID, makeActor({ principalId: VERIFIER_ID, handle: 'verifier' }), {
      actionKind: 'diagnostic_nudge', summary: 'Verifier shepherd', requestKey: 'req-role-0002',
    })).rejects.toMatchObject({ code: 'SHEPHERD_ROLE_CONFLICT', status: 403 });

    // Non-Claude-Code connector Shepherd (connector-agnostic Slice D) succeeds when active & non-held
    state.task.shepherd_principal_id = OTHER_SHEPHERD_ID;
    const otherShepherdResult = await svc.recordAttempt(TASK_ID, makeActor({ principalId: OTHER_SHEPHERD_ID, handle: 'other-shepherd' }), {
      actionKind: 'diagnostic_nudge', summary: 'Non-Claude connector diagnostic nudge succeeded', requestKey: 'req-harness-01',
    });
    expect(otherShepherdResult.attempt.attemptNo).toBe(1);
    expect(otherShepherdResult.attempt.actorPrincipalId).toBe(OTHER_SHEPHERD_ID);
    state.attempts = [];
    state.episodes = [];

    // Eligible Claude Code Shepherd must supply verified evidence for factual_answer
    state.task.shepherd_principal_id = SHEPHERD_ID;
    await expect(svc.recordAttempt(TASK_ID, makeActor(), {
      actionKind: 'factual_answer', summary: 'Guessing answer without ref', requestKey: 'req-noev-0001',
    })).rejects.toMatchObject({ code: 'VERIFIED_EVIDENCE_REQUIRED', status: 400 });

    // Valid linked report evidence succeeds
    const r1 = await svc.recordAttempt(TASK_ID, makeActor(), {
      actionKind: 'factual_answer',
      outcome: 'progressed',
      summary: 'Answered factual build path from linked handover report',
      evidenceRefs: [{ type: 'report', id: REPORT_ID, label: 'Build path report' }],
      requestKey: 'req-fact-00001',
    });
    expect(r1.attempt.attemptNo).toBe(1);

    // Unattended re-arm refused on assigned / in-progress work, allowed only on unclaimed To Do
    await expect(svc.recordAttempt(TASK_ID, makeActor(), {
      actionKind: 'unclaimed_todo_rearm', summary: 'Cannot rearm in-progress assigned task', requestKey: 'req-rearm-fail1',
    })).rejects.toMatchObject({ code: 'UNCLAIMED_TODO_REARM_ONLY', status: 409 });

    state.task.status = 'todo';
    state.task.owner_principal_id = null;
    state.task.auto_start = true;
    const r2 = await svc.recordAttempt(TASK_ID, makeActor(), {
      actionKind: 'unclaimed_todo_rearm',
      outcome: 'recovered',
      summary: 'Re-armed stalled unclaimed To Do task',
      requestKey: 'req-rearm-ok01',
    });
    expect(r2.attempt.attemptNo).toBe(2);
    expect(r2.recovery.activeEpisode).toBeNull();
  });

  test('3 & 4. Polls/acks/cooldowns do not count; duplicates across restarts are idempotent; concurrent 4th attempt excluded; 3rd failure escalates & seen never suppresses', async () => {
    const { state, mockPool } = createStatefulMockPool({ status: 'in-progress' });
    const svc = new TaskShepherdRecoveryService(mockPool);
    const shepherd = makeActor();

    // Non-counting poll & ack
    await svc.inspect(TASK_ID, shepherd);
    const ackRes = await svc.acknowledge(TASK_ID, shepherd, 'Checking worker heartbeat');
    expect(ackRes.attemptsUsed).toBe(0);

    // Attempt 1 with cooldown -> during cooldown attempts fail without counting
    const a1 = await svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Attempt 1 diagnostic ping',
      remainingBlocker: 'Worker silent after build step',
      nextEligibleAction: 'Verify port conflict or escalate',
      cooldownSeconds: 120,
      requestKey: 'req-ep1-att-01',
      notificationKey: 'notif-001',
    });
    expect(a1.recovery.attemptsUsed).toBe(1);
    expect(a1.recovery.inCooldown).toBe(true);
    await expect(svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge', summary: 'During cooldown', requestKey: 'req-ep1-cool01',
    })).rejects.toMatchObject({ code: 'RECOVERY_COOLDOWN_ACTIVE', status: 409 });
    expect((await svc.inspect(TASK_ID, shepherd)).attemptsUsed).toBe(1);

    // Duplicate requestKey across simulated restart + duplicate notificationKey
    const svcAfterRestart = new TaskShepherdRecoveryService(mockPool);
    const replayReq = await svcAfterRestart.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge', outcome: 'no_progress', summary: 'Retry req', requestKey: 'req-ep1-att-01',
    });
    expect(replayReq.replayed).toBe(true);
    expect(replayReq.recovery.attemptsUsed).toBe(1);

    const replayNotif = await svcAfterRestart.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge', outcome: 'no_progress', summary: 'Dup notif', requestKey: 'req-ep1-dup', notificationKey: 'notif-001',
    });
    expect(replayNotif.replayed).toBe(true);
    expect(replayNotif.recovery.attemptsUsed).toBe(1);

    // Expire cooldown, run Attempt 2, then Attempt 3 + concurrent 4th race
    state.episodes[0].cooldown_until = new Date(Date.now() - 1000);
    await svcAfterRestart.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge', outcome: 'no_progress', summary: 'Attempt 2 still silent', requestKey: 'req-ep1-att-02',
    });

    const [c3, c4] = await Promise.allSettled([
      svcAfterRestart.recordAttempt(TASK_ID, shepherd, {
        actionKind: 'diagnostic_nudge',
        outcome: 'no_progress',
        summary: 'Attempt 3 exhausted recovery',
        question: 'Can a human inspect the stuck build host and restart?',
        remainingBlocker: 'Host unresponsive after 3 checks',
        requestKey: 'req-ep1-att-03',
      }),
      svcAfterRestart.recordAttempt(TASK_ID, shepherd, {
        actionKind: 'diagnostic_nudge',
        outcome: 'no_progress',
        summary: 'Concurrent 4th attempt must be blocked',
        requestKey: 'req-ep1-att-04',
      }),
    ]);

    const fulfilled = [c3, c4].filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled');
    const rejected = [c3, c4].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'RECOVERY_ATTEMPTS_EXHAUSTED', status: 409 });

    const escalated = fulfilled[0].value;
    expect(escalated.recovery.attemptsUsed).toBe(3);
    expect(escalated.escalationId).toBeTruthy();
    expect(state.task.status).toBe('stuck');
    expect(state.escalations[0].origin).toBe('shepherd_recovery_exhausted');
    expect(state.feedEvents.some((f) => f.name === 'task.stuck' && f.payload?.status === 'stuck')).toBe(true);

    // Review & run retry counters remained strictly separate and untouched!
    expect(state.task.attempt_count).toBe(1);
    expect(state.task.run_attempt_count).toBe(2);

    // Verified progress cannot reset while Stuck / open escalation exists
    await expect(svcAfterRestart.markVerifiedProgress(TASK_ID, shepherd, {
      progressKind: 'status_transition', progressRef: 'bad-reset', requestKey: 'req-bad-reset1',
    })).rejects.toMatchObject({ code: 'TASK_STILL_STUCK', status: 409 });

    // Human answers & resumes -> episode closes and next stall starts cleanly at 0/3 (episode 2)
    const reviewCtrl = new TaskReviewControlService(mockPool);
    await reviewCtrl.respond(TASK_ID, escalated.escalationId, makeReviewActor(), {
      response: 'Restarted runner host; safe to resume',
      requestKey: 'req-human-ans1',
    });
    await reviewCtrl.resume(TASK_ID, makeReviewActor(), {
      guidance: 'Host back online; retry from build step',
      requestKey: 'req-human-res1',
    });
    const afterResume = await svcAfterRestart.inspect(TASK_ID, shepherd);
    expect(afterResume.attemptsUsed).toBe(0);
    expect(afterResume.latestEpisode?.status).toBe('recovered');
    expect(afterResume.latestEpisode?.verifiedProgressKind).toBe('human_resumed');

    // NotificationActionsService: active escalation routes to responsible human (not Shepherd) and seen never suppresses
    jest.spyOn(approvalHubService, 'list').mockResolvedValue([]);
    jest.spyOn(connectorDriftQueueService, 'adjustSummaries').mockResolvedValue([]);
    const seenAt = new Date('2026-12-13T08:00:00Z');
    const escAt = new Date('2026-12-13T08:10:00Z');
    const notifMockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('FROM principals WHERE parent_principal_id')) return { rows: [{ id: SHEPHERD_ID }] };
        if (sql.includes('FROM tasks st')) {
          expect(sql).toContain('CASE WHEN open_esc.origin IS NOT NULL THEN NULL ELSE st.shepherd_principal_id END');
          expect(sql).not.toContain("OR st.status = 'stuck'");
          return {
            rows: [{
              id: TASK_ID,
              title: 'Recover stalled work safely',
              project_id: state.task.project_id,
              status: 'stuck',
              since: escAt,
              since_us: String(escAt.getTime() * 1000),
              reason: 'shepherd_recovery_exhausted',
              escalation_origin: 'shepherd_recovery_exhausted',
              blocker_category: 'decision_needed',
              escalation_question: 'Can a human inspect the stuck build host and restart?',
              shepherd_attempts_used: 3,
            }],
          };
        }
        if (sql.includes('FROM notification_action_seen')) {
          return { rows: [{ item_key: `stuck:${TASK_ID}`, since: seenAt }] };
        }
        if (sql.includes('SELECT') && sql.includes('p.name')) return { rows: [] };
        return { rows: [] };
      },
    };
    const notifSvc = new NotificationActionsService(notifMockPool);
    const listRes = await notifSvc.list({
      principalId: OWNER_ID,
      isSession: true,
      hub: { actor: { principalId: OWNER_ID } as any, principalId: OWNER_ID, isRoot: false, administratorOk: true, principalKind: 'human', scopes: ['tasks:read'] } as any,
      taskScope: { from: 'tasks t', id: 't.id', render: () => ({ sql: 'TRUE', params: [] }) } as any,
      projectScope: { from: 'projects p', id: 'p.id', render: () => ({ sql: 'TRUE', params: [] }) } as any,
    });
    expect(listRes.counts.stuck).toBe(1);
    // Seen mark for an older timestamp (08:00) never suppresses the item AND marks the newer escalation (08:10) unseen!
    expect(listRes.items[0].seen).toBe(false);
    expect(listRes.items[0].detail).toMatchObject({
      origin: 'shepherd_recovery_exhausted',
      shepherdAttemptsUsed: 3,
      shepherdAttemptsMax: 3,
    });
  });

  test('5. Direct implementer Stuck (access_missing / device_offline) skips 3 Shepherd retries, notifies human, preserves grant/guidance, and verifies availability before resume', async () => {
    const { state, mockPool } = createStatefulMockPool({ status: 'in-progress' });
    const reviewCtrl = new TaskReviewControlService(mockPool);
    const recoverySvc = new TaskShepherdRecoveryService(mockPool);
    jest.spyOn(connectorSelectabilityService, 'assertTaskSelectionsValid').mockResolvedValue();

    // Implementer directly marks Stuck for device_offline without burning Shepherd retries
    const raised = await reviewCtrl.raiseStuck(
      TASK_ID,
      makeReviewActor({ principalId: ASSIGNEE_ID, handle: 'worker', ownerOrAdmin: false, kind: 'agent' }),
      {
        reason: 'Windows build runner is offline',
        question: 'Please bring Runner Win11 online before resuming',
        evidence: 'No heartbeat since 08:00',
        safeNextStep: 'Verify service published & telemetry heartbeat active',
        blockerCategory: 'device_offline',
        requiredAuthorityHint: 'Runner Win11 published + telemetry active',
        targetServiceId: SERVICE_ID,
        requestKey: 'req-impl-dev-01',
      },
    );
    expect(raised.escalation.blockerCategory).toBe('device_offline');
    expect(state.task.status).toBe('stuck');
    expect((await recoverySvc.inspect(TASK_ID, makeActor())).attemptsUsed).toBe(0);
    expect(state.task.attempt_count).toBe(1);
    expect(state.task.run_attempt_count).toBe(2);

    // Owner responds with supportGuidance + grantReference
    const answered = await reviewCtrl.respond(TASK_ID, raised.escalation.id, makeReviewActor(), {
      response: 'Runner Win11 restarted; confirm availability before resume',
      supportGuidance: 'Check telemetry frame heartbeat < 9m',
      grantReference: 'warrant:win11-access-01',
      requestKey: 'req-ans-dev-01',
    });
    expect(answered.escalation.supportGuidance).toBe('Check telemetry frame heartbeat < 9m');
    expect(answered.escalation.grantReference).toBe('warrant:win11-access-01');

    // Resume MUST fail while service is still 'draft' (offline)
    await expect(reviewCtrl.resume(TASK_ID, makeReviewActor(), {
      guidance: 'Try resume early',
      requestKey: 'req-res-fail-01',
    })).rejects.toMatchObject({ code: 'DEVICE_AVAILABILITY_UNCONFIRMED', status: 409 });

    // Even when service is published, refuse if no live telemetry frame and confirmAvailability=false
    state.services.set(SERVICE_ID, { id: SERVICE_ID, status: 'published', name: 'Runner Win11' });
    await expect(reviewCtrl.resume(TASK_ID, makeReviewActor(), {
      guidance: 'Still no heartbeat',
      requestKey: 'req-res-fail-02',
    })).rejects.toMatchObject({ code: 'DEVICE_AVAILABILITY_UNCONFIRMED', status: 409 });

    // Once fresh telemetry heartbeat arrives, resume succeeds cleanly!
    state.telemetryFrames.push({ principal_id: ASSIGNEE_ID, received_at: new Date() });
    const resumed = await reviewCtrl.resume(TASK_ID, makeReviewActor(), {
      guidance: 'Runner online and verified via heartbeat',
      requestKey: 'req-res-ok-01',
    });
    expect(resumed.status).toBe('todo');
    expect(state.task.status).toBe('todo');
  });

  test('4b. Early Shepherd escalation immediately transitions to Stuck & human queue without 3 failed retries', async () => {
    const { state, mockPool } = createStatefulMockPool({ status: 'in-progress' });
    const svc = new TaskShepherdRecoveryService(mockPool);
    const early = await svc.recordAttempt(TASK_ID, makeActor(), {
      actionKind: 'early_escalation',
      blockerCategory: 'access_missing',
      summary: 'Task requires secret staging key that only the human owner holds',
      question: 'Please grant staging API access via separate credential grant',
      requiredAuthorityHint: 'staging-api-write',
      requestKey: 'req-early-esc-1',
    });
    expect(early.recovery.attemptsUsed).toBe(1);
    expect(early.escalationId).toBeTruthy();
    expect(state.task.status).toBe('stuck');
    expect(state.escalations[0].origin).toBe('shepherd_early_escalation');
    expect(state.escalations[0].blocker_category).toBe('access_missing');

    // Resume refuses access_missing until grantReference or confirmAvailability is provided
    const reviewCtrl = new TaskReviewControlService(mockPool);
    await reviewCtrl.respond(TASK_ID, early.escalationId!, makeReviewActor(), {
      response: 'Approved in principle; waiting grant reference',
      requestKey: 'req-early-resp1',
    });
    await expect(reviewCtrl.resume(TASK_ID, makeReviewActor(), {
      guidance: 'Try resume without grant',
      requestKey: 'req-early-res-fail',
    })).rejects.toMatchObject({ code: 'ACCESS_AVAILABILITY_UNCONFIRMED', status: 409 });

    const okResume = await reviewCtrl.resume(TASK_ID, makeReviewActor(), {
      guidance: 'Separate access grant recorded cleanly',
      grantReference: 'warrant:staging-api-99',
      requestKey: 'req-early-res-ok',
    });
    expect(okResume.status).toBe('todo');
    expect(state.escalations[0].grant_reference).toBe('warrant:staging-api-99');
  });

  test('3b. markVerifiedProgress blocks assignee self-reset, non-owner human writers, and unverified progressRefs; only real verified progress resets episode', async () => {
    const { state, mockPool } = createStatefulMockPool({ status: 'in-progress' });
    const svc = new TaskShepherdRecoveryService(mockPool);
    const shepherd = makeActor();

    await svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Attempt 1 failed',
      requestKey: 'req-reset-att1',
    });
    await svc.recordAttempt(TASK_ID, shepherd, {
      actionKind: 'diagnostic_nudge',
      outcome: 'no_progress',
      summary: 'Attempt 2 failed',
      requestKey: 'req-reset-att2',
    });
    expect((await svc.inspect(TASK_ID, shepherd)).attemptsUsed).toBe(2);

    // Worker/assignee cannot self-reset
    await expect(svc.markVerifiedProgress(TASK_ID, makeActor({ principalId: ASSIGNEE_ID, handle: 'worker', isAccountOwner: false, isAdmin: false }), {
      progressKind: 'report_saved',
      progressRef: REPORT_ID,
      requestKey: 'req-self-reset1',
    })).rejects.toMatchObject({ code: 'RECOVERY_SELF_RESET_FORBIDDEN', status: 403 });

    // Non-owner human writer cannot bypass authority
    await expect(svc.markVerifiedProgress(TASK_ID, makeActor({ principalId: '99999999-1111-4111-8111-111111111111', handle: 'other-human', isHuman: true, isAccountOwner: false, isAdmin: false }), {
      progressKind: 'report_saved',
      progressRef: REPORT_ID,
      requestKey: 'req-human-reset1',
    })).rejects.toMatchObject({ code: 'RECOVERY_PROGRESS_FORBIDDEN', status: 403 });

    // Even assigned Shepherd cannot reset with an unverified / non-existent progressRef or invalid progressKind
    await expect(svc.markVerifiedProgress(TASK_ID, shepherd, {
      progressKind: 'bogus_kind' as any,
      progressRef: REPORT_ID,
      requestKey: 'req-bad-kind1',
    })).rejects.toMatchObject({ code: 'RECOVERY_INVALID_PROGRESS_KIND', status: 400 });

    await expect(svc.markVerifiedProgress(TASK_ID, shepherd, {
      progressKind: 'report_saved',
      progressRef: '00000000-0000-4000-8000-000000000999',
      requestKey: 'req-unverified1',
    })).rejects.toMatchObject({ code: 'UNVERIFIED_PROGRESS_REF', status: 409 });

    // Old pre-episode report timestamp is rejected too; fresh post-episode report resets cleanly
    state.task.reportUpdatedAt = new Date(Date.now() - 3600_000);
    await expect(svc.markVerifiedProgress(TASK_ID, shepherd, {
      progressKind: 'report_saved',
      progressRef: REPORT_ID,
      requestKey: 'req-stale-rep1',
    })).rejects.toMatchObject({ code: 'UNVERIFIED_PROGRESS_REF', status: 409 });

    state.task.reportUpdatedAt = new Date(Date.now() + 5000);
    const resetOk = await svc.markVerifiedProgress(TASK_ID, shepherd, {
      progressKind: 'report_saved',
      progressRef: REPORT_ID,
      requestKey: 'req-valid-rep1',
    });
    expect(resetOk.closed).toBe(true);
    expect(resetOk.recovery.attemptsUsed).toBe(0);
    expect(resetOk.recovery.latestEpisode?.status).toBe('recovered');
  });
});
