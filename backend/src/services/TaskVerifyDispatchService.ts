/**
 * TaskVerifyDispatchService — Task 89b72105 / Slice D:
 * Independent background verification dispatch for whole Tasks OR individual Subtasks,
 * routed to ANY eligible active independent Verifier connector/runner when eligible and
 * preserving owner-only / security / deployment approvals strictly for human decision makers.
 *
 * Guarantees:
 *   1. Explicit scope ('task' or single 'subtask'), exact immutable evidenceRevision &
 *      SHA-256 evidenceDigest, bounded permittedActions (never complete_parent or
 *      complete_siblings), and parentState snapshot.
 *   2. Interacts cleanly with existing Service Verifier (`tasks.verifier_principal_id`),
 *      Verifier execution config (`task_role_profiles` / `scope_default_role_profiles`),
 *      Native Review (`task_native_reviews`), and Action Center (`agent_pending`,
 *      `agent_working`, `human_required`).
 *   3. Checks assignment, independence (no self-review at event time AND verdict time),
 *      usable non-revoked/unexpired credentials, published connector/runner profile, live
 *      device availability, and authority before dispatch and before recording any verdict.
 *   4. Acknowledges once per occurrence (`uq_tvdr_task_scope_occurrence`), deduplicates
 *      reconnects & simultaneous deliveries, reconciles role changes / owner intervention /
 *      stale evidence / revoked access, and rejects green-build or `seen` shortcuts.
 *   5. Subtask verdicts affect ONLY the targeted Subtask (never siblings or parent Task).
 */
import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import {
  ConflictFault,
  ForbiddenFault,
  InvalidRequestFault,
  NotFoundFault,
} from '../utils/httpErrors';
import { TELEMETRY_STALE_MS } from './TelemetryService';
import { feedEventService } from './FeedEventService';
import { auditService } from './AuditService';
import { authorizationRepository, type AuthorizationListScope } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor } from './AuthorizationService';
import { resolveEffectiveSuccessCriteria } from '../utils/defaultSuccessCriteria';
import { emitWakeTrigger } from '../utils/wakeTriggerBus';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
export const REWORK_FEEDBACK_MIN_LENGTH = 12;
const SENSITIVE_APPROVAL_RE = /\b(deploy|deployment|production|prod|release|security|permission|secret|credential|warrant|grant|owner[- ]only)\b/i;
const ALLOWED_RECONCILE_REASONS = new Set([
  'reconnect',
  'role_change',
  'owner_intervention',
  'stale_evidence',
  'revoked_access',
  'green_build_only',
]);
const ALLOWED_VERDICT_DECISIONS = new Set(['pass', 'reject', 'escalate']);

export type DispatchScopeKind = 'task' | 'subtask';
export type DispatchChannel = 'connector' | 'codex_cli' | 'human_only' | 'ineligible';
const isAgentDispatchChannel = (channel: unknown): boolean => channel === 'connector' || channel === 'codex_cli';
export type DispatchState =
  | 'queued'
  | 'acknowledged'
  | 'running'
  | 'passed'
  | 'rejected'
  | 'escalated'
  | 'stale_evidence'
  | 'revoked'
  | 'role_changed'
  | 'owner_intervened'
  | 'cancelled';

export type QueueBucket = 'agent_pending' | 'agent_working' | 'human_required' | 'resolved';

export interface VerifyDispatchActor {
  principalId: string | null;
  handle: string;
  isHuman: boolean;
  isOwnerOrAdmin: boolean;
  scopes: string[];
  authorization?: AuthorizationActor | null;
  auditActor?: Record<string, unknown>;
}

export interface DispatchVerifyInput {
  scopeKind: DispatchScopeKind;
  subtaskId?: number;
  serviceId?: string;
  occurrenceKey: string;
  requestKey: string;
  expectedEvidenceDigest?: string;
  workerPrincipalId?: string | null;
  requiresOwnerOrSecurityApproval?: boolean;
  humanApprovalReason?: string;
  queueHumanRequiredOnIneligible?: boolean;
}

export interface AckDispatchInput {
  occurrenceKey: string;
  startRun?: boolean;
}

export interface ReconcileDispatchInput {
  reason: 'reconnect' | 'role_change' | 'owner_intervention' | 'stale_evidence' | 'revoked_access' | 'green_build_only';
  note?: string;
}

export interface VerdictEvidenceRef {
  type: 'report' | 'task_stream' | 'test_receipt';
  id: string;
  summary?: string;
}

export interface RecordVerifyVerdictInput {
  decision: 'pass' | 'reject' | 'escalate';
  summary: string;
  reworkFeedback?: string;
  expectedEvidenceDigest?: string;
  evidenceRefs?: VerdictEvidenceRef[];
}

export interface VerifierExecutionConfig {
  connectorId: string | null;
  connectorName: string | null;
  harness: string | null;
  deliveryMode?: string | null;
  model: string | null;
  effort: string | null;
  personalityId: string | null;
  personalityName: string | null;
}

export interface EligibilityChecks {
  hasAssignedVerifier: boolean;
  verifierPrincipalId: string | null;
  verifierHandle: string | null;
  verifierKind: string | null;
  verifierStatus: string | null;
  independentFromImplementation: boolean;
  implementerPrincipalIds: string[];
  hasUsableCredential: boolean;
  credentialId: string | null;
  profileValid: boolean;
  /** @deprecated Connector-agnostic dispatch never gates on Codex; retained as `false` for backward shape compatibility. */
  isCodexCliProfile: boolean;
  targetHarness: string | null;
  executionConfig: VerifierExecutionConfig;
  serviceId: string | null;
  serviceName: string | null;
  deviceAvailable: boolean;
  hasMissingWorker: boolean;
  ownerOrSecurityOnly: boolean;
  nativeReviewConflict: boolean;
  reasons: string[];
}

export interface VerifyDispatchScopeSnapshot {
  scopeKind: DispatchScopeKind;
  scopeKey: string;
  subtaskId: number | null;
  subtaskIndex: number | null;
  subtaskTitle: string | null;
  evidenceRevision: string;
  evidenceDigest: string;
  permittedActions: string[];
  neverCompleteParent: true;
  neverCompleteSiblings: true;
  usingDefaultCriteria: boolean;
  effectiveSuccessCriteria: string[];
  parentState: {
    status: string;
    updatedAt: string;
    attemptCount: number;
    maxRetries: number;
    subtaskCount: number;
    siblingStates: Array<{ id: number; index: number; status: string }>;
    serviceVerifierId: string | null;
    nativeReviewActiveState: string | null;
  };
  interactionSummary: {
    serviceVerifierAuthority: string;
    nativeReviewCoexistence: string;
    actionCenterBucket: QueueBucket;
  };
}

export interface VerifyDispatchView {
  id: string;
  taskId: string;
  subtaskId: number | null;
  scopeKind: DispatchScopeKind;
  scopeKey: string;
  occurrenceKey: string;
  evidenceRevision: string;
  evidenceDigest: string;
  permittedActions: string[];
  parentState: VerifyDispatchScopeSnapshot['parentState'];
  verifierPrincipalId: string | null;
  serviceId: string | null;
  dispatchChannel: DispatchChannel;
  runId: string | null;
  codexRunId: string | null;
  targetHarness: string | null;
  executionConfig: VerifierExecutionConfig | null;
  state: DispatchState;
  queueBucket: QueueBucket;
  humanRequiredReason: string | null;
  checksSnapshot: EligibilityChecks;
  ackCount: number;
  ackedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  verdict: Record<string, unknown> | null;
  verdictEvidence: VerdictEvidenceRef[];
  reworkFeedback: string | null;
  reconciliationReason: string | null;
  createdAt: string;
  updatedAt: string;
}

function iso(v: unknown): string {
  if (!v) return new Date(0).toISOString();
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function isoOpt(v: unknown): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function requireKey(value: unknown, field: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!KEY_RE.test(s)) {
    throw new InvalidRequestFault(`${field} must be 8-128 chars [A-Za-z0-9._:-]`, 'VERIFY_DISPATCH_INVALID_KEY');
  }
  return s;
}

function requireSummary(value: unknown, field = 'summary'): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s || s.length > 4000) {
    throw new InvalidRequestFault(`${field} must be 1-4000 characters`, 'VERIFY_DISPATCH_FIELD_REQUIRED');
  }
  return s;
}

export class TaskVerifyDispatchService {
  constructor(private readonly pool: Pool = defaultPool) {}

  async inspectTarget(
    taskId: string,
    _actor: VerifyDispatchActor,
    opts: { scopeKind?: DispatchScopeKind; subtaskId?: number; serviceId?: string; workerPrincipalId?: string | null; requiresOwnerOrSecurityApproval?: boolean; humanApprovalReason?: string } = {},
    client?: PoolClient,
  ): Promise<{
    scope: VerifyDispatchScopeSnapshot;
    eligibility: EligibilityChecks;
    recommendedChannel: DispatchChannel;
    dispatches: VerifyDispatchView[];
    events: Array<Record<string, unknown>>;
  }> {
    if (!UUID_RE.test(taskId)) throw new InvalidRequestFault('Expected task UUID', 'INVALID_TASK_ID');
    const q = client ?? this.pool;
    const scopeKind: DispatchScopeKind = opts.scopeKind ?? (opts.subtaskId !== undefined ? 'subtask' : 'task');

    const taskRes = await q.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    const task = taskRes.rows[0];
    if (!task) throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');

    const taskRoleProfileRes = await q.query(
      `SELECT trp.service_id, trp.model, trp.effort, trp.personality_id, p.name AS personality_name
         FROM task_role_profiles trp
         LEFT JOIN personalities p ON p.id = trp.personality_id
        WHERE trp.task_id = $1 AND trp.role = 'verifier'
        LIMIT 1`,
      [taskId],
    ).catch(() => ({ rows: [] }));
    const scopeRoleProfileRes = await q.query(
      `SELECT sdrp.service_id, sdrp.model, sdrp.effort, sdrp.personality_id, p.name AS personality_name
         FROM scope_default_role_profiles sdrp
         LEFT JOIN personalities p ON p.id = sdrp.personality_id
        WHERE sdrp.role = 'verifier'
          AND ((sdrp.scope_type = 'phase' AND sdrp.scope_id = $1) OR (sdrp.scope_type = 'project' AND sdrp.scope_id = $2))
        ORDER BY CASE WHEN sdrp.scope_type = 'phase' THEN 0 ELSE 1 END
        LIMIT 1`,
      [task.phase_id ?? null, task.project_id ?? null],
    ).catch(() => ({ rows: [] }));
    const resolvedRoleProfile = (taskRoleProfileRes.rows[0] ?? scopeRoleProfileRes.rows[0] ?? null) as Record<string, any> | null;
    const requestedServiceId = opts.serviceId ?? (resolvedRoleProfile?.service_id ? String(resolvedRoleProfile.service_id) : null);

    const [
      subtaskRowsRes,
      reportsRes,
      nativeRes,
      writesRes,
      servicesRes,
      verifierRes,
      credRes,
      framesRes,
      holdRes,
      dispatchRes,
    ] = await Promise.all([
      q.query('SELECT * FROM subtasks WHERE task_id = $1 ORDER BY index ASC, id ASC', [taskId]),
      q.query(
        `SELECT id, title, summary, content_hash, updated_at
           FROM reports
          WHERE deleted_at IS NULL
            AND (source_task_id = $1 OR $1 = ANY(task_ids)
            OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $1 AND tr.kind = 'report' AND tr.target_id = reports.id AND tr.unlinked_at IS NULL))
          ORDER BY updated_at DESC, id ASC`,
        [taskId],
      ),
      q.query(
        `SELECT id, state FROM task_native_reviews
          WHERE task_id = $1 AND state IN ('pending', 'leased', 'attested', 'uncertain')
          ORDER BY created_at DESC LIMIT 1`,
        [taskId],
      ),
      q.query(
        `SELECT DISTINCT agent_id FROM session_task_links
          WHERE task_id = $1 AND link_source = 'mcp_write' AND agent_id IS NOT NULL`,
        [taskId],
      ),
      q.query(
        `SELECT s.id, s.slug, s.name, s.kind, s.status, s.principal_id, s.delivery_mode, s.retired_at, s.current_descriptor_version,
                d.descriptor, d.retired_at AS descriptor_retired_at
           FROM services s
           LEFT JOIN service_descriptor_versions d
             ON d.service_id = s.id AND d.version = s.current_descriptor_version
          WHERE ($1::uuid IS NOT NULL AND s.id = $1::uuid)
             OR ($1::uuid IS NULL AND $2::uuid IS NOT NULL AND s.principal_id = $2::uuid)
          ORDER BY s.created_at DESC LIMIT 1`,
        [requestedServiceId, task.verifier_principal_id ?? null],
      ),
      task.verifier_principal_id
        ? q.query('SELECT id, kind, role, status, harness, handle, metadata, last_seen_at FROM principals WHERE id = $1', [task.verifier_principal_id])
        : Promise.resolve({ rows: [] }),
      task.verifier_principal_id
        ? q.query(
          `SELECT id, credential_type, expires_at, revoked_at
             FROM principal_credentials
            WHERE principal_id = $1
            ORDER BY created_at DESC LIMIT 10`,
          [task.verifier_principal_id],
        )
        : Promise.resolve({ rows: [] }),
      task.verifier_principal_id
        ? q.query(
          `SELECT received_at FROM telemetry_frames
            WHERE principal_id = $1
            ORDER BY received_at DESC LIMIT 1`,
          [task.verifier_principal_id],
        )
        : Promise.resolve({ rows: [] }),
      task.verifier_principal_id
        ? q.query(
          `SELECT ch.id
             FROM connector_holds ch
             JOIN principals p ON p.id = $1
            WHERE (ch.connector_id = p.id OR ch.connector_id = p.parent_principal_id)
              AND ch.closed_at IS NULL
              AND (ch.expires_at IS NULL OR ch.expires_at > NOW())
            LIMIT 1`,
          [task.verifier_principal_id],
        )
        : Promise.resolve({ rows: [] }),
      q.query('SELECT * FROM task_verify_dispatch_requests WHERE task_id = $1 ORDER BY created_at DESC LIMIT 50', [taskId]),
    ]);

    const allSubtasks = subtaskRowsRes.rows as Array<Record<string, any>>;
    let targetSubtask: Record<string, any> | null = null;
    if (scopeKind === 'subtask') {
      if (!Number.isInteger(opts.subtaskId) || Number(opts.subtaskId) < 1) {
        throw new InvalidRequestFault('subtaskId positive integer is required for subtask scope', 'VERIFY_DISPATCH_SUBTASK_REQUIRED');
      }
      targetSubtask = allSubtasks.find((s) => Number(s.id) === Number(opts.subtaskId)) ?? null;
      if (!targetSubtask) {
        throw new NotFoundFault(`Subtask ${opts.subtaskId} not found on Task ${taskId}`, 'SUBTASK_NOT_FOUND');
      }
    }

    const scopeKey = scopeKind === 'subtask' ? `subtask:${targetSubtask!.id}` : 'task';
    const reportSnapshots = (reportsRes.rows as Array<Record<string, any>>).map((r) => ({
      id: String(r.id),
      contentHash: r.content_hash ? String(r.content_hash) : null,
      updatedAt: iso(r.updated_at),
    }));

    const resolvedCriteria = resolveEffectiveSuccessCriteria({
      success_criteria: task.success_criteria,
      definition_of_done: task.definition_of_done,
      title: task.title ? String(task.title) : null,
      description: task.description ? String(task.description) : null,
      subtasks: allSubtasks,
    });

    const targetSnapshot = scopeKind === 'subtask'
      ? {
          kind: 'subtask',
          taskId,
          subtaskId: Number(targetSubtask!.id),
          index: Number(targetSubtask!.index),
          title: String(targetSubtask!.title ?? ''),
          status: String(targetSubtask!.status),
          note: targetSubtask!.note ?? null,
          updatedAt: iso(targetSubtask!.updated_at),
          reportSnapshots,
        }
      : {
          kind: 'task',
          taskId,
          status: String(task.status),
          title: String(task.title ?? ''),
          updatedAt: iso(task.updated_at),
          successCriteria: resolvedCriteria.items,
          subtaskStates: allSubtasks.map((s) => ({ id: Number(s.id), status: String(s.status), updatedAt: iso(s.updated_at) })),
          reportSnapshots,
        };

    const evidenceDigest = sha256Hex(targetSnapshot);
    const evidenceRevision = scopeKind === 'subtask'
      ? `subtask:${targetSubtask!.id}@${iso(targetSubtask!.updated_at)}#${evidenceDigest.slice(0, 12)}`
      : `task:${taskId}@${iso(task.updated_at)}#${evidenceDigest.slice(0, 12)}`;

    const verifierPrincipal = verifierRes.rows[0] ?? null;
    const service = servicesRes.rows[0] ?? null;
    const nativeActive = nativeRes.rows[0] ?? null;

    // Implementers tracked on Task + mcp_write sessions + explicit worker arg.
    const implementerIds = new Set<string>();
    if (task.owner_principal_id) implementerIds.add(String(task.owner_principal_id));
    if (task.intended_assignee_principal_id) implementerIds.add(String(task.intended_assignee_principal_id));
    if (opts.workerPrincipalId) implementerIds.add(String(opts.workerPrincipalId));
    for (const w of writesRes.rows) {
      if (w.agent_id) implementerIds.add(String(w.agent_id));
    }

    const verifierId = task.verifier_principal_id ? String(task.verifier_principal_id) : null;
    const hasAssignedVerifier = Boolean(verifierId && verifierPrincipal && verifierPrincipal.status === 'active');
    const independentFromImplementation = Boolean(verifierId && !implementerIds.has(verifierId));

    const nowMs = Date.now();
    const usableCred = (credRes.rows as Array<Record<string, any>>).find((c) => {
      if (c.revoked_at) return false;
      if (c.expires_at && new Date(c.expires_at).getTime() <= nowMs) return false;
      return true;
    }) ?? null;
    const hasUsableCredential = Boolean(usableCred);

    const meta = verifierPrincipal?.metadata && typeof verifierPrincipal.metadata === 'object'
      ? verifierPrincipal.metadata as Record<string, unknown>
      : {};
    const serviceMeta = service?.descriptor && typeof service.descriptor === 'object'
      ? service.descriptor as Record<string, unknown>
      : {};
    const verifierKind = verifierPrincipal?.kind ? String(verifierPrincipal.kind) : null;
    const isHumanOrGroupVerifier = verifierKind === 'human' || verifierKind === 'group';
    const rawHarness = String(
      (serviceMeta.runtime as any)?.harness
      ?? serviceMeta.harness
      ?? verifierPrincipal?.harness
      ?? meta.harness
      ?? meta.product
      ?? meta.runtime
      ?? service?.slug
      ?? service?.kind
      ?? '',
    ).trim();
    const targetHarness = rawHarness || null;
    const isCodexCliProfile = false;
    const executionConfig: VerifierExecutionConfig = {
      connectorId: service ? String(service.id) : (requestedServiceId ?? null),
      connectorName: service?.name ? String(service.name) : null,
      harness: targetHarness,
      deliveryMode: service?.delivery_mode ? String(service.delivery_mode) : null,
      model: resolvedRoleProfile?.model ? String(resolvedRoleProfile.model) : null,
      effort: resolvedRoleProfile?.effort ? String(resolvedRoleProfile.effort) : null,
      personalityId: resolvedRoleProfile?.personality_id ? String(resolvedRoleProfile.personality_id) : null,
      personalityName: resolvedRoleProfile?.personality_name ? String(resolvedRoleProfile.personality_name) : null,
    };
    const profileValid = Boolean(
      !isHumanOrGroupVerifier && (
        service
          ? service.status === 'published' && !service.retired_at && !service.descriptor_retired_at
          : Boolean(verifierPrincipal && verifierPrincipal.status === 'active')
      ),
    );

    const frameRow = framesRes.rows[0] ?? null;
    const freshFrame = Boolean(frameRow && new Date(frameRow.received_at).getTime() >= nowMs - TELEMETRY_STALE_MS);
    const freshSeen = Boolean(verifierPrincipal?.last_seen_at && new Date(verifierPrincipal.last_seen_at).getTime() >= nowMs - TELEMETRY_STALE_MS);
    const hasHold = holdRes.rows.length > 0;
    const deviceExplicitOffline = meta.deviceOnline === false || meta.deviceOffline === true;
    const deviceAvailable = !hasHold && !deviceExplicitOffline && (freshFrame || freshSeen || meta.deviceOnline === true);

    const hasMissingWorker = scopeKind === 'task'
      ? (!task.owner_principal_id && !opts.workerPrincipalId && task.status !== 'review')
      : false;

    const tagText = Array.isArray(task.tags) ? task.tags.join(' ') : '';
    const approvalText = `${task.title ?? ''} ${targetSubtask?.title ?? ''} ${tagText} ${opts.humanApprovalReason ?? ''}`;
    const ownerOrSecurityOnly = Boolean(opts.requiresOwnerOrSecurityApproval) || SENSITIVE_APPROVAL_RE.test(approvalText);

    const reasons: string[] = [];
    if (ownerOrSecurityOnly) reasons.push('Owner-only, security, or deployment approval stays with the human decision maker.');
    if (!hasAssignedVerifier) reasons.push('Task has no active assigned independent Verifier.');
    if (isHumanOrGroupVerifier && !ownerOrSecurityOnly) reasons.push('Assigned Verifier is a human or group principal; human review required.');
    if (verifierId && !independentFromImplementation) reasons.push('Assigned Verifier matches Task implementer (self-review forbidden).');
    if (!isHumanOrGroupVerifier && !hasUsableCredential) reasons.push('Assigned Verifier lacks an active non-expired credential with tasks:verify.');
    if (!isHumanOrGroupVerifier && !profileValid) reasons.push('Assigned Verifier connector or runner service is retired or unpublished.');
    if (!isHumanOrGroupVerifier && !deviceAvailable) reasons.push('Verifier runner device is offline, held, or stale.');
    if (hasMissingWorker) reasons.push('No implementation worker or submitted review snapshot is present.');
    if (nativeActive) reasons.push(`Existing native verification request (${nativeActive.state}) already occupies this Task.`);

    let recommendedChannel: DispatchChannel = 'connector';
    if (ownerOrSecurityOnly || isHumanOrGroupVerifier) recommendedChannel = 'human_only';
    else if (!hasAssignedVerifier || !independentFromImplementation || !hasUsableCredential || !profileValid || !deviceAvailable || hasMissingWorker || nativeActive) {
      recommendedChannel = 'ineligible';
    }

    const activeDispatch = (dispatchRes.rows as Array<Record<string, any>>)
      .find((d) => d.scope_key === scopeKey && ['queued', 'acknowledged', 'running'].includes(String(d.state)));

    const actionCenterBucket: QueueBucket = activeDispatch
      ? (activeDispatch.queue_bucket as QueueBucket)
      : isAgentDispatchChannel(recommendedChannel)
        ? 'agent_pending'
        : 'human_required';

    const parentState: VerifyDispatchScopeSnapshot['parentState'] = {
      status: String(task.status),
      updatedAt: iso(task.updated_at),
      attemptCount: Number(task.attempt_count ?? 0),
      maxRetries: Number(task.max_retries ?? 3),
      subtaskCount: allSubtasks.length,
      siblingStates: allSubtasks
        .filter((s) => !targetSubtask || Number(s.id) !== Number(targetSubtask.id))
        .map((s) => ({ id: Number(s.id), index: Number(s.index), status: String(s.status) })),
      serviceVerifierId: verifierId,
      nativeReviewActiveState: nativeActive ? String(nativeActive.state) : null,
    };

    const verifierLabel = executionConfig.connectorName
      ?? (verifierPrincipal?.handle ? `@${verifierPrincipal.handle}` : verifierId);
    const scope: VerifyDispatchScopeSnapshot = {
      scopeKind,
      scopeKey,
      subtaskId: targetSubtask ? Number(targetSubtask.id) : null,
      subtaskIndex: targetSubtask ? Number(targetSubtask.index) : null,
      subtaskTitle: targetSubtask ? String(targetSubtask.title ?? '') : null,
      evidenceRevision,
      evidenceDigest,
      permittedActions: scopeKind === 'subtask'
        ? ['inspect', 'approve_subtask', 'reject_subtask', 'escalate_subtask']
        : ['inspect', 'approve', 'reject', 'escalate'],
      neverCompleteParent: true,
      neverCompleteSiblings: true,
      usingDefaultCriteria: resolvedCriteria.usingDefaultCriteria,
      effectiveSuccessCriteria: resolvedCriteria.items,
      parentState,
      interactionSummary: {
        serviceVerifierAuthority: verifierId
          ? `Bound to assigned Verifier ${verifierLabel} (independent from implementer=${independentFromImplementation})`
          : 'No Verifier assigned; owner triage required',
        nativeReviewCoexistence: nativeActive
          ? `Native review (${nativeActive.state}) is active; background verify dispatch defers until native review resolves.`
          : 'No conflicting active native review; configured Verifier dispatch is clear to coordinate.',
        actionCenterBucket,
      },
    };

    const eligibility: EligibilityChecks = {
      hasAssignedVerifier,
      verifierPrincipalId: verifierId,
      verifierHandle: verifierPrincipal?.handle ? String(verifierPrincipal.handle) : null,
      verifierKind,
      verifierStatus: verifierPrincipal?.status ? String(verifierPrincipal.status) : null,
      independentFromImplementation,
      implementerPrincipalIds: [...implementerIds],
      hasUsableCredential,
      credentialId: usableCred ? String(usableCred.id) : null,
      profileValid,
      isCodexCliProfile,
      targetHarness,
      executionConfig,
      serviceId: service ? String(service.id) : (requestedServiceId ?? null),
      serviceName: service?.name ? String(service.name) : null,
      deviceAvailable,
      hasMissingWorker,
      ownerOrSecurityOnly,
      nativeReviewConflict: Boolean(nativeActive),
      reasons,
    };

    const dispatchIds = (dispatchRes.rows as Array<Record<string, any>>).map((r) => String(r.id));
    const eventsRes = dispatchIds.length > 0
      ? await q.query(
        `SELECT * FROM task_verify_dispatch_events WHERE dispatch_id = ANY($1::uuid[]) ORDER BY created_at ASC`,
        [dispatchIds],
      )
      : { rows: [] };

    return {
      scope,
      eligibility,
      recommendedChannel,
      dispatches: (dispatchRes.rows as Array<Record<string, any>>).map((r) => this.dispatchView(r)),
      events: eventsRes.rows.map((e: any) => ({
        id: String(e.id),
        dispatchId: String(e.dispatch_id),
        eventKind: String(e.event_kind),
        actorPrincipalId: e.actor_principal_id ? String(e.actor_principal_id) : null,
        actorHandle: e.actor_handle ?? null,
        detail: e.detail ?? {},
        createdAt: iso(e.created_at),
      })),
    };
  }

  /**
   * Dispatch a verification request for a Task or single Subtask.
   * Deduplicates duplicate occurrenceKey / requestKey, protects against simultaneous
   * dispatches on the same target, enforces no self-review, routes eligible Verifier connector
   * runs to `agent_pending`, and sends owner-only / security / deployment / offline
   * items to `human_required` without launching an agent run.
   */
  async dispatch(
    taskId: string,
    actor: VerifyDispatchActor,
    input: DispatchVerifyInput,
  ): Promise<{ replayed: boolean; dedupReason: string | null; request: VerifyDispatchView }> {
    const occurrenceKey = requireKey(input.occurrenceKey, 'occurrenceKey');
    const requestKey = requireKey(input.requestKey, 'requestKey');
    const scopeKind: DispatchScopeKind = input.scopeKind ?? (input.subtaskId !== undefined ? 'subtask' : 'task');

    if (!actor.principalId) {
      throw new ForbiddenFault('Authenticated principal is required to dispatch verification', 'VERIFY_DISPATCH_FORBIDDEN');
    }
    const hasDispatchScope = actor.isOwnerOrAdmin || actor.scopes.some((s) => s === '*' || s === 'tasks:write' || s === 'tasks:verify');
    if (!hasDispatchScope) {
      throw new ForbiddenFault('Caller lacks tasks:write or tasks:verify standing to dispatch verification', 'VERIFY_DISPATCH_FORBIDDEN');
    }

    const result = await this.inTransaction(async (client) => {
      const taskRes = await client.query('SELECT * FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
      const task = taskRes.rows[0];
      if (!task) throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');

      if (!actor.isOwnerOrAdmin && actor.authorization) {
        const [canWrite, canVerify] = await Promise.all([
          authorizationRepository.authorizedIds(actor.authorization, 'task', [taskId], 'write', client),
          authorizationRepository.authorizedIds(actor.authorization, 'task', [taskId], 'verify', client),
        ]);
        if (!canWrite.has(taskId) && !canVerify.has(taskId)) {
          throw new ForbiddenFault('Caller lacks write or verify authority on this Task to dispatch verification', 'VERIFY_DISPATCH_FORBIDDEN');
        }
      }

      if (scopeKind === 'subtask' && Number.isInteger(input.subtaskId)) {
        await client.query('SELECT id FROM subtasks WHERE id = $1 AND task_id = $2 FOR UPDATE', [input.subtaskId, taskId]);
      }

      const targetScopeKey = scopeKind === 'subtask' ? `subtask:${input.subtaskId}` : 'task';

      // 1. Idempotency by requestKey OR (task_id, scope_key, occurrence_key).
      const priorReq = await client.query(
        `SELECT * FROM task_verify_dispatch_requests
          WHERE task_id = $1 AND (request_key = $2 OR (scope_key = $3 AND occurrence_key = $4))
          LIMIT 1`,
        [taskId, requestKey, targetScopeKey, occurrenceKey],
      );
      if (priorReq.rows[0]) {
        const existing = priorReq.rows[0];
        await this.appendEvent(client, String(existing.id), taskId, 'deduped', actor, {
          requestKey, occurrenceKey, dedupBy: existing.request_key === requestKey ? 'requestKey' : 'occurrenceKey',
        });
        return { replayed: true, dedupReason: 'duplicate_occurrence_or_request', request: this.dispatchView(existing) };
      }

      const { autoTaskRoleWarrantService } = require('./AutoTaskRoleWarrantService') as typeof import('./AutoTaskRoleWarrantService');
      await autoTaskRoleWarrantService.syncTaskRoleWarrants(client, taskId, {
        principalId: actor.principalId ?? null,
        handle: actor.handle || 'system',
        authMethod: 'system',
      }, { roles: ['verifier'] });

      const inspected = await this.inspectTarget(taskId, actor, {
        scopeKind,
        subtaskId: input.subtaskId,
        serviceId: input.serviceId,
        workerPrincipalId: input.workerPrincipalId,
        requiresOwnerOrSecurityApproval: input.requiresOwnerOrSecurityApproval,
        humanApprovalReason: input.humanApprovalReason,
      }, client);

      // 2. Simultaneous in-flight check on same scope.
      const active = await client.query(
        `SELECT * FROM task_verify_dispatch_requests
          WHERE task_id = $1 AND scope_key = $2 AND state IN ('queued', 'acknowledged', 'running')
          LIMIT 1`,
        [taskId, inspected.scope.scopeKey],
      );
      if (active.rows[0]) {
        await this.appendEvent(client, String(active.rows[0].id), taskId, 'deduped', actor, {
          simultaneous: true, ignoredOccurrenceKey: occurrenceKey,
        });
        throw new ConflictFault(
          `An active verification dispatch already exists for ${inspected.scope.scopeKey} (${active.rows[0].state})`,
          'VERIFY_DISPATCH_ALREADY_ACTIVE',
        );
      }

      // 3. Stale evidence pre-check.
      if (input.expectedEvidenceDigest && input.expectedEvidenceDigest !== inspected.scope.evidenceDigest) {
        throw new ConflictFault('Task or Subtask evidence changed before dispatch', 'STALE_EVIDENCE');
      }

      // 4. Hard self-review & native-review refusals.
      if (inspected.eligibility.verifierPrincipalId && !inspected.eligibility.independentFromImplementation) {
        throw new ForbiddenFault('Assigned Verifier is an implementer on this Task; self-review is strictly forbidden', 'SELF_REVIEW_FORBIDDEN');
      }
      if (actor.principalId && inspected.eligibility.implementerPrincipalIds.includes(actor.principalId) && !actor.isOwnerOrAdmin) {
        throw new ForbiddenFault('Implementer cannot self-verify or dispatch self-review', 'SELF_REVIEW_FORBIDDEN');
      }
      if (inspected.eligibility.nativeReviewConflict) {
        throw new ConflictFault('Native verification is already active on this Task', 'NATIVE_REVIEW_ACTIVE');
      }

      // 5. Route owner-only / human / security / deploy or ineligible blockers.
      const isHumanOnly = inspected.recommendedChannel === 'human_only';
      const canAgentRun = isAgentDispatchChannel(inspected.recommendedChannel);
      if (!canAgentRun && !isHumanOnly && !input.queueHumanRequiredOnIneligible) {
        if (inspected.eligibility.hasMissingWorker) {
          throw new ConflictFault('Cannot dispatch verification: no worker/review submission present', 'MISSING_WORKER_SUBMISSION');
        }
        if (!inspected.eligibility.deviceAvailable) {
          throw new ConflictFault('Configured Verifier runner device is offline or held', 'VERIFY_DEVICE_UNAVAILABLE');
        }
        if (!inspected.eligibility.hasUsableCredential) {
          throw new ForbiddenFault('Verifier credential missing, revoked, or expired', 'VERIFY_CREDENTIAL_UNUSABLE');
        }
        throw new ConflictFault(inspected.eligibility.reasons[0] || 'Task not eligible for background verification', 'VERIFY_DISPATCH_INELIGIBLE');
      }

      const dispatchChannel: DispatchChannel = isHumanOnly ? 'human_only' : (canAgentRun ? 'connector' : 'ineligible');
      const state: DispatchState = isAgentDispatchChannel(dispatchChannel) ? 'queued' : 'escalated';
      const queueBucket: QueueBucket = isAgentDispatchChannel(dispatchChannel) ? 'agent_pending' : 'human_required';
      const humanRequiredReason = isAgentDispatchChannel(dispatchChannel)
        ? null
        : (inspected.eligibility.reasons[0] ?? 'Human owner review required');

      const inserted = await client.query(
        `INSERT INTO task_verify_dispatch_requests
           (task_id, subtask_id, scope_kind, scope_key, occurrence_key, request_key,
            evidence_revision, evidence_digest, permitted_actions, parent_state,
            verifier_principal_id, service_id, requested_by_principal_id,
            dispatch_channel, codex_run_id, target_harness, execution_config, state, queue_bucket, human_required_reason, checks_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21::jsonb)
         RETURNING *`,
        [
          taskId,
          inspected.scope.subtaskId,
          inspected.scope.scopeKind,
          inspected.scope.scopeKey,
          occurrenceKey,
          requestKey,
          inspected.scope.evidenceRevision,
          inspected.scope.evidenceDigest,
          JSON.stringify(inspected.scope.permittedActions),
          JSON.stringify(inspected.scope.parentState),
          inspected.eligibility.verifierPrincipalId,
          inspected.eligibility.serviceId,
          actor.principalId,
          dispatchChannel,
          null,
          inspected.eligibility.targetHarness,
          JSON.stringify(inspected.eligibility.executionConfig),
          state,
          queueBucket,
          humanRequiredReason,
          JSON.stringify(inspected.eligibility),
        ],
      );
      const row = inserted.rows[0];
      let finalRow = row;
      if (isAgentDispatchChannel(dispatchChannel)) {
        const runId = `verify-${String(row.id).slice(0, 8)}`;
        const up = await client.query(
          `UPDATE task_verify_dispatch_requests SET codex_run_id = $2 WHERE id = $1 RETURNING *`,
          [row.id, runId],
        );
        finalRow = up.rows[0] ?? row;
      }

      await this.appendEvent(client, String(finalRow.id), taskId, 'requested', actor, {
        scopeKind: inspected.scope.scopeKind,
        scopeKey: inspected.scope.scopeKey,
        dispatchChannel,
        queueBucket,
        runId: finalRow.codex_run_id,
        codexRunId: finalRow.codex_run_id,
        targetHarness: inspected.eligibility.targetHarness,
        executionConfig: inspected.eligibility.executionConfig,
        evidenceDigest: inspected.scope.evidenceDigest,
      });

      await feedEventService.emit(client, {
        name: inspected.scope.scopeKind === 'subtask' ? 'subtask.review_requested' : 'task.review_requested',
        objectType: 'task',
        objectId: taskId,
        actorPrincipalId: actor.principalId,
        actorHandle: actor.handle,
        projectId: task.project_id ?? null,
        ownerPrincipalId: task.owner_principal_id ?? null,
        payload: {
          dispatchId: String(finalRow.id),
          scopeKind: inspected.scope.scopeKind,
          subtaskId: inspected.scope.subtaskId,
          dispatchChannel,
          queueBucket,
          targetHarness: inspected.eligibility.targetHarness,
        },
      });

      await auditService.record({
        action: 'task.verify_dispatch.requested',
        actor: this.auditActor(actor),
        resourceType: 'task',
        resourceId: taskId,
        metadata: { dispatchId: String(finalRow.id), scopeKey: inspected.scope.scopeKey, dispatchChannel, queueBucket },
      }, client);

      return { replayed: false, dedupReason: null, request: this.dispatchView(finalRow) };
    });
    if (!result.replayed) emitWakeTrigger();
    return result;
  }

  /**
   * Acknowledge ONCE per occurrence (`ack_count = 1`). Reconnects / duplicate deliveries
   * replay safely without re-acknowledging or launching a second verification run.
   * Acknowledgement NEVER completes or accepts work.
   */
  async acknowledge(
    taskId: string,
    dispatchId: string,
    actor: VerifyDispatchActor,
    input: AckDispatchInput,
  ): Promise<{ replayed: boolean; alreadyAcknowledged: boolean; request: VerifyDispatchView }> {
    const occurrenceKey = requireKey(input.occurrenceKey, 'occurrenceKey');
    return this.inTransaction(async (client) => {
      await this.lockTask(client, taskId);
      const row = await this.lockDispatch(client, taskId, dispatchId);
      if (row.occurrence_key !== occurrenceKey) {
        throw new ConflictFault('Occurrence key does not match this dispatch request', 'OCCURRENCE_MISMATCH');
      }
      if (!isAgentDispatchChannel(row.dispatch_channel)) {
        throw new ForbiddenFault('Human-only or ineligible items cannot be claimed by an agent runner', 'HUMAN_APPROVAL_REQUIRED');
      }
      if (row.verifier_principal_id && actor.principalId && actor.principalId !== String(row.verifier_principal_id) && !actor.isOwnerOrAdmin) {
        throw new ForbiddenFault('Only the assigned Verifier may acknowledge this dispatch', 'VERIFY_ACK_FORBIDDEN');
      }

      // Already acknowledged or running -> idempotent replay (never double-run).
      if (Number(row.ack_count) >= 1 || row.state === 'acknowledged' || row.state === 'running') {
        await this.appendEvent(client, dispatchId, taskId, 'reconnected', actor, {
          occurrenceKey, ackCount: Number(row.ack_count), state: row.state,
        });
        return { replayed: true, alreadyAcknowledged: true, request: this.dispatchView(row) };
      }

      if (row.state !== 'queued') {
        throw new ConflictFault(`Cannot acknowledge dispatch in terminal/reconciled state '${row.state}'`, 'VERIFY_DISPATCH_NOT_ACTIVE');
      }

      // Re-check live target eligibility & evidence before ack/start.
      const live = await this.inspectTarget(taskId, actor, {
        scopeKind: row.scope_kind,
        subtaskId: row.subtask_id ?? undefined,
        serviceId: row.service_id ?? undefined,
      }, client);
      if (live.scope.evidenceDigest !== row.evidence_digest) {
        await this.markReconciled(client, dispatchId, taskId, 'stale_evidence', 'human_required', 'Evidence changed before acknowledgement', actor);
        return { __fault: new ConflictFault('Evidence became stale before acknowledgement; cancelled dispatch', 'STALE_EVIDENCE_CANCELLED') } as any;
      }
      if (!live.eligibility.independentFromImplementation || !live.eligibility.hasUsableCredential || !live.eligibility.deviceAvailable) {
        const newState: DispatchState = !live.eligibility.independentFromImplementation ? 'role_changed' : 'revoked';
        await this.markReconciled(client, dispatchId, taskId, newState, 'human_required', live.eligibility.reasons[0] || 'Authority or device lost', actor);
        return { __fault: new ForbiddenFault('Access, role, or device eligibility failed at acknowledgement', 'ACCESS_REVOKED_AT_ACK') } as any;
      }

      const nextState: DispatchState = input.startRun ? 'running' : 'acknowledged';
      const nextBucket: QueueBucket = input.startRun ? 'agent_working' : 'agent_pending';
      const updated = await client.query(
        `UPDATE task_verify_dispatch_requests
            SET state = $2,
                queue_bucket = $3,
                ack_count = 1,
                acked_at = COALESCE(acked_at, NOW()),
                acked_by_principal_id = COALESCE(acked_by_principal_id, $4),
                started_at = CASE WHEN $5 THEN COALESCE(started_at, NOW()) ELSE started_at END,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [dispatchId, nextState, nextBucket, actor.principalId, Boolean(input.startRun)],
      );

      await this.appendEvent(client, dispatchId, taskId, 'acknowledged', actor, { occurrenceKey, state: nextState });
      if (input.startRun) {
        await this.appendEvent(client, dispatchId, taskId, 'started', actor, { runId: row.codex_run_id });
      }
      return { replayed: false, alreadyAcknowledged: false, request: this.dispatchView(updated.rows[0]) };
    });
  }

  /**
   * Reconcile reconnects, role changes, owner interventions, stale evidence,
   * revoked access, or reject bare green-build-only signals as non-acceptance.
   */
  async reconcile(
    taskId: string,
    dispatchId: string,
    actor: VerifyDispatchActor,
    input: ReconcileDispatchInput,
  ): Promise<{ reconciled: boolean; request: VerifyDispatchView }> {
    if (!ALLOWED_RECONCILE_REASONS.has(String(input.reason ?? ''))) {
      throw new InvalidRequestFault(
        'reason must be one of reconnect, role_change, owner_intervention, stale_evidence, revoked_access, green_build_only',
        'VERIFY_DISPATCH_INVALID_REASON',
      );
    }
    if (input.reason === 'green_build_only') {
      throw new ConflictFault(
        'A green build, seen flag, or acknowledgement is not acceptance; independent Verifier verdict with evidence is required',
        'ACCEPTANCE_REQUIRES_INDEPENDENT_VERDICT',
      );
    }
    if (!actor.principalId) {
      throw new ForbiddenFault('Authenticated principal is required to reconcile verification dispatch', 'VERIFY_RECONCILE_FORBIDDEN');
    }

    return this.inTransaction(async (client) => {
      await this.lockTask(client, taskId);
      const row = await this.lockDispatch(client, taskId, dispatchId);
      const live = await this.inspectTarget(taskId, actor, {
        scopeKind: row.scope_kind,
        subtaskId: row.subtask_id ?? undefined,
        serviceId: row.service_id ?? undefined,
      }, client);

      if (input.reason === 'owner_intervention' || input.reason === 'role_change') {
        if (!actor.isOwnerOrAdmin) {
          throw new ForbiddenFault('Only the Task owner or admin may record owner intervention or role change reconciliation', 'VERIFY_RECONCILE_FORBIDDEN');
        }
      } else {
        const isAssignedVerifier = Boolean(
          actor.principalId
          && String(row.verifier_principal_id ?? '') === actor.principalId
          && !live.eligibility.implementerPrincipalIds.includes(actor.principalId),
        );
        if (!actor.isOwnerOrAdmin && !isAssignedVerifier) {
          throw new ForbiddenFault('Only the Task owner/admin or assigned independent Verifier may reconcile this dispatch', 'VERIFY_RECONCILE_FORBIDDEN');
        }
        if (!actor.isOwnerOrAdmin && actor.authorization) {
          const canVerify = (await authorizationRepository.authorizedIds(actor.authorization, 'task', [taskId], 'verify', client)).has(taskId);
          if (!canVerify) {
            throw new ForbiddenFault('Caller lacks verify authority on this Task to reconcile this dispatch', 'VERIFY_RECONCILE_FORBIDDEN');
          }
        }
      }

      if (input.reason === 'reconnect') {
        if (live.scope.evidenceDigest !== row.evidence_digest) {
          const r = await this.markReconciled(client, dispatchId, taskId, 'stale_evidence', 'human_required', 'Evidence changed during disconnect', actor);
          return { reconciled: true, request: r };
        }
        if (String(live.eligibility.verifierPrincipalId ?? '') !== String(row.verifier_principal_id ?? '') || !live.eligibility.independentFromImplementation) {
          const r = await this.markReconciled(client, dispatchId, taskId, 'role_changed', 'human_required', 'Verifier assignment or independence changed during disconnect', actor);
          return { reconciled: true, request: r };
        }
        if (!live.eligibility.hasUsableCredential) {
          const r = await this.markReconciled(client, dispatchId, taskId, 'revoked', 'human_required', 'Verifier credential expired or revoked during disconnect', actor);
          return { reconciled: true, request: r };
        }
        await this.appendEvent(client, dispatchId, taskId, 'reconnected', actor, { state: row.state, note: input.note ?? null });
        return { reconciled: false, request: this.dispatchView(row) };
      }

      const mapState: Record<'role_change' | 'owner_intervention' | 'stale_evidence' | 'revoked_access', DispatchState> = {
        role_change: 'role_changed',
        owner_intervention: 'owner_intervened',
        stale_evidence: 'stale_evidence',
        revoked_access: 'revoked',
      };
      const reasonKey = input.reason as keyof typeof mapState;
      const targetState = mapState[reasonKey];
      const targetBucket: QueueBucket = input.reason === 'owner_intervention' ? 'resolved' : 'human_required';
      const updated = await this.markReconciled(
        client,
        dispatchId,
        taskId,
        targetState,
        targetBucket,
        input.note ?? `Reconciled: ${input.reason}`,
        actor,
      );
      return { reconciled: true, request: updated };
    });
  }

  /**
   * Record the independent Verifier's verdict.
   * Re-checks independence, live credentials, authority, and evidence digest at verdict time.
   * Subtask verdicts mutate ONLY the targeted Subtask (never siblings or parent Task).
   */
  async recordVerdict(
    taskId: string,
    dispatchId: string,
    actor: VerifyDispatchActor,
    input: RecordVerifyVerdictInput,
  ): Promise<{ request: VerifyDispatchView }> {
    if (!ALLOWED_VERDICT_DECISIONS.has(String(input.decision ?? ''))) {
      throw new InvalidRequestFault("decision must be 'pass', 'reject', or 'escalate'", 'VERIFY_DISPATCH_INVALID_DECISION');
    }
    const summary = requireSummary(input.summary);
    if (input.decision === 'reject') {
      const fb = typeof input.reworkFeedback === 'string' ? input.reworkFeedback.trim() : '';
      if (fb.length < REWORK_FEEDBACK_MIN_LENGTH) {
        throw new InvalidRequestFault(
          `Rejecting for rework requires specific feedback of at least ${REWORK_FEEDBACK_MIN_LENGTH} characters`,
          'REVIEW_FEEDBACK_NOT_SPECIFIC',
        );
      }
    }
    const evidenceRefs = Array.isArray(input.evidenceRefs) ? input.evidenceRefs : [];
    if (input.decision === 'pass' && evidenceRefs.length === 0) {
      throw new InvalidRequestFault(
        'Passing verification requires verified evidenceRefs (report, stream, or test receipt); acknowledgement/green-build alone is insufficient',
        'VERDICT_EVIDENCE_REQUIRED',
      );
    }

    return this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      const row = await this.lockDispatch(client, taskId, dispatchId);

      if (['passed', 'rejected', 'stale_evidence', 'revoked', 'role_changed', 'owner_intervened', 'cancelled'].includes(row.state)) {
        throw new ConflictFault(`Dispatch is already in terminal/reconciled state '${row.state}'`, 'VERIFY_DISPATCH_CLOSED');
      }

      // Human-only boundary enforcement at verdict time: requires Task/account owner human authority.
      if ((row.dispatch_channel === 'human_only' || row.state === 'escalated') && (!actor.isHuman || !actor.isOwnerOrAdmin)) {
        throw new ForbiddenFault('Owner-only, security, and deployment approvals require human owner decision authority', 'HUMAN_APPROVAL_REQUIRED');
      }

      // Check live assignment, independence, credential, and stale evidence AT VERDICT TIME.
      const live = await this.inspectTarget(taskId, actor, {
        scopeKind: row.scope_kind,
        subtaskId: row.subtask_id ?? undefined,
        serviceId: row.service_id ?? undefined,
      }, client);

      if (String(live.eligibility.verifierPrincipalId ?? '') !== String(row.verifier_principal_id ?? '')) {
        await this.markReconciled(client, dispatchId, taskId, 'role_changed', 'human_required', 'Verifier changed before verdict', actor);
        return { __fault: new ConflictFault('Assigned Verifier changed before verdict', 'VERIFY_ROLE_CHANGED') } as any;
      }
      if (!live.eligibility.independentFromImplementation || (actor.principalId && live.eligibility.implementerPrincipalIds.includes(actor.principalId) && row.dispatch_channel !== 'human_only')) {
        throw new ForbiddenFault('Implementer cannot issue an independent verdict on its own work (no self-review)', 'SELF_REVIEW_FORBIDDEN');
      }
      if (isAgentDispatchChannel(row.dispatch_channel)) {
        if (!actor.principalId || actor.principalId !== String(row.verifier_principal_id)) {
          throw new ForbiddenFault('Only the assigned independent Verifier may submit the verdict', 'VERIFY_VERDICT_FORBIDDEN');
        }
        if (!live.eligibility.hasUsableCredential) {
          await this.markReconciled(client, dispatchId, taskId, 'revoked', 'human_required', 'Credential revoked or expired before verdict', actor);
          return { __fault: new ForbiddenFault('Verifier credential was revoked or expired before verdict', 'ACCESS_REVOKED_AT_VERDICT') } as any;
        }
        if (actor.authorization) {
          const canVerify = (await authorizationRepository.authorizedIds(actor.authorization, 'task', [taskId], 'verify', client)).has(taskId);
          if (!canVerify || !authorizationService.authorizeRoute(actor.authorization, 'tasks:verify').allowed) {
            await this.markReconciled(client, dispatchId, taskId, 'revoked', 'human_required', 'Task verify authorization revoked before verdict', actor);
            return { __fault: new ForbiddenFault('Task verify authorization revoked before verdict', 'ACCESS_REVOKED_AT_VERDICT') } as any;
          }
        }
      }

      if (live.scope.evidenceDigest !== row.evidence_digest || (input.expectedEvidenceDigest && input.expectedEvidenceDigest !== row.evidence_digest)) {
        await this.markReconciled(client, dispatchId, taskId, 'stale_evidence', 'human_required', 'Target Task/Subtask evidence mutated after dispatch', actor);
        return { __fault: new ConflictFault('Target evidence changed since dispatch; stale evidence cancelled', 'STALE_EVIDENCE_CANCELLED') } as any;
      }

      if (input.decision === 'pass') {
        await this.verifyPassEvidenceRefs(client, taskId, evidenceRefs);
      }

      const nextState: DispatchState = input.decision === 'pass' ? 'passed' : input.decision === 'reject' ? 'rejected' : 'escalated';
      const nextBucket: QueueBucket = input.decision === 'escalate' ? 'human_required' : 'resolved';
      const verdictObj = {
        decision: input.decision,
        summary,
        actorPrincipalId: actor.principalId,
        actorHandle: actor.handle,
        evidenceDigest: row.evidence_digest,
        recordedAt: new Date().toISOString(),
      };

      // Scope-isolated side effects: Subtask verdicts NEVER complete siblings or parent Task!
      if (row.scope_kind === 'subtask' && row.subtask_id) {
        if (input.decision === 'pass') {
          await client.query(
            `UPDATE subtasks SET status = 'completed', blocked_reason = NULL, updated_at = NOW()
              WHERE id = $1 AND task_id = $2`,
            [row.subtask_id, taskId],
          );
        } else if (input.decision === 'reject') {
          await client.query(
            `UPDATE subtasks SET status = 'empty', blocked_reason = NULL, updated_at = NOW()
              WHERE id = $1 AND task_id = $2`,
            [row.subtask_id, taskId],
          );
        } else {
          await client.query(
            `UPDATE subtasks SET status = 'stuck', blocked_reason = $3, updated_at = NOW()
              WHERE id = $1 AND task_id = $2`,
            [row.subtask_id, taskId, summary],
          );
        }
      } else {
        if (input.decision === 'pass') {
          await client.query(
            `UPDATE tasks SET status = 'completed', needs_review = FALSE, blocked_reason = NULL, updated_at = NOW()
              WHERE id = $1`,
            [taskId],
          );
        } else if (input.decision === 'reject') {
          const nextAttempts = Number(task.attempt_count ?? 0) + 1;
          const maxRetries = Number(task.max_retries ?? 3);
          const exhausted = nextAttempts >= maxRetries;
          await client.query(
            `UPDATE tasks
                SET status = $2,
                    attempt_count = $3,
                    needs_review = $4,
                    blocked_reason = $5,
                    updated_at = NOW()
              WHERE id = $1`,
            [
              taskId,
              exhausted ? 'stuck' : 'in-progress',
              nextAttempts,
              exhausted,
              exhausted ? `Review attempts exhausted (${nextAttempts}/${maxRetries}): ${input.reworkFeedback}` : null,
            ],
          );
        } else {
          await client.query(
            `UPDATE tasks SET status = 'stuck', needs_review = TRUE, blocked_reason = $2, updated_at = NOW()
              WHERE id = $1`,
            [taskId, summary],
          );
        }
      }

      const updated = await client.query(
        `UPDATE task_verify_dispatch_requests
            SET state = $2,
                queue_bucket = $3,
                verdict = $4::jsonb,
                verdict_evidence = $5::jsonb,
                rework_feedback = $6,
                finished_at = NOW(),
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          dispatchId,
          nextState,
          nextBucket,
          JSON.stringify(verdictObj),
          JSON.stringify(evidenceRefs),
          input.reworkFeedback?.trim() ?? null,
        ],
      );

      const evKind = input.decision === 'pass'
        ? 'verdict_passed'
        : input.decision === 'reject'
          ? 'verdict_rejected'
          : 'verdict_escalated';
      await this.appendEvent(client, dispatchId, taskId, evKind, actor, {
        scopeKind: row.scope_kind,
        subtaskId: row.subtask_id,
        decision: input.decision,
        evidenceDigest: row.evidence_digest,
      });

      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1, 'system', $2, $3, $4, $5, TRUE)`,
        [
          taskId,
          `task.verify_dispatch_${input.decision}`,
          `Independent ${row.scope_kind} verdict (${input.decision}): ${summary}`.slice(0, 2000),
          actor.principalId,
          { dispatchId, scopeKind: row.scope_kind, subtaskId: row.subtask_id, reworkFeedback: input.reworkFeedback ?? null },
        ],
      );

      await auditService.record({
        action: `task.verify_dispatch.${evKind}`,
        actor: this.auditActor(actor),
        resourceType: 'task',
        resourceId: taskId,
        metadata: { dispatchId, scopeKind: row.scope_kind, subtaskId: row.subtask_id, decision: input.decision },
      }, client);

      return { request: this.dispatchView(updated.rows[0]) };
    });
  }

  /**
   * Action Center owner buckets: separates `agentPending`, `agentWorking`, and
   * genuinely `humanRequired` items without hiding any unhandled work.
   */
  async listOwnerBuckets(scopeOrIds: AuthorizationListScope<'task'> | string[] | null = null): Promise<{
    agentPending: VerifyDispatchView[];
    agentWorking: VerifyDispatchView[];
    humanRequired: VerifyDispatchView[];
    counts: { agentPending: number; agentWorking: number; humanRequired: number };
  }> {
    let res: { rows: Array<Record<string, any>> };
    if (scopeOrIds && !Array.isArray(scopeOrIds)) {
      const scope = scopeOrIds.render(1);
      res = await this.pool.query(
        `SELECT d.* FROM task_verify_dispatch_requests d
          WHERE d.queue_bucket IN ('agent_pending', 'agent_working', 'human_required')
            AND EXISTS (SELECT 1 FROM ${scopeOrIds.from} WHERE ${scopeOrIds.id} = d.task_id AND ${scope.sql})
          ORDER BY d.updated_at ASC, d.id ASC`,
        scope.params,
      );
    } else {
      res = await this.pool.query(
        `SELECT * FROM task_verify_dispatch_requests
          WHERE queue_bucket IN ('agent_pending', 'agent_working', 'human_required')
            AND ($1::uuid[] IS NULL OR task_id = ANY($1::uuid[]))
          ORDER BY updated_at ASC, id ASC`,
        [scopeOrIds],
      );
    }
    const all = (res.rows as Array<Record<string, any>>).map((r) => this.dispatchView(r));
    const agentPending = all.filter((d) => d.queueBucket === 'agent_pending');
    const agentWorking = all.filter((d) => d.queueBucket === 'agent_working');
    const humanRequired = all.filter((d) => d.queueBucket === 'human_required');
    return {
      agentPending,
      agentWorking,
      humanRequired,
      counts: {
        agentPending: agentPending.length,
        agentWorking: agentWorking.length,
        humanRequired: humanRequired.length,
      },
    };
  }

  private async verifyPassEvidenceRefs(
    client: PoolClient,
    taskId: string,
    evidenceRefs: VerdictEvidenceRef[],
  ): Promise<void> {
    for (const ref of evidenceRefs) {
      if (!ref || typeof ref.id !== 'string' || !ref.id.trim()) {
        throw new InvalidRequestFault('Each verdict evidenceRef must include a non-empty id', 'VERDICT_EVIDENCE_INVALID');
      }
      if (ref.type === 'report') {
        if (!UUID_RE.test(ref.id)) {
          throw new InvalidRequestFault('Report evidenceRef id must be a UUID', 'VERDICT_EVIDENCE_INVALID');
        }
        const rep = await client.query(
          `SELECT id FROM reports
            WHERE id = $1 AND deleted_at IS NULL
              AND (source_task_id = $2 OR $2 = ANY(task_ids)
              OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $2 AND tr.kind = 'report' AND tr.target_id = reports.id AND tr.unlinked_at IS NULL))
            LIMIT 1`,
          [ref.id, taskId],
        );
        if (!rep.rowCount) {
          throw new InvalidRequestFault(`Referenced report evidence ${ref.id} was not found on Task ${taskId}`, 'VERDICT_EVIDENCE_NOT_FOUND');
        }
      } else if (ref.type === 'task_stream') {
        if (!UUID_RE.test(ref.id)) {
          throw new InvalidRequestFault('Task stream evidenceRef id must be a UUID', 'VERDICT_EVIDENCE_INVALID');
        }
        const st = await client.query(
          `SELECT id FROM task_stream_entries WHERE id = $1 AND task_id = $2 LIMIT 1`,
          [ref.id, taskId],
        );
        if (!st.rowCount) {
          throw new InvalidRequestFault(`Referenced stream evidence ${ref.id} was not found on Task ${taskId}`, 'VERDICT_EVIDENCE_NOT_FOUND');
        }
      } else if (ref.type === 'test_receipt') {
        if (ref.id.trim().length < 4) {
          throw new InvalidRequestFault('Test receipt evidenceRef id must be at least 4 characters', 'VERDICT_EVIDENCE_INVALID');
        }
      } else {
        throw new InvalidRequestFault(`Unsupported verdict evidenceRef type '${String((ref as any).type)}'`, 'VERDICT_EVIDENCE_INVALID');
      }
    }
  }

  private async markReconciled(
    client: PoolClient,
    dispatchId: string,
    taskId: string,
    state: DispatchState,
    bucket: QueueBucket,
    reason: string,
    actor: VerifyDispatchActor,
  ): Promise<VerifyDispatchView> {
    const updated = await client.query(
      `UPDATE task_verify_dispatch_requests
          SET state = $2,
              queue_bucket = $3,
              reconciliation_reason = $4,
              human_required_reason = CASE WHEN $3 = 'human_required' THEN $4 ELSE human_required_reason END,
              finished_at = CASE WHEN $2 IN ('stale_evidence','revoked','role_changed','owner_intervened','cancelled') THEN NOW() ELSE finished_at END,
              updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [dispatchId, state, bucket, reason],
    );
    const evKind = (['stale_evidence', 'revoked', 'role_changed', 'owner_intervened', 'cancelled'].includes(state)
      ? state
      : 'cancelled') as any;
    await this.appendEvent(client, dispatchId, taskId, evKind, actor, { reason });
    return this.dispatchView(updated.rows[0]);
  }

  private async appendEvent(
    client: PoolClient,
    dispatchId: string,
    taskId: string,
    eventKind: string,
    actor: VerifyDispatchActor,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO task_verify_dispatch_events (dispatch_id, task_id, event_kind, actor_principal_id, actor_handle, detail)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [dispatchId, taskId, eventKind, actor.principalId, actor.handle, JSON.stringify(detail)],
    );
  }

  private async lockTask(client: PoolClient, taskId: string): Promise<Record<string, any>> {
    const res = await client.query('SELECT * FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    if (!res.rowCount) throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');
    return res.rows[0];
  }

  private async lockDispatch(client: PoolClient, taskId: string, dispatchId: string): Promise<Record<string, any>> {
    if (!UUID_RE.test(dispatchId)) throw new InvalidRequestFault('Expected dispatch UUID', 'INVALID_DISPATCH_ID');
    const res = await client.query(
      'SELECT * FROM task_verify_dispatch_requests WHERE id = $1 AND task_id = $2 FOR UPDATE',
      [dispatchId, taskId],
    );
    if (!res.rowCount) throw new NotFoundFault(`Verify dispatch ${dispatchId} not found on Task ${taskId}`, 'VERIFY_DISPATCH_NOT_FOUND');
    return res.rows[0];
  }

  private dispatchView(row: Record<string, any>): VerifyDispatchView {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      subtaskId: row.subtask_id !== null && row.subtask_id !== undefined ? Number(row.subtask_id) : null,
      scopeKind: row.scope_kind,
      scopeKey: String(row.scope_key),
      occurrenceKey: String(row.occurrence_key),
      evidenceRevision: String(row.evidence_revision),
      evidenceDigest: String(row.evidence_digest),
      permittedActions: Array.isArray(row.permitted_actions) ? row.permitted_actions : [],
      parentState: row.parent_state ?? {},
      verifierPrincipalId: row.verifier_principal_id ? String(row.verifier_principal_id) : null,
      serviceId: row.service_id ? String(row.service_id) : null,
      dispatchChannel: row.dispatch_channel,
      runId: row.codex_run_id ? String(row.codex_run_id) : null,
      codexRunId: row.codex_run_id ? String(row.codex_run_id) : null,
      targetHarness: row.target_harness ? String(row.target_harness) : (row.checks_snapshot?.targetHarness ?? null),
      executionConfig: row.execution_config ?? row.checks_snapshot?.executionConfig ?? null,
      state: row.state,
      queueBucket: row.queue_bucket,
      humanRequiredReason: row.human_required_reason ?? null,
      checksSnapshot: row.checks_snapshot ?? {},
      ackCount: Number(row.ack_count ?? 0),
      ackedAt: isoOpt(row.acked_at),
      startedAt: isoOpt(row.started_at),
      finishedAt: isoOpt(row.finished_at),
      verdict: row.verdict ?? null,
      verdictEvidence: Array.isArray(row.verdict_evidence) ? row.verdict_evidence : [],
      reworkFeedback: row.rework_feedback ?? null,
      reconciliationReason: row.reconciliation_reason ?? null,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  private auditActor(actor: VerifyDispatchActor) {
    if (actor.auditActor) return actor.auditActor as any;
    return { handle: actor.handle, principalId: actor.principalId, authMethod: 'session' } as any;
  }

  private async inTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      if (result && typeof result === 'object' && '__fault' in (result as any)) {
        throw (result as any).__fault;
      }
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

export const taskVerifyDispatchService = new TaskVerifyDispatchService();
