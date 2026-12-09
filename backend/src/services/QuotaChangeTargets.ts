/**
 * QuotaChangeTargets.ts — the `principal.quota` target of the universal change
 * request (F7-QUOTA design v1.1 sections 4 and 9 Q2; slice S2; card 5908f92c;
 * migration 232).
 *
 * A Connector or an Agent never sets a limit (variance V-F7Q-1: no override
 * write on MCP or for a bearer). It FILES this request on the existing doors
 * (POST /delegation/access-requests, MCP relayhall_access_request; or a
 * person's session door), naming ONE principal by targetId — itself, or any
 * principal of its own chain-root Account's subtree — with the change
 * `{ quota, limit, expiresAt? }` and no grantee. A principal the filer's
 * Account does not hold answers 404 TARGET_NOT_FOUND, exactly as an absent one.
 *
 * Filing counts against the request quota itself, with no exemption (design 9
 * Q2): a principal already at its request quota is refused 429 like any other
 * filing, and a person raises its limit.
 *
 * DECIDED by an administrator only (design 4, C1): root or an administrator
 * login session, on /approvals with the decision's step-up. Anyone else — the
 * filer's own non-administrator Account included — is refused 403
 * QUOTA_RAISE_NEEDS_ADMINISTRATOR (ChangeRequestService.changeDeciderArm). The
 * apply re-checks the deployment bounds and writes through `applyOverride`,
 * the direct act's own write.
 */
import { pool } from '../db/connection';
import { ApprovalError } from './ApprovalService';
import { defineChangeTarget } from '../utils/changeTargets';
import type { AuditActor } from './AuditService';
import { quotaResolver } from './QuotaResolver';
import {
  QuotaOverrideError, admissibleExpiry, admissibleLimit, admissibleQuota, applyOverride, limitSnapshot,
} from './QuotaOverrideService';

export const PRINCIPAL_QUOTA_TARGET = 'principal.quota' as const;
export const QUOTA_RAISE_NEEDS_ADMINISTRATOR = 'QUOTA_RAISE_NEEDS_ADMINISTRATOR';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (value: string): string => value.toLowerCase();

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function refuse(status: number, code: string, message: string, subject: Subject, rule: string, detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message, { kind: 'change', clause: 'F7-QUOTA design v1.1 section 4', subject, rule, ...detail });
}

function asRefusal(e: unknown, subject: Subject): unknown {
  if (e instanceof QuotaOverrideError) return refuse(e.status, e.code, e.message, subject, 'the quota override door admits the change', e.detail);
  return e;
}

/** The principal named, when it lies in the filer's chain-root Account subtree; else the same 404 as an absent one. */
async function targetInAccount(accountId: string, targetId: unknown): Promise<{ id: string; handle: string; kind: string }> {
  const notFound = () => refuse(404, 'TARGET_NOT_FOUND', 'targetId resolves to no principal available to you', 'target',
    'a principal.quota change names a principal of your own Account');
  if (typeof targetId !== 'string' || !UUID.test(targetId)) throw notFound();
  const row = (await pool.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_principal_id, 0 AS depth FROM principals WHERE id = $1::uuid
       UNION ALL
       SELECT p.id, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent_principal_id WHERE up.depth < 8
     )
     SELECT t.id::text AS id, t.handle, t.kind, t.status FROM principals t
      WHERE t.id = $1::uuid AND t.kind <> 'group'
        AND EXISTS (SELECT 1 FROM up WHERE up.id = $2::uuid AND up.parent_principal_id IS NULL)`, [targetId, accountId])).rows[0];
  if (!row) throw notFound();
  if (row.status !== 'active') {
    throw refuse(409, 'TARGET_NOT_ACTIVE', `the principal is ${String(row.status)}: a limit is asked for an active principal`, 'target',
      'the principal is active');
  }
  return { id: lower(String(row.id)), handle: String(row.handle), kind: String(row.kind) };
}

/** The spec: exactly { quota, limit, expiresAt? }; the bounds are the direct act's. */
function admissibleSpec(change: Record<string, unknown>, subject: Subject): { quota: ReturnType<typeof admissibleQuota>; limit: number; expiresAt: string | null } {
  const extra = Object.keys(change).filter((key) => !['quota', 'limit', 'expiresAt'].includes(key)).sort();
  if (extra.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${PRINCIPAL_QUOTA_TARGET} change carries quota, limit and expiresAt only (got ${extra.join(', ')})`,
      subject, `the ${PRINCIPAL_QUOTA_TARGET} spec is { quota, limit, expiresAt? }`);
  }
  try {
    const quota = admissibleQuota(change.quota);
    const limit = admissibleLimit(quota, change.limit);
    const expiresAt = admissibleExpiry(change.expiresAt);
    return { quota, limit, expiresAt };
  } catch (e) {
    throw asRefusal(e, subject);
  }
}

async function resolveQuota({ input, change, ctx }: { input: any; change: Record<string, unknown>; ctx: any }) {
  const spec = admissibleSpec(change, 'requester');
  const target = await targetInAccount(String(ctx.accountId), input.targetId);
  const current = (await quotaResolver.limits(target.id))[spec.quota];
  return {
    targetType: PRINCIPAL_QUOTA_TARGET, targetId: target.id, targetObjects: null, grantee: null,
    before: { quota: spec.quota, ...limitSnapshot(current) },
    requested: { quota: spec.quota, limit: spec.limit, expiresAt: spec.expiresAt },
    // One open request per principal and quota (the per-requester pending key).
    objects: [{ objectId: `${target.id}:${spec.quota}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `${PRINCIPAL_QUOTA_TARGET} ${spec.quota} = ${spec.limit} for ${target.handle}`,
    facts: { principalId: target.id, handle: target.handle, kind: target.kind, default: current.default, max: current.max },
  };
}

async function staleQuota(client: any, row: any): Promise<string | null> {
  const target = (await client.query('SELECT status FROM principals WHERE id = $1::uuid', [String(row.target_id)])).rows[0];
  if (!target) return 'the principal no longer exists';
  if (target.status !== 'active') return `the principal is ${String(target.status)}`;
  return null;
}

async function applyQuota(client: any, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  const spec = admissibleSpec(approved, 'decider');
  await client.query('SELECT 1 FROM principals WHERE id = $1::uuid FOR UPDATE', [String(row.target_id)]);
  const outcome = await applyOverride(client, {
    principalId: String(row.target_id), quota: spec.quota, limit: spec.limit,
    reason: `approved request ${String(row.id)}: ${String(row.reason ?? '')}`, expiresAt: spec.expiresAt,
    setBy: String(input.deciderPrincipalId), source: 'manual', sourceRef: null, actor,
    evidence: { approvalId: String(row.id), standing: input.deciderStanding ?? null },
  });
  return {
    after: { quota: spec.quota, ...(outcome.limit as Record<string, unknown>) },
    effect: { principalId: String(row.target_id), quota: spec.quota, revision: outcome.revision },
    revertAt: null,
  };
}

defineChangeTarget({
  type: PRINCIPAL_QUOTA_TARGET, family: 'identity', actIds: ['Q1'], filerTier: 'user',
  decider: {
    tier: 'administrator',
    rule: 'Root, or an administrator signed in to the dashboard, with step-up. Neither the filer nor its own non-administrator Account decides it.',
  },
  storedSession: true, objectType: 'principal', fields: ['quota', 'limit', 'expiresAt', 'reason'], narrowableFields: [],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none' }, built: true,
  summary: "Change a Connector's or an Agent's limit",
  resolve: resolveQuota, stale: staleQuota, apply: applyQuota,
});
