import { authenticatedFetch } from '../../utils/auth';
import type { ActionKind } from './notifications';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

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

export const BUCKET_LABELS: Record<ReconciliationBucket, string> = {
  needs_routing: 'Needs Routing',
  active_review: 'Active Review',
  open_human_question: 'Open Human Question',
  expired_authority: 'Expired Authority / Hold',
  dependency_wait: 'Dependency Wait',
  real_retries: 'Real Retries',
  unclassified_idle: 'Unclassified Idle',
};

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
  object: { type: 'task' | 'approval' | 'skill' | 'service'; id: string; title: string | null };
  project: { id: string; name: string | null } | null;
  href: string;
  taskState: {
    status: string;
    ownerPrincipalId: string | null;
    ownerHandle: string | null;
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
  deltaVsBaseline: { totalDelta: number; unseenDelta: number };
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
  owners: Array<{
    ownerPrincipalId: string | null;
    ownerHandle: string;
    totalTasks: number;
    agentEligibleCount: number;
    humanPreservedCount: number;
    tasks: Array<{
      taskId: string;
      title: string;
      status: string;
      actionKey: string | null;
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
    }>;
  }>;
  missingOwnerGrants: Array<{
    principalId: string;
    handle: string;
    kind: string;
    reason: string;
    requiredGrant: string;
  }>;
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

export interface ReconciliationSnapshotRecord {
  id: string;
  projectId: string | null;
  capturedByHandle: string;
  snapshotKind: string;
  totalItems: number;
  humanRequiredCount: number;
  agentEligibleCount: number;
  createdAt: string;
}

async function readJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const message = data?.message || data?.error?.message || data?.error || `Request failed (${res.status})`;
    throw new Error(String(message));
  }
  return data as T;
}

export async function fetchReconciliation(projectId?: string | null, signal?: AbortSignal): Promise<ReconciliationSummary> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const data = await readJson<{ reconciliation: ReconciliationSummary }>(
    await authenticatedFetch(`${API_BASE_URL}/notifications/actions/reconcile${qs}`, { signal }),
  );
  return data.reconciliation;
}

export async function fetchReconciliationSnapshots(projectId?: string | null): Promise<ReconciliationSnapshotRecord[]> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const data = await readJson<{ snapshots: ReconciliationSnapshotRecord[] }>(
    await authenticatedFetch(`${API_BASE_URL}/notifications/actions/reconcile/snapshots${qs}`),
  );
  return data.snapshots;
}

export async function captureReconciliationSnapshot(projectId?: string | null): Promise<ReconciliationSnapshotRecord> {
  const data = await readJson<{ snapshot: ReconciliationSnapshotRecord }>(
    await authenticatedFetch(`${API_BASE_URL}/notifications/actions/reconcile/snapshots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: projectId || null, snapshotKind: 'reconciliation' }),
    }),
  );
  return data.snapshot;
}

export async function fetchProjectRolloutPreview(projectId: string): Promise<RolloutPreviewResult> {
  const data = await readJson<{ preview: RolloutPreviewResult }>(
    await authenticatedFetch(`${API_BASE_URL}/notifications/actions/reconcile/projects/${encodeURIComponent(projectId)}/preview`),
  );
  return data.preview;
}

export async function verifyProjectIsolation(projectId: string): Promise<IsolationVerificationResult> {
  const data = await readJson<{ verification: IsolationVerificationResult }>(
    await authenticatedFetch(`${API_BASE_URL}/notifications/actions/reconcile/projects/${encodeURIComponent(projectId)}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordAudit: false }),
    }),
  );
  return data.verification;
}

export async function updateProjectRolloutPolicy(
  projectId: string,
  payload: {
    rolloutMode: RolloutMode;
    approvedTestDeviceId?: string | null;
    allowVerifierRole?: boolean;
    allowShepherdRole?: boolean;
    allowWorkerRole?: boolean;
    preserveExplicitHumanRequests?: boolean;
    reason: string;
  },
): Promise<{ policy: ProjectRolloutPolicy }> {
  return readJson<{ policy: ProjectRolloutPolicy }>(
    await authenticatedFetch(`${API_BASE_URL}/notifications/actions/reconcile/projects/${encodeURIComponent(projectId)}/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
}

export async function rollbackProjectRolloutPolicy(projectId: string, reason: string): Promise<{ policy: ProjectRolloutPolicy }> {
  return readJson<{ policy: ProjectRolloutPolicy }>(
    await authenticatedFetch(`${API_BASE_URL}/notifications/actions/reconcile/projects/${encodeURIComponent(projectId)}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    }),
  );
}
