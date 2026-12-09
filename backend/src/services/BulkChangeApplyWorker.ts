import crypto from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { auditChainFor } from '../utils/auditChain';
import { notificationEndpointService } from './NotificationEndpointService';
import { approvalDeepLinkPath } from './ApprovalService';
import { bulkChangeRequestsOn } from '../utils/featureFlags';
import { logCaughtWarning } from '../utils/secretSafeLog';
import {
  bulkChangeApplyService,
  BulkDeciderHaltedError,
  type BulkDeciderContext,
  type BulkPendingItemRow,
} from './BulkChangeApplyService';
import type { BulkTargetType } from './BulkChangeRequestService';

export const BULK_APPLY_CHUNK_SIZE = 100;
export const BULK_CHUNK_YIELD_MS = 50;
export const BULK_WORKER_CONCURRENCY = 1;
export const BULK_MAX_ACTIVE_RUNS_PER_ACCOUNT = 2;
export const BULK_WORKER_LEASE_SECONDS = 60;
export const BULK_CHUNK_STATEMENT_TIMEOUT_MS = 30_000;
export const BULK_MAX_RUN_ATTEMPTS = 5;

const RETRY_BACKOFF_SECONDS = [10, 30, 90, 270, 270];
const NON_RETRYABLE_DECIDER_CODES = new Set([
  'DECIDER_NO_LONGER_ADMITTED',
  'DECIDER_STANDING_LOWERED',
  'DECIDER_SESSION_ENDED',
]);

export interface ClaimedRunResult {
  admitted: boolean;
  reason?: 'NONE_AVAILABLE' | 'ACCOUNT_RUN_LIMIT_REACHED';
  runningCount?: number;
  run?: {
    id: string;
    approvalId: string;
    requesterAccountId: string;
    requesterPrincipalId: string;
    targetType: BulkTargetType;
    reason: string;
    approved: Record<string, unknown>;
    deciderContext: BulkDeciderContext;
    leaseId: string;
    totalItems: number;
    appliedCount: number;
    skippedCount: number;
    failedCount: number;
    attemptCount: number;
  };
}

export class BulkChangeApplyWorker {
  private timer: NodeJS.Timeout | null = null;
  private runningTick = false;

  constructor(private readonly pool: Pool = defaultPool) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (!bulkChangeRequestsOn() || this.runningTick) return;
    this.runningTick = true;
    try {
      let processed = 0;
      while (processed < 50) {
        const res = await this.processOneChunk();
        if (!res.worked) break;
        processed += 1;
        if (BULK_CHUNK_YIELD_MS > 0) {
          await new Promise((resolve) => setTimeout(resolve, BULK_CHUNK_YIELD_MS));
        }
      }
    } catch (err) {
      logCaughtWarning('[BulkChangeApplyWorker] tick failed:', err);
    } finally {
      this.runningTick = false;
    }
  }

  /**
   * Serialized per-Account admission check for a specific queued run (`E1083` #2).
   * Counts ONLY `status = 'running'` runs (never `'queued'`) under
   * `pg_advisory_xact_lock(hashtext('bulk_run_admit:' || requesterAccountId))`.
   */
  async admitQueuedRun(client: PoolClient, runId: string, leaseId: string = crypto.randomUUID()): Promise<ClaimedRunResult> {
    const runMeta = (await client.query(
      `SELECT r.id::text AS id, r.approval_id::text AS approval_id, r.requester_account_id::text AS requester_account_id,
              r.status, r.total_items, r.applied_count, r.skipped_count, r.failed_count, r.attempt_count,
              r.decider_context, a.requester_principal_id::text AS requester_principal_id,
              a.target_type, a.reason, a.change_spec
         FROM approval_bulk_runs r
         JOIN approvals a ON a.id = r.approval_id
        WHERE r.id = $1
        FOR UPDATE OF r`,
      [runId],
    )).rows[0];

    if (!runMeta || runMeta.status !== 'queued') {
      return { admitted: false, reason: 'NONE_AVAILABLE' };
    }

    const accountId = String(runMeta.requester_account_id);
    // Serialize admission decisions per requester Account.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('bulk_run_admit:' || $1))`, [accountId]);

    // Real per-Account admission query: count ONLY status = 'running' runs.
    const countRow = (await client.query(
      `SELECT COUNT(*)::int AS running_count
         FROM approval_bulk_runs
        WHERE requester_account_id = $1
          AND status = 'running'`,
      [accountId],
    )).rows[0];
    const runningCount = Number(countRow?.running_count ?? 0);

    if (runningCount >= BULK_MAX_ACTIVE_RUNS_PER_ACCOUNT) {
      return { admitted: false, reason: 'ACCOUNT_RUN_LIMIT_REACHED', runningCount };
    }

    await client.query(
      `UPDATE approval_bulk_runs
          SET status = 'running',
              worker_lease_id = $2,
              worker_lease_until = NOW() + ($3::int * interval '1 second'),
              started_at = COALESCE(started_at, NOW()),
              updated_at = NOW()
        WHERE id = $1`,
      [runId, leaseId, BULK_WORKER_LEASE_SECONDS],
    );

    const spec = typeof runMeta.change_spec === 'string' ? JSON.parse(runMeta.change_spec) : (runMeta.change_spec ?? {});
    const deciderContext = typeof runMeta.decider_context === 'string'
      ? JSON.parse(runMeta.decider_context)
      : runMeta.decider_context;

    return {
      admitted: true,
      runningCount: runningCount + 1,
      run: {
        id: String(runMeta.id),
        approvalId: String(runMeta.approval_id),
        requesterAccountId: accountId,
        requesterPrincipalId: String(runMeta.requester_principal_id),
        targetType: String(runMeta.target_type) as BulkTargetType,
        reason: String(runMeta.reason ?? ''),
        approved: (spec.approved ?? spec.requested ?? {}) as Record<string, unknown>,
        deciderContext,
        leaseId,
        totalItems: Number(runMeta.total_items),
        appliedCount: Number(runMeta.applied_count),
        skippedCount: Number(runMeta.skipped_count),
        failedCount: Number(runMeta.failed_count),
        attemptCount: Number(runMeta.attempt_count),
      },
    };
  }

  /**
   * Claim either an already-`'running'` run ready for its next chunk (or with an expired lease)
   * OR a `'queued'` run whose requester Account currently has `< 2` `'running'` runs.
   */
  async claimNextRunOrChunk(client: PoolClient): Promise<ClaimedRunResult> {
    const leaseId = crypto.randomUUID();
    // 1. Prefer an existing 'running' run whose lease expired or is free for next chunk.
    const runningCandidate = (await client.query(
      `SELECT r.id::text AS id, r.approval_id::text AS approval_id, r.requester_account_id::text AS requester_account_id,
              r.total_items, r.applied_count, r.skipped_count, r.failed_count, r.attempt_count,
              r.decider_context, a.requester_principal_id::text AS requester_principal_id,
              a.target_type, a.reason, a.change_spec
         FROM approval_bulk_runs r
         JOIN approvals a ON a.id = r.approval_id
        WHERE r.status = 'running'
          AND r.next_attempt_at <= NOW()
          AND (r.worker_lease_until IS NULL OR r.worker_lease_until <= NOW())
        ORDER BY r.next_attempt_at ASC, r.created_at ASC
        LIMIT 1
        FOR UPDATE OF r SKIP LOCKED`,
    )).rows[0];

    if (runningCandidate) {
      await client.query(
        `UPDATE approval_bulk_runs
            SET worker_lease_id = $2,
                worker_lease_until = NOW() + ($3::int * interval '1 second'),
                updated_at = NOW()
          WHERE id = $1`,
        [runningCandidate.id, leaseId, BULK_WORKER_LEASE_SECONDS],
      );
      const spec = typeof runningCandidate.change_spec === 'string'
        ? JSON.parse(runningCandidate.change_spec)
        : (runningCandidate.change_spec ?? {});
      const deciderContext = typeof runningCandidate.decider_context === 'string'
        ? JSON.parse(runningCandidate.decider_context)
        : runningCandidate.decider_context;
      return {
        admitted: true,
        run: {
          id: String(runningCandidate.id),
          approvalId: String(runningCandidate.approval_id),
          requesterAccountId: String(runningCandidate.requester_account_id),
          requesterPrincipalId: String(runningCandidate.requester_principal_id),
          targetType: String(runningCandidate.target_type) as BulkTargetType,
          reason: String(runningCandidate.reason ?? ''),
          approved: (spec.approved ?? spec.requested ?? {}) as Record<string, unknown>,
          deciderContext,
          leaseId,
          totalItems: Number(runningCandidate.total_items),
          appliedCount: Number(runningCandidate.applied_count),
          skippedCount: Number(runningCandidate.skipped_count),
          failedCount: Number(runningCandidate.failed_count),
          attemptCount: Number(runningCandidate.attempt_count),
        },
      };
    }

    // 2. Otherwise pick a 'queued' run whose account is below the limit of 2 running runs.
    const queuedCandidate = (await client.query(
      `SELECT r.id::text AS id
         FROM approval_bulk_runs r
        WHERE r.status = 'queued'
          AND r.next_attempt_at <= NOW()
          AND (
            SELECT COUNT(*)::int FROM approval_bulk_runs r2
             WHERE r2.requester_account_id = r.requester_account_id AND r2.status = 'running'
          ) < $1
        ORDER BY r.next_attempt_at ASC, r.created_at ASC
        LIMIT 1
        FOR UPDATE OF r SKIP LOCKED`,
      [BULK_MAX_ACTIVE_RUNS_PER_ACCOUNT],
    )).rows[0];

    if (!queuedCandidate) {
      return { admitted: false, reason: 'NONE_AVAILABLE' };
    }

    return this.admitQueuedRun(client, String(queuedCandidate.id), leaseId);
  }

  /**
   * Execute one 100-item chunk of the next claimable run.
   * Exposed for deterministic integration testing as well as background ticks.
   */
  async processOneChunk(): Promise<{ worked: boolean; runId?: string; status?: string }> {
    const claimClient = await this.pool.connect();
    let claimed: ClaimedRunResult;
    try {
      await claimClient.query('BEGIN');
      claimed = await this.claimNextRunOrChunk(claimClient);
      await claimClient.query('COMMIT');
    } catch (e) {
      await claimClient.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      claimClient.release();
    }

    if (!claimed.admitted || !claimed.run) {
      return { worked: false };
    }
    const run = claimed.run;
    const deciderActor: AuditActor = {
      principalId: run.deciderContext.deciderPrincipalId,
      handle: run.deciderContext.handle,
      authMethod: run.deciderContext.authMethod,
      credentialId: null,
    };

    const chunkClient = await this.pool.connect();
    let postCommitNotice: (() => void) | null = null;
    let finalRunStatus = 'running';

    try {
      await chunkClient.query('BEGIN');
      await chunkClient.query(`SET LOCAL statement_timeout = '${BULK_CHUNK_STATEMENT_TIMEOUT_MS}'`);

      // Confirm lease is still ours and renew it.
      const leaseCheck = await chunkClient.query(
        `UPDATE approval_bulk_runs
            SET worker_lease_until = NOW() + ($3::int * interval '1 second'),
                updated_at = NOW()
          WHERE id = $1 AND worker_lease_id = $2 AND status = 'running'
          RETURNING applied_count, skipped_count, failed_count`,
        [run.id, run.leaseId, BULK_WORKER_LEASE_SECONDS],
      );
      if (leaseCheck.rows.length !== 1) {
        await chunkClient.query('ROLLBACK');
        return { worked: false };
      }

      const itemsRes = await chunkClient.query(
        `SELECT ordinal, object_type, object_id::text AS object_id, owner_ids, before_state
           FROM approval_bulk_items
          WHERE approval_id = $1
            AND apply_status = 'pending'
            AND filing_eligibility = 'actionable'
          ORDER BY ordinal ASC
          LIMIT $2
          FOR UPDATE`,
        [run.approvalId, BULK_APPLY_CHUNK_SIZE],
      );

      const chunkItems: BulkPendingItemRow[] = itemsRes.rows.map((r) => ({
        ordinal: Number(r.ordinal),
        objectType: String(r.object_type) as 'task' | 'phase',
        objectId: String(r.object_id).toLowerCase(),
        ownerIds: Array.isArray(r.owner_ids) ? r.owner_ids.map((id: any) => String(id).toLowerCase()) : [],
        beforeState: typeof r.before_state === 'string' ? JSON.parse(r.before_state) : (r.before_state ?? {}),
      }));

      if (chunkItems.length > 0) {
        await bulkChangeApplyService.applyChunkInTransaction(chunkClient, {
          approvalId: run.approvalId,
          requesterPrincipalId: run.requesterPrincipalId,
          reason: run.reason,
          targetType: run.targetType,
          approved: run.approved,
          items: chunkItems,
          deciderCtx: run.deciderContext,
          bulkRunId: run.id,
        }, deciderActor);
      }

      // Recompute authoritative totals from approval_bulk_items
      const countsRow = (await chunkClient.query(
        `SELECT
           COUNT(*) FILTER (WHERE apply_status = 'pending' AND filing_eligibility = 'actionable')::int AS pending_left,
           COUNT(*) FILTER (WHERE apply_status = 'applied')::int AS applied_count,
           COUNT(*) FILTER (WHERE apply_status IN ('skipped_already_at_target', 'skipped_ineligible', 'skipped_drifted'))::int AS skipped_count,
           COUNT(*) FILTER (WHERE apply_status IN ('failed', 'cancelled'))::int AS failed_count
           FROM approval_bulk_items
          WHERE approval_id = $1`,
        [run.approvalId],
      )).rows[0];

      const pendingLeft = Number(countsRow?.pending_left ?? 0);
      const appliedCount = Number(countsRow?.applied_count ?? 0);
      const skippedCount = Number(countsRow?.skipped_count ?? 0);
      const failedCount = Number(countsRow?.failed_count ?? 0);

      if (pendingLeft === 0) {
        finalRunStatus = failedCount > 0 ? 'completed_with_errors' : 'completed';
        await chunkClient.query(
          `UPDATE approval_bulk_runs
              SET status = $2,
                  applied_count = $3,
                  skipped_count = $4,
                  failed_count = $5,
                  worker_lease_id = NULL,
                  worker_lease_until = NULL,
                  finished_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1`,
          [run.id, finalRunStatus, appliedCount, skippedCount, failedCount],
        );

        const effectSummary = {
          bulk: true,
          runId: run.id,
          status: finalRunStatus,
          total: run.totalItems,
          applied: appliedCount,
          skipped: skippedCount,
          failed: failedCount,
        };
        await chunkClient.query(
          `UPDATE approvals
              SET applied_at = NOW(),
                  applied_effect = $2::jsonb,
                  updated_at = NOW()
            WHERE id = $1`,
          [run.approvalId, JSON.stringify(effectSummary)],
        );

        const eventName = finalRunStatus === 'completed' ? 'approval.applied' : 'approval.bulk_completed_with_errors';
        await chunkClient.query(
          `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [run.approvalId, eventName, deciderActor.principalId ?? null, deciderActor.handle, JSON.stringify(effectSummary)],
        );
        await auditService.record({
          action: 'approval.bulk_applied',
          actor: deciderActor,
          resourceType: 'approval',
          resourceId: run.approvalId,
          metadata: { ...effectSummary, chain: await auditChainFor(chunkClient, run.requesterPrincipalId) },
        }, chunkClient);

        postCommitNotice = () => {
          notificationEndpointService.dispatchToPrincipal(run.requesterAccountId, {
            name: 'approval.decided',
            objectType: 'approval',
            objectId: run.approvalId,
            reason: `your bulk ${run.targetType} change request finished (${appliedCount} applied, ${skippedCount} skipped, ${failedCount} failed): ${approvalDeepLinkPath(run.approvalId)}`,
            occurredAt: new Date().toISOString(),
          }).catch((err) => logCaughtWarning('[BulkChangeApplyWorker] completion notice failed:', err));
        };
      } else {
        // Yield lease so next chunk can be claimed cleanly after BULK_CHUNK_YIELD_MS
        await chunkClient.query(
          `UPDATE approval_bulk_runs
              SET applied_count = $2,
                  skipped_count = $3,
                  failed_count = $4,
                  worker_lease_id = NULL,
                  worker_lease_until = NULL,
                  updated_at = NOW()
            WHERE id = $1`,
          [run.id, appliedCount, skippedCount, failedCount],
        );
      }

      await chunkClient.query('COMMIT');
      if (postCommitNotice) postCommitNotice();
      return { worked: true, runId: run.id, status: finalRunStatus };
    } catch (err: any) {
      await chunkClient.query('ROLLBACK').catch(() => undefined);
      const code = typeof err?.code === 'string' ? err.code : '';
      const message = typeof err?.message === 'string' ? err.message : 'Bulk chunk execution error';

      if (err instanceof BulkDeciderHaltedError || NON_RETRYABLE_DECIDER_CODES.has(code)) {
        await this.haltRunFailClosed(run, code, message, deciderActor);
        return { worked: true, runId: run.id, status: 'failed' };
      }

      await this.recordTransientFailure(run, message, deciderActor);
      return { worked: true, runId: run.id, status: 'retry_or_failed' };
    } finally {
      chunkClient.release();
    }
  }

  private async haltRunFailClosed(
    run: NonNullable<ClaimedRunResult['run']>,
    errorCode: string,
    errorMessage: string,
    deciderActor: AuditActor,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE approval_bulk_items
            SET apply_status = 'cancelled',
                error_code = $2,
                error_detail = $3,
                applied_at = NOW()
          WHERE approval_id = $1
            AND apply_status = 'pending'
            AND filing_eligibility = 'actionable'`,
        [run.approvalId, errorCode, errorMessage.slice(0, 400)],
      );

      const countsRow = (await client.query(
        `SELECT
           COUNT(*) FILTER (WHERE apply_status = 'applied')::int AS applied_count,
           COUNT(*) FILTER (WHERE apply_status IN ('skipped_already_at_target', 'skipped_ineligible', 'skipped_drifted'))::int AS skipped_count,
           COUNT(*) FILTER (WHERE apply_status IN ('failed', 'cancelled'))::int AS failed_count
           FROM approval_bulk_items
          WHERE approval_id = $1`,
        [run.approvalId],
      )).rows[0];
      const appliedCount = Number(countsRow?.applied_count ?? 0);
      const skippedCount = Number(countsRow?.skipped_count ?? 0);
      const failedCount = Number(countsRow?.failed_count ?? 0);

      await client.query(
        `UPDATE approval_bulk_runs
            SET status = 'failed',
                applied_count = $2,
                skipped_count = $3,
                failed_count = $4,
                last_error = $5,
                worker_lease_id = NULL,
                worker_lease_until = NULL,
                finished_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [run.id, appliedCount, skippedCount, failedCount, `${errorCode}: ${errorMessage}`.slice(0, 500)],
      );

      const effectSummary = {
        bulk: true,
        runId: run.id,
        status: 'failed',
        errorCode,
        total: run.totalItems,
        applied: appliedCount,
        skipped: skippedCount,
        failed: failedCount,
      };
      // Leave approvals.applied_at = NULL on 'failed' per §6.5.
      await client.query(
        `UPDATE approvals SET applied_effect = $2::jsonb, updated_at = NOW() WHERE id = $1`,
        [run.approvalId, JSON.stringify(effectSummary)],
      );
      await client.query(
        `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
         VALUES ($1, 'approval.bulk_failed', $2, $3, $4::jsonb)`,
        [run.approvalId, deciderActor.principalId ?? null, deciderActor.handle, JSON.stringify(effectSummary)],
      );
      await auditService.record({
        action: 'approval.bulk_failed',
        actor: deciderActor,
        outcome: 'denied',
        resourceType: 'approval',
        resourceId: run.approvalId,
        metadata: { ...effectSummary, chain: await auditChainFor(client, run.requesterPrincipalId) },
      }, client);

      await client.query('COMMIT');
      notificationEndpointService.dispatchToPrincipal(run.requesterAccountId, {
        name: 'approval.decided',
        objectType: 'approval',
        objectId: run.approvalId,
        reason: `your bulk ${run.targetType} change request halted (${errorCode}): ${approvalDeepLinkPath(run.approvalId)}`,
        occurredAt: new Date().toISOString(),
      }).catch((err) => logCaughtWarning('[BulkChangeApplyWorker] halt notice failed:', err));
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      logCaughtWarning('[BulkChangeApplyWorker] haltRunFailClosed failed:', err);
    } finally {
      client.release();
    }
  }

  private async recordTransientFailure(
    run: NonNullable<ClaimedRunResult['run']>,
    errorMessage: string,
    deciderActor: AuditActor,
  ): Promise<void> {
    const nextAttempt = run.attemptCount + 1;
    if (nextAttempt >= BULK_MAX_RUN_ATTEMPTS) {
      await this.haltRunFailClosed(run, 'BULK_MAX_ATTEMPTS_EXCEEDED', errorMessage, deciderActor);
      return;
    }
    const delaySeconds = RETRY_BACKOFF_SECONDS[Math.min(nextAttempt - 1, RETRY_BACKOFF_SECONDS.length - 1)];
    await this.pool.query(
      `UPDATE approval_bulk_runs
          SET attempt_count = $2,
              next_attempt_at = NOW() + ($3::int * interval '1 second'),
              last_error = $4,
              worker_lease_id = NULL,
              worker_lease_until = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [run.id, nextAttempt, delaySeconds, errorMessage.slice(0, 500)],
    ).catch((err) => logCaughtWarning('[BulkChangeApplyWorker] recordTransientFailure failed:', err));
  }
}

export const bulkChangeApplyWorker = new BulkChangeApplyWorker();
