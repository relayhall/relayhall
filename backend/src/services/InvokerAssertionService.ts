/**
 * InvokerAssertionService.ts — Runner Connector and invoker identity design
 * v0.2 (sections A-2, A-3, A-6, A-8, A-9; slice S2; cards 94da35d1 and 7ad3f3f0).
 *
 * Implements:
 *   - pullInvokerAssertion: POST /tasks/:id/invoker-assertion (under Task row
 *     lock, comparing the current execution profile against the armed snapshot,
 *     re-reading active disclosed Groups live, signing `rh-invoker-assertion+jwt`,
 *     recording emitted `jti`, auditing and recording an ids-only timeline entry).
 *   - introspectInvokerAssertion: POST /assertions/invoker/introspect (audience
 *     Connector only, returning `{ active, reason? }` across the A-3 reason enum).
 */
import crypto from 'crypto';
import type { Response } from 'express';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import {
  INVOKER_ASSERTION_SKEW_SECONDS,
  INVOKER_ASSERTION_TYP,
  InvokerAssertionError,
  signInvokerAssertion,
  verifyInvokerAssertionSignature,
  type InvokerAssertionClaims,
  type InvokerGroupSource,
} from './InvokerAssertionSigner';
import { disclosureOf } from './InvokerDisclosureChangeTargets';
import {
  INVOKER_BASES,
  currentSnapshotOf,
  snapshotsEqual,
  storedSnapshotOf,
  type InvokerBasis,
  type Queryable,
} from './InvokerProvenance';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (value: unknown): string => String(value).toLowerCase();

export type InvokerIntrospectReason =
  | 'INVOKER_DISABLED'
  | 'DISCLOSED_GROUP_REMOVED'
  | 'INVOKER_STALE'
  | 'TASK_DISARMED'
  | 'REASSIGNED'
  | 'EXPIRED';

export interface PullInvokerAssertionInput {
  taskId: string;
  callerPrincipalId: string;
  issuer: string;
  requestId?: string;
  runId?: string;
  ttlSeconds?: number;
  auditActor: AuditActor;
}

export interface PullInvokerAssertionResult {
  assertion: string;
  typ: typeof INVOKER_ASSERTION_TYP;
  jti: string;
  expiresAt: string;
  claims: InvokerAssertionClaims;
}

export interface IntrospectInvokerAssertionResult {
  active: boolean;
  reason?: InvokerIntrospectReason;
}

async function principalInSubtree(q: Queryable, candidatePrincipalId: string, rootPrincipalId: string): Promise<boolean> {
  const c = lower(candidatePrincipalId);
  const r = lower(rootPrincipalId);
  if (c === r) return true;
  const res = await q.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_principal_id, status, 0 AS depth FROM principals WHERE id = $1::uuid
       UNION ALL
       SELECT p.id, p.parent_principal_id, p.status, up.depth + 1
         FROM principals p JOIN up ON p.id = up.parent_principal_id
        WHERE up.depth < 12 AND up.status = 'active'
     )
     SELECT EXISTS (SELECT 1 FROM up WHERE id = $2::uuid AND status = 'active') AS in_subtree`,
    [c, r],
  );
  return Boolean(res.rows[0]?.in_subtree);
}

interface DisclosedGroupContext {
  groupIds: string[];
  groupSources: Record<string, InvokerGroupSource>;
  directoryStale: boolean;
}

/**
 * Live active Group membership intersection (design A-2, A-6; gateway form:
 * checks active group_members + active Group principal + Connector disclosure list)
 * plus per-group source (`local` | `directory`) and directory staleness flag.
 */
async function readLiveDisclosedGroups(
  q: Queryable,
  invokerPrincipalId: string,
  disclosureGroupIds: readonly string[],
): Promise<DisclosedGroupContext> {
  if (disclosureGroupIds.length === 0) {
    return { groupIds: [], groupSources: {}, directoryStale: false };
  }
  const rows = (await q.query(
    `SELECT gm.group_id::text AS group_id,
            gm.source AS member_source,
            g.identity_provider_id::text AS identity_provider_id,
            idp.issuer AS idp_issuer,
            idp.scim_heartbeat_interval_hours
       FROM group_members gm
       JOIN groups g ON g.id = gm.group_id
       JOIN principals p ON p.id = g.id
       LEFT JOIN identity_providers idp ON idp.id = g.identity_provider_id
      WHERE gm.account_principal_id = $1::uuid
        AND gm.group_id = ANY($2::uuid[])
        AND p.status = 'active'
      ORDER BY gm.group_id ASC`,
    [invokerPrincipalId, disclosureGroupIds],
  )).rows;

  const groupIds: string[] = [];
  const groupSources: Record<string, InvokerGroupSource> = {};
  const directoryKeys = new Set<string>();
  const requiredHeartbeatKeys = new Set<string>();

  for (const r of rows) {
    const gid = lower(r.group_id);
    const idpId = r.identity_provider_id ? lower(r.identity_provider_id) : null;
    const isDir = r.member_source === 'directory' || idpId !== null;
    groupIds.push(gid);
    groupSources[gid] = isDir ? 'directory' : 'local';
    if (isDir) {
      if (idpId) {
        directoryKeys.add(`scim:${idpId}`);
        directoryKeys.add(idpId);
        if (r.idp_issuer) directoryKeys.add(String(r.idp_issuer));
        if (r.scim_heartbeat_interval_hours !== null && r.scim_heartbeat_interval_hours !== undefined) {
          requiredHeartbeatKeys.add(`scim:${idpId}`);
        }
      } else {
        directoryKeys.add('directory');
        directoryKeys.add('scim');
      }
    }
  }

  let directoryStale = false;
  if (directoryKeys.size > 0) {
    const syncRows = (await q.query(
      `SELECT provider,
              (last_success_at IS NULL
               OR last_success_at < NOW() - make_interval(hours => staleness_threshold_hours)) AS stale
         FROM directory_sync_state
        WHERE provider = ANY($1::text[])`,
      [[...directoryKeys]],
    )).rows;
    const seenProviders = new Set<string>();
    for (const sr of syncRows) {
      seenProviders.add(String(sr.provider));
      if (sr.stale) directoryStale = true;
    }
    for (const reqKey of requiredHeartbeatKeys) {
      if (!seenProviders.has(reqKey)) directoryStale = true;
    }
  }

  return { groupIds, groupSources, directoryStale };
}

function concealedTaskNotFound(): InvokerAssertionError {
  return new InvokerAssertionError(404, 'TASK_NOT_FOUND', 'Task not found');
}

export class InvokerAssertionService {
  async pullInvokerAssertion(input: PullInvokerAssertionInput): Promise<PullInvokerAssertionResult> {
    if (!UUID.test(input.taskId) || !UUID.test(input.callerPrincipalId)) {
      throw concealedTaskNotFound();
    }
    const taskId = lower(input.taskId);
    const callerId = lower(input.callerPrincipalId);
    const nonce = (input.requestId && input.requestId.trim()) ? input.requestId.trim() : crypto.randomUUID();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const taskRow = (await client.query(
        `SELECT t.id::text, t.status, t.auto_start, t.owner_principal_id::text, ta.current_lease_id::text,
                t.execution_service_id::text, t.execution_descriptor_version, t.execution_profile,
                t.invoker_principal_id::text, t.invoker_basis, t.invoked_at, t.invoker_retry_count,
                t.invoker_blueprint_instance_id::text,
                t.armed_service_id::text, t.armed_unit_ref, t.armed_descriptor_version, t.armed_inputs_hash
           FROM tasks t
           LEFT JOIN task_assignments ta ON ta.task_id = t.id
          WHERE t.id = $1::uuid FOR UPDATE OF t`,
        [taskId],
      )).rows[0];

      if (!taskRow || !taskRow.execution_service_id) {
        await client.query('ROLLBACK');
        throw concealedTaskNotFound();
      }

      const svcRow = (await client.query(
        `SELECT id::text, kind, status, principal_id::text,
                invoker_disclosure_group_ids, invoker_subject_mode, invoker_handle_disclosed, invoker_push_enabled
           FROM services WHERE id = $1::uuid`,
        [taskRow.execution_service_id],
      )).rows[0];

      if (!svcRow || svcRow.kind !== 'connector' || svcRow.status === 'retired' || !svcRow.principal_id) {
        await client.query('ROLLBACK');
        throw concealedTaskNotFound();
      }

      const callerInSubtree = await principalInSubtree(client, callerId, String(svcRow.principal_id));
      if (!callerInSubtree) {
        await client.query('ROLLBACK');
        throw concealedTaskNotFound();
      }

      const todoArmed = taskRow.status === 'todo' && taskRow.auto_start === true;
      const inProgressClaimed = taskRow.status === 'in-progress'
        && Boolean(taskRow.owner_principal_id)
        && await principalInSubtree(client, String(taskRow.owner_principal_id), String(svcRow.principal_id));

      if (!todoArmed && !inProgressClaimed) {
        await client.query('ROLLBACK');
        throw concealedTaskNotFound();
      }

      const serviceId = lower(svcRow.id);
      const currentSnap = currentSnapshotOf(taskRow);
      const storedSnap = storedSnapshotOf(taskRow);
      if (!snapshotsEqual(currentSnap, storedSnap) || !storedSnap) {
        await auditService.record({
          action: 'invoker.assertion.refused',
          actor: input.auditActor,
          outcome: 'denied',
          resourceType: 'task',
          resourceId: taskId,
          metadata: { channel: 'pull', reason: 'INVOKER_STALE', aud: serviceId, tsk: taskId, nce: nonce },
        }, client);
        await client.query('COMMIT');
        throw new InvokerAssertionError(
          409,
          'INVOKER_STALE',
          'Execution profile changed since this Task was armed; arm again to issue an invoker statement',
        );
      }

      const rawBasis = taskRow.invoker_basis ? String(taskRow.invoker_basis) : null;
      if (!taskRow.invoker_principal_id || !rawBasis || !(INVOKER_BASES as readonly string[]).includes(rawBasis) || !taskRow.invoked_at) {
        await auditService.record({
          action: 'invoker.assertion.refused',
          actor: input.auditActor,
          outcome: 'denied',
          resourceType: 'task',
          resourceId: taskId,
          metadata: { channel: 'pull', reason: 'INVOKER_NONE', aud: serviceId, tsk: taskId, nce: nonce },
        }, client);
        await client.query('COMMIT');
        throw new InvokerAssertionError(
          409,
          'INVOKER_NONE',
          'No human invoker stands behind this invocation',
        );
      }

      const invokerId = lower(taskRow.invoker_principal_id);
      const invokerRow = (await client.query(
        'SELECT id::text, handle, status FROM principals WHERE id = $1::uuid',
        [invokerId],
      )).rows[0];
      if (!invokerRow || invokerRow.status !== 'active') {
        await auditService.record({
          action: 'invoker.assertion.refused',
          actor: input.auditActor,
          outcome: 'denied',
          resourceType: 'task',
          resourceId: taskId,
          metadata: { channel: 'pull', reason: 'INVOKER_DISABLED', aud: serviceId, tsk: taskId, nce: nonce },
        }, client);
        await client.query('COMMIT');
        throw new InvokerAssertionError(409, 'INVOKER_DISABLED', 'The invoking Account is disabled');
      }

      const disclosure = disclosureOf(svcRow);
      const liveGroups = await readLiveDisclosedGroups(client, invokerId, disclosure.groupIds);
      const runClaimId = taskRow.status === 'in-progress'
        ? (input.runId && input.runId.trim()
            ? input.runId.trim()
            : (taskRow.current_lease_id ? String(taskRow.current_lease_id) : `${taskId}:${callerId}`))
        : undefined;

      const signed = await signInvokerAssertion({
        issuer: input.issuer,
        serviceId,
        invokerPrincipalId: invokerId,
        invokerHandle: invokerRow.handle ? String(invokerRow.handle) : null,
        subjectMode: disclosure.subjectMode,
        handleDisclosed: disclosure.handleDisclosed,
        groupIds: liveGroups.groupIds,
        groupSources: liveGroups.groupSources,
        directoryStale: liveGroups.directoryStale,
        basis: rawBasis as InvokerBasis,
        invokedAt: new Date(taskRow.invoked_at),
        retryCount: Number(taskRow.invoker_retry_count ?? 0),
        blueprintInstanceId: taskRow.invoker_blueprint_instance_id ? String(taskRow.invoker_blueprint_instance_id) : null,
        taskId,
        runId: runClaimId,
        snapshot: storedSnap,
        nonce,
        ttlSeconds: input.ttlSeconds,
        queryable: client,
      });

      await auditService.record({
        action: 'invoker.assertion.issued',
        actor: input.auditActor,
        resourceType: 'task',
        resourceId: taskId,
        metadata: {
          jti: signed.jti,
          aud: serviceId,
          tsk: taskId,
          nce: nonce,
          channel: 'pull',
          basis: signed.claims.bas,
          groupCount: signed.claims.grp.length,
          dstale: signed.claims.dstale,
        },
      }, client);

      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1::uuid, 'system', 'invoker.assertion.issued', $2, $3::uuid, $4::jsonb, TRUE)`,
        [
          taskId,
          'Invoker statement issued (pull)',
          callerId,
          JSON.stringify({
            jti: signed.jti,
            aud: serviceId,
            tsk: taskId,
            nce: nonce,
            channel: 'pull',
            basis: signed.claims.bas,
            groupCount: signed.claims.grp.length,
          }),
        ],
      );

      await client.query('COMMIT');
      return {
        assertion: signed.token,
        typ: INVOKER_ASSERTION_TYP,
        jti: signed.jti,
        expiresAt: new Date(signed.claims.exp * 1000).toISOString(),
        claims: signed.claims,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async introspectInvokerAssertion(input: {
    token: string;
    connectorPrincipalId: string;
    auditActor: AuditActor;
  }): Promise<IntrospectInvokerAssertionResult> {
    if (!UUID.test(input.connectorPrincipalId)) {
      throw new InvokerAssertionError(403, 'CONNECTOR_REQUIRED', 'Invoker assertion introspection requires an active Connector credential');
    }
    const svcRow = (await pool.query(
      `SELECT id::text, invoker_disclosure_group_ids
         FROM services
        WHERE principal_id = $1::uuid
          AND kind = 'connector'
          AND status <> 'retired'
          AND retired_at IS NULL
        LIMIT 1`,
      [input.connectorPrincipalId],
    )).rows[0];
    if (!svcRow) {
      throw new InvokerAssertionError(403, 'CONNECTOR_REQUIRED', 'Invoker assertion introspection requires an active Connector service credential');
    }
    const connectorServiceId = lower(svcRow.id);

    const recordIntrospectAudit = async (out: IntrospectInvokerAssertionResult, jti?: string, taskId?: string) => {
      await auditService.record({
        action: 'invoker.assertion.introspected',
        actor: input.auditActor,
        resourceType: taskId ? 'task' : 'service',
        resourceId: taskId ?? connectorServiceId,
        metadata: {
          ...(jti ? { jti } : {}),
          aud: connectorServiceId,
          ...(taskId ? { tsk: taskId } : {}),
          active: out.active,
          ...(out.reason ? { reason: out.reason } : {}),
        },
      }, pool);
    };

    const verified = verifyInvokerAssertionSignature(input.token);
    if (!verified || lower(verified.claims.aud) !== connectorServiceId) {
      const out: IntrospectInvokerAssertionResult = { active: false };
      await recordIntrospectAudit(out);
      return out;
    }

    const { claims } = verified;
    const taskId = UUID.test(claims.tsk) ? lower(claims.tsk) : '';
    const now = Math.floor(Date.now() / 1000);
    if (now > claims.exp + INVOKER_ASSERTION_SKEW_SECONDS) {
      const out: IntrospectInvokerAssertionResult = { active: false, reason: 'EXPIRED' };
      await recordIntrospectAudit(out, claims.jti, taskId || undefined);
      return out;
    }

    if (!taskId) {
      const out: IntrospectInvokerAssertionResult = { active: false, reason: 'REASSIGNED' };
      await recordIntrospectAudit(out, claims.jti);
      return out;
    }

    const taskRow = (await pool.query(
      `SELECT t.id::text, t.status, t.auto_start, t.execution_service_id::text,
              t.execution_descriptor_version, t.execution_profile,
              t.invoker_principal_id::text, t.armed_service_id::text, t.armed_unit_ref,
              t.armed_descriptor_version, t.armed_inputs_hash,
              p.status AS invoker_status
         FROM tasks t
         LEFT JOIN principals p ON p.id = t.invoker_principal_id
        WHERE t.id = $1::uuid`,
      [taskId],
    )).rows[0];

    let reason: InvokerIntrospectReason | undefined;
    if (!taskRow || !taskRow.execution_service_id || lower(taskRow.execution_service_id) !== connectorServiceId) {
      reason = 'REASSIGNED';
    } else if ((taskRow.status !== 'todo' && taskRow.status !== 'in-progress') || (taskRow.status === 'todo' && taskRow.auto_start !== true)) {
      reason = 'TASK_DISARMED';
    } else {
      const currentSnap = currentSnapshotOf(taskRow);
      const storedSnap = storedSnapshotOf(taskRow);
      const claimUnitRef = claims.unit?.ref ?? null;
      const claimUnitDv = claims.unit?.dv ?? null;
      if (
        !snapshotsEqual(currentSnap, storedSnap)
        || !storedSnap
        || storedSnap.unitRef !== claimUnitRef
        || storedSnap.descriptorVersion !== claimUnitDv
        || storedSnap.inputsHash !== claims.inh
      ) {
        reason = 'INVOKER_STALE';
      } else if (!taskRow.invoker_principal_id || taskRow.invoker_status !== 'active') {
        reason = 'INVOKER_DISABLED';
      } else {
        const claimedGroups = [...new Set(claims.grp.map(lower))];
        if (claimedGroups.length > 0) {
          const allowedDisclosure = new Set(
            Array.isArray(svcRow.invoker_disclosure_group_ids)
              ? svcRow.invoker_disclosure_group_ids.map(lower)
              : [],
          );
          if (claimedGroups.some((gid) => !allowedDisclosure.has(gid))) {
            reason = 'DISCLOSED_GROUP_REMOVED';
          } else {
            const liveRows = (await pool.query(
              `SELECT gm.group_id::text AS group_id
                 FROM group_members gm
                 JOIN groups g ON g.id = gm.group_id
                 JOIN principals p ON p.id = g.id
                WHERE gm.account_principal_id = $1::uuid
                  AND gm.group_id = ANY($2::uuid[])
                  AND p.status = 'active'`,
              [taskRow.invoker_principal_id, claimedGroups],
            )).rows;
            const liveSet = new Set(liveRows.map((r) => lower(r.group_id)));
            if (claimedGroups.some((gid) => !liveSet.has(gid))) {
              reason = 'DISCLOSED_GROUP_REMOVED';
            }
          }
        }
      }
    }

    const out: IntrospectInvokerAssertionResult = reason ? { active: false, reason } : { active: true };
    await recordIntrospectAudit(out, claims.jti, taskId);
    return out;
  }
}

export const invokerAssertionService = new InvokerAssertionService();

export function sendInvokerAssertionError(res: Response, err: unknown): boolean {
  if (!(err instanceof InvokerAssertionError)) return false;
  res.status(err.status).json({
    success: false,
    code: err.code,
    error: err.message,
    ...(err.details ? err.details : {}),
  });
  return true;
}
