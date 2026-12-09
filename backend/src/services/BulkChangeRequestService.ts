import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { auditChainFor } from '../utils/auditChain';
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor } from './AuthorizationService';
import { agentMintService, AgentMintError } from './AgentMintService';
import { delegationService } from './DelegationService';
import { principalService } from './PrincipalService';
import { verifierChainGuardIds } from './VerificationModes';
import { canonicalSha256 } from '../utils/jcs';
import { bulkChangeRequestsOn } from '../utils/featureFlags';
import { changeDecidersRule } from '../utils/changeTargets';
import { ROLE_ACT_ISSUER_ROLES } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { CHANGE_PENDING_TTL_MS, CHANGE_REASON_MAX, CHANGE_REASON_MIN } from './ChangeRequestService';
import { ApprovalError, type ApprovalRecord, type ApprovalRefusal } from './ApprovalService';
import type { ChangeRequestService, FilingDoor, FilingStanding } from './ChangeRequestService';

export const BULK_TARGET_TYPES = ['task.roles', 'task.access', 'phase.access', 'task.account_owner'] as const;
export type BulkTargetType = typeof BULK_TARGET_TYPES[number];
export type BulkMode = 'explicit' | 'predicate';
export type BulkOnIneligible = 'reject' | 'skip';
export type BulkFilingEligibility = 'actionable' | 'skipped_already_at_target' | 'skipped_ineligible';

export const BULK_MAX_EXPLICIT_IDS = 500;
export const BULK_MAX_MATCHED_OBJECTS_DEFAULT = 5_000;
export const BULK_MAX_MATCHED_OBJECTS_CEILING = 10_000;
export const BULK_MAX_PENDING_ITEMS_PER_ACCOUNT = 10_000;
export const BULK_SYNC_APPLY_LIMIT = 100;
export const BULK_PREVIEW_STATEMENT_TIMEOUT_MS = 5_000;
const BULK_INSERT_BATCH_SIZE = 1_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_TASK_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'] as const;
const TASK_ROLES_DEFAULT_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck'] as const;

const PREVIEW_BODY_FIELDS = ['targetType', 'targetIds', 'selector', 'change', 'onIneligible'] as const;
const FILE_BODY_FIELDS = ['targetType', 'targetIds', 'selector', 'change', 'reason', 'onIneligible', 'expectedPreviewHash'] as const;
const TASK_SELECTOR_FIELDS = [
  'scopeType', 'projectId', 'projectIds', 'crossProject', 'phaseId', 'statuses',
  'currentVerifierPrincipalId', 'currentShepherdPrincipalId', 'currentVerificationNone',
  'currentRestricted', 'currentAccountOwnerPrincipalId', 'tags', 'tagMatch', 'excludeTaskIds',
] as const;
const PHASE_SELECTOR_FIELDS = ['scopeType', 'projectId', 'phaseIds', 'currentRestricted', 'excludePhaseIds'] as const;

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type Tier = 'root' | 'administrator' | 'user';

function lower(v: string): string {
  return v.toLowerCase();
}

function refuse(
  status: number,
  code: string,
  message: string,
  subject: ApprovalRefusal['subject'],
  clause: string,
  rule: string,
  detail: Record<string, unknown> = {},
): ApprovalError {
  return new ApprovalError(status, code, message, { rule, subject, clause: `bulk change requests ${clause}`, ...detail });
}

function crs(): ChangeRequestService {
  // Lazy require breaks module-load cycle with ChangeRequestService.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (require('./ChangeRequestService') as typeof import('./ChangeRequestService')).changeRequestService;
}

function approvalSvc(): typeof import('./ApprovalService').approvalService {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (require('./ApprovalService') as typeof import('./ApprovalService')).approvalService;
}

export function maxMatchedObjects(): number {
  const raw = Number(process.env.RELAYHALL_BULK_MAX_OBJECTS ?? '');
  if (!Number.isFinite(raw) || raw <= 0) return BULK_MAX_MATCHED_OBJECTS_DEFAULT;
  return Math.min(Math.floor(raw), BULK_MAX_MATCHED_OBJECTS_CEILING);
}

export function isBulkTargetType(raw: unknown): raw is BulkTargetType {
  return typeof raw === 'string' && (BULK_TARGET_TYPES as readonly string[]).includes(raw);
}

export interface BulkSnapshotItemInput {
  ordinal: number;
  objectType: 'task' | 'phase';
  objectId: string;
  ownerIds: readonly string[];
  beforeState: Record<string, unknown>;
  filingEligibility: BulkFilingEligibility;
  filingCode?: string | null;
}

export function computeBulkSnapshotHash(
  targetType: BulkTargetType,
  bulkMode: BulkMode,
  orderedItems: readonly BulkSnapshotItemInput[],
): string {
  const items = [...orderedItems]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((item) => ({
      ordinal: item.ordinal,
      objectType: item.objectType,
      objectId: lower(item.objectId),
      ownerIds: [...item.ownerIds].map((id) => lower(String(id))).sort(),
      beforeState: item.beforeState,
      filingEligibility: item.filingEligibility,
      filingCode: item.filingCode ?? null,
    }));
  return canonicalSha256({ targetType, bulkMode, items });
}

export function computeBulkScopeHash(
  targetType: BulkTargetType,
  bulkMode: BulkMode,
  payload: { objects?: Array<{ objectType: 'task' | 'phase'; objectId: string }>; selector?: Record<string, unknown> },
): string {
  if (bulkMode === 'explicit') {
    const objects = [...(payload.objects ?? [])]
      .map((o) => ({ objectType: o.objectType, objectId: lower(o.objectId) }))
      .sort((a, b) => (a.objectType < b.objectType ? -1 : a.objectType > b.objectType ? 1 : a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
    return canonicalSha256({ targetType, bulkMode: 'explicit', objects });
  }
  return canonicalSha256({ targetType, bulkMode: 'predicate', selector: payload.selector ?? {} });
}

export interface BulkPreviewInput {
  door: FilingDoor;
  requesterPrincipalId: string;
  requestingCredentialId: string | null;
  authorizationActor: AuthorizationActor;
  session?: { isRoot: boolean; administratorOk: boolean; authMethod: string | null };
  body: Record<string, unknown>;
}

export interface BulkFileInput extends BulkPreviewInput {
  body: Record<string, unknown>;
}

export interface BulkItemsQuery {
  cursor?: unknown;
  limit?: unknown;
  filter?: unknown;
  format?: unknown;
}

interface NormalizedTaskSelector {
  scopeType: 'task';
  projectId?: string;
  projectIds?: string[];
  crossProject?: boolean;
  phaseId?: string | null;
  statuses?: string[];
  currentVerifierPrincipalId?: string | null;
  currentShepherdPrincipalId?: string | null;
  currentVerificationNone?: boolean;
  currentRestricted?: boolean;
  currentAccountOwnerPrincipalId?: string | null;
  tags?: string[];
  tagMatch?: 'any' | 'all';
  excludeTaskIds?: string[];
}

interface NormalizedPhaseSelector {
  scopeType: 'phase';
  projectId: string;
  phaseIds?: string[];
  currentRestricted?: boolean;
  excludePhaseIds?: string[];
}

type NormalizedSelector = NormalizedTaskSelector | NormalizedPhaseSelector;

interface CandidateRow {
  objectType: 'task' | 'phase';
  objectId: string;
  title: string;
  status: string;
  projectId: string | null;
  phaseId: string | null;
  beforeState: Record<string, unknown>;
  ownerIds: string[];
  assigneePrincipalId?: string | null;
}

interface EvaluatedBulkItem extends BulkSnapshotItemInput {
  title: string;
  projectId: string | null;
  phaseId: string | null;
}

function assertBulkEnabled(): void {
  if (!bulkChangeRequestsOn()) {
    throw new ApprovalError(404, 'BULK_CHANGE_REQUESTS_DISABLED', 'Bulk change requests are not enabled on this deployment');
  }
}

function normalizeExplicitTargetIds(raw: unknown): string[] {
  let tokens: string[];
  if (Array.isArray(raw)) {
    if (!raw.every((item) => typeof item === 'string')) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'targetIds must be an array of UUID strings or a delimited UUID string',
        'requester', '2', 'explicit targetIds are UUIDs');
    }
    tokens = raw.map((item) => item.trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    tokens = raw.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
  } else {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'targetIds must be an array of UUID strings or a delimited string',
      'requester', '2', 'explicit targetIds are UUIDs');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    if (!UUID_RE.test(token)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', `Every targetId must be a valid UUID (got ${token.slice(0, 48)})`,
        'requester', '2', 'explicit targetIds are UUIDs');
    }
    const id = lower(token);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (out.length === 0) {
    throw refuse(422, 'BULK_TARGET_IDS_REQUIRED', 'targetIds must name at least one UUID',
      'requester', '2', 'explicit mode requires at least one targetId');
  }
  if (out.length > BULK_MAX_EXPLICIT_IDS) {
    throw refuse(422, 'BULK_EXPLICIT_LIMIT_EXCEEDED',
      `Explicit bulk mode accepts at most ${BULK_MAX_EXPLICIT_IDS} distinct IDs (got ${out.length}). Use selector (predicate mode) or split into batches.`,
      'requester', '2', `explicit targetIds capped at ${BULK_MAX_EXPLICIT_IDS}`, { limit: BULK_MAX_EXPLICIT_IDS, count: out.length });
  }
  return out;
}

function normalizeUuidList(raw: unknown, field: string, max: number): string[] {
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string' && UUID_RE.test(x))) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `${field} must be an array of UUIDs`, 'requester', '2', `${field} is a UUID list`);
  }
  const deduped = [...new Set(raw.map((x) => lower(x)))].sort();
  if (deduped.length > max) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `${field} accepts at most ${max} UUIDs`, 'requester', '2', `${field} max ${max}`);
  }
  return deduped;
}

function normalizeSelector(targetType: BulkTargetType, raw: unknown, isAdminOrRoot: boolean): NormalizedSelector {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector must be a JSON object', 'requester', '2', 'predicate selector is a typed object');
  }
  const obj = raw as Record<string, unknown>;
  if (targetType === 'phase.access') {
    const unknown = Object.keys(obj).filter((k) => !(PHASE_SELECTOR_FIELDS as readonly string[]).includes(k)).sort();
    if (unknown.length > 0) {
      throw refuse(422, 'UNKNOWN_FIELD', `Unknown phase selector fields: ${unknown.join(', ')}`,
        'requester', '2', `phase selector carries only: ${PHASE_SELECTOR_FIELDS.join(', ')}`, { fields: unknown });
    }
    if (obj.scopeType !== undefined && obj.scopeType !== 'phase') {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', "phase.access selector scopeType must be 'phase'", 'requester', '2', 'closed selector schema');
    }
    if (typeof obj.projectId !== 'string' || !UUID_RE.test(obj.projectId)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'phase.access selector requires projectId UUID', 'requester', '2', 'phase selector requires projectId');
    }
    const out: NormalizedPhaseSelector = { scopeType: 'phase', projectId: lower(obj.projectId) };
    if (obj.phaseIds !== undefined) out.phaseIds = normalizeUuidList(obj.phaseIds, 'selector.phaseIds', 200);
    if (obj.currentRestricted !== undefined) {
      if (typeof obj.currentRestricted !== 'boolean') {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.currentRestricted must be a boolean', 'requester', '2', 'closed selector schema');
      }
      out.currentRestricted = obj.currentRestricted;
    }
    if (obj.excludePhaseIds !== undefined) out.excludePhaseIds = normalizeUuidList(obj.excludePhaseIds, 'selector.excludePhaseIds', 200);
    return out;
  }

  const unknown = Object.keys(obj).filter((k) => !(TASK_SELECTOR_FIELDS as readonly string[]).includes(k)).sort();
  if (unknown.length > 0) {
    throw refuse(422, 'UNKNOWN_FIELD', `Unknown task selector fields: ${unknown.join(', ')}`,
      'requester', '2', `task selector carries only: ${TASK_SELECTOR_FIELDS.join(', ')}`, { fields: unknown });
  }
  if (obj.scopeType !== undefined && obj.scopeType !== 'task') {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', "task selector scopeType must be 'task'", 'requester', '2', 'closed selector schema');
  }
  const crossProject = obj.crossProject === true;
  if (obj.crossProject !== undefined && typeof obj.crossProject !== 'boolean') {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.crossProject must be a boolean', 'requester', '2', 'closed selector schema');
  }
  if (crossProject && !isAdminOrRoot) {
    throw refuse(403, 'REQUEST_STANDING_NONE', 'crossProject: true is permitted only for root or administrator filers',
      'requester', '2', 'cross-project predicates require root or administrator');
  }
  if (obj.projectIds !== undefined && !crossProject) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.projectIds is allowed only with crossProject: true',
      'requester', '2', 'projectIds requires crossProject: true');
  }

  const out: NormalizedTaskSelector = { scopeType: 'task' };
  if (crossProject) out.crossProject = true;
  if (obj.projectId !== undefined) {
    if (typeof obj.projectId !== 'string' || !UUID_RE.test(obj.projectId)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.projectId must be a UUID', 'requester', '2', 'closed selector schema');
    }
    out.projectId = lower(obj.projectId);
  }
  if (obj.projectIds !== undefined) {
    out.projectIds = normalizeUuidList(obj.projectIds, 'selector.projectIds', 50);
  }
  if (!crossProject && !out.projectId) {
    const hasAnyConstraint = 'phaseId' in obj || obj.statuses !== undefined || 'currentVerifierPrincipalId' in obj
      || 'currentShepherdPrincipalId' in obj || obj.currentVerificationNone !== undefined
      || obj.currentRestricted !== undefined || 'currentAccountOwnerPrincipalId' in obj || obj.tags !== undefined;
    if (!hasAnyConstraint) {
      throw refuse(422, 'BULK_SELECTOR_TOO_BROAD', 'selector must include at least one scoping constraint (such as projectId)',
        'requester', '2', 'empty predicate selectors are refused');
    }
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.projectId is required unless crossProject: true by root/administrator',
      'requester', '2', 'non-admin predicate selectors require projectId');
  }

  if ('phaseId' in obj) {
    if (obj.phaseId === null) out.phaseId = null;
    else if (typeof obj.phaseId === 'string' && UUID_RE.test(obj.phaseId)) out.phaseId = lower(obj.phaseId);
    else throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.phaseId must be a UUID or null', 'requester', '2', 'closed selector schema');
  }

  if (obj.statuses !== undefined) {
    if (!Array.isArray(obj.statuses) || obj.statuses.length === 0 || !obj.statuses.every((s) => typeof s === 'string')) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.statuses must be a non-empty array of Task statuses', 'requester', '2', 'closed selector schema');
    }
    const deduped = [...new Set(obj.statuses)].sort();
    for (const s of deduped) {
      if (!(VALID_TASK_STATUSES as readonly string[]).includes(s)) {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', `Unknown task status in selector.statuses: ${s}`, 'requester', '2', 'closed selector schema');
      }
      if (s === 'archived') {
        throw refuse(422, 'BULK_STATUS_INELIGIBLE', 'Archived Tasks are excluded from bulk selectors', 'requester', '2', 'archived tasks are excluded');
      }
      if (targetType === 'task.roles' && s === 'completed') {
        throw refuse(422, 'BULK_STATUS_INELIGIBLE', 'Completed and archived Tasks are excluded from task.roles', 'requester', '2', 'E1030: completed Tasks excluded from task.roles');
      }
    }
    out.statuses = deduped;
  }

  for (const nullableUuidField of ['currentVerifierPrincipalId', 'currentShepherdPrincipalId', 'currentAccountOwnerPrincipalId'] as const) {
    if (nullableUuidField in obj) {
      const val = obj[nullableUuidField];
      if (val === null) out[nullableUuidField] = null;
      else if (typeof val === 'string' && UUID_RE.test(val)) out[nullableUuidField] = lower(val);
      else throw refuse(422, 'INVALID_ACCESS_REQUEST', `selector.${nullableUuidField} must be a UUID or null`, 'requester', '2', 'closed selector schema');
    }
  }
  for (const boolField of ['currentVerificationNone', 'currentRestricted'] as const) {
    if (obj[boolField] !== undefined) {
      if (typeof obj[boolField] !== 'boolean') {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', `selector.${boolField} must be a boolean`, 'requester', '2', 'closed selector schema');
      }
      out[boolField] = obj[boolField] as boolean;
    }
  }
  if (obj.tags !== undefined) {
    if (!Array.isArray(obj.tags) || obj.tags.length === 0 || !obj.tags.every((t) => typeof t === 'string' && t.trim().length > 0)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.tags must be a non-empty array of strings', 'requester', '2', 'closed selector schema');
    }
    const tags = [...new Set(obj.tags.map((t) => t.trim()))].sort();
    if (tags.length > 20) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.tags accepts at most 20 tags', 'requester', '2', 'tags max 20');
    }
    out.tags = tags;
    if (obj.tagMatch !== undefined) {
      if (obj.tagMatch !== 'any' && obj.tagMatch !== 'all') {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', "selector.tagMatch must be 'any' or 'all'", 'requester', '2', 'closed selector schema');
      }
      out.tagMatch = obj.tagMatch;
    } else {
      out.tagMatch = 'any';
    }
  } else if (obj.tagMatch !== undefined) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'selector.tagMatch requires selector.tags', 'requester', '2', 'closed selector schema');
  }
  if (obj.excludeTaskIds !== undefined) {
    out.excludeTaskIds = normalizeUuidList(obj.excludeTaskIds, 'selector.excludeTaskIds', 200);
  }

  const hasConstraint = out.projectId !== undefined || (out.projectIds && out.projectIds.length > 0) || 'phaseId' in out
    || out.statuses !== undefined || 'currentVerifierPrincipalId' in out || 'currentShepherdPrincipalId' in out
    || out.currentVerificationNone !== undefined || out.currentRestricted !== undefined
    || 'currentAccountOwnerPrincipalId' in out || out.tags !== undefined;
  if (!hasConstraint) {
    throw refuse(422, 'BULK_SELECTOR_TOO_BROAD', 'selector must include at least one scoping constraint',
      'requester', '2', 'empty predicate selectors are refused');
  }

  return out;
}

function buildPredicateSql(
  targetType: BulkTargetType,
  selector: NormalizedSelector,
  filer: AuthorizationActor,
): { sql: string; countSql: string; params: unknown[] } {
  const params: unknown[] = [];
  const pushParam = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  if (targetType === 'phase.access') {
    const sel = selector as NormalizedPhaseSelector;
    const readCond = authorizationService.sqlCondition(filer, 'read', { type: 'phase', id: 'ph.id' }, params.length + 1);
    params.push(...readCond.params);
    const clauses: string[] = [
      `ph.status <> 'archived'`,
      `COALESCE((${readCond.sql}), FALSE)`,
      `ph.project_id = ${pushParam(sel.projectId)}::uuid`,
    ];
    if (sel.phaseIds && sel.phaseIds.length > 0) {
      clauses.push(`ph.id = ANY(${pushParam(sel.phaseIds)}::uuid[])`);
    }
    if (sel.currentRestricted !== undefined) {
      clauses.push(`ph.restricted_access = ${pushParam(sel.currentRestricted)}`);
    }
    if (sel.excludePhaseIds && sel.excludePhaseIds.length > 0) {
      clauses.push(`NOT (ph.id = ANY(${pushParam(sel.excludePhaseIds)}::uuid[]))`);
    }
    const where = clauses.join(' AND ');
    return {
      countSql: `SELECT COUNT(*)::int AS matched_count FROM phases ph WHERE ${where}`,
      sql: `SELECT ph.id::text AS id, ph.name AS title, ph.status, ph.project_id::text AS project_id,
                   NULL::text AS phase_id, ph.restricted_access
              FROM phases ph
             WHERE ${where}
             ORDER BY ph.id ASC`,
      params,
    };
  }

  const sel = selector as NormalizedTaskSelector;
  const readCond = authorizationService.sqlCondition(filer, 'read', { type: 'task', id: 't.id' }, params.length + 1);
  params.push(...readCond.params);
  const clauses: string[] = [
    `t.status <> 'archived'`,
    `COALESCE((${readCond.sql}), FALSE)`,
  ];
  if (targetType === 'task.roles') {
    const statuses = sel.statuses ?? [...TASK_ROLES_DEFAULT_STATUSES];
    clauses.push(`t.status = ANY(${pushParam(statuses)}::text[])`);
  } else if (sel.statuses) {
    clauses.push(`t.status = ANY(${pushParam(sel.statuses)}::text[])`);
  }
  if (sel.projectId) {
    clauses.push(`t.project_id = ${pushParam(sel.projectId)}::uuid`);
  }
  if (sel.projectIds && sel.projectIds.length > 0) {
    clauses.push(`t.project_id = ANY(${pushParam(sel.projectIds)}::uuid[])`);
  }
  if ('phaseId' in sel) {
    if (sel.phaseId === null) clauses.push(`t.phase_id IS NULL`);
    else clauses.push(`t.phase_id = ${pushParam(sel.phaseId)}::uuid`);
  }
  if ('currentVerifierPrincipalId' in sel) {
    if (sel.currentVerifierPrincipalId === null) clauses.push(`t.verifier_principal_id IS NULL`);
    else clauses.push(`t.verifier_principal_id = ${pushParam(sel.currentVerifierPrincipalId)}::uuid`);
  }
  if ('currentShepherdPrincipalId' in sel) {
    if (sel.currentShepherdPrincipalId === null) clauses.push(`t.shepherd_principal_id IS NULL`);
    else clauses.push(`t.shepherd_principal_id = ${pushParam(sel.currentShepherdPrincipalId)}::uuid`);
  }
  if (sel.currentVerificationNone !== undefined) {
    clauses.push(`t.verification_none = ${pushParam(sel.currentVerificationNone)}`);
  }
  if (sel.currentRestricted !== undefined) {
    clauses.push(`t.restricted_access = ${pushParam(sel.currentRestricted)}`);
  }
  if ('currentAccountOwnerPrincipalId' in sel) {
    if (sel.currentAccountOwnerPrincipalId === null) {
      clauses.push(`COALESCE(t.account_owner_principal_id, p.owner_principal_id) IS NULL`);
    } else {
      clauses.push(`COALESCE(t.account_owner_principal_id, p.owner_principal_id) = ${pushParam(sel.currentAccountOwnerPrincipalId)}::uuid`);
    }
  }
  if (sel.tags && sel.tags.length > 0) {
    const pTags = pushParam(sel.tags);
    if (sel.tagMatch === 'all') {
      const pCount = pushParam(sel.tags.length);
      clauses.push(`(SELECT COUNT(DISTINCT tt.tag) FROM task_tags tt WHERE tt.task_id = t.id AND tt.tag = ANY(${pTags}::text[])) = ${pCount}`);
    } else {
      clauses.push(`EXISTS (SELECT 1 FROM task_tags tt WHERE tt.task_id = t.id AND tt.tag = ANY(${pTags}::text[]))`);
    }
  }
  if (sel.excludeTaskIds && sel.excludeTaskIds.length > 0) {
    clauses.push(`NOT (t.id = ANY(${pushParam(sel.excludeTaskIds)}::uuid[]))`);
  }
  const where = clauses.join(' AND ');
  return {
    countSql: `SELECT COUNT(*)::int AS matched_count FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE ${where}`,
    sql: `SELECT t.id::text AS id, t.title, t.status, t.project_id::text AS project_id, t.phase_id::text AS phase_id,
                 t.shepherd_principal_id::text AS shepherd_principal_id,
                 t.verifier_principal_id::text AS verifier_principal_id,
                 t.verification_none,
                 t.restricted_access,
                 t.owner_principal_id::text AS assignee_principal_id,
                 t.account_owner_principal_id::text AS explicit_account_owner_principal_id,
                 COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS effective_account_owner_id,
                 ao.kind AS effective_owner_kind
            FROM tasks t
            LEFT JOIN projects p ON p.id = t.project_id
            LEFT JOIN principals ao ON ao.id = COALESCE(t.account_owner_principal_id, p.owner_principal_id)
           WHERE ${where}
           ORDER BY t.id ASC`,
    params,
  };
}

function intersectOwnerIds(ownerArrays: readonly string[][]): string[] {
  if (ownerArrays.length === 0) return [];
  let intersection = new Set(ownerArrays[0].map((id) => lower(id)));
  for (let i = 1; i < ownerArrays.length; i += 1) {
    const next = new Set(ownerArrays[i].map((id) => lower(id)));
    intersection = new Set([...intersection].filter((id) => next.has(id)));
    if (intersection.size === 0) break;
  }
  return [...intersection].sort();
}

export class BulkChangeRequestService {
  /**
   * Live redaction of `bulkSelector` per E1055 / E1083:
   * Unreadable UUIDs are stripped/omitted via live `read` authority.
   * CRITICAL (E1083 #1): a redacted `phaseId` (or `projectId`) is OMITTED from
   * the returned object, NEVER replaced with `null` (which means inbox/unphased).
   * An explicitly stored `phaseId: null` (inbox) stays `null`.
   */
  async redactBulkSelector(
    viewer: AuthorizationActor,
    selector: Record<string, unknown> | null | undefined,
    q: Queryable = pool,
  ): Promise<Record<string, unknown> | null> {
    if (!selector || typeof selector !== 'object') return selector ?? null;
    const projectIds: string[] = [];
    const phaseIds: string[] = [];
    const taskIds: string[] = [];
    if (typeof selector.projectId === 'string' && UUID_RE.test(selector.projectId)) projectIds.push(lower(selector.projectId));
    if (Array.isArray(selector.projectIds)) {
      for (const id of selector.projectIds) if (typeof id === 'string' && UUID_RE.test(id)) projectIds.push(lower(id));
    }
    if (typeof selector.phaseId === 'string' && UUID_RE.test(selector.phaseId)) phaseIds.push(lower(selector.phaseId));
    if (Array.isArray(selector.phaseIds)) {
      for (const id of selector.phaseIds) if (typeof id === 'string' && UUID_RE.test(id)) phaseIds.push(lower(id));
    }
    if (Array.isArray(selector.excludePhaseIds)) {
      for (const id of selector.excludePhaseIds) if (typeof id === 'string' && UUID_RE.test(id)) phaseIds.push(lower(id));
    }
    if (Array.isArray(selector.excludeTaskIds)) {
      for (const id of selector.excludeTaskIds) if (typeof id === 'string' && UUID_RE.test(id)) taskIds.push(lower(id));
    }

    const [readableProjects, readablePhases, readableTasks] = await Promise.all([
      projectIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'project', [...new Set(projectIds)], 'read', q as any) : Promise.resolve(new Set<string>()),
      phaseIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'phase', [...new Set(phaseIds)], 'read', q as any) : Promise.resolve(new Set<string>()),
      taskIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'task', [...new Set(taskIds)], 'read', q as any) : Promise.resolve(new Set<string>()),
    ]);

    const out: Record<string, unknown> = { ...selector };
    let omittedCount = 0;

    if (typeof selector.projectId === 'string') {
      const pid = lower(selector.projectId);
      if (readableProjects.has(pid)) out.projectId = pid;
      else {
        delete out.projectId;
        omittedCount += 1;
      }
    }
    if (Array.isArray(selector.projectIds)) {
      const kept = selector.projectIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => lower(id))
        .filter((id) => readableProjects.has(id));
      omittedCount += selector.projectIds.length - kept.length;
      out.projectIds = kept;
    }
    if ('phaseId' in selector) {
      if (selector.phaseId === null) {
        out.phaseId = null;
      } else if (typeof selector.phaseId === 'string') {
        const phId = lower(selector.phaseId);
        if (readablePhases.has(phId)) out.phaseId = phId;
        else {
          // E1083 binding condition #1: redacted phaseId is OMITTED, never null.
          delete out.phaseId;
          omittedCount += 1;
        }
      }
    }
    if (Array.isArray(selector.phaseIds)) {
      const kept = selector.phaseIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => lower(id))
        .filter((id) => readablePhases.has(id));
      omittedCount += selector.phaseIds.length - kept.length;
      out.phaseIds = kept;
    }
    if (Array.isArray(selector.excludePhaseIds)) {
      const kept = selector.excludePhaseIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => lower(id))
        .filter((id) => readablePhases.has(id));
      omittedCount += selector.excludePhaseIds.length - kept.length;
      out.excludePhaseIds = kept;
    }
    if (Array.isArray(selector.excludeTaskIds)) {
      const kept = selector.excludeTaskIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => lower(id))
        .filter((id) => readableTasks.has(id));
      omittedCount += selector.excludeTaskIds.length - kept.length;
      out.excludeTaskIds = kept;
    }
    if (omittedCount > 0) {
      out.omittedUnreadableSelectorCount = omittedCount;
    }
    return out;
  }

  /**
   * Live redaction of `bulkSummary` (`projectIds`, `sampleItems`, and any `phaseId`
   * on sampleItems — omitted if unreadable, never `null`).
   */
  async redactBulkSummary(
    viewer: AuthorizationActor,
    summary: Record<string, unknown> | null | undefined,
    q: Queryable = pool,
  ): Promise<Record<string, unknown> | null> {
    if (!summary || typeof summary !== 'object') return summary ?? null;
    const rawProjectIds = Array.isArray(summary.projectIds)
      ? summary.projectIds.filter((id): id is string => typeof id === 'string' && UUID_RE.test(id)).map(lower)
      : [];
    const rawSamples = Array.isArray(summary.sampleItems)
      ? (summary.sampleItems as Array<Record<string, unknown>>)
      : [];

    const sampleTaskIds: string[] = [];
    const samplePhaseIds: string[] = [];
    const sampleReferencedPhaseIds: string[] = [];
    const sampleReferencedProjectIds: string[] = [];
    for (const item of rawSamples) {
      if (item.objectType === 'task' && typeof item.objectId === 'string' && UUID_RE.test(item.objectId)) {
        sampleTaskIds.push(lower(item.objectId));
      } else if (item.objectType === 'phase' && typeof item.objectId === 'string' && UUID_RE.test(item.objectId)) {
        samplePhaseIds.push(lower(item.objectId));
      }
      if (typeof item.phaseId === 'string' && UUID_RE.test(item.phaseId)) sampleReferencedPhaseIds.push(lower(item.phaseId));
      if (typeof item.projectId === 'string' && UUID_RE.test(item.projectId)) sampleReferencedProjectIds.push(lower(item.projectId));
    }

    const allProjectIds = [...new Set([...rawProjectIds, ...sampleReferencedProjectIds])];
    const allPhaseIds = [...new Set([...samplePhaseIds, ...sampleReferencedPhaseIds])];

    const [readableProjects, readableTasks, readablePhases] = await Promise.all([
      allProjectIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'project', allProjectIds, 'read', q as any) : Promise.resolve(new Set<string>()),
      sampleTaskIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'task', [...new Set(sampleTaskIds)], 'read', q as any) : Promise.resolve(new Set<string>()),
      allPhaseIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'phase', allPhaseIds, 'read', q as any) : Promise.resolve(new Set<string>()),
    ]);

    const out: Record<string, unknown> = { ...summary };
    if (Array.isArray(summary.projectIds)) {
      const keptProjects = rawProjectIds.filter((id) => readableProjects.has(id));
      const omittedProjects = rawProjectIds.length - keptProjects.length;
      out.projectIds = keptProjects;
      if (omittedProjects > 0) out.omittedUnreadableProjectCount = omittedProjects;
    }
    if (Array.isArray(summary.sampleItems)) {
      const keptSamples: Array<Record<string, unknown>> = [];
      let omittedSamples = 0;
      for (const item of rawSamples) {
        const oid = typeof item.objectId === 'string' ? lower(item.objectId) : '';
        const readable = item.objectType === 'task'
          ? readableTasks.has(oid)
          : item.objectType === 'phase'
            ? readablePhases.has(oid)
            : false;
        if (!readable) {
          omittedSamples += 1;
          continue;
        }
        const cleaned: Record<string, unknown> = { ...item };
        if (typeof item.projectId === 'string') {
          if (readableProjects.has(lower(item.projectId))) cleaned.projectId = lower(item.projectId);
          else delete cleaned.projectId;
        }
        if ('phaseId' in item) {
          if (item.phaseId === null) {
            cleaned.phaseId = null;
          } else if (typeof item.phaseId === 'string') {
            if (readablePhases.has(lower(item.phaseId))) cleaned.phaseId = lower(item.phaseId);
            else delete cleaned.phaseId; // Omitted, never null
          }
        }
        keptSamples.push(cleaned);
      }
      out.sampleItems = keptSamples;
      if (omittedSamples > 0) {
        out.omittedUnreadableCount = (typeof summary.omittedUnreadableCount === 'number' ? summary.omittedUnreadableCount : 0) + omittedSamples;
      }
    }
    return out;
  }

  /**
   * Lightweight live drift summary (`leftSnapshotCount`, and for predicates `newlyMatchingCount`)
   * filtered strictly by the viewer's live read access so unreadable rows never leak.
   */
  async computeDriftSummary(
    viewer: AuthorizationActor,
    record: ApprovalRecord,
    q: Queryable = pool,
  ): Promise<{ leftSnapshotCount: number; newlyMatchingCount: number | null } | null> {
    if (record.kind !== 'change' || !record.change?.bulkMode || record.status !== 'pending') return null;
    const targetType = record.change.targetType;
    if (!isBulkTargetType(targetType)) return null;
    const isPhase = targetType === 'phase.access';
    const readCond = authorizationService.sqlCondition(
      viewer,
      'read',
      { type: isPhase ? 'phase' : 'task', id: isPhase ? 'ph.id' : 't.id' },
      2,
    );
    let driftPredicate: string;
    if (targetType === 'phase.access') {
      driftPredicate = `(ph.id IS NULL OR ph.status = 'archived' OR ph.restricted_access IS DISTINCT FROM COALESCE((abi.before_state->>'restricted')::boolean, false))`;
    } else if (targetType === 'task.access') {
      driftPredicate = `(t.id IS NULL OR t.status = 'archived' OR t.restricted_access IS DISTINCT FROM COALESCE((abi.before_state->>'restricted')::boolean, false))`;
    } else if (targetType === 'task.account_owner') {
      driftPredicate = `(t.id IS NULL OR t.status = 'archived' OR COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text IS DISTINCT FROM NULLIF(lower(COALESCE(abi.before_state->>'accountOwnerPrincipalId', '')), '') OR t.account_owner_principal_id::text IS DISTINCT FROM NULLIF(lower(COALESCE(abi.before_state->>'explicitAccountOwnerPrincipalId', '')), ''))`;
    } else {
      driftPredicate = `(t.id IS NULL OR t.status IN ('archived', 'completed') OR t.shepherd_principal_id::text IS DISTINCT FROM NULLIF(lower(COALESCE(abi.before_state->>'shepherdPrincipalId', '')), '') OR t.verifier_principal_id::text IS DISTINCT FROM NULLIF(lower(COALESCE(abi.before_state->>'verifierPrincipalId', '')), '') OR t.verification_none IS DISTINCT FROM COALESCE((abi.before_state->>'verificationNone')::boolean, false))`;
    }
    const joinSql = isPhase
      ? `LEFT JOIN phases ph ON ph.id = abi.object_id AND abi.object_type = 'phase'`
      : `LEFT JOIN tasks t ON t.id = abi.object_id AND abi.object_type = 'task' LEFT JOIN projects p ON p.id = t.project_id`;
    const leftRes = await q.query(
      `SELECT COUNT(*)::int AS cnt
         FROM approval_bulk_items abi
         ${joinSql}
        WHERE abi.approval_id = $1
          AND abi.apply_status = 'pending'
          AND abi.filing_eligibility = 'actionable'
          AND COALESCE((${readCond.sql}), FALSE)
          AND ${driftPredicate}`,
      [record.id, ...readCond.params],
    );
    const leftSnapshotCount = Number(leftRes.rows[0]?.cnt ?? 0);

    let newlyMatchingCount: number | null = null;
    if (record.change.bulkMode === 'predicate' && record.change.bulkSelector) {
      try {
        const normalized = normalizeSelector(targetType, record.change.bulkSelector, true);
        const pred = buildPredicateSql(targetType, normalized, viewer);
        const appParam = `$${pred.params.length + 1}`;
        const newRes = await q.query(
          `SELECT COUNT(*)::int AS cnt
             FROM (${pred.sql}) sub
            WHERE NOT EXISTS (
              SELECT 1 FROM approval_bulk_items abi
               WHERE abi.approval_id = ${appParam} AND abi.object_id = sub.id::uuid
            )`,
          [...pred.params, record.id],
        );
        newlyMatchingCount = Number(newRes.rows[0]?.cnt ?? 0);
      } catch {
        newlyMatchingCount = null;
      }
    }
    return { leftSnapshotCount, newlyMatchingCount };
  }

  /** Apply live selector & summary redaction to a mapped ApprovalRecord before returning from read routes. */
  async redactApprovalRecord<T extends ApprovalRecord>(
    viewer: AuthorizationActor,
    record: T,
    q: Queryable = pool,
    options?: { includeDrift?: boolean },
  ): Promise<T> {
    if (record.kind !== 'change' || !record.change?.bulkMode) return record;
    const [bulkSelector, bulkSummary, driftSummary] = await Promise.all([
      this.redactBulkSelector(viewer, record.change.bulkSelector ?? null, q),
      this.redactBulkSummary(viewer, record.change.bulkSummary ?? null, q),
      options?.includeDrift ? this.computeDriftSummary(viewer, record, q) : Promise.resolve(undefined),
    ]);
    return {
      ...record,
      change: {
        ...record.change,
        bulkSelector,
        bulkSummary,
        ...(driftSummary !== undefined ? { driftSummary } : {}),
      },
    };
  }

  private async evaluateRequesterContext(input: BulkPreviewInput): Promise<{
    accountId: string;
    tier: Tier;
    requesterHandle: string;
  }> {
    const requester = UUID_RE.test(input.requesterPrincipalId ?? '')
      ? await principalService.getPrincipalById(input.requesterPrincipalId)
      : undefined;
    if (!requester) {
      throw refuse(404, 'REQUESTER_NOT_FOUND', 'requester resolves to no principal', 'requester', '4.2', 'the requester is a live principal');
    }
    if (requester.legacyIdentity) {
      throw refuse(409, 'LEGACY_FROZEN', 'legacy identities are frozen out of Approval creation', 'requester', '4.2', 'legacy identities file nothing');
    }
    if (input.door === 'bearer') {
      if (!requester.parentPrincipalId) {
        throw refuse(422, 'AGENT_PLANE_ONLY', 'a bulk change request on this route is filed by a Connector or Agent credential', 'requester', '9.2', 'bearer door');
      }
      try {
        await agentMintService.assertRequesterLive(input.requesterPrincipalId, input.requestingCredentialId ?? '');
      } catch (e) {
        if (e instanceof AgentMintError) {
          throw refuse(e.status, e.code, e.message, 'requester', '4.1', 'the requester chain and credential are live');
        }
        throw e;
      }
      const chain = await delegationService.resolveChain(input.requesterPrincipalId);
      const root = chain.links[chain.links.length - 1];
      if (root.status !== 'active' || root.legacyIdentity) {
        throw refuse(409, root.legacyIdentity ? 'LEGACY_FROZEN' : 'GRANTEE_DISABLED',
          "the requester's Account is not an active, non-legacy Account", 'requester', '4.1', "the filer's Account is live");
      }
      const accountRow = await principalService.getPrincipalById(root.principalId);
      const role = resolveActorRole({ handle: String(accountRow?.handle ?? ''), principalRole: accountRow?.role ?? null });
      const tier: Tier = role === 'admin' ? 'root' : ROLE_ACT_ISSUER_ROLES.includes(role) ? 'administrator' : 'user';
      return { accountId: lower(root.principalId), tier, requesterHandle: requester.handle };
    }

    if (requester.parentPrincipalId || !input.session) {
      throw refuse(422, 'SESSION_ACCOUNT_ONLY', 'a login session files as its own Account', 'requester', '9.2', 'session door');
    }
    if (requester.status !== 'active') {
      throw refuse(409, 'REQUESTER_DISABLED', `the filing Account is ${requester.status}`, 'requester', '4.1', "the filer's Account is live");
    }
    const tier: Tier = input.session.isRoot ? 'root' : input.session.administratorOk ? 'administrator' : 'user';
    return { accountId: lower(requester.id), tier, requesterHandle: requester.handle };
  }

  private async validateAndNormalizeChange(
    q: Queryable,
    targetType: BulkTargetType,
    rawChange: unknown,
    ctx: { accountId: string; tier: Tier; filer: AuthorizationActor },
  ): Promise<Record<string, unknown>> {
    if (!rawChange || typeof rawChange !== 'object' || Array.isArray(rawChange)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'change must be a JSON object', 'requester', '3', 'change is a typed object');
    }
    const change = rawChange as Record<string, unknown>;
    const service = crs();

    if (targetType === 'task.access' || targetType === 'phase.access') {
      const unknown = Object.keys(change).filter((k) => k !== 'restricted').sort();
      if (unknown.length > 0) {
        throw refuse(422, 'UNKNOWN_FIELD', `Unknown ${targetType} change fields: ${unknown.join(', ')}`,
          'requester', '3', `${targetType} carries {restricted}`, { fields: unknown });
      }
      if (typeof change.restricted !== 'boolean') {
        throw refuse(422, 'RESTRICTED_REQUIRED', `a ${targetType} change is {restricted: true | false}`,
          'requester', '3', `the ${targetType} spec is {restricted}`);
      }
      return { restricted: change.restricted };
    }

    if (targetType === 'task.account_owner') {
      const unknown = Object.keys(change).filter((k) => k !== 'accountOwnerPrincipalId').sort();
      if (unknown.length > 0) {
        throw refuse(422, 'UNKNOWN_FIELD', `Unknown task.account_owner change fields: ${unknown.join(', ')}`,
          'requester', '3', 'task.account_owner carries {accountOwnerPrincipalId}', { fields: unknown });
      }
      const owner = await (service as any).ownerValue(change.accountOwnerPrincipalId, 'tasks', true, ctx, 'task.account_owner');
      return { accountOwnerPrincipalId: owner.id, ownerKind: owner.kind };
    }

    const allowed = ['shepherdPrincipalId', 'verifierPrincipalId', 'verificationNone', 'verificationMode'];
    const unknown = Object.keys(change).filter((k) => !allowed.includes(k)).sort();
    if (unknown.length > 0) {
      throw refuse(422, 'UNKNOWN_FIELD', `Unknown task.roles change fields: ${unknown.join(', ')}`,
        'requester', '3', `task.roles carries ${allowed.join(', ')}`, { fields: unknown });
    }
    const shepherd = change.shepherdPrincipalId;
    const verifier = change.verifierPrincipalId;
    const hasVerificationField = change.verificationNone !== undefined || change.verificationMode !== undefined;
    if (shepherd === undefined && verifier === undefined && !hasVerificationField) {
      throw refuse(422, 'INVALID_TASK_ROLE', 'a task.roles change names a Shepherd, a Verifier, or verificationNone',
        'requester', '3', 'the task.roles spec is {shepherdPrincipalId?, verifierPrincipalId?, verificationNone?}');
    }
    let verificationNone: boolean | undefined;
    if (hasVerificationField) {
      if (change.verificationNone !== undefined && typeof change.verificationNone !== 'boolean') {
        throw refuse(422, 'INVALID_VERIFICATION_NONE', 'verificationNone must be a boolean', 'requester', '3', 'verificationNone is a boolean');
      }
      if (change.verificationMode !== undefined && change.verificationMode !== 'none' && change.verificationMode !== 'verifier') {
        throw refuse(422, 'INVALID_VERIFICATION_NONE', "verificationMode must be 'none' or 'verifier'", 'requester', '3', "verificationMode is 'none' or 'verifier'");
      }
      const fromBool = change.verificationNone as boolean | undefined;
      const fromMode = change.verificationMode === 'none' ? true : change.verificationMode === 'verifier' ? false : undefined;
      if (fromBool !== undefined && fromMode !== undefined && fromBool !== fromMode) {
        throw refuse(422, 'INVALID_VERIFICATION_NONE', 'verificationNone and verificationMode disagree', 'requester', '3', 'verificationNone and verificationMode agree');
      }
      verificationNone = fromBool ?? fromMode;
      if (shepherd !== undefined || verifier !== undefined) {
        throw refuse(422, 'VERIFICATION_NONE_EXCLUSIVE', 'verificationNone is set or cleared on its own, without other role fields',
          'requester', '3', 'verificationNone is set or cleared on its own');
      }
    }
    if (shepherd !== undefined && (typeof shepherd !== 'string' || !UUID_RE.test(shepherd))) {
      throw refuse(422, 'INVALID_TASK_ROLE', 'shepherdPrincipalId must be a Principal UUID', 'requester', '3', 'a Shepherd is a principal');
    }
    if (verifier !== undefined && verifier !== null && (typeof verifier !== 'string' || !UUID_RE.test(verifier))) {
      throw refuse(422, 'INVALID_TASK_ROLE', 'verifierPrincipalId must be a Principal UUID or null', 'requester', '3', 'a Verifier is a principal or none');
    }
    const requested: Record<string, unknown> = {};
    if (shepherd !== undefined) requested.shepherdPrincipalId = lower(String(shepherd));
    if (verifier !== undefined) requested.verifierPrincipalId = verifier === null ? null : lower(String(verifier));
    if (verificationNone !== undefined) requested.verificationNone = verificationNone;

    for (const value of [requested.shepherdPrincipalId, requested.verifierPrincipalId]) {
      if (typeof value !== 'string') continue;
      const isGroup = (await q.query("SELECT 1 FROM principals WHERE id = $1 AND kind = 'group'", [value])).rows.length > 0;
      const readable = isGroup
        ? (service as any).directoryReadable(ctx.filer, 'groups', value)
        : await (service as any).principalReadable(ctx.filer, ctx.accountId, value, ctx.tier, true);
      if (!readable) {
        throw refuse(422, 'TASK_ROLE_PRINCIPAL_UNAVAILABLE', 'Every assigned Task role must resolve to an active Principal',
          'requester', '3', 'a role holder is an active principal the filer can name');
      }
    }
    return requested;
  }

  private async assertBulkStanding(
    filer: AuthorizationActor,
    tier: Tier,
    objects: Array<{ objectId: string; ownerIds: string[] }>,
  ): Promise<{ standing: FilingStanding; intersectedOwnerIds: string[] }> {
    const intersectedOwnerIds = intersectOwnerIds(objects.map((o) => o.ownerIds));
    if (tier === 'root' || tier === 'administrator') {
      return { standing: tier, intersectedOwnerIds };
    }
    const owned = await crs().ownedObjects(filer, objects);
    if (owned.length === 0) {
      throw refuse(403, 'REQUEST_STANDING_NONE',
        'this needs the owner tier on every object: you own none of these objects',
        'requester', '3.2', 'the owner tier is read from the owner sources alone', { tier: 'user' });
    }
    if (owned.length < objects.length) {
      throw refuse(403, 'TARGET_OUT_OF_SCOPE',
        `${objects.length - owned.length} of these objects lie outside your owner scope: file one request per Project`,
        'requester', '3.2', 'every object of a bulk request lies in the owner scope',
        { objects: objects.length - owned.length, hint: 'split-by-project' });
    }
    if (intersectedOwnerIds.length === 0) {
      throw refuse(403, 'TARGET_OUT_OF_SCOPE',
        'Matched objects do not share a single owner intersection: file one request per Project',
        'requester', '3.2', 'owner-tier bulk requests require a non-empty owner intersection',
        { hint: 'split-by-project' });
    }
    return { standing: 'owner', intersectedOwnerIds };
  }

  private async loadExplicitCandidates(
    q: Queryable,
    targetType: BulkTargetType,
    ids: string[],
    filer: AuthorizationActor,
  ): Promise<{ candidates: CandidateRow[]; unreadableCount: number }> {
    const objectType: 'task' | 'phase' = targetType === 'phase.access' ? 'phase' : 'task';
    const readable = await authorizationRepository.authorizedIds(filer, objectType, ids, 'read', q as any);
    const unreadableCount = ids.length - readable.size;
    if (readable.size === 0) {
      throw refuse(404, 'TARGET_NOT_FOUND', `none of the named ${objectType}s resolve to readable rows`,
        'target', '2', 'the target exists and is readable by the filer');
    }
    const readableList = [...readable].sort();
    const located = await (crs() as any).locateObjects(q as any, readableList.map((id) => ({ type: objectType, id })));
    const ownerMap = new Map<string, string[]>(located.objects.map((o: any) => [lower(o.objectId), o.ownerIds.map(lower).sort()]));

    if (objectType === 'phase') {
      const rows = (await q.query(
        `SELECT id::text AS id, name AS title, status, project_id::text AS project_id, restricted_access
           FROM phases WHERE id = ANY($1::uuid[]) ORDER BY id ASC`,
        [readableList],
      )).rows;
      if (rows.length === 0) {
        throw refuse(404, 'TARGET_NOT_FOUND', 'none of the named phases resolve to rows', 'target', '2', 'target exists');
      }
      return {
        unreadableCount,
        candidates: rows.map((r) => ({
          objectType: 'phase',
          objectId: lower(r.id),
          title: String(r.title ?? ''),
          status: String(r.status),
          projectId: r.project_id ? lower(r.project_id) : null,
          phaseId: null,
          beforeState: { restricted: Boolean(r.restricted_access) },
          ownerIds: ownerMap.get(`phase:${lower(r.id)}`) ?? [],
        })),
      };
    }

    const rows = (await q.query(
      `SELECT t.id::text AS id, t.title, t.status, t.project_id::text AS project_id, t.phase_id::text AS phase_id,
              t.shepherd_principal_id::text AS shepherd_principal_id,
              t.verifier_principal_id::text AS verifier_principal_id,
              t.verification_none,
              t.restricted_access,
              t.owner_principal_id::text AS assignee_principal_id,
              t.account_owner_principal_id::text AS explicit_account_owner_principal_id,
              COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS effective_account_owner_id,
              ao.kind AS effective_owner_kind
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN principals ao ON ao.id = COALESCE(t.account_owner_principal_id, p.owner_principal_id)
        WHERE t.id = ANY($1::uuid[])
        ORDER BY t.id ASC`,
      [readableList],
    )).rows;
    if (rows.length === 0) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'none of the named tasks resolve to rows', 'target', '2', 'target exists');
    }
    return {
      unreadableCount,
      candidates: rows.map((r) => ({
        objectType: 'task',
        objectId: lower(r.id),
        title: String(r.title ?? ''),
        status: String(r.status),
        projectId: r.project_id ? lower(r.project_id) : null,
        phaseId: r.phase_id ? lower(r.phase_id) : null,
        assigneePrincipalId: r.assignee_principal_id ? lower(r.assignee_principal_id) : null,
        beforeState: this.taskBeforeStateFromRow(targetType, r),
        ownerIds: ownerMap.get(`task:${lower(r.id)}`) ?? [],
      })),
    };
  }

  private taskBeforeStateFromRow(targetType: BulkTargetType, r: any): Record<string, unknown> {
    if (targetType === 'task.access') return { restricted: Boolean(r.restricted_access) };
    if (targetType === 'task.account_owner') {
      return {
        accountOwnerPrincipalId: r.effective_account_owner_id ? lower(r.effective_account_owner_id) : null,
        explicitAccountOwnerPrincipalId: r.explicit_account_owner_principal_id ? lower(r.explicit_account_owner_principal_id) : null,
        ownerKind: r.effective_owner_kind ?? null,
      };
    }
    return {
      shepherdPrincipalId: r.shepherd_principal_id ? lower(r.shepherd_principal_id) : null,
      verifierPrincipalId: r.verifier_principal_id ? lower(r.verifier_principal_id) : null,
      verificationNone: Boolean(r.verification_none),
    };
  }

  private async loadPredicateCandidates(
    q: Queryable,
    targetType: BulkTargetType,
    selector: NormalizedSelector,
    filer: AuthorizationActor,
    limit: number,
  ): Promise<{ candidates: CandidateRow[]; matchedCount: number; exceedsLimit: boolean }> {
    const objectType: 'task' | 'phase' = targetType === 'phase.access' ? 'phase' : 'task';
    const { sql, countSql, params } = buildPredicateSql(targetType, selector, filer);
    const countRow = (await q.query(countSql, params)).rows[0];
    const matchedCount = Number(countRow?.matched_count ?? 0);
    if (matchedCount > limit) {
      return { candidates: [], matchedCount, exceedsLimit: true };
    }
    if (matchedCount === 0) {
      return { candidates: [], matchedCount: 0, exceedsLimit: false };
    }
    const rows = (await q.query(sql, params)).rows;
    const located = await (crs() as any).locateObjects(q as any, rows.map((r) => ({ type: objectType, id: lower(r.id) })));
    const ownerMap = new Map<string, string[]>(located.objects.map((o: any) => [lower(o.objectId), o.ownerIds.map(lower).sort()]));

    return {
      matchedCount,
      exceedsLimit: false,
      candidates: rows.map((r) => ({
        objectType,
        objectId: lower(r.id),
        title: String(r.title ?? ''),
        status: String(r.status),
        projectId: r.project_id ? lower(r.project_id) : null,
        phaseId: r.phase_id ? lower(r.phase_id) : null,
        assigneePrincipalId: r.assignee_principal_id ? lower(r.assignee_principal_id) : null,
        beforeState: objectType === 'phase'
          ? { restricted: Boolean(r.restricted_access) }
          : this.taskBeforeStateFromRow(targetType, r),
        ownerIds: ownerMap.get(`${objectType}:${lower(r.id)}`) ?? [],
      })),
    };
  }

  private async evaluateCandidates(
    q: Queryable,
    targetType: BulkTargetType,
    candidates: CandidateRow[],
    requested: Record<string, unknown>,
    onIneligible: BulkOnIneligible,
    accountId: string,
    requesterPrincipalId: string,
    singlePendingByObject: Map<string, string>,
  ): Promise<{
    items: EvaluatedBulkItem[];
    actionableCount: number;
    skippedCounts: { alreadyAtTarget: number; ineligible: number };
    beforeHistogram: Record<string, number>;
    verifierFlags: {
      removesReviewCount: number;
      removesVerifierCount: number;
      requesterAsVerifierCount: number;
      assigneeAsVerifierCount: number;
      guardChainConflictCount: number;
    };
  }> {
    const items: EvaluatedBulkItem[] = [];
    let actionableCount = 0;
    let alreadyAtTarget = 0;
    let ineligible = 0;
    const beforeHistogram: Record<string, number> = {};
    const verifierFlags = {
      removesReviewCount: 0,
      removesVerifierCount: 0,
      requesterAsVerifierCount: 0,
      assigneeAsVerifierCount: 0,
      guardChainConflictCount: 0,
    };

    const rejectOrSkip = (status: number, code: string, message: string, objectId: string): { eligibility: BulkFilingEligibility; code: string } => {
      if (onIneligible === 'reject') {
        throw refuse(status, code, message, 'target', '4.2', 'explicit bulk defaults to reject on ineligible targets', { objectId });
      }
      ineligible += 1;
      return { eligibility: 'skipped_ineligible', code };
    };

    const service = crs();
    const sorted = [...candidates].sort((a, b) => (
      a.objectType < b.objectType ? -1 : a.objectType > b.objectType ? 1 : a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0
    ));

    for (let ordinal = 0; ordinal < sorted.length; ordinal += 1) {
      const c = sorted[ordinal];
      const histKey = c.status;
      beforeHistogram[histKey] = (beforeHistogram[histKey] ?? 0) + 1;

      let eligibility: BulkFilingEligibility = 'actionable';
      let filingCode: string | null = null;

      if (c.status === 'archived') {
        const res = rejectOrSkip(409, `${c.objectType.toUpperCase()}_ARCHIVED`, `the ${c.objectType} ${c.objectId} is archived`, c.objectId);
        eligibility = res.eligibility;
        filingCode = res.code;
      } else if (targetType === 'task.roles' && c.status === 'completed') {
        const res = rejectOrSkip(409, 'TASK_COMPLETED', `completed Task ${c.objectId} is excluded from task.roles`, c.objectId);
        eligibility = res.eligibility;
        filingCode = res.code;
      } else if (this.matchesRequested(targetType, c.beforeState, requested)) {
        eligibility = 'skipped_already_at_target';
        filingCode = 'ALREADY_HELD';
        alreadyAtTarget += 1;
      } else {
        const key = `${c.objectType}:${c.objectId}`;
        const existingPendingId = singlePendingByObject.get(key);
        if (existingPendingId) {
          if (onIneligible === 'reject') {
            throw refuse(409, 'BULK_OVERLAP_PENDING',
              `you already have an open single-object change request on ${key}: ${existingPendingId}`,
              'requester', '7.2', 'one open change per (target, object, requester Account)', { approvalId: existingPendingId, objectId: c.objectId });
          }
          ineligible += 1;
          eligibility = 'skipped_ineligible';
          filingCode = 'PENDING_SINGLE_REQUEST';
        } else if (targetType === 'task.roles') {
          const problem = await service.taskRoleProblem(q as any, c.objectId, requested);
          if (problem) {
            if (problem.code === 'CLAIMANT_VERIFIER_CONFLICT') verifierFlags.assigneeAsVerifierCount += 1;
            const res = rejectOrSkip(problem.status, problem.code, problem.message, c.objectId);
            eligibility = res.eligibility;
            filingCode = res.code;
          } else if (typeof requested.verifierPrincipalId === 'string') {
            const guarded = await verifierChainGuardIds(q as any, c.objectId);
            if (guarded.has(lower(requested.verifierPrincipalId))) {
              verifierFlags.guardChainConflictCount += 1;
              const res = rejectOrSkip(409, 'VERIFIER_IN_GUARD_CHAIN',
                `Verifier ${requested.verifierPrincipalId} lies in G(Task) for Task ${c.objectId}`, c.objectId);
              eligibility = res.eligibility;
              filingCode = res.code;
            }
          }
        }
      }

      if (eligibility === 'actionable') {
        actionableCount += 1;
        if (targetType === 'task.roles') {
          if (requested.verificationNone === true) verifierFlags.removesReviewCount += 1;
          if (requested.verifierPrincipalId === null && c.beforeState.verifierPrincipalId) verifierFlags.removesVerifierCount += 1;
          if (typeof requested.verifierPrincipalId === 'string') {
            if (lower(requested.verifierPrincipalId) === lower(requesterPrincipalId) || lower(requested.verifierPrincipalId) === lower(accountId)) {
              verifierFlags.requesterAsVerifierCount += 1;
            }
            if (c.assigneePrincipalId && lower(requested.verifierPrincipalId) === lower(c.assigneePrincipalId)) {
              verifierFlags.assigneeAsVerifierCount += 1;
            }
          }
        }
      }

      items.push({
        ordinal,
        objectType: c.objectType,
        objectId: c.objectId,
        ownerIds: c.ownerIds,
        beforeState: c.beforeState,
        filingEligibility: eligibility,
        filingCode,
        title: c.title,
        projectId: c.projectId,
        phaseId: c.phaseId,
      });
    }

    return {
      items,
      actionableCount,
      skippedCounts: { alreadyAtTarget, ineligible },
      beforeHistogram,
      verifierFlags,
    };
  }

  private matchesRequested(targetType: BulkTargetType, before: Record<string, unknown>, requested: Record<string, unknown>): boolean {
    if (targetType === 'task.access' || targetType === 'phase.access') {
      return Boolean(before.restricted) === Boolean(requested.restricted);
    }
    if (targetType === 'task.account_owner') {
      return lower(String(before.explicitAccountOwnerPrincipalId ?? '')) === lower(String(requested.accountOwnerPrincipalId ?? ''))
        && String(before.explicitAccountOwnerPrincipalId ?? '') !== '';
    }
    return Object.keys(requested).every((k) => (before[k] ?? null) === requested[k]);
  }

  private parseCommonInputs(body: Record<string, unknown>, allowedFields: readonly string[]): {
    targetType: BulkTargetType;
    bulkMode: BulkMode;
    explicitIds?: string[];
    rawSelector?: unknown;
    onIneligible: BulkOnIneligible;
  } {
    const unknown = Object.keys(body).filter((k) => !allowedFields.includes(k)).sort();
    if (unknown.length > 0) {
      throw refuse(422, 'UNKNOWN_FIELD', `Unknown bulk change-request fields: ${unknown.join(', ')}`,
        'requester', '5.1', `bulk request carries only: ${allowedFields.join(', ')}`, { fields: unknown });
    }
    const rawTarget = body.targetType;
    if (typeof rawTarget !== 'string') {
      throw refuse(422, 'TARGET_TYPE_UNKNOWN', 'targetType must name a bulk-eligible change target type', 'requester', '3.1', 'closed targetType');
    }
    if (!isBulkTargetType(rawTarget)) {
      if (rawTarget === 'report.visibility') {
        throw refuse(422, 'TARGET_NOT_REQUESTABLE', 'report.visibility is excluded from v1 bulk change requests (E1030 Q2 B)', 'requester', '3.1', 'only v1 bulk targets allowed');
      }
      throw refuse(422, 'TARGET_TYPE_UNKNOWN', `targetType ${rawTarget} is not eligible for bulk change requests (allowed: ${BULK_TARGET_TYPES.join(', ')})`,
        'requester', '3.1', 'v1 bulk targets');
    }

    const hasIds = body.targetIds !== undefined;
    const hasSelector = body.selector !== undefined;
    if (hasIds === hasSelector) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'Provide exactly one of targetIds (explicit) or selector (predicate)',
        'requester', '2', 'targetIds and selector are mutually exclusive');
    }
    const bulkMode: BulkMode = hasIds ? 'explicit' : 'predicate';
    let onIneligible: BulkOnIneligible = bulkMode === 'predicate' ? 'skip' : 'reject';
    if (body.onIneligible !== undefined) {
      if (body.onIneligible !== 'reject' && body.onIneligible !== 'skip') {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', "onIneligible must be 'reject' or 'skip'", 'requester', '4.2', 'onIneligible');
      }
      onIneligible = body.onIneligible;
    }

    return {
      targetType: rawTarget,
      bulkMode,
      explicitIds: hasIds ? normalizeExplicitTargetIds(body.targetIds) : undefined,
      rawSelector: hasSelector ? body.selector : undefined,
      onIneligible,
    };
  }

  /**
   * Read-only bulk preview (`POST /approvals/requests/preview-bulk` & `POST /delegation/access-requests/preview-bulk`).
   * Zero side effects: writes no approvals, audit_events, or quota consumption.
   */
  async previewBulk(input: BulkPreviewInput): Promise<Record<string, unknown>> {
    assertBulkEnabled();
    const { accountId, tier } = await this.evaluateRequesterContext(input);
    const { targetType, bulkMode, explicitIds, rawSelector, onIneligible } = this.parseCommonInputs(input.body, PREVIEW_BODY_FIELDS);
    const normalizedSelector = bulkMode === 'predicate'
      ? normalizeSelector(targetType, rawSelector, tier === 'root' || tier === 'administrator')
      : null;
    const requested = await this.validateAndNormalizeChange(pool, targetType, input.body.change, {
      accountId, tier, filer: input.authorizationActor,
    });
    const limit = maxMatchedObjects();

    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = '${BULK_PREVIEW_STATEMENT_TIMEOUT_MS}'`);

      let candidates: CandidateRow[] = [];
      let matchedCount = 0;
      let unreadableCount = 0;
      let exceedsLimit = false;

      if (bulkMode === 'explicit') {
        const res = await this.loadExplicitCandidates(client, targetType, explicitIds!, input.authorizationActor);
        candidates = res.candidates;
        unreadableCount = res.unreadableCount;
        matchedCount = candidates.length;
      } else {
        const res = await this.loadPredicateCandidates(client, targetType, normalizedSelector!, input.authorizationActor, limit);
        candidates = res.candidates;
        matchedCount = res.matchedCount;
        exceedsLimit = res.exceedsLimit;
      }

      if (exceedsLimit || matchedCount === 0) {
        await client.query('ROLLBACK');
        const redactedSelector = normalizedSelector
          ? await this.redactBulkSelector(input.authorizationActor, normalizedSelector as unknown as Record<string, unknown>)
          : null;
        return {
          eligible: false,
          targetType,
          bulkMode,
          matchedCount,
          actionableCount: 0,
          skippedCounts: { alreadyAtTarget: 0, ineligible: 0, unreadable: unreadableCount },
          exceedsLimit,
          limit,
          crossProject: Boolean(normalizedSelector && 'crossProject' in normalizedSelector && normalizedSelector.crossProject),
          projectIds: [],
          deciders: { rule: changeDecidersRule(targetType) },
          beforeHistogram: {},
          verifierFlags: {},
          sampleItems: [],
          bulkSelector: redactedSelector,
          previewHash: null,
        };
      }

      await this.assertBulkStanding(
        input.authorizationActor,
        tier,
        candidates.map((c) => ({ objectId: `${c.objectType}:${c.objectId}`, ownerIds: c.ownerIds })),
      );

      const singlePending = await this.loadSingleObjectPendingMap(
        client,
        targetType,
        accountId,
        candidates.map((c) => `${c.objectType}:${c.objectId}`),
      );

      const evalRes = await this.evaluateCandidates(
        client,
        targetType,
        candidates,
        requested,
        onIneligible,
        accountId,
        input.requesterPrincipalId,
        singlePending,
      );
      await client.query('ROLLBACK');

      const projectIds = [...new Set(candidates.map((c) => c.projectId).filter((id): id is string => Boolean(id)))].sort();
      const crossProject = projectIds.length > 1 || Boolean(normalizedSelector && 'crossProject' in normalizedSelector && normalizedSelector.crossProject);
      const previewHash = computeBulkSnapshotHash(targetType, bulkMode, evalRes.items);

      const sampleItems = evalRes.items.slice(0, 20).map((it) => ({
        ordinal: it.ordinal,
        objectType: it.objectType,
        objectId: it.objectId,
        title: it.title,
        ...(it.projectId ? { projectId: it.projectId } : {}),
        ...(it.phaseId !== null ? { phaseId: it.phaseId } : {}),
        beforeState: it.beforeState,
        filingEligibility: it.filingEligibility,
        filingCode: it.filingCode ?? null,
      }));

      const [redactedSelector, redactedSummary] = await Promise.all([
        normalizedSelector
          ? this.redactBulkSelector(input.authorizationActor, normalizedSelector as unknown as Record<string, unknown>)
          : Promise.resolve(null),
        this.redactBulkSummary(input.authorizationActor, { projectIds, sampleItems }),
      ]);

      return {
        eligible: evalRes.actionableCount > 0,
        targetType,
        bulkMode,
        matchedCount,
        actionableCount: evalRes.actionableCount,
        skippedCounts: { ...evalRes.skippedCounts, unreadable: unreadableCount },
        exceedsLimit: false,
        limit,
        crossProject,
        projectIds: (redactedSummary?.projectIds as string[]) ?? projectIds,
        deciders: { rule: changeDecidersRule(targetType) },
        beforeHistogram: evalRes.beforeHistogram,
        verifierFlags: evalRes.verifierFlags,
        sampleItems: (redactedSummary?.sampleItems as unknown[]) ?? sampleItems,
        bulkSelector: redactedSelector,
        previewHash,
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  private async loadSingleObjectPendingMap(
    q: Queryable,
    targetType: BulkTargetType,
    accountId: string,
    objectIds: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (objectIds.length === 0) return out;
    const rows = (await q.query(
      `SELECT object_id, approval_id::text AS approval_id
         FROM approval_change_objects
        WHERE pending AND target_type = $1 AND requester_account_id = $2 AND object_id = ANY($3::text[])`,
      [targetType, accountId, objectIds],
    )).rows;
    for (const r of rows) out.set(String(r.object_id), String(r.approval_id));
    return out;
  }

  /**
   * File a bulk change request (`POST /approvals/requests/bulk` & `POST /delegation/access-requests/bulk`).
   */
  async fileBulk(input: BulkFileInput, actor: AuditActor): Promise<ApprovalRecord> {
    assertBulkEnabled();
    try {
      const { accountId, tier, requesterHandle } = await this.evaluateRequesterContext(input);
      const { targetType, bulkMode, explicitIds, rawSelector, onIneligible } = this.parseCommonInputs(input.body, FILE_BODY_FIELDS);
      const normalizedSelector = bulkMode === 'predicate'
        ? normalizeSelector(targetType, rawSelector, tier === 'root' || tier === 'administrator')
        : null;

      const reasonRaw = typeof input.body.reason === 'string' ? input.body.reason.trim() : '';
      const reasonLen = [...reasonRaw].length;
      if (reasonLen < CHANGE_REASON_MIN || reasonLen > CHANGE_REASON_MAX) {
        throw refuse(422, 'INVALID_REASON', `reason is mandatory, ${CHANGE_REASON_MIN}-${CHANGE_REASON_MAX} characters (got ${reasonLen})`,
          'requester', '2.1', 'reason is 20-2,000 characters');
      }

      const expectedPreviewHash = input.body.expectedPreviewHash;
      if (expectedPreviewHash !== undefined && (typeof expectedPreviewHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedPreviewHash))) {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', 'expectedPreviewHash must be a 64-char hex SHA-256 string',
          'requester', '5.1', 'expectedPreviewHash format');
      }

      const requested = await this.validateAndNormalizeChange(pool, targetType, input.body.change, {
        accountId, tier, filer: input.authorizationActor,
      });
      await (crs() as any).assertQuota(input.requesterPrincipalId);

      const limit = maxMatchedObjects();
      const client = await pool.connect();
      let approvalId = '';
      let subject = '';
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('bulk_change_file:' || $1 || ':' || $2))`, [accountId, targetType]);

        let candidates: CandidateRow[] = [];
        let unreadableCount = 0;

        if (bulkMode === 'explicit') {
          const res = await this.loadExplicitCandidates(client, targetType, explicitIds!, input.authorizationActor);
          candidates = res.candidates;
          unreadableCount = res.unreadableCount;
        } else {
          const res = await this.loadPredicateCandidates(client, targetType, normalizedSelector!, input.authorizationActor, limit);
          if (res.exceedsLimit) {
            throw refuse(422, 'BULK_TARGET_LIMIT_EXCEEDED',
              `Predicate matched ${res.matchedCount} objects, exceeding limit ${limit}`,
              'requester', '2', `predicate matches capped at ${limit}`, { matchedCount: res.matchedCount, limit });
          }
          if (res.matchedCount === 0) {
            throw refuse(422, 'BULK_NO_ACTIONABLE_TARGETS', 'Predicate matched zero readable objects',
              'target', '2', 'bulk request must match at least one object');
          }
          candidates = res.candidates;
        }

        const { intersectedOwnerIds } = await this.assertBulkStanding(
          input.authorizationActor,
          tier,
          candidates.map((c) => ({ objectId: `${c.objectType}:${c.objectId}`, ownerIds: c.ownerIds })),
        );

        const itemQuotaRow = (await client.query(
          `SELECT COALESCE(SUM(a.bulk_target_count), 0)::int AS open_items
             FROM approvals a
             JOIN approval_change_objects aco ON aco.approval_id = a.id AND aco.ordinal = 0
            WHERE a.status = 'pending' AND a.bulk_mode IS NOT NULL AND aco.requester_account_id = $1`,
          [accountId],
        )).rows[0];
        const openItems = Number(itemQuotaRow?.open_items ?? 0);
        if (openItems + candidates.length > BULK_MAX_PENDING_ITEMS_PER_ACCOUNT) {
          throw refuse(429, 'BULK_ITEM_QUOTA_EXCEEDED',
            `Open pending bulk items (${openItems} + ${candidates.length}) exceeds limit of ${BULK_MAX_PENDING_ITEMS_PER_ACCOUNT} per Account`,
            'requester', '6.1', 'max 10,000 open bulk items per Account', { openItems, requestedItems: candidates.length, limit: BULK_MAX_PENDING_ITEMS_PER_ACCOUNT });
        }

        const bulkScopeHash = computeBulkScopeHash(targetType, bulkMode, {
          objects: candidates.map((c) => ({ objectType: c.objectType, objectId: c.objectId })),
          selector: normalizedSelector as unknown as Record<string, unknown> | undefined,
        });
        const anchorObjectId = `bulk:${bulkScopeHash}`;

        const dupRow = (await client.query(
          `SELECT approval_id::text AS approval_id FROM approval_change_objects
            WHERE pending AND target_type = $1 AND object_id = $2 AND requester_account_id = $3
            LIMIT 1`,
          [targetType, anchorObjectId, accountId],
        )).rows[0];
        if (dupRow) {
          throw refuse(409, 'CHANGE_PENDING',
            `you already have a pending identical bulk change request: ${dupRow.approval_id}`,
            'requester', '7.2', 'one pending bulk scope per (target, scope, requester Account)', { approvalId: dupRow.approval_id });
        }

        const candidateKeys = candidates.map((c) => `${c.objectType}:${c.objectId}`);
        const overlapBulkRow = (await client.query(
          `SELECT a.id::text AS approval_id
             FROM approval_bulk_items abi
             JOIN approvals a ON a.id = abi.approval_id
             JOIN approval_change_objects aco ON aco.approval_id = a.id AND aco.ordinal = 0
            WHERE aco.requester_account_id = $1
              AND a.target_type = $2
              AND (a.status = 'pending' OR (a.status = 'approved' AND a.applied_at IS NULL))
              AND abi.apply_status = 'pending'
              AND abi.filing_eligibility = 'actionable'
              AND (abi.object_type || ':' || abi.object_id::text) = ANY($3::text[])
            ORDER BY a.requested_at ASC
            LIMIT 1`,
          [accountId, targetType, candidateKeys],
        )).rows[0];
        if (overlapBulkRow) {
          throw refuse(409, 'BULK_OVERLAP_PENDING',
            `overlapping bulk request already open for your Account: ${overlapBulkRow.approval_id}`,
            'requester', '7.2', 'per-requester-Account non-overlapping bulk scopes', { approvalId: overlapBulkRow.approval_id });
        }

        const singlePending = await this.loadSingleObjectPendingMap(client, targetType, accountId, candidateKeys);
        const evalRes = await this.evaluateCandidates(
          client,
          targetType,
          candidates,
          requested,
          onIneligible,
          accountId,
          input.requesterPrincipalId,
          singlePending,
        );

        if (evalRes.actionableCount === 0) {
          if (evalRes.skippedCounts.alreadyAtTarget > 0 && evalRes.skippedCounts.ineligible === 0) {
            throw refuse(409, 'ALREADY_HELD', 'All matched targets already hold the requested state', 'target', '4.1', 'actionable targets required');
          }
          throw refuse(422, 'BULK_NO_ACTIONABLE_TARGETS', 'No actionable targets matched the bulk request',
            'target', '4.1', 'bulk request must have >= 1 actionable target');
        }

        const snapshotHash = computeBulkSnapshotHash(targetType, bulkMode, evalRes.items);
        if (expectedPreviewHash && expectedPreviewHash !== snapshotHash) {
          throw refuse(409, 'BULK_PREVIEW_STALE',
            'Target set or object state changed since preview; re-run preview-bulk before filing',
            'requester', '5.1', 'expectedPreviewHash matches frozen snapshotHash');
        }

        const projectIds = [...new Set(candidates.map((c) => c.projectId).filter((id): id is string => Boolean(id)))].sort();
        const crossProject = projectIds.length > 1 || Boolean(normalizedSelector && 'crossProject' in normalizedSelector && normalizedSelector.crossProject);
        const sampleItems = evalRes.items.slice(0, 20).map((it) => ({
          ordinal: it.ordinal,
          objectType: it.objectType,
          objectId: it.objectId,
          title: it.title,
          ...(it.projectId ? { projectId: it.projectId } : {}),
          ...(it.phaseId !== null ? { phaseId: it.phaseId } : {}),
          beforeState: it.beforeState,
          filingEligibility: it.filingEligibility,
          filingCode: it.filingCode ?? null,
        }));

        const bulkSummary = {
          matchedCount: candidates.length,
          actionableCount: evalRes.actionableCount,
          skippedCounts: { ...evalRes.skippedCounts, unreadable: unreadableCount },
          crossProject,
          projectIds,
          beforeHistogram: evalRes.beforeHistogram,
          verifierFlags: evalRes.verifierFlags,
          sampleItems,
          snapshotHash,
        };

        const sessionEvidence = input.door === 'session'
          ? { door: 'request', authMethod: input.session?.authMethod ?? null, standing: tier }
          : null;

        const created = await client.query(
          `INSERT INTO approvals
             (kind, requester_principal_id, requesting_credential_id, session_evidence, grantee_principal_id, grantee_type,
              requested_scopes, requested_rules, reason, related_task_id, related_phase_id, pending_expires_at,
              target_type, target_id, target_objects, change_spec, scope_project_ids, scope_report_ids, scope_group_ids,
              bulk_mode, bulk_selector, bulk_summary, bulk_target_count, bulk_snapshot_hash)
           VALUES ('change', $1, $2, $3::jsonb, NULL, NULL,
                   '[]'::jsonb, '[]'::jsonb, $4, NULL, NULL, $5,
                   $6, NULL, NULL, $7::jsonb, $8::uuid[], '{}'::uuid[], '{}'::uuid[],
                   $9, $10::jsonb, $11::jsonb, $12, $13)
           RETURNING id`,
          [
            input.requesterPrincipalId,
            sessionEvidence ? null : input.requestingCredentialId,
            sessionEvidence ? JSON.stringify(sessionEvidence) : null,
            reasonRaw,
            new Date(Date.now() + CHANGE_PENDING_TTL_MS),
            targetType,
            JSON.stringify({ type: targetType, before: { histogram: evalRes.beforeHistogram }, requested }),
            projectIds,
            bulkMode,
            normalizedSelector ? JSON.stringify(normalizedSelector) : null,
            JSON.stringify(bulkSummary),
            evalRes.items.length,
            snapshotHash,
          ],
        );
        approvalId = String(created.rows[0].id);

        await client.query(
          `INSERT INTO approval_change_objects
             (approval_id, ordinal, target_type, object_id, owner_ids, grantee_type, grantee_principal_id, requester_account_id)
           VALUES ($1, 0, $2, $3, $4::uuid[], NULL, NULL, $5)`,
          [approvalId, targetType, anchorObjectId, intersectedOwnerIds, accountId],
        );

        for (let offset = 0; offset < evalRes.items.length; offset += BULK_INSERT_BATCH_SIZE) {
          const batch = evalRes.items.slice(offset, offset + BULK_INSERT_BATCH_SIZE);
          await client.query(
            `INSERT INTO approval_bulk_items
               (approval_id, ordinal, object_type, object_id, owner_ids, before_state, filing_eligibility, filing_code, apply_status)
             SELECT $1::uuid, u.ordinal, u.object_type, u.object_id, u.owner_ids::uuid[], u.before_state,
                    u.filing_eligibility, u.filing_code, u.apply_status
               FROM UNNEST(
                 $2::integer[],
                 $3::text[],
                 $4::uuid[],
                 $5::text[],
                 $6::jsonb[],
                 $7::text[],
                 $8::text[],
                 $9::text[]
               ) AS u(ordinal, object_type, object_id, owner_ids, before_state, filing_eligibility, filing_code, apply_status)`,
            [
              approvalId,
              batch.map((it) => it.ordinal),
              batch.map((it) => it.objectType),
              batch.map((it) => it.objectId),
              batch.map((it) => `{${it.ownerIds.join(',')}}`),
              batch.map((it) => JSON.stringify(it.beforeState)),
              batch.map((it) => it.filingEligibility),
              batch.map((it) => it.filingCode ?? null),
              batch.map((it) => (it.filingEligibility === 'actionable' ? 'pending' : it.filingEligibility)),
            ],
          );
        }

        subject = `bulk ${targetType} (${evalRes.actionableCount} actionable / ${evalRes.items.length} total)`;
        const eventMeta = {
          kind: 'change',
          targetType,
          bulkMode,
          bulkTargetCount: evalRes.items.length,
          actionableCount: evalRes.actionableCount,
          snapshotHash,
          scopeHash: bulkScopeHash,
        };
        await client.query(
          `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
           VALUES ($1, 'approval.requested', $2, $3, $4::jsonb)`,
          [approvalId, actor.principalId ?? null, actor.handle || requesterHandle, JSON.stringify(eventMeta)],
        );
        await auditService.record({
          action: 'approval.request',
          actor,
          resourceType: 'approval',
          resourceId: approvalId,
          metadata: { ...eventMeta, reason: reasonRaw, chain: await auditChainFor(client, input.requesterPrincipalId) },
        }, client);

        await client.query('COMMIT');
        approvalSvc().dispatchApprovalNotice(approvalId, input.requesterPrincipalId, requesterHandle, 'change', subject);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }

      const record = await approvalSvc().get(approvalId);
      return this.redactApprovalRecord(input.authorizationActor, record);
    } catch (e) {
      if (e instanceof ApprovalError) {
        await auditService.record({
          action: 'approval.request',
          actor,
          outcome: 'denied',
          resourceType: 'approval',
          resourceId: null,
          metadata: {
            refusal: e.code,
            chain: await auditChainFor(pool, input.requesterPrincipalId).catch(() => []),
            ...(e.refusal ?? {}),
          },
        }).catch(() => undefined);
      }
      throw e;
    }
  }

  /**
   * (C3) Recompute snapshotHash under FOR UPDATE lock on approval_bulk_items at decide.
   * Fails closed (409 BULK_SNAPSHOT_INTEGRITY_FAILED) and records a high-severity audit event on mismatch.
   */
  async recomputeAndVerifySnapshotHashUnderLock(
    client: PoolClient,
    approvalRow: any,
    actor: AuditActor,
  ): Promise<{ actionableCount: number; totalCount: number }> {
    const approvalId = String(approvalRow.id);
    const itemsRes = await client.query(
      `SELECT ordinal, object_type, object_id, owner_ids, before_state, filing_eligibility, filing_code
         FROM approval_bulk_items
        WHERE approval_id = $1
        ORDER BY ordinal ASC
        FOR UPDATE`,
      [approvalId],
    );
    const rows = itemsRes.rows;
    const mapped: BulkSnapshotItemInput[] = rows.map((r) => ({
      ordinal: Number(r.ordinal),
      objectType: String(r.object_type) as 'task' | 'phase',
      objectId: lower(String(r.object_id)),
      ownerIds: Array.isArray(r.owner_ids) ? r.owner_ids.map((id: any) => lower(String(id))).sort() : [],
      beforeState: typeof r.before_state === 'string' ? JSON.parse(r.before_state) : (r.before_state ?? {}),
      filingEligibility: String(r.filing_eligibility) as BulkFilingEligibility,
      filingCode: r.filing_code ? String(r.filing_code) : null,
    }));

    const recomputed = computeBulkSnapshotHash(
      String(approvalRow.target_type) as BulkTargetType,
      String(approvalRow.bulk_mode) as BulkMode,
      mapped,
    );
    const storedSummary = typeof approvalRow.bulk_summary === 'string'
      ? JSON.parse(approvalRow.bulk_summary)
      : (approvalRow.bulk_summary ?? {});

    if (
      rows.length !== Number(approvalRow.bulk_target_count)
      || recomputed !== String(approvalRow.bulk_snapshot_hash)
      || (storedSummary.snapshotHash && recomputed !== String(storedSummary.snapshotHash))
    ) {
      await auditService.record({
        action: 'approval.bulk_integrity_failed',
        actor,
        outcome: 'denied',
        resourceType: 'approval',
        resourceId: approvalId,
        metadata: {
          expectedHash: approvalRow.bulk_snapshot_hash,
          recomputedHash: recomputed,
          expectedCount: Number(approvalRow.bulk_target_count),
          actualCount: rows.length,
        },
      }).catch(() => undefined);
      throw refuse(409, 'BULK_SNAPSHOT_INTEGRITY_FAILED',
        'Frozen bulk snapshot integrity verification failed under lock; decision aborted',
        'decider', '4.1', '(C3) recomputed snapshotHash must equal stored bulk_snapshot_hash');
    }

    const actionableCount = mapped.filter((it) => it.filingEligibility === 'actionable').length;
    return { actionableCount, totalCount: rows.length };
  }

  /**
   * Live-filtered bulk-items listing (`GET /approvals/:id/bulk-items` and `GET /delegation/access-requests/:approvalId/bulk-items`).
   * Every row is filtered live in SQL via `authorizationService.sqlCondition(viewer, 'read', ...)`.
   * Unreadable rows are omitted completely; `omittedUnreadableCount` exposes aggregate count only.
   */
  async listBulkItems(
    viewer: AuthorizationActor,
    approvalId: string,
    query: BulkItemsQuery,
  ): Promise<{
    items: Array<Record<string, unknown>>;
    nextCursor: number | null;
    totalSnapshotCount: number;
    visibleMatchingCount: number;
    omittedUnreadableCount: number;
    format: 'json' | 'csv';
    csv?: string;
  }> {
    assertBulkEnabled();
    if (!UUID_RE.test(approvalId)) {
      throw new ApprovalError(404, 'APPROVAL_NOT_FOUND', 'No such approval');
    }
    const appRow = (await pool.query(
      `SELECT id, kind, target_type, bulk_mode, bulk_target_count FROM approvals WHERE id = $1`,
      [approvalId],
    )).rows[0];
    if (!appRow || appRow.kind !== 'change' || !appRow.bulk_mode) {
      throw new ApprovalError(404, 'APPROVAL_NOT_FOUND', 'No such bulk approval');
    }

    const cursor = query.cursor !== undefined ? Number(query.cursor) : -1;
    if (!Number.isInteger(cursor) || cursor < -1) {
      throw refuse(400, 'INVALID_QUERY_VALUE', 'cursor must be a non-negative integer ordinal', 'requester', '5.1', 'cursor');
    }
    const rawLimit = query.limit !== undefined ? Number(query.limit) : 50;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) {
      throw refuse(400, 'INVALID_QUERY_VALUE', 'limit must be an integer between 1 and 200', 'requester', '5.1', 'limit 1..200');
    }
    const filter = typeof query.filter === 'string' ? query.filter : 'all';
    if (!['all', 'actionable', 'applied', 'skipped', 'failed'].includes(filter)) {
      throw refuse(400, 'INVALID_QUERY_VALUE', 'filter must be one of all, actionable, applied, skipped, failed', 'requester', '5.1', 'filter');
    }
    const format = query.format === 'csv' ? 'csv' : query.format === undefined || query.format === 'json' ? 'json' : null;
    if (!format) {
      throw refuse(400, 'INVALID_QUERY_VALUE', 'format must be json or csv', 'requester', '5.1', 'format');
    }

    let filterClause = 'TRUE';
    if (filter === 'actionable') filterClause = `abi.filing_eligibility = 'actionable'`;
    else if (filter === 'applied') filterClause = `abi.apply_status = 'applied'`;
    else if (filter === 'skipped') filterClause = `abi.apply_status IN ('skipped_already_at_target', 'skipped_ineligible', 'skipped_drifted')`;
    else if (filter === 'failed') filterClause = `abi.apply_status IN ('failed', 'cancelled')`;

    const isPhase = String(appRow.target_type) === 'phase.access';
    const taskRead = authorizationService.sqlCondition(viewer, 'read', { type: 'task', id: 't.id' }, 2);
    const phaseRead = authorizationService.sqlCondition(viewer, 'read', { type: 'phase', id: 'ph.id' }, 2);

    const readJoinAndPred = isPhase
      ? {
        joinSql: `JOIN phases ph ON ph.id = abi.object_id AND abi.object_type = 'phase'`,
        readSql: `COALESCE((${phaseRead.sql}), FALSE)`,
        readParams: phaseRead.params,
        selectCols: `ph.name AS title, ph.project_id::text AS project_id, NULL::text AS phase_id`,
      }
      : {
        joinSql: `JOIN tasks t ON t.id = abi.object_id AND abi.object_type = 'task'`,
        readSql: `COALESCE((${taskRead.sql}), FALSE)`,
        readParams: taskRead.params,
        selectCols: `t.title AS title, t.project_id::text AS project_id, t.phase_id::text AS phase_id`,
      };

    const countRes = (await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE ${filterClause})::int AS total_matching,
         COUNT(*) FILTER (WHERE ${filterClause} AND ${readJoinAndPred.readSql})::int AS visible_matching
         FROM approval_bulk_items abi
         LEFT JOIN ${isPhase ? "phases ph ON ph.id = abi.object_id AND abi.object_type = 'phase'" : "tasks t ON t.id = abi.object_id AND abi.object_type = 'task'"}
        WHERE abi.approval_id = $1`,
      [approvalId, ...readJoinAndPred.readParams],
    )).rows[0];

    const totalMatching = Number(countRes?.total_matching ?? 0);
    const visibleMatchingCount = Number(countRes?.visible_matching ?? 0);
    const omittedUnreadableCount = Math.max(0, totalMatching - visibleMatchingCount);

    const rowsRes = await pool.query(
      `SELECT abi.ordinal, abi.object_type, abi.object_id::text AS object_id, abi.before_state,
              abi.filing_eligibility, abi.filing_code, abi.apply_status, abi.error_code, abi.error_detail, abi.applied_at,
              ${readJoinAndPred.selectCols}
         FROM approval_bulk_items abi
         ${readJoinAndPred.joinSql}
        WHERE abi.approval_id = $1
          AND (${filterClause})
          AND (${readJoinAndPred.readSql})
          AND abi.ordinal > $${2 + readJoinAndPred.readParams.length}
        ORDER BY abi.ordinal ASC
        LIMIT $${3 + readJoinAndPred.readParams.length}`,
      [approvalId, ...readJoinAndPred.readParams, cursor, rawLimit + 1],
    );

    const hasMore = rowsRes.rows.length > rawLimit;
    const pageRows = hasMore ? rowsRes.rows.slice(0, rawLimit) : rowsRes.rows;

    const refProjectIds = [...new Set(pageRows.map((r) => r.project_id).filter((id): id is string => Boolean(id)).map(lower))];
    const refPhaseIds = [...new Set(pageRows.map((r) => r.phase_id).filter((id): id is string => Boolean(id)).map(lower))];
    const [readableProjects, readablePhases] = await Promise.all([
      refProjectIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'project', refProjectIds, 'read') : Promise.resolve(new Set<string>()),
      refPhaseIds.length > 0 ? authorizationRepository.authorizedIds(viewer, 'phase', refPhaseIds, 'read') : Promise.resolve(new Set<string>()),
    ]);

    const items = pageRows.map((r) => {
      const item: Record<string, unknown> = {
        ordinal: Number(r.ordinal),
        objectType: String(r.object_type),
        objectId: lower(String(r.object_id)),
        title: String(r.title ?? ''),
        beforeState: typeof r.before_state === 'string' ? JSON.parse(r.before_state) : r.before_state,
        filingEligibility: String(r.filing_eligibility),
        filingCode: r.filing_code ?? null,
        applyStatus: String(r.apply_status),
        errorCode: r.error_code ?? null,
        errorDetail: r.error_detail ?? null,
        appliedAt: r.applied_at ? new Date(r.applied_at).toISOString() : null,
      };
      if (r.project_id && readableProjects.has(lower(String(r.project_id)))) {
        item.projectId = lower(String(r.project_id));
      }
      if (r.phase_id === null) {
        if (!isPhase) item.phaseId = null;
      } else if (r.phase_id && readablePhases.has(lower(String(r.phase_id)))) {
        item.phaseId = lower(String(r.phase_id));
      }
      return item;
    });

    const nextCursor = hasMore && items.length > 0 ? Number(items[items.length - 1].ordinal) : null;
    const totalSnapshotCount = Number(appRow.bulk_target_count ?? 0);

    if (format === 'csv') {
      const esc = (v: unknown): string => {
        const s = v === null || v === undefined ? '' : String(v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = 'ordinal,objectType,objectId,title,filingEligibility,filingCode,applyStatus,errorCode,errorDetail,appliedAt';
      const lines = items.map((it) => [
        it.ordinal, it.objectType, it.objectId, it.title, it.filingEligibility, it.filingCode,
        it.applyStatus, it.errorCode, it.errorDetail, it.appliedAt,
      ].map(esc).join(','));
      return {
        items,
        nextCursor,
        totalSnapshotCount,
        visibleMatchingCount,
        omittedUnreadableCount,
        format: 'csv',
        csv: [header, ...lines].join('\n'),
      };
    }

    return {
      items,
      nextCursor,
      totalSnapshotCount,
      visibleMatchingCount,
      omittedUnreadableCount,
      format: 'json',
    };
  }
}

export const bulkChangeRequestService = new BulkChangeRequestService();
