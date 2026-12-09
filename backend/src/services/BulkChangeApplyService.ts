import type { PoolClient } from 'pg';
import { auditService, type AuditActor } from './AuditService';
import { auditChainFor } from '../utils/auditChain';
import { authorizationRepository } from './AuthorizationRepository';
import { type AuthorizationActor } from './AuthorizationService';
import { feedEventService, type FeedEventInput } from './FeedEventService';
import { sessionIdleMs } from './LoginSessionService';
import { taskManagerDB } from './TaskManagerDB';
import { taskAccessService } from './TaskAccessService';
import { phaseService } from './PhaseService';
import { taskAccountOwnershipService } from './TaskAccountOwnershipService';
import { shepherdAcknowledgeService } from './ShepherdAcknowledgeService';
import { verifierChainGuardIds } from './VerificationModes';
import { canonicalize } from '../utils/jcs';
import { isStoredLoginSessionKind, ROLE_ACT_ISSUER_ROLES } from '../utils/administratorSession';
import { scopesForRole } from '../utils/identityScopes';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { liveStewardRows } from '../utils/liveStewardCondition';
import { S5_DECIDER_ACTION } from '../utils/changeTargets';
import type { ChangeDeciderStanding, ChangeRequestService } from './ChangeRequestService';
import type { BulkTargetType } from './BulkChangeRequestService';

const STANDING_ORDER: readonly ChangeDeciderStanding[] = ['root', 'administrator', 'owner', 'group-owner', 'group-manager'];

function lower(v: string): string {
  return v.toLowerCase();
}

function crs(): ChangeRequestService {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (require('./ChangeRequestService') as typeof import('./ChangeRequestService')).changeRequestService;
}

export interface BulkDeciderContext {
  deciderPrincipalId: string;
  decidedStanding: ChangeDeciderStanding;
  authMethod: 'session' | 'cli_session';
  sessionId: string | null;
  sessionRole: string | null;
  stepUpTokenId: string;
  stepUpMethod: string;
  handle: string;
  selfCases: string[];
}

export interface BulkPendingItemRow {
  ordinal: number;
  objectType: 'task' | 'phase';
  objectId: string;
  ownerIds: string[];
  beforeState: Record<string, unknown>;
}

export interface BulkChunkResult {
  applied: number;
  skipped: number;
  failed: number;
}

export class BulkDeciderHaltedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BulkDeciderHaltedError';
    this.code = code;
  }
}

class BulkItemDriftedError extends Error {
  readonly detailCode: string;
  constructor(detailCode: string, message: string) {
    super(message);
    this.name = 'BulkItemDriftedError';
    this.detailCode = detailCode;
  }
}

class BulkItemFailedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BulkItemFailedError';
    this.code = code;
  }
}

export class BulkChangeApplyService {
  /**
   * (C2) Live Per-Chunk Decider Verification Gate:
   * - Decider principal still active, human, non-legacy, parentless.
   * - Stored login session (`session` | `cli_session`) active in `auth_sessions`
   *   (without calling `touch()`, preserving the idle-session rule §6.4).
   * - Consumed interactive `approval.decide` step-up token matches.
   * - Live role & standing >= `decidedStanding`.
   * - Decider's own live authority on every object in the chunk.
   */
  async verifyDeciderAndComputeAuthorizedSet(
    client: PoolClient,
    ctx: BulkDeciderContext,
    approvalId: string,
    targetType: BulkTargetType,
    items: readonly BulkPendingItemRow[],
  ): Promise<{
    authActor: AuthorizationActor;
    liveRole: string;
    liveScopes: string[];
    authorizedObjectIds: Set<string>;
  }> {
    const pRes = await client.query(
      `SELECT id, kind, handle, role, status, legacy_identity, parent_principal_id
         FROM principals WHERE id = $1 FOR SHARE`,
      [ctx.deciderPrincipalId],
    );
    const p = pRes.rows[0];
    if (!p || p.kind !== 'human' || p.status !== 'active' || p.legacy_identity || p.parent_principal_id) {
      throw new BulkDeciderHaltedError('DECIDER_NO_LONGER_ADMITTED', 'Deciding principal is no longer an active human Account');
    }

    if (!isStoredLoginSessionKind(ctx.authMethod) || !ctx.sessionId) {
      throw new BulkDeciderHaltedError('DECIDER_SESSION_ENDED', 'Stored login session is missing or invalid');
    }
    const sessRes = await client.query(
      `SELECT id, role_snapshot
         FROM auth_sessions
        WHERE id = $1
          AND principal_id = $2
          AND revoked_at IS NULL
          AND expires_at > clock_timestamp()
          AND last_seen_at > clock_timestamp() - ($3::double precision * interval '1 millisecond')`,
      [ctx.sessionId, ctx.deciderPrincipalId, sessionIdleMs()],
    );
    if (sessRes.rows.length !== 1) {
      throw new BulkDeciderHaltedError('DECIDER_SESSION_ENDED', 'Decider login session was revoked, expired, or idled out');
    }
    const sessionRoleSnapshot = sessRes.rows[0].role_snapshot ? String(sessRes.rows[0].role_snapshot) : null;
    if ((sessionRoleSnapshot ?? '') !== (ctx.sessionRole ?? '')) {
      throw new BulkDeciderHaltedError('DECIDER_STANDING_LOWERED', 'Decider session role snapshot changed since decide');
    }

    const tokRes = await client.query(
      `SELECT 1 FROM step_up_tokens
        WHERE id::text = $1 AND principal_id = $2 AND action = 'approval.decide' AND target_id = $3
          AND provenance = 'interactive' AND consumed_at IS NOT NULL`,
      [ctx.stepUpTokenId, ctx.deciderPrincipalId, approvalId],
    );
    if (tokRes.rows.length !== 1) {
      throw new BulkDeciderHaltedError('DECIDER_NO_LONGER_ADMITTED', 'Consumed interactive approval.decide step-up token not found');
    }

    const liveRole = resolveActorRole({
      handle: String(p.handle),
      principalRole: p.role ? String(p.role) : null,
      sessionRole: sessionRoleSnapshot,
    });
    const liveScopes = scopesForRole(liveRole) as string[];
    const authActor: AuthorizationActor = {
      principalId: String(p.id),
      handle: String(p.handle),
      role: liveRole,
      scopes: liveScopes,
      authenticated: true,
      delegation: null,
    };

    if (ctx.decidedStanding === 'root') {
      if (!liveScopes.includes('root')) {
        throw new BulkDeciderHaltedError('DECIDER_STANDING_LOWERED', 'Decider no longer holds root standing');
      }
    } else if (ctx.decidedStanding === 'administrator') {
      if (!ROLE_ACT_ISSUER_ROLES.includes(liveRole)) {
        throw new BulkDeciderHaltedError('DECIDER_STANDING_LOWERED', 'Decider no longer holds administrator standing');
      }
    }

    const objectType: 'task' | 'phase' = targetType === 'phase.access' ? 'phase' : 'task';
    const action = S5_DECIDER_ACTION[targetType] ?? 'admin';
    const objectIds = items.map((it) => it.objectId);
    const authorizedObjectIds = objectIds.length > 0
      ? await authorizationRepository.authorizedIds(authActor, objectType, objectIds, action, client)
      : new Set<string>();

    // For owner-tier deciders (owner / group-owner), verify live owner standing hasn't been demoted.
    if (ctx.decidedStanding === 'owner' || ctx.decidedStanding === 'group-owner') {
      const requiredRank = STANDING_ORDER.indexOf(ctx.decidedStanding);
      const owned = objectIds.length > 0
        ? await crs().ownedObjects(authActor, objectIds.map((id) => ({ objectId: `${objectType}:${id}` })))
        : [];
      const ownedSet = new Set(owned.map((oid) => oid.slice(`${objectType}:`.length)));

      // Check direct vs group-owner standing across chunk items
      const allOwnerIds = [...new Set(items.flatMap((it) => it.ownerIds.map(lower)))];
      const liveStewards = new Map<string, { role: string }>();
      if (allOwnerIds.length > 0) {
        const stewardRes = await client.query(
          liveStewardRows({ group: null, account: '$1::uuid', roles: "ARRAY['owner', 'manager']::text[]" }),
          [ctx.deciderPrincipalId],
        );
        for (const r of stewardRes.rows) {
          const gid = lower(String(r.group_id));
          if (allOwnerIds.includes(gid)) liveStewards.set(gid, { role: String(r.role) });
        }
      }

      for (const it of items) {
        if (!authorizedObjectIds.has(lower(it.objectId)) || !ownedSet.has(lower(it.objectId))) {
          authorizedObjectIds.delete(lower(it.objectId));
          continue;
        }
        const owners = it.ownerIds.map(lower);
        let itemStanding: ChangeDeciderStanding | null = null;
        if (owners.includes(lower(ctx.deciderPrincipalId))) {
          itemStanding = 'owner';
        } else {
          for (const oid of owners) {
            const steward = liveStewards.get(oid);
            if (steward?.role === 'owner') {
              itemStanding = 'group-owner';
              break;
            }
            if (steward?.role === 'manager' && !itemStanding) {
              itemStanding = 'group-manager';
            }
          }
        }
        const rank = itemStanding ? STANDING_ORDER.indexOf(itemStanding) : 999;
        if (rank > requiredRank) {
          throw new BulkDeciderHaltedError('DECIDER_STANDING_LOWERED',
            `Decider live standing (${itemStanding ?? 'none'}) dropped below decide standing (${ctx.decidedStanding})`);
        }
      }
    }

    return { authActor, liveRole, liveScopes, authorizedObjectIds };
  }

  /**
   * Execute a chunk (or sync <= 100 batch) inside the caller's open transaction.
   * Acquires target locks in ascending UUID order, checks (C2), executes each item
   * inside `SAVEPOINT bulk_item` with (C1) verification and `deferFeedEvents`,
   * then emits all collected feed events in one `emitBatch` before return/COMMIT.
   */
  async applyChunkInTransaction(
    client: PoolClient,
    params: {
      approvalId: string;
      requesterPrincipalId: string;
      reason: string;
      targetType: BulkTargetType;
      approved: Record<string, unknown>;
      items: readonly BulkPendingItemRow[];
      deciderCtx: BulkDeciderContext;
      bulkRunId?: string;
      skipDeciderSessionQuery?: boolean;
      syncAuthActor?: AuthorizationActor;
    },
    actor: AuditActor,
  ): Promise<BulkChunkResult> {
    const { approvalId, requesterPrincipalId, reason, targetType, approved, items, deciderCtx, bulkRunId } = params;
    if (items.length === 0) return { applied: 0, skipped: 0, failed: 0 };

    const objectType: 'task' | 'phase' = targetType === 'phase.access' ? 'phase' : 'task';
    const uniqueIds = [...new Set(items.map((it) => lower(it.objectId)))].sort();

    // Topological lock order: lock all target rows in ascending UUID order first.
    if (objectType === 'task') {
      if (targetType === 'task.account_owner') {
        await client.query(
          `SELECT p.id FROM projects p
            WHERE p.id IN (SELECT DISTINCT project_id FROM tasks WHERE id = ANY($1::uuid[]) AND project_id IS NOT NULL)
            ORDER BY p.id ASC FOR SHARE`,
          [uniqueIds],
        );
      }
      await client.query(`SELECT id FROM tasks WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`, [uniqueIds]);
    } else {
      await client.query(`SELECT id FROM phases WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`, [uniqueIds]);
    }

    let authActor: AuthorizationActor;
    let authorizedObjectIds: Set<string>;
    let liveRole = '';
    let liveScopes: string[] = [];

    if (params.skipDeciderSessionQuery && params.syncAuthActor) {
      authActor = params.syncAuthActor;
      liveRole = authActor.role ?? '';
      liveScopes = [...(authActor.scopes ?? [])];
      const action = S5_DECIDER_ACTION[targetType] ?? 'admin';
      authorizedObjectIds = await authorizationRepository.authorizedIds(authActor, objectType, uniqueIds, action, client);
    } else {
      const verified = await this.verifyDeciderAndComputeAuthorizedSet(client, deciderCtx, approvalId, targetType, items);
      authActor = verified.authActor;
      authorizedObjectIds = verified.authorizedObjectIds;
      liveRole = verified.liveRole;
      liveScopes = verified.liveScopes;
    }

    const service = crs();
    const requesterChain = await auditChainFor(client, requesterPrincipalId);
    const chunkFeedEvents: FeedEventInput[] = [];
    const stepUp = { tokenId: deciderCtx.stepUpTokenId, method: deciderCtx.stepUpMethod };
    const evidence = {
      tokenId: deciderCtx.stepUpTokenId,
      method: deciderCtx.stepUpMethod,
      approvalId,
      deciderPrincipalId: deciderCtx.deciderPrincipalId,
      ...(bulkRunId ? { bulkRunId } : {}),
    };
    const transferStanding = {
      authMethod: deciderCtx.authMethod,
      handle: deciderCtx.handle,
      principalId: deciderCtx.deciderPrincipalId,
      principalRole: liveRole,
      sessionRole: deciderCtx.sessionRole,
      scopes: liveScopes,
      stepUpToken: '',
      decisionEvidence: evidence,
    };
    const taskActor = {
      principalId: deciderCtx.deciderPrincipalId,
      handle: deciderCtx.handle,
      authMethod: deciderCtx.authMethod as AuditActor['authMethod'],
      credentialId: null,
      sessionId: deciderCtx.sessionId,
      authorization: authActor,
    };
    const fullReason = `change request ${approvalId}: ${reason}`;

    let applied = 0;
    let skipped = 0;
    let failed = 0;

    for (const item of items) {
      const targetId = lower(item.objectId);
      const itemEvents: FeedEventInput[] = [];
      const ledger: Record<string, unknown> = {
        approvalId,
        kind: 'change',
        targetType,
        deciderStanding: deciderCtx.decidedStanding,
        stepUp,
        requesterChain,
        bulkItemOrdinal: item.ordinal,
        ...(bulkRunId ? { bulkRunId } : {}),
        ...(deciderCtx.selfCases.length > 0 ? { selfApproved: true, selfCases: deciderCtx.selfCases } : {}),
      };

      await client.query('SAVEPOINT bulk_item');
      try {
        if (!authorizedObjectIds.has(targetId)) {
          throw new BulkItemFailedError('DECIDER_OBJECT_AUTHORITY_LOST',
            `Decider lacks live ${S5_DECIDER_ACTION[targetType] ?? 'admin'} authority on ${objectType} ${targetId}`);
        }

        // (C1) Per-item under-lock verification: existence, liveness, owner_ids, before_state, dynamic guards.
        const statusRow = (await client.query(
          `SELECT status FROM ${objectType === 'task' ? 'tasks' : 'phases'} WHERE id = $1`,
          [targetId],
        )).rows[0];
        if (!statusRow) {
          throw new BulkItemDriftedError('TARGET_NOT_FOUND', `${objectType} ${targetId} no longer exists`);
        }
        const liveStatus = String(statusRow.status);
        if (liveStatus === 'archived') {
          throw new BulkItemDriftedError(`${objectType.toUpperCase()}_ARCHIVED`, `${objectType} ${targetId} was archived after filing`);
        }
        if (targetType === 'task.roles' && liveStatus === 'completed') {
          throw new BulkItemDriftedError('TASK_COMPLETED', `Task ${targetId} completed after filing`);
        }

        const located = await (service as any).locateObjects(client, [{ type: objectType, id: targetId }]);
        const liveOwnerIds = [...(located.objects[0]?.ownerIds ?? [])].map((id: string) => lower(id)).sort();
        const frozenOwnerIds = [...item.ownerIds].map((id) => lower(id)).sort();
        if (canonicalize(liveOwnerIds) !== canonicalize(frozenOwnerIds)) {
          throw new BulkItemDriftedError('OWNER_IDS_CHANGED', `owner_ids mutated after filing on ${objectType} ${targetId}`);
        }

        const liveState = await service.objectState(client, targetType, targetId, true);
        if (!liveState || canonicalize(liveState) !== canonicalize(item.beforeState)) {
          throw new BulkItemDriftedError('BEFORE_STATE_CHANGED', `before_state mutated after filing on ${objectType} ${targetId}`);
        }

        if (targetType === 'task.roles') {
          const problem = await service.taskRoleProblem(client, targetId, approved);
          if (problem) {
            throw new BulkItemDriftedError(problem.code, problem.message);
          }
          if (typeof approved.verifierPrincipalId === 'string') {
            const guarded = await verifierChainGuardIds(client, targetId);
            if (guarded.has(lower(approved.verifierPrincipalId))) {
              throw new BulkItemDriftedError('VERIFIER_IN_GUARD_CHAIN',
                `Verifier ${approved.verifierPrincipalId} entered G(Task) after filing`);
            }
          }
          await shepherdAcknowledgeService.enforceByTaskId(client, targetId, taskActor, {
            act: 'change_request_apply', category: 'work', recordOnly: true,
            deferFeedEvents: itemEvents, extraMetadata: { targetType, approvalId },
          });
          if (approved.verificationNone !== undefined) {
            await taskManagerDB.setTaskVerificationNoneWithin(
              client, targetId, Boolean(approved.verificationNone), taskActor, ledger, itemEvents,
            );
          } else {
            const assignments: { shepherdPrincipalId?: string | null; verifierPrincipalId?: string | null } = {};
            if (approved.shepherdPrincipalId !== undefined) assignments.shepherdPrincipalId = approved.shepherdPrincipalId === null ? null : String(approved.shepherdPrincipalId);
            if (approved.verifierPrincipalId !== undefined) {
              assignments.verifierPrincipalId = approved.verifierPrincipalId === null ? null : String(approved.verifierPrincipalId);
            }
            const transaction = { client, actor: taskActor, source: 'ordinary', afterCommit: () => undefined } as unknown as Parameters<typeof taskManagerDB.assignTaskRoles>[3];
            const outcome = await taskManagerDB.assignTaskRoles(
              targetId, assignments, actor, transaction, authActor, undefined, ledger, itemEvents,
            );
            if (outcome === 'not_found') throw new BulkItemDriftedError('TARGET_NOT_FOUND', 'Task no longer exists');
            if (outcome === 'self_review') throw new BulkItemDriftedError('CLAIMANT_VERIFIER_CONFLICT', 'Assignee and Verifier conflict');
            if (outcome !== 'updated') throw new BulkItemFailedError('TASK_ROLE_ASSIGNMENT_UNAVAILABLE', 'Task role assignment failed');
          }
        } else if (targetType === 'task.access') {
          await shepherdAcknowledgeService.enforceByTaskId(client, targetId, taskActor, {
            act: 'change_request_apply', category: 'work', recordOnly: true,
            deferFeedEvents: itemEvents, extraMetadata: { targetType, approvalId },
          });
          await taskAccessService.setRestrictedAccess(targetId, {
            restricted: Boolean(approved.restricted),
            reason: fullReason.slice(0, 1000),
            actorPrincipalId: deciderCtx.deciderPrincipalId,
            actorHandle: deciderCtx.handle,
          }, client, itemEvents);
          await auditService.record({
            action: 'task.access.set',
            actor,
            resourceType: 'task',
            resourceId: targetId,
            metadata: { ...ledger, before: { restricted: Boolean(item.beforeState.restricted) }, after: { restricted: Boolean(approved.restricted) } },
          }, client);
        } else if (targetType === 'phase.access') {
          const rev = (await client.query('SELECT revision FROM phases WHERE id = $1', [targetId])).rows[0]?.revision;
          await phaseService.setRestrictedAccess(targetId, {
            restricted: Boolean(approved.restricted),
            reason: fullReason.slice(0, 1000),
            actorPrincipalId: deciderCtx.deciderPrincipalId,
            actorHandle: deciderCtx.handle,
            revision: String(rev ?? ''),
          }, client, itemEvents);
          await auditService.record({
            action: 'phase.access.set',
            actor,
            resourceType: 'phase',
            resourceId: targetId,
            metadata: { ...ledger, before: { restricted: Boolean(item.beforeState.restricted) }, after: { restricted: Boolean(approved.restricted) } },
          }, client);
        } else if (targetType === 'task.account_owner') {
          await shepherdAcknowledgeService.enforceByTaskId(client, targetId, taskActor, {
            act: 'change_request_apply', category: 'work', recordOnly: true,
            deferFeedEvents: itemEvents, extraMetadata: { targetType, approvalId },
          });
          const now = (await client.query(
            `SELECT COALESCE(t.account_owner_principal_id, p.owner_principal_id) AS owner, t.updated_at::text AS owner_revision
               FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
            [targetId],
          )).rows[0];
          const res = await taskAccountOwnershipService.changeWithin(client, targetId, {
            accountOwnerPrincipalId: String(approved.accountOwnerPrincipalId),
            expectedAccountOwnerPrincipalId: now?.owner ? String(now.owner) : null,
            expectedUpdatedAt: String(now?.owner_revision ?? ''),
            reason: fullReason.slice(0, 2000),
          }, taskActor, transferStanding as any, ledger, itemEvents);
          if (!res.changed) {
            throw new BulkItemDriftedError('BEFORE_STATE_CHANGED', 'Account owner already matches target');
          }
        }

        await client.query('RELEASE SAVEPOINT bulk_item');
        chunkFeedEvents.push(...itemEvents);
        await client.query(
          `UPDATE approval_bulk_items
              SET apply_status = 'applied', applied_at = NOW()
            WHERE approval_id = $1 AND ordinal = $2`,
          [approvalId, item.ordinal],
        );
        applied += 1;
      } catch (err: any) {
        await client.query('ROLLBACK TO SAVEPOINT bulk_item');
        if (err instanceof BulkItemDriftedError) {
          await client.query(
            `UPDATE approval_bulk_items
                SET apply_status = 'skipped_drifted',
                    error_code = 'TARGET_CHANGED',
                    error_detail = $3,
                    applied_at = NOW()
              WHERE approval_id = $1 AND ordinal = $2`,
            [approvalId, item.ordinal, err.detailCode.slice(0, 200)],
          );
          skipped += 1;
        } else {
          const code = typeof err?.code === 'string' && err.code.length > 0 ? err.code : 'BULK_ITEM_APPLY_FAILED';
          const detail = typeof err?.message === 'string' ? err.message.slice(0, 400) : 'Bulk item apply failed';
          await client.query(
            `UPDATE approval_bulk_items
                SET apply_status = 'failed',
                    error_code = $3,
                    error_detail = $4,
                    applied_at = NOW()
              WHERE approval_id = $1 AND ordinal = $2`,
            [approvalId, item.ordinal, code.slice(0, 100), detail],
          );
          failed += 1;
        }
      }
    }

    await feedEventService.emitBatch(client, chunkFeedEvents);
    return { applied, skipped, failed };
  }
}

export const bulkChangeApplyService = new BulkChangeApplyService();
