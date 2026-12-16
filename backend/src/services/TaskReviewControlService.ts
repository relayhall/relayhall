/**
 * Card 1f225c9f: explain Stuck, count rework once, let a human extend the limit.
 *
 * One read model and four acts over the existing review ledger:
 *
 *  - `explain`: why a Task is Stuck (its origin, the latest blocker, who must
 *    decide, how to resume), whether any review exists, the review-attempt
 *    budget (tasks.attempt_count / tasks.max_retries) beside the separate run
 *    retry budget (tasks.run_attempt_count / tasks.max_run_retries), missing
 *    criteria for legacy Tasks, and the direct-Stuck and extension history.
 *  - `raiseStuck`: the assignee or implementer marks a genuine blocker before
 *    submission. Requires a reason, the specific human question, current
 *    evidence and a safe next step. Consumes no review attempt and no run retry.
 *  - `respond`: an authorized person answers the open question.
 *  - `extendReviewLimit`: an authorized person adds a bounded allowance, in the
 *    panel or by an attributable instruction to their appointed Main connector.
 *    The Task's assignee, Shepherd and Verifier can never extend their own
 *    allowance. Extending never resumes the Task.
 *  - `resume`: the separate authorized act that returns a Stuck Task to To Do,
 *    after the blockers are reassessed (an exhausted budget or an unanswered
 *    question refuses).
 *
 * Every act is one transaction under the Task row lock and is idempotent by a
 * caller-chosen request key, so a replayed delivery never writes twice.
 */
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { ConflictFault, ForbiddenFault, InvalidRequestFault, NotFoundFault } from '../utils/httpErrors';
import { feedEventService } from './FeedEventService';
import { auditService } from './AuditService';
import { syncTaskReadiness } from '../utils/taskReadiness';
import { connectorSelectabilityService } from './ConnectorSelectabilityService';
import { executionDriftService } from './ExecutionDriftService';
import type { AuthorizationActor } from './AuthorizationService';
import {
  taskShepherdRecoveryService,
  type BlockerCategory,
  type ShepherdRecoverySummaryView,
} from './TaskShepherdRecoveryService';
import { TELEMETRY_STALE_MS } from './TelemetryService';
import { resolveEffectiveSuccessCriteria } from '../utils/defaultSuccessCriteria';

export const REVIEW_LIMIT_MAX = 10;
export const REVIEW_EXTENSION_MAX_STEP = 3;
const TEXT_MAX = 4000;
const EVIDENCE_MAX = 8000;
const REQUEST_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export type StuckOrigin =
  | 'assignee_blocker'
  | 'shepherd_recovery_exhausted'
  | 'shepherd_early_escalation'
  | 'verifier_escalation'
  | 'review_attempts_exhausted'
  | 'run_retries_exhausted'
  | 'subtask_escalation'
  | 'unrecorded';

export interface PrincipalRef { principalId: string | null; handle: string | null }

export interface ReviewDecisionView {
  id: string;
  decision: 'pass' | 'reject' | 'escalate';
  summary: string;
  at: string | null;
  statusBefore: string | null;
  statusAfter: string | null;
  triggeredBy: string | null;
  charged: boolean;
}

export interface StuckEscalationView {
  id: string;
  origin: 'assignee_blocker' | 'shepherd_recovery_exhausted' | 'shepherd_early_escalation';
  statusBefore: string;
  reason: string;
  question: string;
  evidence: string;
  safeNextStep: string;
  blockerCategory: BlockerCategory | null;
  requiredAuthorityHint: string | null;
  targetServiceId: string | null;
  supportGuidance: string | null;
  grantReference: string | null;
  raisedBy: PrincipalRef;
  raisedAt: string;
  response: string | null;
  respondedBy: PrincipalRef | null;
  respondedAt: string | null;
  resolvedAt: string | null;
  resolvedBy: PrincipalRef | null;
}

export interface ReviewLimitExtensionView {
  id: string;
  channel: 'panel' | 'main_connector';
  actor: PrincipalRef;
  instructedBy: PrincipalRef | null;
  instruction: string | null;
  reason: string;
  guidance: string | null;
  priorLimit: number;
  newLimit: number;
  attemptsUsed: number;
  remainingBefore: number;
  remainingAfter: number;
  createdAt: string;
}

export type ReviewControlAct = 'raiseStuck' | 'respond' | 'extend' | 'resume';

export interface ReviewControls {
  taskId: string;
  status: string;
  review: {
    used: number;
    limit: number;
    remaining: number;
    exhausted: boolean;
    noPriorReview: boolean;
    lastDecision: ReviewDecisionView | null;
    decisions: ReviewDecisionView[];
  };
  runRetries: { used: number; limit: number };
  criteria: {
    count: number;
    customCount: number;
    missing: boolean;
    usingDefaultCriteria: boolean;
    items: string[];
    howToAdd: string;
    whoCanAdd: string;
    viewerCanAdd: boolean;
  };
  stuck: null | {
    origin: StuckOrigin;
    originLabel: string;
    since: string | null;
    latestBlocker: string | null;
    owner: PrincipalRef | null;
    decisionNeeded: string;
    howToResume: string;
    reviewConsumed: boolean;
  };
  idle: null | { since: string; reason: string; label: string };
  shepherdRecovery: ShepherdRecoverySummaryView;
  escalations: StuckEscalationView[];
  extensions: ReviewLimitExtensionView[];
  viewer: {
    canRaiseStuck: boolean;
    canRespond: boolean;
    canExtend: boolean;
    canResume: boolean;
    refusals: Partial<Record<ReviewControlAct, string>>;
  };
  bounds: { maxLimit: number; maxPerExtension: number };
}

/**
 * Who is acting, as the route resolved it from the authenticated request.
 * `ownerOrAdmin` is the Task owner/administrator standing the route computed
 * with the shared helper; it is authority evidence, re-read per request.
 */
export interface ReviewControlActor {
  principalId: string | null;
  handle: string;
  kind: string | null;
  /** The acting link is bound to a Task (an Agent) — never a human decision. */
  boundTaskId: string | null;
  boundTaskRole: string | null;
  /** The credential is an appointed Main connector acting for its Account. */
  mainConnector: boolean;
  /** The human Account behind a Main connector (or the human itself). */
  accountPrincipalId: string | null;
  accountHandle: string | null;
  ownerOrAdmin: boolean;
  /** Current read authority on the Task (the point stage already concealed an unreadable Task). */
  canRead: boolean;
  /** Current write authority on the Task (claimant/assignee write path). */
  canWrite: boolean;
  /** Can write the Verifier-owned success criteria now. */
  canEditCriteria: boolean;
  /** Full request audit actor (authMethod, credentialId, transport, etc.). */
  auditActor?: Record<string, unknown> | null;
  /** Authorization actor for option/drift read-visibility decisions. */
  authorization?: AuthorizationActor | null;
}

export interface RaiseStuckInput {
  reason: unknown;
  question: unknown;
  evidence: unknown;
  safeNextStep: unknown;
  blockerCategory?: unknown;
  requiredAuthorityHint?: unknown;
  targetServiceId?: unknown;
  requestKey: unknown;
}
export interface RespondInput {
  response: unknown;
  supportGuidance?: unknown;
  grantReference?: unknown;
  requestKey: unknown;
}
export interface ExtendInput {
  additionalAttempts: unknown; reason: unknown; guidance?: unknown; channel: unknown;
  instruction?: unknown; expectedLimit: unknown; requestKey: unknown;
}
export interface ResumeInput {
  guidance: unknown;
  response?: unknown;
  grantReference?: unknown;
  confirmAvailability?: unknown;
  requestKey: unknown;
}

function text(value: unknown, field: string, max = TEXT_MAX, required = true): string | null {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    if (required) throw new InvalidRequestFault(`${field} is required`, 'REVIEW_CONTROL_FIELD_REQUIRED');
    return null;
  }
  if (typeof value !== 'string') throw new InvalidRequestFault(`${field} must be a string`, 'REVIEW_CONTROL_FIELD_INVALID');
  const trimmed = value.trim();
  if (trimmed.length > max) throw new InvalidRequestFault(`${field} must be at most ${max} characters`, 'REVIEW_CONTROL_FIELD_INVALID');
  return trimmed;
}

function requestKeyOf(value: unknown): string {
  if (typeof value !== 'string' || !REQUEST_KEY.test(value)) {
    throw new InvalidRequestFault('requestKey must be 8-128 characters of letters, digits, dot, underscore, colon or dash', 'REVIEW_CONTROL_REQUEST_KEY');
  }
  return value;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** True when a review history entry consumed a review attempt. */
export function historyEntryCharged(entry: Record<string, unknown>): boolean {
  if (typeof entry.charged === 'boolean') return entry.charged;
  if (entry.decision === 'reject') return true;
  if (entry.decision !== 'escalate') return false;
  const findings = Array.isArray(entry.findings) ? entry.findings as Array<Record<string, unknown>> : [];
  const summary = typeof entry.summary === 'string' ? entry.summary : '';
  return /retry budget exhausted|after manual rejection|review attempts exhausted/i.test(summary)
    || findings.some((f) => typeof f?.message === 'string' && /retry budget exhausted|review attempts exhausted/i.test(String(f.message)));
}

const BLOCKER_CATEGORIES = new Set<BlockerCategory>([
  'decision_needed',
  'access_missing',
  'device_offline',
  'external_blocker',
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseBlockerCategory(value: unknown): BlockerCategory | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !BLOCKER_CATEGORIES.has(value as BlockerCategory)) {
    throw new InvalidRequestFault(
      'blockerCategory must be decision_needed, access_missing, device_offline, or external_blocker',
      'REVIEW_CONTROL_FIELD_INVALID',
    );
  }
  return value as BlockerCategory;
}

const ORIGIN_LABELS: Record<StuckOrigin, string> = {
  assignee_blocker: 'Direct Stuck raised by the assignee before submission',
  shepherd_recovery_exhausted: 'Shepherd recovery exhausted (3/3 attempts failed) and escalated to human',
  shepherd_early_escalation: 'Early Shepherd escalation requiring human decision or authority',
  verifier_escalation: 'Verifier escalation',
  review_attempts_exhausted: 'Review attempts exhausted',
  run_retries_exhausted: 'Run retries exhausted',
  subtask_escalation: 'A Subtask was escalated to Stuck',
  unrecorded: 'No origin was recorded (legacy Stuck)',
};

type TaskRow = Record<string, any>;

export class TaskReviewControlService {
  constructor(private readonly pool: Pool = defaultPool) {}

  // ── read model ────────────────────────────────────────────────────────────

  async explain(taskId: string, actor: ReviewControlActor, client?: PoolClient): Promise<ReviewControls> {
    const q = client ?? this.pool;
    const found = await q.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    const task: TaskRow | undefined = found.rows[0];
    if (!task) throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');

    const [escalationRows, extensionRows, attemptRows, stuckEntry, stuckSubtasks, handles, subtaskCountRes] = await Promise.all([
      q.query('SELECT * FROM task_stuck_escalations WHERE task_id = $1 ORDER BY raised_at DESC, id DESC LIMIT 50', [taskId]),
      q.query('SELECT * FROM task_review_limit_extensions WHERE task_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50', [taskId]),
      q.query(
        `SELECT id, attempt_no, status, verdict, finished_at, started_at
           FROM task_review_attempts WHERE task_id = $1 ORDER BY attempt_no DESC LIMIT 50`, [taskId]),
      q.query(
        `SELECT content, metadata, created_at, author_principal_id
           FROM task_stream_entries
          WHERE task_id = $1 AND event_type = 'task.transitioned' AND metadata->>'to' = 'stuck'
          ORDER BY stream_offset DESC LIMIT 1`, [taskId]),
      q.query(`SELECT index, title, blocked_reason, updated_at FROM subtasks WHERE task_id = $1 AND status = 'stuck' ORDER BY index`, [taskId]),
      q.query(
        `SELECT id::text AS id, handle FROM principals
          WHERE id = ANY($1::uuid[])`,
        [[task.owner_principal_id, task.account_owner_principal_id, task.verifier_principal_id,
          task.shepherd_principal_id, task.intended_assignee_principal_id, task.creator_principal_id]
          .filter(Boolean).map(String)]),
      q.query('SELECT COUNT(*)::int AS cnt FROM subtasks WHERE task_id = $1', [taskId]),
    ]);
    const handleOf = new Map<string, string>(handles.rows.map((row: any) => [String(row.id), String(row.handle)]));
    const ref = (id: unknown): PrincipalRef | null => (id ? { principalId: String(id), handle: handleOf.get(String(id)) ?? null } : null);

    const used = Number(task.attempt_count ?? 0);
    const limit = Number(task.max_retries ?? 3);
    const remaining = Math.max(limit - used, 0);
    const exhausted = used >= limit;

    const history = Array.isArray(task.review_history) ? task.review_history as Array<Record<string, unknown>> : [];
    const decisions: ReviewDecisionView[] = history
      .filter((entry) => entry && ['pass', 'reject', 'escalate'].includes(String(entry.decision)))
      .map((entry, index) => ({
        id: typeof entry.id === 'string' ? entry.id : `history-${index}`,
        decision: entry.decision as ReviewDecisionView['decision'],
        summary: typeof entry.summary === 'string' ? entry.summary : '',
        at: iso(entry.completedAt ?? entry.createdAt),
        statusBefore: typeof entry.statusBefore === 'string' ? entry.statusBefore : null,
        statusAfter: typeof entry.statusAfter === 'string' ? entry.statusAfter : null,
        triggeredBy: typeof entry.triggeredBy === 'string' ? entry.triggeredBy : null,
        charged: historyEntryCharged(entry),
      }))
      .reverse();
    // A ledger verdict with no compatibility history entry (a native review)
    // is still a decision; never invent one that is in neither place.
    const historyIds = new Set(history.map((entry) => (entry as any)?.verdictAttemptId).filter(Boolean));
    for (const row of attemptRows.rows) {
      if (row.status === 'running' || historyIds.has(String(row.id))) continue;
      const verdict = row.verdict && typeof row.verdict === 'object' ? row.verdict : {};
      const historyEntryId = typeof verdict.historyEntryId === 'string' ? verdict.historyEntryId : null;
      if (historyEntryId && decisions.some((d) => d.id === historyEntryId)) continue;
      const decision = row.status === 'passed' ? 'pass' : row.status === 'rejected' ? 'reject' : 'escalate';
      decisions.push({
        id: String(row.id),
        decision,
        summary: typeof verdict.summary === 'string' ? verdict.summary : `Review attempt ${row.attempt_no} ${row.status}`,
        at: iso(row.finished_at ?? row.started_at),
        statusBefore: 'review',
        statusAfter: null,
        triggeredBy: 'verifier',
        charged: decision === 'reject',
      });
    }
    decisions.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
    const noPriorReview = decisions.length === 0 && used === 0;

    const subtaskCount = Number(subtaskCountRes.rows[0]?.cnt ?? 0);
    const resolvedCriteria = resolveEffectiveSuccessCriteria({
      success_criteria: task.success_criteria,
      definition_of_done: task.definition_of_done,
      title: task.title ? String(task.title) : null,
      description: task.description ? String(task.description) : null,
      subtaskCount,
    });
    const escalations = escalationRows.rows.map((row: any) => this.escalationView(row));
    const extensions = extensionRows.rows.map((row: any) => this.extensionView(row));
    const open = escalations.find((e) => e.resolvedAt === null) ?? null;

    let stuck: ReviewControls['stuck'] = null;
    if (task.status === 'stuck') {
      const meta = (stuckEntry.rows[0]?.metadata ?? {}) as Record<string, unknown>;
      const since = iso(stuckEntry.rows[0]?.created_at ?? task.updated_at);
      const decider = ref(task.account_owner_principal_id) ?? ref(task.creator_principal_id);
      let origin: StuckOrigin;
      if (open) {
        origin = open.origin === 'shepherd_recovery_exhausted' || open.origin === 'shepherd_early_escalation'
          ? open.origin
          : 'assignee_blocker';
      } else if (meta.origin === 'shepherd_recovery_exhausted') origin = 'shepherd_recovery_exhausted';
      else if (meta.origin === 'shepherd_early_escalation') origin = 'shepherd_early_escalation';
      else if (meta.origin === 'assignee_blocker') origin = 'assignee_blocker';
      else if (meta.reason === 'run_retries_exhausted') origin = 'run_retries_exhausted';
      else if (meta.origin === 'review_attempts_exhausted' || ((meta.decision === 'escalate' || task.needs_review) && exhausted && used > 0)) origin = 'review_attempts_exhausted';
      else if (stuckSubtasks.rows.length > 0) origin = 'subtask_escalation';
      else if (meta.decision === 'escalate' || meta.origin === 'verifier_escalation' || task.needs_review === true) origin = 'verifier_escalation';
      else origin = 'unrecorded';

      const latestDecision = decisions[0] ?? null;
      let latestBlocker: string | null = task.blocked_reason ? String(task.blocked_reason) : null;
      let decisionNeeded: string;
      let howToResume: string;
      let owner: PrincipalRef | null = decider;
      switch (origin) {
        case 'assignee_blocker':
        case 'shepherd_recovery_exhausted':
        case 'shepherd_early_escalation': {
          const latest = open ?? escalations[0];
          latestBlocker = latest?.reason ?? latestBlocker;
          const actorLabel = origin === 'assignee_blocker' ? 'assignee' : 'Shepherd';
          const catSuffix = latest?.blockerCategory ? ` [${latest.blockerCategory}]` : '';
          decisionNeeded = latest
            ? `Answer the ${actorLabel}'s question${catSuffix}: ${latest.question}`
            : `Answer the ${actorLabel}'s question.`;
          const needsAvailConfirm = latest?.blockerCategory === 'access_missing' || latest?.blockerCategory === 'device_offline';
          howToResume = latest?.response
            ? `The question has an answer.${needsAvailConfirm ? ' Verify access grant or target device availability, then' : ' An authorized person reassesses the blocker and'} uses Resume to return the Task to To Do. Review and run retries were not consumed by escalation.`
            : `An authorized person answers the question (and records support guidance or a separate access grant if needed)${needsAvailConfirm ? ', confirms access/device availability,' : ''} then uses Resume to return the Task to To Do.`;
          break;
        }
        case 'review_attempts_exhausted':
          latestBlocker = latestDecision?.summary || latestBlocker;
          decisionNeeded = `All ${limit} review attempts are used (${used}/${limit}). Decide whether to give guidance and add a bounded allowance, change the scope, or stop the work.`;
          howToResume = 'An authorized person adds review attempts (panel, or an explicit instruction to their Main connector), reassesses the blocker, then uses Resume. Used attempts are kept.';
          break;
        case 'verifier_escalation':
          latestBlocker = latestBlocker ?? latestDecision?.summary ?? null;
          owner = decider;
          decisionNeeded = 'The Verifier escalated this review to a person. Read the escalation reason and decide the next step.';
          howToResume = exhausted
            ? 'Add review attempts first, then use Resume.'
            : `Use Resume after answering the escalation. ${remaining} review attempt(s) remain; the escalation used none.`;
          break;
        case 'run_retries_exhausted':
          decisionNeeded = `Automatic run retries are exhausted (${Number(task.run_attempt_count ?? 0)}/${Number(task.max_run_retries ?? 3)}). Check the execution failure before trying again.`;
          howToResume = 'An authorized person fixes the execution cause and uses Resume. Run retries are a separate budget from review attempts.';
          break;
        case 'subtask_escalation': {
          const first = stuckSubtasks.rows[0];
          latestBlocker = first?.blocked_reason ? String(first.blocked_reason) : (latestBlocker ?? `Subtask ${Number(first?.index) + 1} is Stuck`);
          decisionNeeded = `Subtask ${Number(first?.index) + 1} (${String(first?.title ?? '')}) is Stuck and needs a decision.`;
          howToResume = 'Resolve the Stuck Subtask, then use Resume for the Task.';
          break;
        }
        default:
          decisionNeeded = 'No reason, question or review was recorded for this Stuck item. Ask the assignee what is blocked, or read the Timeline.';
          howToResume = 'An authorized person records guidance and uses Resume. Nothing was charged to review attempts.';
      }
      stuck = {
        origin,
        originLabel: ORIGIN_LABELS[origin],
        since,
        latestBlocker,
        owner,
        decisionNeeded,
        howToResume,
        reviewConsumed: origin === 'review_attempts_exhausted',
      };
    }

    const shepherdRecovery = await taskShepherdRecoveryService.inspect(taskId, {
      principalId: actor.principalId,
      handle: actor.handle,
      isHuman: actor.kind === 'human',
      mainConnector: actor.mainConnector,
      accountPrincipalId: actor.accountPrincipalId,
      accountHandle: actor.accountHandle,
      isAccountOwner: actor.ownerOrAdmin,
      isAdmin: actor.ownerOrAdmin,
      scopes: actor.canWrite ? ['tasks:read', 'tasks:write'] : ['tasks:read'],
      auditActor: actor.auditActor ?? undefined,
    }, client);

    const liveWorkActive = Boolean(
      shepherdRecovery?.preflight?.livenessState === 'active'
      || shepherdRecovery?.condition === 'active_session'
      || (shepherdRecovery?.condition as string) === 'active_session_or_lease_live',
    );
    const idle = task.status === 'in-progress'
      && task.possibly_stalled_at
      && (task.possibly_stalled_reason === 'lease_expired' || !liveWorkActive)
      ? {
          since: iso(task.possibly_stalled_at) as string,
          reason: String(task.possibly_stalled_reason ?? 'activity_stale'),
          label: task.possibly_stalled_reason === 'lease_expired'
            ? 'Inactivity alert: the claim lease expired while In Progress. This is not Stuck and uses no review attempt.'
            : 'Inactivity alert: no recent activity while In Progress. This is not Stuck and uses no review attempt.',
        }
      : null;

    const refusals: Partial<Record<ReviewControlAct, string>> = {};
    const canRaiseStuck = await this.raiseRefusal(q, task, actor, refusals);
    const humanRefusal = this.humanDecisionRefusal(task, actor);
    let canRespond = false;
    if (humanRefusal) refusals.respond = humanRefusal;
    else if (!open) refusals.respond = 'There is no open question to answer.';
    else if (open.response) refusals.respond = 'The open question already has an answer.';
    else canRespond = true;
    let canExtend = false;
    if (humanRefusal) refusals.extend = humanRefusal;
    else if (limit >= REVIEW_LIMIT_MAX) refusals.extend = `The review attempt limit is already at its bound (${REVIEW_LIMIT_MAX}).`;
    else canExtend = true;
    let canResume = false;
    if (humanRefusal) refusals.resume = humanRefusal;
    else if (task.status !== 'stuck') refusals.resume = 'Only a Stuck Task can be resumed.';
    else if (exhausted) refusals.resume = 'All review attempts are used. Add review attempts before resuming.';
    else canResume = true;

    return {
      taskId: String(task.id),
      status: String(task.status),
      review: { used, limit, remaining, exhausted, noPriorReview, lastDecision: decisions[0] ?? null, decisions },
      runRetries: { used: Number(task.run_attempt_count ?? 0), limit: Number(task.max_run_retries ?? 3) },
      criteria: {
        count: resolvedCriteria.items.length,
        customCount: resolvedCriteria.customCount,
        missing: false,
        usingDefaultCriteria: resolvedCriteria.usingDefaultCriteria,
        items: resolvedCriteria.items,
        howToAdd: 'Open Verifier settings → Success criteria to customize one criterion per line (PATCH /tasks/{id}/success-criteria).',
        whoCanAdd: "The Task's Verifier, the Account owner or an administrator. A worker cannot write its own acceptance criteria.",
        viewerCanAdd: actor.canEditCriteria,
      },
      stuck,
      idle,
      shepherdRecovery,
      escalations,
      extensions,
      viewer: { canRaiseStuck, canRespond, canExtend, canResume, refusals },
      bounds: { maxLimit: REVIEW_LIMIT_MAX, maxPerExtension: REVIEW_EXTENSION_MAX_STEP },
    };
  }

  // ── authority ─────────────────────────────────────────────────────────────

  /** The assignee/implementer test for a direct Stuck. Never the Verifier or Shepherd. */
  private async isImplementer(q: Pool | PoolClient, task: TaskRow, actor: ReviewControlActor): Promise<boolean> {
    if (!actor.principalId) return false;
    const id = actor.principalId.toLowerCase();
    const same = (value: unknown) => Boolean(value) && String(value).toLowerCase() === id;
    if (same(task.verifier_principal_id) || same(task.shepherd_principal_id)) return false;
    if (actor.boundTaskId) {
      return String(actor.boundTaskId).toLowerCase() === String(task.id).toLowerCase()
        && (actor.boundTaskRole === null || actor.boundTaskRole === 'implementer');
    }
    if (same(task.owner_principal_id) || same(task.intended_assignee_principal_id)) return true;
    if (task.execution_service_id) {
      const svc = await q.query('SELECT principal_id FROM services WHERE id = $1', [task.execution_service_id]);
      if (same(svc.rows[0]?.principal_id)) return true;
    }
    return false;
  }

  private async raiseRefusal(q: Pool | PoolClient, task: TaskRow, actor: ReviewControlActor, refusals: Partial<Record<ReviewControlAct, string>>): Promise<boolean> {
    if (!['todo', 'in-progress'].includes(String(task.status))) {
      refusals.raiseStuck = task.status === 'review'
        ? 'The Task is in Review; the Verifier decides it. Escalation from Review is the Verifier\'s act.'
        : `A direct Stuck is raised before submission, from To Do or In Progress (current: ${task.status}).`;
      return false;
    }
    if (!actor.canWrite) {
      refusals.raiseStuck = 'You do not currently have write access to this Task.';
      return false;
    }
    if (!(await this.isImplementer(q, task, actor))) {
      refusals.raiseStuck = 'Only the Task\'s assignee or implementer can mark it Stuck before submission.';
      return false;
    }
    return true;
  }

  /**
   * A human decision: a person, or the person's appointed Main connector
   * carrying their instruction, holding Task owner/administrator standing now.
   * Never an Agent, never the Task's assignee, Shepherd or Verifier.
   */
  private humanDecisionRefusal(task: TaskRow, actor: ReviewControlActor): string | null {
    if (actor.boundTaskId || actor.kind === 'agent') return 'An Agent cannot make this decision; it belongs to an authorized person.';
    if (actor.kind !== 'human' && !actor.mainConnector) return 'Only a person, or the person\'s appointed Main connector acting on their instruction, can make this decision.';
    const ids = [actor.principalId, actor.mainConnector ? null : actor.accountPrincipalId].filter(Boolean).map((v) => String(v).toLowerCase());
    for (const [column, role] of [
      ['owner_principal_id', 'assignee'], ['intended_assignee_principal_id', 'assignee'],
      ['shepherd_principal_id', 'Shepherd'], ['verifier_principal_id', 'Verifier'],
    ] as const) {
      if (task[column] && ids.includes(String(task[column]).toLowerCase())) {
        return `The Task's ${role} cannot make this decision on its own work.`;
      }
    }
    if (!actor.ownerOrAdmin) return 'Only the Task\'s Account owner, Project owner or an administrator can make this decision.';
    return null;
  }

  private assertHuman(task: TaskRow, actor: ReviewControlActor, code: string): void {
    const refusal = this.humanDecisionRefusal(task, actor);
    if (refusal) {
      const self = /cannot make this decision on its own work/.test(refusal);
      throw new ForbiddenFault(refusal, self ? 'REVIEW_EXTENSION_SELF' : code);
    }
  }

  // ── acts ──────────────────────────────────────────────────────────────────

  async raiseStuck(taskId: string, actor: ReviewControlActor, input: RaiseStuckInput): Promise<{ replayed: boolean; escalation: StuckEscalationView }> {
    const reason = text(input.reason, 'reason') as string;
    const question = text(input.question, 'question') as string;
    const evidence = text(input.evidence, 'evidence', EVIDENCE_MAX) as string;
    const safeNextStep = text(input.safeNextStep, 'safeNextStep') as string;
    const blockerCategory = parseBlockerCategory(input.blockerCategory);
    const requiredAuthorityHint = text(input.requiredAuthorityHint, 'requiredAuthorityHint', 500, false);
    const targetServiceId = input.targetServiceId ? String(input.targetServiceId).trim() : null;
    if (targetServiceId && !UUID_RE.test(targetServiceId)) {
      throw new InvalidRequestFault('targetServiceId must be a valid UUID', 'REVIEW_CONTROL_FIELD_INVALID');
    }
    const requestKey = requestKeyOf(input.requestKey);
    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      const replay = await client.query('SELECT * FROM task_stuck_escalations WHERE task_id = $1 AND request_key = $2', [taskId, requestKey]);
      if (replay.rowCount) return { replayed: true, escalation: this.escalationView(replay.rows[0]) };
      const refusals: Partial<Record<ReviewControlAct, string>> = {};
      if (!(await this.raiseRefusal(client, task, actor, refusals))) {
        const code = !['todo', 'in-progress'].includes(String(task.status)) ? 'STUCK_BEFORE_SUBMISSION_ONLY' : 'STUCK_ASSIGNEE_ONLY';
        if (code === 'STUCK_ASSIGNEE_ONLY') throw new ForbiddenFault(refusals.raiseStuck as string, code);
        throw new ConflictFault(refusals.raiseStuck as string, code);
      }
      const inserted = await client.query(
        `INSERT INTO task_stuck_escalations
           (task_id, status_before, reason, question, evidence, safe_next_step,
            blocker_category, required_authority_hint, target_service_id,
            raised_by_principal_id, raised_by_handle, request_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [taskId, task.status, reason, question, evidence, safeNextStep,
         blockerCategory, requiredAuthorityHint, targetServiceId,
         actor.principalId, actor.handle, requestKey],
      );
      const escalation = inserted.rows[0];
      // The transition: review attempts, run retries and recovery counters are untouched.
      await client.query(
        `UPDATE tasks SET status = 'stuck', blocked_reason = $2, possibly_stalled_at = NULL, possibly_stalled_reason = NULL, updated_at = NOW()
          WHERE id = $1`, [taskId, reason]);
      await this.transitionEntry(client, taskId, String(task.status), 'stuck', actor, {
        origin: 'assignee_blocker', escalationId: String(escalation.id), reviewAttemptsCharged: 0, runRetriesCharged: 0,
      });
      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', 'task.stuck_raised', $2, $3, $4, TRUE)`,
        [taskId, `Stuck raised: ${reason}`.slice(0, 2000), actor.principalId,
          { escalationId: String(escalation.id), question, safeNextStep, reviewAttemptsCharged: 0, runRetriesCharged: 0 }],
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
          reason: 'assignee_blocker',
          origin: 'assignee_blocker',
          escalationId: String(escalation.id),
          blockerCategory,
        },
      });
      await this.emitTask(client, task, actor, { status: 'stuck', previousStatus: String(task.status), fields: ['status', 'blockedReason'] });
      await auditService.record({
        action: 'task.stuck.raise',
        actor: this.auditActor(actor),
        resourceType: 'task',
        resourceId: taskId,
        metadata: { escalationId: String(escalation.id), previousStatus: task.status, reviewAttemptsCharged: 0, runRetriesCharged: 0 },
      }, client);
      return { replayed: false, escalation: this.escalationView(escalation) };
    });
  }

  async respond(taskId: string, escalationId: string, actor: ReviewControlActor, input: RespondInput): Promise<{ replayed: boolean; escalation: StuckEscalationView }> {
    const response = text(input.response, 'response', EVIDENCE_MAX) as string;
    const supportGuidance = text(input.supportGuidance, 'supportGuidance', EVIDENCE_MAX, false);
    const grantReference = text(input.grantReference, 'grantReference', 1000, false);
    requestKeyOf(input.requestKey);
    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      const found = await client.query('SELECT * FROM task_stuck_escalations WHERE id = $1 AND task_id = $2 FOR UPDATE', [escalationId, taskId]);
      if (!found.rowCount) throw new NotFoundFault('Stuck escalation not found', 'STUCK_ESCALATION_NOT_FOUND');
      const row = found.rows[0];
      if (row.response !== null) {
        if (row.response === response) return { replayed: true, escalation: this.escalationView(row) };
        throw new ConflictFault('This question already has an answer', 'STUCK_ALREADY_ANSWERED');
      }
      this.assertHuman(task, actor, 'STUCK_RESPONSE_FORBIDDEN');
      if (row.resolved_at !== null) throw new ConflictFault('This Stuck escalation is already resolved', 'STUCK_ESCALATION_RESOLVED');
      const updated = await this.recordResponse(client, escalationId, response, actor, supportGuidance, grantReference);
      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', 'task.stuck_answered', $2, $3, $4, TRUE)`,
        [taskId, `Answer: ${response}`.slice(0, 2000), actor.principalId,
          { escalationId, channel: actor.mainConnector ? 'main_connector' : 'panel', onBehalfOf: actor.mainConnector ? actor.accountPrincipalId : null }],
      );
      await auditService.record({
        action: 'task.stuck.respond', actor: this.auditActor(actor), resourceType: 'task', resourceId: taskId,
        metadata: { escalationId },
      }, client);
      return { replayed: false, escalation: this.escalationView(updated) };
    });
  }

  async extendReviewLimit(taskId: string, actor: ReviewControlActor, input: ExtendInput): Promise<{ replayed: boolean; extension: ReviewLimitExtensionView }> {
    const requestKey = requestKeyOf(input.requestKey);
    const channel = input.channel === 'panel' || input.channel === 'main_connector' ? input.channel : null;
    if (!channel) throw new InvalidRequestFault("channel must be 'panel' or 'main_connector'", 'REVIEW_CONTROL_FIELD_INVALID');
    const additional = Number(input.additionalAttempts);
    if (!Number.isInteger(additional) || additional < 1 || additional > REVIEW_EXTENSION_MAX_STEP) {
      throw new InvalidRequestFault(`additionalAttempts must be an integer from 1 to ${REVIEW_EXTENSION_MAX_STEP}`, 'REVIEW_LIMIT_BOUND');
    }
    const expectedLimit = Number(input.expectedLimit);
    if (!Number.isInteger(expectedLimit)) throw new InvalidRequestFault('expectedLimit (the limit you are extending) is required', 'REVIEW_CONTROL_FIELD_REQUIRED');
    const reason = text(input.reason, 'reason') as string;
    const guidance = text(input.guidance, 'guidance', EVIDENCE_MAX, false);
    const instruction = text(input.instruction, 'instruction', TEXT_MAX, channel === 'main_connector');
    if (channel === 'main_connector' && !actor.mainConnector) {
      throw new ForbiddenFault('The main_connector channel is only for an appointed Main connector carrying its person\'s instruction', 'REVIEW_EXTENSION_FORBIDDEN');
    }
    if (channel === 'panel' && actor.mainConnector) {
      throw new InvalidRequestFault("A Main connector records the person's instruction with channel 'main_connector'", 'REVIEW_CONTROL_FIELD_INVALID');
    }
    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      const replay = await client.query('SELECT * FROM task_review_limit_extensions WHERE task_id = $1 AND request_key = $2', [taskId, requestKey]);
      if (replay.rowCount) return { replayed: true, extension: this.extensionView(replay.rows[0]) };
      this.assertHuman(task, actor, 'REVIEW_EXTENSION_FORBIDDEN');
      if (['completed', 'archived'].includes(String(task.status))) {
        throw new ConflictFault(`A ${task.status} Task has no review allowance to extend`, 'TASK_TERMINAL');
      }
      const prior = Number(task.max_retries ?? 3);
      if (prior !== expectedLimit) {
        throw new ConflictFault(`The review attempt limit changed (now ${prior}); reload and decide again`, 'REVIEW_LIMIT_CHANGED');
      }
      const next = prior + additional;
      if (next > REVIEW_LIMIT_MAX) {
        throw new ConflictFault(`The review attempt limit is bounded at ${REVIEW_LIMIT_MAX} (current ${prior})`, 'REVIEW_LIMIT_BOUND');
      }
      const used = Number(task.attempt_count ?? 0);
      const inserted = await client.query(
        `INSERT INTO task_review_limit_extensions
           (task_id, channel, actor_principal_id, actor_handle, instructed_by_principal_id, instructed_by_handle, instruction,
            reason, guidance, prior_limit, new_limit, attempts_used, remaining_before, remaining_after, request_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [taskId, channel, actor.principalId, actor.handle,
          channel === 'main_connector' ? actor.accountPrincipalId : null,
          channel === 'main_connector' ? (actor.accountHandle ?? actor.accountPrincipalId) : null,
          instruction, reason, guidance, prior, next, used, Math.max(prior - used, 0), Math.max(next - used, 0), requestKey],
      );
      // The limit only. Status, used attempts and run retries are unchanged;
      // resuming is the separate authorized act.
      await client.query('UPDATE tasks SET max_retries = $2, updated_at = NOW() WHERE id = $1', [taskId, next]);
      const row = inserted.rows[0];
      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', 'task.review_limit_extended', $2, $3, $4, TRUE)`,
        [taskId, `Review attempts ${used}/${prior} -> ${used}/${next}: ${reason}`.slice(0, 2000), actor.principalId,
          { extensionId: String(row.id), channel, priorLimit: prior, newLimit: next, attemptsUsed: used,
            remainingBefore: Math.max(prior - used, 0), remainingAfter: Math.max(next - used, 0),
            instructedBy: channel === 'main_connector' ? actor.accountPrincipalId : null }],
      );
      await this.emitTask(client, task, actor, { fields: ['maxRetries'] });
      await auditService.record({
        action: 'task.review_limit.extend', actor: this.auditActor(actor), resourceType: 'task', resourceId: taskId,
        metadata: { extensionId: String(row.id), channel, priorLimit: prior, newLimit: next, attemptsUsed: used },
      }, client);
      return { replayed: false, extension: this.extensionView(row) };
    });
  }

  async resume(taskId: string, actor: ReviewControlActor, input: ResumeInput): Promise<{ replayed: boolean; status: string }> {
    const guidance = text(input.guidance, 'guidance', EVIDENCE_MAX) as string;
    const response = text(input.response, 'response', EVIDENCE_MAX, false);
    const grantReference = text(input.grantReference, 'grantReference', 1000, false);
    const confirmAvailability = input.confirmAvailability === true;
    const requestKey = requestKeyOf(input.requestKey);
    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      const replay = await client.query(
        `SELECT 1 FROM task_stream_entries WHERE task_id = $1 AND event_type = 'task.transitioned'
            AND metadata->>'resumeRequestKey' = $2 LIMIT 1`, [taskId, requestKey]);
      if (replay.rowCount) return { replayed: true, status: String(task.status) };
      this.assertHuman(task, actor, 'RESUME_FORBIDDEN');
      if (task.status !== 'stuck') throw new ConflictFault(`Only a Stuck Task can be resumed (current: ${task.status})`, 'TASK_NOT_STUCK');
      const used = Number(task.attempt_count ?? 0);
      const limit = Number(task.max_retries ?? 3);
      if (used >= limit) {
        throw new ConflictFault(`All review attempts are used (${used}/${limit}). Add review attempts before resuming.`, 'REVIEW_ATTEMPTS_EXHAUSTED');
      }
      await connectorSelectabilityService.assertTaskSelectionsValid(client, taskId, ['implementer', 'shepherd'], actor.authorization ?? null);
      await executionDriftService.assertNoRoleNeedsAdjustment(client, taskId, ['implementer', 'shepherd'], actor.authorization ?? null);
      const open = await client.query('SELECT * FROM task_stuck_escalations WHERE task_id = $1 AND resolved_at IS NULL FOR UPDATE', [taskId]);
      const openRow = open.rows[0];
      if (openRow) {
        const effectiveGrant = grantReference ?? openRow.grant_reference ?? null;
        if (openRow.blocker_category === 'access_missing' && !effectiveGrant && !confirmAvailability) {
          throw new ConflictFault(
            'Access-missing blocker requires a recorded grant reference or confirmed availability before returning to work',
            'ACCESS_AVAILABILITY_UNCONFIRMED',
          );
        }
        if (openRow.blocker_category === 'device_offline') {
          let deviceOnline = false;
          if (openRow.target_service_id) {
            const svcRes = await client.query('SELECT status FROM services WHERE id = $1', [openRow.target_service_id]);
            const svc = svcRes.rows[0];
            if (!svc || svc.status !== 'published') {
              throw new ConflictFault(
                'Target service/device is not published/active yet; verify device availability before resuming',
                'DEVICE_AVAILABILITY_UNCONFIRMED',
              );
            }
            const staleCutoff = new Date(Date.now() - TELEMETRY_STALE_MS).toISOString();
            const frameRes = await client.query(
              `SELECT 1 FROM telemetry_frames
                WHERE principal_id = $1 AND received_at >= $2::timestamptz
                LIMIT 1`,
              [task.owner_principal_id ?? openRow.raised_by_principal_id, staleCutoff],
            );
            deviceOnline = frameRes.rowCount ? true : confirmAvailability;
          } else {
            deviceOnline = confirmAvailability;
          }
          if (!deviceOnline) {
            throw new ConflictFault(
              'Target device availability is unconfirmed; confirm online device availability before returning to work',
              'DEVICE_AVAILABILITY_UNCONFIRMED',
            );
          }
        }
      }
      if (openRow && openRow.response === null) {
        if (!response) throw new ConflictFault('The open Stuck question needs an answer before resuming; send response', 'STUCK_RESPONSE_REQUIRED');
        await this.recordResponse(client, String(openRow.id), response, actor, null, grantReference);
      } else if (openRow && grantReference && openRow.grant_reference === null) {
        await client.query(`UPDATE task_stuck_escalations SET grant_reference = $2 WHERE id = $1`, [openRow.id, grantReference]);
      }
      if (openRow) {
        await client.query(
          `UPDATE task_stuck_escalations SET resolved_at = NOW(), resolved_by_principal_id = $2, resolved_by_handle = $3 WHERE id = $1`,
          [openRow.id, actor.principalId, actor.handle]);
      }
      await client.query(
        `UPDATE task_shepherd_recovery_episodes
            SET status = 'recovered',
                cooldown_until = NULL,
                remaining_blocker = NULL,
                next_eligible_action = NULL,
                verified_progress_kind = 'human_resumed',
                verified_progress_ref = $2,
                verified_progress_at = NOW(),
                verified_progress_by_principal_id = $3,
                closed_at = NOW(),
                updated_at = NOW()
          WHERE task_id = $1 AND status IN ('open', 'escalated')`,
        [taskId, requestKey, actor.principalId],
      );
      const stuckSubtasks = await client.query(`SELECT index FROM subtasks WHERE task_id = $1 AND status = 'stuck' ORDER BY index`, [taskId]);
      if (stuckSubtasks.rows.length > 0) {
        await client.query(
          `UPDATE subtasks SET status = 'empty', blocked_reason = NULL, updated_at = NOW()
            WHERE task_id = $1 AND status = 'stuck'`,
          [taskId],
        );
      }
      await client.query(
        `UPDATE tasks SET status = 'todo', blocked_reason = NULL, needs_review = FALSE,
                possibly_stalled_at = NULL, possibly_stalled_reason = NULL, updated_at = NOW()
          WHERE id = $1`, [taskId]);
      await this.transitionEntry(client, taskId, 'stuck', 'todo', actor, {
        resume: true, resumeRequestKey: requestKey, guidance,
        escalationId: openRow ? String(openRow.id) : null,
        attemptsUsed: used, attemptLimit: limit,
        channel: actor.mainConnector ? 'main_connector' : 'panel',
        onBehalfOf: actor.mainConnector ? actor.accountPrincipalId : null,
        stuckSubtasks: stuckSubtasks.rows.map((r: any) => Number(r.index)),
      });
      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', 'task.guidance', $2, $3, $4, TRUE)`,
        [taskId, guidance.slice(0, 2000), actor.principalId, { resume: true, escalationId: openRow ? String(openRow.id) : null }],
      );
      await this.emitTask(client, task, actor, { status: 'todo', previousStatus: 'stuck', fields: ['status', 'blockedReason'] });
      await auditService.record({
        action: 'task.resume', actor: this.auditActor(actor), resourceType: 'task', resourceId: taskId,
        metadata: { attemptsUsed: used, attemptLimit: limit, escalationId: openRow ? String(openRow.id) : null },
      }, client);
      await syncTaskReadiness(client, taskId, null);
      return { replayed: false, status: 'todo' };
    });
  }

  // ── plumbing ──────────────────────────────────────────────────────────────

  private async recordResponse(
    client: PoolClient,
    escalationId: string,
    response: string,
    actor: ReviewControlActor,
    supportGuidance: string | null = null,
    grantReference: string | null = null,
  ): Promise<any> {
    const updated = await client.query(
      `UPDATE task_stuck_escalations
          SET response = $2,
              responded_at = NOW(),
              responded_by_principal_id = $3,
              responded_by_handle = $4,
              support_guidance = COALESCE(support_guidance, $5),
              grant_reference = COALESCE(grant_reference, $6)
        WHERE id = $1 AND response IS NULL RETURNING *`,
      [
        escalationId,
        response,
        actor.principalId,
        actor.mainConnector && actor.accountHandle ? `${actor.handle} for ${actor.accountHandle}` : actor.handle,
        supportGuidance,
        grantReference,
      ],
    );
    if (!updated.rowCount) throw new ConflictFault('This question already has an answer', 'STUCK_ALREADY_ANSWERED');
    return updated.rows[0];
  }

  private async lockTask(client: PoolClient, taskId: string): Promise<TaskRow> {
    const found = await client.query('SELECT * FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!found.rowCount) throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');
    return found.rows[0];
  }

  private async transitionEntry(client: PoolClient, taskId: string, from: string, to: string, actor: ReviewControlActor, metadata: Record<string, unknown>): Promise<void> {
    await client.query(
      `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
       VALUES ($1, 'system', 'task.transitioned', $2, $3, $4, TRUE)`,
      [taskId, `${from} -> ${to}`, actor.principalId, { from, to, ...metadata }],
    );
  }

  private async emitTask(client: PoolClient, task: TaskRow, actor: ReviewControlActor, payload: Record<string, unknown>): Promise<void> {
    await feedEventService.emit(client, {
      name: 'task.updated', objectType: 'task', objectId: String(task.id),
      actorPrincipalId: actor.principalId, actorHandle: actor.handle,
      projectId: task.project_id ?? null, ownerPrincipalId: task.owner_principal_id ?? null,
      payload,
    });
  }

  private auditActor(actor: ReviewControlActor) {
    if (actor.auditActor) return actor.auditActor as any;
    return { handle: actor.handle, principalId: actor.principalId, authMethod: actor.mainConnector ? 'principal_api_key' : 'system' } as any;
  }

  private escalationView(row: any): StuckEscalationView {
    const origin = row.origin === 'shepherd_recovery_exhausted' || row.origin === 'shepherd_early_escalation'
      ? row.origin
      : 'assignee_blocker';
    return {
      id: String(row.id),
      origin,
      statusBefore: String(row.status_before),
      reason: String(row.reason),
      question: String(row.question),
      evidence: String(row.evidence),
      safeNextStep: String(row.safe_next_step),
      blockerCategory: row.blocker_category ?? null,
      requiredAuthorityHint: row.required_authority_hint ?? null,
      targetServiceId: row.target_service_id ? String(row.target_service_id) : null,
      supportGuidance: row.support_guidance ?? null,
      grantReference: row.grant_reference ?? null,
      raisedBy: { principalId: row.raised_by_principal_id ? String(row.raised_by_principal_id) : null, handle: row.raised_by_handle ?? null },
      raisedAt: iso(row.raised_at) as string,
      response: row.response ?? null,
      respondedBy: row.responded_at ? { principalId: row.responded_by_principal_id ? String(row.responded_by_principal_id) : null, handle: row.responded_by_handle ?? null } : null,
      respondedAt: iso(row.responded_at),
      resolvedAt: iso(row.resolved_at),
      resolvedBy: row.resolved_at ? { principalId: row.resolved_by_principal_id ? String(row.resolved_by_principal_id) : null, handle: row.resolved_by_handle ?? null } : null,
    };
  }

  private extensionView(row: any): ReviewLimitExtensionView {
    return {
      id: String(row.id),
      channel: row.channel,
      actor: { principalId: row.actor_principal_id ? String(row.actor_principal_id) : null, handle: row.actor_handle ?? null },
      instructedBy: row.instructed_by_handle ? { principalId: row.instructed_by_principal_id ? String(row.instructed_by_principal_id) : null, handle: row.instructed_by_handle } : null,
      instruction: row.instruction ?? null,
      reason: String(row.reason),
      guidance: row.guidance ?? null,
      priorLimit: Number(row.prior_limit),
      newLimit: Number(row.new_limit),
      attemptsUsed: Number(row.attempts_used),
      remainingBefore: Number(row.remaining_before),
      remainingAfter: Number(row.remaining_after),
      createdAt: iso(row.created_at) as string,
    };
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
      // A concurrent first write of the same request key: the loser replays.
      throw error;
    } finally {
      client.release();
    }
  }
}

export const taskReviewControlService = new TaskReviewControlService();
