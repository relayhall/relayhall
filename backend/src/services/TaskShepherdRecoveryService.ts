/**
 * TaskShepherdRecoveryService — Task 1083e8af:
 * Bounded, authorized Claude Code Shepherd recovery (up to 3 attempts per episode)
 * before human escalation.
 *
 * Core invariants:
 *   1. Preflight separates true Stuck status, inactivity on In Progress,
 *      stalled dispatch, active sessions/leases, deliberate parks, dependency
 *      blocks, permission/approval refusals, and open human decisions.
 *   2. Never takes over an active session, resumes a deliberate park, retries a
 *      permission/approval refusal, or bypasses a permission gate.
 *   3. Preserves worker (assignee) and independent reviewer (verifier) separation:
 *      neither assignee nor verifier may execute Shepherd recovery on the same Task.
 *   4. Only an eligible Claude Code Shepherd with assigned Shepherd authority
 *      may run bounded recovery; unattended re-arm stays restricted to unclaimed To Do.
 *   5. Strictly counts at most 3 attempts per episode (excluding concurrent and
 *      4th attempts at DB level). Polls, acknowledgements, cooldown blocks,
 *      and direct implementer Stuck escalations NEVER consume an attempt.
 *   6. Escalates to the human queue on the 3rd failed attempt or earlier when
 *      human decision is required or no authorized recovery exists; resets back
 *      to 0/3 ONLY after verified progress.
 */
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import {
  ConflictFault,
  ForbiddenFault,
  InvalidRequestFault,
  NotFoundFault,
} from '../utils/httpErrors';
import { TELEMETRY_STALE_MS, TASK_STUCK_STALE_MINUTES } from './TelemetryService';
import { feedEventService } from './FeedEventService';
import { auditService } from './AuditService';
import { syncTaskReadiness } from '../utils/taskReadiness';

export const SHEPHERD_RECOVERY_MAX_ATTEMPTS = 3;
export const SHEPHERD_COOLDOWN_MAX_SECONDS = 900;
const VALID_ACTION_KINDS = new Set<RecoveryActionKind>([
  'factual_answer',
  'precision_question',
  'unclaimed_todo_rearm',
  'diagnostic_nudge',
  'early_escalation',
]);
const VALID_OUTCOMES = new Set<RecoveryOutcome>(['recovered', 'progressed', 'no_progress', 'escalated']);
const VALID_BLOCKER_CATEGORIES = new Set<BlockerCategory>([
  'decision_needed',
  'access_missing',
  'device_offline',
  'external_blocker',
]);
const VALID_PROGRESS_KINDS = new Set<VerifiedProgressInput['progressKind']>([
  'status_transition',
  'report_saved',
  'subtask_progress',
  'lease_acquired',
  'human_resumed',
]);
const REQUEST_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const NOTIFICATION_KEY = /^[A-Za-z0-9._:-]{4,128}$/;
const TEXT_MAX = 4000;
const SHORT_MAX = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WorkCondition =
  | 'true_stuck'
  | 'inactivity_in_progress'
  | 'stalled_dispatch'
  | 'active_session'
  | 'deliberate_park'
  | 'dependency_blocked'
  | 'permission_refusal'
  | 'human_decision_pending'
  | 'terminal_or_review'
  | 'healthy';

export type RecoveryTriggerKind = 'true_stuck' | 'inactivity_in_progress' | 'stalled_dispatch';

export type RecoveryActionKind =
  | 'factual_answer'
  | 'precision_question'
  | 'unclaimed_todo_rearm'
  | 'diagnostic_nudge'
  | 'early_escalation';

export type RecoveryOutcome = 'recovered' | 'progressed' | 'no_progress' | 'escalated';

export type BlockerCategory =
  | 'decision_needed'
  | 'access_missing'
  | 'device_offline'
  | 'external_blocker';

export interface RecoveryActor {
  principalId: string | null;
  handle: string;
  isHuman: boolean;
  mainConnector: boolean;
  accountPrincipalId: string | null;
  accountHandle: string | null;
  isAccountOwner: boolean;
  isAdmin: boolean;
  scopes: string[];
  auditActor?: Record<string, unknown>;
}

export interface EvidenceRefInput {
  type: 'task_stream' | 'report' | 'task_reference' | 'dependency';
  id: string;
  label?: string;
}

export interface RecoveryAttemptInput {
  actionKind: RecoveryActionKind;
  outcome?: RecoveryOutcome;
  summary: string;
  question?: string;
  remainingBlocker?: string;
  nextEligibleAction?: string;
  blockerCategory?: BlockerCategory;
  requiredAuthorityHint?: string;
  targetServiceId?: string;
  evidenceRefs?: EvidenceRefInput[];
  escalateNow?: boolean;
  cooldownSeconds?: number;
  requestKey: string;
  notificationKey?: string;
}

export interface VerifiedProgressInput {
  progressKind: 'status_transition' | 'report_saved' | 'subtask_progress' | 'lease_acquired' | 'human_resumed';
  progressRef: string;
  note?: string;
  requestKey: string;
}

export interface RecoveryAttemptView {
  id: string;
  episodeId: string;
  attemptNo: number;
  actionKind: RecoveryActionKind;
  outcome: RecoveryOutcome;
  summary: string;
  question: string | null;
  remainingBlocker: string | null;
  nextEligibleAction: string | null;
  evidenceRefs: EvidenceRefInput[];
  actorPrincipalId: string | null;
  actorHandle: string;
  actorHarness: string;
  createdAt: string;
}

export interface RecoveryEpisodeView {
  id: string;
  episodeNo: number;
  status: 'open' | 'recovered' | 'escalated' | 'superseded';
  triggerKind: RecoveryTriggerKind;
  attemptsUsed: number;
  maxAttempts: number;
  cooldownUntil: string | null;
  remainingBlocker: string | null;
  nextEligibleAction: string | null;
  escalatedEscalationId: string | null;
  verifiedProgressKind: string | null;
  verifiedProgressRef: string | null;
  verifiedProgressAt: string | null;
  lastAckAt: string | null;
  openedAt: string;
  closedAt: string | null;
}

export interface RecoveryPreflightView {
  condition: WorkCondition;
  conditionLabel: string;
  livenessState: 'active' | 'stale' | 'idle' | 'unknown';
  activeLease: { id: string; harness: string; sessionKey: string | null; expiresAt: string } | null;
  activeSession: { sourceProduct: string; sessionRef: string; lastEventAt: string } | null;
  openDependencies: Array<{ taskId: string; title: string; status: string }>;
  pendingHumanQuestions: number;
  openRefusal: { eventType: string; code: string | null; at: string | null } | null;
  assignedShepherd: {
    principalId: string | null;
    handle: string | null;
    status: string | null;
    harness: string | null;
    isClaudeCode: boolean;
    claudeCodeEvidence: string[];
  };
  currentAuthority: {
    narrowestScopes: string[];
    callerIsAssignedShepherd: boolean;
    callerRoleConflict: 'assignee' | 'verifier' | null;
    canInspect: boolean;
    canAcknowledge: boolean;
    canAttemptRecovery: boolean;
    unclaimedTodoRearmEligible: boolean;
    reasonsBlocked: string[];
  };
}

export interface ShepherdRecoverySummaryView {
  maxAttempts: number;
  attemptsUsed: number;
  attemptsRemaining: number;
  condition: WorkCondition;
  conditionLabel: string;
  eligibleForAttempt: boolean;
  inCooldown: boolean;
  cooldownUntil: string | null;
  remainingBlocker: string | null;
  nextEligibleAction: string | null;
  lastAckAt: string | null;
  preflight: RecoveryPreflightView;
  activeEpisode: RecoveryEpisodeView | null;
  latestEpisode: RecoveryEpisodeView | null;
  attempts: RecoveryAttemptView[];
  counterInteraction: {
    shepherdRecoveryRule: string;
    nonCountingOperations: string[];
    resetRule: string;
  };
}

const CONDITION_LABELS: Record<WorkCondition, string> = {
  true_stuck: 'True Stuck status requiring resolution',
  inactivity_in_progress: 'In Progress inactivity / stale run',
  stalled_dispatch: 'Stalled To Do dispatch (unclaimed)',
  active_session: 'Active session or unexpired lease live',
  deliberate_park: 'Deliberately parked / auto-start paused',
  dependency_blocked: 'Blocked on incomplete dependency Tasks',
  permission_refusal: 'Stopped by permission or approval refusal',
  human_decision_pending: 'Open human Stuck decision pending',
  terminal_or_review: 'Completed or In Review (not stalled)',
  healthy: 'Healthy / recently active',
};

function iso(v: unknown): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function reqKey(v: unknown, field = 'requestKey'): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!REQUEST_KEY.test(s)) {
    throw new InvalidRequestFault(
      `${field} must be 8-128 characters [A-Za-z0-9._:-]`,
      'RECOVERY_INVALID_REQUEST_KEY',
    );
  }
  return s;
}

function optNotifKey(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  const s = typeof v === 'string' ? v.trim() : '';
  if (!NOTIFICATION_KEY.test(s)) {
    throw new InvalidRequestFault(
      'notificationKey must be 4-128 characters [A-Za-z0-9._:-]',
      'RECOVERY_INVALID_NOTIFICATION_KEY',
    );
  }
  return s;
}

function reqText(v: unknown, name: string, max = TEXT_MAX): string {
  if (typeof v !== 'string') throw new InvalidRequestFault(`${name} is required`, 'RECOVERY_FIELD_REQUIRED');
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > max) {
    throw new InvalidRequestFault(`${name} must be 1-${max} characters`, 'RECOVERY_FIELD_REQUIRED');
  }
  return trimmed;
}

function optText(v: unknown, name: string, max = TEXT_MAX): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw new InvalidRequestFault(`${name} must be a string`, 'RECOVERY_INVALID_FIELD');
  const trimmed = v.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw new InvalidRequestFault(`${name} must be at most ${max} characters`, 'RECOVERY_INVALID_FIELD');
  return trimmed;
}

function detectClaudeCodeEvidence(
  principal: Record<string, any> | null,
  sessionLinks: Array<Record<string, any>>,
): { isClaudeCode: boolean; harness: string; evidence: string[] } {
  const evidence: string[] = [];
  if (!principal) return { isClaudeCode: false, harness: 'unassigned', evidence };

  const meta = principal.metadata && typeof principal.metadata === 'object' ? principal.metadata as Record<string, unknown> : {};
  const directHarness = typeof principal.harness === 'string' ? principal.harness.toLowerCase() : '';
  const metaHarness = String(meta.harness ?? meta.product ?? meta.runtime ?? meta.client ?? '').toLowerCase();
  const handle = String(principal.handle ?? '').toLowerCase();

  if (directHarness === 'claude-code' || directHarness === 'claude_code') {
    evidence.push(`principal.harness=${directHarness}`);
  }
  if (metaHarness === 'claude-code' || metaHarness === 'claude_code' || metaHarness === 'otlp.claude-code') {
    evidence.push(`principal.metadata=${metaHarness}`);
  }
  if (meta.shepherdRuntime === 'claude-code' || meta.claudeCodeShepherd === true) {
    evidence.push('principal.metadata.claudeCodeShepherd');
  }
  for (const row of sessionLinks) {
    const prod = String(row.source_product ?? '').toLowerCase();
    if (prod === 'claude-code' || prod === 'claude_code' || prod === 'otlp.claude-code') {
      evidence.push(`session_task_links:${prod}`);
      break;
    }
  }
  const declared = metaHarness || directHarness || (handle.includes('claude') ? 'claude-code-handle-only' : 'unknown');
  return {
    isClaudeCode: evidence.length > 0,
    harness: evidence.length > 0 ? 'claude-code' : declared,
    evidence,
  };
}

export class TaskShepherdRecoveryService {
  constructor(private readonly pool: Pool = defaultPool) {}

  async inspect(
    taskId: string,
    actor: RecoveryActor,
    client?: PoolClient,
  ): Promise<ShepherdRecoverySummaryView> {
    const q = client ?? this.pool;
    const taskRes = await q.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    const task = taskRes.rows[0];
    if (!task) throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');

    const nowMs = Date.now();
    const staleSince = new Date(nowMs - TELEMETRY_STALE_MS).toISOString();
    const taskStaleSince = new Date(nowMs - TASK_STUCK_STALE_MINUTES * 60_000).toISOString();

    const [
      leaseRes,
      sessionRes,
      depRes,
      escRes,
      refusalRes,
      shepherdRes,
      episodeRes,
      feedStuckRes,
    ] = await Promise.all([
      q.query(
        `SELECT id, harness, session_key, status, expires_at, heartbeat_at
           FROM task_execution_leases
          WHERE task_id = $1
          ORDER BY acquired_at DESC, id DESC LIMIT 1`,
        [taskId],
      ),
      q.query(
        `SELECT source_product, session_ref, agent_id, last_event_at
           FROM session_task_links
          WHERE task_id = $1
          ORDER BY last_event_at DESC, id DESC LIMIT 10`,
        [taskId],
      ),
      q.query(
        `SELECT dep.id::text AS id, dep.title, dep.status
           FROM task_dependencies td
           JOIN tasks dep ON dep.id = td.depends_on_task_id
          WHERE td.task_id = $1 AND dep.status <> 'completed'
          ORDER BY dep.id ASC`,
        [taskId],
      ),
      q.query(
        `SELECT id, origin, question, blocker_category, resolved_at
           FROM task_stuck_escalations
          WHERE task_id = $1 AND resolved_at IS NULL
          ORDER BY raised_at DESC, id DESC`,
        [taskId],
      ),
      q.query(
        `SELECT event_type, metadata, created_at
           FROM task_stream_entries
          WHERE task_id = $1
            AND (event_type = 'task.refusal'
                 OR metadata->>'refusal' = 'true'
                 OR metadata->>'code' IN ('CONNECTOR_NOT_SELECTABLE','POLICY_REFUSED','PERMISSION_DENIED','REFUSED'))
          ORDER BY stream_offset DESC LIMIT 1`,
        [taskId],
      ),
      task.shepherd_principal_id
        ? q.query(
          `SELECT id, kind, role, status, harness, handle, metadata
             FROM principals WHERE id = $1`,
          [task.shepherd_principal_id],
        )
        : Promise.resolve({ rows: [] }),
      q.query(
        `SELECT * FROM task_shepherd_recovery_episodes
          WHERE task_id = $1
          ORDER BY episode_no DESC LIMIT 1`,
        [taskId],
      ),
      q.query(
        `SELECT occurred_at, name FROM feed_events
          WHERE object_type = 'task' AND object_id = $1 AND name = 'task.stuck'
          ORDER BY cursor DESC LIMIT 1`,
        [taskId],
      ),
    ]);

    const latestLease = leaseRes.rows[0] ?? null;
    const activeLease = latestLease
      && latestLease.status === 'active'
      && new Date(latestLease.expires_at).getTime() > nowMs
      ? {
          id: String(latestLease.id),
          harness: String(latestLease.harness),
          sessionKey: latestLease.session_key ? String(latestLease.session_key) : null,
          expiresAt: iso(latestLease.expires_at) as string,
        }
      : null;

    const latestSession = sessionRes.rows[0] ?? null;
    const activeSession = latestSession
      && new Date(latestSession.last_event_at).getTime() >= Date.parse(staleSince)
      ? {
          sourceProduct: String(latestSession.source_product),
          sessionRef: String(latestSession.session_ref),
          lastEventAt: iso(latestSession.last_event_at) as string,
        }
      : null;

    const openDependencies = depRes.rows.map((r: any) => ({
      taskId: String(r.id),
      title: String(r.title ?? ''),
      status: String(r.status),
    }));

    const pendingHumanQuestions = escRes.rows.length;

    const refusalRow = refusalRes.rows[0] ?? null;
    const lastProgressAt = task.updated_at ? new Date(task.updated_at).getTime() : 0;
    const openRefusal = refusalRow && new Date(refusalRow.created_at).getTime() >= lastProgressAt - 1000
      ? {
          eventType: String(refusalRow.event_type),
          code: refusalRow.metadata?.code ? String(refusalRow.metadata.code) : null,
          at: iso(refusalRow.created_at),
        }
      : null;

    const shepherdHoldRes = task.shepherd_principal_id
      ? await q.query(
        `SELECT ch.id
           FROM connector_holds ch
           JOIN principals p ON p.id = $1
          WHERE (ch.connector_id = p.id OR ch.connector_id = p.parent_principal_id)
            AND ch.closed_at IS NULL
            AND (ch.expires_at IS NULL OR ch.expires_at > NOW())
          LIMIT 1`,
        [task.shepherd_principal_id],
      ).catch(() => ({ rows: [] }))
      : { rows: [] };
    const shepherdHeld = shepherdHoldRes.rows.length > 0;

    const shepherdPrincipal = shepherdRes.rows[0] ?? null;
    const shepherdSessions = shepherdPrincipal
      ? sessionRes.rows.filter((r: any) => !r.agent_id || String(r.agent_id) === String(shepherdPrincipal.id))
      : [];
    const claudeCheck = detectClaudeCodeEvidence(shepherdPrincipal, shepherdSessions);

    const status = String(task.status);
    const leaseExpired = Boolean(
      latestLease && (latestLease.status === 'expired' || latestLease.status === 'failed'
        || (latestLease.status === 'active' && new Date(latestLease.expires_at).getTime() <= nowMs)),
    );
    const statusStale = status === 'in-progress'
      && new Date(task.updated_at ?? task.created_at).getTime() <= Date.parse(taskStaleSince);
    const feedStuck = Boolean(feedStuckRes.rows[0]);
    const deliberatePark = (status === 'todo' && task.auto_start === false)
      || (status !== 'stuck' && Boolean(task.blocked_reason && /\b(parked|hold|paused|manual)\b/i.test(String(task.blocked_reason))));

    let condition: WorkCondition;
    if (status === 'completed' || status === 'review') {
      condition = 'terminal_or_review';
    } else if (activeLease || activeSession) {
      condition = 'active_session';
    } else if (openRefusal) {
      condition = 'permission_refusal';
    } else if (pendingHumanQuestions > 0) {
      condition = 'human_decision_pending';
    } else if (openDependencies.length > 0) {
      condition = 'dependency_blocked';
    } else if (deliberatePark) {
      condition = 'deliberate_park';
    } else if (status === 'stuck') {
      condition = 'true_stuck';
    } else if (status === 'in-progress' && (task.possibly_stalled_at || leaseExpired || statusStale || feedStuck)) {
      condition = 'inactivity_in_progress';
    } else if (status === 'todo' && task.auto_start !== false && (task.owner_principal_id === null || task.possibly_stalled_at)) {
      condition = 'stalled_dispatch';
    } else {
      condition = 'healthy';
    }

    const latestEpRow = episodeRes.rows[0] ?? null;
    const activeEpRow = latestEpRow && (latestEpRow.status === 'open' || latestEpRow.status === 'escalated')
      ? latestEpRow
      : null;

    const attemptsRes = latestEpRow
      ? await q.query(
        `SELECT * FROM task_shepherd_recovery_attempts
          WHERE episode_id = $1
          ORDER BY attempt_no ASC`,
        [latestEpRow.id],
      )
      : { rows: [] };

    const activeEpisode = activeEpRow ? this.episodeView(activeEpRow) : null;
    const latestEpisode = latestEpRow ? this.episodeView(latestEpRow) : null;
    const attemptsUsed = activeEpisode ? activeEpisode.attemptsUsed : 0;
    const attemptsRemaining = Math.max(SHEPHERD_RECOVERY_MAX_ATTEMPTS - attemptsUsed, 0);
    const cooldownUntil = activeEpisode?.cooldownUntil ?? null;
    const inCooldown = Boolean(cooldownUntil && Date.parse(cooldownUntil) > nowMs);

    const callerIsAssignedShepherd = Boolean(
      actor.principalId && task.shepherd_principal_id && actor.principalId === String(task.shepherd_principal_id),
    );
    const callerRoleConflict: 'assignee' | 'verifier' | null =
      actor.principalId && task.owner_principal_id && actor.principalId === String(task.owner_principal_id)
        ? 'assignee'
        : actor.principalId && task.verifier_principal_id && actor.principalId === String(task.verifier_principal_id)
          ? 'verifier'
          : null;

    const reasonsBlocked: string[] = [];
    if (condition === 'active_session') reasonsBlocked.push('Active session or lease is running; takeover forbidden.');
    if (condition === 'deliberate_park') reasonsBlocked.push('Task is deliberately parked (autoStart=false); resume forbidden.');
    if (condition === 'dependency_blocked') reasonsBlocked.push('Task has incomplete dependency Tasks.');
    if (condition === 'permission_refusal') reasonsBlocked.push('Permission/approval refusal recorded; retries forbidden.');
    if (condition === 'human_decision_pending') reasonsBlocked.push('Unresolved human Stuck escalation awaits human answer.');
    if (condition === 'terminal_or_review') reasonsBlocked.push(`Task status '${status}' is not eligible for Shepherd recovery.`);
    if (condition === 'healthy') reasonsBlocked.push('Task is healthy / recently active.');
    if (callerRoleConflict) reasonsBlocked.push(`Role conflict: caller is ${callerRoleConflict} on this Task.`);
    if (!shepherdPrincipal) reasonsBlocked.push('Task has no assigned Shepherd principal.');
    if (shepherdPrincipal && shepherdPrincipal.status !== 'active') reasonsBlocked.push('Assigned Shepherd principal is disabled.');
    if (shepherdPrincipal && shepherdHeld) reasonsBlocked.push('Assigned Shepherd connector has an active hold.');
    if (activeEpisode?.status === 'escalated') reasonsBlocked.push('Active episode already escalated to human queue.');
    if (attemptsUsed >= SHEPHERD_RECOVERY_MAX_ATTEMPTS) reasonsBlocked.push('All 3 Shepherd recovery attempts have been used.');
    if (inCooldown) reasonsBlocked.push('Cooldown window is active; polling or waiting does not consume attempts.');

    const recoverableCondition = condition === 'true_stuck' || condition === 'inactivity_in_progress' || condition === 'stalled_dispatch';
    const unclaimedTodoRearmEligible = status === 'todo' && task.owner_principal_id === null && task.auto_start !== false;

    const eligibleForAttempt = recoverableCondition
      && !callerRoleConflict
      && callerIsAssignedShepherd
      && Boolean(shepherdPrincipal && shepherdPrincipal.status === 'active' && !shepherdHeld)
      && activeEpisode?.status !== 'escalated'
      && attemptsUsed < SHEPHERD_RECOVERY_MAX_ATTEMPTS
      && !inCooldown;

    const canAcknowledge = Boolean(
      callerIsAssignedShepherd || actor.isHuman || actor.isAdmin || actor.isAccountOwner,
    );

    const livenessState = activeLease || activeSession
      ? 'active'
      : (leaseExpired || statusStale ? 'stale' : latestSession ? 'idle' : 'unknown');

    return {
      maxAttempts: SHEPHERD_RECOVERY_MAX_ATTEMPTS,
      attemptsUsed,
      attemptsRemaining,
      condition,
      conditionLabel: CONDITION_LABELS[condition],
      eligibleForAttempt,
      inCooldown,
      cooldownUntil,
      remainingBlocker: activeEpisode?.remainingBlocker ?? latestEpisode?.remainingBlocker ?? (task.blocked_reason ? String(task.blocked_reason) : null),
      nextEligibleAction: activeEpisode?.nextEligibleAction
        ?? (condition === 'stalled_dispatch' && unclaimedTodoRearmEligible
          ? 'unclaimed_todo_rearm'
          : condition === 'human_decision_pending'
            ? 'Human response and resume required'
            : eligibleForAttempt
              ? 'factual_answer | precision_question | diagnostic_nudge'
              : null),
      lastAckAt: activeEpisode?.lastAckAt ?? latestEpisode?.lastAckAt ?? null,
      preflight: {
        condition,
        conditionLabel: CONDITION_LABELS[condition],
        livenessState,
        activeLease,
        activeSession,
        openDependencies,
        pendingHumanQuestions,
        openRefusal,
        assignedShepherd: {
          principalId: task.shepherd_principal_id ? String(task.shepherd_principal_id) : null,
          handle: shepherdPrincipal?.handle ? String(shepherdPrincipal.handle) : null,
          status: shepherdPrincipal?.status ? String(shepherdPrincipal.status) : null,
          harness: shepherdPrincipal ? claudeCheck.harness : null,
          isClaudeCode: claudeCheck.isClaudeCode,
          claudeCodeEvidence: claudeCheck.evidence,
        },
        currentAuthority: {
          narrowestScopes: ['tasks:read', 'tasks:shepherd'],
          callerIsAssignedShepherd,
          callerRoleConflict,
          canInspect: true,
          canAcknowledge,
          canAttemptRecovery: eligibleForAttempt,
          unclaimedTodoRearmEligible,
          reasonsBlocked,
        },
      },
      activeEpisode,
      latestEpisode,
      attempts: attemptsRes.rows.map((r: any) => this.attemptView(r)),
      counterInteraction: {
        shepherdRecoveryRule: 'Counts up to 3 bounded recovery attempts on this stalled episode; does not increment review attempts (tasks.attempt_count) or run retries (tasks.run_attempt_count).',
        nonCountingOperations: ['GET /shepherd-recovery poll', 'POST /shepherd-recovery/ack', 'cooldown wait/rejection', 'direct implementer POST /stuck-escalations'],
        resetRule: 'Resets to 0/3 for a future episode ONLY after verified progress closes the active episode.',
      },
    };
  }

  async acknowledge(
    taskId: string,
    actor: RecoveryActor,
    note?: string,
  ): Promise<{ acknowledged: true; attemptsUsed: number; recovery: ShepherdRecoverySummaryView }> {
    const cleanNote = optText(note, 'note', SHORT_MAX);
    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      const isShepherd = actor.principalId && task.shepherd_principal_id && actor.principalId === String(task.shepherd_principal_id);
      if (!isShepherd && !actor.isHuman && !actor.isAdmin && !actor.isAccountOwner) {
        throw new ForbiddenFault('Only the assigned Shepherd or responsible human may acknowledge recovery state', 'RECOVERY_ACK_FORBIDDEN');
      }
      const epRes = await client.query(
        `SELECT id, attempts_used FROM task_shepherd_recovery_episodes
          WHERE task_id = $1 AND status IN ('open', 'escalated')
          FOR UPDATE`,
        [taskId],
      );
      if (epRes.rows[0]) {
        await client.query(
          `UPDATE task_shepherd_recovery_episodes
              SET last_ack_at = NOW(), last_ack_by_principal_id = $2, updated_at = NOW()
            WHERE id = $1`,
          [epRes.rows[0].id, actor.principalId],
        );
      }
      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', 'task.shepherd_recovery_ack', $2, $3, $4, TRUE)`,
        [
          taskId,
          cleanNote ? `Shepherd ack (non-counting): ${cleanNote}` : 'Shepherd poll/acknowledge recorded (non-counting)',
          actor.principalId,
          { nonCounting: true, attemptsUsed: Number(epRes.rows[0]?.attempts_used ?? 0) },
        ],
      );
      const recovery = await this.inspect(taskId, actor, client);
      return { acknowledged: true, attemptsUsed: recovery.attemptsUsed, recovery };
    });
  }

  async recordAttempt(
    taskId: string,
    actor: RecoveryActor,
    input: RecoveryAttemptInput,
  ): Promise<{ replayed: boolean; attempt: RecoveryAttemptView; recovery: ShepherdRecoverySummaryView; escalationId: string | null }> {
    if (!VALID_ACTION_KINDS.has(input.actionKind)) {
      throw new InvalidRequestFault('actionKind must be a valid Shepherd recovery action', 'RECOVERY_INVALID_ACTION_KIND');
    }
    if (input.outcome !== undefined && !VALID_OUTCOMES.has(input.outcome)) {
      throw new InvalidRequestFault('outcome must be recovered, progressed, no_progress, or escalated', 'RECOVERY_INVALID_OUTCOME');
    }
    if (input.blockerCategory !== undefined && !VALID_BLOCKER_CATEGORIES.has(input.blockerCategory)) {
      throw new InvalidRequestFault('blockerCategory must be decision_needed, access_missing, device_offline, or external_blocker', 'RECOVERY_INVALID_BLOCKER_CATEGORY');
    }
    const requestKey = reqKey(input.requestKey);
    const notificationKey = optNotifKey(input.notificationKey);
    const summary = reqText(input.summary, 'summary');
    const question = optText(input.question, 'question');
    const remainingBlocker = optText(input.remainingBlocker, 'remainingBlocker');
    const nextEligibleAction = optText(input.nextEligibleAction, 'nextEligibleAction', SHORT_MAX);
    const requiredAuthorityHint = optText(input.requiredAuthorityHint, 'requiredAuthorityHint', SHORT_MAX);
    const targetServiceId = input.targetServiceId ? String(input.targetServiceId).trim() : null;
    if (targetServiceId && !UUID_RE.test(targetServiceId)) {
      throw new InvalidRequestFault('targetServiceId must be a UUID', 'RECOVERY_INVALID_SERVICE_ID');
    }
    const cooldownSeconds = input.cooldownSeconds === undefined
      ? 0
      : Math.min(Math.max(0, Math.floor(Number(input.cooldownSeconds) || 0)), SHEPHERD_COOLDOWN_MAX_SECONDS);
    const evidenceRefs = Array.isArray(input.evidenceRefs) ? input.evidenceRefs.slice(0, 10) : [];

    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);

      const replayByReq = await client.query(
        `SELECT * FROM task_shepherd_recovery_attempts WHERE task_id = $1 AND request_key = $2 LIMIT 1`,
        [taskId, requestKey],
      );
      if (replayByReq.rows[0]) {
        const recovery = await this.inspect(taskId, actor, client);
        return {
          replayed: true,
          attempt: this.attemptView(replayByReq.rows[0]),
          recovery,
          escalationId: recovery.activeEpisode?.escalatedEscalationId ?? recovery.latestEpisode?.escalatedEscalationId ?? null,
        };
      }

      const epRes = await client.query(
        `SELECT * FROM task_shepherd_recovery_episodes
          WHERE task_id = $1 AND status IN ('open', 'escalated')
          FOR UPDATE`,
        [taskId],
      );
      let episode = epRes.rows[0] ?? null;

      if (episode && notificationKey) {
        const replayByNotif = await client.query(
          `SELECT * FROM task_shepherd_recovery_attempts WHERE episode_id = $1 AND notification_key = $2 LIMIT 1`,
          [episode.id, notificationKey],
        );
        if (replayByNotif.rows[0]) {
          const recovery = await this.inspect(taskId, actor, client);
          return {
            replayed: true,
            attempt: this.attemptView(replayByNotif.rows[0]),
            recovery,
            escalationId: episode.escalated_escalation_id ? String(episode.escalated_escalation_id) : null,
          };
        }
      }

      const pre = await this.inspect(taskId, actor, client);

      if (pre.preflight.currentAuthority.callerRoleConflict === 'assignee') {
        throw new ForbiddenFault('The Task assignee/worker cannot perform Shepherd recovery (use direct Stuck escalation)', 'SHEPHERD_ROLE_CONFLICT');
      }
      if (pre.preflight.currentAuthority.callerRoleConflict === 'verifier') {
        throw new ForbiddenFault('The independent Verifier cannot perform Shepherd recovery', 'SHEPHERD_ROLE_CONFLICT');
      }
      if (!pre.preflight.currentAuthority.callerIsAssignedShepherd) {
        throw new ForbiddenFault('Only the assigned Shepherd principal may run bounded Shepherd recovery', 'SHEPHERD_AUTHORITY_REQUIRED');
      }
      if (pre.preflight.assignedShepherd.status !== 'active') {
        throw new ForbiddenFault('Assigned Shepherd principal is disabled', 'SHEPHERD_DISABLED');
      }
      if (pre.preflight.currentAuthority.reasonsBlocked.includes('Assigned Shepherd connector has an active hold.')) {
        throw new ForbiddenFault('Assigned Shepherd connector has an active hold', 'CONNECTOR_HELD');
      }

      if (episode && (episode.status === 'escalated' || Number(episode.attempts_used) >= SHEPHERD_RECOVERY_MAX_ATTEMPTS)) {
        throw new ConflictFault('All 3 Shepherd recovery attempts are exhausted or already escalated to human review', 'RECOVERY_ATTEMPTS_EXHAUSTED');
      }

      switch (pre.condition) {
        case 'active_session':
          throw new ConflictFault('An active session or unexpired lease holds this Task; Shepherd takeover is forbidden', 'ACTIVE_SESSION_PROTECTED');
        case 'deliberate_park':
          throw new ConflictFault('This Task is deliberately parked (autoStart=false); automated recovery cannot resume it', 'DELIBERATE_PARK_PROTECTED');
        case 'dependency_blocked':
          throw new ConflictFault('Task has incomplete dependency Tasks; Shepherd recovery cannot bypass dependencies', 'DEPENDENCY_BLOCKED');
        case 'permission_refusal':
          throw new ConflictFault('Task stopped on a permission/approval refusal; Shepherd recovery will not retry refusals or bypass gates', 'REFUSAL_NOT_RETRIED');
        case 'human_decision_pending':
          throw new ConflictFault('An unresolved human Stuck escalation already awaits human response', 'HUMAN_DECISION_PENDING');
        case 'terminal_or_review':
        case 'healthy':
          throw new ConflictFault(`Task is '${task.status}' (${pre.condition}); not eligible for Shepherd recovery`, 'RECOVERY_NOT_ELIGIBLE');
        default:
          break;
      }

      if (episode?.cooldown_until && new Date(episode.cooldown_until).getTime() > Date.now()) {
        throw new ConflictFault('Shepherd recovery cooldown is active; waiting does not count as an attempt', 'RECOVERY_COOLDOWN_ACTIVE');
      }

      if (input.actionKind === 'factual_answer') {
        await this.assertVerifiedEvidence(client, taskId, evidenceRefs);
      }
      if (input.actionKind === 'precision_question' || input.actionKind === 'early_escalation') {
        if (!question) {
          throw new InvalidRequestFault('A precise question is required for missing-decision recovery or early escalation', 'RECOVERY_QUESTION_REQUIRED');
        }
      }
      if (input.actionKind === 'unclaimed_todo_rearm') {
        if (!(task.status === 'todo' && task.owner_principal_id === null && task.auto_start !== false)) {
          throw new ConflictFault('Unattended Shepherd re-arm is restricted to unclaimed To Do work with auto-start enabled', 'UNCLAIMED_TODO_REARM_ONLY');
        }
      }

      if (!episode) {
        const triggerKind: RecoveryTriggerKind =
          pre.condition === 'true_stuck'
            ? 'true_stuck'
            : pre.condition === 'stalled_dispatch'
              ? 'stalled_dispatch'
              : 'inactivity_in_progress';
        const maxEpRes = await client.query(
          `SELECT COALESCE(MAX(episode_no), 0)::int AS max_no FROM task_shepherd_recovery_episodes WHERE task_id = $1`,
          [taskId],
        );
        const nextEpNo = Number(maxEpRes.rows[0]?.max_no ?? 0) + 1;
        const createdEp = await client.query(
          `INSERT INTO task_shepherd_recovery_episodes
             (task_id, episode_no, status, trigger_kind, attempts_used, max_attempts, opened_by_principal_id)
           VALUES ($1, $2, 'open', $3, 0, 3, $4)
           RETURNING *`,
          [taskId, nextEpNo, triggerKind, actor.principalId],
        );
        episode = createdEp.rows[0];
      }

      const nextAttemptNo = Number(episode.attempts_used) + 1;
      if (nextAttemptNo > SHEPHERD_RECOVERY_MAX_ATTEMPTS) {
        throw new ConflictFault('Maximum 3 Shepherd recovery attempts already reached', 'RECOVERY_ATTEMPTS_EXHAUSTED');
      }

      const shouldEarlyEscalate = input.actionKind === 'early_escalation'
        || Boolean(input.escalateNow)
        || (input.actionKind === 'precision_question' && !input.outcome);
      let outcome: RecoveryOutcome = input.outcome ?? (shouldEarlyEscalate ? 'escalated' : 'no_progress');
      const shouldExhaustEscalate = nextAttemptNo >= SHEPHERD_RECOVERY_MAX_ATTEMPTS && outcome === 'no_progress';
      const escalates = shouldEarlyEscalate || shouldExhaustEscalate;
      if (escalates) outcome = 'escalated';

      const insertedAttempt = await client.query(
        `INSERT INTO task_shepherd_recovery_attempts
           (episode_id, task_id, attempt_no, request_key, notification_key,
            actor_principal_id, actor_handle, actor_harness, action_kind, outcome,
            summary, question, remaining_blocker, next_eligible_action, evidence_refs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
         RETURNING *`,
        [
          episode.id,
          taskId,
          nextAttemptNo,
          requestKey,
          notificationKey,
          actor.principalId,
          actor.handle,
          pre.preflight.assignedShepherd.harness ?? 'claude-code',
          input.actionKind,
          outcome,
          summary,
          question,
          remainingBlocker,
          nextEligibleAction,
          JSON.stringify(evidenceRefs),
        ],
      );
      const attemptRow = insertedAttempt.rows[0];

      let escalationId: string | null = null;
      if (escalates) {
        const escOrigin = (input.actionKind === 'early_escalation' || nextAttemptNo < SHEPHERD_RECOVERY_MAX_ATTEMPTS)
          ? 'shepherd_early_escalation'
          : 'shepherd_recovery_exhausted';
        const escReason = remainingBlocker ?? summary;
        const escQuestion = question ?? `Shepherd recovery could not resolve blocker after ${nextAttemptNo}/3 attempt(s): ${escReason}`;
        const evidenceSummary = [
          summary,
          ...evidenceRefs.map((e) => `${e.type}:${e.id}${e.label ? ` (${e.label})` : ''}`),
        ].join('\n').slice(0, 8000);
        const escReqKey = `esc:${requestKey}`.slice(0, 128);
        const blockerCategory: BlockerCategory = input.blockerCategory ?? 'decision_needed';

        const escInserted = await client.query(
          `INSERT INTO task_stuck_escalations
             (task_id, origin, status_before, reason, question, evidence, safe_next_step,
              blocker_category, required_authority_hint, target_service_id,
              raised_by_principal_id, raised_by_handle, request_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           RETURNING *`,
          [
            taskId,
            escOrigin,
            String(task.status),
            escReason,
            escQuestion,
            evidenceSummary,
            nextEligibleAction ?? 'Human review required: answer question and resume when ready',
            blockerCategory,
            requiredAuthorityHint,
            targetServiceId,
            actor.principalId,
            actor.handle,
            escReqKey,
          ],
        );
        escalationId = String(escInserted.rows[0].id);

        await client.query(
          `UPDATE tasks
              SET status = 'stuck', blocked_reason = $2,
                  possibly_stalled_at = NULL, possibly_stalled_reason = NULL, updated_at = NOW()
            WHERE id = $1`,
          [taskId, escReason],
        );

        await client.query(
          `UPDATE task_shepherd_recovery_episodes
              SET attempts_used = $2,
                  status = 'escalated',
                  cooldown_until = NULL,
                  remaining_blocker = $3,
                  next_eligible_action = $4,
                  escalated_escalation_id = $5,
                  updated_at = NOW()
            WHERE id = $1`,
          [episode.id, nextAttemptNo, escReason, 'Human response and resume required', escalationId],
        );

        await client.query(
          `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
           VALUES ($1, 'system', 'task.transitioned', $2, $3, $4, TRUE)`,
          [
            taskId,
            `${String(task.status)} -> stuck`,
            actor.principalId,
            {
              from: String(task.status),
              to: 'stuck',
              origin: escOrigin,
              escalationId,
              shepherdAttemptsUsed: nextAttemptNo,
              shepherdAttemptsMax: SHEPHERD_RECOVERY_MAX_ATTEMPTS,
            },
          ],
        );

        await client.query(
          `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
           VALUES ($1, 'system', 'task.stuck_raised', $2, $3, $4, TRUE)`,
          [
            taskId,
            `Shepherd escalated (${escOrigin}): ${escReason}`.slice(0, 2000),
            actor.principalId,
            { escalationId, origin: escOrigin, question: escQuestion, blockerCategory, shepherdAttemptsUsed: nextAttemptNo },
          ],
        );

        await feedEventService.emit(client, {
          name: 'task.stuck',
          objectType: 'task',
          objectId: taskId,
          actorPrincipalId: actor.principalId,
          actorHandle: actor.handle,
          projectId: task.project_id ?? null,
          ownerPrincipalId: task.owner_principal_id ?? null,
          payload: {
            status: 'stuck',
            reason: escOrigin,
            origin: escOrigin,
            escalationId,
            blockerCategory,
            shepherdAttemptsUsed: nextAttemptNo,
          },
        });
        await feedEventService.emit(client, {
          name: 'task.updated',
          objectType: 'task',
          objectId: taskId,
          actorPrincipalId: actor.principalId,
          actorHandle: actor.handle,
          projectId: task.project_id ?? null,
          ownerPrincipalId: task.owner_principal_id ?? null,
          payload: { status: 'stuck', previousStatus: String(task.status), fields: ['status', 'blockedReason'] },
        });
      } else if (outcome === 'recovered') {
        await client.query(
          `UPDATE task_shepherd_recovery_episodes
              SET attempts_used = $2,
                  status = 'recovered',
                  cooldown_until = NULL,
                  remaining_blocker = NULL,
                  next_eligible_action = NULL,
                  verified_progress_kind = 'shepherd_recovery',
                  verified_progress_ref = $3,
                  verified_progress_at = NOW(),
                  verified_progress_by_principal_id = $4,
                  closed_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1`,
          [episode.id, nextAttemptNo, String(attemptRow.id), actor.principalId],
        );
        if (input.actionKind === 'unclaimed_todo_rearm') {
          await syncTaskReadiness(client, taskId, null);
        }
      } else {
        const nextCooldown = cooldownSeconds > 0 ? new Date(Date.now() + cooldownSeconds * 1000).toISOString() : null;
        await client.query(
          `UPDATE task_shepherd_recovery_episodes
              SET attempts_used = $2,
                  cooldown_until = $3::timestamptz,
                  remaining_blocker = $4,
                  next_eligible_action = $5,
                  updated_at = NOW()
            WHERE id = $1`,
          [episode.id, nextAttemptNo, nextCooldown, remainingBlocker ?? summary, nextEligibleAction ?? 'Retry diagnostic check or escalate'],
        );
        if (input.actionKind === 'unclaimed_todo_rearm') {
          await syncTaskReadiness(client, taskId, null);
        }
      }

      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', 'task.shepherd_recovery_attempt', $2, $3, $4, TRUE)`,
        [
          taskId,
          `Shepherd recovery attempt ${nextAttemptNo}/3 (${input.actionKind} -> ${outcome}): ${summary}`.slice(0, 2000),
          actor.principalId,
          {
            episodeId: String(episode.id),
            attemptId: String(attemptRow.id),
            attemptNo: nextAttemptNo,
            actionKind: input.actionKind,
            outcome,
            escalationId,
          },
        ],
      );

      await auditService.record({
        action: 'task.shepherd_recovery.attempt',
        actor: this.auditActor(actor),
        resourceType: 'task',
        resourceId: taskId,
        metadata: {
          episodeId: String(episode.id),
          attemptNo: nextAttemptNo,
          actionKind: input.actionKind,
          outcome,
          escalationId,
        },
      }, client);

      const recovery = await this.inspect(taskId, actor, client);
      return {
        replayed: false,
        attempt: this.attemptView(attemptRow),
        recovery,
        escalationId,
      };
    });
  }

  async markVerifiedProgress(
    taskId: string,
    actor: RecoveryActor,
    input: VerifiedProgressInput,
  ): Promise<{ closed: boolean; recovery: ShepherdRecoverySummaryView }> {
    reqKey(input.requestKey);
    if (!VALID_PROGRESS_KINDS.has(input.progressKind)) {
      throw new InvalidRequestFault('progressKind must be status_transition, report_saved, subtask_progress, lease_acquired, or human_resumed', 'RECOVERY_INVALID_PROGRESS_KIND');
    }
    const progressRef = reqText(input.progressRef, 'progressRef', SHORT_MAX);
    const note = optText(input.note, 'note', TEXT_MAX);

    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      const isAssignee = Boolean(actor.principalId && task.owner_principal_id && actor.principalId === String(task.owner_principal_id));
      if (isAssignee && !actor.isAccountOwner && !actor.isAdmin) {
        throw new ForbiddenFault('Stalled assignee/worker cannot self-reset Shepherd recovery attempts', 'RECOVERY_SELF_RESET_FORBIDDEN');
      }
      const isShepherd = Boolean(actor.principalId && task.shepherd_principal_id && actor.principalId === String(task.shepherd_principal_id));
      const isVerifier = Boolean(actor.principalId && task.verifier_principal_id && actor.principalId === String(task.verifier_principal_id));
      const isAuthorized = actor.isAdmin || actor.isAccountOwner || isShepherd || isVerifier;
      if (!isAuthorized) {
        throw new ForbiddenFault('Only the assigned Shepherd, independent Verifier, or Account/Project owner may record verified recovery progress', 'RECOVERY_PROGRESS_FORBIDDEN');
      }
      if (input.progressKind === 'human_resumed' && !actor.isAccountOwner && !actor.isAdmin) {
        throw new ForbiddenFault('Only an Account/Project owner or administrator may confirm human_resumed progress', 'RECOVERY_PROGRESS_FORBIDDEN');
      }
      if (String(task.status) === 'stuck' && input.progressKind !== 'human_resumed') {
        throw new ConflictFault('Task is still Stuck; resolve human escalation before resetting recovery counter', 'TASK_STILL_STUCK');
      }
      const openEsc = await client.query(
        `SELECT 1 FROM task_stuck_escalations WHERE task_id = $1 AND resolved_at IS NULL LIMIT 1`,
        [taskId],
      );
      if (openEsc.rowCount) {
        throw new ConflictFault('Open human escalation remains unresolved', 'OPEN_ESCALATION_UNRESOLVED');
      }

      const epRes = await client.query(
        `SELECT * FROM task_shepherd_recovery_episodes
          WHERE task_id = $1 AND status IN ('open', 'escalated')
          FOR UPDATE`,
        [taskId],
      );
      const ep = epRes.rows[0];
      if (!ep) {
        const recovery = await this.inspect(taskId, actor, client);
        return { closed: false, recovery };
      }

      await this.assertVerifiedProgressBacking(client, taskId, input.progressKind, progressRef, ep.opened_at);

      await client.query(
        `UPDATE task_shepherd_recovery_episodes
            SET status = 'recovered',
                cooldown_until = NULL,
                remaining_blocker = NULL,
                next_eligible_action = NULL,
                verified_progress_kind = $2,
                verified_progress_ref = $3,
                verified_progress_at = NOW(),
                verified_progress_by_principal_id = $4,
                closed_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [ep.id, input.progressKind, progressRef, actor.principalId],
      );

      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', 'task.shepherd_recovery_reset', $2, $3, $4, TRUE)`,
        [
          taskId,
          note ? `Verified progress (${input.progressKind}): ${note}` : `Verified progress (${input.progressKind}); recovery episode closed.`,
          actor.principalId,
          { episodeId: String(ep.id), progressKind: input.progressKind, progressRef },
        ],
      );

      await auditService.record({
        action: 'task.shepherd_recovery.progress_reset',
        actor: this.auditActor(actor),
        resourceType: 'task',
        resourceId: taskId,
        metadata: { episodeId: String(ep.id), progressKind: input.progressKind, progressRef },
      }, client);

      const recovery = await this.inspect(taskId, actor, client);
      return { closed: true, recovery };
    });
  }

  private async verifyReportOnTask(
    client: PoolClient,
    taskId: string,
    reportId: string,
    since?: unknown,
  ): Promise<boolean> {
    const found = await client.query(
      `SELECT 1 FROM reports r
        WHERE r.id = $1::uuid AND (r.source_task_id = $2::uuid OR $2::uuid = ANY(r.task_ids)
          OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $2::uuid AND tr.kind = 'report' AND tr.target_id = r.id AND tr.unlinked_at IS NULL))
          AND r.deleted_at IS NULL
          AND ($3::timestamptz IS NULL OR COALESCE(r.updated_at, r.created_at) >= $3::timestamptz)
        LIMIT 1`,
      [reportId, taskId, since ? iso(since) : null],
    );
    return Boolean(found.rowCount);
  }

  private async assertVerifiedProgressBacking(
    client: PoolClient,
    taskId: string,
    kind: VerifiedProgressInput['progressKind'],
    progressRef: string,
    episodeOpenedAt: unknown,
  ): Promise<void> {
    const sinceIso = iso(episodeOpenedAt);
    if (kind === 'report_saved') {
      if (!UUID_RE.test(progressRef) || !(await this.verifyReportOnTask(client, taskId, progressRef, sinceIso))) {
        throw new ConflictFault('Verified linked Report progress could not be confirmed after episode start', 'UNVERIFIED_PROGRESS_REF');
      }
      return;
    }
    if (kind === 'lease_acquired') {
      if (!UUID_RE.test(progressRef)) {
        throw new ConflictFault('Verified active lease UUID required for lease_acquired progress', 'UNVERIFIED_PROGRESS_REF');
      }
      const res = await client.query(
        `SELECT 1 FROM task_execution_leases
          WHERE id = $1::uuid AND task_id = $2::uuid AND status = 'active' AND acquired_at >= $3::timestamptz
          LIMIT 1`,
        [progressRef, taskId, sinceIso],
      );
      if (!res.rowCount) {
        throw new ConflictFault('No active execution lease matches progressRef after episode start', 'UNVERIFIED_PROGRESS_REF');
      }
      return;
    }
    if (kind === 'subtask_progress') {
      const res = await client.query(
        `SELECT 1 FROM subtasks
          WHERE task_id = $1::uuid AND (id::text = $2 OR index::text = $2)
            AND status IN ('review', 'completed', 'skipped')
            AND updated_at >= $3::timestamptz
          LIMIT 1`,
        [taskId, progressRef, sinceIso],
      );
      if (!res.rowCount) {
        throw new ConflictFault('No updated Subtask progress matches progressRef after episode start', 'UNVERIFIED_PROGRESS_REF');
      }
      return;
    }
    if (kind === 'status_transition') {
      if (!UUID_RE.test(progressRef)) {
        throw new ConflictFault('Verified stream entry UUID required for status_transition progress', 'UNVERIFIED_PROGRESS_REF');
      }
      const res = await client.query(
        `SELECT 1 FROM task_stream_entries
          WHERE id = $1::uuid AND task_id = $2::uuid AND event_type = 'task.transitioned' AND created_at >= $3::timestamptz
          LIMIT 1`,
        [progressRef, taskId, sinceIso],
      );
      if (!res.rowCount) {
        throw new ConflictFault('No matching task transition stream entry found after episode start', 'UNVERIFIED_PROGRESS_REF');
      }
      return;
    }
    // human_resumed: backed by recorded resume transition entry on this Task.
    const res = await client.query(
      `SELECT 1 FROM task_stream_entries
        WHERE task_id = $1::uuid AND event_type = 'task.transitioned'
          AND metadata->>'resume' = 'true' AND metadata->>'resumeRequestKey' = $2
        LIMIT 1`,
      [taskId, progressRef],
    );
    if (!res.rowCount) {
      throw new ConflictFault('No matching human resume transition exists for progressRef', 'UNVERIFIED_PROGRESS_REF');
    }
  }

  private async assertVerifiedEvidence(client: PoolClient, taskId: string, refs: EvidenceRefInput[]): Promise<void> {
    if (!refs.length) {
      throw new InvalidRequestFault(
        'Factual answers during Shepherd recovery require at least one verified Board evidence reference',
        'VERIFIED_EVIDENCE_REQUIRED',
      );
    }
    for (const ref of refs) {
      const id = typeof ref?.id === 'string' ? ref.id.trim() : '';
      if (!UUID_RE.test(id)) {
        throw new InvalidRequestFault('Each evidenceRef must include a valid UUID id', 'VERIFIED_EVIDENCE_REQUIRED');
      }
      if (ref.type === 'report') {
        if (!(await this.verifyReportOnTask(client, taskId, id))) {
          throw new ConflictFault(`Referenced Report ${id} is not verified on Task ${taskId}`, 'EVIDENCE_NOT_FOUND');
        }
      } else if (ref.type === 'task_stream') {
        const found = await client.query(
          `SELECT 1 FROM task_stream_entries WHERE id = $1::uuid AND task_id = $2::uuid LIMIT 1`,
          [id, taskId],
        );
        if (!found.rowCount) {
          throw new ConflictFault(`Referenced stream entry ${id} not found on Task ${taskId}`, 'EVIDENCE_NOT_FOUND');
        }
      } else if (ref.type === 'task_reference') {
        const found = await client.query(
          `SELECT 1 FROM task_references WHERE id = $1::uuid AND task_id = $2::uuid LIMIT 1`,
          [id, taskId],
        );
        if (!found.rowCount) {
          throw new ConflictFault(`Referenced task_reference ${id} not found on Task ${taskId}`, 'EVIDENCE_NOT_FOUND');
        }
      } else if (ref.type === 'dependency') {
        const found = await client.query(
          `SELECT 1 FROM task_dependencies WHERE task_id = $1::uuid AND depends_on_task_id = $2::uuid LIMIT 1`,
          [taskId, id],
        );
        if (!found.rowCount) {
          throw new ConflictFault(`Referenced dependency ${id} not linked on Task ${taskId}`, 'EVIDENCE_NOT_FOUND');
        }
      } else {
        throw new InvalidRequestFault(`Unsupported evidenceRef type '${String((ref as any).type)}'`, 'VERIFIED_EVIDENCE_REQUIRED');
      }
    }
  }

  private episodeView(row: any): RecoveryEpisodeView {
    return {
      id: String(row.id),
      episodeNo: Number(row.episode_no),
      status: row.status,
      triggerKind: row.trigger_kind,
      attemptsUsed: Number(row.attempts_used ?? 0),
      maxAttempts: Number(row.max_attempts ?? SHEPHERD_RECOVERY_MAX_ATTEMPTS),
      cooldownUntil: iso(row.cooldown_until),
      remainingBlocker: row.remaining_blocker ?? null,
      nextEligibleAction: row.next_eligible_action ?? null,
      escalatedEscalationId: row.escalated_escalation_id ? String(row.escalated_escalation_id) : null,
      verifiedProgressKind: row.verified_progress_kind ?? null,
      verifiedProgressRef: row.verified_progress_ref ?? null,
      verifiedProgressAt: iso(row.verified_progress_at),
      lastAckAt: iso(row.last_ack_at),
      openedAt: iso(row.opened_at) as string,
      closedAt: iso(row.closed_at),
    };
  }

  private attemptView(row: any): RecoveryAttemptView {
    return {
      id: String(row.id),
      episodeId: String(row.episode_id),
      attemptNo: Number(row.attempt_no),
      actionKind: row.action_kind,
      outcome: row.outcome,
      summary: String(row.summary),
      question: row.question ?? null,
      remainingBlocker: row.remaining_blocker ?? null,
      nextEligibleAction: row.next_eligible_action ?? null,
      evidenceRefs: Array.isArray(row.evidence_refs) ? row.evidence_refs : [],
      actorPrincipalId: row.actor_principal_id ? String(row.actor_principal_id) : null,
      actorHandle: String(row.actor_handle),
      actorHarness: String(row.actor_harness),
      createdAt: iso(row.created_at) as string,
    };
  }

  private async lockTask(client: PoolClient, taskId: string): Promise<Record<string, any>> {
    const found = await client.query('SELECT * FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!found.rowCount) throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');
    return found.rows[0];
  }

  private auditActor(actor: RecoveryActor) {
    if (actor.auditActor) return actor.auditActor as any;
    return { handle: actor.handle, principalId: actor.principalId, authMethod: actor.mainConnector ? 'principal_api_key' : 'system' } as any;
  }

  private async inTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

export const taskShepherdRecoveryService = new TaskShepherdRecoveryService();
