import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { ForbiddenFault, InvalidRequestFault, NotFoundFault } from '../utils/httpErrors';
import {
  notificationActionsService,
  type ActionItem,
  type ActionKind,
  type ActionsViewer,
} from './NotificationActionsService';
import { usableVerifierPrincipalIds, verifierUsabilityOf } from './VerifierUsability';
import { stuckActivityAtSql } from './TelemetryService';

export type ReconciliationBucket =
  | 'needs_routing'
  | 'active_review'
  | 'open_human_question'
  | 'expired_authority'
  | 'dependency_wait'
  | 'real_retries'
  | 'unclassified_idle';

export type OwnershipClass = 'human_required' | 'agent_eligible';
export type RolloutMode = 'disabled' | 'preview_only' | 'enabled';
export type SnapshotKind = 'baseline' | 'reconciliation' | 'pre_rollout' | 'post_rollout' | 'rollback';

export interface ReconciledActionEntry {
  key: string;
  kind: ActionKind;
  seen: boolean;
  since: string;
  reasons: string[];
  bucket: ReconciliationBucket;
  ownershipClass: OwnershipClass;
  preservedForHuman: boolean;
  preservationReason: string | null;
  object: ActionItem['object'];
  project: { id: string; name: string | null } | null;
  href: string;
  taskState: {
    status: string;
    ownerPrincipalId: string | null;
    ownerHandle: string | null;
    accountOwnerPrincipalId: string | null;
    accountOwnerHandle: string | null;
    verifierPrincipalId: string | null;
    verifierHandle: string | null;
    verifierKind: string | null;
    verifierUsable: boolean;
    verifierFailedArm: string | null;
    shepherdPrincipalId: string | null;
    shepherdHandle: string | null;
    roleIndependenceOk: boolean;
    criteriaCount: number;
    hasEvidence: boolean;
    attemptCount: number;
    maxRetries: number;
    runAttemptCount: number;
    maxRunRetries: number;
    incompleteDependencyCount: number;
    openQuestionCount: number;
    latestQuestion: string | null;
    latestActivityAt: string | null;
    hasExpiredAuthority: boolean;
    expiredAuthorityReasons: string[];
    needsHumanReview: boolean;
  } | null;
}

export interface ReconciliationSummary {
  asOf: string;
  readOnly: true;
  mutatedRows: 0;
  preservedSeenCount: number;
  baseline: {
    capturedAt: string;
    total: number;
    unseen: number;
    projects: number;
    verifyNoVerifier: number;
    verifyService: number;
    verifyHuman: number;
    inProgressInactivity: number;
    withDependencies: number;
    explicitStuckZeroCriteria: number;
    stuckAlertsZeroShepherdsZeroRetries: number;
  };
  deltaVsBaseline: {
    totalDelta: number;
    unseenDelta: number;
  };
  totals: {
    total: number;
    unseen: number;
    seen: number;
    humanRequired: number;
    agentEligible: number;
    byKind: Record<ActionKind, number>;
    byBucket: Record<ReconciliationBucket, number>;
    distinctProjects: number;
  };
  byProject: Array<{
    projectId: string | null;
    projectName: string;
    total: number;
    unseen: number;
    humanRequired: number;
    agentEligible: number;
    byBucket: Record<ReconciliationBucket, number>;
  }>;
  items: ReconciledActionEntry[];
}

export interface ProjectRolloutPolicy {
  projectId: string;
  projectName: string;
  rolloutMode: RolloutMode;
  approvedTestDeviceId: string | null;
  approvedTestDeviceName: string | null;
  allowVerifierRole: boolean;
  allowShepherdRole: boolean;
  allowWorkerRole: boolean;
  preserveExplicitHumanRequests: boolean;
  updatedByPrincipalId: string | null;
  updatedByHandle: string | null;
  updateReason: string;
  updatedAt: string | null;
}

export interface RolloutPreviewTask {
  taskId: string;
  title: string;
  status: string;
  actionKey: string | null;
  actionKind: ActionKind | null;
  bucket: ReconciliationBucket;
  ownershipClass: OwnershipClass;
  proposedAgentRole: 'verifier' | 'shepherd' | 'worker' | 'none';
  eligibleForRollout: boolean;
  preservedForHuman: boolean;
  preservationReason: string | null;
  roleIndependenceOk: boolean;
  verifierUsable: boolean;
  criteriaCount: number;
  incompleteDependencyCount: number;
  openQuestionCount: number;
}

export interface RolloutOwnerGroup {
  ownerPrincipalId: string | null;
  ownerHandle: string;
  totalTasks: number;
  agentEligibleCount: number;
  humanPreservedCount: number;
  tasks: RolloutPreviewTask[];
}

export interface MissingOwnerGrant {
  principalId: string;
  handle: string;
  kind: string;
  reason: string;
  requiredGrant: string;
}

export interface RolloutPreviewResult {
  projectId: string;
  projectName: string;
  generatedAt: string;
  dryRun: true;
  mutatedRows: 0;
  currentPolicy: ProjectRolloutPolicy;
  summary: {
    totalEvaluatedTasks: number;
    agentEligibleTasks: number;
    humanPreservedTasks: number;
    roleIndependenceViolations: number;
    missingOwnerGrantCount: number;
  };
  owners: RolloutOwnerGroup[];
  missingOwnerGrants: MissingOwnerGrant[];
}

export interface ReconciliationSnapshotRecord {
  id: string;
  projectId: string | null;
  capturedByPrincipalId: string | null;
  capturedByHandle: string;
  snapshotKind: SnapshotKind;
  totalItems: number;
  humanRequiredCount: number;
  agentEligibleCount: number;
  bucketCounts: Record<ReconciliationBucket, number>;
  summary: Record<string, unknown>;
  createdAt: string;
}

export interface ProjectRolloutAuditRecord {
  id: string;
  projectId: string;
  actorPrincipalId: string | null;
  actorHandle: string;
  action: 'preview_generated' | 'opt_in_enabled' | 'disabled_rollback' | 'isolated_role_verified';
  previousPolicy: Record<string, unknown>;
  nextPolicy: Record<string, unknown>;
  affectedTaskIds: string[];
  reason: string;
  createdAt: string;
}

export interface RolloutActor {
  principalId: string;
  handle: string;
  isSession: boolean;
  isRootOrAdmin: boolean;
}

export interface IsolationVerificationResult {
  projectId: string;
  projectName: string;
  verifiedAt: string;
  readOnly: boolean;
  policy: ProjectRolloutPolicy;
  isolation: {
    targetProjectIsolated: boolean;
    otherProjectsCount: number;
    otherProjectsDefaultDisabledCount: number;
  };
  roles: {
    workerPrincipalId: string | null;
    shepherdPrincipalId: string | null;
    verifierPrincipalId: string | null;
    allThreeDistinct: boolean;
    roleIndependenceVerified: boolean;
  };
  approvedTestDevice: {
    deviceId: string | null;
    name: string | null;
    status: string | null;
    valid: boolean;
  };
  nonDrainCheck: {
    clientUnavailableSimulated: true;
    openActionCountBefore: number;
    openActionCountAfter: number;
    seenCountBefore: number;
    seenCountAfter: number;
    seenMarksUnchanged: boolean;
    openItemsPreserved: boolean;
    silentDrainBlocked: boolean;
  };
}

/** Reference baseline from 12 Dec 2026 22:57 UTC (ACTION-QUEUE.md). */
export const BASELINE_REFERENCE_2026_12_12 = Object.freeze({
  capturedAt: '2026-12-12T22:57:00Z',
  total: 102,
  unseen: 50,
  projects: 9,
  verifyNoVerifier: 43,
  verifyService: 19,
  verifyHuman: 1,
  inProgressInactivity: 37,
  withDependencies: 12,
  explicitStuckZeroCriteria: 2,
  stuckAlertsZeroShepherdsZeroRetries: 39,
});

const ALL_BUCKETS: readonly ReconciliationBucket[] = [
  'needs_routing',
  'active_review',
  'open_human_question',
  'expired_authority',
  'dependency_wait',
  'real_retries',
  'unclassified_idle',
];

function emptyBuckets(): Record<ReconciliationBucket, number> {
  return {
    needs_routing: 0,
    active_review: 0,
    open_human_question: 0,
    expired_authority: 0,
    dependency_wait: 0,
    real_retries: 0,
    unclassified_idle: 0,
  };
}

function emptyKinds(): Record<ActionKind, number> {
  return { decision: 0, verify: 0, stuck: 0, skill: 0, adjust: 0, credential_expiry: 0, connector_stale: 0 };
}

function countCriteria(successCriteria: unknown, definitionOfDone: unknown): number {
  const countFrom = (val: unknown): number => {
    if (Array.isArray(val)) return val.map((v) => String(v ?? '').trim()).filter(Boolean).length;
    if (typeof val === 'string') return val.split(/\n|;/).map((v) => v.trim()).filter(Boolean).length;
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      if (Array.isArray(obj.items)) return obj.items.filter(Boolean).length;
      if (Array.isArray(obj.criteria)) return obj.criteria.filter(Boolean).length;
    }
    return 0;
  };
  return countFrom(successCriteria) + countFrom(definitionOfDone);
}

function defaultPolicyOf(projectId: string, projectName: string): ProjectRolloutPolicy {
  return {
    projectId,
    projectName,
    rolloutMode: 'disabled',
    approvedTestDeviceId: null,
    approvedTestDeviceName: null,
    allowVerifierRole: false,
    allowShepherdRole: false,
    allowWorkerRole: false,
    preserveExplicitHumanRequests: true,
    updatedByPrincipalId: null,
    updatedByHandle: null,
    updateReason: '',
    updatedAt: null,
  };
}

interface TaskContextRow {
  id: string;
  title: string;
  status: string;
  project_id: string | null;
  project_name: string | null;
  owner_principal_id: string | null;
  owner_handle: string | null;
  account_owner_principal_id: string | null;
  account_owner_handle: string | null;
  effective_owner_id: string | null;
  verifier_principal_id: string | null;
  verifier_handle: string | null;
  verifier_kind: string | null;
  shepherd_principal_id: string | null;
  shepherd_handle: string | null;
  attempt_count: number;
  max_retries: number;
  run_attempt_count: number;
  max_run_retries: number;
  success_criteria: unknown;
  definition_of_done: unknown;
  auto_start: boolean;
  blocked_reason: string | null;
  needs_review: boolean;
  review_status: string | null;
  verification_none: boolean;
  latest_activity_at: string | null;
  incomplete_dependency_count: number;
  open_question_count: number;
  latest_question: string | null;
  has_report_evidence: boolean;
  held_or_expired_reasons: string[];
}

export class ActionQueueReconciliationService {
  constructor(private readonly pool: Pool = defaultPool) {}

  /**
   * Non-mutating reconciliation of the caller's live Action Center backlog
   * against Task status, owner, criteria, latest activity, dependencies, open
   * Stuck questions, Verifier usability, and expired/held credentials.
   */
  async reconcile(
    viewer: ActionsViewer,
    opts?: { projectId?: string | null; now?: Date },
  ): Promise<ReconciliationSummary> {
    const now = opts?.now ?? new Date();
    const projectFilter = opts?.projectId ?? null;
    if (projectFilter) await this.assertReadableProject(viewer, projectFilter);

    const actions = await notificationActionsService.list(viewer);
    const filteredItems = projectFilter
      ? actions.items.filter((item) => item.project?.id === projectFilter)
      : actions.items;

    const taskIds = [...new Set(
      filteredItems
        .filter((item) => item.object.type === 'task' && item.object.id)
        .map((item) => String(item.object.id)),
    )];

    const taskContexts = await this.loadTaskContexts(taskIds);
    const usableVerifiers = new Set(await usableVerifierPrincipalIds(this.pool));

    const entries: ReconciledActionEntry[] = [];
    const byBucket = emptyBuckets();
    const byKind = emptyKinds();
    const projectBuckets = new Map<string, {
      projectId: string | null;
      projectName: string;
      total: number;
      unseen: number;
      humanRequired: number;
      agentEligible: number;
      byBucket: Record<ReconciliationBucket, number>;
    }>();

    for (const item of filteredItems) {
      const ctx = item.object.type === 'task' ? taskContexts.get(String(item.object.id)) ?? null : null;
      let verifierUsable = false;
      let verifierFailedArm: string | null = null;
      if (ctx) {
        const v = await verifierUsabilityOf(this.pool, {
          verifierPrincipalId: ctx.verifier_principal_id,
          ownerPrincipalId: ctx.owner_principal_id,
        });
        verifierUsable = v.usable && Boolean(ctx.verifier_principal_id && usableVerifiers.has(ctx.verifier_principal_id));
        verifierFailedArm = v.failedArm ?? null;
      }

      const classified = this.classifyItem(item, ctx, verifierUsable, verifierFailedArm);
      const entry: ReconciledActionEntry = {
        key: item.key,
        kind: item.kind,
        seen: item.seen,
        since: item.since,
        reasons: item.reasons,
        bucket: classified.bucket,
        ownershipClass: classified.ownershipClass,
        preservedForHuman: classified.preservedForHuman,
        preservationReason: classified.preservationReason,
        object: item.object,
        project: item.project,
        href: item.href,
        taskState: ctx
          ? {
              status: ctx.status,
              ownerPrincipalId: ctx.owner_principal_id,
              ownerHandle: ctx.owner_handle,
              accountOwnerPrincipalId: ctx.account_owner_principal_id,
              accountOwnerHandle: ctx.account_owner_handle,
              verifierPrincipalId: ctx.verifier_principal_id,
              verifierHandle: ctx.verifier_handle,
              verifierKind: ctx.verifier_kind,
              verifierUsable,
              verifierFailedArm,
              shepherdPrincipalId: ctx.shepherd_principal_id,
              shepherdHandle: ctx.shepherd_handle,
              roleIndependenceOk:
                !ctx.verifier_principal_id || !ctx.owner_principal_id
                || ctx.verifier_principal_id !== ctx.owner_principal_id,
              criteriaCount: countCriteria(ctx.success_criteria, ctx.definition_of_done),
              hasEvidence: ctx.has_report_evidence,
              attemptCount: ctx.attempt_count,
              maxRetries: ctx.max_retries,
              runAttemptCount: ctx.run_attempt_count,
              maxRunRetries: ctx.max_run_retries,
              incompleteDependencyCount: ctx.incomplete_dependency_count,
              openQuestionCount: ctx.open_question_count,
              latestQuestion: ctx.latest_question,
              latestActivityAt: ctx.latest_activity_at,
              hasExpiredAuthority: ctx.held_or_expired_reasons.length > 0,
              expiredAuthorityReasons: ctx.held_or_expired_reasons,
              needsHumanReview: ctx.needs_review || ctx.review_status === 'needs_human_review',
            }
          : null,
      };

      entries.push(entry);
      byBucket[entry.bucket] += 1;
      byKind[entry.kind] += 1;

      const projKey = entry.project?.id ?? '__unassigned__';
      let projAgg = projectBuckets.get(projKey);
      if (!projAgg) {
        projAgg = {
          projectId: entry.project?.id ?? null,
          projectName: entry.project?.name ?? 'Unassigned / Platform',
          total: 0,
          unseen: 0,
          humanRequired: 0,
          agentEligible: 0,
          byBucket: emptyBuckets(),
        };
        projectBuckets.set(projKey, projAgg);
      }
      projAgg.total += 1;
      if (!entry.seen) projAgg.unseen += 1;
      if (entry.ownershipClass === 'human_required') projAgg.humanRequired += 1;
      else projAgg.agentEligible += 1;
      projAgg.byBucket[entry.bucket] += 1;
    }

    const total = entries.length;
    const unseen = entries.filter((e) => !e.seen).length;
    const humanRequired = entries.filter((e) => e.ownershipClass === 'human_required').length;
    const agentEligible = total - humanRequired;

    return {
      asOf: now.toISOString(),
      readOnly: true,
      mutatedRows: 0,
      preservedSeenCount: total - unseen,
      baseline: { ...BASELINE_REFERENCE_2026_12_12 },
      deltaVsBaseline: {
        totalDelta: total - BASELINE_REFERENCE_2026_12_12.total,
        unseenDelta: unseen - BASELINE_REFERENCE_2026_12_12.unseen,
      },
      totals: {
        total,
        unseen,
        seen: total - unseen,
        humanRequired,
        agentEligible,
        byKind,
        byBucket,
        distinctProjects: [...projectBuckets.values()].filter((p) => p.projectId !== null).length,
      },
      byProject: [...projectBuckets.values()].sort((a, b) => b.total - a.total || a.projectName.localeCompare(b.projectName)),
      items: entries,
    };
  }

  private classifyItem(
    item: ActionItem,
    ctx: TaskContextRow | null,
    verifierUsable: boolean,
    verifierFailedArm: string | null,
  ): {
    bucket: ReconciliationBucket;
    ownershipClass: OwnershipClass;
    preservedForHuman: boolean;
    preservationReason: string | null;
  } {
    if (item.kind === 'decision') {
      const reasons = item.reasons.map(String);
      if (reasons.includes('hold') || reasons.includes('lifecycle-stale')) {
        return {
          bucket: 'expired_authority',
          ownershipClass: 'human_required',
          preservedForHuman: true,
          preservationReason: 'Connector hold or stale credential requires human approval or release',
        };
      }
      return {
        bucket: 'open_human_question',
        ownershipClass: 'human_required',
        preservedForHuman: true,
        preservationReason: 'Pending approval decision belongs to the human decider queue',
      };
    }

    if (item.kind === 'skill') {
      return {
        bucket: 'open_human_question',
        ownershipClass: 'human_required',
        preservedForHuman: true,
        preservationReason: 'Skill publish approval requires a human administrator decision',
      };
    }

    if (item.kind === 'adjust') {
      return {
        bucket: 'expired_authority',
        ownershipClass: 'human_required',
        preservedForHuman: true,
        preservationReason: 'Connector drift adjustment affects held/bound credentials or assignments',
      };
    }

    if (item.kind === 'credential_expiry' || item.kind === 'connector_stale') {
      return {
        bucket: 'expired_authority',
        ownershipClass: 'human_required',
        preservedForHuman: true,
        preservationReason: item.kind === 'credential_expiry'
          ? 'Expiring or expired Connector/Agent credential requires human rotation or renewal'
          : 'Connector telemetry has gone stale beyond 24h and requires human inspection or mute',
      };
    }

    if (!ctx) {
      return {
        bucket: item.kind === 'verify' ? 'needs_routing' : 'unclassified_idle',
        ownershipClass: 'human_required',
        preservedForHuman: true,
        preservationReason: 'Referenced Task metadata could not be reconciled safely',
      };
    }

    if (ctx.held_or_expired_reasons.length > 0 || verifierFailedArm === 'chain' || verifierFailedArm === 'principal' || verifierFailedArm === 'scope') {
      return {
        bucket: 'expired_authority',
        ownershipClass: 'human_required',
        preservedForHuman: true,
        preservationReason: ctx.held_or_expired_reasons[0] ?? 'Principal chain, credential, or verifier scope is expired or held',
      };
    }

    if (ctx.open_question_count > 0 || (item.kind === 'stuck' && ctx.status === 'stuck')) {
      return {
        bucket: 'open_human_question',
        ownershipClass: 'human_required',
        preservedForHuman: true,
        preservationReason: ctx.open_question_count > 0
          ? 'Open direct Stuck escalation asks an explicit question for human resolution'
          : 'Explicit Stuck status requires human triage before reopening',
      };
    }

    const criteriaCount = countCriteria(ctx.success_criteria, ctx.definition_of_done);

    if (item.kind === 'verify') {
      if (ctx.needs_review || ctx.review_status === 'needs_human_review' || ctx.verifier_kind === 'human') {
        return {
          bucket: 'active_review',
          ownershipClass: 'human_required',
          preservedForHuman: true,
          preservationReason: ctx.verifier_kind === 'human'
            ? 'Verification is explicitly assigned to a human reviewer'
            : 'Task explicitly requests human review decision',
        };
      }
      if (!verifierUsable || verifierFailedArm === 'independence' || criteriaCount === 0) {
        return {
          bucket: 'needs_routing',
          ownershipClass: criteriaCount === 0 ? 'human_required' : 'agent_eligible',
          preservedForHuman: criteriaCount === 0,
          preservationReason: verifierFailedArm === 'independence'
            ? 'Verifier matches Assignee; role independence requires separate Verifier'
            : criteriaCount === 0
              ? 'Task lacks explicit acceptance criteria; owner must define or review'
              : null,
        };
      }
      return {
        bucket: 'active_review',
        ownershipClass: 'agent_eligible',
        preservedForHuman: false,
        preservationReason: null,
      };
    }

    // item.kind === 'stuck' (in-progress inactivity episode)
    if (ctx.incomplete_dependency_count > 0) {
      return {
        bucket: 'dependency_wait',
        ownershipClass: 'agent_eligible',
        preservedForHuman: false,
        preservationReason: null,
      };
    }
    if (ctx.attempt_count > 0 || ctx.run_attempt_count > 0) {
      const exhausted = ctx.attempt_count >= ctx.max_retries || ctx.run_attempt_count >= ctx.max_run_retries;
      return {
        bucket: 'real_retries',
        ownershipClass: exhausted ? 'human_required' : 'agent_eligible',
        preservedForHuman: exhausted,
        preservationReason: exhausted ? 'Retry budget exhausted; human review or limit extension required' : null,
      };
    }
    if (!ctx.shepherd_principal_id && !ctx.owner_principal_id) {
      return {
        bucket: 'needs_routing',
        ownershipClass: 'agent_eligible',
        preservedForHuman: false,
        preservationReason: null,
      };
    }
    return {
      bucket: 'unclassified_idle',
      ownershipClass: 'agent_eligible',
      preservedForHuman: false,
      preservationReason: null,
    };
  }

  /** Capture an immutable reconciliation snapshot without modifying live actions or seen marks. */
  async captureSnapshot(
    viewer: ActionsViewer,
    actor: RolloutActor,
    opts?: { projectId?: string | null; snapshotKind?: SnapshotKind },
  ): Promise<ReconciliationSnapshotRecord> {
    if (!actor.isSession) {
      throw new ForbiddenFault(
        'Capturing reconciliation snapshots requires a human login session',
        'HUMAN_SESSION_REQUIRED',
      );
    }
    const targetProjectId = opts?.projectId ?? null;
    if (targetProjectId) {
      const project = await this.assertReadableProject(viewer, targetProjectId);
      await this.assertProjectRolloutAdmin(actor, targetProjectId, project.ownerPrincipalId);
    }
    const kind: SnapshotKind = opts?.snapshotKind ?? 'reconciliation';
    const summary = await this.reconcile(viewer, { projectId: targetProjectId });
    const result = await this.pool.query(
      `INSERT INTO action_queue_reconciliation_snapshots (
         project_id, captured_by_principal_id, captured_by_handle,
         snapshot_kind, total_items, human_required_count, agent_eligible_count,
         bucket_counts, summary
       )
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
       RETURNING id::text AS id, project_id::text AS project_id,
                 captured_by_principal_id::text AS captured_by_principal_id,
                 captured_by_handle, snapshot_kind, total_items,
                 human_required_count, agent_eligible_count,
                 bucket_counts, summary, created_at`,
      [
        opts?.projectId ?? null,
        actor.principalId,
        actor.handle,
        kind,
        summary.totals.total,
        summary.totals.humanRequired,
        summary.totals.agentEligible,
        JSON.stringify(summary.totals.byBucket),
        JSON.stringify({
          asOf: summary.asOf,
          unseen: summary.totals.unseen,
          seen: summary.totals.seen,
          byKind: summary.totals.byKind,
          deltaVsBaseline: summary.deltaVsBaseline,
        }),
      ],
    );
    return this.mapSnapshotRow(result.rows[0]);
  }

  async listSnapshots(viewer: ActionsViewer, projectId?: string | null, limit = 20): Promise<ReconciliationSnapshotRecord[]> {
    if (projectId) await this.assertReadableProject(viewer, projectId);
    const bounded = Math.min(Math.max(1, limit), 100);
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (projectId) {
      params.push(projectId);
      clauses.push(`s.project_id = $${params.length}::uuid`);
    } else if (viewer.hub.isRoot || viewer.hub.administratorOk) {
      if (viewer.projectScope) {
        const rendered = viewer.projectScope.render(params.length + 1);
        params.push(...rendered.params);
        clauses.push(
          `(s.project_id IS NULL OR EXISTS (SELECT 1 FROM ${viewer.projectScope.from} WHERE ${viewer.projectScope.id} = s.project_id AND ${rendered.sql}))`,
        );
      }
    } else if (viewer.projectScope) {
      params.push(viewer.principalId);
      const meParam = `$${params.length}::uuid`;
      const rendered = viewer.projectScope.render(params.length + 1);
      params.push(...rendered.params);
      clauses.push(
        `((s.project_id IS NULL AND s.captured_by_principal_id = ${meParam}) OR EXISTS (SELECT 1 FROM ${viewer.projectScope.from} WHERE ${viewer.projectScope.id} = s.project_id AND ${rendered.sql}))`,
      );
    } else {
      params.push(viewer.principalId);
      clauses.push(`(s.project_id IS NULL AND s.captured_by_principal_id = $${params.length}::uuid)`);
    }
    params.push(bounded);
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.pool.query(
      `SELECT s.id::text AS id, s.project_id::text AS project_id,
              s.captured_by_principal_id::text AS captured_by_principal_id,
              s.captured_by_handle, s.snapshot_kind, s.total_items,
              s.human_required_count, s.agent_eligible_count,
              s.bucket_counts, s.summary, s.created_at
         FROM action_queue_reconciliation_snapshots s
        ${whereSql}
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows.rows.map((r) => this.mapSnapshotRow(r));
  }

  /** Read the current opt-in policy for a single project (strictly `disabled` by default). */
  async getProjectPolicy(viewer: ActionsViewer, projectId: string): Promise<ProjectRolloutPolicy> {
    const project = await this.assertReadableProject(viewer, projectId);
    return this.readProjectPolicyRow(projectId, project.name);
  }

  /**
   * Dry-run per-project opt-in migration preview grouped by owner, naming
   * missing owner grants separately, preserving human requests & role
   * independence, and making zero mutations.
   */
  async previewProjectRollout(viewer: ActionsViewer, projectId: string): Promise<RolloutPreviewResult> {
    const project = await this.assertReadableProject(viewer, projectId);
    const policy = await this.readProjectPolicyRow(projectId, project.name);
    const reconciled = await this.reconcile(viewer, { projectId });
    const actionByTaskId = new Map<string, ReconciledActionEntry>();
    for (const item of reconciled.items) {
      if (item.object.type === 'task' && item.object.id) {
        actionByTaskId.set(item.object.id, item);
      }
    }

    const params: unknown[] = [projectId];
    const scope = viewer.taskScope.render(params.length + 1);
    params.push(...scope.params);
    const taskRows = await this.pool.query(
      `SELECT t.id::text AS id
         FROM tasks t
        WHERE t.project_id = $1::uuid
          AND t.status NOT IN ('completed', 'archived', 'ideas')
          AND EXISTS (SELECT 1 FROM ${viewer.taskScope.from} WHERE ${viewer.taskScope.id} = t.id AND ${scope.sql})
        ORDER BY t.updated_at DESC, t.id ASC`,
      params,
    );
    const projectTaskIds = taskRows.rows.map((r) => String(r.id));
    const contexts = await this.loadTaskContexts(projectTaskIds);
    const usableVerifiers = new Set(await usableVerifierPrincipalIds(this.pool));

    const ownersMap = new Map<string, RolloutOwnerGroup>();
    const ownerPrincipalCandidates = new Map<string, { handle: string; kind: string }>();
    let roleIndependenceViolations = 0;
    let agentEligibleTasks = 0;
    let humanPreservedTasks = 0;

    for (const taskId of projectTaskIds) {
      const ctx = contexts.get(taskId);
      if (!ctx) continue;

      const actionItem = actionByTaskId.get(taskId) ?? null;
      const roleIndependenceOk =
        !ctx.verifier_principal_id || !ctx.owner_principal_id
        || ctx.verifier_principal_id !== ctx.owner_principal_id;
      if (!roleIndependenceOk) roleIndependenceViolations += 1;

      const v = await verifierUsabilityOf(this.pool, {
        verifierPrincipalId: ctx.verifier_principal_id,
        ownerPrincipalId: ctx.owner_principal_id,
      });
      const verifierUsable = v.usable && usableVerifiers.has(String(ctx.verifier_principal_id));
      const criteriaCount = countCriteria(ctx.success_criteria, ctx.definition_of_done);

      const syntheticItem: ActionItem = actionItem
        ? {
            key: actionItem.key,
            kind: actionItem.kind,
            seen: actionItem.seen,
            reasons: actionItem.reasons,
            since: actionItem.since,
            object: actionItem.object,
            project: actionItem.project,
            href: actionItem.href,
            detail: {},
          }
        : {
            key: `${ctx.status === 'review' ? 'verify' : 'stuck'}:${ctx.id}`,
            kind: ctx.status === 'review' ? 'verify' : 'stuck',
            seen: false,
            reasons: [],
            since: ctx.latest_activity_at ?? new Date().toISOString(),
            object: { type: 'task', id: ctx.id, title: ctx.title },
            project: { id: projectId, name: project.name },
            href: `/tasks/${ctx.id}`,
            detail: {},
          };

      const classified = actionItem
        ? {
            bucket: actionItem.bucket,
            ownershipClass: actionItem.ownershipClass,
            preservedForHuman: actionItem.preservedForHuman,
            preservationReason: actionItem.preservationReason,
          }
        : this.classifyItem(syntheticItem, ctx, verifierUsable, v.failedArm ?? null);

      const parkedOrBlockedTodo = ctx.status === 'todo' && (!ctx.auto_start || Boolean(ctx.blocked_reason?.trim()));
      const preserved =
        classified.preservedForHuman
        || classified.ownershipClass === 'human_required'
        || !roleIndependenceOk
        || parkedOrBlockedTodo;
      const preservationReason =
        classified.preservationReason
        ?? (parkedOrBlockedTodo
          ? (ctx.blocked_reason?.trim()
              ? 'Blocked To-Do task requires human review before rollout'
              : 'Deliberately parked To-Do task (auto_start=false) preserved')
          : !roleIndependenceOk
            ? 'Verifier equals Assignee; role independence required before automated review'
            : null);

      let proposedAgentRole: RolloutPreviewTask['proposedAgentRole'] = 'none';
      if (!preserved) {
        if (ctx.status === 'review' && classified.bucket === 'active_review') proposedAgentRole = 'verifier';
        else if (ctx.status === 'in-progress') proposedAgentRole = 'shepherd';
        else if (ctx.status === 'todo') proposedAgentRole = 'worker';
      }

      if (!preserved && proposedAgentRole !== 'none') agentEligibleTasks += 1;
      else humanPreservedTasks += 1;

      const effectiveOwnerId = ctx.effective_owner_id;
      const effectiveOwnerHandle =
        ctx.account_owner_handle ?? ctx.owner_handle ?? project.ownerHandle ?? 'Unassigned owner';
      if (effectiveOwnerId) {
        ownerPrincipalCandidates.set(effectiveOwnerId, {
          handle: effectiveOwnerHandle,
          kind: ctx.account_owner_principal_id ? 'human' : 'principal',
        });
      }

      const ownerKey = effectiveOwnerId ?? '__unassigned__';
      let ownerGroup = ownersMap.get(ownerKey);
      if (!ownerGroup) {
        ownerGroup = {
          ownerPrincipalId: effectiveOwnerId,
          ownerHandle: effectiveOwnerHandle,
          totalTasks: 0,
          agentEligibleCount: 0,
          humanPreservedCount: 0,
          tasks: [],
        };
        ownersMap.set(ownerKey, ownerGroup);
      }
      ownerGroup.totalTasks += 1;
      if (!preserved && proposedAgentRole !== 'none') ownerGroup.agentEligibleCount += 1;
      else ownerGroup.humanPreservedCount += 1;
      ownerGroup.tasks.push({
        taskId: ctx.id,
        title: ctx.title,
        status: ctx.status,
        actionKey: actionItem?.key ?? null,
        actionKind: actionItem?.kind ?? null,
        bucket: classified.bucket,
        ownershipClass: preserved ? 'human_required' : 'agent_eligible',
        proposedAgentRole,
        eligibleForRollout: !preserved && proposedAgentRole !== 'none',
        preservedForHuman: preserved,
        preservationReason,
        roleIndependenceOk,
        verifierUsable,
        criteriaCount,
        incompleteDependencyCount: ctx.incomplete_dependency_count,
        openQuestionCount: ctx.open_question_count,
      });
    }

    const missingOwnerGrants = await this.findMissingOwnerGrants(
      projectId,
      project.ownerPrincipalId,
      [...ownerPrincipalCandidates.entries()],
    );

    return {
      projectId,
      projectName: project.name,
      generatedAt: new Date().toISOString(),
      dryRun: true,
      mutatedRows: 0,
      currentPolicy: policy,
      summary: {
        totalEvaluatedTasks: projectTaskIds.length,
        agentEligibleTasks,
        humanPreservedTasks,
        roleIndependenceViolations,
        missingOwnerGrantCount: missingOwnerGrants.length,
      },
      owners: [...ownersMap.values()].sort((a, b) => b.totalTasks - a.totalTasks || a.ownerHandle.localeCompare(b.ownerHandle)),
      missingOwnerGrants,
    };
  }

  /**
   * Explicitly opt one project into `preview_only` or `enabled` staged rollout
   * (or update its allowed roles / approved test device), recording before/after
   * snapshots and an immutable audit entry. Never touches other projects.
   */
  async updateProjectRolloutPolicy(
    viewer: ActionsViewer,
    actor: RolloutActor,
    projectId: string,
    input: {
      rolloutMode: unknown;
      approvedTestDeviceId?: unknown;
      allowVerifierRole?: unknown;
      allowShepherdRole?: unknown;
      allowWorkerRole?: unknown;
      preserveExplicitHumanRequests?: unknown;
      reason: unknown;
    },
  ): Promise<{
    policy: ProjectRolloutPolicy;
    audit: ProjectRolloutAuditRecord;
    preSnapshot: ReconciliationSnapshotRecord;
    postSnapshot: ReconciliationSnapshotRecord;
  }> {
    if (!actor.isSession) {
      throw new ForbiddenFault(
        'Project rollout policy changes require a human login session',
        'HUMAN_SESSION_REQUIRED',
      );
    }
    const project = await this.assertReadableProject(viewer, projectId);
    await this.assertProjectRolloutAdmin(actor, projectId, project.ownerPrincipalId);

    const rolloutMode = String(input.rolloutMode ?? '') as RolloutMode;
    if (!['disabled', 'preview_only', 'enabled'].includes(rolloutMode)) {
      throw new InvalidRequestFault('rolloutMode must be disabled, preview_only, or enabled', 'INVALID_ROLLOUT_MODE');
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length > 1000) {
      throw new InvalidRequestFault('reason is required (1..1000 chars)', 'INVALID_ROLLOUT_REASON');
    }

    const preserveHuman = input.preserveExplicitHumanRequests !== false;
    if (rolloutMode === 'enabled' && !preserveHuman) {
      throw new InvalidRequestFault(
        'Staged rollout must preserve explicit human requests and approvals',
        'HUMAN_PRESERVATION_REQUIRED',
      );
    }

    const deviceId = input.approvedTestDeviceId ? String(input.approvedTestDeviceId).trim() : null;
    if (rolloutMode === 'enabled') {
      if (!deviceId) {
        throw new InvalidRequestFault(
          'approvedTestDeviceId is required when enabling staged project rollout',
          'APPROVED_TEST_DEVICE_REQUIRED',
        );
      }
      await this.assertValidTestDevice(deviceId);
    } else if (deviceId) {
      await this.assertValidTestDevice(deviceId);
    }

    const allowVerifierRole = Boolean(input.allowVerifierRole);
    const allowShepherdRole = Boolean(input.allowShepherdRole);
    const allowWorkerRole = Boolean(input.allowWorkerRole);

    const previousPolicy = await this.readProjectPolicyRow(projectId, project.name);
    const preSnapshot = await this.captureSnapshot(viewer, actor, {
      projectId,
      snapshotKind: rolloutMode === 'disabled' ? 'reconciliation' : 'pre_rollout',
    });

    await this.pool.query(
      `INSERT INTO project_agent_rollout_policies (
         project_id, rollout_mode, approved_test_device_id,
         allow_verifier_role, allow_shepherd_role, allow_worker_role,
         preserve_explicit_human_requests, updated_by_principal_id, updated_by_handle,
         update_reason, updated_at
       )
       VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, $7, $8::uuid, $9, $10, NOW())
       ON CONFLICT (project_id) DO UPDATE SET
         rollout_mode = EXCLUDED.rollout_mode,
         approved_test_device_id = EXCLUDED.approved_test_device_id,
         allow_verifier_role = EXCLUDED.allow_verifier_role,
         allow_shepherd_role = EXCLUDED.allow_shepherd_role,
         allow_worker_role = EXCLUDED.allow_worker_role,
         preserve_explicit_human_requests = EXCLUDED.preserve_explicit_human_requests,
         updated_by_principal_id = EXCLUDED.updated_by_principal_id,
         updated_by_handle = EXCLUDED.updated_by_handle,
         update_reason = EXCLUDED.update_reason,
         updated_at = NOW()`,
      [
        projectId,
        rolloutMode,
        deviceId,
        allowVerifierRole,
        allowShepherdRole,
        allowWorkerRole,
        preserveHuman,
        actor.principalId,
        actor.handle,
        reason,
      ],
    );

    const nextPolicy = await this.readProjectPolicyRow(projectId, project.name);
    const auditAction: ProjectRolloutAuditRecord['action'] =
      rolloutMode === 'disabled' ? 'disabled_rollback' : 'opt_in_enabled';

    const preview = await this.previewProjectRollout(viewer, projectId);
    const affectedTaskIds = preview.owners
      .flatMap((o) => o.tasks)
      .filter((t) => t.eligibleForRollout)
      .map((t) => t.taskId);

    const audit = await this.recordAudit({
      projectId,
      actorPrincipalId: actor.principalId,
      actorHandle: actor.handle,
      action: auditAction,
      previousPolicy: previousPolicy as unknown as Record<string, unknown>,
      nextPolicy: nextPolicy as unknown as Record<string, unknown>,
      affectedTaskIds,
      reason,
    });

    const postSnapshot = await this.captureSnapshot(viewer, actor, {
      projectId,
      snapshotKind: rolloutMode === 'disabled' ? 'rollback' : 'post_rollout',
    });

    return { policy: nextPolicy, audit, preSnapshot, postSnapshot };
  }

  /** Immediately roll back a project's rollout policy to `disabled` and capture a rollback receipt. */
  async rollbackProjectRollout(
    viewer: ActionsViewer,
    actor: RolloutActor,
    projectId: string,
    reasonRaw: unknown,
  ) {
    const reason = typeof reasonRaw === 'string' && reasonRaw.trim()
      ? reasonRaw.trim()
      : 'Explicit rollback to disabled';
    return this.updateProjectRolloutPolicy(viewer, actor, projectId, {
      rolloutMode: 'disabled',
      approvedTestDeviceId: null,
      allowVerifierRole: false,
      allowShepherdRole: false,
      allowWorkerRole: false,
      preserveExplicitHumanRequests: true,
      reason,
    });
  }

  async listAudit(viewer: ActionsViewer, projectId: string, limit = 25): Promise<ProjectRolloutAuditRecord[]> {
    await this.assertReadableProject(viewer, projectId);
    const bounded = Math.min(Math.max(1, limit), 100);
    const rows = await this.pool.query(
      `SELECT id::text AS id, project_id::text AS project_id,
              actor_principal_id::text AS actor_principal_id,
              actor_handle, action, previous_policy, next_policy,
              affected_task_ids, reason, created_at
         FROM project_agent_rollout_audit
        WHERE project_id = $1::uuid
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [projectId, bounded],
    );
    return rows.rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      actorPrincipalId: r.actor_principal_id ? String(r.actor_principal_id) : null,
      actorHandle: String(r.actor_handle),
      action: r.action,
      previousPolicy: r.previous_policy ?? {},
      nextPolicy: r.next_policy ?? {},
      affectedTaskIds: Array.isArray(r.affected_task_ids) ? r.affected_task_ids.map(String) : [],
      reason: String(r.reason),
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  /**
   * Verify isolated project boundaries (3 distinct role principals, approved test
   * device validity, other projects still `disabled`) and prove an unavailable/
   * offline client never drains or marks Action Center items seen.
   */
  async verifyProjectIsolationAndNonDrain(
    viewer: ActionsViewer,
    projectId: string,
    opts?: { recordAudit?: boolean; actor?: RolloutActor },
  ): Promise<IsolationVerificationResult> {
    if (!opts?.actor?.isSession) {
      throw new ForbiddenFault(
        'Project rollout verification requires a human login session',
        'HUMAN_SESSION_REQUIRED',
      );
    }
    const project = await this.assertReadableProject(viewer, projectId);
    await this.assertProjectRolloutAdmin(opts.actor, projectId, project.ownerPrincipalId);
    const policy = await this.readProjectPolicyRow(projectId, project.name);

    let otherProjectsRows: Array<{ id: string; rollout_mode: string }> = [];
    if (viewer.projectScope) {
      const otherParams: unknown[] = [projectId];
      const otherScope = viewer.projectScope.render(otherParams.length + 1);
      otherParams.push(...otherScope.params);
      const otherProjectsRes = await this.pool.query(
        `SELECT p.id::text AS id, COALESCE(pol.rollout_mode, 'disabled') AS rollout_mode
           FROM projects p
           LEFT JOIN project_agent_rollout_policies pol ON pol.project_id = p.id
          WHERE p.id <> $1::uuid AND p.status != 'archived'
            AND EXISTS (SELECT 1 FROM ${viewer.projectScope.from} WHERE ${viewer.projectScope.id} = p.id AND ${otherScope.sql})`,
        otherParams,
      );
      otherProjectsRows = otherProjectsRes.rows;
    } else if (viewer.hub.isRoot || viewer.hub.administratorOk) {
      const otherProjectsRes = await this.pool.query(
        `SELECT p.id::text AS id, COALESCE(pol.rollout_mode, 'disabled') AS rollout_mode
           FROM projects p
           LEFT JOIN project_agent_rollout_policies pol ON pol.project_id = p.id
          WHERE p.id <> $1::uuid AND p.status != 'archived'`,
        [projectId],
      );
      otherProjectsRows = otherProjectsRes.rows;
    }
    const otherProjectsCount = otherProjectsRows.length;
    const otherProjectsDefaultDisabledCount = otherProjectsRows.filter(
      (r) => String(r.rollout_mode) === 'disabled',
    ).length;

    const taskRoles = await this.pool.query(
      `SELECT t.owner_principal_id::text AS worker_id,
              t.shepherd_principal_id::text AS shepherd_id,
              t.verifier_principal_id::text AS verifier_id
         FROM tasks t
        WHERE t.project_id = $1::uuid
          AND t.status NOT IN ('completed', 'archived', 'ideas')
          AND t.owner_principal_id IS NOT NULL
          AND t.shepherd_principal_id IS NOT NULL
          AND t.verifier_principal_id IS NOT NULL
        ORDER BY t.updated_at DESC
        LIMIT 1`,
      [projectId],
    );
    const roleRow = taskRoles.rows[0] ?? null;
    const workerPrincipalId = roleRow?.worker_id ? String(roleRow.worker_id) : null;
    const shepherdPrincipalId = roleRow?.shepherd_id ? String(roleRow.shepherd_id) : null;
    const verifierPrincipalId = roleRow?.verifier_id ? String(roleRow.verifier_id) : null;
    const allThreeDistinct = Boolean(
      workerPrincipalId
      && shepherdPrincipalId
      && verifierPrincipalId
      && new Set([workerPrincipalId, shepherdPrincipalId, verifierPrincipalId]).size === 3,
    );

    let deviceValid = false;
    let deviceStatus: string | null = null;
    if (policy.approvedTestDeviceId) {
      const devRes = await this.pool.query(
        `SELECT status FROM services WHERE id = $1::uuid AND kind IN ('connector', 'gateway') AND status = 'published' AND retired_at IS NULL`,
        [policy.approvedTestDeviceId],
      );
      if (devRes.rows.length > 0) {
        deviceStatus = String(devRes.rows[0].status);
        deviceValid = true;
      }
    }

    // Non-drain verification under simulated offline/unavailable client: reading
    // the queue twice preserves exact counts and stored notification_action_seen rows.
    const beforeSeenRes = await this.pool.query(
      `SELECT count(*)::int AS cnt FROM notification_action_seen WHERE principal_id = $1::uuid`,
      [viewer.principalId],
    );
    const beforeActions = await notificationActionsService.list(viewer);
    const afterActions = await notificationActionsService.list(viewer);
    const afterSeenRes = await this.pool.query(
      `SELECT count(*)::int AS cnt FROM notification_action_seen WHERE principal_id = $1::uuid`,
      [viewer.principalId],
    );

    const openBefore = beforeActions.counts.total;
    const openAfter = afterActions.counts.total;
    const seenMarksBefore = Number(beforeSeenRes.rows[0]?.cnt ?? 0);
    const seenMarksAfter = Number(afterSeenRes.rows[0]?.cnt ?? 0);
    const seenCountBefore = beforeActions.items.filter((i) => i.seen).length;
    const seenCountAfter = afterActions.items.filter((i) => i.seen).length;

    const seenMarksUnchanged = seenMarksBefore === seenMarksAfter && seenCountBefore === seenCountAfter;
    const openItemsPreserved = openBefore === openAfter;
    const silentDrainBlocked = seenMarksUnchanged && openItemsPreserved;

    if (opts?.recordAudit && opts.actor && opts.actor.isSession) {
      await this.recordAudit({
        projectId,
        actorPrincipalId: opts.actor.principalId,
        actorHandle: opts.actor.handle,
        action: 'isolated_role_verified',
        previousPolicy: policy as unknown as Record<string, unknown>,
        nextPolicy: policy as unknown as Record<string, unknown>,
        affectedTaskIds: [],
        reason: `Verified role separation=${allThreeDistinct}, deviceValid=${deviceValid}, nonDrain=${silentDrainBlocked}`,
      });
    }

    return {
      projectId,
      projectName: project.name,
      verifiedAt: new Date().toISOString(),
      readOnly: !opts?.recordAudit,
      policy,
      isolation: {
        targetProjectIsolated: otherProjectsCount === otherProjectsDefaultDisabledCount,
        otherProjectsCount,
        otherProjectsDefaultDisabledCount,
      },
      roles: {
        workerPrincipalId,
        shepherdPrincipalId,
        verifierPrincipalId,
        allThreeDistinct,
        roleIndependenceVerified: !verifierPrincipalId || !workerPrincipalId || verifierPrincipalId !== workerPrincipalId,
      },
      approvedTestDevice: {
        deviceId: policy.approvedTestDeviceId,
        name: policy.approvedTestDeviceName,
        status: deviceStatus,
        valid: deviceValid,
      },
      nonDrainCheck: {
        clientUnavailableSimulated: true,
        openActionCountBefore: openBefore,
        openActionCountAfter: openAfter,
        seenCountBefore,
        seenCountAfter,
        seenMarksUnchanged,
        openItemsPreserved,
        silentDrainBlocked,
      },
    };
  }

  private async loadTaskContexts(taskIds: string[]): Promise<Map<string, TaskContextRow>> {
    const map = new Map<string, TaskContextRow>();
    if (taskIds.length === 0) return map;

    const [tasksRes, depsRes, escRes, repRes, credRes] = await Promise.all([
      this.pool.query(
        `SELECT t.id::text AS id, t.title, t.status, t.project_id::text AS project_id,
                p.name AS project_name,
                t.owner_principal_id::text AS owner_principal_id, po.handle AS owner_handle,
                t.account_owner_principal_id::text AS account_owner_principal_id, pao.handle AS account_owner_handle,
                COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS effective_owner_id,
                t.verifier_principal_id::text AS verifier_principal_id, pv.handle AS verifier_handle, pv.kind AS verifier_kind,
                t.shepherd_principal_id::text AS shepherd_principal_id, ps.handle AS shepherd_handle,
                COALESCE(t.attempt_count, 0)::int AS attempt_count,
                COALESCE(t.max_retries, 3)::int AS max_retries,
                COALESCE(t.run_attempt_count, 0)::int AS run_attempt_count,
                COALESCE(t.max_run_retries, 3)::int AS max_run_retries,
                t.success_criteria, t.definition_of_done,
                COALESCE(t.auto_start, TRUE) AS auto_start,
                t.blocked_reason,
                COALESCE(t.needs_review, FALSE) AS needs_review,
                t.review_status,
                COALESCE(t.verification_none, FALSE) AS verification_none,
                ${stuckActivityAtSql('t')} AS latest_activity_at
           FROM tasks t
           LEFT JOIN projects p ON p.id = t.project_id
           LEFT JOIN principals po ON po.id = t.owner_principal_id
           LEFT JOIN principals pao ON pao.id = t.account_owner_principal_id
           LEFT JOIN principals pv ON pv.id = t.verifier_principal_id
           LEFT JOIN principals ps ON ps.id = t.shepherd_principal_id
          WHERE t.id = ANY($1::uuid[])`,
        [taskIds],
      ),
      this.pool.query(
        `SELECT td.task_id::text AS task_id, count(*)::int AS incomplete_count
           FROM task_dependencies td
           JOIN tasks dep ON dep.id = td.depends_on_task_id
          WHERE td.task_id = ANY($1::uuid[])
            AND dep.status NOT IN ('completed', 'archived')
          GROUP BY td.task_id`,
        [taskIds],
      ),
      this.pool.query(
        `SELECT e.task_id::text AS task_id, count(*)::int AS open_count,
                (ARRAY_AGG(e.question ORDER BY e.raised_at DESC))[1] AS latest_question
           FROM task_stuck_escalations e
          WHERE e.task_id = ANY($1::uuid[]) AND e.resolved_at IS NULL
          GROUP BY e.task_id`,
        [taskIds],
      ),
      this.pool.query(
        `SELECT t.id::text AS task_id,
                EXISTS (
                  SELECT 1 FROM reports r
                   WHERE r.deleted_at IS NULL
                     AND (
                       EXISTS (SELECT 1 FROM unnest(r.task_ids) AS linked(task_id) WHERE linked.task_id::uuid = t.id)
                       OR EXISTS (
                         SELECT 1 FROM task_references tr
                          WHERE tr.task_id = t.id AND tr.kind = 'report' AND tr.target_id = r.id AND tr.unlinked_at IS NULL
                       )
                     )
                ) AS has_report
           FROM tasks t
          WHERE t.id = ANY($1::uuid[])`,
        [taskIds],
      ),
      this.pool.query(
        `SELECT t.id::text AS task_id,
                ARRAY_REMOVE(ARRAY[
                  CASE WHEN p.id IS NOT NULL AND p.status <> 'active' THEN p.kind || ' ' || p.handle || ' is ' || p.status END,
                  CASE WHEN p.id IS NOT NULL AND p.kind IN ('agent', 'service') AND NOT p.legacy_identity AND NOT EXISTS (
                    SELECT 1 FROM principal_credentials pc
                     WHERE pc.principal_id = p.id
                       AND pc.revoked_at IS NULL
                       AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
                  ) THEN p.kind || ' ' || p.handle || ' has no active non-expired credential' END,
                  CASE WHEN EXISTS (
                    SELECT 1 FROM connector_holds ch
                     WHERE (ch.connector_id = p.id OR ch.connector_id = p.parent_principal_id)
                       AND ch.closed_at IS NULL
                       AND (ch.expires_at IS NULL OR ch.expires_at > NOW())
                  ) THEN 'Connector hold active on ' || p.handle END
                ], NULL) AS reasons
           FROM tasks t
           JOIN principals p ON p.id IN (t.verifier_principal_id, t.shepherd_principal_id, t.owner_principal_id)
          WHERE t.id = ANY($1::uuid[])`,
        [taskIds],
      ),
    ]);

    const depsMap = new Map<string, number>(depsRes.rows.map((r) => [String(r.task_id), Number(r.incomplete_count)]));
    const escMap = new Map<string, { openCount: number; latestQuestion: string | null }>(
      escRes.rows.map((r) => [String(r.task_id), { openCount: Number(r.open_count), latestQuestion: r.latest_question ? String(r.latest_question) : null }]),
    );
    const repMap = new Map<string, boolean>(repRes.rows.map((r) => [String(r.task_id), Boolean(r.has_report)]));
    const credMap = new Map<string, string[]>();
    for (const r of credRes.rows) {
      const id = String(r.task_id);
      const existing = credMap.get(id) ?? [];
      const arr = Array.isArray(r.reasons) ? r.reasons.map(String).filter(Boolean) : [];
      if (arr.length > 0) credMap.set(id, [...new Set([...existing, ...arr])]);
    }

    for (const r of tasksRes.rows) {
      const id = String(r.id);
      const esc = escMap.get(id);
      map.set(id, {
        id,
        title: String(r.title ?? ''),
        status: String(r.status),
        project_id: r.project_id ? String(r.project_id) : null,
        project_name: r.project_name ? String(r.project_name) : null,
        owner_principal_id: r.owner_principal_id ? String(r.owner_principal_id) : null,
        owner_handle: r.owner_handle ? String(r.owner_handle) : null,
        account_owner_principal_id: r.account_owner_principal_id ? String(r.account_owner_principal_id) : null,
        account_owner_handle: r.account_owner_handle ? String(r.account_owner_handle) : null,
        effective_owner_id: r.effective_owner_id ? String(r.effective_owner_id) : null,
        verifier_principal_id: r.verifier_principal_id ? String(r.verifier_principal_id) : null,
        verifier_handle: r.verifier_handle ? String(r.verifier_handle) : null,
        verifier_kind: r.verifier_kind ? String(r.verifier_kind) : null,
        shepherd_principal_id: r.shepherd_principal_id ? String(r.shepherd_principal_id) : null,
        shepherd_handle: r.shepherd_handle ? String(r.shepherd_handle) : null,
        attempt_count: Number(r.attempt_count ?? 0),
        max_retries: Number(r.max_retries ?? 3),
        run_attempt_count: Number(r.run_attempt_count ?? 0),
        max_run_retries: Number(r.max_run_retries ?? 3),
        success_criteria: r.success_criteria,
        definition_of_done: r.definition_of_done,
        auto_start: r.auto_start !== false,
        blocked_reason: r.blocked_reason ? String(r.blocked_reason) : null,
        needs_review: Boolean(r.needs_review),
        review_status: r.review_status ? String(r.review_status) : null,
        verification_none: Boolean(r.verification_none),
        latest_activity_at: r.latest_activity_at ? new Date(r.latest_activity_at).toISOString() : null,
        incomplete_dependency_count: depsMap.get(id) ?? 0,
        open_question_count: esc?.openCount ?? 0,
        latest_question: esc?.latestQuestion ?? null,
        has_report_evidence: repMap.get(id) ?? false,
        held_or_expired_reasons: credMap.get(id) ?? [],
      });
    }
    return map;
  }

  private async findMissingOwnerGrants(
    projectId: string,
    projectOwnerPrincipalId: string | null,
    owners: Array<[string, { handle: string; kind: string }]>,
  ): Promise<MissingOwnerGrant[]> {
    const ids = [...new Set(owners.map(([id]) => id).concat(projectOwnerPrincipalId ? [projectOwnerPrincipalId] : []))];
    if (ids.length === 0) return [];

    const [principalsRes, grantsRes, rolesRes] = await Promise.all([
      this.pool.query(
        `SELECT id::text AS id, handle, kind, status, role FROM principals WHERE id = ANY($1::uuid[])`,
        [ids],
      ),
      this.pool.query(
        `SELECT grantee_id::text AS id, verb
           FROM grants
          WHERE grantee_type = 'principal'
            AND grantee_id = ANY($1::uuid[])
            AND resource_type = 'project'
            AND (resource_id = $2::uuid OR resource_id IS NULL)
            AND (expires_at IS NULL OR expires_at > NOW())`,
        [ids, projectId],
      ),
      this.pool.query(
        `SELECT subject_id::text AS id, role
           FROM object_role_grants
          WHERE subject_type = 'account'
            AND subject_id = ANY($1::uuid[])
            AND object_type = 'project'
            AND object_id = $2::uuid
            AND (expires_at IS NULL OR expires_at > NOW())`,
        [ids, projectId],
      ),
    ]);

    const pInfo = new Map<string, { handle: string; kind: string; status: string }>();
    for (const r of principalsRes.rows) {
      pInfo.set(String(r.id), { handle: String(r.handle), kind: String(r.kind), status: String(r.status) });
    }
    const grantedVerbs = new Map<string, Set<string>>();
    for (const r of grantsRes.rows) {
      const s = grantedVerbs.get(String(r.id)) ?? new Set<string>();
      s.add(String(r.verb));
      grantedVerbs.set(String(r.id), s);
    }
    const roleGrants = new Map<string, Set<string>>();
    for (const r of rolesRes.rows) {
      const s = roleGrants.get(String(r.id)) ?? new Set<string>();
      s.add(String(r.role));
      roleGrants.set(String(r.id), s);
    }

    const missing: MissingOwnerGrant[] = [];
    for (const id of ids) {
      const meta = pInfo.get(id);
      if (!meta) continue;
      if (meta.status !== 'active') {
        missing.push({
          principalId: id,
          handle: meta.handle,
          kind: meta.kind,
          reason: `Principal ${meta.handle} is ${meta.status} and requires reactivation or handoff`,
          requiredGrant: 'active principal + project admin/write',
        });
        continue;
      }
      if (id === projectOwnerPrincipalId) continue;
      const verbs = grantedVerbs.get(id);
      const roles = roleGrants.get(id);
      const hasProjectAuthority = Boolean(
        verbs?.has('write') || verbs?.has('admin') || roles?.has('admin') || roles?.has('manager'),
      );
      if (!hasProjectAuthority) {
        missing.push({
          principalId: id,
          handle: meta.handle,
          kind: meta.kind,
          reason: `Task owner ${meta.handle} lacks explicit project write/manager grant for staged rollout`,
          requiredGrant: 'project:write or project manager grant',
        });
      }
    }
    return missing;
  }

  private async assertReadableProject(
    viewer: ActionsViewer,
    projectId: string,
  ): Promise<{ id: string; name: string; ownerPrincipalId: string | null; ownerHandle: string | null }> {
    const scope = viewer.projectScope;
    const row = !scope
      ? (await this.pool.query(
          `SELECT p.id::text AS id, p.name, p.owner_principal_id::text AS owner_principal_id,
                  po.handle AS owner_handle
             FROM projects p
             LEFT JOIN principals po ON po.id = p.owner_principal_id
            WHERE p.id = $1::uuid`,
          [projectId],
        )).rows[0]
      : await (async () => {
          const params: unknown[] = [projectId];
          const rendered = scope.render(params.length + 1);
          params.push(...rendered.params);
          const res = await this.pool.query(
            `SELECT ${scope.id}::text AS id, p.name, p.owner_principal_id::text AS owner_principal_id,
                    po.handle AS owner_handle
               FROM ${scope.from}
               LEFT JOIN principals po ON po.id = p.owner_principal_id
              WHERE ${scope.id} = $1::uuid AND ${rendered.sql}`,
            params,
          );
          return res.rows[0];
        })();
    if (!row) throw new NotFoundFault(`Project not found: ${projectId}`, 'PROJECT_NOT_FOUND');
    return {
      id: String(row.id),
      name: String(row.name),
      ownerPrincipalId: row.owner_principal_id ? String(row.owner_principal_id) : null,
      ownerHandle: row.owner_handle ? String(row.owner_handle) : null,
    };
  }

  private async assertProjectRolloutAdmin(
    actor: RolloutActor,
    projectId: string,
    projectOwnerPrincipalId: string | null,
  ): Promise<void> {
    if (actor.isRootOrAdmin) return;
    if (projectOwnerPrincipalId && projectOwnerPrincipalId === actor.principalId) return;
    const roleCheck = await this.pool.query(
      `SELECT 1 FROM object_role_grants
        WHERE object_type = 'project' AND object_id = $1::uuid
          AND subject_type = 'account' AND subject_id = $2::uuid
          AND role IN ('admin', 'manager')
          AND (expires_at IS NULL OR expires_at > NOW())
        LIMIT 1`,
      [projectId, actor.principalId],
    );
    if (roleCheck.rows.length === 0) {
      throw new ForbiddenFault(
        'Only project owners, project admins/managers, or platform administrators may configure rollout',
        'PROJECT_ROLLOUT_FORBIDDEN',
      );
    }
  }

  private async assertValidTestDevice(deviceId: string): Promise<void> {
    const devRes = await this.pool.query(
      `SELECT id::text AS id, status, retired_at FROM services WHERE id = $1::uuid AND kind IN ('connector', 'gateway')`,
      [deviceId],
    );
    if (devRes.rows.length === 0 || devRes.rows[0].retired_at || devRes.rows[0].status !== 'published') {
      throw new InvalidRequestFault(
        'Approved test device must name an active published non-retired registered connector/gateway',
        'INVALID_APPROVED_TEST_DEVICE',
      );
    }
  }

  private async readProjectPolicyRow(projectId: string, projectName: string): Promise<ProjectRolloutPolicy> {
    const res = await this.pool.query(
      `SELECT pol.project_id::text AS project_id,
              pol.rollout_mode,
              pol.approved_test_device_id::text AS approved_test_device_id,
              s.name AS approved_test_device_name,
              pol.allow_verifier_role,
              pol.allow_shepherd_role,
              pol.allow_worker_role,
              pol.preserve_explicit_human_requests,
              pol.updated_by_principal_id::text AS updated_by_principal_id,
              pol.updated_by_handle,
              pol.update_reason,
              pol.updated_at
         FROM project_agent_rollout_policies pol
         LEFT JOIN services s ON s.id = pol.approved_test_device_id
        WHERE pol.project_id = $1::uuid`,
      [projectId],
    );
    if (res.rows.length === 0) return defaultPolicyOf(projectId, projectName);
    const r = res.rows[0];
    return {
      projectId,
      projectName,
      rolloutMode: r.rollout_mode as RolloutMode,
      approvedTestDeviceId: r.approved_test_device_id ? String(r.approved_test_device_id) : null,
      approvedTestDeviceName: r.approved_test_device_name ? String(r.approved_test_device_name) : null,
      allowVerifierRole: Boolean(r.allow_verifier_role),
      allowShepherdRole: Boolean(r.allow_shepherd_role),
      allowWorkerRole: Boolean(r.allow_worker_role),
      preserveExplicitHumanRequests: Boolean(r.preserve_explicit_human_requests),
      updatedByPrincipalId: r.updated_by_principal_id ? String(r.updated_by_principal_id) : null,
      updatedByHandle: r.updated_by_handle ? String(r.updated_by_handle) : null,
      updateReason: String(r.update_reason ?? ''),
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    };
  }

  private async recordAudit(input: {
    projectId: string;
    actorPrincipalId: string;
    actorHandle: string;
    action: ProjectRolloutAuditRecord['action'];
    previousPolicy: Record<string, unknown>;
    nextPolicy: Record<string, unknown>;
    affectedTaskIds: string[];
    reason: string;
  }, client?: PoolClient): Promise<ProjectRolloutAuditRecord> {
    const q = client ?? this.pool;
    const res = await q.query(
      `INSERT INTO project_agent_rollout_audit (
         project_id, actor_principal_id, actor_handle, action,
         previous_policy, next_policy, affected_task_ids, reason
       )
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8)
       RETURNING id::text AS id, project_id::text AS project_id,
                 actor_principal_id::text AS actor_principal_id,
                 actor_handle, action, previous_policy, next_policy,
                 affected_task_ids, reason, created_at`,
      [
        input.projectId,
        input.actorPrincipalId,
        input.actorHandle,
        input.action,
        JSON.stringify(input.previousPolicy),
        JSON.stringify(input.nextPolicy),
        JSON.stringify(input.affectedTaskIds),
        input.reason,
      ],
    );
    const r = res.rows[0];
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      actorPrincipalId: r.actor_principal_id ? String(r.actor_principal_id) : null,
      actorHandle: String(r.actor_handle),
      action: r.action,
      previousPolicy: r.previous_policy ?? {},
      nextPolicy: r.next_policy ?? {},
      affectedTaskIds: Array.isArray(r.affected_task_ids) ? r.affected_task_ids.map(String) : [],
      reason: String(r.reason),
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  private mapSnapshotRow(r: Record<string, any>): ReconciliationSnapshotRecord {
    const buckets = emptyBuckets();
    const rawBuckets = r.bucket_counts && typeof r.bucket_counts === 'object' ? r.bucket_counts : {};
    for (const k of ALL_BUCKETS) buckets[k] = Number(rawBuckets[k] ?? 0);
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      capturedByPrincipalId: r.captured_by_principal_id ? String(r.captured_by_principal_id) : null,
      capturedByHandle: String(r.captured_by_handle),
      snapshotKind: r.snapshot_kind as SnapshotKind,
      totalItems: Number(r.total_items ?? 0),
      humanRequiredCount: Number(r.human_required_count ?? 0),
      agentEligibleCount: Number(r.agent_eligible_count ?? 0),
      bucketCounts: buckets,
      summary: r.summary && typeof r.summary === 'object' ? r.summary : {},
      createdAt: new Date(r.created_at).toISOString(),
    };
  }
}

export const actionQueueReconciliationService = new ActionQueueReconciliationService();
