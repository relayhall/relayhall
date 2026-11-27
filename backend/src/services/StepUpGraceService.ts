// StepUpGraceService.ts — what the step-up routes ask about approvals before a
// grace or batch token exists (card 0ea090b2; design W95 v1.4 sections 3.3 and
// 4.4; owner ruling E988).
//
// The auth routes sit on the public `/auth` mount, where the authentication
// middleware does not run, so the caller's standing is derived here from the
// stored session the route resolved, exactly as the middleware derives it
// (`resolveActorRole` → `scopesForRole`, and `administratorSessionOf` with the
// decide act). An approval the caller may not see is answered as a target that
// is not listed, never as "not found", so the mint is no existence oracle.
//
// Nothing here is the decision: `ApprovalService.decide` judges the class, the
// age and the digest again under the approval row lock (design section 3.4).
import { pool } from '../db/connection';
import { approvalService, ADMINISTRATOR_DECIDED_KINDS, type ApprovalKind } from './ApprovalService';
import { approvalDeciderStanding } from './ApprovalHubService';
import { credentialLifecycleService } from './CredentialLifecycleService';
import { administratorSessionOf, APPROVAL_DECIDE_ACT } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { scopesForRole } from '../utils/identityScopes';
import {
  APPROVAL_BATCH_FLAG, STEP_UP_GRACE_FLAG, approvalBatchOn, approvalClassOfRow, decisionDigestOfRow, stepUpGraceOn,
  type ApprovalClass, type BatchManifestItem,
} from '../utils/stepUpGrace';
import { auditService } from './AuditService';
import { logCaughtFailure } from '../utils/secretSafeLog';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StepUpCaller {
  principal: { id: string; handle: string; role?: string | null };
  sessionId: string | null;
  sessionRole?: string | null;
}

export interface GraceViewer {
  principalId: string;
  isRoot: boolean;
  administratorOk: boolean;
}

/** The caller's standing, derived from its stored session as the authentication middleware derives it. */
export function viewerOfCaller(caller: StepUpCaller): GraceViewer {
  const roleInput = { handle: caller.principal.handle, principalRole: caller.principal.role ?? null, sessionRole: caller.sessionRole ?? null };
  const isRoot = (scopesForRole(resolveActorRole(roleInput)) as readonly string[]).includes('root');
  const administrator = administratorSessionOf({
    authMethod: caller.sessionId ? 'session' : 'dashboard_jwt',
    handle: caller.principal.handle,
    principalRole: roleInput.principalRole,
    sessionRole: roleInput.sessionRole,
  }, resolveActorRole, APPROVAL_DECIDE_ACT);
  return { principalId: caller.principal.id, isRoot, administratorOk: administrator.ok };
}

/** The stored approval row this caller may see (the decide route's concealment), or null. */
async function visibleRow(viewer: GraceViewer, approvalId: string): Promise<Record<string, any> | null> {
  if (!UUID.test(approvalId)) return null;
  const found = await pool.query('SELECT * FROM approvals WHERE id = $1::uuid', [approvalId.toLowerCase()]);
  const row = found.rows[0];
  if (!row) return null;
  const kind = String(row.kind ?? 'agent-mint') as ApprovalKind;
  if (viewer.isRoot) return row;
  if (viewer.administratorOk && ADMINISTRATOR_DECIDED_KINDS.includes(kind)) return row;
  if (kind === 'change') {
    return (await approvalService.visibleTo({ principalId: viewer.principalId, isRoot: false, isAdministrator: viewer.administratorOk }, String(row.id)))
      ? row : null;
  }
  const requester = String(row.requester_principal_id);
  if (requester === viewer.principalId) return row;
  return (await credentialLifecycleService.isDescendant(viewer.principalId, requester)) ? row : null;
}

export type GraceJudgement =
  | { ok: true; row: Record<string, any> }
  | { ok: false; reason: 'target_not_listed' | 'filed_after_sign_in' | 'changed' };

/**
 * G5-G7 at mint: the approval is visible, pending, class L with its predicate,
 * filed before the anchor's sign-in (compared in SQL), and as she saw it.
 */
export async function judgeGraceTarget(viewer: GraceViewer, approvalId: string, anchorAuthenticatedAt: string, shownDigest: string): Promise<GraceJudgement> {
  const row = await visibleRow(viewer, approvalId);
  if (!row || row.status !== 'pending') return { ok: false, reason: 'target_not_listed' };
  if ((await approvalClassOfRow(pool, row)) !== 'L') return { ok: false, reason: 'target_not_listed' };
  const predates = await pool.query('SELECT $1::timestamptz < $2::timestamptz AS predates', [row.requested_at, anchorAuthenticatedAt]);
  if (predates.rows[0]?.predates !== true) return { ok: false, reason: 'filed_after_sign_in' };
  if (decisionDigestOfRow(row) !== shownDigest) return { ok: false, reason: 'changed' };
  return { ok: true, row };
}

export interface BatchItemRefusal {
  approvalId: string;
  reason: 'not_listed' | 'not_eligible' | 'not_decidable' | 'changed';
}

/**
 * Section 4.4 items 1-2: every manifest item is visible, pending, decidable by
 * this caller, class L or B (Q4 A) with its predicate, and unchanged since it
 * was shown. Returns the refusals; an empty list admits the whole batch.
 */
export async function judgeBatchManifest(viewer: GraceViewer, manifest: readonly BatchManifestItem[]): Promise<BatchItemRefusal[]> {
  const refusals: BatchItemRefusal[] = [];
  const live = await approvalService.deciderLive(viewer.principalId);
  for (const item of manifest) {
    const row = await visibleRow(viewer, item.approvalId);
    if (!row || row.status !== 'pending') {
      refusals.push({ approvalId: item.approvalId, reason: 'not_listed' });
      continue;
    }
    const cls: ApprovalClass = await approvalClassOfRow(pool, row);
    if (cls !== 'L' && cls !== 'B') {
      refusals.push({ approvalId: item.approvalId, reason: 'not_eligible' });
      continue;
    }
    const kind = String(row.kind ?? 'agent-mint');
    const standing = approvalDeciderStanding({ isRoot: viewer.isRoot, administratorOk: viewer.administratorOk }, kind,
      typeof row.target_type === 'string' ? row.target_type : null);
    // A grant is decided by root or an administrator session; a change by the
    // ordered predicate, which the decide transaction runs (a root-only target
    // is never eligible: the census keeps root-session targets out of B).
    if (!live || (kind !== 'change' && standing === null)) {
      refusals.push({ approvalId: item.approvalId, reason: 'not_decidable' });
      continue;
    }
    if (decisionDigestOfRow(row) !== item.decisionDigest) {
      refusals.push({ approvalId: item.approvalId, reason: 'changed' });
    }
  }
  return refusals;
}

/**
 * Design section 3.5: one `auth.step_up.switches` audit row at boot with both
 * switch values, so turning either on is visible in the ledger as well as in
 * the deployment environment. A failed write is logged and never stops a boot.
 */
export async function recordStepUpSwitchesAtBoot(): Promise<void> {
  try {
    await auditService.record({
      action: 'auth.step_up.switches',
      actor: { handle: 'system', authMethod: 'system' },
      resourceType: 'deployment',
      resourceId: null,
      metadata: {
        [STEP_UP_GRACE_FLAG]: stepUpGraceOn() ? 'on' : 'off',
        [APPROVAL_BATCH_FLAG]: approvalBatchOn() ? 'on' : 'off',
      },
    });
  } catch (e) {
    logCaughtFailure('[StepUpGrace] the boot audit of the step-up switches failed:', e);
  }
}
