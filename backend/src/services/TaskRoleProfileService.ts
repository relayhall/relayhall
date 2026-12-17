import type { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import {
  VerifierProfileConnectorMismatchError, verifierProfileMatches, type DefaultVerifierProfileWarning,
} from './VerifierProfileConnector';
import { RequestFaultError } from '../utils/httpErrors';
import { TELEMETRY_REASONING_EFFORTS, type TelemetryReasoningEffort } from '../types/TelemetryEnvelope';
import { ProfileValidationError, normalizeConnectorProfileOptions, validateConnectorProfile, validateUnitRoleAndInputs } from '../utils/executionProfile';
import { readExecutionChoicesEnforced } from '../utils/executionOptionsPolicy';
import {
  computeEffectiveRoleExecution,
  reconcileOnConnectorChange,
  recordConnectorSettingsClearedEffects,
  recordExecutionChoiceWouldRefuseAudit,
  resolveBlockAndRunFieldCopy,
  type ClearedExecutionItem,
  type ExecutionOptionWarning,
} from '../utils/executionOptionsPolicy';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';
import { scopesSatisfy } from '../utils/scopeMap';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { SERVER_WRITTEN_CONSENT_KEYS, taskContentConsentService, type ConsentCaller } from './TaskContentConsentService';
import { feedEventService } from './FeedEventService';
import type { AuditActor } from './AuditService';
import {
  ConnectorNotSelectableError,
  callerRootAccount,
  connectorSelectabilityService,
  resolveConnectorService,
  serviceIdForPrincipal,
  type RoleNamingBasis,
} from './ConnectorSelectabilityService';
import { toolRegistryService, ToolRegistryError } from './ToolRegistryService';
import { rolePermissionService, type ScopeDefaultWarrantSummary, type WarrantCallerContext } from './RolePermissionService';

export interface DefaultRoleProfileUnitWarning {
  code: 'DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE';
  role: DefaultScopeProfileRole;
  source: 'inherited-phase' | 'inherited-project';
  unitRef: string;
  reasonCode: string;
  message: string;
}

export const TASK_PROFILE_ROLES = ['implementer', 'shepherd', 'verifier'] as const;
export type TaskProfileRole = (typeof TASK_PROFILE_ROLES)[number];

export const DEFAULT_SCOPE_PROFILE_ROLES = ['implementer', 'shepherd', 'verifier'] as const;
export type DefaultScopeProfileRole = (typeof DEFAULT_SCOPE_PROFILE_ROLES)[number];

export const UNIT_REF_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ReasoningEffort = TelemetryReasoningEffort;
export const REASONING_EFFORTS: readonly ReasoningEffort[] = TELEMETRY_REASONING_EFFORTS;

export interface RoleProfileInput {
  serviceId?: string | null;
  descriptorVersion?: number | null;
  unitRef?: string | null;
  unitInputs?: Record<string, string | number | boolean> | null;
  options?: Record<string, string | number | boolean> | null;
  parameters?: Record<string, Record<string, string | number | boolean>> | null;
  model?: string | null;
  effort?: string | null;
  personalityId?: string | null;
  warrantId?: string | null;
}

export type TaskProfileField = keyof RoleProfileInput;

export interface NormalizedRoleProfile {
  role: TaskProfileRole;
  serviceId: string | null;
  descriptorVersion: number | null;
  unitRef: string | null;
  unitInputs?: Record<string, string | number | boolean>;
  options: Record<string, string | number | boolean>;
  parameters: Record<string, Record<string, string | number | boolean>> | null;
  model: string | null;
  effort: ReasoningEffort | null;
  personalityId: string | null;
  warrantId?: string | null;
  /** X0 (v3.8 §18 row 6): fields explicitly named in this write (present in payload, including null). */
  presentFields?: ReadonlySet<TaskProfileField>;
  /** X1 (§4.2): effective values (empty when held value is not offered by pinned Connector). */
  effectiveModel?: string | null;
  effectiveEffort?: ReasoningEffort | null;
  effectiveOptions?: Record<string, string | number | boolean>;
  effectiveParameters?: Record<string, Record<string, string | number | boolean>> | null;
}

export interface TaskRoleProfileRecord extends NormalizedRoleProfile {
  taskId: string;
  /**
   * E1190 S3 (delta v2 C8, K5): server-derived, read-only. The principal of the
   * Connector `serviceId` names (`services.principal_id`), null without one.
   * It rides the Task read, so exactly the Task's readers see it; it is not a
   * profile key, and writing it answers 400 UNKNOWN_FIELD.
   */
  connectorPrincipalId: string | null;
  warrantId: string | null;
  setByPrincipalId: string | null;
  revision: string;
  updatedAt: string;
}

export interface ScopeDefaultRoleProfileRecord {
  scopeType: 'project' | 'phase';
  scopeId: string;
  role: DefaultScopeProfileRole;
  serviceId: string | null;
  descriptorVersion: number | null;
  unitRef: string | null;
  unitInputs?: Record<string, string | number | boolean>;
  options: Record<string, string | number | boolean>;
  parameters: Record<string, Record<string, string | number | boolean>> | null;
  model: string | null;
  effort: ReasoningEffort | null;
  personalityId: string | null;
  warrantId: string | null;
  permissionMode?: 'auto' | 'warrant';
  warrant?: ScopeDefaultWarrantSummary | null;
  updatedByPrincipalId: string | null;
  updatedAt: string;
}

interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export const ALLOWED_PROFILE_KEYS: ReadonlySet<string> = new Set([
  'serviceId', 'descriptorVersion', 'unitRef', 'unitInputs', 'options', 'parameters', 'model', 'effort', 'personalityId', 'warrantId',
]);

function fault(status: number, code: string, message: string, field?: string): RequestFaultError {
  return Object.assign(new RequestFaultError(status, code, message), field ? { field } : {});
}

export function normalizeReasoningEffort(value: unknown, field = 'effort'): ReasoningEffort | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !(REASONING_EFFORTS as readonly string[]).includes(value)) {
    throw fault(
      422,
      'INVALID_EFFORT_VALUE',
      `${field} must be one of: ${REASONING_EFFORTS.join(', ')}`,
      field,
    );
  }
  return value as ReasoningEffort;
}

export function normalizeModelValue(value: unknown, field = 'model'): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw fault(422, 'INVALID_MODEL_VALUE', `${field} must be a string or null`, field);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 200) {
    throw fault(422, 'INVALID_MODEL_VALUE', `${field} must be at most 200 characters`, field);
  }
  return trimmed;
}

/**
 * Verify invoke authority on a target Connector Service for role profile assignment.
 * Preserves explicit `service` `invoke` grants (and `root`/admin via
 * `authorizationRepository.authorizedIds`), and also admits the human owner of
 * that Connector (whose `callerRootAccount` matches `svc.ownerRootId` when no
 * delegation link narrows `objects` away from `'parent'`) because `services`
 * declares no SQL `owner` column in `AuthorizationRepository` and Connector
 * registration mints no `service:invoke` grant row.
 */
export async function actorCanInvokeConnectorService(
  client: Queryable,
  actor: AuthorizationActor,
  serviceId: string,
): Promise<boolean> {
  const allowed = await authorizationRepository.authorizedIds(actor, 'service', [serviceId], 'invoke');
  if (allowed.has(serviceId)) return true;
  const links = actor.delegation?.links;
  if (Array.isArray(links) && links.length > 0) {
    const allParentObjects = links.every((link) => link.ownExpression?.objects === 'parent');
    if (!allParentObjects) return false;
  }
  const [svc, callerRoot] = await Promise.all([
    resolveConnectorService(client, { serviceId }),
    callerRootAccount(client, actor),
  ]);
  return Boolean(
    svc
    && svc.ownerRootKind === 'human'
    && callerRoot?.rootKind === 'human'
    && Boolean(svc.ownerRootId)
    && svc.ownerRootId === callerRoot.rootId,
  );
}

export async function validateRoleProfileInput(
  client: Queryable,
  role: TaskProfileRole,
  raw: unknown,
  actor?: AuthorizationActor | null,
  fieldPrefix = `roleProfiles.${role}`,
): Promise<NormalizedRoleProfile> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw fault(422, 'INVALID_ROLE_PROFILE', `${fieldPrefix} must be an object`, fieldPrefix);
  }
  const obj = raw as Record<string, unknown>;
  const presentFields = new Set<TaskProfileField>();
  for (const key of Object.keys(obj)) {
    if (SERVER_WRITTEN_CONSENT_KEYS.has(key)) {
      throw fault(400, 'SERVER_WRITTEN_FIELD', `Field '${key}' is server-written and cannot be supplied by a caller`, `${fieldPrefix}.${key}`);
    }
    // Subtask 2087778: scope default role profiles accept optional warrantId (UUID or null).
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      throw fault(400, 'UNKNOWN_FIELD', `Unknown field '${key}' on ${fieldPrefix}`, `${fieldPrefix}.${key}`);
    }
    presentFields.add(key as TaskProfileField);
  }
  const model = normalizeModelValue(obj.model, `${fieldPrefix}.model`);
  const effort = normalizeReasoningEffort(obj.effort, `${fieldPrefix}.effort`);

  let warrantId: string | null = null;
  if (obj.warrantId !== undefined && obj.warrantId !== null && obj.warrantId !== '') {
    if (typeof obj.warrantId !== 'string' || !UUID_PATTERN.test(obj.warrantId)) {
      throw fault(422, 'INVALID_WARRANT_ID', `${fieldPrefix}.warrantId must be a Warrant UUID or null`, `${fieldPrefix}.warrantId`);
    }
    warrantId = obj.warrantId.toLowerCase();
  }

  let unitRef: string | null = null;
  if (obj.unitRef !== undefined && obj.unitRef !== null && obj.unitRef !== '') {
    if (typeof obj.unitRef !== 'string' || !UNIT_REF_PATTERN.test(obj.unitRef)) {
      throw fault(422, 'INVALID_UNIT_REF', `${fieldPrefix}.unitRef must match ^[a-z0-9][a-z0-9._:-]{0,127}$`, `${fieldPrefix}.unitRef`);
    }
    unitRef = obj.unitRef;
  }

  let personalityId: string | null = null;
  if (obj.personalityId !== undefined && obj.personalityId !== null && obj.personalityId !== '') {
    if (typeof obj.personalityId !== 'string' || !UUID_PATTERN.test(obj.personalityId)) {
      throw fault(422, 'INVALID_PERSONALITY_ID', `${fieldPrefix}.personalityId must be a valid UUID`, `${fieldPrefix}.personalityId`);
    }
    const foundP = await client.query('SELECT id FROM personalities WHERE id = $1', [obj.personalityId]);
    if (foundP.rows.length === 0) {
      throw fault(422, 'PERSONALITY_NOT_FOUND', `${fieldPrefix}.personalityId resolves to no personality`, `${fieldPrefix}.personalityId`);
    }
    personalityId = obj.personalityId.toLowerCase();
  }

  let serviceId: string | null = null;
  let descriptorVersion: number | null = null;
  let options: Record<string, string | number | boolean> = {};
  let parameters: Record<string, Record<string, string | number | boolean>> | null = null;
  let unitInputs: Record<string, string | number | boolean> = {};

  if (obj.serviceId !== undefined && obj.serviceId !== null && obj.serviceId !== '') {
    // Card 2686b928 round 2 (B2): AUTHORITY BEFORE LOOKUP, exactly as
    // resolveExecutionProfileWrite: naming a Connector for a role is choosing
    // what executes, so the credential must carry services:invoke (or root)
    // before any Service-registry read. The object grant is checked below.
    if (actor && !scopesSatisfy(actor.scopes, 'services:invoke')) {
      throw fault(403, 'PROFILE_INVOKE_REQUIRED',
        'setting a profile that targets a service requires services:invoke (or root) — filling arguments is choosing what executes (§2.1)',
        `${fieldPrefix}.serviceId`);
    }
    if (typeof obj.serviceId !== 'string') {
      throw fault(422, 'PROFILE_INVALID', `${fieldPrefix}.serviceId must be a registered Service identifier`, `${fieldPrefix}.serviceId`);
    }
    let normalized;
    try {
      normalized = await validateConnectorProfile({
        serviceId: obj.serviceId,
        ...(obj.descriptorVersion !== undefined && obj.descriptorVersion !== null ? { descriptorVersion: obj.descriptorVersion } : {}),
        ...(unitRef !== null ? { unitRef } : {}),
        ...(obj.unitInputs !== undefined ? { unitInputs: obj.unitInputs } : {}),
        options: obj.options ?? {},
        ...(obj.parameters !== undefined && obj.parameters !== null ? { parameters: obj.parameters } : {}),
      }, actor ?? null, await readExecutionChoicesEnforced(client), { enforceAgentWorkerInvoke: role === 'implementer', role });
    } catch (e) {
      if (e instanceof ProfileValidationError) {
        const mappedField = e.field === 'executionProfile'
          ? fieldPrefix
          : e.field?.startsWith('executionProfile.')
            ? `${fieldPrefix}.${e.field.slice('executionProfile.'.length)}`
            : e.field;
        const undeclared = e.field === 'executionProfile.unitRef' && e.code === 'UNIT_NOT_IN_DESCRIPTOR';
        const mappedMessage = undeclared
          ? `${fieldPrefix}.unitRef '${unitRef}' is not declared by the connector descriptor`
          : e.message.replace(/\bexecutionProfile\b/g, fieldPrefix);
        throw new ProfileValidationError(
          e.status,
          undeclared ? 'INVALID_UNIT_REF' : e.code,
          mappedMessage,
          mappedField,
        );
      }
      if (e instanceof ProfileValidationError && e.field === 'executionProfile.serviceId') {
        throw new ProfileValidationError(e.status, e.code, e.message, `${fieldPrefix}.serviceId`);
      }
      throw e;
    }
    if (actor) {
      const canInvoke = await actorCanInvokeConnectorService(client, actor, normalized.serviceId);
      if (!canInvoke) {
        throw fault(403, 'SERVICE_INVOKE_REQUIRED', `Using connector '${normalized.serviceId}' requires services:invoke`, `${fieldPrefix}.serviceId`);
      }
    }
    serviceId = normalized.serviceId;
    descriptorVersion = normalized.descriptorVersion;
    unitInputs = normalized.unitInputs ?? {};
    options = normalized.options;
    parameters = normalized.parameters ?? null;
  } else {
    if (presentFields.has('options') && obj.options !== null && obj.options !== undefined) {
      if (typeof obj.options !== 'object' || Array.isArray(obj.options)) {
        throw fault(422, 'PROFILE_INVALID_VALUE', `${fieldPrefix}.options must be an object`, `${fieldPrefix}.options`);
      }
      options = obj.options as Record<string, string | number | boolean>;
    }
    if (presentFields.has('parameters') && obj.parameters !== null && obj.parameters !== undefined) {
      if (typeof obj.parameters !== 'object' || Array.isArray(obj.parameters)) {
        throw fault(422, 'PROFILE_INVALID_VALUE', `${fieldPrefix}.parameters must be an object`, `${fieldPrefix}.parameters`);
      }
      parameters = obj.parameters as Record<string, Record<string, string | number | boolean>>;
    }
    if (presentFields.has('unitInputs') && obj.unitInputs !== null && obj.unitInputs !== undefined) {
      if (typeof obj.unitInputs !== 'object' || Array.isArray(obj.unitInputs)) {
        throw fault(422, 'INVALID_UNIT_INPUTS', `${fieldPrefix}.unitInputs must be an object`, `${fieldPrefix}.unitInputs`);
      }
      unitInputs = obj.unitInputs as Record<string, string | number | boolean>;
    }
  }

  return {
    role,
    serviceId,
    descriptorVersion,
    unitRef,
    unitInputs,
    options,
    parameters,
    model,
    effort,
    personalityId,
    warrantId,
    presentFields,
  };
}

function parseJsonObj<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value as T;
}

function mapTaskProfileRow(row: any): TaskRoleProfileRecord {
  return {
    taskId: String(row.task_id),
    role: row.role as TaskProfileRole,
    serviceId: row.service_id ? String(row.service_id) : null,
    connectorPrincipalId: row.service_id && row.connector_principal_id ? String(row.connector_principal_id) : null,
    descriptorVersion: row.descriptor_version !== null && row.descriptor_version !== undefined ? Number(row.descriptor_version) : null,
    unitRef: row.unit_ref ? String(row.unit_ref) : null,
    unitInputs: parseJsonObj<Record<string, string | number | boolean>>(row.unit_inputs, {}),
    options: parseJsonObj<Record<string, string | number | boolean>>(row.options, {}),
    parameters: parseJsonObj<Record<string, Record<string, string | number | boolean>> | null>(row.parameters, null),
    model: row.model ? String(row.model) : null,
    effort: row.effort ? (String(row.effort) as ReasoningEffort) : null,
    personalityId: row.personality_id ? String(row.personality_id) : null,
    warrantId: row.warrant_id ? String(row.warrant_id).toLowerCase() : null,
    setByPrincipalId: row.set_by_principal_id ? String(row.set_by_principal_id) : null,
    revision: String(row.revision),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapScopeDefaultRow(row: any): ScopeDefaultRoleProfileRecord {
  return {
    scopeType: row.scope_type as 'project' | 'phase',
    scopeId: String(row.scope_id),
    role: row.role as DefaultScopeProfileRole,
    serviceId: row.service_id ? String(row.service_id) : null,
    descriptorVersion: row.descriptor_version !== null && row.descriptor_version !== undefined ? Number(row.descriptor_version) : null,
    unitRef: row.unit_ref ? String(row.unit_ref) : null,
    unitInputs: parseJsonObj<Record<string, string | number | boolean>>(row.unit_inputs, {}),
    options: parseJsonObj<Record<string, string | number | boolean>>(row.options, {}),
    parameters: parseJsonObj<Record<string, Record<string, string | number | boolean>> | null>(row.parameters, null),
    model: row.model ? String(row.model) : null,
    effort: row.effort ? (String(row.effort) as ReasoningEffort) : null,
    personalityId: row.personality_id ? String(row.personality_id) : null,
    warrantId: row.warrant_id ? String(row.warrant_id).toLowerCase() : null,
    permissionMode: row.warrant_id ? 'warrant' : 'auto',
    updatedByPrincipalId: row.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function loadPinnedDescriptor(
  q: Queryable,
  serviceId: string | null | undefined,
  version: number | null | undefined,
): Promise<ServiceDescriptor | null> {
  if (!serviceId) return null;
  if (version !== null && version !== undefined) {
    const res = await q.query(
      `SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1::uuid AND version = $2`,
      [serviceId, version],
    );
    return (res?.rows?.[0]?.descriptor as ServiceDescriptor | undefined) ?? null;
  }
  const res = await q.query(
    `SELECT d.descriptor
       FROM services s
       JOIN service_descriptor_versions d ON d.service_id = s.id AND d.version = s.current_descriptor_version
      WHERE s.id = $1::uuid`,
    [serviceId],
  );
  return (res?.rows?.[0]?.descriptor as ServiceDescriptor | undefined) ?? null;
}

async function resolveHolderConnector(
  q: Queryable,
  principalId: string | null | undefined,
): Promise<{ serviceId: string; descriptorVersion: number | null; descriptor: ServiceDescriptor | null } | null> {
  if (!principalId) return null;
  const res = await q.query(
    `SELECT s.id::text AS service_id, s.current_descriptor_version, d.descriptor
       FROM services s
       LEFT JOIN service_descriptor_versions d ON d.service_id = s.id AND d.version = s.current_descriptor_version
      WHERE s.principal_id = $1::uuid AND s.kind = 'connector'
      LIMIT 1`,
    [principalId],
  );
  const row = res?.rows?.[0];
  if (!row) return null;
  return {
    serviceId: String(row.service_id),
    descriptorVersion: row.current_descriptor_version !== null && row.current_descriptor_version !== undefined
      ? Number(row.current_descriptor_version)
      : null,
    descriptor: (row.descriptor as ServiceDescriptor | undefined) ?? null,
  };
}

export class TaskRoleProfileService {
  constructor(private readonly pool: Pool = defaultPool) {}

  /**
   * TRM Shepherd execution delta v2 section 3.1: when the Task's Shepherd is a
   * Connector and its `shepherd` role profile names a Connector Service, the
   * two must be the same Connector (the Service's own principal). Otherwise
   * 422 SHEPHERD_PROFILE_CONNECTOR_MISMATCH. `shepherdPrincipalId` stands in
   * for the stored Shepherd when a write is about to change it.
   */
  async assertShepherdProfileConnectorMatch(
    q: Queryable, taskId: string, shepherdPrincipalId?: string | null,
  ): Promise<void> {
    const result = await q.query(
      `SELECT sp.id::text AS shepherd_id, rp.service_id::text AS service_id, s.principal_id::text AS service_principal_id
         FROM tasks t
         JOIN principals sp ON sp.id = COALESCE($2::uuid, t.shepherd_principal_id)
         JOIN task_role_profiles rp ON rp.task_id = t.id AND rp.role = 'shepherd'
         LEFT JOIN services s ON s.id = rp.service_id
        WHERE t.id = $1 AND sp.kind = 'service' AND rp.service_id IS NOT NULL`,
      [taskId, shepherdPrincipalId ?? null],
    );
    const row = result.rows[0];
    if (row && String(row.service_principal_id ?? '') !== String(row.shepherd_id)) {
      throw fault(422, 'SHEPHERD_PROFILE_CONNECTOR_MISMATCH',
        'roleProfiles.shepherd.serviceId names a Connector other than the Task\'s Connector Shepherd',
        'roleProfiles.shepherd.serviceId');
    }
  }

  async upsertTaskRoleProfile(
    client: PoolClient,
    taskId: string,
    profile: NormalizedRoleProfile,
    actorPrincipalId: string | null,
    namingInfo?: {
      basis?: RoleNamingBasis;
      approvalId?: string | null;
      namedByPrincipalId?: string | null;
      actor?: AuthorizationActor | null;
      authMethod?: string | null;
      scopes?: readonly string[] | null;
      sessionRole?: string | null;
      auditActor?: AuditActor;
      consentDigests?: unknown;
      deferCreationConsent?: boolean;
      skipPersonalityConsentHook?: boolean;
      consentCaller?: ConsentCaller | null;
      receipt?: { warnings: ExecutionOptionWarning[]; cleared: ClearedExecutionItem[] };
      deferClearEffects?: boolean;
      warrantCaller?: WarrantCallerContext | null;
    },
  ): Promise<TaskRoleProfileRecord> {
    let evaluatedNaming: {
      serviceId: string;
      namedByPrincipalId: string | null;
      basis: RoleNamingBasis;
      approvalId: string | null;
    } | null = null;
    if (profile.role !== 'implementer' && profile.serviceId && !namingInfo?.basis) {
      const ev = await connectorSelectabilityService.evaluateNaming(client, {
        targetType: 'task',
        targetId: taskId,
        role: profile.role,
        serviceId: profile.serviceId,
        actor: namingInfo?.actor ?? (actorPrincipalId ? { principalId: actorPrincipalId, handle: actorPrincipalId, role: 'user', scopes: null, authenticated: true } : null),
        authMethod: namingInfo?.authMethod ?? null,
        scopes: namingInfo?.scopes ?? null,
        sessionRole: namingInfo?.sessionRole ?? null,
        auditActor: namingInfo?.auditActor,
        profileTarget: true,
      });
      if (ev.isConnector) {
        if (ev.outcome === 'conceal_nonexistent') {
          throw new ProfileValidationError(422, 'PROFILE_SERVICE_NOT_FOUND', `roleProfiles.${profile.role}.serviceId names no registered Service`, `roleProfiles.${profile.role}.serviceId`);
        }
        if (ev.outcome === 'needs_approval') {
          throw new ConnectorNotSelectableError(profile.role, ev.service.id);
        }
        evaluatedNaming = {
          serviceId: ev.service.id,
          namedByPrincipalId: ev.namedByPrincipalId,
          basis: ev.basis,
          approvalId: ev.approvalId,
        };
      }
    }
    const curRes = await client.query(
      `SELECT trp.*, s.principal_id AS connector_principal_id
         FROM task_role_profiles trp
         LEFT JOIN services s ON s.id = trp.service_id
        WHERE trp.task_id = $1 AND trp.role = $2`,
      [taskId, profile.role],
    );
    const cur = curRes?.rows?.[0] ? mapTaskProfileRow(curRes.rows[0]) : null;
    const present = profile.presentFields;
    const has = (field: TaskProfileField): boolean => !present || present.has(field);

    const taskMetaRes = await client.query(
      `SELECT project_id::text AS project_id,
              account_owner_principal_id::text AS account_owner_principal_id,
              owner_principal_id::text AS owner_principal_id,
              shepherd_principal_id::text AS shepherd_principal_id,
              verifier_principal_id::text AS verifier_principal_id,
              verification_none,
              execution_service_id::text AS execution_service_id,
              execution_descriptor_version,
              execution_warrant_id::text AS execution_warrant_id,
              model AS task_model,
              thinking_budget AS task_effort
         FROM tasks WHERE id = $1::uuid`,
      [taskId],
    );
    const taskMeta = taskMetaRes?.rows?.[0] ?? null;

    let mergedModel = has('model') ? profile.model : (cur?.model ?? null);
    let mergedEffort = has('effort') ? profile.effort : (cur?.effort ?? null);
    let mergedPersonalityId = has('personalityId') ? profile.personalityId : (cur?.personalityId ?? null);
    let mergedWarrantId: string | null = cur?.warrantId ?? null;

    let mergedServiceId: string | null;
    let mergedDescriptorVersion: number | null;
    let mergedUnitRef: string | null;
    let mergedUnitInputs: Record<string, string | number | boolean> = {};
    let mergedOptions: Record<string, string | number | boolean>;
    let mergedParameters: Record<string, Record<string, string | number | boolean>> | null;
    const clearedHere: ClearedExecutionItem[] = [];
    const warningsHere: ExecutionOptionWarning[] = [];

    if (has('serviceId')) {
      if (profile.serviceId) {
        const sameConnector = cur?.serviceId === profile.serviceId && cur?.descriptorVersion === profile.descriptorVersion;
        const connectorChanged = Boolean(cur?.serviceId && cur.serviceId !== profile.serviceId);
        mergedServiceId = profile.serviceId;
        mergedDescriptorVersion = profile.descriptorVersion;
        mergedUnitRef = has('unitRef') ? profile.unitRef : (sameConnector ? (cur?.unitRef ?? null) : null);
        mergedUnitInputs = has('unitInputs')
          ? (profile.unitInputs ?? {})
          : (sameConnector && mergedUnitRef === (cur?.unitRef ?? null) ? (cur?.unitInputs ?? {}) : {});
        mergedOptions = has('options') ? (profile.options ?? {}) : (sameConnector ? (cur?.options ?? {}) : {});
        mergedParameters = has('parameters') ? (profile.parameters ?? null) : (sameConnector ? (cur?.parameters ?? null) : null);
        if (connectorChanged && !has('warrantId')) {
          mergedWarrantId = null;
        }

        if (cur?.serviceId && !sameConnector) {
          const newDesc = await loadPinnedDescriptor(client, mergedServiceId, mergedDescriptorVersion);
          if (newDesc) {
            const rec = reconcileOnConnectorChange({
              role: profile.role,
              newDescriptor: newDesc,
              oldState: {
                model: cur.model ?? null,
                effort: cur.effort ?? null,
                personalityId: cur.personalityId ?? null,
                unitRef: cur.unitRef ?? null,
                unitInputs: cur.unitInputs ?? {},
                options: cur.options ?? {},
                parameters: cur.parameters ?? null,
                warrantId: cur.warrantId ?? null,
              },
              explicitInWrite: {
                model: has('model'),
                effort: has('effort'),
                personalityId: has('personalityId'),
                unitRef: has('unitRef'),
                unitInputs: has('unitInputs'),
                options: has('options') && Object.keys(profile.options ?? {}).length > 0,
                parameters: has('parameters') && profile.parameters !== null,
                warrantId: has('warrantId'),
              },
              warrantResetToAuto: connectorChanged && Boolean(cur.warrantId) && !has('warrantId'),
            });
            if (!has('model')) mergedModel = rec.model;
            if (!has('effort')) mergedEffort = rec.effort;
            if (!has('personalityId')) mergedPersonalityId = rec.personalityId;
            if (!has('unitRef')) mergedUnitRef = rec.unitRef;
            if (!has('unitInputs')) mergedUnitInputs = rec.unitInputs;
            if (!(has('options') && Object.keys(profile.options ?? {}).length > 0)) mergedOptions = rec.options;
            if (!(has('parameters') && profile.parameters !== null)) mergedParameters = rec.parameters;
            clearedHere.push(...rec.cleared);
            warningsHere.push(...rec.warnings);
          } else if (connectorChanged && cur.warrantId && !has('warrantId')) {
            clearedHere.push({
              role: profile.role,
              field: 'executionWarrantId',
              reason: 'WHO_CHANGED_PERMISSION_AUTO',
            });
            warningsHere.push({
              code: 'CONNECTOR_SETTING_CLEARED',
              role: profile.role,
              field: 'executionWarrantId',
              message: `Reset ${profile.role} permission from Warrant to Auto because the assigned Connector changed.`,
            });
          }
        }
      } else {
        mergedServiceId = null;
        mergedDescriptorVersion = null;
        mergedUnitRef = null;
        mergedUnitInputs = {};
        mergedOptions = {};
        mergedParameters = null;
        if (cur?.warrantId && !has('warrantId')) {
          mergedWarrantId = null;
          clearedHere.push({
            role: profile.role,
            field: 'executionWarrantId',
            reason: 'WHO_CHANGED_PERMISSION_AUTO',
          });
          warningsHere.push({
            code: 'CONNECTOR_SETTING_CLEARED',
            role: profile.role,
            field: 'executionWarrantId',
            message: `Reset ${profile.role} permission from Warrant to Auto because the assigned Connector was cleared.`,
          });
        }
      }
    } else {
      mergedServiceId = cur?.serviceId ?? null;
      mergedDescriptorVersion = mergedServiceId ? (cur?.descriptorVersion ?? null) : null;
      mergedUnitRef = has('unitRef') ? profile.unitRef : (cur?.unitRef ?? null);
      mergedUnitInputs = has('unitInputs')
        ? (profile.unitInputs ?? {})
        : (mergedUnitRef === (cur?.unitRef ?? null) ? (cur?.unitInputs ?? {}) : {});
      mergedOptions = has('options') ? (profile.options ?? {}) : (cur?.options ?? {});
      mergedParameters = has('parameters') ? (profile.parameters ?? null) : (cur?.parameters ?? null);
    }

    if (has('warrantId')) {
      if (profile.warrantId) {
        if (profile.role === 'shepherd' || profile.role === 'verifier') {
          let roleConnectorPrincipalId: string | null = null;
          if (mergedServiceId) {
            const svcRes = await client.query(
              'SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid',
              [mergedServiceId],
            );
            roleConnectorPrincipalId = svcRes.rows[0]?.pid ? String(svcRes.rows[0].pid) : null;
          } else {
            const holderId = profile.role === 'shepherd'
              ? taskMeta?.shepherd_principal_id
              : (!taskMeta?.verification_none ? taskMeta?.verifier_principal_id : null);
            if (holderId) {
              const pRes = await client.query(
                `SELECT id::text AS pid FROM principals WHERE id = $1::uuid AND kind = 'service' AND status = 'active'`,
                [holderId],
              );
              roleConnectorPrincipalId = pRes.rows[0]?.pid ? String(pRes.rows[0].pid) : null;
            }
          }
          const warrantCaller: WarrantCallerContext = namingInfo?.warrantCaller ?? {
            principalId: actorPrincipalId,
            authMethod: namingInfo?.authMethod ?? 'bearer',
            isRoot: Boolean(namingInfo?.scopes?.includes('root')),
          };
          mergedWarrantId = await rolePermissionService.validateRoleWarrantSelection(client, {
            taskId,
            role: profile.role,
            warrantId: profile.warrantId,
            roleConnectorPrincipalId,
            caller: warrantCaller,
            fieldPrefix: `roleProfiles.${profile.role}.warrantId`,
          });
        } else {
          // Card ad038133 round 2 (B2): the implementer's pick is validated like
          // the Shepherd's and the Verifier's (visible to the caller, held by the
          // implementer's own Connector, live, covers the Task) unless it is the
          // Task's execution Warrant this same write already validated on the
          // assignment path (an implementer serviceId maps to executionWarrantId).
          const carried = taskMeta?.execution_warrant_id ? String(taskMeta.execution_warrant_id).toLowerCase() : null;
          const picked = String(profile.warrantId).toLowerCase();
          if (carried && carried === picked) {
            mergedWarrantId = carried;
          } else {
            const implServiceId = mergedServiceId ?? (taskMeta?.execution_service_id ? String(taskMeta.execution_service_id) : null);
            let implConnectorPrincipalId: string | null = null;
            if (implServiceId) {
              const svcRes = await client.query(
                'SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid',
                [implServiceId],
              );
              implConnectorPrincipalId = svcRes.rows[0]?.pid ? String(svcRes.rows[0].pid) : null;
            }
            const warrantCaller: WarrantCallerContext = namingInfo?.warrantCaller ?? {
              principalId: actorPrincipalId,
              authMethod: namingInfo?.authMethod ?? 'bearer',
              isRoot: Boolean(namingInfo?.scopes?.includes('root')),
            };
            mergedWarrantId = await rolePermissionService.validateRoleWarrantSelection(client, {
              taskId,
              role: 'implementer',
              warrantId: picked,
              roleConnectorPrincipalId: implConnectorPrincipalId,
              caller: warrantCaller,
              fieldPrefix: 'roleProfiles.implementer.warrantId',
            });
          }
        }
      } else {
        mergedWarrantId = null;
      }
    }

    // §18 row 4: resolve descriptor for the role's Connector (for non-implementer roles
    // without a serviceId on the profile, use the role holder's Connector if any).
    let effectiveServiceId = mergedServiceId;
    let effectiveDescriptorVersion = mergedDescriptorVersion;
    let effectiveDescriptor = await loadPinnedDescriptor(client, effectiveServiceId, effectiveDescriptorVersion);
    if (!effectiveServiceId && profile.role === 'implementer' && taskMeta?.execution_service_id) {
      effectiveServiceId = String(taskMeta.execution_service_id);
      effectiveDescriptorVersion = taskMeta.execution_descriptor_version !== null && taskMeta.execution_descriptor_version !== undefined
        ? Number(taskMeta.execution_descriptor_version)
        : null;
      effectiveDescriptor = await loadPinnedDescriptor(client, effectiveServiceId, effectiveDescriptorVersion);
    } else if (!effectiveServiceId && (profile.role === 'shepherd' || profile.role === 'verifier')) {
      const holderPrincipalId = profile.role === 'shepherd' ? taskMeta?.shepherd_principal_id : taskMeta?.verifier_principal_id;
      const holderConn = await resolveHolderConnector(client, holderPrincipalId ? String(holderPrincipalId) : null);
      if (holderConn) {
        effectiveServiceId = holderConn.serviceId;
        effectiveDescriptorVersion = holderConn.descriptorVersion;
        effectiveDescriptor = holderConn.descriptor;
      }
    }

    // Validate options/parameters/unitRef/unitInputs sent without serviceId against effective Connector (§18 row 4, §3.6, §6.2, §6.3).
    if (!has('serviceId')) {
      const rawOptSent = profile.options ?? {};
      const rawParamSent = profile.parameters ?? null;
      const sentUnitInputsNonEmpty = Object.entries(profile.unitInputs ?? {}).some(([, v]) => v !== null && v !== undefined && v !== '');
      if (has('unitRef') && profile.unitRef !== null) {
        if (!effectiveServiceId || !effectiveDescriptor || effectiveDescriptorVersion === null) {
          throw fault(422, 'INVALID_UNIT_REF', `roleProfiles.${profile.role}.unitRef requires a connector serviceId`, `roleProfiles.${profile.role}.unitRef`);
        }
      }
      if (sentUnitInputsNonEmpty && (!effectiveServiceId || !mergedUnitRef)) {
        throw fault(422, 'INVALID_UNIT_INPUTS', `roleProfiles.${profile.role}.unitInputs requires a connector unitRef`, `roleProfiles.${profile.role}.unitInputs`);
      }
      if (has('options') || has('parameters')) {
        if (Object.keys(rawOptSent).length > 0 || (rawParamSent && Object.keys(rawParamSent).length > 0)) {
          if (!effectiveServiceId || !effectiveDescriptor || effectiveDescriptorVersion === null) {
            throw fault(422, 'PROFILE_INVALID', `roleProfiles.${profile.role}.options requires a pinned Connector`, `roleProfiles.${profile.role}.options`);
          }
          const norm = normalizeConnectorProfileOptions(
            { options: rawOptSent, ...(rawParamSent ? { parameters: rawParamSent } : {}) },
            effectiveServiceId,
            effectiveDescriptorVersion,
            effectiveDescriptor,
            { role: profile.role, executionChoicesEnforced: await readExecutionChoicesEnforced(client) },
          );
          mergedOptions = norm.options;
          mergedParameters = norm.parameters ?? null;
        }
      }
      if (mergedUnitRef && effectiveServiceId && effectiveDescriptor && (has('unitRef') || has('unitInputs') || has('options'))) {
        if ((has('unitRef') || has('unitInputs')) && namingInfo?.actor) {
          if (!scopesSatisfy(namingInfo.actor.scopes, 'services:invoke')) {
            throw fault(403, 'PROFILE_INVOKE_REQUIRED', 'setting unit or inputs requires services:invoke', `roleProfiles.${profile.role}.unitRef`);
          }
          const { connectorSelectabilitySettingsService } = require('./ConnectorSelectabilitySettingsService') as typeof import('./ConnectorSelectabilitySettingsService');
          const { classifyExecutionActor } = require('../utils/executionOptionsPolicy') as typeof import('../utils/executionOptionsPolicy');
          const cls = await classifyExecutionActor(client, namingInfo.actor);
          const selEnforced = await connectorSelectabilitySettingsService.isEnforced(client);
          if (selEnforced || cls.isMintedAgent || cls.isAutomationConnector) {
            const canInvoke = await actorCanInvokeConnectorService(client, namingInfo.actor, effectiveServiceId);
            if (!canInvoke) {
              throw fault(403, 'SERVICE_INVOKE_REQUIRED', `Using connector '${effectiveServiceId}' requires invoke authority on that Connector`, `roleProfiles.${profile.role}.unitRef`);
            }
          }
          if (profile.role !== 'implementer' && !namingInfo?.basis) {
            const ev = await connectorSelectabilityService.evaluateNaming(client, {
              targetType: 'task',
              targetId: taskId,
              role: profile.role,
              serviceId: effectiveServiceId,
              actor: namingInfo.actor,
              authMethod: namingInfo.authMethod ?? null,
              scopes: namingInfo.scopes ?? null,
              sessionRole: namingInfo.sessionRole ?? null,
              auditActor: namingInfo.auditActor,
              profileTarget: true,
              hasUnitOrInputs: true,
              callerIsAutomation: cls.isMintedAgent || cls.isAutomationConnector,
            });
            if (ev.isConnector) {
              if (ev.outcome === 'conceal_nonexistent') {
                throw new ProfileValidationError(422, 'PROFILE_SERVICE_NOT_FOUND', `roleProfiles.${profile.role}.serviceId names no registered Service`, `roleProfiles.${profile.role}.serviceId`);
              }
              if (ev.outcome === 'needs_approval') {
                throw new ConnectorNotSelectableError(profile.role, ev.service.id);
              }
              evaluatedNaming = {
                serviceId: ev.service.id,
                namedByPrincipalId: ev.namedByPrincipalId,
                basis: ev.basis,
                approvalId: ev.approvalId,
              };
            }
          }
        }
        try {
          if (has('unitRef') && profile.unitRef !== null) {
            await toolRegistryService.assertConnectorRunnable(client, namingInfo?.actor ?? null, effectiveServiceId, mergedUnitRef);
          }
          const validated = validateUnitRoleAndInputs({
            role: profile.role,
            unitRef: mergedUnitRef,
            rawUnitInputs: has('unitInputs') ? (profile.unitInputs ?? {}) : undefined,
            descriptor: effectiveDescriptor,
            currentOptions: mergedOptions,
            currentUnitInputs: has('unitInputs') ? {} : (cur?.unitInputs ?? {}),
            fieldPrefix: `roleProfiles.${profile.role}`,
            requireRequiredInputs: has('unitRef') || has('unitInputs'),
          });
          mergedUnitInputs = validated.unitInputs;
          for (const k of validated.clearedInputKeys) {
            clearedHere.push({ role: profile.role, field: 'unitInputs', key: k, reason: 'OPTION_NOT_AVAILABLE_ON_NEW_CONNECTOR' });
          }
        } catch (e) {
          if (e instanceof ToolRegistryError) {
            throw fault(e.status, e.code, e.message, `roleProfiles.${profile.role}.unitRef`);
          }
          if (e instanceof ProfileValidationError && e.code === 'UNIT_NOT_IN_DESCRIPTOR') {
            throw fault(422, 'INVALID_UNIT_REF', `roleProfiles.${profile.role}.unitRef '${mergedUnitRef}' is not declared by the connector descriptor`, `roleProfiles.${profile.role}.unitRef`);
          }
          throw e;
        }
      } else if (!mergedUnitRef) {
        mergedUnitInputs = {};
      }
      if (!mergedServiceId && profile.role === 'implementer') {
        mergedUnitRef = has('unitRef') ? mergedUnitRef : null;
        if (!mergedUnitRef) mergedUnitInputs = {};
      } else if (!mergedServiceId) {
        mergedOptions = {};
        mergedParameters = null;
        mergedUnitRef = null;
        mergedUnitInputs = {};
      }
    }

    // §4.1 + §5.1 + §18 rows 8 & 12: Copy block options.model/effort to run fields & record warnings.
    let copiedModelFromBlock = false;
    let copiedEffortFromBlock = false;
    if (effectiveDescriptor) {
      const heldRunModel = profile.role === 'implementer'
        ? (taskMeta?.task_model ? String(taskMeta.task_model) : (cur?.model ?? null))
        : (cur?.model ?? null);
      const heldRunEffort = profile.role === 'implementer'
        ? (taskMeta?.task_effort ? String(taskMeta.task_effort) : (cur?.effort ?? null))
        : (cur?.effort ?? null);
      const copyRes = resolveBlockAndRunFieldCopy({
        role: profile.role,
        descriptor: effectiveDescriptor,
        unitRef: mergedUnitRef,
        heldRunModel,
        heldRunEffort,
        heldBlockOptions: cur?.options ?? {},
        writtenBlockOptions: mergedOptions,
        hasBlockOptionsInWrite: has('options'),
        writtenRunModel: mergedModel,
        hasRunModelInWrite: has('model'),
        writtenRunEffort: mergedEffort,
        hasRunEffortInWrite: has('effort'),
      });
      if (copyRes.copyModelToRun && copyRes.resolvedModel !== undefined) {
        mergedModel = copyRes.resolvedModel;
        copiedModelFromBlock = true;
      }
      if (copyRes.copyEffortToRun && copyRes.resolvedEffort !== undefined) {
        mergedEffort = copyRes.resolvedEffort;
        copiedEffortFromBlock = true;
      }
      warningsHere.push(...copyRes.warnings);
      if (copyRes.wouldRefuseAudits.length > 0) {
        await recordExecutionChoiceWouldRefuseAudit(client, {
          executionChoicesEnforced: await readExecutionChoicesEnforced(client),
          auditActor: namingInfo?.auditActor,
          resourceType: 'task',
          resourceId: taskId,
          role: profile.role,
          audits: copyRes.wouldRefuseAudits,
        });
      }
    }

    if (namingInfo?.receipt) {
      namingInfo.receipt.warnings.push(...warningsHere);
      namingInfo.receipt.cleared.push(...clearedHere);
    }
    if (clearedHere.length > 0 && !namingInfo?.deferClearEffects) {
      await recordConnectorSettingsClearedEffects(client, {
        taskId,
        projectId: taskMeta?.project_id ?? null,
        taskOwnerPrincipalId: taskMeta?.account_owner_principal_id ?? taskMeta?.owner_principal_id ?? null,
        actor: namingInfo?.actor ?? null,
        auditActor: namingInfo?.auditActor ?? { principalId: actorPrincipalId ?? undefined, handle: actorPrincipalId ?? 'system', authMethod: (namingInfo?.authMethod as any) ?? 'system' },
        cleared: clearedHere,
      });
    }

    const res = await client.query(
      `INSERT INTO task_role_profiles (
         task_id, role, service_id, descriptor_version, unit_ref, options, parameters,
         model, effort, personality_id, set_by_principal_id, unit_inputs, warrant_id, revision, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13, gen_random_uuid(), NOW())
       ON CONFLICT (task_id, role) DO UPDATE SET
         service_id = EXCLUDED.service_id,
         descriptor_version = EXCLUDED.descriptor_version,
         unit_ref = EXCLUDED.unit_ref,
         options = EXCLUDED.options,
         parameters = EXCLUDED.parameters,
         model = EXCLUDED.model,
         effort = EXCLUDED.effort,
         personality_id = EXCLUDED.personality_id,
         set_by_principal_id = EXCLUDED.set_by_principal_id,
         unit_inputs = EXCLUDED.unit_inputs,
         warrant_id = EXCLUDED.warrant_id,
         revision = gen_random_uuid(),
         updated_at = NOW()
       RETURNING *, (SELECT s.principal_id FROM services s WHERE s.id = task_role_profiles.service_id) AS connector_principal_id`,
      [
        taskId,
        profile.role,
        mergedServiceId,
        mergedDescriptorVersion,
        mergedUnitRef,
        JSON.stringify(mergedOptions ?? {}),
        JSON.stringify(mergedParameters ?? {}),
        mergedModel,
        mergedEffort,
        mergedPersonalityId,
        actorPrincipalId,
        JSON.stringify(mergedUnitInputs ?? {}),
        mergedWarrantId,
      ],
    );
    if (profile.role === 'implementer') {
      // Card 2686b928 round 2 (B1): the Connector assignment is NEVER written
      // here. An implementer serviceId reaches the Task only as the
      // executionProfile the route maps it onto (mapImplementerRoleProfile),
      // through resolveExecutionProfileWrite and the assignment's access swap:
      // the same invoke gate, live-chain checks and access links. Only the
      // named model / effort / personality fields are projected onto the Task (X0).
      const touchPersonality = has('personalityId') && !namingInfo?.skipPersonalityConsentHook;
      const claimLock = touchPersonality
        ? await taskContentConsentService.resolveActiveProtectedClaimLock(client, taskId)
        : null;
      const beforeConsentSnapshot = ((actorPrincipalId || claimLock?.locked) && touchPersonality)
        ? await taskContentConsentService.readSealedTaskSnapshot(client, taskId)
        : null;
      const projectModel = has('model') || copiedModelFromBlock || clearedHere.some((c) => c.field === 'model');
      const projectEffort = has('effort') || copiedEffortFromBlock || clearedHere.some((c) => c.field === 'effort');
      if (projectModel || projectEffort || has('personalityId')) {
        await client.query(
          `UPDATE tasks SET
             model = CASE WHEN $2::boolean THEN $3 ELSE model END,
             thinking_budget = CASE WHEN $4::boolean THEN $5 ELSE thinking_budget END,
             personality_id = CASE WHEN $6::boolean THEN $7 ELSE personality_id END,
             updated_at = NOW()
           WHERE id = $1`,
          [
            taskId,
            projectModel,
            mergedModel,
            projectEffort,
            mergedEffort,
            has('personalityId'),
            mergedPersonalityId,
          ],
        );
      }
      if (claimLock?.locked && beforeConsentSnapshot) {
        const caller: ConsentCaller = namingInfo?.consentCaller ?? {
          principalId: actorPrincipalId,
          handle: namingInfo?.actor?.handle ?? null,
          authMethod: namingInfo?.authMethod ?? 'unknown',
          scopes: namingInfo?.scopes ?? null,
          authorization: namingInfo?.actor ?? undefined,
        };
        await taskContentConsentService.assertTaskTextUnlockedForEditWithin(client, {
          taskId,
          caller,
          fields: ['personality'],
          beforeSnapshot: beforeConsentSnapshot,
          preResolvedLock: claimLock,
        });
      }
      if (beforeConsentSnapshot) {
        await taskContentConsentService.confirmEditedFieldsByChainWithin(client, {
          taskId,
          fields: ['personality'],
          beforeSnapshot: beforeConsentSnapshot,
          actorPrincipalId,
        });
        if (!namingInfo?.skipPersonalityConsentHook) {
          const afterSnap = await taskContentConsentService.readSealedTaskSnapshot(client, taskId);
          if (afterSnap && afterSnap.fields.personality.sha256 !== beforeConsentSnapshot.fields.personality.sha256) {
            await feedEventService.emit(client, {
              name: 'task.updated',
              objectType: 'task',
              objectId: taskId,
              actorPrincipalId: actorPrincipalId ?? null,
              actorHandle: namingInfo?.actor?.handle ?? null,
              payload: { fields: ['personality'] },
            });
          }
        }
      }
      if (!mergedServiceId) {
        // A profile without a Connector keeps the assignment the Task
        // carries: the row mirrors it rather than recording "unassigned".
        const mirrored = await client.query(
          `UPDATE task_role_profiles trp SET
             service_id = t.execution_service_id,
             descriptor_version = CASE WHEN t.execution_service_id IS NULL THEN NULL ELSE t.execution_descriptor_version END,
             unit_ref = CASE WHEN t.execution_service_id IS NULL THEN NULL ELSE COALESCE(NULLIF(t.execution_profile->>'unitRef', ''), trp.unit_ref) END,
             unit_inputs = CASE WHEN t.execution_service_id IS NULL THEN '{}'::jsonb ELSE COALESCE(t.execution_profile->'unitInputs', '{}'::jsonb) END,
             options = CASE WHEN t.execution_service_id IS NULL THEN '{}'::jsonb ELSE COALESCE(t.execution_profile->'options', '{}'::jsonb) END,
             parameters = CASE WHEN t.execution_service_id IS NULL THEN '{}'::jsonb ELSE COALESCE(t.execution_profile->'parameters', '{}'::jsonb) END,
             warrant_id = CASE WHEN t.execution_service_id IS NULL THEN NULL ELSE t.execution_warrant_id END
           FROM tasks t
           WHERE trp.task_id = $1 AND trp.role = 'implementer' AND t.id = trp.task_id
           RETURNING trp.*, (SELECT s.principal_id FROM services s WHERE s.id = trp.service_id) AS connector_principal_id`,
          [taskId],
        );
        if (mirrored.rows[0]) return mapTaskProfileRow(mirrored.rows[0]);
      }
    }
    if (profile.role !== 'implementer' && (has('serviceId') || Boolean(namingInfo?.basis))) {
      if (mergedServiceId) {
        if (namingInfo?.basis) {
          await connectorSelectabilityService.writeNaming(client, {
            targetType: 'task',
            targetId: taskId,
            role: profile.role,
            serviceId: mergedServiceId,
            namedByPrincipalId: namingInfo.namedByPrincipalId ?? actorPrincipalId,
            basis: namingInfo.basis,
            approvalId: namingInfo.approvalId ?? null,
          });
          await connectorSelectabilityService.supersedePendingProposals(client, {
            targetType: 'task',
            targetId: taskId,
            role: profile.role,
            exceptApprovalId: namingInfo?.approvalId ?? null,
          });
        } else if (evaluatedNaming) {
          await connectorSelectabilityService.writeNaming(client, {
            targetType: 'task',
            targetId: taskId,
            role: profile.role,
            serviceId: evaluatedNaming.serviceId,
            namedByPrincipalId: evaluatedNaming.namedByPrincipalId,
            basis: evaluatedNaming.basis,
            approvalId: evaluatedNaming.approvalId,
          });
          await connectorSelectabilityService.supersedePendingProposals(client, {
            targetType: 'task',
            targetId: taskId,
            role: profile.role,
            exceptApprovalId: evaluatedNaming.approvalId ?? null,
          });
          // Shepherd Amendment 3 §2 date separation (#338): naming-time consent only
          // runs when the Connector changed (never when keeping the same Connector on
          // an option/unit/input change, so Task-text agreement date stays untouched).
          const connectorChanged = !cur?.serviceId || cur.serviceId !== mergedServiceId;
          if (!namingInfo?.deferCreationConsent && connectorChanged) {
            await taskContentConsentService.applyNamingConsentWithin(client, {
              taskId,
              role: profile.role,
              serviceId: evaluatedNaming.serviceId,
              actorPrincipalId,
              consentDigests: namingInfo?.consentDigests,
            });
          }
        }
      } else {
        const col = profile.role === 'shepherd' ? 'shepherd_principal_id' : 'verifier_principal_id';
        const tRow = (await client.query(`SELECT ${col}::text AS p FROM tasks WHERE id = $1`, [taskId])).rows[0];
        const roleSvc = tRow?.p ? await serviceIdForPrincipal(client, String(tRow.p)) : null;
        if (!roleSvc) {
          await connectorSelectabilityService.clearNaming(client, 'task', taskId, profile.role);
        }
      }
    }
    const { autoTaskRoleWarrantService } = require('./AutoTaskRoleWarrantService') as typeof import('./AutoTaskRoleWarrantService');
    await autoTaskRoleWarrantService.syncTaskRoleWarrants(
      client,
      taskId,
      namingInfo?.auditActor ?? {
        principalId: actorPrincipalId ?? null,
        handle: namingInfo?.actor?.handle ?? 'system',
        authMethod: (namingInfo?.authMethod as any) ?? 'system',
      },
      { roles: [profile.role] },
    );
    return mapTaskProfileRow(res.rows[0]);
  }

  async syncImplementerFromTaskFields(
    client: PoolClient,
    taskId: string,
    fields: {
      serviceId?: string | null;
      descriptorVersion?: number | null;
      unitRef?: string | null;
      unitInputs?: Record<string, any> | null;
      options?: Record<string, any>;
      parameters?: Record<string, any> | null;
      model?: string | null;
      effort?: string | null;
      personalityId?: string | null;
      warrantId?: string | null;
      actorPrincipalId?: string | null;
    },
  ): Promise<void> {
    const existing = await client.query('SELECT * FROM task_role_profiles WHERE task_id = $1 AND role = $2', [taskId, 'implementer']);
    const cur = existing.rows[0] ? mapTaskProfileRow(existing.rows[0]) : null;
    const serviceId = fields.serviceId !== undefined ? fields.serviceId : (cur?.serviceId ?? null);
    const serviceChanged = fields.serviceId !== undefined && fields.serviceId !== (cur?.serviceId ?? null);
    const descriptorVersion = serviceId
      ? (fields.descriptorVersion !== undefined ? fields.descriptorVersion : (cur?.descriptorVersion ?? null))
      : null;
    const unitRef = serviceId
      ? (fields.unitRef !== undefined ? fields.unitRef : (serviceChanged ? null : (cur?.unitRef ?? null)))
      : null;
    const unitInputs = serviceId && unitRef
      ? (fields.unitInputs !== undefined ? (fields.unitInputs ?? {}) : (serviceChanged || unitRef !== (cur?.unitRef ?? null) ? {} : (cur?.unitInputs ?? {})))
      : {};
    const options = serviceId
      ? (fields.options !== undefined ? fields.options : (serviceChanged ? {} : (cur?.options ?? {})))
      : {};
    const parameters = serviceId
      ? (fields.parameters !== undefined ? fields.parameters : (serviceChanged ? null : (cur?.parameters ?? null)))
      : null;
    const model = fields.model !== undefined ? fields.model : (cur?.model ?? null);
    const effort = fields.effort !== undefined
      ? (fields.effort as ReasoningEffort | null)
      : (cur?.effort ?? null);
    const personalityId = fields.personalityId !== undefined ? fields.personalityId : (cur?.personalityId ?? null);
    const warrantId = serviceId
      ? (fields.warrantId !== undefined ? fields.warrantId : (serviceChanged ? null : (cur?.warrantId ?? null)))
      : null;
    if (!serviceId && !model && !effort && !personalityId && !cur) return;
    await client.query(
      `INSERT INTO task_role_profiles (
         task_id, role, service_id, descriptor_version, unit_ref, options, parameters,
         model, effort, personality_id, set_by_principal_id, unit_inputs, warrant_id, revision, updated_at
       ) VALUES ($1, 'implementer', $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12, gen_random_uuid(), NOW())
       ON CONFLICT (task_id, role) DO UPDATE SET
         service_id = EXCLUDED.service_id,
         descriptor_version = EXCLUDED.descriptor_version,
         unit_ref = EXCLUDED.unit_ref,
         options = EXCLUDED.options,
         parameters = EXCLUDED.parameters,
         model = EXCLUDED.model,
         effort = EXCLUDED.effort,
         personality_id = EXCLUDED.personality_id,
         set_by_principal_id = EXCLUDED.set_by_principal_id,
         unit_inputs = EXCLUDED.unit_inputs,
         warrant_id = EXCLUDED.warrant_id,
         revision = gen_random_uuid(),
         updated_at = NOW()`,
      [
        taskId, serviceId, descriptorVersion, unitRef,
        JSON.stringify(options), JSON.stringify(parameters ?? {}),
        model, effort, personalityId, fields.actorPrincipalId ?? cur?.setByPrincipalId ?? null,
        JSON.stringify(unitInputs),
        warrantId,
      ],
    );
  }

  async getTaskRoleProfiles(
    taskIds: string[],
    queryable: Queryable = this.pool,
  ): Promise<Map<string, Partial<Record<TaskProfileRole, TaskRoleProfileRecord>>>> {
    const out = new Map<string, Partial<Record<TaskProfileRole, TaskRoleProfileRecord>>>();
    if (taskIds.length === 0) return out;
    const result = await queryable.query(
      `SELECT trp.*, s.principal_id AS connector_principal_id
         FROM task_role_profiles trp LEFT JOIN services s ON s.id = trp.service_id
        WHERE trp.task_id = ANY($1::uuid[])`,
      [taskIds],
    );
    const rows = result?.rows ?? [];
    if (rows.length === 0) return out;

    const tasksRes = await queryable.query(
      `SELECT t.id::text AS task_id,
              t.execution_service_id::text AS execution_service_id,
              t.execution_descriptor_version,
              t.shepherd_principal_id::text AS shepherd_principal_id,
              sp.kind AS shepherd_kind,
              ss.id::text AS shepherd_service_id,
              ss.current_descriptor_version AS shepherd_current_version,
              t.verifier_principal_id::text AS verifier_principal_id,
              vp.kind AS verifier_kind,
              vs.id::text AS verifier_service_id,
              vs.current_descriptor_version AS verifier_current_version
         FROM tasks t
         LEFT JOIN principals sp ON sp.id = t.shepherd_principal_id
         LEFT JOIN services ss ON ss.principal_id = t.shepherd_principal_id AND ss.kind = 'connector'
         LEFT JOIN principals vp ON vp.id = t.verifier_principal_id
         LEFT JOIN services vs ON vs.principal_id = t.verifier_principal_id AND vs.kind = 'connector'
        WHERE t.id = ANY($1::uuid[])`,
      [taskIds],
    );
    const taskInfoById = new Map<string, any>();
    const descLookupKeys: Array<{ serviceId: string; version: number }> = [];
    const seenDesc = new Set<string>();
    const addDescKey = (sid: string | null | undefined, ver: number | null | undefined) => {
      if (!sid || ver === null || ver === undefined) return;
      const k = `${sid}:${ver}`;
      if (!seenDesc.has(k)) {
        seenDesc.add(k);
        descLookupKeys.push({ serviceId: sid, version: Number(ver) });
      }
    };
    for (const tr of tasksRes?.rows ?? []) {
      taskInfoById.set(String(tr.task_id), tr);
      addDescKey(tr.execution_service_id, tr.execution_descriptor_version);
      addDescKey(tr.shepherd_service_id, tr.shepherd_current_version);
      addDescKey(tr.verifier_service_id, tr.verifier_current_version);
    }
    for (const row of rows) {
      addDescKey(row.service_id ? String(row.service_id) : null, row.descriptor_version);
    }

    const descriptorByKey = new Map<string, ServiceDescriptor>();
    if (descLookupKeys.length > 0) {
      const descRes = await queryable.query(
        `SELECT service_id::text AS service_id, version, descriptor
           FROM service_descriptor_versions
          WHERE service_id = ANY($1::uuid[])`,
        [[...new Set(descLookupKeys.map((d) => d.serviceId))]],
      );
      for (const dr of descRes?.rows ?? []) {
        descriptorByKey.set(`${dr.service_id}:${Number(dr.version)}`, dr.descriptor as ServiceDescriptor);
      }
    }

    for (const row of rows) {
      const rec = mapTaskProfileRow(row);
      const tInfo = taskInfoById.get(rec.taskId);
      let effSid = rec.serviceId;
      let effVer = rec.descriptorVersion;
      let isPersonHolder = false;
      if (rec.role === 'implementer') {
        if (!effSid && tInfo?.execution_service_id) {
          effSid = String(tInfo.execution_service_id);
          effVer = tInfo.execution_descriptor_version !== null && tInfo.execution_descriptor_version !== undefined
            ? Number(tInfo.execution_descriptor_version)
            : null;
        }
      } else if (rec.role === 'shepherd') {
        isPersonHolder = tInfo?.shepherd_kind === 'human';
        if (!effSid && tInfo?.shepherd_service_id) {
          effSid = String(tInfo.shepherd_service_id);
          effVer = tInfo.shepherd_current_version !== null && tInfo.shepherd_current_version !== undefined
            ? Number(tInfo.shepherd_current_version)
            : null;
        }
      } else if (rec.role === 'verifier') {
        isPersonHolder = tInfo?.verifier_kind === 'human';
        if (!effSid && tInfo?.verifier_service_id) {
          effSid = String(tInfo.verifier_service_id);
          effVer = tInfo.verifier_current_version !== null && tInfo.verifier_current_version !== undefined
            ? Number(tInfo.verifier_current_version)
            : null;
        }
      }
      const desc = effSid && effVer !== null ? (descriptorByKey.get(`${effSid}:${effVer}`) ?? null) : null;
      const eff = computeEffectiveRoleExecution({
        role: rec.role,
        hasConnector: Boolean(effSid),
        isPersonHolder,
        descriptor: desc,
        unitRef: rec.unitRef,
        heldModel: rec.model,
        heldEffort: rec.effort,
        heldOptions: rec.options,
        heldParameters: rec.parameters,
      });
      rec.effectiveModel = eff.model;
      rec.effectiveEffort = eff.effort;
      rec.effectiveOptions = eff.options;
      rec.effectiveParameters = eff.parameters;
      const entry = out.get(rec.taskId) ?? {};
      entry[rec.role] = rec;
      out.set(rec.taskId, entry);
    }
    return out;
  }

  async getScopeDefaultRoleProfiles(
    scopeType: 'project' | 'phase',
    scopeId: string,
    queryable: Queryable = this.pool,
    caller?: WarrantCallerContext,
  ): Promise<Partial<Record<DefaultScopeProfileRole, ScopeDefaultRoleProfileRecord>>> {
    const res = await queryable.query(
      'SELECT * FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2',
      [scopeType, scopeId],
    );
    const records = res.rows.map((row) => mapScopeDefaultRow(row));
    const warrantIds = records.map((r) => r.warrantId).filter((id): id is string => Boolean(id));
    const summaries = caller && warrantIds.length > 0
      ? await rolePermissionService.summarizeScopeDefaultWarrants(queryable, warrantIds, caller)
      : null;
    const out: Partial<Record<DefaultScopeProfileRole, ScopeDefaultRoleProfileRecord>> = {};
    for (const rec of records) {
      if (rec.warrantId && summaries) {
        const entry = summaries.get(rec.warrantId);
        if (!entry || !entry.visible) {
          out[rec.role] = { ...rec, warrantId: null, permissionMode: 'warrant', warrant: null };
          continue;
        }
        out[rec.role] = { ...rec, permissionMode: 'warrant', warrant: entry.warrant ?? null };
        continue;
      }
      out[rec.role] = rec;
    }
    return out;
  }

  async setScopeDefaultRoleProfile(
    client: PoolClient,
    scopeType: 'project' | 'phase',
    scopeId: string,
    role: DefaultScopeProfileRole,
    profile: NormalizedRoleProfile | null,
    updatedByPrincipalId: string | null,
    namingInfo?: {
      basis: RoleNamingBasis;
      approvalId?: string | null;
      namedByPrincipalId?: string | null;
      auditActor?: AuditActor;
      warrantCaller?: WarrantCallerContext;
      receipt?: { warnings: ExecutionOptionWarning[] };
    },
  ): Promise<ScopeDefaultRoleProfileRecord | null> {
    // E1190 S3 (delta v2 D1): a default verifier profile's Connector must be
    // the scope's effective default Verifier (a Phase's own, else its
    // Project's), read under the scope row lock the route holds.
    if (profile !== null && role === 'verifier' && profile.serviceId) {
      const eff = await client.query(
        scopeType === 'project'
          ? 'SELECT default_verifier_principal_id::text AS v FROM projects WHERE id = $1'
          : `SELECT COALESCE(ph.default_verifier_principal_id, p.default_verifier_principal_id)::text AS v
               FROM phases ph JOIN projects p ON p.id = ph.project_id WHERE ph.id = $1`,
        [scopeId],
      );
      if (!(await verifierProfileMatches(client, profile.serviceId, eff.rows[0]?.v ?? null))) {
        throw new VerifierProfileConnectorMismatchError('defaultRoleProfiles.verifier.serviceId');
      }
    }
    if (profile === null) {
      await client.query(
        'DELETE FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2 AND role = $3',
        [scopeType, scopeId, role],
      );
      await connectorSelectabilityService.clearNaming(client, scopeType, scopeId, role);
      await connectorSelectabilityService.supersedePendingProposals(client, { targetType: scopeType, targetId: scopeId, role });
      return null;
    }

    // §4.1 + §5.1: Resolve block options.model/effort -> model/effort against scope Connector.
    let resolvedModel = profile.model;
    let resolvedEffort = profile.effort;
    let resolvedUnitRef = profile.unitRef;
    let resolvedUnitInputs = profile.unitInputs ?? {};
    let resolvedOptions = profile.options ?? {};
    let resolvedParameters = profile.parameters ?? null;
    let effectiveSvcId = profile.serviceId;
    let effectiveDescVer = profile.descriptorVersion;
    let effectiveConnectorPrincipalId: string | null = null;
    if (effectiveSvcId) {
      const svcPrin = (await client.query('SELECT principal_id::text AS p FROM services WHERE id = $1', [effectiveSvcId])).rows[0];
      effectiveConnectorPrincipalId = svcPrin?.p ? String(svcPrin.p).toLowerCase() : null;
    } else {
      const col = role === 'implementer'
        ? 'default_worker_principal_id'
        : role === 'shepherd'
          ? 'default_shepherd_principal_id'
          : 'default_verifier_principal_id';
      const holderRes = scopeType === 'project'
        ? await client.query(`SELECT ${col}::text AS p FROM projects WHERE id = $1`, [scopeId])
        : await client.query(
          `SELECT COALESCE(ph.${col}, p.${col})::text AS p FROM phases ph JOIN projects p ON p.id = ph.project_id WHERE ph.id = $1`,
          [scopeId],
        );
      const holderPid = holderRes.rows[0]?.p ? String(holderRes.rows[0].p).toLowerCase() : null;
      const holderConn = await resolveHolderConnector(client, holderPid);
      if (holderConn) {
        effectiveSvcId = holderConn.serviceId;
        effectiveDescVer = holderConn.descriptorVersion;
        effectiveConnectorPrincipalId = holderPid;
      }
    }
    let validatedWarrantId: string | null = null;
    if (profile.warrantId) {
      validatedWarrantId = await rolePermissionService.validateScopeDefaultWarrantSelection(client, {
        scopeType,
        scopeId,
        role,
        warrantId: profile.warrantId,
        roleConnectorPrincipalId: effectiveConnectorPrincipalId,
        caller: namingInfo?.warrantCaller ?? { principalId: updatedByPrincipalId },
        fieldPrefix: `defaultRoleProfiles.${role}.warrantId`,
      });
    }
    const effectiveDesc = await loadPinnedDescriptor(client, effectiveSvcId, effectiveDescVer);
    if (!profile.serviceId) {
      if (resolvedUnitRef && (!effectiveSvcId || !effectiveDesc)) {
        throw fault(422, 'INVALID_UNIT_REF', `defaultRoleProfiles.${role}.unitRef requires a connector serviceId`, `defaultRoleProfiles.${role}.unitRef`);
      }
      if (Object.keys(resolvedUnitInputs).length > 0 && !resolvedUnitRef) {
        throw fault(422, 'INVALID_UNIT_INPUTS', `defaultRoleProfiles.${role}.unitInputs requires a connector unitRef`, `defaultRoleProfiles.${role}.unitInputs`);
      }
    }
    if (!profile.serviceId && effectiveDesc && effectiveDescVer !== null && (Object.keys(resolvedOptions).length > 0 || (resolvedParameters && Object.keys(resolvedParameters).length > 0) || resolvedUnitRef)) {
      try {
        const norm = normalizeConnectorProfileOptions(
          {
            options: resolvedOptions,
            ...(resolvedParameters ? { parameters: resolvedParameters } : {}),
            ...(resolvedUnitRef ? { unitRef: resolvedUnitRef } : {}),
            ...(Object.keys(resolvedUnitInputs).length > 0 ? { unitInputs: resolvedUnitInputs } : {}),
          },
          effectiveSvcId!,
          effectiveDescVer,
          effectiveDesc,
          { role, executionChoicesEnforced: await readExecutionChoicesEnforced(client) },
        );
        resolvedOptions = norm.options;
        resolvedParameters = norm.parameters ?? null;
        resolvedUnitInputs = norm.unitInputs ?? {};
      } catch (e) {
        if (e instanceof ProfileValidationError && e.code === 'UNIT_NOT_IN_DESCRIPTOR') {
          throw fault(422, 'INVALID_UNIT_REF', `defaultRoleProfiles.${role}.unitRef '${resolvedUnitRef}' is not declared by the connector descriptor`, `defaultRoleProfiles.${role}.unitRef`);
        }
        throw e;
      }
    }
    if (effectiveDesc) {
      const present = profile.presentFields;
      const copyRes = resolveBlockAndRunFieldCopy({
        role,
        descriptor: effectiveDesc,
        unitRef: profile.unitRef,
        heldRunModel: null,
        heldRunEffort: null,
        heldBlockOptions: {},
        writtenBlockOptions: resolvedOptions,
        hasBlockOptionsInWrite: !present || present.has('options'),
        writtenRunModel: resolvedModel,
        hasRunModelInWrite: !present || present.has('model'),
        writtenRunEffort: resolvedEffort,
        hasRunEffortInWrite: !present || present.has('effort'),
      });
      if (copyRes.copyModelToRun && copyRes.resolvedModel !== undefined) resolvedModel = copyRes.resolvedModel;
      if (copyRes.copyEffortToRun && copyRes.resolvedEffort !== undefined) resolvedEffort = copyRes.resolvedEffort;
      if (namingInfo?.receipt) namingInfo.receipt.warnings.push(...copyRes.warnings);
      if (copyRes.wouldRefuseAudits.length > 0) {
        await recordExecutionChoiceWouldRefuseAudit(client, {
          executionChoicesEnforced: await readExecutionChoicesEnforced(client),
          auditActor: namingInfo?.auditActor,
          resourceType: scopeType,
          resourceId: scopeId,
          role,
          audits: copyRes.wouldRefuseAudits,
        });
      }
    }

    const res = await client.query(
      `INSERT INTO scope_default_role_profiles (
         scope_type, scope_id, role, service_id, descriptor_version, unit_ref, unit_inputs, options, parameters,
         model, effort, personality_id, warrant_id, updated_by_principal_id, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, NOW())
       ON CONFLICT (scope_type, scope_id, role) DO UPDATE SET
         service_id = EXCLUDED.service_id,
         descriptor_version = EXCLUDED.descriptor_version,
         unit_ref = EXCLUDED.unit_ref,
         unit_inputs = EXCLUDED.unit_inputs,
         options = EXCLUDED.options,
         parameters = EXCLUDED.parameters,
         model = EXCLUDED.model,
         effort = EXCLUDED.effort,
         personality_id = EXCLUDED.personality_id,
         warrant_id = EXCLUDED.warrant_id,
         updated_by_principal_id = EXCLUDED.updated_by_principal_id,
         updated_at = NOW()
       RETURNING *`,
      [
        scopeType,
        scopeId,
        role,
        profile.serviceId,
        profile.descriptorVersion,
        resolvedUnitRef,
        JSON.stringify(resolvedUnitInputs ?? {}),
        JSON.stringify(resolvedOptions ?? {}),
        JSON.stringify(resolvedParameters ?? {}),
        resolvedModel,
        resolvedEffort,
        profile.personalityId,
        validatedWarrantId,
        updatedByPrincipalId,
      ],
    );
    if (profile.serviceId && namingInfo) {
      await connectorSelectabilityService.writeNaming(client, {
        targetType: scopeType,
        targetId: scopeId,
        role,
        serviceId: profile.serviceId,
        namedByPrincipalId: namingInfo.namedByPrincipalId ?? updatedByPrincipalId,
        basis: namingInfo.basis,
        approvalId: namingInfo.approvalId ?? null,
      });
      await connectorSelectabilityService.supersedePendingProposals(client, { targetType: scopeType, targetId: scopeId, role, exceptApprovalId: namingInfo.approvalId ?? null });
    } else if (!profile.serviceId) {
      await connectorSelectabilityService.clearNaming(client, scopeType, scopeId, role);
      await connectorSelectabilityService.supersedePendingProposals(client, { targetType: scopeType, targetId: scopeId, role });
    }
    const mapped = mapScopeDefaultRow(res.rows[0]);
    if (mapped.warrantId && namingInfo?.warrantCaller) {
      const summaries = await rolePermissionService.summarizeScopeDefaultWarrants(client, [mapped.warrantId], namingInfo.warrantCaller);
      const entry = summaries.get(mapped.warrantId);
      if (entry?.visible) {
        mapped.warrant = entry.warrant ?? null;
      } else if (entry && !entry.visible) {
        mapped.warrantId = null;
        mapped.permissionMode = 'warrant';
        mapped.warrant = null;
      }
    }
    return mapped;
  }

  async applyInheritedTaskRoleDefaults(
    client: PoolClient,
    taskId: string,
    projectId: string | null,
    phaseId: string | null,
    roles: readonly DefaultScopeProfileRole[],
    actorPrincipalId: string | null,
    // E1190 S3 (delta v2 D2, D3): the verifier default's Connector is copied
    // only when it matches the Task's resolved Verifier; otherwise (or for a
    // Blueprint human gate) only model, effort and personality are copied and
    // the create reports DEFAULT_VERIFIER_PROFILE_MISMATCH. Never a refusal.
    options: {
      skipVerifierConnector?: boolean;
      actor?: AuthorizationActor | null;
      auditActor?: AuditActor;
      warrantCaller?: WarrantCallerContext;
      warnings?: Array<DefaultVerifierProfileWarning | DefaultRoleProfileUnitWarning | ExecutionOptionWarning | { code: string; [key: string]: unknown }>;
      cleared?: ClearedExecutionItem[];
    } = {},
  ): Promise<void> {
    const taskMetaRow = (await client.query(
      `SELECT project_id::text AS project_id, account_owner_principal_id::text AS account_owner_principal_id,
              owner_principal_id::text AS owner_principal_id, shepherd_principal_id::text AS shepherd_principal_id,
              verifier_principal_id::text AS verifier_principal_id, execution_service_id::text AS execution_service_id,
              execution_descriptor_version
         FROM tasks WHERE id = $1::uuid`,
      [taskId],
    ))?.rows?.[0] ?? null;
    const inheritedCleared: ClearedExecutionItem[] = [];

    for (const role of roles) {
      let row: any | null = null;
      let source: 'inherited-phase' | 'inherited-project' = 'inherited-project';
      if (phaseId) {
        const ph = await client.query(
          `SELECT * FROM scope_default_role_profiles WHERE scope_type = 'phase' AND scope_id = $1 AND role = $2`,
          [phaseId, role],
        );
        if (ph.rows[0]) { row = ph.rows[0]; source = 'inherited-phase'; }
      }
      if (!row && projectId) {
        const pr = await client.query(
          `SELECT * FROM scope_default_role_profiles WHERE scope_type = 'project' AND scope_id = $1 AND role = $2`,
          [projectId, role],
        );
        if (pr.rows[0]) row = pr.rows[0];
      }
      if (!row) continue;
      if (role === 'verifier' && row.service_id) {
        const taskV = taskMetaRow?.verifier_principal_id ?? null;
        const keep = !options.skipVerifierConnector
          && await verifierProfileMatches(client, String(row.service_id), taskV);
        if (!keep) {
          row = { ...row, service_id: null, descriptor_version: null, unit_ref: null, options: {}, parameters: {} };
          const warning: DefaultVerifierProfileWarning = {
            code: 'DEFAULT_VERIFIER_PROFILE_MISMATCH', source,
            message: `The ${source === 'inherited-phase' ? 'Phase' : 'Project'} default Verifier profile names a Connector that is not this card's Verifier; its model and effort were copied without the Connector.`,
          };
          options.warnings?.push(warning as any);
        }
      }
      // Card db740cd6 (V-113 leftover 1): re-check inherited unit_ref runnability
      // and declared-unit presence at copy time; if invalid, drop unit_ref with a
      // warning instead of writing a stale unit_ref or refusing Task creation.
      if (row.service_id && row.unit_ref) {
        const inheritedUnitRef = String(row.unit_ref);
        let unitUnavailableReason: string | null = null;
        try {
          await toolRegistryService.assertConnectorRunnable(
            client,
            options.actor ?? null,
            String(row.service_id),
            inheritedUnitRef,
          );
          if (row.descriptor_version !== null && row.descriptor_version !== undefined) {
            // Card e8abb985 slice OL-1: the retirement that matters here is the
            // pinned DESCRIPTOR VERSION's (`retired_at`), not the Connector's
            // `services.status` (a retired Connector is already refused by
            // assertConnectorRunnable above).
            const verRes = await client.query(
              `SELECT sdv.retired_at, sdv.descriptor
                 FROM service_descriptor_versions sdv
                WHERE sdv.service_id = $1 AND sdv.version = $2`,
              [String(row.service_id), Number(row.descriptor_version)],
            );
            const verRow = verRes.rows[0];
            const units = Array.isArray(verRow?.descriptor?.units) ? verRow.descriptor.units : [];
            if (!verRow) {
              unitUnavailableReason = 'PROFILE_DESCRIPTOR_NOT_FOUND';
            } else if (verRow.retired_at !== null && verRow.retired_at !== undefined) {
              unitUnavailableReason = 'PROFILE_DESCRIPTOR_RETIRED';
            } else {
              const matched = units.find((u: any) => u && u.unitRef === inheritedUnitRef);
              if (!matched) {
                unitUnavailableReason = 'UNIT_NOT_IN_DESCRIPTOR';
              } else {
                const roles = Array.isArray(matched.roles) && matched.roles.length > 0 ? matched.roles : ['implementer'];
                if (!roles.includes(role)) {
                  unitUnavailableReason = 'UNIT_ROLE_NOT_ALLOWED';
                }
              }
            }
          }
        } catch (err) {
          unitUnavailableReason = err instanceof ToolRegistryError ? err.code : 'UNIT_NOT_RUNNABLE';
        }
        if (unitUnavailableReason) {
          row = { ...row, unit_ref: null, unit_inputs: {} };
          const unitWarning: DefaultRoleProfileUnitWarning = {
            code: 'DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE',
            role,
            source,
            unitRef: inheritedUnitRef,
            reasonCode: unitUnavailableReason,
            message: `The ${source === 'inherited-phase' ? 'Phase' : 'Project'} default ${role} profile unit '${inheritedUnitRef}' is not runnable (${unitUnavailableReason}) and was omitted from the new Task.`,
          };
          options.warnings?.push(unitWarning as any);
        }
      }

      // §18 row 5: Defaults inherited at create are copied ONLY where the role holder's
      // Connector accepts them; what is not copied is reported in create's warnings and on
      // the timeline; the create is never refused for it.
      const holderPrincipalId = role === 'implementer'
        ? null
        : (role === 'shepherd' ? taskMetaRow?.shepherd_principal_id : taskMetaRow?.verifier_principal_id);
      const holderConn = role === 'implementer' && taskMetaRow?.execution_service_id
        ? await (async () => {
          const desc = await loadPinnedDescriptor(
            client,
            String(taskMetaRow.execution_service_id),
            taskMetaRow.execution_descriptor_version ?? null,
          );
          return desc
            ? {
              serviceId: String(taskMetaRow.execution_service_id),
              descriptorVersion: Number(taskMetaRow.execution_descriptor_version ?? 1),
              descriptor: desc,
            }
            : null;
        })()
        : await resolveHolderConnector(client, holderPrincipalId ? String(holderPrincipalId) : null);
      const targetSvcId = holderConn?.serviceId ?? (row.service_id ? String(row.service_id) : null);
      const targetDesc = holderConn
        ? holderConn.descriptor
        : (row.service_id ? await loadPinnedDescriptor(client, String(row.service_id), row.descriptor_version) : null);
      if (targetSvcId && targetDesc) {
        const rec = reconcileOnConnectorChange({
          role,
          newDescriptor: targetDesc,
          oldState: {
            model: row.model ? String(row.model) : null,
            effort: row.effort ? String(row.effort) : null,
            personalityId: row.personality_id ? String(row.personality_id) : null,
            unitRef: row.unit_ref ? String(row.unit_ref) : null,
            unitInputs: parseJsonObj<Record<string, unknown>>(row.unit_inputs, {}),
            options: parseJsonObj<Record<string, unknown>>(row.options, {}),
            parameters: parseJsonObj<Record<string, unknown> | null>(row.parameters, null),
          },
        });
        if (rec.cleared.length > 0) {
          row = {
            ...row,
            model: rec.model,
            effort: rec.effort,
            unit_ref: rec.unitRef,
            unit_inputs: rec.unitInputs,
            options: rec.options,
            parameters: rec.parameters ?? {},
          };
          inheritedCleared.push(...rec.cleared);
          options.warnings?.push(...rec.warnings);
          options.cleared?.push(...rec.cleared);
        }
      }

      let inheritedWarrantId: string | null = null;
      if (row.warrant_id && (targetSvcId || row.service_id)) {
        let holderConnectorPid: string | null = holderPrincipalId ? String(holderPrincipalId).toLowerCase() : null;
        if (!holderConnectorPid && targetSvcId) {
          const sp = (await client.query('SELECT principal_id::text AS p FROM services WHERE id = $1', [targetSvcId])).rows[0];
          holderConnectorPid = sp?.p ? String(sp.p).toLowerCase() : null;
        }
        try {
          inheritedWarrantId = await rolePermissionService.validateRoleWarrantSelection(client, {
            taskId,
            role,
            warrantId: String(row.warrant_id),
            roleConnectorPrincipalId: holderConnectorPid,
            caller: options.warrantCaller ?? { principalId: actorPrincipalId },
            fieldPrefix: `roleProfiles.${role}.warrantId`,
          });
        } catch {
          inheritedWarrantId = null;
          options.warnings?.push({
            code: 'DEFAULT_ROLE_PROFILE_WARRANT_UNAVAILABLE',
            role,
            source,
            message: `The ${source === 'inherited-phase' ? 'Phase' : 'Project'} default ${role} Warrant could not be applied to this Task and fell back to Auto.`,
          });
        }
      }
      await client.query(
        `INSERT INTO task_role_profiles (
           task_id, role, service_id, descriptor_version, unit_ref, options, parameters,
           model, effort, personality_id, warrant_id, set_by_principal_id, unit_inputs, revision, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13::jsonb, gen_random_uuid(), NOW())
         ON CONFLICT (task_id, role) DO NOTHING`,
        [
          taskId,
          role,
          row.service_id ?? null,
          row.descriptor_version ?? null,
          row.unit_ref ?? null,
          row.options ? JSON.stringify(row.options) : '{}',
          row.parameters ? JSON.stringify(row.parameters) : '{}',
          row.model ?? null,
          row.effort ?? null,
          row.personality_id ?? null,
          inheritedWarrantId,
          actorPrincipalId,
          row.unit_inputs ? JSON.stringify(row.unit_inputs) : '{}',
        ],
      );
      if (row.service_id) {
        await connectorSelectabilityService.copyInheritedNaming(client, {
          taskId,
          role,
          sourceType: source === 'inherited-phase' ? 'phase' : 'project',
          sourceId: source === 'inherited-phase' ? phaseId! : projectId!,
          serviceId: String(row.service_id),
        });
      }
    }
    if (inheritedCleared.length > 0) {
      await recordConnectorSettingsClearedEffects(client, {
        taskId,
        projectId: taskMetaRow?.project_id ?? projectId,
        taskOwnerPrincipalId: taskMetaRow?.account_owner_principal_id ?? taskMetaRow?.owner_principal_id ?? null,
        actor: options.actor ?? null,
        auditActor: options.auditActor ?? { principalId: actorPrincipalId ?? undefined, handle: actorPrincipalId ?? 'system', authMethod: 'system' },
        cleared: inheritedCleared,
      });
    }
  }

  /**
   * §4.2 + §18 row 12: Compute effective execution values per role for a Task
   * (including roles that have no `task_role_profiles` row yet, reading held Task
   * fields and the role holder's Connector descriptor). Never fills defaults.
   */
  async computeTaskEffectiveRoles(
    taskId: string,
    queryable: Queryable = this.pool,
  ): Promise<Record<TaskProfileRole, { model: string | null; effort: ReasoningEffort | null; options: Record<string, string | number | boolean>; parameters: Record<string, Record<string, string | number | boolean>> | null }>> {
    const taskRes = await queryable.query(
      `SELECT t.model, t.thinking_budget, t.execution_service_id::text AS execution_service_id,
              t.execution_descriptor_version, t.execution_profile,
              sp.kind AS shepherd_kind,
              ss.id::text AS shepherd_service_id, ss.current_descriptor_version AS shepherd_current_version,
              vp.kind AS verifier_kind,
              vs.id::text AS verifier_service_id, vs.current_descriptor_version AS verifier_current_version
         FROM tasks t
         LEFT JOIN principals sp ON sp.id = t.shepherd_principal_id
         LEFT JOIN services ss ON ss.principal_id = t.shepherd_principal_id AND ss.kind = 'connector'
         LEFT JOIN principals vp ON vp.id = t.verifier_principal_id
         LEFT JOIN services vs ON vs.principal_id = t.verifier_principal_id AND vs.kind = 'connector'
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const t = taskRes?.rows?.[0];
    const profilesMap = await this.getTaskRoleProfiles([taskId], queryable);
    const profiles = profilesMap.get(taskId) ?? {};

    const resolveOne = async (role: TaskProfileRole) => {
      const rp = profiles[role];
      if (rp && rp.effectiveModel !== undefined && rp.effectiveEffort !== undefined) {
        return {
          model: rp.effectiveModel ?? null,
          effort: rp.effectiveEffort ?? null,
          options: rp.effectiveOptions ?? {},
          parameters: rp.effectiveParameters ?? null,
        };
      }
      if (role === 'implementer') {
        const sid = rp?.serviceId ?? (t?.execution_service_id ? String(t.execution_service_id) : null);
        const ver = rp?.descriptorVersion ?? (t?.execution_descriptor_version !== null && t?.execution_descriptor_version !== undefined ? Number(t.execution_descriptor_version) : null);
        const desc = await loadPinnedDescriptor(queryable, sid, ver);
        const rawEp = t?.execution_profile && typeof t.execution_profile === 'object' ? t.execution_profile : null;
        return computeEffectiveRoleExecution({
          role: 'implementer',
          hasConnector: Boolean(sid),
          isPersonHolder: false,
          descriptor: desc,
          unitRef: rp?.unitRef ?? (typeof rawEp?.unitRef === 'string' ? rawEp.unitRef : null),
          heldModel: rp?.model ?? (t?.model ? String(t.model) : null),
          heldEffort: rp?.effort ?? (t?.thinking_budget ? String(t.thinking_budget) : null),
          heldOptions: rp?.options ?? (rawEp?.options ?? {}),
          heldParameters: rp?.parameters ?? (rawEp?.parameters ?? null),
        });
      }
      const isPerson = role === 'shepherd' ? t?.shepherd_kind === 'human' : t?.verifier_kind === 'human';
      const holderSid = role === 'shepherd' ? (t?.shepherd_service_id ? String(t.shepherd_service_id) : null) : (t?.verifier_service_id ? String(t.verifier_service_id) : null);
      const holderVer = role === 'shepherd'
        ? (t?.shepherd_current_version !== null && t?.shepherd_current_version !== undefined ? Number(t.shepherd_current_version) : null)
        : (t?.verifier_current_version !== null && t?.verifier_current_version !== undefined ? Number(t.verifier_current_version) : null);
      const sid = rp?.serviceId ?? holderSid;
      const ver = rp?.descriptorVersion ?? holderVer;
      const desc = await loadPinnedDescriptor(queryable, sid, ver);
      return computeEffectiveRoleExecution({
        role,
        hasConnector: Boolean(sid),
        isPersonHolder: isPerson,
        descriptor: desc,
        unitRef: rp?.unitRef ?? null,
        heldModel: rp?.model ?? null,
        heldEffort: rp?.effort ?? null,
        heldOptions: rp?.options ?? {},
        heldParameters: rp?.parameters ?? null,
      });
    };

    const [implementer, shepherd, verifier] = await Promise.all([
      resolveOne('implementer'),
      resolveOne('shepherd'),
      resolveOne('verifier'),
    ]);
    return { implementer, shepherd, verifier };
  }

  /**
   * Sync or clear the inherited `scope_default_role_profiles` (`role = 'implementer'`)
   * row when a Project or Phase's `default_worker_principal_id` changes.
   * Switching to Human, Group, or Unassigned auto-clears stale Connector fields;
   * switching Connector -> Connector reconciles descriptor/model/effort/options.
   */
  async syncScopeDefaultImplementerProfileOnWorkerChange(
    client: PoolClient,
    input: {
      scopeType: 'project' | 'phase';
      scopeId: string;
      workerKind: string | null;
      workerServiceId: string | null;
      updatedByPrincipalId: string | null;
    },
  ): Promise<void> {
    const { scopeType, scopeId, workerKind, workerServiceId, updatedByPrincipalId } = input;
    const curImplRes = await client.query(
      `SELECT service_id, descriptor_version, unit_ref, unit_inputs, options, parameters, model, effort, personality_id
         FROM scope_default_role_profiles
        WHERE scope_type = $1 AND scope_id = $2 AND role = 'implementer'`,
      [scopeType, scopeId],
    );
    const curImpl = curImplRes.rows[0];
    if (!curImpl) return;
    if (!workerServiceId || workerKind === 'human' || workerKind === 'group') {
      if (curImpl.personality_id) {
        await client.query(
          `UPDATE scope_default_role_profiles
              SET service_id = NULL, descriptor_version = NULL, unit_ref = NULL, unit_inputs = '{}'::jsonb,
                  options = '{}'::jsonb, parameters = '{}'::jsonb, model = NULL, effort = NULL,
                  warrant_id = NULL, updated_by_principal_id = $3, updated_at = NOW()
            WHERE scope_type = $1 AND scope_id = $2 AND role = 'implementer'`,
          [scopeType, scopeId, updatedByPrincipalId],
        );
      } else {
        await client.query(
          `DELETE FROM scope_default_role_profiles
            WHERE scope_type = $1 AND scope_id = $2 AND role = 'implementer'`,
          [scopeType, scopeId],
        );
      }
      return;
    }
    const nextSvcMeta = (await client.query(
      `SELECT s.current_descriptor_version, d.descriptor
         FROM services s
         LEFT JOIN service_descriptor_versions d ON d.service_id = s.id AND d.version = s.current_descriptor_version
        WHERE s.id = $1::uuid`,
      [workerServiceId],
    )).rows[0];
    const rec = reconcileOnConnectorChange({
      role: 'implementer',
      newDescriptor: nextSvcMeta?.descriptor ?? null,
      oldState: {
        model: curImpl.model ? String(curImpl.model) : null,
        effort: curImpl.effort ? String(curImpl.effort) : null,
        personalityId: curImpl.personality_id ? String(curImpl.personality_id) : null,
        unitRef: curImpl.unit_ref ? String(curImpl.unit_ref) : null,
        unitInputs: (curImpl.unit_inputs && typeof curImpl.unit_inputs === 'object' ? curImpl.unit_inputs : {}) as Record<string, unknown>,
        options: (curImpl.options && typeof curImpl.options === 'object' ? curImpl.options : {}) as Record<string, unknown>,
        parameters: (curImpl.parameters && typeof curImpl.parameters === 'object' ? curImpl.parameters : null) as Record<string, unknown> | null,
      },
    });
    await client.query(
      `UPDATE scope_default_role_profiles
          SET service_id = $3, descriptor_version = $4, unit_ref = $5, unit_inputs = $6::jsonb,
              options = $7::jsonb, parameters = $8::jsonb, model = $9, effort = $10,
              warrant_id = CASE WHEN service_id IS DISTINCT FROM $3 THEN NULL ELSE warrant_id END,
              updated_by_principal_id = $11, updated_at = NOW()
        WHERE scope_type = $1 AND scope_id = $2 AND role = 'implementer'`,
      [
        scopeType,
        scopeId,
        workerServiceId,
        nextSvcMeta?.current_descriptor_version ?? null,
        rec.unitRef,
        JSON.stringify(rec.unitInputs ?? {}),
        JSON.stringify(rec.options ?? {}),
        JSON.stringify(rec.parameters ?? {}),
        rec.model,
        rec.effort,
        updatedByPrincipalId,
      ],
    );
  }

  async clearDefaultRoleProfileWarrant(
    client: PoolClient,
    scopeType: 'project' | 'phase',
    scopeId: string,
    role: DefaultScopeProfileRole,
    actorPrincipalId: string | null,
  ): Promise<void> {
    await client.query(
      `UPDATE scope_default_role_profiles
          SET warrant_id = NULL, updated_by_principal_id = $3, updated_at = NOW()
        WHERE scope_type = $1 AND scope_id = $2 AND role = $4 AND warrant_id IS NOT NULL`,
      [scopeType, scopeId, actorPrincipalId, role],
    );
  }
}

export const taskRoleProfileService = new TaskRoleProfileService();
