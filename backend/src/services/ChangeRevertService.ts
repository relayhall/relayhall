import { delegableScopes, scopesForRole } from '../utils/identityScopes';
// ChangeRevertService.ts — how a change request's authority ENDS (the universal
// change request, design ratified by owner ruling E325, section 7.4; card
// 9ce0b0b0, train T2 slice S6).
//
// Three acts, each the protective direction only: nothing here ever adds a
// row, a member, a scope or a role.
//
//   1. THE DATE REVERT (`sweepChangeReverts`, section 7.4 row "standing with
//      expiry"): an approved change whose revert date (`revert_at`, stamped at
//      decide from the approved expiry) has passed is reverted by the
//      protective executor of its target, one transaction per request, and
//      stamped `reverted_at` with an `approval.reverted {path: 'revert'}` event.
//      The targets built so far that carry a date: grant.rows (its rows are
//      deleted with a `system` grant.revoke, or handed over to the assignment
//      vehicle that links them, as clause 12a's reaper does), knowledge.compartment
//      (the rows the decision wrote, and only those, are removed) and
//      knowledge.shared_writer (its row leaves as the writer list's own expiry
//      removes one). A credential.issue carries its credential's expiry, which
//      ends the credential by itself; it is task-bound only (row 1), never
//      reverted here.
//   2. EXPIRED APPROVAL-MADE GRANT ROWS ARE DELETED (section 7.4: "expired
//      approval-made grant rows are deleted by this sweep", which resolves
//      AZ-A10 clause 7 against the substrate, section 12 Q33): every `grants`
//      row that names an approval (`approval_id`, of any kind) and whose expiry
//      has passed is deleted with a `system` grant.revoke audit row naming the
//      approval, the kind and the expiry. A row with no approval, or one that
//      has not expired, is never touched.
//   3. THE TASK-BOUND CLASS AT A TERMINAL (`reapTaskBoundChanges`, section 7.4
//      row "task-bound"; called by utils/accessRequestTerminal inside the
//      terminal writer's own transaction): an approved grant.rows change filed
//      with a related task or phase is reverted with path 'terminal'; a
//      collected credential.issue has its credential revoked; an approved one
//      not yet collected lapses.
//
// IDEMPOTENT AND CONCURRENCY-SAFE. The sweep selects due rows, then takes each
// one FOR UPDATE SKIP LOCKED and re-reads the whole due predicate on the locked
// row, so two sweeps (two processes, section 14 R6) and a terminal writer never
// revert one request twice: the second finds it locked or already stamped. The
// stamp is written `WHERE reverted_at IS NULL`, and the trigger of migration 158
// lets it be written once. The grant pass takes its rows FOR UPDATE SKIP LOCKED
// with the expiry predicate re-checked on the locked rows. A failure rolls back
// that one request and the next tick retries it.
import { revertGroupRow } from './GroupChangeTargets';
import { revertPluginCapability } from './PluginChangeTargets';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { principalService } from './PrincipalService';
import { knowledgeSharedWriterService } from './KnowledgeSharedWriterService';
import { revokeApprovalGrantRow } from '../utils/accessRequestTerminal';
import { logCaughtWarning } from '../utils/secretSafeLog';
import { roleRank } from './ChangeLifetime';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** The actor every sweep act is recorded under. */
export const CHANGE_SYSTEM_ACTOR: AuditActor = { handle: 'system', authMethod: 'system' };

/** The built targets whose authority ends at a date (section 7.4, standing with expiry; identity.role with until-date). */
export const CHANGE_DATE_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];

/** The targets a change decided "until this task ends" is reverted for at the task's terminal (section 7.4 row 1). */
export const CHANGE_TASK_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];

/** The lifetime the decision chose (applied_effect.lifetime), or null. */
function decidedChoice(row: any): string | null {
  const effect = parseJsonValue(row.applied_effect);
  const lifetime = effect && typeof effect === 'object' ? (effect as Record<string, any>).lifetime : null;
  return lifetime && typeof lifetime.choice === 'string' ? lifetime.choice : null;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try { return JSON.parse(value); } catch { return null; }
}

/** The lapse/revert reasons this service records. */
export const CHANGE_REVERT_DUE = 'REVERT_DUE';
export const APPROVAL_GRANT_EXPIRED = 'GRANT_EXPIRED';

const SWEEP_BATCH = 200;
const GRANT_BATCH = 500;
const MAX_GRANT_BATCHES = 10;

/** The due predicate of the date revert, on an approvals row aliased `a`. */
const DATE_REVERT_DUE = `a.kind = 'change' AND a.status = 'approved' AND a.applied_at IS NOT NULL
  AND a.reverted_at IS NULL AND a.revert_at IS NOT NULL AND a.revert_at <= NOW()
  AND a.target_type = ANY($1::text[])`;

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value as T;
};

interface RevertContext {
  path: 'revert' | 'terminal';
  reason: string;
  where: Record<string, unknown>;
}

interface Reverted {
  effect: Record<string, unknown>;
  afterCommit?: () => void;
  /** Drops a changed principal from the read caches (the terminal path, inside another writer's transaction). */
  invalidate?: () => void;
}

export class ChangeRevertService {
  /**
   * THE SWEEP (section 7.4), every 60 seconds beside the authority-edit revert
   * sweep: first every DUE date revert, one transaction each, then every
   * expired approval-made grant row. Returns what it did.
   */
  async sweepChangeReverts(actor: AuditActor = CHANGE_SYSTEM_ACTOR): Promise<{ reverted: string[]; expiredGrantIds: string[] }> {
    const reverted: string[] = [];
    const due = await pool.query(
      `SELECT a.id FROM approvals a WHERE ${DATE_REVERT_DUE} ORDER BY a.revert_at, a.id LIMIT ${SWEEP_BATCH}`,
      [CHANGE_DATE_REVERT_TARGETS]);
    for (const { id } of due.rows) {
      const client = await pool.connect();
      let done: Reverted | null = null;
      try {
        await client.query('BEGIN');
        const row = (await client.query(
          `SELECT a.* FROM approvals a WHERE a.id = $2 AND ${DATE_REVERT_DUE} FOR UPDATE SKIP LOCKED`,
          [CHANGE_DATE_REVERT_TARGETS, id])).rows[0];
        if (!row) { await client.query('ROLLBACK'); continue; }
        done = await this.revertOne(client, row, { path: 'revert', reason: CHANGE_REVERT_DUE, where: {} }, actor);
        await client.query('COMMIT');
      } catch (e) {
        done = null;
        await client.query('ROLLBACK').catch(() => undefined);
        logCaughtWarning('[ChangeRevertService] change revert failed for one approval', e);
      } finally {
        client.release();
      }
      if (done) {
        reverted.push(String(id));
        done.afterCommit?.();
      }
    }
    const expiredGrantIds = await this.deleteExpiredApprovalGrants(actor);
    return { reverted, expiredGrantIds };
  }

  /**
   * Every grant row an approval made whose expiry has passed, deleted with a
   * `system` grant.revoke (or handed over to the assignment vehicle that links
   * it, the clause 12a rule). One transaction per batch, ordered oldest-expired
   * first (`ORDER BY g.expires_at, g.id`) and bounded per tick (`MAX_GRANT_BATCHES`)
   * so large backlogs drain FIFO without random-UUID starvation or stalling the
   * 60s sweeper tick. The predicate is re-read on the locked rows, so a row
   * re-dated or removed meanwhile is left.
   */
  async deleteExpiredApprovalGrants(actor: AuditActor = CHANGE_SYSTEM_ACTOR): Promise<string[]> {
    const deleted: string[] = [];
    const client = await pool.connect();
    try {
      for (let batch = 0; batch < MAX_GRANT_BATCHES; batch += 1) {
        await client.query('BEGIN');
        // ONE predicate, read on the rows it locks: a row another writer holds is
        // skipped for the next tick, and a row re-dated or removed before the lock
        // is no longer matched.
        const locked = await client.query(
          `SELECT g.id, g.grantee_type, g.grantee_id, g.resource_type, g.resource_id, g.verb, g.origin, g.expires_at,
                  g.approval_id, a.kind AS approval_kind
             FROM grants g LEFT JOIN approvals a ON a.id = g.approval_id
          WHERE g.approval_id IS NOT NULL AND g.expires_at IS NOT NULL AND g.expires_at <= NOW()
            ORDER BY g.expires_at, g.id LIMIT ${GRANT_BATCH} FOR UPDATE OF g SKIP LOCKED`);
        const batchDeleted: string[] = [];
        for (const grant of locked.rows) {
          const outcome = await revokeApprovalGrantRow(client, grant, actor, {
            approvalId: String(grant.approval_id), kind: String(grant.approval_kind ?? 'unknown'), reason: APPROVAL_GRANT_EXPIRED,
            where: { expiredAt: new Date(grant.expires_at).toISOString() },
          });
          if (outcome.revokedGrantId) batchDeleted.push(outcome.revokedGrantId);
        }
        await client.query('COMMIT');
        deleted.push(...batchDeleted);
        if (locked.rows.length < GRANT_BATCH) break;
      }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      logCaughtWarning('[ChangeRevertService] expired approval-grant deletion failed', e);
      return deleted;
    } finally {
      client.release();
    }
    return deleted;
  }

  /**
   * THE TASK-BOUND CLASS AT A TERMINAL (section 7.4 row 1; section 12 Q11 (a):
   * clause 12a's by-kind rule for a grant or credential filed with a related
   * task or phase). `approvalIds` are the change rows the terminal writer has
   * already locked FOR UPDATE in `client`'s transaction.
   */
  async reapTaskBoundChanges(client: Queryable, approvalIds: string[], context: { reason: string; where: Record<string, unknown> }, actor: AuditActor):
    Promise<{ approvalIds: string[]; revokedGrantIds: string[]; handedOverGrantIds: string[]; revokedCredentialIds: string[]; lapsedApprovalIds: string[] }> {
    const out = { approvalIds: [] as string[], revokedGrantIds: [] as string[], handedOverGrantIds: [] as string[],
      revokedCredentialIds: [] as string[], lapsedApprovalIds: [] as string[] };
    if (approvalIds.length === 0) return out;
    const rows = await client.query(
      `SELECT * FROM approvals WHERE id = ANY($1::uuid[]) AND kind = 'change' ORDER BY id`, [approvalIds]);
    for (const row of rows.rows) {
      const approvalId = String(row.id);
      const targetType = String(row.target_type);
      // grant.rows is task-bound by its kind (clause 12a); any other change by
      // the decider's choice of until-task (section 12 Q11 (a)).
      const taskBound = targetType === 'grant.rows'
        || (decidedChoice(row) === 'until-task' && CHANGE_TASK_REVERT_TARGETS.includes(targetType));
      if (taskBound && row.status === 'approved' && row.applied_at && !row.reverted_at) {
        const done = await this.revertOne(client, row, { path: 'terminal', reason: context.reason, where: context.where }, actor);
        // A role restored inside the terminal writer's transaction is dropped
        // from the read caches at once (the writer commits; nothing runs after it here).
        done.invalidate?.();
        out.approvalIds.push(approvalId);
        out.revokedGrantIds.push(...((done.effect.revokedGrantIds as string[] | undefined) ?? []));
        out.handedOverGrantIds.push(...((done.effect.handedOverGrantIds as Array<{ grantId: string }> | undefined) ?? []).map((entry) => entry.grantId));
        continue;
      }
      if (targetType !== 'credential.issue') continue;
      const effect = parseJson<Record<string, unknown>>(row.applied_effect, {});
      if (row.status === 'collected' && typeof effect.credentialId === 'string') {
        const issuedId = String(effect.credentialId);
        const revokedIssued = await principalService.revokeCredentialById(issuedId, context.reason, actor, client as PoolClient);
        if (!revokedIssued) continue;
        const metadata = { kind: 'change', targetType, reason: context.reason, ...context.where, revokedCredentialIds: [issuedId] };
        await this.writeEvent(client, approvalId, 'approval.revoked', actor, metadata);
        await auditService.record({ action: 'approval.revoke', actor, resourceType: 'approval', resourceId: approvalId, metadata }, client as any);
        out.approvalIds.push(approvalId);
        out.revokedCredentialIds.push(issuedId);
        continue;
      }
      if (row.status === 'approved' && !row.applied_at) {
        const lapsed = await client.query(
          `UPDATE approvals SET status = 'lapsed', lapse_reason = $2, updated_at = NOW()
            WHERE id = $1 AND status = 'approved' AND applied_at IS NULL RETURNING id`, [approvalId, context.reason]);
        if (lapsed.rows.length === 0) continue;
        const metadata = { kind: 'change', targetType, reason: context.reason, ...context.where };
        await this.writeEvent(client, approvalId, 'approval.lapsed', actor, metadata);
        await auditService.record({ action: 'approval.lapse', actor, resourceType: 'approval', resourceId: approvalId, metadata }, client as any);
        out.approvalIds.push(approvalId);
        out.lapsedApprovalIds.push(approvalId);
      }
    }
    return out;
  }

  /**
   * Revert ONE approved, applied, unreverted change on its locked row through
   * the protective executor of its target, then stamp it once. Throws for a
   * target this service does not revert (nothing is written).
   */
  private async revertOne(client: Queryable, row: any, context: RevertContext, actor: AuditActor): Promise<Reverted> {
    const approvalId = String(row.id);
    const targetType = String(row.target_type);
    const ledger = { approvalId, kind: 'change', targetType, path: context.path, reason: context.reason, ...context.where };
    let done: Reverted;
    if (targetType === 'grant.rows') {
      const rows = await client.query(
        `SELECT id, grantee_type, grantee_id, resource_type, resource_id, verb, origin
           FROM grants WHERE approval_id = $1 ORDER BY id FOR UPDATE`, [approvalId]);
      const revokedGrantIds: string[] = [];
      const handedOverGrantIds: Array<{ grantId: string; taskIds: string[] }> = [];
      for (const grant of rows.rows) {
        const outcome = await revokeApprovalGrantRow(client, grant, actor, {
          approvalId, kind: 'change', reason: context.reason, where: { path: context.path, ...context.where },
        });
        if (outcome.handedOver) handedOverGrantIds.push(outcome.handedOver);
        else if (outcome.revokedGrantId) revokedGrantIds.push(outcome.revokedGrantId);
      }
      done = { effect: { revokedGrantIds, handedOverGrantIds } };
    } else if (targetType === 'knowledge.compartment') {
      const removed = await client.query(
        `DELETE FROM knowledge_compartment_grants WHERE approval_id = $1
         RETURNING id, source_id, project_id, subject_type, subject_id, operation`, [approvalId]);
      const rowIds = removed.rows.map((entry) => String(entry.id)).sort();
      const sourceId = removed.rows[0]?.source_id ?? parseJson<Record<string, unknown>>(row.applied_effect, {}).sourceId ?? null;
      if (removed.rows.length > 0) {
        await auditService.record({
          action: 'knowledge.compartment.revoke', actor, resourceType: 'knowledge_source', resourceId: sourceId ? String(sourceId) : null,
          metadata: {
            ...ledger, rowIds, projectIds: removed.rows.map((entry) => String(entry.project_id)).sort(),
            subject: { type: String(removed.rows[0].subject_type), id: String(removed.rows[0].subject_id) },
            operation: String(removed.rows[0].operation),
          },
        }, client as any);
      }
      done = { effect: { removedCompartmentRowIds: rowIds } };
    } else if (targetType === 'knowledge.shared_writer') {
      const result = await knowledgeSharedWriterService.removeApprovedWithin(client, approvalId);
      done = { effect: { removedWriterAccountIds: result.removed }, afterCommit: result.notify };
    } else if (targetType === 'identity.role') {
      done = await this.revertRole(client, row, ledger, actor);
    } else if (targetType === 'group.member' || targetType === 'group.steward' || targetType === 'profile.assignment') {
      // Slice S7: the row this decision added, if it is still that row.
      done = await revertGroupRow(client as PoolClient, targetType, String(row.target_id),
        (parseJsonValue(row.applied_effect) ?? {}) as Record<string, any>, ledger, actor);
    } else if (targetType === 'plugin.capability') {
      // Slice S8: the row this decision wrote, if it is still that row.
      done = await revertPluginCapability(client, approvalId, (parseJsonValue(row.applied_effect) ?? {}) as Record<string, any>);
    } else {
      throw new Error(`a ${targetType} change is not reverted by this service`);
    }
    const stamped = await client.query(
      `UPDATE approvals SET reverted_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'approved' AND reverted_at IS NULL RETURNING id`, [approvalId]);
    if (stamped.rows.length === 0) throw new Error('the change was reverted by another writer');
    const metadata = { ...ledger, ...done.effect };
    await this.writeEvent(client, approvalId, 'approval.reverted', actor, metadata);
    await auditService.record({ action: 'approval.revert', actor, resourceType: 'approval', resourceId: approvalId, metadata }, client as any);
    return done;
  }

  /**
   * identity.role (section 7.4 row 2, A13 6(j): "removes only what its
   * widening added and is still present"): the PREVIOUS role is restored only
   * while the principal still holds the approved one. A role someone changed
   * since is left as it is and the revert records why; so is one that would
   * not narrow (a revert only narrows). The row is read FOR UPDATE.
   */
  private async revertRole(client: Queryable, row: any, ledger: Record<string, unknown>, actor: AuditActor): Promise<Reverted> {
    const effect = (parseJsonValue(row.applied_effect) ?? {}) as Record<string, any>;
    const spec = (parseJsonValue(row.change_spec) ?? {}) as Record<string, any>;
    const principalId = String(row.target_id);
    const approvedRole = spec.approved?.role ?? null;
    const previousRole = effect.previousRole ?? null;
    const current = (await client.query('SELECT id, role FROM principals WHERE id = $1 FOR UPDATE', [principalId])).rows[0];
    if (!current) return { effect: { roleRestored: false, outcome: 'principal-gone', principalId } };
    if ((current.role ?? null) !== approvedRole) {
      return { effect: { roleRestored: false, outcome: 'role-changed-since', principalId, approvedRole, currentRole: current.role ?? null } };
    }
    if (roleRank(previousRole) >= roleRank(approvedRole)) {
      return { effect: { roleRestored: false, outcome: 'not-a-widening', principalId, approvedRole, previousRole } };
    }
    const updated = await principalService.updatePrincipal(principalId, { role: previousRole as string }, client as PoolClient);
    await auditService.record({
      action: 'principal.role.changed', actor, resourceType: 'principal', resourceId: principalId,
      metadata: {
        ...ledger, targetHandle: updated?.handle ?? null, before: approvedRole, after: previousRole, issuerRole: 'system',
        seam: 'change request revert',
        scopeSource: 'account-role',
        beforeDerivedScopes: delegableScopes(scopesForRole(approvedRole)),
        afterDerivedScopes: delegableScopes(scopesForRole(previousRole)),
      },
    }, client as any);
    return {
      effect: { roleRestored: true, outcome: 'restored', principalId, approvedRole, restoredRole: previousRole },
      afterCommit: () => { if (updated) principalService.cachePrincipal(updated); },
      invalidate: () => principalService.invalidatePrincipals([principalId]),
    };
  }

  private async writeEvent(q: Queryable, approvalId: string, action: string, actor: AuditActor, metadata: Record<string, unknown>): Promise<void> {
    await q.query(
      `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [approvalId, action, actor.principalId ?? null, actor.handle || 'system', JSON.stringify(metadata)]);
  }
}

export const changeRevertService = new ChangeRevertService();
