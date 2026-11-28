/**
 * ServiceAndBlueprintChangeTargets.ts — Tranche-1 (F2-MAIN S1) change targets
 * for Connector/Service lifecycle (`service.lifecycle`, E699), knowledge source
 * retirement/deletion (`knowledge.source_retire`, E700 & Check Note N4), and
 * Blueprint publication/rejection/retirement (`blueprint.lifecycle`, E711).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import { BlueprintRegistryService, type BlueprintReader } from './BlueprintRegistryService';
import { BlueprintError } from '../utils/blueprintDocument';
import { jsonBodyOptions } from '../utils/jsonBodyTypes';
import { KNOWLEDGE_BOARD_SOURCE_SLUG, isKnowledgeSourceRecord } from './KnowledgeSourcePolicy';
import { readAccessGrants } from './KnowledgeSourceAccess';
import { ServiceRegistryError, serviceRegistry } from './ServiceRegistry';
import { defineChangeTarget } from '../utils/changeTargetTable';
import { isAcceptedOperation } from '../utils/changeTargetOperations';

export const SERVICE_LIFECYCLE_TARGET = 'service.lifecycle' as const;
export const KNOWLEDGE_SOURCE_RETIRE_TARGET = 'knowledge.source_retire' as const;
export const BLUEPRINT_LIFECYCLE_TARGET = 'blueprint.lifecycle' as const;

export const SERVICE_LIFECYCLE_FIELDS = ['operation', 'version', 'expectedRevision'] as const;
export const BLUEPRINT_LIFECYCLE_FIELDS = ['operation', 'version', 'note'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const SERVICE_LIFECYCLE_OPERATIONS = ['retire', 'delete', 'descriptor_retire'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const KNOWLEDGE_SOURCE_RETIRE_OPERATIONS = ['retire', 'delete', 'descriptor_retire'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const BLUEPRINT_LIFECYCLE_OPERATIONS = ['publish', 'reject', 'retire'] as const;

const blueprintRegistry = new BlueprintRegistryService(jsonBodyOptions);

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function lower(value: string): string {
  return value.toLowerCase();
}

function refuse(
  status: number,
  code: string,
  message: string,
  subject: Subject,
  clause: string,
  rule: string,
  extra: Record<string, unknown> = {},
): ApprovalError {
  return new ApprovalError(status, code, message, {
    kind: 'change',
    clause: `section ${clause}`,
    subject,
    rule,
    ...extra,
  });
}

function onlyKeys(
  obj: Record<string, unknown>,
  targetType: string,
  allowed: readonly string[],
  subject: Subject = 'requester',
): void {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k)).sort();
  if (extra.length > 0) {
    throw refuse(
      422,
      'UNKNOWN_FIELD',
      `unknown field on ${targetType}: ${extra.join(', ')}`,
      subject,
      '3.7',
      `${targetType} admits only ${allowed.join(', ')}`,
      { fields: extra },
    );
  }
}

async function readServiceLifecycleStats(serviceId: string): Promise<{
  principalId: string | null;
  liveKeyCount: number;
  liveAgentCount: number;
  appointedMain: boolean;
}> {
  const svcRow = (
    await pool.query('SELECT principal_id FROM services WHERE id = $1', [serviceId])
  ).rows[0];
  const servicePrincipalId: string | null = svcRow?.principal_id ? lower(String(svcRow.principal_id)) : null;
  if (!servicePrincipalId) {
    return { principalId: null, liveKeyCount: 0, liveAgentCount: 0, appointedMain: false };
  }
  const [keysRes, agentsRes, mainRes] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS c
         FROM principal_credentials
        WHERE principal_id = $1
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())`,
      [servicePrincipalId],
    ),
    pool.query(
      `WITH RECURSIVE sub AS (
         SELECT id, kind, status FROM principals WHERE parent_principal_id = $1
         UNION ALL
         SELECT p.id, p.kind, p.status FROM principals p JOIN sub s ON p.parent_principal_id = s.id
       )
       SELECT COUNT(*)::int AS c FROM sub WHERE status = 'active'`,
      [servicePrincipalId],
    ),
    pool.query(
      `SELECT (owner_control_account_id IS NOT NULL) AS owner_control FROM principals WHERE id = $1`,
      [servicePrincipalId],
    ),
  ]);
  return {
    principalId: servicePrincipalId,
    liveKeyCount: Number(keysRes.rows[0]?.c ?? 0),
    liveAgentCount: Number(agentsRes.rows[0]?.c ?? 0),
    appointedMain: Boolean(mainRes.rows[0]?.owner_control),
  };
}

async function readKnowledgeSourceEndsFacts(serviceId: string): Promise<{
  compartmentGrantCount: number;
  serviceGrantCount: number;
  attachedRepositories: Array<{ id: string; repositoryKey: string; displayName: string }>;
  attachmentCount: number;
  projectsReadingIt: string[];
}> {
  const [compGrants, svcGrantRes, reposRes] = await Promise.all([
    readAccessGrants(pool, serviceId, null),
    pool.query(
      `SELECT COUNT(*)::int AS c
         FROM grants
        WHERE resource_type = 'service'
          AND resource_id = $1
          AND (expires_at IS NULL OR expires_at > NOW())`,
      [serviceId],
    ),
    pool.query(
      `SELECT id, url, display_name
         FROM knowledge_repositories
        WHERE service_id = $1
          AND state <> 'unregistered'
        ORDER BY url`,
      [serviceId],
    ),
  ]);
  const repoIds = reposRes.rows.map((r: any) => String(r.id));
  const attachmentsRes = repoIds.length > 0
    ? await pool.query(
        `SELECT repository_id, target_type, target_id
           FROM knowledge_repository_attachments
          WHERE repository_id = ANY($1::uuid[])`,
        [repoIds],
      )
    : { rows: [] as any[] };

  const projectSet = new Set<string>();
  for (const g of compGrants) {
    if (g.project_id) projectSet.add(lower(String(g.project_id)));
  }
  for (const a of attachmentsRes.rows) {
    if (a.target_type === 'project' && a.target_id) {
      projectSet.add(lower(String(a.target_id)));
    }
  }

  return {
    compartmentGrantCount: compGrants.length,
    serviceGrantCount: Number(svcGrantRes.rows[0]?.c ?? 0),
    attachedRepositories: reposRes.rows.map((r: any) => ({
      id: lower(String(r.id)),
      repositoryKey: String(r.url),
      displayName: String(r.display_name),
    })),
    attachmentCount: attachmentsRes.rows.length,
    projectsReadingIt: [...projectSet].sort(),
  };
}

function validateServiceLifecycleOperation(
  targetType: typeof SERVICE_LIFECYCLE_TARGET | typeof KNOWLEDGE_SOURCE_RETIRE_TARGET,
  service: { id: string; slug: string; status: string; revision: string },
  change: Record<string, unknown>,
): { operation: 'retire' | 'delete' | 'descriptor_retire'; expectedRevision: string; version?: number } {
  onlyKeys(change, targetType, SERVICE_LIFECYCLE_FIELDS);
  const op = change.operation;
  if (!isAcceptedOperation(targetType === SERVICE_LIFECYCLE_TARGET ? SERVICE_LIFECYCLE_OPERATIONS : KNOWLEDGE_SOURCE_RETIRE_OPERATIONS, op)) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      `a ${targetType} change requires operation 'retire', 'delete', or 'descriptor_retire'`,
      'requester',
      '3.7',
      'operation is retire, delete, or descriptor_retire',
      { field: 'operation' },
    );
  }
  let expectedRevision = String(service.revision);
  if (change.expectedRevision !== undefined && change.expectedRevision !== null) {
    if (typeof change.expectedRevision !== 'string' || change.expectedRevision.trim().length === 0) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'expectedRevision must be a non-empty revision string',
        'requester',
        '3.7',
        'expectedRevision is the Service revision',
        { field: 'expectedRevision' },
      );
    }
    if (change.expectedRevision.trim() !== String(service.revision)) {
      throw refuse(
        409,
        'REVISION_CONFLICT',
        `expectedRevision ${change.expectedRevision} does not match current revision ${service.revision}`,
        'target',
        '3.7',
        'expectedRevision matches the Service current revision',
        { expectedRevision: change.expectedRevision, currentRevision: service.revision },
      );
    }
    expectedRevision = change.expectedRevision.trim();
  }
  if (op === 'retire' && service.status === 'retired') {
    throw refuse(
      409,
      'ALREADY_RETIRED',
      `Service '${service.slug}' is already retired`,
      'target',
      '3.7',
      'a retire change targets an unretired Service',
    );
  }
  if (op === 'descriptor_retire') {
    if (typeof change.version !== 'number' || !Number.isInteger(change.version) || change.version < 1) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'descriptor_retire requires a positive integer version',
        'requester',
        '3.7',
        'descriptor_retire names the descriptor version',
        { field: 'version' },
      );
    }
    return { operation: op, expectedRevision, version: change.version };
  }
  if (change.version !== undefined && change.version !== null) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      `version is only valid when operation is 'descriptor_retire'`,
      'requester',
      '3.7',
      'only descriptor_retire carries version',
      { field: 'version' },
    );
  }
  return { operation: op, expectedRevision };
}

export async function resolveServiceLifecycleFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to ask for a service.lifecycle change: root or an administrator files it',
      'requester',
      '4.1',
      'service.lifecycle is filed by root or an administrator',
      { tier: ctx.tier },
    );
  }
  if (typeof input.targetId !== 'string' || input.targetId.trim().length === 0) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'a service.lifecycle change names its Service in targetId',
      'requester',
      '3.7',
      'the service.lifecycle target is one Service',
    );
  }
  let service: Awaited<ReturnType<typeof serviceRegistry.getByIdOrSlug>>;
  try {
    service = await serviceRegistry.getByIdOrSlug(input.targetId.trim());
  } catch (e) {
    if (e instanceof ServiceRegistryError && e.status === 404) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'the Service resolves to no Service', 'target', '4.2', 'the target is a Service');
    }
    throw e;
  }
  if (await serviceRegistry.isKnowledgeSource(service)) {
    throw refuse(
      422,
      'USE_KNOWLEDGE_SOURCE_RETIRE',
      `Service '${service.slug}' is a knowledge source: file knowledge.source_retire instead of service.lifecycle`,
      'target',
      '3.7',
      'a knowledge source retire or delete is filed as knowledge.source_retire',
      { targetType: KNOWLEDGE_SOURCE_RETIRE_TARGET, serviceId: lower(service.id) },
    );
  }
  const { operation, expectedRevision, version } = validateServiceLifecycleOperation(SERVICE_LIFECYCLE_TARGET, service, change);
  if (operation === 'descriptor_retire' && version !== undefined) {
    const verRow = (
      await pool.query(
        'SELECT version, retired_at FROM service_descriptor_versions WHERE service_id = $1 AND version = $2',
        [service.id, version],
      )
    ).rows[0];
    if (!verRow) {
      throw refuse(
        404,
        'TARGET_NOT_FOUND',
        `descriptor version ${version} not found on Service '${service.slug}'`,
        'target',
        '4.2',
        'the descriptor version exists on the Service',
      );
    }
    if (verRow.retired_at !== null) {
      throw refuse(
        409,
        'ALREADY_RETIRED',
        `descriptor version ${version} on Service '${service.slug}' is already retired`,
        'target',
        '3.7',
        'descriptor_retire targets an active descriptor version',
      );
    }
  }
  const stats = await readServiceLifecycleStats(service.id);
  const serviceId = lower(service.id);
  return {
    targetType: SERVICE_LIFECYCLE_TARGET,
    targetId: serviceId,
    targetObjects: null,
    grantee: null,
    before: {
      status: service.status,
      revision: service.revision,
      kind: service.kind,
      ...(version !== undefined ? { descriptorVersion: version, descriptorRetired: false } : {}),
    },
    requested: {
      operation,
      expectedRevision,
      ...(version !== undefined ? { version } : {}),
    },
    facts: {
      serviceId,
      slug: service.slug,
      name: service.name,
      kind: service.kind,
      status: service.status,
      revision: service.revision,
      principalId: stats.principalId,
      liveKeyCount: stats.liveKeyCount,
      liveAgentCount: stats.liveAgentCount,
      appointedMain: stats.appointedMain,
      operation,
      ...(version !== undefined ? { version } : {}),
    },
    objects: [{ objectId: `service:${serviceId}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `service.lifecycle (${operation}) of ${service.slug}`,
  };
}

export async function resolveKnowledgeSourceRetireFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  const absent = () =>
    refuse(
      404,
      'TARGET_NOT_FOUND',
      'the knowledge source resolves to no Service',
      'target',
      '4.2',
      'the target is a Service the filer reads',
    );
  if (typeof input.targetId !== 'string' || input.targetId.trim().length === 0) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'a knowledge.source_retire change names its Service in targetId',
      'requester',
      '3.7',
      'the knowledge.source_retire target is one Service',
    );
  }
  let service: Awaited<ReturnType<typeof serviceRegistry.getByIdOrSlug>>;
  try {
    service = await serviceRegistry.getByIdOrSlug(input.targetId.trim());
  } catch (e) {
    if (e instanceof ServiceRegistryError && e.status === 404) {
      throw absent();
    }
    throw e;
  }
  const serviceId = lower(service.id);
  if (ctx.tier === 'user' && service.slug !== KNOWLEDGE_BOARD_SOURCE_SLUG) {
    const readable = (await authorizationRepository.authorizedIds(ctx.filer, 'service', [serviceId], 'read')).has(serviceId);
    if (!readable) throw absent();
  }
  if (!(await serviceRegistry.isKnowledgeSource(service))) {
    throw refuse(
      422,
      'NOT_A_KNOWLEDGE_SOURCE',
      `Service '${service.slug}' is not a knowledge source: file service.lifecycle instead`,
      'target',
      '3.7',
      'knowledge.source_retire targets a knowledge source only',
      { targetType: SERVICE_LIFECYCLE_TARGET, serviceId },
    );
  }
  const { operation, expectedRevision, version } = validateServiceLifecycleOperation(
    KNOWLEDGE_SOURCE_RETIRE_TARGET,
    service,
    change,
  );
  if (operation === 'descriptor_retire' && version !== undefined) {
    const verRow = (
      await pool.query(
        'SELECT version, retired_at FROM service_descriptor_versions WHERE service_id = $1 AND version = $2',
        [service.id, version],
      )
    ).rows[0];
    if (!verRow) {
      throw refuse(
        404,
        'TARGET_NOT_FOUND',
        `descriptor version ${version} not found on Service '${service.slug}'`,
        'target',
        '4.2',
        'the descriptor version exists on the Service',
      );
    }
    if (verRow.retired_at !== null) {
      throw refuse(
        409,
        'ALREADY_RETIRED',
        `descriptor version ${version} on Service '${service.slug}' is already retired`,
        'target',
        '3.7',
        'descriptor_retire targets an active descriptor version',
      );
    }
  }
  const ends = await readKnowledgeSourceEndsFacts(serviceId);
  const isBoard = service.slug === KNOWLEDGE_BOARD_SOURCE_SLUG;
  const warning = isBoard
    ? 'This is the built-in board knowledge source. Retiring or deleting it is irreversible and permanently removes Reports, Tasks and Skills from knowledge search.'
    : 'Retiring or deleting a knowledge source is irreversible.';
  return {
    targetType: KNOWLEDGE_SOURCE_RETIRE_TARGET,
    targetId: serviceId,
    targetObjects: null,
    grantee: null,
    before: {
      status: service.status,
      revision: service.revision,
      kind: service.kind,
      builtIn: isBoard,
      ...(version !== undefined ? { descriptorVersion: version, descriptorRetired: false } : {}),
    },
    requested: {
      operation,
      expectedRevision,
      ...(version !== undefined ? { version } : {}),
    },
    facts: {
      serviceId,
      slug: service.slug,
      name: service.name,
      kind: service.kind,
      status: service.status,
      revision: service.revision,
      operation,
      ...(version !== undefined ? { version } : {}),
      builtIn: isBoard,
      irreversible: true,
      ...(isBoard ? { removesFromKnowledgeSearch: ['Reports', 'Tasks', 'Skills'] } : {}),
      warning,
      ends,
    },
    objects: [{ objectId: `service:${serviceId}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `knowledge.source_retire (${operation}) of ${service.slug}`,
  };
}

export async function serviceOrKnowledgeRetireStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const svc = (
    await client.query(
      'SELECT id, status, revision FROM services WHERE id = $1 FOR UPDATE',
      [row.target_id],
    )
  ).rows[0];
  if (!svc) return 'the Service no longer exists';
  if (before.revision !== undefined && String(svc.revision) !== String(before.revision)) {
    return 'the Service revision changed';
  }
  if (before.status !== undefined && String(svc.status) !== String(before.status)) {
    return 'the Service status changed';
  }
  if (requested.operation === 'descriptor_retire') {
    const ver = (
      await client.query(
        'SELECT retired_at FROM service_descriptor_versions WHERE service_id = $1 AND version = $2 FOR UPDATE',
        [row.target_id, requested.version],
      )
    ).rows[0];
    if (!ver) return 'the descriptor version no longer exists';
    if (ver.retired_at !== null) return 'the descriptor version was retired meanwhile';
  }
  return null;
}

export async function applyServiceOrKnowledgeRetireTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const targetId = String(row.target_id);
  const targetType = String(row.target_type);
  const svcRow = (
    await client.query(
      `SELECT s.id, s.slug, s.status, s.revision, s.knowledge_query_endpoint,
              EXISTS (SELECT 1 FROM knowledge_source_registrations r WHERE r.service_id = s.id) AS has_reg
         FROM services s
        WHERE s.id = $1
        FOR UPDATE`,
      [targetId],
    )
  ).rows[0];
  if (!svcRow) {
    throw refuse(409, 'EDIT_STALE', 'the Service no longer exists', 'decider', '6', 'the target still exists at apply');
  }
  const isKs = isKnowledgeSourceRecord({
    slug: svcRow.slug,
    knowledge_query_endpoint: svcRow.knowledge_query_endpoint,
    hasKnowledgeRegistration: Boolean(svcRow.has_reg),
  });
  if (targetType === SERVICE_LIFECYCLE_TARGET && isKs) {
    throw refuse(
      422,
      'USE_KNOWLEDGE_SOURCE_RETIRE',
      'this Service is a knowledge source and must be retired or deleted via knowledge.source_retire',
      'decider',
      '3.7',
      'a knowledge source uses knowledge.source_retire',
    );
  }
  if (targetType === KNOWLEDGE_SOURCE_RETIRE_TARGET && !isKs) {
    throw refuse(
      422,
      'NOT_A_KNOWLEDGE_SOURCE',
      'this Service is not a knowledge source',
      'decider',
      '3.7',
      'knowledge.source_retire applies only to knowledge sources',
    );
  }
  const auditMetadata: Record<string, unknown> = {
    approvalId: String(row.id),
    kind: 'change',
    targetType,
    deciderStanding: input.deciderStanding,
    stepUp: input.stepUp,
    evidence: input.evidence,
  };
  try {
    if (approved.operation === 'retire') {
      const updated = await serviceRegistry.retireService(
        targetId,
        String(approved.expectedRevision ?? svcRow.revision),
        input.deciderPrincipalId,
        { transaction: client, auditMetadata },
        actor,
      );
      return {
        after: { status: updated.status, revision: updated.revision },
        effect: { serviceId: lower(updated.id), operation: 'retire', status: updated.status, revision: updated.revision },
        revertAt: null,
      };
    }
    if (approved.operation === 'descriptor_retire') {
      const res = await serviceRegistry.retireDescriptorVersion(
        targetId,
        Number(approved.version),
        input.deciderPrincipalId,
        { transaction: client, auditMetadata },
        actor,
      );
      const afterSvc = (
        await client.query('SELECT revision FROM services WHERE id = $1', [targetId])
      ).rows[0];
      const newRevision = String(afterSvc?.revision ?? svcRow.revision);
      return {
        after: { revision: newRevision, descriptorVersion: res.version, descriptorRetired: true },
        effect: {
          serviceId: lower(targetId),
          operation: 'descriptor_retire',
          version: res.version,
          revision: newRevision,
        },
        revertAt: null,
      };
    }
    await serviceRegistry.delete(targetId, { transaction: client, auditMetadata }, actor);
    return {
      after: { status: 'deleted', deleted: true },
      effect: { serviceId: lower(targetId), operation: 'delete', deleted: true },
      revertAt: null,
    };
  } catch (e) {
    if (e instanceof ServiceRegistryError) {
      throw refuse(e.status, e.code, e.message, 'decider', '3.7', e.message);
    }
    throw e;
  }
}

export async function resolveBlueprintLifecycleFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  if (typeof input.targetId !== 'string' || input.targetId.trim().length === 0) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'a blueprint.lifecycle change names its Blueprint in targetId',
      'requester',
      '3.7',
      'the blueprint.lifecycle target is one Blueprint',
    );
  }
  let parent: any;
  try {
    const reader: BlueprintReader = {
      actor: ctx.filer,
      audit: ctx.actor,
      rootSession: ctx.tier === 'root',
    };
    parent = await blueprintRegistry.resolve(input.targetId.trim(), reader, 'read', pool, false);
  } catch (e) {
    if (e instanceof BlueprintError && e.status === 404) {
      throw refuse(
        404,
        'TARGET_NOT_FOUND',
        'the Blueprint resolves to no Blueprint',
        'target',
        '4.2',
        'the target is a Blueprint the filer reads',
      );
    }
    throw e;
  }
  onlyKeys(change, BLUEPRINT_LIFECYCLE_TARGET, BLUEPRINT_LIFECYCLE_FIELDS);
  const op = change.operation;
  if (!isAcceptedOperation(BLUEPRINT_LIFECYCLE_OPERATIONS, op)) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "a blueprint.lifecycle change requires operation 'publish', 'reject', or 'retire'",
      'requester',
      '3.7',
      'operation is publish, reject, or retire',
      { field: 'operation' },
    );
  }
  if (typeof change.version !== 'number' || !Number.isInteger(change.version) || change.version < 1) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'a blueprint.lifecycle change requires a positive integer version',
      'requester',
      '3.7',
      'version is a positive integer',
      { field: 'version' },
    );
  }
  const version = change.version;
  let note: string | undefined;
  if (op === 'reject') {
    if (typeof change.note !== 'string' || !change.note.trim() || change.note.length > 2000) {
      throw refuse(
        422,
        'BLUEPRINT_NOTE_REQUIRED',
        'A rejection note of 1..2000 characters is required',
        'requester',
        '3.7',
        'rejecting a Blueprint version requires a non-empty note',
        { field: 'note' },
      );
    }
    note = change.note.trim();
  } else if (change.note !== undefined && change.note !== null) {
    if (typeof change.note !== 'string' || change.note.length > 2000) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'note must be a string of at most 2000 characters',
        'requester',
        '3.7',
        'note is at most 2000 characters',
        { field: 'note' },
      );
    }
    if (change.note.trim()) note = change.note.trim();
  }

  const verRow = (
    await pool.query(
      'SELECT id, version, status, author_principal_id, status_note FROM blueprint_versions WHERE blueprint_id = $1 AND version = $2',
      [parent.id, version],
    )
  ).rows[0];
  if (!verRow) {
    throw refuse(
      404,
      'TARGET_NOT_FOUND',
      `version ${version} not found on Blueprint '${parent.key}'`,
      'target',
      '4.2',
      'the Blueprint version exists',
    );
  }
  const requiredStatus = op === 'retire' ? 'published' : 'review';
  if (String(verRow.status) !== requiredStatus) {
    throw refuse(
      409,
      'BLUEPRINT_VERSION_STATE',
      `Required version state: ${requiredStatus}`,
      'target',
      '3.7',
      `${op} requires version status ${requiredStatus}`,
      { currentStatus: verRow.status, requiredStatus },
    );
  }
  const blueprintId = lower(String(parent.id));
  const nextStatus = op === 'publish' ? 'published' : op === 'reject' ? 'draft' : 'retired';
  return {
    targetType: BLUEPRINT_LIFECYCLE_TARGET,
    targetId: blueprintId,
    targetObjects: null,
    grantee: null,
    before: {
      version,
      status: String(verRow.status),
      authorPrincipalId: verRow.author_principal_id ? lower(String(verRow.author_principal_id)) : null,
    },
    requested: {
      operation: op,
      version,
      status: nextStatus,
      ...(note ? { note } : {}),
    },
    facts: {
      blueprintId,
      key: String(parent.key),
      version,
      operation: op,
      currentStatus: String(verRow.status),
      authorPrincipalId: verRow.author_principal_id ? lower(String(verRow.author_principal_id)) : null,
      ...(note ? { note } : {}),
    },
    objects: [{ objectId: `blueprint:${blueprintId}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `blueprint.lifecycle (${op} v${version}) of ${parent.key}`,
  };
}

export async function blueprintLifecycleStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const ver = (
    await client.query(
      'SELECT status FROM blueprint_versions WHERE blueprint_id = $1 AND version = $2 FOR UPDATE',
      [row.target_id, requested.version],
    )
  ).rows[0];
  if (!ver) return 'the Blueprint version no longer exists';
  if (before.status !== undefined && String(ver.status) !== String(before.status)) {
    return 'the Blueprint version status changed';
  }
  return null;
}

export async function applyBlueprintLifecycleTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const blueprintId = String(row.target_id);
  const version = Number(approved.version);
  const op = approved.operation as 'publish' | 'reject' | 'retire';
  const verRow = (
    await client.query(
      'SELECT author_principal_id FROM blueprint_versions WHERE blueprint_id = $1 AND version = $2 FOR UPDATE',
      [blueprintId, version],
    )
  ).rows[0];
  if (!verRow) {
    throw refuse(409, 'EDIT_STALE', 'the Blueprint version no longer exists', 'decider', '6', 'the target still exists at apply');
  }
  if (op === 'publish' && verRow.author_principal_id && lower(String(verRow.author_principal_id)) === lower(String(input.deciderPrincipalId))) {
    throw refuse(
      403,
      'BLUEPRINT_SELF_REVIEW_REFUSED',
      'Publication requires independent judgement',
      'decider',
      '5.5',
      'Publication requires a decider other than the version author',
    );
  }
  const deciderAuth: AuthorizationActor = input.deciderRequest?.authorization?.authenticated
    ? {
        ...input.deciderRequest.authorization,
        role: input.deciderStanding === 'root' ? 'root' : 'admin',
      }
    : {
        authenticated: true,
        principalId: input.deciderPrincipalId,
        role: input.deciderStanding === 'root' ? 'root' : 'admin',
        scopes: input.deciderScopes ?? ['blueprints:admin', 'blueprints:read', 'blueprints:write'],
      };
  const caller: BlueprintReader = {
    actor: deciderAuth,
    audit: actor,
    rootSession: input.deciderStanding === 'root',
  };
  const auditMetadata: Record<string, unknown> = {
    approvalId: String(row.id),
    kind: 'change',
    targetType: BLUEPRINT_LIFECYCLE_TARGET,
    deciderStanding: input.deciderStanding,
    stepUp: input.stepUp,
    evidence: input.evidence,
  };
  try {
    const res = await blueprintRegistry.transition(
      blueprintId,
      version,
      op,
      caller,
      approved.note,
      { transaction: client, auditMetadata },
    );
    return {
      after: {
        version: res.version,
        status: res.status,
        ...(res.supersededVersion !== null ? { supersededVersion: res.supersededVersion } : {}),
      },
      effect: {
        blueprintId: lower(String(res.id)),
        version: res.version,
        operation: op,
        status: res.status,
        supersededVersion: res.supersededVersion,
      },
      revertAt: null,
    };
  } catch (e) {
    if (e instanceof BlueprintError) {
      throw refuse(e.status, e.code, e.message, 'decider', '3.7', e.message);
    }
    throw e;
  }
}

export function registerServiceAndBlueprintChangeTargets(): void {
  defineChangeTarget({
    type: SERVICE_LIFECYCLE_TARGET,
    family: 'service',
    actIds: ['B1', 'B2', 'B3'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with services:admin, with step-up.',
    },
    storedSession: true,
    objectType: 'service',
    fields: [...SERVICE_LIFECYCLE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Retire or delete a Connector or Service, or retire a descriptor version',
    resolve: resolveServiceLifecycleFiling,
    stale: serviceOrKnowledgeRetireStaleReason,
    apply: applyServiceOrKnowledgeRetireTarget,
  });

  defineChangeTarget({
    type: KNOWLEDGE_SOURCE_RETIRE_TARGET,
    family: 'knowledge',
    actIds: ['A-26', 'X8', 'X9', 'X10'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with services:admin, with step-up.',
    },
    storedSession: true,
    objectType: 'service',
    fields: [...SERVICE_LIFECYCLE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Retire or delete a knowledge source Service, or retire one of its descriptor versions',
    resolve: resolveKnowledgeSourceRetireFiling,
    stale: serviceOrKnowledgeRetireStaleReason,
    apply: applyServiceOrKnowledgeRetireTarget,
  });

  defineChangeTarget({
    type: BLUEPRINT_LIFECYCLE_TARGET,
    family: 'blueprint',
    actIds: ['A-19', 'A-20', 'A-21'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      requiredScopes: ['blueprints:admin'],
      rule: 'Root, or an administrator other than the version author signed in to the dashboard with blueprints:admin, with step-up.',
    },
    storedSession: true,
    objectType: 'blueprint',
    fields: [...BLUEPRINT_LIFECYCLE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'never_self_decided_by_requester',
      caseC: 'none',
    },
    built: true,
    summary: 'Publish, reject, or retire a Blueprint version',
    resolve: resolveBlueprintLifecycleFiling,
    stale: blueprintLifecycleStaleReason,
    apply: applyBlueprintLifecycleTarget,
  });
}

registerServiceAndBlueprintChangeTargets();
