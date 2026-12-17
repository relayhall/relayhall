import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { authorizationService, type AuthorizationActor, type AuthorizationGrant } from './AuthorizationService';
import { mapResource } from './AuthorizationRepository';
import {
  canonicalJson,
  sha256Hex,
  type BoardObjectKind,
} from './BoardPublicationSigner';

export type Queryable = Pick<PoolClient, 'query'>;

export interface BoardPublicationDeploymentConfig {
  deploymentId: string;
  sourceId: string;
  connectorPrincipalId: string;
  brokerServiceId: string | null;
  enabled: boolean;
  policyGeneration: number;
  authzGeneration: number;
  approvedProjectIds: string[];
  compartmentMap: Record<string, string>;
  capabilityTtlSeconds: number;
  grantTtlSeconds: number;
}

export interface ApprovedTaskProjection {
  kind: 'task';
  id: string;
  projectId: string;
  compartmentId: string;
  title: string;
  description: string | null;
  status: string;
  priority: string | null;
  tags: string[];
  subtasks: Array<{ text: string; status: string }>;
  definitionOfDone: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ApprovedReportProjection {
  kind: 'report';
  id: string;
  projectId: string;
  compartmentId: string;
  title: string;
  summary: string | null;
  content: string;
  tags: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ApprovedProjectPhaseProjection {
  id: string;
  name: string;
  goal: string | null;
  status: string;
  position: number;
}

export interface ApprovedProjectCharterProjection {
  content: string;
  contentHash: string | null;
  version: number | null;
  updatedAt: string | null;
}

export interface ApprovedProjectProjection {
  kind: 'project';
  id: string;
  projectId: string;
  compartmentId: string;
  name: string;
  description: string | null;
  goal: string | null;
  status: string;
  phases: ApprovedProjectPhaseProjection[];
  charter: ApprovedProjectCharterProjection | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export type ApprovedBoardProjection =
  | ApprovedTaskProjection
  | ApprovedReportProjection
  | ApprovedProjectProjection;

export type BoardEligibilityOutcome =
  | {
      eligible: true;
      kind: BoardObjectKind;
      objectId: string;
      projectId: string;
      compartmentId: string;
      sourceRevision: string;
      payloadDigest: string;
      projection: ApprovedBoardProjection;
    }
  | {
      eligible: false;
      kind: BoardObjectKind;
      objectId: string;
      reason: string;
      currentProjectId: string | null;
      sourceRevision: string;
    };

const SYNTHETIC_PROJECT_READER_ID = '00000000-0000-4000-8000-00000000b0a7';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? String(val) : d.toISOString();
}

function projectInheritedAudience(projectId: string): {
  actor: AuthorizationActor;
  grants: AuthorizationGrant[];
} {
  return {
    actor: {
      principalId: SYNTHETIC_PROJECT_READER_ID,
      handle: 'synthetic-project-inherited-reader',
      role: 'user',
      scopes: ['projects:read', 'tasks:read', 'reports:read'],
      authenticated: true,
      delegation: null,
    },
    grants: [
      {
        resourceType: 'project',
        resourceId: projectId.toLowerCase(),
        verb: 'read',
        expiresAt: null,
      },
    ],
  };
}

export function resolveApprovedCompartment(
  config: Pick<BoardPublicationDeploymentConfig, 'approvedProjectIds' | 'compartmentMap'>,
  projectId: string | null | undefined,
): string | null {
  if (!projectId) return null;
  const norm = projectId.toLowerCase();
  if (!UUID_RE.test(norm)) return null;
  const approved = config.approvedProjectIds.some((id) => id.toLowerCase() === norm);
  if (!approved) return null;
  const mapped = Object.entries(config.compartmentMap).find(([k]) => k.toLowerCase() === norm)?.[1];
  if (!mapped || mapped.toLowerCase() !== norm) return null;
  return norm;
}

function normalizeTaskSubtasks(raw: unknown): Array<{ text: string; status: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map((entry) => ({
      text: String(entry.text ?? ''),
      status: String(entry.status ?? (entry.completed === true ? 'completed' : 'empty')),
    }));
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

function normalizeDefinitionOfDone(raw: unknown): string[] {
  if (typeof raw === 'string' && raw.trim()) return [raw];
  return normalizeStringArray(raw);
}

function taskRowEligibleForProject(
  row: Record<string, unknown>,
  projectId: string,
): { ok: true; depTuple: string } | { ok: false; reason: string } {
  const rowProjectId = row.project_id ? String(row.project_id).toLowerCase() : null;
  if (row.archived_at !== null && row.archived_at !== undefined) {
    return { ok: false, reason: 'archived' };
  }
  if (String(row.status ?? '').toLowerCase() === 'archived') {
    return { ok: false, reason: 'archived' };
  }
  if (!rowProjectId || rowProjectId !== projectId) {
    return { ok: false, reason: 'project_mismatch' };
  }
  if (String(row.project_status ?? '') !== 'active') {
    return { ok: false, reason: 'project_inactive' };
  }
  if (row.phase_id !== null && row.phase_id !== undefined) {
    if (!row.phase_exists) return { ok: false, reason: 'missing_phase' };
    if (String(row.phase_project_id ?? '').toLowerCase() !== projectId) {
      return { ok: false, reason: 'cross_project_phase' };
    }
    if (Boolean(row.phase_restricted_access)) {
      return { ok: false, reason: 'restricted_phase' };
    }
  }
  if (Boolean(row.restricted_access)) {
    return { ok: false, reason: 'restricted_task' };
  }
  const { actor, grants } = projectInheritedAudience(projectId);
  const resource = mapResource('task', {
    ...row,
    project_id: rowProjectId,
  });
  const decision = authorizationService.authorizeResource(actor, 'read', resource, grants);
  if (!decision.allowed || decision.basis !== 'inherited-project-grant') {
    return { ok: false, reason: 'not_project_inherited' };
  }
  const depTuple = `${String(row.id).toLowerCase()}:${String(row.updated_at ?? '')}:${Boolean(row.restricted_access)}:${Boolean(row.phase_restricted_access)}`;
  return { ok: true, depTuple };
}

function reportRowEligibleForProject(
  row: Record<string, unknown>,
  projectId: string,
): { ok: true; depTuple: string } | { ok: false; reason: string } {
  if (row.deleted_at !== null && row.deleted_at !== undefined) {
    return { ok: false, reason: 'deleted' };
  }
  if (String(row.status ?? '').toLowerCase() === 'archived') {
    return { ok: false, reason: 'archived' };
  }
  if (String(row.visibility ?? '') !== 'default') {
    return { ok: false, reason: 'non_default_visibility' };
  }
  const rowProjectId = row.project_id ? String(row.project_id).toLowerCase() : null;
  if (!rowProjectId || rowProjectId !== projectId) {
    return { ok: false, reason: 'project_mismatch' };
  }
  if (String(row.project_status ?? '') !== 'active') {
    return { ok: false, reason: 'project_inactive' };
  }
  if (Boolean(row.auto_promoted) && String(row.source_outpost_visibility_tier ?? '') === 'assigned-only') {
    return { ok: false, reason: 'assigned_only_promotion' };
  }
  if (Boolean(row.auto_promoted) && !row.source_task_id) {
    return { ok: false, reason: 'missing_promotion_source_task' };
  }
  return {
    ok: true,
    depTuple: `${String(row.id).toLowerCase()}:${String(row.updated_at ?? '')}:${String(row.visibility)}`,
  };
}

function ineligibleOutcome(
  kind: BoardObjectKind,
  objectId: string,
  reason: string,
  currentProjectId: string | null,
  policyGeneration: number,
): BoardEligibilityOutcome {
  return {
    eligible: false,
    kind,
    objectId: objectId.toLowerCase(),
    reason,
    currentProjectId,
    sourceRevision: sha256Hex(canonicalJson({ kind, objectId: objectId.toLowerCase(), reason, policyGeneration })),
  };
}

export async function evaluateTaskPublicationEligibility(
  taskId: string,
  config: BoardPublicationDeploymentConfig,
  q: Queryable = pool,
): Promise<BoardEligibilityOutcome> {
  const id = taskId.toLowerCase();
  if (!UUID_RE.test(id)) {
    return ineligibleOutcome('task', id, 'invalid_id', null, config.policyGeneration);
  }
  const res = await q.query(
    `SELECT t.id::text AS id, t.title, t.description, t.status, t.priority, t.tags,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('text', s.title, 'status', s.status) ORDER BY s.index)
                      FROM subtasks s WHERE s.task_id = t.id), '[]'::jsonb) AS subtasks,
            t.definition_of_done, t.created_at, t.updated_at, t.archived_at,
            t.project_id::text AS project_id, t.phase_id::text AS phase_id,
            t.visibility, t.restricted_access,
            t.owner_principal_id::text AS owner_principal_id,
            t.creator_principal_id::text AS creator_principal_id,
            t.account_owner_principal_id::text AS account_owner_principal_id,
            t.shepherd_principal_id::text AS shepherd_principal_id,
            t.verifier_principal_id::text AS verifier_principal_id,
            t.verification_none,
            (ph.id IS NOT NULL) AS phase_exists,
            ph.project_id::text AS phase_project_id,
            COALESCE(ph.restricted_access, FALSE) AS phase_restricted_access,
            p.status AS project_status,
            p.visibility AS project_visibility,
            p.owner_principal_id::text AS project_owner_principal_id
       FROM tasks t
       LEFT JOIN phases ph ON ph.id = t.phase_id
       LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.id = $1::uuid`,
    [id],
  );
  if (res.rows.length === 0) {
    return ineligibleOutcome('task', id, 'not_found', null, config.policyGeneration);
  }
  const row = res.rows[0] as Record<string, unknown>;
  const currentProjectId = row.project_id ? String(row.project_id).toLowerCase() : null;
  const compartmentId = resolveApprovedCompartment(config, currentProjectId);
  if (!currentProjectId || !compartmentId) {
    return ineligibleOutcome('task', id, 'project_not_approved', currentProjectId, config.policyGeneration);
  }
  const selfCheck = taskRowEligibleForProject(row, currentProjectId);
  if (!selfCheck.ok) {
    return ineligibleOutcome('task', id, selfCheck.reason, currentProjectId, config.policyGeneration);
  }

  // Unfiltered dependency resolution (both directions), with explicit missing-target check.
  const depRes = await q.query(
    `SELECT d.task_id::text AS src_id, d.depends_on_task_id::text AS dst_id,
            other.id::text AS other_id, other.archived_at, other.status,
            other.project_id::text AS project_id, other.phase_id::text AS phase_id,
            other.visibility, other.restricted_access,
            (oph.id IS NOT NULL) AS phase_exists,
            oph.project_id::text AS phase_project_id,
            COALESCE(oph.restricted_access, FALSE) AS phase_restricted_access,
            op.status AS project_status, op.visibility AS project_visibility,
            op.owner_principal_id::text AS project_owner_principal_id
       FROM task_dependencies d
       LEFT JOIN tasks other ON other.id = CASE WHEN d.task_id = $1::uuid THEN d.depends_on_task_id ELSE d.task_id END
       LEFT JOIN phases oph ON oph.id = other.phase_id
       LEFT JOIN projects op ON op.id = other.project_id
      WHERE d.task_id = $1::uuid OR d.depends_on_task_id = $1::uuid`,
    [id],
  );
  const depTuples: string[] = [selfCheck.depTuple];
  for (const dep of depRes.rows as Array<Record<string, unknown>>) {
    if (!dep.other_id) {
      return ineligibleOutcome('task', id, 'missing_dependency_target', currentProjectId, config.policyGeneration);
    }
    const check = taskRowEligibleForProject({ ...dep, id: dep.other_id }, currentProjectId);
    if (!check.ok) {
      return ineligibleOutcome('task', id, `restricted_or_cross_project_dependency:${check.reason}`, currentProjectId, config.policyGeneration);
    }
    depTuples.push(`dep:${check.depTuple}`);
  }

  // Unfiltered live task_references (both directions) for access-bearing kinds.
  const refRes = await q.query(
    `SELECT tr.kind, tr.task_id::text AS source_task_id, tr.target_id::text AS target_id,
            rt.id::text AS ref_task_id, rt.archived_at AS rt_archived_at, rt.status AS rt_status,
            rt.project_id::text AS rt_project_id, rt.phase_id::text AS rt_phase_id,
            rt.visibility AS rt_visibility, rt.restricted_access AS rt_restricted_access,
            (rtph.id IS NOT NULL) AS rt_phase_exists,
            rtph.project_id::text AS rt_phase_project_id,
            COALESCE(rtph.restricted_access, FALSE) AS rt_phase_restricted_access,
            rtp.status AS rt_project_status, rtp.visibility AS rt_project_visibility,
            rtp.owner_principal_id::text AS rt_project_owner_principal_id,
            rr.id::text AS ref_report_id, rr.deleted_at AS rr_deleted_at, rr.status AS rr_status,
            rr.visibility AS rr_visibility, rr.project_id::text AS rr_project_id,
            rr.auto_promoted AS rr_auto_promoted, rr.source_task_id::text AS rr_source_task_id,
            rr.source_outpost_visibility_tier AS rr_tier, rr.updated_at AS rr_updated_at,
            rrp.status AS rr_project_status,
            rp.id::text AS ref_phase_id, rp.project_id::text AS ref_phase_project_id,
            COALESCE(rp.restricted_access, FALSE) AS ref_phase_restricted_access
       FROM task_references tr
       LEFT JOIN tasks rt
         ON tr.kind = 'task'
        AND rt.id = CASE WHEN tr.task_id = $1::uuid THEN tr.target_id ELSE tr.task_id END
       LEFT JOIN phases rtph ON rtph.id = rt.phase_id
       LEFT JOIN projects rtp ON rtp.id = rt.project_id
       LEFT JOIN reports rr
         ON tr.kind = 'report'
        AND rr.id = tr.target_id
       LEFT JOIN projects rrp ON rrp.id = rr.project_id
       LEFT JOIN phases rp
         ON tr.kind = 'phase'
        AND rp.id = tr.target_id
      WHERE tr.unlinked_at IS NULL
        AND tr.kind IN ('task', 'report', 'phase')
        AND (tr.task_id = $1::uuid OR tr.target_id = $1::uuid)`,
    [id],
  );
  for (const ref of refRes.rows as Array<Record<string, unknown>>) {
    const kind = String(ref.kind);
    if (kind === 'task') {
      if (!ref.ref_task_id) {
        return ineligibleOutcome('task', id, 'missing_task_reference', currentProjectId, config.policyGeneration);
      }
      const check = taskRowEligibleForProject({
        id: ref.ref_task_id,
        archived_at: ref.rt_archived_at,
        status: ref.rt_status,
        project_id: ref.rt_project_id,
        phase_id: ref.rt_phase_id,
        visibility: ref.rt_visibility,
        restricted_access: ref.rt_restricted_access,
        phase_exists: ref.rt_phase_exists,
        phase_project_id: ref.rt_phase_project_id,
        phase_restricted_access: ref.rt_phase_restricted_access,
        project_status: ref.rt_project_status,
        project_visibility: ref.rt_project_visibility,
        project_owner_principal_id: ref.rt_project_owner_principal_id,
      }, currentProjectId);
      if (!check.ok) {
        return ineligibleOutcome('task', id, `restricted_or_cross_project_ref_task:${check.reason}`, currentProjectId, config.policyGeneration);
      }
      depTuples.push(`reftask:${check.depTuple}`);
    } else if (kind === 'report') {
      if (!ref.ref_report_id) {
        return ineligibleOutcome('task', id, 'missing_report_reference', currentProjectId, config.policyGeneration);
      }
      const check = reportRowEligibleForProject({
        id: ref.ref_report_id,
        deleted_at: ref.rr_deleted_at,
        status: ref.rr_status,
        visibility: ref.rr_visibility,
        project_id: ref.rr_project_id,
        project_status: ref.rr_project_status,
        auto_promoted: ref.rr_auto_promoted,
        source_task_id: ref.rr_source_task_id,
        source_outpost_visibility_tier: ref.rr_tier,
        updated_at: ref.rr_updated_at,
      }, currentProjectId);
      if (!check.ok) {
        return ineligibleOutcome('task', id, `restricted_or_cross_project_ref_report:${check.reason}`, currentProjectId, config.policyGeneration);
      }
      depTuples.push(`refrpt:${check.depTuple}`);
    } else if (kind === 'phase') {
      if (!ref.ref_phase_id) {
        return ineligibleOutcome('task', id, 'missing_phase_reference', currentProjectId, config.policyGeneration);
      }
      if (String(ref.ref_phase_project_id ?? '').toLowerCase() !== currentProjectId || Boolean(ref.ref_phase_restricted_access)) {
        return ineligibleOutcome('task', id, 'restricted_or_cross_project_phase_ref', currentProjectId, config.policyGeneration);
      }
      depTuples.push(`refphase:${String(ref.ref_phase_id).toLowerCase()}:${Boolean(ref.ref_phase_restricted_access)}`);
    }
  }

  const projection: ApprovedTaskProjection = {
    kind: 'task',
    id,
    projectId: currentProjectId,
    compartmentId,
    title: String(row.title ?? ''),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    status: String(row.status ?? ''),
    priority: row.priority === null || row.priority === undefined ? null : String(row.priority),
    tags: normalizeStringArray(row.tags),
    subtasks: normalizeTaskSubtasks(row.subtasks),
    definitionOfDone: normalizeDefinitionOfDone(row.definition_of_done),
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
  };
  const payloadDigest = sha256Hex(canonicalJson(projection));
  const sourceRevision = sha256Hex(canonicalJson({
    policyGeneration: config.policyGeneration,
    projectId: currentProjectId,
    compartmentId,
    payloadDigest,
    deps: depTuples.sort(),
  }));

  return {
    eligible: true,
    kind: 'task',
    objectId: id,
    projectId: currentProjectId,
    compartmentId,
    sourceRevision,
    payloadDigest,
    projection,
  };
}

export async function evaluateReportPublicationEligibility(
  reportId: string,
  config: BoardPublicationDeploymentConfig,
  q: Queryable = pool,
): Promise<BoardEligibilityOutcome> {
  const id = reportId.toLowerCase();
  if (!UUID_RE.test(id)) {
    return ineligibleOutcome('report', id, 'invalid_id', null, config.policyGeneration);
  }
  const res = await q.query(
    `SELECT r.id::text AS id, r.title, r.summary, r.content, r.tags,
            r.created_at, r.updated_at, r.deleted_at, r.status, r.visibility,
            r.project_id::text AS project_id,
            r.auto_promoted, r.source_task_id::text AS source_task_id,
            r.source_outpost_visibility_tier, r.task_ids,
            p.status AS project_status, p.visibility AS project_visibility
       FROM reports r
       LEFT JOIN projects p ON p.id = r.project_id
      WHERE r.id = $1::uuid`,
    [id],
  );
  if (res.rows.length === 0) {
    return ineligibleOutcome('report', id, 'not_found', null, config.policyGeneration);
  }
  const row = res.rows[0] as Record<string, unknown>;
  const currentProjectId = row.project_id ? String(row.project_id).toLowerCase() : null;
  const compartmentId = resolveApprovedCompartment(config, currentProjectId);
  if (!currentProjectId || !compartmentId) {
    return ineligibleOutcome('report', id, 'project_not_approved', currentProjectId, config.policyGeneration);
  }
  const selfCheck = reportRowEligibleForProject(row, currentProjectId);
  if (!selfCheck.ok) {
    return ineligibleOutcome('report', id, selfCheck.reason, currentProjectId, config.policyGeneration);
  }

  // Resolve ALL forward + reverse linked Task IDs from unfiltered authority data:
  // source_task_id, task_ids[], and live task_references (kind='report', unlinked_at IS NULL).
  const candidateTaskIds = new Set<string>();
  if (row.source_task_id) candidateTaskIds.add(String(row.source_task_id).toLowerCase());
  if (Array.isArray(row.task_ids)) {
    for (const tid of row.task_ids) {
      if (typeof tid === 'string' && tid.trim()) candidateTaskIds.add(tid.toLowerCase());
    }
  }
  const revRefRes = await q.query(
    `SELECT task_id::text AS task_id
       FROM task_references
      WHERE kind = 'report' AND target_id = $1::uuid AND unlinked_at IS NULL`,
    [id],
  );
  for (const rev of revRefRes.rows as Array<{ task_id?: string }>) {
    if (rev.task_id) candidateTaskIds.add(String(rev.task_id).toLowerCase());
  }

  const depTuples: string[] = [selfCheck.depTuple];
  if (candidateTaskIds.size > 0) {
    const linkedIds = [...candidateTaskIds].sort();
    if (linkedIds.some((tid) => !UUID_RE.test(tid))) {
      return ineligibleOutcome('report', id, 'invalid_linked_task_id', currentProjectId, config.policyGeneration);
    }
    const linkedTaskRes = await q.query(
      `SELECT t.id::text AS id, t.archived_at, t.status, t.project_id::text AS project_id,
              t.phase_id::text AS phase_id, t.visibility, t.restricted_access,
              t.updated_at,
              t.owner_principal_id::text AS owner_principal_id,
              t.creator_principal_id::text AS creator_principal_id,
              t.account_owner_principal_id::text AS account_owner_principal_id,
              t.shepherd_principal_id::text AS shepherd_principal_id,
              t.verifier_principal_id::text AS verifier_principal_id,
              t.verification_none,
              (ph.id IS NOT NULL) AS phase_exists,
              ph.project_id::text AS phase_project_id,
              COALESCE(ph.restricted_access, FALSE) AS phase_restricted_access,
              p.status AS project_status, p.visibility AS project_visibility,
              p.owner_principal_id::text AS project_owner_principal_id
         FROM tasks t
         LEFT JOIN phases ph ON ph.id = t.phase_id
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id = ANY($1::uuid[])`,
      [linkedIds],
    );
    const foundById = new Map<string, Record<string, unknown>>();
    for (const lt of linkedTaskRes.rows as Array<Record<string, unknown>>) {
      foundById.set(String(lt.id).toLowerCase(), lt);
    }
    for (const expectedId of linkedIds) {
      const found = foundById.get(expectedId);
      if (!found) {
        return ineligibleOutcome('report', id, 'missing_linked_task_target', currentProjectId, config.policyGeneration);
      }
      const check = taskRowEligibleForProject(found, currentProjectId);
      if (!check.ok) {
        return ineligibleOutcome('report', id, `restricted_or_cross_project_linked_task:${check.reason}`, currentProjectId, config.policyGeneration);
      }
      depTuples.push(`task:${check.depTuple}`);
    }
  }

  const projection: ApprovedReportProjection = {
    kind: 'report',
    id,
    projectId: currentProjectId,
    compartmentId,
    title: String(row.title ?? ''),
    summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
    content: String(row.content ?? ''),
    tags: normalizeStringArray(row.tags),
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
  };
  const payloadDigest = sha256Hex(canonicalJson(projection));
  const sourceRevision = sha256Hex(canonicalJson({
    policyGeneration: config.policyGeneration,
    projectId: currentProjectId,
    compartmentId,
    payloadDigest,
    deps: depTuples.sort(),
  }));

  return {
    eligible: true,
    kind: 'report',
    objectId: id,
    projectId: currentProjectId,
    compartmentId,
    sourceRevision,
    payloadDigest,
    projection,
  };
}

export async function evaluateProjectPublicationEligibility(
  projectId: string,
  config: BoardPublicationDeploymentConfig,
  q: Queryable = pool,
): Promise<BoardEligibilityOutcome> {
  const id = projectId.toLowerCase();
  if (!UUID_RE.test(id)) {
    return ineligibleOutcome('project', id, 'invalid_id', null, config.policyGeneration);
  }
  const res = await q.query(
    `SELECT id::text AS id, name, description, goal, status, is_hidden,
            owner_principal_id::text AS owner_principal_id, visibility,
            revision::text AS revision, created_at, updated_at
       FROM projects
      WHERE id = $1::uuid`,
    [id],
  );
  if (res.rows.length === 0) {
    return ineligibleOutcome('project', id, 'not_found', null, config.policyGeneration);
  }
  const row = res.rows[0] as Record<string, unknown>;
  const currentProjectId = String(row.id).toLowerCase();
  const status = String(row.status ?? '').toLowerCase();
  if (status === 'archived') {
    return ineligibleOutcome('project', id, 'archived', currentProjectId, config.policyGeneration);
  }
  if (status !== 'active') {
    return ineligibleOutcome('project', id, 'project_inactive', currentProjectId, config.policyGeneration);
  }
  if (Boolean(row.is_hidden)) {
    return ineligibleOutcome('project', id, 'hidden_project', currentProjectId, config.policyGeneration);
  }
  const compartmentId = resolveApprovedCompartment(config, currentProjectId);
  if (!compartmentId) {
    return ineligibleOutcome('project', id, 'project_not_approved', currentProjectId, config.policyGeneration);
  }

  const { actor, grants } = projectInheritedAudience(currentProjectId);
  const resource = mapResource('project', row);
  const decision = authorizationService.authorizeResource(actor, 'read', resource, grants);
  if (!decision.allowed) {
    return ineligibleOutcome('project', id, 'not_authorized', currentProjectId, config.policyGeneration);
  }

  const phasesRes = await q.query(
    `SELECT id::text AS id, name, goal, status, position, restricted_access,
            revision::text AS revision, updated_at
       FROM phases
      WHERE project_id = $1::uuid
      ORDER BY position ASC, created_at ASC, id ASC`,
    [currentProjectId],
  );
  const depTuples: string[] = [
    `project:${currentProjectId}:${status}:${Boolean(row.is_hidden)}:${String(row.revision ?? '')}:${isoOrNull(row.updated_at) ?? ''}`,
  ];
  const visiblePhases: ApprovedProjectPhaseProjection[] = [];
  for (const ph of phasesRes.rows as Array<Record<string, unknown>>) {
    const phId = String(ph.id).toLowerCase();
    const phStatus = String(ph.status ?? '');
    const phRestricted = Boolean(ph.restricted_access);
    depTuples.push(
      `phase:${phId}:${phStatus}:${phRestricted}:${String(ph.revision ?? '')}:${isoOrNull(ph.updated_at) ?? ''}`,
    );
    if (phStatus.toLowerCase() === 'archived' || phRestricted) {
      continue;
    }
    visiblePhases.push({
      id: phId,
      name: String(ph.name ?? ''),
      goal: ph.goal === null || ph.goal === undefined ? null : String(ph.goal),
      status: phStatus,
      position: Number(ph.position ?? 0),
    });
  }

  const charterRes = await q.query(
    `SELECT id::text AS id, content, content_hash, version,
            revision::text AS revision, updated_at
       FROM project_charters
      WHERE project_id = $1::uuid
      ORDER BY version DESC, updated_at DESC
      LIMIT 1`,
    [currentProjectId],
  );
  let charter: ApprovedProjectCharterProjection | null = null;
  if (charterRes.rows.length > 0) {
    const ch = charterRes.rows[0] as Record<string, unknown>;
    charter = {
      content: String(ch.content ?? ''),
      contentHash: ch.content_hash === null || ch.content_hash === undefined ? null : String(ch.content_hash),
      version: typeof ch.version === 'number' ? ch.version : (ch.version != null ? Number(ch.version) : null),
      updatedAt: isoOrNull(ch.updated_at),
    };
    depTuples.push(
      `charter:${String(ch.id).toLowerCase()}:${String(ch.version ?? '')}:${String(ch.content_hash ?? '')}:${String(ch.revision ?? '')}:${isoOrNull(ch.updated_at) ?? ''}`,
    );
  }

  const projection: ApprovedProjectProjection = {
    kind: 'project',
    id: currentProjectId,
    projectId: currentProjectId,
    compartmentId,
    name: String(row.name ?? ''),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    goal: row.goal === null || row.goal === undefined ? null : String(row.goal),
    status: String(row.status ?? ''),
    phases: visiblePhases,
    charter,
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
  };
  const payloadDigest = sha256Hex(canonicalJson(projection));
  const sourceRevision = sha256Hex(canonicalJson({
    policyGeneration: config.policyGeneration,
    projectId: currentProjectId,
    compartmentId,
    payloadDigest,
    deps: depTuples.sort(),
  }));

  return {
    eligible: true,
    kind: 'project',
    objectId: currentProjectId,
    projectId: currentProjectId,
    compartmentId,
    sourceRevision,
    payloadDigest,
    projection,
  };
}

export async function evaluateObjectPublicationEligibility(
  kind: BoardObjectKind,
  objectId: string,
  config: BoardPublicationDeploymentConfig,
  q: Queryable = pool,
): Promise<BoardEligibilityOutcome> {
  if (kind === 'task') return evaluateTaskPublicationEligibility(objectId, config, q);
  if (kind === 'report') return evaluateReportPublicationEligibility(objectId, config, q);
  return evaluateProjectPublicationEligibility(objectId, config, q);
}
