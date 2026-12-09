import type { PoolClient } from 'pg';
import type { Response } from 'express';
import { ConflictFault } from '../utils/httpErrors';
import { sendApiError } from '../utils/apiErrors';
import { isLoginSessionKind } from '../utils/administratorSession';
import { scopesSatisfy } from '../utils/scopeMap';
import { auditService, type AuditActor, type AuditAuthMethod } from './AuditService';
import { feedEventService, type FeedEventInput } from './FeedEventService';
import type { AuthorizationActor } from './AuthorizationService';

export type ShepherdActCategory = 'claim' | 'work' | 'shepherd_act';

export interface ShepherdAckActor {
  principalId?: string | null;
  handle?: string | null;
  authMethod?: AuditAuthMethod;
  credentialId?: string | null;
  sessionId?: string | null;
  root?: boolean;
  authorization?: AuthorizationActor | null;
  acknowledgeShepherd?: boolean;
}

export interface ShepherdTaskSnapshot {
  id: string;
  status: string;
  project_id?: string | null;
  shepherd_principal_id?: string | null;
  shepherd_source?: string | null;
  owner_principal_id?: string | null;
  execution_service_id?: string | null;
  intended_assignee_principal_id?: string | null;
  verifier_principal_id?: string | null;
  archive_disposition?: string | null;
}

export interface ShepherdCheckOptions {
  act: string;
  category: ShepherdActCategory;
  /** True for acts where the Verifier role itself is exempt (success-criteria, native-review request). */
  verdictEligible?: boolean;
  /** True only for unarchive, which acts on an archived Task (census row 19). */
  allowArchived?: boolean;
  /** Optional resolved principalId of task.execution_service_id when already known. */
  assignedConnectorPrincipalId?: string | null;
  /** Explicit override to skip refusal and only record when triggered (e.g. change request apply). */
  recordOnly?: boolean;
  /** Optional sink for deferred feed events (used by BulkChangeApplyService). */
  deferFeedEvents?: FeedEventInput[];
  /** Extra metadata fields carried onto shepherd.override stream/audit rows. */
  extraMetadata?: Record<string, unknown>;
  /** When true, only validates and throws 409 without writing override entries yet. */
  checkOnly?: boolean;
  /** Skip inserting task_stream_entries when the Task row itself is about to be deleted (ON DELETE RESTRICT). */
  skipStreamEntry?: boolean;
}

interface ShepherdPrincipalRow {
  id: string;
  handle: string;
  kind: string;
  visible_in_directory: boolean;
}

export class ShepherdAcknowledgeError extends ConflictFault {
  constructor(
    message: string,
    public readonly details: Record<string, unknown>,
  ) {
    super(message, 'TASK_SHEPHERDED');
  }
}

export function sendShepherdAcknowledgeError(res: Response, error: unknown): boolean {
  if (!(error instanceof ShepherdAcknowledgeError)) return false;
  sendApiError(res, 409, error.code, error.message, undefined, error.details);
  return true;
}

function lower(value: string | null | undefined): string {
  return String(value ?? '').toLowerCase();
}

function actorScopes(actor: ShepherdAckActor | null | undefined): string[] | null {
  if (!actor) return null;
  if (actor.authorization?.scopes) return actor.authorization.scopes;
  return actor.root ? ['root'] : null;
}

function toAuditActor(actor: ShepherdAckActor): AuditActor {
  return {
    principalId: actor.principalId ?? null,
    handle: actor.handle || 'user',
    authMethod: actor.authMethod ?? (actor.credentialId ? 'principal_api_key' : actor.sessionId ? 'session' : 'unknown'),
    credentialId: actor.credentialId ?? null,
  };
}

function isShepherdOnlyCaller(actor: ShepherdAckActor): boolean {
  const scopes = actorScopes(actor);
  if (!scopes || scopesSatisfy(scopes, 'root')) return false;
  return scopesSatisfy(scopes, 'tasks:shepherd') && !scopesSatisfy(scopes, 'tasks:write');
}

async function resolveAssignedConnectorPrincipalId(
  client: PoolClient,
  task: ShepherdTaskSnapshot,
  provided?: string | null,
): Promise<string | null> {
  if (provided) return provided;
  if (!task.execution_service_id) return null;
  const res = await client.query<{ principal_id: string | null }>(
    'SELECT principal_id::text AS principal_id FROM services WHERE id = $1',
    [task.execution_service_id],
  );
  return res.rows[0]?.principal_id ?? null;
}

export async function isExemptFromShepherdStep(
  client: PoolClient,
  task: ShepherdTaskSnapshot,
  actor: ShepherdAckActor | null | undefined,
  options: ShepherdCheckOptions,
): Promise<boolean> {
  if (!actor || !actor.principalId) return true;
  if (actor.principalId === 'internal-reviewer' || actor.handle === 'internal-reviewer') return true;
  if (!task.shepherd_principal_id) return true;

  const callerId = lower(actor.principalId);
  const shepherdId = lower(task.shepherd_principal_id);
  const taskIdLower = lower(task.id);
  const links = actor.authorization?.delegation?.links ?? [];
  const firstLink = links[0];

  // 1. Stored Shepherd or shepherd-bound Agent of it.
  if (callerId === shepherdId) return true;
  if (
    firstLink?.kind === 'agent'
    && !firstLink.legacyIdentity
    && firstLink.boundTaskRole === 'shepherd'
    && lower(firstLink.parentPrincipalId) === shepherdId
    && (!firstLink.boundTaskId || lower(firstLink.boundTaskId) === taskIdLower)
  ) {
    return true;
  }

  // 2. For claim and work acts: current claimant and implementer-bound Agents for this Task.
  if (options.category === 'claim' || options.category === 'work') {
    if (task.owner_principal_id && callerId === lower(task.owner_principal_id)) {
      return true;
    }
    if (
      firstLink?.kind === 'agent'
      && !firstLink.legacyIdentity
      && (firstLink.boundTaskRole === 'implementer' || !firstLink.boundTaskRole)
      && lower(firstLink.boundTaskId) === taskIdLower
    ) {
      return true;
    }
  }

  // 3. For claim: assigned implementer Connector and Agents it mints for this Task, plus intended Assignee.
  if (options.category === 'claim') {
    if (
      task.intended_assignee_principal_id
      && callerId === lower(task.intended_assignee_principal_id)
      && links.length === 0
    ) {
      return true;
    }
    const assignedPrincipal = await resolveAssignedConnectorPrincipalId(
      client,
      task,
      options.assignedConnectorPrincipalId,
    );
    if (assignedPrincipal) {
      const assignedLower = lower(assignedPrincipal);
      if (callerId === assignedLower) return true;
      if (
        firstLink?.kind === 'agent'
        && !firstLink.legacyIdentity
        && lower(firstLink.parentPrincipalId) === assignedLower
        && (!firstLink.boundTaskId || lower(firstLink.boundTaskId) === taskIdLower)
        && firstLink.boundTaskRole !== 'shepherd'
        && firstLink.boundTaskRole !== 'verifier'
      ) {
        return true;
      }
    }
  }

  // 4. For verdicts: stored Verifier and verifier-bound Agents.
  if (options.verdictEligible && task.verifier_principal_id) {
    const verifierLower = lower(task.verifier_principal_id);
    if (callerId === verifierLower) return true;
    if (
      firstLink?.kind === 'agent'
      && !firstLink.legacyIdentity
      && firstLink.boundTaskRole === 'verifier'
      && lower(firstLink.parentPrincipalId) === verifierLower
      && (!firstLink.boundTaskId || lower(firstLink.boundTaskId) === taskIdLower)
    ) {
      return true;
    }
  }

  return false;
}

async function loadShepherdPrincipals(
  client: PoolClient,
  principalIds: string[],
): Promise<Map<string, ShepherdPrincipalRow>> {
  const unique = [...new Set(principalIds.map((id) => id.toLowerCase()))];
  const out = new Map<string, ShepherdPrincipalRow>();
  if (unique.length === 0) return out;
  const rows = await client.query<ShepherdPrincipalRow>(
    `SELECT id::text AS id,
            handle,
            kind,
            (COALESCE((metadata->>'internal')::boolean, false) = false
             AND COALESCE((metadata->>'hidden_until_configured')::boolean, false) = false
             AND kind <> 'group') AS visible_in_directory
       FROM principals
      WHERE id = ANY($1::uuid[])`,
    [unique],
  );
  for (const row of rows.rows) {
    out.set(lower(row.id), row);
  }
  return out;
}

function buildShepherdDescriptor(
  task: ShepherdTaskSnapshot,
  principal: ShepherdPrincipalRow | undefined,
  actor: ShepherdAckActor,
): { principalId: string; handle: string; source: string | null; kind?: string } {
  const shepherdId = String(task.shepherd_principal_id);
  const handle = principal?.handle || 'unknown';
  const source = task.shepherd_source ?? null;
  const callerId = actor.principalId ? lower(actor.principalId) : null;
  const scopes = actorScopes(actor);
  const canReadKind = Boolean(
    (callerId && callerId === lower(shepherdId))
    || (scopesSatisfy(scopes, 'principals:read') && principal?.visible_in_directory),
  );
  return {
    principalId: shepherdId,
    handle,
    source,
    ...(canReadKind && principal?.kind ? { kind: principal.kind } : {}),
  };
}

async function writeOverrideRecord(
  client: PoolClient,
  task: ShepherdTaskSnapshot,
  actor: ShepherdAckActor,
  options: ShepherdCheckOptions,
): Promise<void> {
  const shepherdPrincipalId = String(task.shepherd_principal_id);
  const shepherdSource = task.shepherd_source ?? null;
  const metadata = {
    act: options.act,
    shepherdPrincipalId,
    shepherdSource,
    ...(options.extraMetadata ?? {}),
  };
  let entryId: string | null = null;
  if (!options.skipStreamEntry) {
    const streamRes = await client.query<{ id: string }>(
      `INSERT INTO task_stream_entries
         (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
       VALUES ($1, 'system', 'shepherd.override', $2, $3, $4, TRUE)
       RETURNING id::text AS id`,
      [
        task.id,
        `Shepherd override recorded for ${options.act}`,
        actor.principalId ?? null,
        metadata,
      ],
    );
    entryId = streamRes.rows[0]?.id ?? null;
  }

  const isSession = isLoginSessionKind(actor.authMethod);
  await auditService.record({
    action: 'task.shepherd_override',
    actor: toAuditActor(actor),
    resourceType: 'task',
    resourceId: task.id,
    metadata: {
      ...metadata,
      streamEntryId: entryId,
      viaSession: isSession,
    },
  }, client);

  const event: FeedEventInput = {
    name: 'task.guidance',
    objectType: 'task',
    objectId: task.id,
    actorPrincipalId: actor.principalId ?? null,
    actorHandle: actor.handle ?? null,
    projectId: task.project_id ?? null,
    ownerPrincipalId: task.owner_principal_id ?? null,
    payload: {
      target: 'shepherd',
      reason: 'shepherd.override',
      act: options.act,
      entryId,
    },
  };
  if (options.deferFeedEvents) {
    options.deferFeedEvents.push(event);
  } else {
    await feedEventService.emit(client, event);
  }
}

class ShepherdAcknowledgeService {
  private isTaskEligible(task: ShepherdTaskSnapshot | undefined, options: ShepherdCheckOptions): task is ShepherdTaskSnapshot {
    if (!task || !task.shepherd_principal_id) return false;
    if (task.status === 'completed') return false;
    if (task.status === 'archived' && !options.allowArchived) return false;
    return true;
  }

  /**
   * Enforce the §3(a) shepherded-Task awareness step inside an open Task
   * transaction. Callers pass the locked (or pre-read in batch) Task row(s)
   * after authorization and validation and before any write.
   */
  async enforceInTransaction(
    client: PoolClient,
    task: ShepherdTaskSnapshot | undefined,
    actor: ShepherdAckActor | null | undefined,
    options: ShepherdCheckOptions,
  ): Promise<{ triggered: boolean }> {
    if (!this.isTaskEligible(task, options)) return { triggered: false };
    if (!actor || !actor.principalId) return { triggered: false };
    if (await isExemptFromShepherdStep(client, task, actor, options)) return { triggered: false };

    const principals = await loadShepherdPrincipals(client, [String(task.shepherd_principal_id)]);
    const principal = principals.get(lower(task.shepherd_principal_id));
    const descriptor = buildShepherdDescriptor(task, principal, actor);

    const isSession = isLoginSessionKind(actor.authMethod);
    const acknowledged = actor.acknowledgeShepherd === true && !isShepherdOnlyCaller(actor);
    if (!options.recordOnly && !isSession && !acknowledged) {
      throw new ShepherdAcknowledgeError(
        `This Task is shepherded by ${descriptor.handle}. Re-send with acknowledgeShepherd to proceed; the override is written to the Task timeline.`,
        {
          taskId: task.id,
          shepherd: descriptor,
          act: options.act,
          acknowledgeField: 'acknowledgeShepherd',
        },
      );
    }

    await writeOverrideRecord(client, task, actor, options);
    return { triggered: true };
  }

  /**
   * Whole-request enforcement for batch and blueprint setup doors: checks all
   * eligible writable Tasks BEFORE any write; refuses whole with 409 if any is
   * shepherded and unacknowledged, else writes one override per Task.
   */
  async enforceBatchInTransaction(
    client: PoolClient,
    tasks: ShepherdTaskSnapshot[],
    actor: ShepherdAckActor | null | undefined,
    options: ShepherdCheckOptions,
  ): Promise<{ triggeredTaskIds: string[] }> {
    if (!actor || !actor.principalId) return { triggeredTaskIds: [] };
    const seen = new Set<string>();
    const triggeredTasks: ShepherdTaskSnapshot[] = [];
    for (const task of tasks) {
      const idLower = lower(task.id);
      if (seen.has(idLower)) continue;
      seen.add(idLower);
      if (!this.isTaskEligible(task, options)) continue;
      if (await isExemptFromShepherdStep(client, task, actor, options)) continue;
      triggeredTasks.push(task);
    }
    if (triggeredTasks.length === 0) return { triggeredTaskIds: [] };

    const principals = await loadShepherdPrincipals(
      client,
      triggeredTasks.map((t) => String(t.shepherd_principal_id)),
    );
    const entries = triggeredTasks.map((t) => {
      const principal = principals.get(lower(t.shepherd_principal_id));
      return {
        taskId: t.id,
        shepherd: buildShepherdDescriptor(t, principal, actor),
      };
    });

    const isSession = isLoginSessionKind(actor.authMethod);
    const acknowledged = actor.acknowledgeShepherd === true && !isShepherdOnlyCaller(actor);
    if (!options.recordOnly && !isSession && !acknowledged) {
      const first = entries[0].shepherd;
      const message = entries.length === 1
        ? `This Task is shepherded by ${first.handle}. Re-send with acknowledgeShepherd to proceed; the override is written to the Task timeline.`
        : `${entries.length} Tasks are shepherded (${[...new Set(entries.map((e) => e.shepherd.handle))].join(', ')}). Re-send with acknowledgeShepherd to proceed; an override is written to each Task timeline.`;
      throw new ShepherdAcknowledgeError(message, {
        shepherd: first,
        tasks: entries,
        shepherdedTaskCount: entries.length,
        act: options.act,
        acknowledgeField: 'acknowledgeShepherd',
      });
    }

    if (!options.checkOnly) {
      for (let i = 0; i < triggeredTasks.length; i += 1) {
        await writeOverrideRecord(client, triggeredTasks[i], actor, options);
      }
    }
    return { triggeredTaskIds: triggeredTasks.map((t) => t.id) };
  }

  /** Helper when only a taskId is held (reads minimal columns with FOR UPDATE). */
  async enforceByTaskId(
    client: PoolClient,
    taskId: string,
    actor: ShepherdAckActor | null | undefined,
    options: ShepherdCheckOptions,
  ): Promise<{ triggered: boolean }> {
    const res = await client.query<ShepherdTaskSnapshot>(
      `SELECT id::text AS id,
              status,
              project_id::text AS project_id,
              shepherd_principal_id::text AS shepherd_principal_id,
              shepherd_source,
              owner_principal_id::text AS owner_principal_id,
              execution_service_id::text AS execution_service_id,
              intended_assignee_principal_id::text AS intended_assignee_principal_id,
              verifier_principal_id::text AS verifier_principal_id,
              archive_disposition
         FROM tasks
        WHERE id = $1
        FOR UPDATE`,
      [taskId],
    );
    return this.enforceInTransaction(client, res.rows[0], actor, options);
  }

  /**
   * Read-only descriptor helper for Dashboard or callers that want structured
   * refusal details without holding a lock.
   */
  async loadTaskShepherd(client: PoolClient, taskId: string): Promise<ShepherdTaskSnapshot | undefined> {
    const res = await client.query<ShepherdTaskSnapshot>(
      `SELECT id::text AS id,
              status,
              project_id::text AS project_id,
              shepherd_principal_id::text AS shepherd_principal_id,
              shepherd_source,
              owner_principal_id::text AS owner_principal_id,
              execution_service_id::text AS execution_service_id,
              intended_assignee_principal_id::text AS intended_assignee_principal_id,
              verifier_principal_id::text AS verifier_principal_id,
              archive_disposition
         FROM tasks
        WHERE id = $1`,
      [taskId],
    );
    return res.rows[0];
  }
}

export const shepherdAcknowledgeService = new ShepherdAcknowledgeService();
