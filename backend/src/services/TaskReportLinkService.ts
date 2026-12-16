/**
 * The Task Report link door (card f3322b25, owner ruling E767; ratified
 * design E830, sections 2.1-2.8).
 *
 * "Linked" means at least one LIVE row (`unlinked_at IS NULL`) in
 * `task_references` with kind 'report', task T and target R. Two invariants
 * hold after every write, in the same transaction:
 *   I1  each live row implies T is in R.task_ids;
 *   I2  each T in R.task_ids implies a live row, except a native verdict
 *       Report, which keeps task_ids only by design (utils/nativeReview.ts).
 *
 * Link needs Report read plus one of Task `write`, `shepherd` or `verify`.
 * Unlink is soft and reversible: an implementation seat never unlinks; a link
 * that is evidence of record needs the review-evidence basis (the Task's
 * Verifier or the account owner/Main); any other link may be unlinked by the
 * principal that made it, a Task writer, the Shepherd, the Verifier or the
 * account owner/Main. An archived Task refuses both; a completed Task admits
 * only the Verifier or the account owner to link and only the account owner
 * to unlink. Every act writes a system stream entry, a feed event and an audit
 * record in its own transaction; a refusal is audited.
 */
import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor, type AuthorizationAction } from './AuthorizationService';
import { accessVehicleService } from './AccessVehicleService';
import { autoTaskRoleWarrantService } from './AutoTaskRoleWarrantService';
import { auditService, type AuditActor } from './AuditService';
import { feedEventService } from './FeedEventService';
import { taskAccountControl } from './AccountControlService';
import { isImplementationSeat, verifierStanding } from './VerificationModes';
import { TaskElementError, taskElementService, type TaskElementActor } from './TaskElementService';
import { filterVisibleReports } from './ReportVisibility';
import { SUPERSEDES_REPORT_METADATA_KEY } from '../utils/reportSupersession';
import type { AuthRequest } from '../middleware/auth';
import { LINK_ROUTE_REQUIRED_MESSAGE } from '../utils/taskReportLinks';
import { shepherdAcknowledgeService } from './ShepherdAcknowledgeService';
import { currentGatewayOboContext, applyGatewayStreamMetadata } from '../utils/gatewayOboContext';

export { LINK_ROUTE_REQUIRED_MESSAGE, legacyReportLinkKey, TaskReportLinkRouteRequiredError } from '../utils/taskReportLinks';

type Queryable = Pick<PoolClient, 'query'>;

export const TASK_REPORT_LINKED_EVENT = 'task.report_linked';
export const TASK_REPORT_UNLINKED_EVENT = 'task.report_unlinked';
export const TASK_REPORT_LINK_STREAM_EVENTS = [TASK_REPORT_LINKED_EVENT, TASK_REPORT_UNLINKED_EVENT] as const;
export const TASK_REPORT_UNLINK_REASON_MAX = 2000;
export const TASK_REPORT_UNLINK_BASES = ['linker', 'task-writer', 'shepherd', 'verifier', 'account-owner'] as const;
export type TaskReportUnlinkBasis = typeof TASK_REPORT_UNLINK_BASES[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The refusal codes and their one message each: a refusal names the rule, never an identity. */
export const REPORT_NOT_FOUND_MESSAGE = 'Report not found';
export const UNLINK_ROUTE_REQUIRED_MESSAGE =
  'Unlink a Report from a Task through POST /tasks/{id}/report-links/{reportId}/unlink with a reason';
const MESSAGES = {
  linkForbidden: 'Linking a Report needs Report read and Task write, Shepherd or Verifier standing; on a completed Task only the Verifier or the account owner may link',
  seat: 'An identity that implements or executes this Task never unlinks its Reports; ask the Shepherd, the Verifier or the account owner',
  evidence: 'This link is evidence of record; only the Task\'s Verifier or the account owner may unlink it',
  completed: 'On a completed Task only the account owner may unlink a Report',
  unlinkForbidden: 'Unlinking needs to be the linker, a Task writer, the Shepherd, the Verifier or the account owner',
  notLinked: 'This Report is not linked to this Task',
  serverOwned: 'A native verdict Report is attached by the server and is not unlinked',
  archived: 'This Task is archived; Report links do not change',
  reason: `reason is required: plain text, at most ${TASK_REPORT_UNLINK_REASON_MAX} characters`,
  evidenceDelete: 'This Report is evidence on a Task; unlink it there first, or ask an identity with unlink standing on every Task it is linked to',
  deleteLinksChanged: 'The Tasks this Report is linked to changed while it was being deleted; retry the delete',
  taskLockBusy: 'A Task this request locks is busy with another write; retry the request',
};

/**
 * Lock contention, not standing: a deadlock victim (40P01), a lock timeout or
 * NOWAIT miss (55P03) or a serialization failure (40001) while taking a Task
 * row lock. It answers the retryable 409 TASK_REVIEW_EVIDENCE_BUSY (a non-2xx
 * answer is never stored by the shared retry middleware, so the same key may
 * retry), never a refusal of standing; anything else propagates unchanged.
 */
const LOCK_CONTENTION_CODES = new Set(['40P01', '55P03', '40001']);
function taskLockContention(error: unknown): TaskElementError | null {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && LOCK_CONTENTION_CODES.has(code)
    ? new TaskElementError(409, 'TASK_REVIEW_EVIDENCE_BUSY', MESSAGES.taskLockBusy)
    : null;
}

/** How many times the delete guard re-reads the Report's linked Tasks when a link lands between its read and its Report lock. */
export const DELETE_GUARD_ROUNDS = 3;
const DELETE_GUARD_SAVEPOINT = 'task_report_delete_guard';

export interface LinkTask {
  id: string;
  status: string;
  title: string;
  project_id: string | null;
  owner_principal_id: string | null;
  shepherd_principal_id: string | null;
  verifier_principal_id: string | null;
}

export type UnlinkDecision =
  | { allowed: true; basis: TaskReportUnlinkBasis }
  | { allowed: false; status: number; code: string; message: string };

function auditActorOf(actor: TaskElementActor): AuditActor {
  return {
    principalId: actor.principalId ?? null,
    handle: actor.handle ?? 'unknown',
    authMethod: actor.requestAuthMethod ?? (actor.credentialId ? 'principal_api_key' : actor.sessionId ? 'session' : 'unknown'),
    credentialId: actor.credentialId ?? null,
  };
}

function authorizationOf(actor: TaskElementActor): AuthorizationActor | null {
  const authorization = actor.authorization;
  if (!actor.principalId || !authorization?.authenticated || authorization.principalId !== actor.principalId) return null;
  return authorization;
}

/** PZ001 is raised by both review-time locks; their message says which (134 on reports, 135 on task_references). */
export function reviewBusyCode(error: unknown): 'TASK_REVIEW_EVIDENCE_BUSY' | 'FLAT_REVIEW_EVIDENCE_BUSY' | null {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== 'PZ001') return null;
  return /flat task review/i.test(String((error as { message?: unknown }).message ?? ''))
    ? 'FLAT_REVIEW_EVIDENCE_BUSY' : 'TASK_REVIEW_EVIDENCE_BUSY';
}

export class TaskReportLinkService {
  constructor(private readonly pool: Pool = defaultPool) {}

  /**
   * May this actor read the Report? The same rule GET /reports applies: the
   * `reports:read` route ceiling, the shared read predicate and the promoted-
   * Report narrowings, for a live (not tombstoned) Report. Absent and
   * unreadable answer alike.
   */
  async reportReadable(actor: TaskElementActor, reportId: string, q: Queryable = this.pool): Promise<boolean> {
    return (await this.readableReportIds(actor, [reportId], q)).has(reportId.toLowerCase());
  }

  async readableReportIds(actor: TaskElementActor, reportIds: string[], q: Queryable = this.pool): Promise<Set<string>> {
    const ids = [...new Set(reportIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
    const authorization = authorizationOf(actor);
    if (ids.length === 0 || !authorization) return new Set();
    if (!authorizationService.authorizeRoute(authorization, 'reports:read').allowed) return new Set();
    const rows = (await q.query(
      `SELECT id::text AS id, auto_promoted, source_task_id::text AS source_task_id, source_outpost_visibility_tier
         FROM reports WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, [ids])).rows;
    const request = {
      authorizationActor: authorization,
      principal: { id: actor.principalId, handle: actor.handle },
      scopes: authorization.scopes,
    } as unknown as AuthRequest;
    const visible = await filterVisibleReports(request, rows);
    return new Set(visible.map((row: { id: string }) => String(row.id).toLowerCase()));
  }

  private async lockTask(client: Queryable, taskId: string, lock = true): Promise<LinkTask> {
    const task = await this.taskRow(client, taskId, lock);
    if (!task) throw new TaskElementError(404, 'TASK_NOT_FOUND', 'Task not found');
    return task;
  }

  /**
   * The ONE way the door locks more than one Task (re-checks 302e401b B1 and
   * c925f587 B2): each row FOR UPDATE OF t, de-duplicated, in ascending id
   * order, whatever order the caller named them in. The Report delete check
   * and the Report-side link door (POST /reports and PATCH /reports naming Tasks)
   * both lock through here, so no two of them can wait on each other in a
   * cycle; link and unlink lock one Task. Absent Tasks are left out. A lock
   * failure is lock contention (taskLockContention), never a refusal.
   */
  private async lockTaskRows(client: Queryable, taskIds: string[], options: { nowait?: boolean } = {}): Promise<Map<string, LinkTask>> {
    const ordered = [...new Set(taskIds.map((taskId) => taskId.toLowerCase()))].sort();
    const locked = new Map<string, LinkTask>();
    for (const taskId of ordered) {
      let task: LinkTask | null;
      try {
        task = await this.taskRow(client, taskId, options.nowait ? 'nowait' : true);
      } catch (error) {
        throw taskLockContention(error) ?? error;
      }
      if (task) locked.set(taskId, task);
    }
    return locked;
  }

  /**
   * The Task row link, unlink and the delete guard decide on; `lock` takes it
   * FOR UPDATE OF t, and 'nowait' FOR UPDATE OF t NOWAIT (the approval path,
   * which already holds its approval row and so never waits). Absent: null.
   */
  private async taskRow(client: Queryable, taskId: string, lock: boolean | 'nowait' = true): Promise<LinkTask | null> {
    const result = await client.query(
      `SELECT t.id, t.status, t.title, t.project_id, t.owner_principal_id,
              a.shepherd_principal_id, a.verifier_principal_id
         FROM tasks t LEFT JOIN task_assignments a ON a.task_id = t.id
        WHERE t.id = $1::uuid${lock === 'nowait' ? ' FOR UPDATE OF t NOWAIT' : lock ? ' FOR UPDATE OF t' : ''}`, [taskId]);
    return result.rows[0] ?? null;
  }

  private async pointAllowed(actor: TaskElementActor, taskId: string, action: AuthorizationAction, q: Queryable): Promise<boolean> {
    const authorization = authorizationOf(actor);
    if (!authorization) return false;
    return (await authorizationRepository.authorizedIds(authorization, 'task', [taskId], action, q)).has(taskId);
  }

  private async accountOwner(client: Queryable, taskId: string, actor: TaskElementActor): Promise<boolean> {
    const authorization = authorizationOf(actor);
    if (!authorization) return false;
    return Boolean(await taskAccountControl(client as PoolClient, taskId, {
      principalId: actor.principalId, handle: actor.handle,
      authMethod: actor.requestAuthMethod ?? (actor.credentialId ? 'principal_api_key' : actor.sessionId ? 'session' : 'unknown'),
      credentialId: actor.credentialId ?? null, sessionId: actor.sessionId ?? null, authorization,
    }));
  }

  /** The Task's Verifier (exact, chain guard passing, or a verifier-agent) holding the shared `verify` act. */
  private async verifierOf(client: Queryable, task: LinkTask, actor: TaskElementActor): Promise<boolean> {
    if (!authorizationOf(actor)) return false;
    if (!(await verifierStanding(client, { id: task.id, verifier_principal_id: task.verifier_principal_id }, actor.principalId))) return false;
    return this.pointAllowed(actor, task.id, 'verify', client);
  }

  /** Section 2.2 plus the completed-Task rule: may this actor add a link on this Task? */
  async linkStanding(client: Queryable, task: LinkTask, actor: TaskElementActor): Promise<boolean> {
    if (!authorizationOf(actor)) return false;
    if (task.status === 'completed') {
      return Boolean(await taskElementService.reviewEvidenceBasis(client as PoolClient, task.id, actor));
    }
    for (const action of ['write', 'shepherd', 'verify'] as const) {
      if (await this.pointAllowed(actor, task.id, action, client)) return true;
    }
    return false;
  }

  /** Section 2.4: is the link (T,R) evidence of record? Computed from stored rows only. */
  async evidenceOfRecord(client: Queryable, taskId: string, reportId: string): Promise<boolean> {
    const result = await client.query(
      `SELECT (t.status IN ('review', 'completed')) AS by_status,
              (since.at IS NOT NULL AND (
                 EXISTS (SELECT 1 FROM task_review_attempts attempt
                          WHERE attempt.task_id = t.id AND attempt.created_at >= since.at)
                 OR EXISTS (SELECT 1 FROM task_native_reviews native
                             WHERE native.task_id = t.id AND native.created_at >= since.at))) AS by_attempt,
              (r.handover IS NOT NULL) AS by_handover,
              (r.origin = 'task-report' AND r.source_task_id = t.id) AS by_progress,
              EXISTS (SELECT 1 FROM task_references s
                       WHERE s.task_id = t.id AND s.kind = 'report' AND s.unlinked_at IS NULL
                         AND s.metadata ? '${SUPERSEDES_REPORT_METADATA_KEY}'
                         AND (s.target_id = r.id OR lower(s.metadata->>'${SUPERSEDES_REPORT_METADATA_KEY}') = r.id::text)) AS by_supersession
         FROM tasks t
         JOIN reports r ON r.id = $2::uuid
         LEFT JOIN LATERAL (SELECT MIN(x.created_at) AS at FROM task_references x
                             WHERE x.task_id = t.id AND x.kind = 'report' AND x.target_id = r.id) since ON TRUE
        WHERE t.id = $1::uuid`, [taskId, reportId]);
    const row = result.rows[0];
    if (!row) return false;
    return Boolean(row.by_status || row.by_attempt || row.by_handover || row.by_progress || row.by_supersession);
  }

  /** Section 2.3, in its order. States are part of the decision: archived refuses, completed admits the account owner only. */
  async unlinkDecision(client: Queryable, task: LinkTask, reportId: string, actor: TaskElementActor): Promise<UnlinkDecision> {
    const decision = await this.unlinkStanding(client, task, reportId, actor);
    // Standing is answered first (section 2.7 check order); an archived Task then refuses even a caller with standing.
    if (decision.allowed && task.status === 'archived') return { allowed: false, status: 409, code: 'TASK_ARCHIVED', message: MESSAGES.archived };
    return decision;
  }

  private async unlinkStanding(client: Queryable, task: LinkTask, reportId: string, actor: TaskElementActor): Promise<UnlinkDecision> {
    const forbidden = (code: string, message: string): UnlinkDecision => ({ allowed: false, status: 403, code, message });
    if (!authorizationOf(actor)) return forbidden('TASK_REPORT_LINK_FORBIDDEN', MESSAGES.unlinkForbidden);
    if (await isImplementationSeat(client, task.id, actor.principalId)) return forbidden('TASK_REPORT_UNLINK_PROTECTED', MESSAGES.seat);
    if (task.status === 'completed') {
      return (await this.accountOwner(client, task.id, actor))
        ? { allowed: true, basis: 'account-owner' }
        : forbidden('TASK_REPORT_UNLINK_PROTECTED', MESSAGES.completed);
    }
    if (await this.evidenceOfRecord(client, task.id, reportId)) {
      const basis = await taskElementService.reviewEvidenceBasis(client as PoolClient, task.id, actor);
      return basis ? { allowed: true, basis } : forbidden('TASK_REPORT_UNLINK_PROTECTED', MESSAGES.evidence);
    }
    const linker = await client.query(
      `SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid
          AND unlinked_at IS NULL AND created_by_principal_id = $3::uuid LIMIT 1`, [task.id, reportId, actor.principalId]);
    if (linker.rows.length > 0) return { allowed: true, basis: 'linker' };
    if (await this.pointAllowed(actor, task.id, 'write', client)) return { allowed: true, basis: 'task-writer' };
    // Q6: the Shepherd holds no Task `write`; the handler grants it explicitly.
    if (task.shepherd_principal_id === actor.principalId) return { allowed: true, basis: 'shepherd' };
    if (await this.verifierOf(client, task, actor)) return { allowed: true, basis: 'verifier' };
    if (await this.accountOwner(client, task.id, actor)) return { allowed: true, basis: 'account-owner' };
    return forbidden('TASK_REPORT_LINK_FORBIDDEN', MESSAGES.unlinkForbidden);
  }

  private async liveLinked(q: Queryable, taskId: string, reportId: string): Promise<boolean> {
    return (await q.query(
      `SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid
          AND unlinked_at IS NULL LIMIT 1`, [taskId, reportId])).rows.length > 0;
  }

  private async isVerdictReport(q: Queryable, taskId: string, reportId: string): Promise<boolean> {
    return (await q.query(
      `SELECT 1 FROM task_native_reviews WHERE task_id = $1::uuid AND verdict->>'reportId' = $2::text LIMIT 1`,
      [taskId, reportId.toLowerCase()])).rows.length > 0;
  }

  /**
   * The write half of a link, inside the caller's transaction, after every
   * check: one live row, the Task in task_ids (I1), the access-vehicle
   * recompute capped at the linker, then the stream entry, feed event and
   * audit record. Busy review locks raise PZ001 here.
   */
  async writeLink(client: PoolClient, task: Pick<LinkTask, 'id' | 'project_id' | 'owner_principal_id'>, reportId: string,
    actor: TaskElementActor, source: string, recordAct = true): Promise<any> {
    const relink = (await client.query(
      `SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid LIMIT 1`,
      [task.id, reportId])).rows.length > 0;
    const inserted = await client.query(
      `INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id)
       SELECT $1::uuid, 'report', r.id, '/reports/' || r.id::text, COALESCE(NULLIF(r.title, ''), 'Report'),
              jsonb_build_object('source', $3::text), $4::uuid
         FROM reports r WHERE r.id = $2::uuid
       RETURNING *`,
      [task.id, reportId, source, actor.principalId ?? null]);
    if (inserted.rows.length === 0) throw new TaskElementError(404, 'REPORT_NOT_FOUND', REPORT_NOT_FOUND_MESSAGE);
    await client.query(
      `UPDATE reports SET task_ids = array_append(COALESCE(task_ids, '{}'::uuid[]), $1::uuid)
        WHERE id = $2::uuid AND NOT ($1::uuid = ANY(COALESCE(task_ids, '{}'::uuid[])))`, [task.id, reportId]);
    await accessVehicleService.recompute(
      client, task.id,
      { principalId: actor.principalId ?? null, handle: actor.handle ?? 'system', authMethod: 'system' },
      authorizationOf(actor) ?? {
        principalId: actor.principalId ?? null, handle: actor.handle ?? '', role: null,
        scopes: actor.root ? ['root'] : [], authenticated: true, delegation: null,
      },
    );
    await autoTaskRoleWarrantService.syncTaskRoleWarrants(client, task.id, {
      principalId: actor.principalId ?? null,
      handle: actor.handle ?? 'system',
      authMethod: 'system',
    });
    const reference = inserted.rows[0];
    if (recordAct) {
      await this.recordAct(client, task, actor, {
        referenceId: String(reference.id), reportId: reportId.toLowerCase(), act: relink ? 'relink' : 'link', basis: source,
      });
    }
    return reference;
  }

  private async recordAct(client: PoolClient, task: Pick<LinkTask, 'id' | 'project_id' | 'owner_principal_id'>, actor: TaskElementActor,
    entry: { referenceId: string | null; reportId: string; act: 'link' | 'relink' | 'unlink'; basis: string; reason?: string }): Promise<void> {
    const unlink = entry.act === 'unlink';
    const name = unlink ? TASK_REPORT_UNLINKED_EVENT : TASK_REPORT_LINKED_EVENT;
    // Immutable system entry (086). Its Report id lives in metadata only, and
    // listStream drops it for a viewer who cannot read that Report.
    const gwCtx = currentGatewayOboContext();
    await client.query(
      `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, author_handle, via_gateway_service_id, metadata, server_written)
       VALUES ($1, 'system', $2, $3, $4, $5, $6, $7, TRUE)`,
      [task.id, name, unlink ? 'Report unlinked' : entry.act === 'relink' ? 'Report relinked' : 'Report linked',
        actor.principalId && UUID.test(actor.principalId) ? actor.principalId : null, actor.handle ?? null,
        gwCtx?.gatewayServiceId ?? null,
        applyGatewayStreamMetadata({ referenceId: entry.referenceId, reportId: entry.reportId, act: entry.act, basis: entry.basis }, gwCtx)]);
    // The feed row names the Task only: a Task reader who cannot read the
    // Report learns nothing about which Report moved.
    const feedRow = {
      objectType: 'task' as const,
      objectId: task.id,
      actorPrincipalId: actor.principalId && UUID.test(actor.principalId) ? actor.principalId : null,
      actorHandle: actor.handle ?? null,
      projectId: task.project_id ?? null,
      ownerPrincipalId: task.owner_principal_id ?? null,
      payload: {},
    };
    // Literal names, so the webhook event census sees both emit sites.
    if (unlink) await feedEventService.emit(client, { name: 'task.report_unlinked', ...feedRow });
    else await feedEventService.emit(client, { name: 'task.report_linked', ...feedRow });
    await auditService.record({
      action: unlink ? 'task.report_unlink' : 'task.report_link',
      actor: auditActorOf(actor),
      resourceType: 'task',
      resourceId: task.id,
      metadata: { reportId: entry.reportId, referenceId: entry.referenceId, act: entry.act, basis: entry.basis,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}) },
    }, client);
  }

  /** W2 (POST /tasks/{id}/references kind `report`) records its link act like the door does. */
  async recordReferenceLink(client: PoolClient, task: Pick<LinkTask, 'id' | 'project_id' | 'owner_principal_id'>,
    actor: TaskElementActor, reference: { id: string; target_id: string }): Promise<void> {
    const earlier = await client.query(
      `SELECT 1 FROM task_references WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid AND id <> $3::uuid LIMIT 1`,
      [task.id, reference.target_id, reference.id]);
    await this.recordAct(client, task, actor, {
      referenceId: String(reference.id), reportId: String(reference.target_id).toLowerCase(),
      act: earlier.rows.length > 0 ? 'relink' : 'link', basis: 'task-reference',
    });
  }

  /** A refused write is audited, outside the rolled-back transaction. Never throws. */
  async auditRefusal(actor: TaskElementActor, taskId: string, reportId: string | null, act: string, code: string): Promise<void> {
    try {
      await auditService.record({
        action: 'report_link.refused', actor: auditActorOf(actor), resourceType: 'task', resourceId: taskId,
        metadata: { reportId, act, code },
      });
    } catch { /* An audit outage never turns a refusal into a different answer. */ }
  }

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async refusing<T>(actor: TaskElementActor, taskId: string, reportId: string | null, act: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const code = error instanceof TaskElementError ? error.code : reviewBusyCode(error);
      if (code) await this.auditRefusal(actor, taskId, reportId, act, code);
      throw error;
    }
  }

  /** POST /tasks/{id}/report-links. */
  async link(taskId: string, reportId: unknown, actor: TaskElementActor): Promise<{ alreadyLinked: boolean; reference?: any }> {
    if (typeof reportId !== 'string' || !UUID.test(reportId)) {
      throw new TaskElementError(400, 'INVALID_REPORT_ID', 'reportId must be a Report UUID', 'reportId');
    }
    const id = reportId.toLowerCase();
    return this.refusing(actor, taskId, id, 'link', () => this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      if (!(await this.reportReadable(actor, id, client))) throw new TaskElementError(404, 'REPORT_NOT_FOUND', REPORT_NOT_FOUND_MESSAGE);
      if (await this.liveLinked(client, task.id, id)) return { alreadyLinked: true };
      if (!(await this.linkStanding(client, task, actor))) throw new TaskElementError(403, 'TASK_REPORT_LINK_FORBIDDEN', MESSAGES.linkForbidden);
      if (task.status === 'archived') throw new TaskElementError(409, 'TASK_ARCHIVED', MESSAGES.archived);
      await shepherdAcknowledgeService.enforceByTaskId(client, task.id, {
        ...actor,
        authMethod: actor.requestAuthMethod,
      }, {
        act: 'report_link',
        category: 'work',
      });
      const reference = await this.writeLink(client, task, id, actor, 'report-link');
      return { alreadyLinked: false, reference: this.publicReference(reference) };
    }));
  }

  /** POST /tasks/{id}/report-links/{reportId}/unlink. */
  async unlink(taskId: string, reportId: string, reasonInput: unknown, actor: TaskElementActor): Promise<{ unlinked: number; basis: TaskReportUnlinkBasis }> {
    if (!UUID.test(reportId)) throw new TaskElementError(400, 'INVALID_REPORT_ID', 'reportId must be a Report UUID', 'reportId');
    const reason = typeof reasonInput === 'string' ? reasonInput.trim() : '';
    if (!reason || reason.length > TASK_REPORT_UNLINK_REASON_MAX) {
      throw new TaskElementError(400, 'TASK_REPORT_UNLINK_REASON_REQUIRED', MESSAGES.reason, 'reason');
    }
    const id = reportId.toLowerCase();
    return this.refusing(actor, taskId, id, 'unlink', () => this.inTransaction(async (client) => {
      const task = await this.lockTask(client, taskId);
      if (!(await this.reportReadable(actor, id, client))) throw new TaskElementError(404, 'REPORT_NOT_FOUND', REPORT_NOT_FOUND_MESSAGE);
      if (!(await this.liveLinked(client, task.id, id))) {
        if (await this.isVerdictReport(client, task.id, id)) throw new TaskElementError(409, 'TASK_REPORT_LINK_SERVER_OWNED', MESSAGES.serverOwned);
        throw new TaskElementError(404, 'TASK_REPORT_LINK_NOT_FOUND', MESSAGES.notLinked);
      }
      const decision = await this.unlinkDecision(client, task, id, actor);
      if (!decision.allowed) throw new TaskElementError(decision.status, decision.code, decision.message);
      await shepherdAcknowledgeService.enforceByTaskId(client, task.id, {
        ...actor,
        authMethod: actor.requestAuthMethod,
      }, {
        act: 'report_unlink',
        category: 'work',
      });
      const marked = await client.query(
        `UPDATE task_references
            SET unlinked_at = clock_timestamp(), unlinked_by_principal_id = $3::uuid, unlink_basis = $4, unlink_reason = $5
          WHERE task_id = $1::uuid AND kind = 'report' AND target_id = $2::uuid AND unlinked_at IS NULL
          RETURNING id`, [task.id, id, actor.principalId, decision.basis, reason]);
      // A native verdict Report keeps task_ids (I2's one exception), so only
      // an ordinary Report leaves the Task's task_ids.
      if (!(await this.isVerdictReport(client, task.id, id))) {
        await client.query(`UPDATE reports SET task_ids = array_remove(task_ids, $1::uuid) WHERE id = $2::uuid`, [task.id, id]);
      }
      await autoTaskRoleWarrantService.syncTaskRoleWarrants(client, task.id, {
        principalId: actor.principalId ?? null,
        handle: actor.handle ?? 'system',
        authMethod: 'system',
      });
      await this.recordAct(client, task, actor, {
        referenceId: marked.rows[0] ? String(marked.rows[0].id) : null, reportId: id, act: 'unlink', basis: decision.basis, reason,
      });
      return { unlinked: marked.rowCount ?? 0, basis: decision.basis };
    }));
  }

  private publicReference(row: any): Record<string, unknown> {
    return {
      id: row.id, taskId: row.task_id, kind: row.kind, targetId: row.target_id, targetUri: row.target_uri,
      label: row.label, createdByPrincipalId: row.created_by_principal_id, createdAt: row.created_at,
    };
  }

  /**
   * GET /tasks/{id}/report-links[?include=unlinked]: the live links, server-
   * owned verdict Reports, and on request the unlinked history, each filtered
   * by the caller's Report read, so an unreadable Report is never listed or
   * counted.
   */
  async list(taskId: string, actor: TaskElementActor, includeUnlinked: boolean): Promise<Record<string, unknown>> {
    const rows = (await this.pool.query(
      `SELECT tr.id, tr.target_id::text AS report_id, tr.created_at, tr.created_by_principal_id, cp.handle AS created_by_handle,
              tr.unlinked_at, tr.unlinked_by_principal_id, up.handle AS unlinked_by_handle, tr.unlink_basis, tr.unlink_reason,
              r.title, r.status, r.handover IS NOT NULL AS has_handover
         FROM task_references tr
         JOIN reports r ON r.id = tr.target_id AND r.deleted_at IS NULL
         LEFT JOIN principals cp ON cp.id = tr.created_by_principal_id
         LEFT JOIN principals up ON up.id = tr.unlinked_by_principal_id
        WHERE tr.task_id = $1::uuid AND tr.kind = 'report'
        ORDER BY tr.created_at, tr.id`, [taskId])).rows;
    const verdicts = (await this.pool.query(
      `SELECT r.id::text AS report_id, r.title, r.status, r.created_at
         FROM reports r
        WHERE $1::uuid = ANY(r.task_ids) AND r.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM task_native_reviews v WHERE v.task_id = $1::uuid AND v.verdict->>'reportId' = r.id::text)
          AND NOT EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $1::uuid AND tr.kind = 'report'
                           AND tr.target_id = r.id AND tr.unlinked_at IS NULL)
        ORDER BY r.created_at, r.id`, [taskId])).rows;
    const readable = await this.readableReportIds(actor, [...rows.map((row: any) => row.report_id), ...verdicts.map((row: any) => row.report_id)]);
    const iso = (value: unknown) => value instanceof Date ? value.toISOString() : (value == null ? null : String(value));
    const live = new Map<string, Record<string, unknown>>();
    const unlinked: Record<string, unknown>[] = [];
    for (const row of rows) {
      if (!readable.has(String(row.report_id).toLowerCase())) continue;
      if (row.unlinked_at == null) {
        if (!live.has(row.report_id)) {
          live.set(row.report_id, {
            reportId: row.report_id, title: row.title, status: row.status, linkedAt: iso(row.created_at),
            linkedByPrincipalId: row.created_by_principal_id ?? null, linkedByHandle: row.created_by_handle ?? null,
            handover: Boolean(row.has_handover), serverOwned: false,
          });
        }
      } else {
        unlinked.push({
          referenceId: row.id, reportId: row.report_id, title: row.title, linkedAt: iso(row.created_at),
          unlinkedAt: iso(row.unlinked_at), unlinkedByPrincipalId: row.unlinked_by_principal_id ?? null,
          unlinkedByHandle: row.unlinked_by_handle ?? null, basis: row.unlink_basis, reason: row.unlink_reason,
        });
      }
    }
    for (const row of verdicts) {
      if (!readable.has(String(row.report_id).toLowerCase())) continue;
      live.set(row.report_id, { reportId: row.report_id, title: row.title, status: row.status, linkedAt: iso(row.created_at),
        linkedByPrincipalId: null, linkedByHandle: null, handover: false, serverOwned: true });
    }
    return {
      taskId,
      links: [...live.values()],
      unlinkedCount: unlinked.length,
      ...(includeUnlinked ? { unlinked } : {}),
    };
  }

  /**
   * GET /tasks/{id} display hint `reportLinkAccess`: whether the caller may
   * link, and for each live, readable, ordinary link whether it may unlink.
   * Never a grant: every write repeats every check. Any failure hides.
   */
  async access(taskId: string, actor: TaskElementActor): Promise<{ link: boolean; unlink: Record<string, boolean> }> {
    try {
      const task = await this.lockTask(this.pool, taskId, false);
      const link = task.status !== 'archived' && await this.linkStanding(this.pool, task, actor);
      const live = (await this.pool.query(
        `SELECT DISTINCT target_id::text AS report_id FROM task_references
          WHERE task_id = $1::uuid AND kind = 'report' AND unlinked_at IS NULL AND target_id IS NOT NULL`, [taskId])).rows
        .map((row: any) => String(row.report_id));
      const readable = await this.readableReportIds(actor, live);
      const unlink: Record<string, boolean> = {};
      for (const reportId of live) {
        if (!readable.has(reportId.toLowerCase())) continue;
        unlink[reportId] = (await this.unlinkDecision(this.pool, task, reportId, actor)).allowed;
      }
      return { link, unlink };
    } catch {
      return { link: false, unlink: {} };
    }
  }

  /**
   * W1 and W4 additions: may this actor link Report R to each named Task?
   * Every Task needs section 2.2 standing and a live, unarchived state; any
   * that fails refuses the whole request with ONE body, whether the Task is
   * absent, unreadable or merely unlinkable by this caller.
   */
  async assertDoorStanding(client: Queryable, taskIds: string[], actor: TaskElementActor): Promise<LinkTask[]> {
    const refused = () => new TaskElementError(409, 'TASK_REPORT_LINK_ROUTE_REQUIRED', LINK_ROUTE_REQUIRED_MESSAGE, 'task_ids');
    if (taskIds.some((taskId) => !UUID.test(taskId))) throw refused();
    const named = [...new Set(taskIds.map((taskId) => taskId.toLowerCase()))];
    // Read standing first, without a lock: a Task the caller cannot read (or
    // that is absent) is refused before any lock, so neither a lock wait nor
    // a lock failure can tell it apart from an absent one.
    for (const taskId of named) {
      if (!(await this.pointAllowed(actor, taskId, 'read', client))) throw refused();
    }
    // Then every named Task, locked in ascending id order (B2: never in the
    // order the caller sent them), and the standing decided on the locked rows.
    const locked = await this.lockTaskRows(client, named);
    const tasks: LinkTask[] = [];
    for (const taskId of named) {
      const task = locked.get(taskId);
      if (!task) throw refused();
      if (!(await this.pointAllowed(actor, task.id, 'read', client))) throw refused();
      if (task.status === 'archived' || !(await this.linkStanding(client, task, actor))) throw refused();
      tasks.push(task);
    }
    return tasks;
  }


  /** The Tasks this Report is live-linked to, in ascending id order: the order every multi-Task lock below takes. */
  private async liveLinkedTaskIds(client: Queryable, reportId: string): Promise<string[]> {
    const rows = (await client.query(
      `SELECT DISTINCT task_id::text AS task_id FROM task_references
        WHERE kind = 'report' AND target_id = $1::uuid AND unlinked_at IS NULL ORDER BY 1`, [reportId])).rows;
    return rows.map((row: { task_id: string }) => row.task_id);
  }

  /**
   * Q8: deleting a Report live-linked to any Task is refused unless the caller
   * would have unlink standing under section 2.3 (seat rule, states and
   * evidence of record included) on EVERY Task it is linked to. Runs first in
   * the delete's own transaction (hard and soft).
   *
   * Lock order (re-check 302e401b, B1): the SAME locks in the SAME order as
   * link and unlink, which lock the Task row and then write the Report. So:
   * read the linked Tasks without a lock; lock each Task row FOR UPDATE OF t
   * (the door's own statement) in ascending id order; only then lock the
   * Report row; re-read the links. The Task locks go through lockTaskRows,
   * the one helper the Report-side link door uses too. Every Task-row writer (review entry,
   * completion, any status move) and every review attempt or native request
   * (their foreign keys take KEY SHARE on the Task row) now waits for the
   * delete or the delete waits for it, and standing is decided on Task rows
   * that cannot change before the delete commits. The Report is never locked
   * before a Task on this path. A link that committed between the read and
   * the Report lock shows in the re-read: the locks are released (savepoint)
   * and the round repeats, at most DELETE_GUARD_ROUNDS times, then a
   * retryable 409.
   */
  async assertDeletable(client: PoolClient, reportId: string, actor: TaskElementActor | null): Promise<void> {
    const guard = await this.lockForDelete(client, reportId, false);
    await this.assertDeciderStanding(client, reportId, guard, actor);
  }

  /**
   * The lock phase of the delete check (above), shared by the direct delete
   * and the approval of a `report.delete` change request (E767 amendment A1,
   * section 5): per round a SAVEPOINT, the live-linked Tasks locked ascending
   * through lockTaskRows, then the Report row, then the links re-read; a
   * change rolls back to the savepoint, at most DELETE_GUARD_ROUNDS rounds,
   * then the retryable 409. `nowait` is the approval path: its approval row is
   * already locked, so it never waits on a Task or the Report (a miss is
   * 55P03, the same retryable 409), and no lock cycle can close through it.
   * Answers the Report row it locked (null when absent) and the locked Tasks.
   */
  async lockForDelete(client: PoolClient, reportId: string, nowait: boolean): Promise<DeleteGuardLocks> {
    for (let round = 1; ; round += 1) {
      await client.query(`SAVEPOINT ${DELETE_GUARD_SAVEPOINT}`);
      const locked = await this.lockTaskRows(client, await this.liveLinkedTaskIds(client, reportId), { nowait });
      let report: DeleteGuardLocks['report'];
      try {
        report = (await client.query(
          `SELECT id, status, deleted_at FROM reports WHERE id = $1::uuid FOR UPDATE${nowait ? ' NOWAIT' : ''}`, [reportId])).rows[0] ?? null;
      } catch (error) {
        throw (nowait ? taskLockContention(error) : null) ?? error;
      }
      const linked = await this.liveLinkedTaskIds(client, reportId);
      if (linked.every((taskId) => locked.has(taskId))) {
        await client.query(`RELEASE SAVEPOINT ${DELETE_GUARD_SAVEPOINT}`);
        return { report, locked, linked };
      }
      await client.query(`ROLLBACK TO SAVEPOINT ${DELETE_GUARD_SAVEPOINT}`);
      if (round >= DELETE_GUARD_ROUNDS) throw new TaskElementError(409, 'TASK_REVIEW_EVIDENCE_BUSY', MESSAGES.deleteLinksChanged);
    }
  }

  /** The standing half of the delete check, on the Tasks lockForDelete holds: the caller must be allowed to unlink on every one. */
  async assertDeciderStanding(client: PoolClient, reportId: string, guard: DeleteGuardLocks, actor: TaskElementActor | null): Promise<void> {
    for (const taskId of guard.linked) {
      const task = guard.locked.get(taskId) as LinkTask;
      const decision = actor ? await this.unlinkDecision(client, task, reportId, actor) : { allowed: false as const };
      if (!decision.allowed) throw new TaskElementError(409, 'REPORT_IS_TASK_EVIDENCE', MESSAGES.evidenceDelete);
    }
  }

  /**
   * E767 amendment A1 rule (ii): a `report.delete` change request filed by an
   * implementation seat of ANY Task the Report is live-linked to never
   * deletes it, whoever approves. On the Tasks lockForDelete holds; the one
   * refusal and message of the direct delete, naming no Task.
   */
  async assertRequesterNotSeat(client: PoolClient, guard: DeleteGuardLocks, requesterPrincipalId: string): Promise<void> {
    for (const taskId of guard.linked) {
      if (await isImplementationSeat(client, taskId, requesterPrincipalId)) {
        throw new TaskElementError(409, 'REPORT_IS_TASK_EVIDENCE', MESSAGES.evidenceDelete);
      }
    }
  }

  /**
   * E767 amendment A1 section 4, the early advisory check at filing (and in
   * the previews, which run the same filing): a filer that is an implementation
   * seat of a live-linked Task IT CAN READ is refused. A Task it cannot read is
   * skipped, so the answer is exactly the one for an unlinked Report. No locks;
   * the apply repeats the binding check.
   */
  async assertFilerNotSeat(reportId: string, filer: AuthorizationActor): Promise<void> {
    if (!filer?.principalId) return;
    const linked = await this.liveLinkedTaskIds(this.pool, reportId);
    if (linked.length === 0) return;
    const readable = await authorizationRepository.authorizedIds(filer, 'task', linked, 'read');
    for (const taskId of linked) {
      if (!readable.has(taskId)) continue;
      if (await isImplementationSeat(this.pool, taskId, filer.principalId)) {
        throw new TaskElementError(409, 'REPORT_IS_TASK_EVIDENCE', MESSAGES.evidenceDelete);
      }
    }
  }

  /**
   * E767 amendment A1 section 6: the decider's display hint for a pending
   * `report.delete`, `{blocked}`, computed for THIS viewer without locks, over
   * the live-linked Tasks it can read only (no Task id, title or count): true
   * when the requester implements one of them or the viewer could not unlink
   * on one of them. Never a grant: the apply repeats the check, and an
   * unreadable linked Task still refuses there. Any failure hides (false).
   */
  async deleteEvidenceHint(reportId: string, viewer: TaskElementActor, requesterPrincipalId: string): Promise<{ blocked: boolean }> {
    try {
      const authorization = authorizationOf(viewer);
      if (!authorization) return { blocked: false };
      const linked = await this.liveLinkedTaskIds(this.pool, reportId);
      if (linked.length === 0) return { blocked: false };
      const readable = await authorizationRepository.authorizedIds(authorization, 'task', linked, 'read');
      for (const taskId of linked) {
        if (!readable.has(taskId)) continue;
        const task = await this.taskRow(this.pool, taskId, false);
        if (!task) continue;
        if (await isImplementationSeat(this.pool, taskId, requesterPrincipalId)) return { blocked: true };
        if (!(await this.unlinkDecision(this.pool, task, reportId, viewer)).allowed) return { blocked: true };
      }
      return { blocked: false };
    } catch {
      return { blocked: false };
    }
  }
}

/** What the delete check's lock phase holds when it returns: the Report row (null when absent), the locked Tasks and the live-linked ids. */
export interface DeleteGuardLocks {
  report: { id: string; status: string; deleted_at: Date | null } | null;
  locked: Map<string, LinkTask>;
  linked: string[];
}

export const taskReportLinkService = new TaskReportLinkService();
