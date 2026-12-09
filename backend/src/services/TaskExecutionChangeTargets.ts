/**
 * Execution Options v3.8 Slice X5 (§7, §18 rows 14–15, 20; E1286, E1293, E1368, E1369):
 *   Target `task.execution_settings` — allows an agent (or user) to request a
 *   Task role's execution setting change that is refused to agents only (§5.4,
 *   §5.5, §5.6, §6.3, E1402), while refusing at filing (422) anything even a
 *   person cannot set (unoffered values, units not marked for the role,
 *   unavailable settings via `availableWhen`).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { defineChangeTarget, TASK_EXECUTION_SETTINGS_TARGET } from '../utils/changeTargets';
import { ApprovalError } from './ApprovalService';
import { authorizationRepository } from './AuthorizationRepository';
import {
  canReadConnectorServiceIfEnforced,
  connectorSelectabilityService,
  type Queryable,
} from './ConnectorSelectabilityService';
import { serviceRegistry } from './ServiceRegistry';
import { delegationService } from './DelegationService';
import { credentialLifecycleService } from './CredentialLifecycleService';
import { accessProfileService } from './AccessProfileService';
import { rulesCovered, sourcesFromEffectiveAccess } from '../utils/authorityContainment';
import { isStoredLoginSessionKind, APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR } from '../utils/administratorSession';
import {
  areAvailabilityClausesMet,
  inspectDescriptorConvention,
  loadConnectorPinnedDescriptor,
  readExecutionChoicesEnforced,
  resolveBlockAndRunFieldCopy,
  type ExecutionPolicyRole,
} from '../utils/executionOptionsPolicy';
import {
  normalizeConnectorProfileOptions,
  ProfileValidationError,
  recordExecutionProfilePresence,
  type ConnectorExecutionProfile,
} from '../utils/executionProfile';
import { normalizeModelValue, normalizeReasoningEffort, type TaskProfileRole } from './TaskRoleProfileService';
import { UNIT_REF_PATTERN, type DescriptorParameter, type ServiceDescriptor } from '../utils/serviceDescriptor';
import type { AuditAuthMethod } from './AuditService';

export const TASK_EXECUTION_SETTINGS_FIELDS = [
  'role',
  'serviceId',
  'descriptorVersion',
  'model',
  'effort',
  'personalityId',
  'unitRef',
  'unitInputs',
  'options',
  'parameters',
  'executionWarrantId',
  'reason',
] as const;

const SETTING_CHANGE_KEYS = [
  'serviceId',
  'descriptorVersion',
  'model',
  'effort',
  'personalityId',
  'unitRef',
  'unitInputs',
  'options',
  'parameters',
  'executionWarrantId',
] as const;

const VALID_ROLES: readonly TaskProfileRole[] = ['implementer', 'shepherd', 'verifier'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function lower(value: string): string {
  return value.toLowerCase();
}

function uniqueSorted(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => lower(v.trim())))].sort();
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function parseJsonObj<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value as T;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuse(
  status: number,
  code: string,
  message: string,
  subject: 'requester' | 'grantee' | 'decider' | 'editor' | 'target',
  clause: string,
  rule: string,
  extra: Record<string, unknown> = {},
): ApprovalError {
  return new ApprovalError(status, code, message, { kind: 'change', clause: `section ${clause}`, subject, rule, ...extra });
}

interface RoleExecutionSnapshot {
  taskId: string;
  taskStatus: string;
  projectId: string | null;
  ownerIds: string[];
  role: TaskProfileRole;
  serviceId: string | null;
  descriptorVersion: number | null;
  effectiveServiceId: string | null;
  effectiveDescriptorVersion: number | null;
  connectorCurrentDescriptorVersion: number | null;
  unitRef: string | null;
  unitInputs: Record<string, string | number | boolean>;
  options: Record<string, string | number | boolean>;
  parameters: Record<string, Record<string, string | number | boolean>> | null;
  model: string | null;
  effort: string | null;
  personalityId: string | null;
  executionWarrantId: string | null;
}

async function readRoleExecutionSnapshot(
  q: Queryable,
  taskId: string,
  role: TaskProfileRole,
): Promise<RoleExecutionSnapshot | null> {
  const taskRes = await q.query(
    `SELECT t.id::text AS id,
            t.status,
            t.project_id::text AS project_id,
            t.account_owner_principal_id::text AS account_owner_principal_id,
            p.owner_principal_id::text AS project_owner_principal_id,
            t.model AS task_model,
            t.thinking_budget AS task_effort,
            t.personality_id::text AS task_personality_id,
            t.execution_service_id::text AS execution_service_id,
            t.execution_descriptor_version,
            t.execution_profile,
            t.execution_warrant_id::text AS execution_warrant_id,
            ss.id::text AS shepherd_service_id,
            ss.current_descriptor_version AS shepherd_current_version,
            vs.id::text AS verifier_service_id,
            vs.current_descriptor_version AS verifier_current_version
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN services ss ON ss.principal_id = t.shepherd_principal_id AND ss.kind = 'connector'
       LEFT JOIN services vs ON vs.principal_id = t.verifier_principal_id AND vs.kind = 'connector'
      WHERE t.id = $1::uuid`,
    [taskId],
  );
  const t = taskRes.rows[0];
  if (!t) return null;

  const rpRes = await q.query(
    `SELECT service_id::text AS service_id,
            descriptor_version,
            unit_ref,
            options,
            parameters,
            model,
            effort,
            personality_id::text AS personality_id
       FROM task_role_profiles
      WHERE task_id = $1::uuid AND role = $2`,
    [taskId, role],
  );
  const rp = rpRes.rows[0] ?? null;

  const ownerIds = uniqueSorted([
    t.account_owner_principal_id ? String(t.account_owner_principal_id) : null,
    t.project_owner_principal_id ? String(t.project_owner_principal_id) : null,
  ]);

  if (role === 'implementer') {
    const rawEp = isPlainRecord(t.execution_profile) ? t.execution_profile : null;
    const serviceId = rp?.service_id
      ? String(rp.service_id)
      : (t.execution_service_id ? String(t.execution_service_id) : null);
    const descriptorVersion = rp?.descriptor_version !== null && rp?.descriptor_version !== undefined
      ? Number(rp.descriptor_version)
      : (t.execution_descriptor_version !== null && t.execution_descriptor_version !== undefined ? Number(t.execution_descriptor_version) : null);
    const currentVer = serviceId
      ? (await q.query('SELECT current_descriptor_version FROM services WHERE id = $1::uuid', [serviceId])).rows[0]?.current_descriptor_version ?? null
      : null;
    return {
      taskId: String(t.id),
      taskStatus: String(t.status),
      projectId: t.project_id ? String(t.project_id) : null,
      ownerIds,
      role,
      serviceId,
      descriptorVersion,
      effectiveServiceId: serviceId,
      effectiveDescriptorVersion: descriptorVersion,
      connectorCurrentDescriptorVersion: currentVer !== null && currentVer !== undefined ? Number(currentVer) : null,
      unitRef: rp?.unit_ref ? String(rp.unit_ref) : (typeof rawEp?.unitRef === 'string' ? rawEp.unitRef : null),
      unitInputs: isPlainRecord(rawEp?.unitInputs) ? (rawEp!.unitInputs as Record<string, string | number | boolean>) : {},
      options: parseJsonObj<Record<string, string | number | boolean>>(rp?.options ?? rawEp?.options, {}),
      parameters: parseJsonObj<Record<string, Record<string, string | number | boolean>> | null>(rp?.parameters ?? rawEp?.parameters, null),
      model: rp?.model ? String(rp.model) : (t.task_model ? String(t.task_model) : null),
      effort: rp?.effort ? String(rp.effort) : (t.task_effort ? String(t.task_effort) : null),
      personalityId: rp?.personality_id ? String(rp.personality_id) : (t.task_personality_id ? String(t.task_personality_id) : null),
      executionWarrantId: t.execution_warrant_id ? String(t.execution_warrant_id) : null,
    };
  }

  const serviceId = rp?.service_id ? String(rp.service_id) : null;
  const descriptorVersion = rp?.descriptor_version !== null && rp?.descriptor_version !== undefined ? Number(rp.descriptor_version) : null;
  const holderServiceId = role === 'shepherd'
    ? (t.shepherd_service_id ? String(t.shepherd_service_id) : null)
    : (t.verifier_service_id ? String(t.verifier_service_id) : null);
  const holderCurrentVer = role === 'shepherd'
    ? (t.shepherd_current_version !== null && t.shepherd_current_version !== undefined ? Number(t.shepherd_current_version) : null)
    : (t.verifier_current_version !== null && t.verifier_current_version !== undefined ? Number(t.verifier_current_version) : null);
  const effectiveServiceId = serviceId ?? holderServiceId;
  const effectiveDescriptorVersion = descriptorVersion ?? (serviceId ? null : holderCurrentVer);
  const currentVer = effectiveServiceId
    ? (await q.query('SELECT current_descriptor_version FROM services WHERE id = $1::uuid', [effectiveServiceId])).rows[0]?.current_descriptor_version ?? null
    : null;

  return {
    taskId: String(t.id),
    taskStatus: String(t.status),
    projectId: t.project_id ? String(t.project_id) : null,
    ownerIds,
    role,
    serviceId,
    descriptorVersion,
    effectiveServiceId,
    effectiveDescriptorVersion,
    connectorCurrentDescriptorVersion: currentVer !== null && currentVer !== undefined ? Number(currentVer) : null,
    unitRef: rp?.unit_ref ? String(rp.unit_ref) : null,
    unitInputs: {},
    options: parseJsonObj<Record<string, string | number | boolean>>(rp?.options, {}),
    parameters: parseJsonObj<Record<string, Record<string, string | number | boolean>> | null>(rp?.parameters, null),
    model: rp?.model ? String(rp.model) : null,
    effort: rp?.effort ? String(rp.effort) : null,
    personalityId: rp?.personality_id ? String(rp.personality_id) : null,
    executionWarrantId: null,
  };
}

function validateStrictUnitInputs(
  unitInputsDecl: DescriptorParameter[],
  raw: unknown,
  fieldPrefix: string,
): Record<string, string | number | boolean> {
  if (!isPlainRecord(raw)) {
    throw refuse(422, 'PROFILE_INVALID_VALUE', `${fieldPrefix} must be an object keyed by unit input keys`, 'requester', '7', 'unitInputs is a key-value object');
  }
  const byKey = new Map(unitInputsDecl.map((d) => [d.key, d]));
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined || v === '') continue;
    const decl = byKey.get(k);
    if (!decl) {
      throw refuse(422, 'PROFILE_UNDECLARED_KEY', `unit input '${k}' is not declared by this unit`, 'requester', '7', 'only declared unit inputs are requestable', { field: `${fieldPrefix}.${k}` });
    }
    const ok =
      (decl.type === 'boolean' && typeof v === 'boolean') ||
      (decl.type === 'number' && typeof v === 'number' && Number.isFinite(v)) ||
      ((decl.type === 'string' || decl.type === 'resourceSelector') && typeof v === 'string' && v.length <= 4096) ||
      (decl.type === 'enum' && typeof v === 'string') ||
      (decl.type === 'secretReference' && typeof v === 'string');
    if (!ok) {
      throw refuse(422, 'PROFILE_INVALID_VALUE', `unit input '${k}' must match declared type '${decl.type}'`, 'requester', '7', 'values match declared types');
    }
    if (decl.type === 'enum' && !(decl.values ?? []).some((c) => c.value === v)) {
      const code = decl.key === 'model' ? 'MODEL_NOT_OFFERED' : decl.key === 'effort' ? 'EFFORT_NOT_OFFERED' : 'PROFILE_INVALID_VALUE';
      throw refuse(422, code, `'${k}' value '${String(v)}' is not offered by the Connector`, 'requester', '7', 'unoffered values are not requestable');
    }
    if (decl.type === 'secretReference' && !(decl.allowedReferences ?? []).includes(v as string)) {
      throw refuse(422, 'PROFILE_INVALID_SECRET_REFERENCE', `unit input '${k}' must name a declared secret reference`, 'requester', '7', 'unoffered secret references are not requestable');
    }
    out[k] = v as string | number | boolean;
  }
  return out;
}

/**
 * §7 & §18 row 14: refuse at filing (422) values not offered by the Connector,
 * units not marked for the role, and settings whose `availableWhen` is unmet.
 */
function assertConnectorChoicesOfferedAndAvailable(input: {
  role: TaskProfileRole;
  descriptor: ServiceDescriptor;
  unitRef: string | null;
  candidateOptions: Record<string, string | number | boolean>;
  candidateUnitInputs: Record<string, string | number | boolean>;
  candidateParameters: Record<string, Record<string, string | number | boolean>> | null;
  requestedOptions: Record<string, string | number | boolean>;
  requestedUnitInputs: Record<string, string | number | boolean>;
  requestedParameters: Record<string, Record<string, string | number | boolean>> | null;
  requestedModel: string | null | undefined;
  requestedEffort: string | null | undefined;
}): void {
  const {
    role, descriptor, unitRef,
    candidateOptions, candidateUnitInputs, candidateParameters,
    requestedOptions, requestedUnitInputs, requestedParameters,
  } = input;

  const units = Array.isArray(descriptor.units) ? descriptor.units : [];
  const unit = unitRef ? units.find((u) => u.unitRef === unitRef) : undefined;
  if (unitRef !== null) {
    if (!unit) {
      throw refuse(422, 'INVALID_UNIT_REF', `unitRef '${unitRef}' is not declared by this Connector descriptor`, 'requester', '7', 'only declared units are requestable');
    }
    const allowedRoles = Array.isArray(unit.roles) && unit.roles.length > 0 ? unit.roles : ['implementer'];
    if (!allowedRoles.includes(role)) {
      throw refuse(422, 'UNIT_ROLE_NOT_ALLOWED', `unit '${unitRef}' is not marked for role '${role}' (even a person cannot set it)`, 'requester', '7', 'units not marked for the role are not requestable');
    }
  }

  const conv = inspectDescriptorConvention(descriptor, unitRef);
  const availContext: Record<string, unknown> = {
    ...candidateOptions,
    ...candidateUnitInputs,
  };
  if (input.requestedModel !== undefined && input.requestedModel !== null) {
    availContext.model = input.requestedModel;
  }
  if (input.requestedEffort !== undefined && input.requestedEffort !== null) {
    availContext.effort = input.requestedEffort;
  }

  // Strictly enforce offered & availableWhen for convention model/effort (even when the executionChoicesEnforced switch is OFF).
  if (conv.followsModelConvention && conv.modelDecl) {
    const modelVal = (input.requestedModel !== undefined ? input.requestedModel : null)
      ?? (typeof requestedOptions.model === 'string' ? requestedOptions.model : null)
      ?? (typeof requestedUnitInputs.model === 'string' ? requestedUnitInputs.model : null);
    if (modelVal !== null) {
      if (!conv.offeredModels?.includes(modelVal)) {
        throw refuse(422, 'MODEL_NOT_OFFERED', `Model '${modelVal}' is not offered by the Connector`, 'requester', '7', 'unoffered models are not requestable');
      }
      const choice = conv.modelDecl.values?.find((c) => c.value === modelVal);
      if (!areAvailabilityClausesMet(conv.modelDecl.availableWhen, availContext)
        || (choice && !areAvailabilityClausesMet(choice.availableWhen, availContext))) {
        throw refuse(422, 'SETTING_NOT_AVAILABLE', `Model '${modelVal}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
      }
    }
  }

  if (conv.followsEffortConvention && conv.effortDecl) {
    const effortVal = (input.requestedEffort !== undefined ? input.requestedEffort : null)
      ?? (typeof requestedOptions.effort === 'string' ? requestedOptions.effort : null)
      ?? (typeof requestedUnitInputs.effort === 'string' ? requestedUnitInputs.effort : null);
    if (effortVal !== null) {
      if (!conv.offeredEfforts?.includes(effortVal)) {
        throw refuse(422, 'EFFORT_NOT_OFFERED', `Effort '${effortVal}' is not offered by the Connector`, 'requester', '7', 'unoffered efforts are not requestable');
      }
      const choice = conv.effortDecl.values?.find((c) => c.value === effortVal);
      if (!areAvailabilityClausesMet(conv.effortDecl.availableWhen, availContext)
        || (choice && !areAvailabilityClausesMet(choice.availableWhen, availContext))) {
        throw refuse(422, 'SETTING_NOT_AVAILABLE', `Effort '${effortVal}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
      }
    }
  }

  const declOptMap = new Map(conv.declaredOptions.map((o) => [o.key, o]));
  for (const [k, v] of Object.entries(requestedOptions)) {
    const decl = declOptMap.get(k);
    if (!decl) continue;
    if (decl.type === 'enum') {
      const choice = decl.values?.find((c) => c.value === v);
      if (!choice) {
        const code = k === 'model' ? 'MODEL_NOT_OFFERED' : k === 'effort' ? 'EFFORT_NOT_OFFERED' : 'PROFILE_INVALID_VALUE';
        throw refuse(422, code, `'${k}' value '${String(v)}' is not offered by the Connector`, 'requester', '7', 'unoffered values are not requestable');
      }
      if (!areAvailabilityClausesMet(choice.availableWhen, availContext)) {
        throw refuse(422, 'SETTING_NOT_AVAILABLE', `Option '${k}=${String(v)}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
      }
    }
    if (!areAvailabilityClausesMet(decl.availableWhen, availContext)) {
      throw refuse(422, 'SETTING_NOT_AVAILABLE', `Option '${k}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
    }
  }

  const unitDeclMap = new Map(conv.declaredUnitInputs.map((d) => [d.key, d]));
  for (const [k, v] of Object.entries(requestedUnitInputs)) {
    const decl = unitDeclMap.get(k);
    if (!decl) continue;
      if (!areAvailabilityClausesMet(decl.availableWhen, availContext)) {
        throw refuse(422, 'SETTING_NOT_AVAILABLE', `Unit input '${k}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
      }
      if (decl.type === 'enum') {
        const choice = (decl.values as Array<{ value: string; availableWhen?: any }> | undefined)?.find((c) => c.value === v);
        if (!choice) {
          const code = k === 'model' ? 'MODEL_NOT_OFFERED' : k === 'effort' ? 'EFFORT_NOT_OFFERED' : 'PROFILE_INVALID_VALUE';
          throw refuse(422, code, `Unit input '${k}' value '${String(v)}' is not offered`, 'requester', '7', 'unoffered values are not requestable');
        }
        if (!areAvailabilityClausesMet(choice.availableWhen, availContext)) {
          throw refuse(422, 'SETTING_NOT_AVAILABLE', `Unit input '${k}=${String(v)}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
        }
      }
  }

  if (requestedParameters) {
    for (const [optKey, paramVals] of Object.entries(requestedParameters)) {
      const optDecl = declOptMap.get(optKey) as (DescriptorParameter & { parameters?: DescriptorParameter[] }) | undefined;
      const pMap = new Map(((optDecl?.parameters ?? []) as Array<DescriptorParameter & { availableWhen?: any; values?: any[] }>).map((p) => [p.key, p]));
      const mergedParamCtx = { ...availContext, ...(candidateParameters?.[optKey] ?? {}), ...paramVals };
      for (const [pk, pv] of Object.entries(paramVals)) {
        const pDecl = pMap.get(pk);
        if (!pDecl) continue;
        if (!areAvailabilityClausesMet(pDecl.availableWhen, mergedParamCtx)) {
          throw refuse(422, 'SETTING_NOT_AVAILABLE', `Parameter '${optKey}.${pk}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
        }
        if (pDecl.type === 'enum') {
          const choice = (pDecl.values as Array<{ value: string; availableWhen?: any }> | undefined)?.find((c: any) => c.value === pv);
          if (!choice) {
            throw refuse(422, 'PROFILE_INVALID_VALUE', `Parameter '${optKey}.${pk}' value '${String(pv)}' is not offered`, 'requester', '7', 'unoffered values are not requestable');
          }
          if (!areAvailabilityClausesMet(choice.availableWhen, mergedParamCtx)) {
            throw refuse(422, 'SETTING_NOT_AVAILABLE', `Parameter '${optKey}.${pk}=${String(pv)}' is not available under the selected settings`, 'requester', '7', 'unavailable settings are not requestable');
          }
        }
      }
    }
  }
}

/**
 * §18 row 20: When a `task.execution_settings` request names an `executionWarrantId`,
 * ONLY a decider who may pick that Warrant (§8.3) can decide it — never a wider set.
 */
export async function taskExecutionWarrantDeciderRefusal(
  q: Queryable,
  viewer: { principalId: string; isRoot: boolean; administratorOk?: boolean; authMethod?: string | null },
  approvalId: string,
): Promise<{ status: number; code: string; message: string; rule: string } | null> {
  const appRes = await q.query('SELECT change_spec FROM approvals WHERE id = $1::uuid', [approvalId]);
  const spec = parseJsonObj<Record<string, any>>(appRes.rows[0]?.change_spec, {});
  const warrantId = spec?.requested?.executionWarrantId;
  if (typeof warrantId !== 'string' || !warrantId.trim()) return null;

  const rule = "A task.execution_settings request naming executionWarrantId is decided only by someone who may also pick that Warrant (§8.3, §18 row 20).";
  const wRes = await q.query(
    `SELECT w.id::text AS id, w.holder_principal_id::text AS holder_principal_id,
            w.ceiling_profile_version_id::text AS ceiling_profile_version_id,
            apv.profile_id::text AS profile_id,
            ap.published_version_id::text AS published_version_id
       FROM warrants w
       LEFT JOIN access_profile_versions apv ON apv.id = w.ceiling_profile_version_id
       LEFT JOIN access_profiles ap ON ap.id = apv.profile_id
      WHERE w.id = $1::uuid`,
    [warrantId.trim().toLowerCase()],
  );
  const warrant = wRes.rows[0];
  if (!warrant) {
    return { status: 403, code: APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR, message: 'the requested Warrant no longer resolves', rule };
  }

  const holderId = String(warrant.holder_principal_id);
  const concealed = await credentialLifecycleService.holderConcealedFrom(
    { principalId: viewer.principalId, isRoot: Boolean(viewer.isRoot) },
    holderId,
  );
  if (concealed) {
    return {
      status: 403,
      code: APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR,
      message: 'only someone who may pick the requested Warrant (§8.3) may decide a task.execution_settings request naming executionWarrantId',
      rule,
    };
  }

  if (!viewer.isRoot) {
    const ceilingRes = await q.query(
      `SELECT r.resource_type, r.selector_form, r.selector_ids, r.verbs
         FROM access_profile_rules r
        WHERE r.version_id = $1::uuid`,
      [warrant.published_version_id ?? warrant.ceiling_profile_version_id],
    );
    const ceilingRules = ceilingRes.rows.map((r: any) => ({
      resourceType: String(r.resource_type) as any,
      selectorForm: String(r.selector_form) as any,
      selectorIds: Array.isArray(r.selector_ids) ? r.selector_ids.map(String) : [],
      verbs: Array.isArray(r.verbs) ? r.verbs.map(String) as any : [],
    }));
    const sources = sourcesFromEffectiveAccess(await accessProfileService.effectiveAccess(viewer.principalId, q as any));
    const check = rulesCovered(sources, ceilingRules);
    if (!check.covered) {
      return {
        status: 403,
        code: 'DECIDER_CEILING_EXCEEDED',
        message: 'this Warrant exceeds your effective authority, so you cannot pick or approve it (§8.3 R3)',
        rule,
      };
    }
  }
  return null;
}

export async function taskExecutionSettingsStaleReason(
  client: PoolClient,
  row: { target_id?: unknown },
  spec: Record<string, any>,
): Promise<string | null> {
  const taskId = row.target_id ? String(row.target_id).toLowerCase() : null;
  if (!taskId) return 'the Task id is missing';
  const before = (spec.before ?? {}) as Record<string, any>;
  const role = before.role as TaskProfileRole | undefined;
  if (!role || !VALID_ROLES.includes(role)) return 'the target role is invalid';

  // Lock the Task row inside the decide transaction before comparing snapshot.
  await client.query('SELECT id FROM tasks WHERE id = $1::uuid FOR UPDATE', [taskId]);
  const live = await readRoleExecutionSnapshot(client, taskId, role);
  if (!live) return 'the Task no longer exists';
  if (live.taskStatus === 'completed' || live.taskStatus === 'archived') {
    return `the Task is ${live.taskStatus}`;
  }
  if (live.serviceId !== (before.serviceId ?? null) || live.descriptorVersion !== (before.descriptorVersion ?? null)) {
    return 'the role Connector or pinned version changed';
  }
  if ((live.connectorCurrentDescriptorVersion ?? null) !== (before.connectorCurrentDescriptorVersion ?? null)) {
    return 'the Connector descriptor was re-pinned';
  }
  if (
    live.unitRef !== (before.unitRef ?? null)
    || stableJson(live.unitInputs) !== stableJson(before.unitInputs ?? {})
    || stableJson(live.options) !== stableJson(before.options ?? {})
    || stableJson(live.parameters) !== stableJson(before.parameters ?? null)
    || live.model !== (before.model ?? null)
    || live.effort !== (before.effort ?? null)
    || live.personalityId !== (before.personalityId ?? null)
    || live.executionWarrantId !== (before.executionWarrantId ?? null)
  ) {
    return "the role's execution settings changed";
  }
  if (stableJson(live.ownerIds) !== stableJson(before.ownerIds ?? [])) {
    return 'the Task or Project owner changed';
  }
  return null;
}

export function registerTaskExecutionChangeTargets(): void {
  defineChangeTarget({
    type: TASK_EXECUTION_SETTINGS_TARGET,
    family: 'task',
    actIds: ['T16'],
    filerTier: 'user',
    decider: {
      tier: 'owner',
      admitsOwnerTier: true,
      personOwnerOnly: false,
      objectAction: 'write',
      requiredScopes: ['tasks:write'],
      rule: "The Task's owner, a Project owner, or root or an administrator, on a stored dashboard login session with step-up (never over MCP); if executionWarrantId is named, only someone who may also pick that Warrant.",
    },
    storedSession: true,
    objectType: 'task',
    fields: [...TASK_EXECUTION_SETTINGS_FIELDS],
    narrowableFields: [],
    selfDecision: { mode: 'account_owner_or_admin', caseC: 'none' },
    slice: 'X5',
    built: true,
    summary: (spec) => `Update execution settings for ${String(spec?.requested?.role ?? 'role')} on Task`,
    resolve: async ({ input, change, ctx }) => {
      const taskId = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId)
        ? lower(input.targetId)
        : null;
      const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the Task resolves to no row', 'target', '4.2', 'the Task exists and is readable by the filer');
      if (!taskId || !(await authorizationRepository.authorizedIds(ctx.filer, 'task', [taskId], 'read')).has(taskId)) {
        throw absent();
      }

      const unknownKeys = Object.keys(change).filter((k) => !(TASK_EXECUTION_SETTINGS_FIELDS as readonly string[]).includes(k)).sort();
      if (unknownKeys.length > 0) {
        throw refuse(422, 'UNKNOWN_FIELD', `unknown field on task.execution_settings: ${unknownKeys.join(', ')}`, 'requester', '3', 'only supported execution settings fields are accepted', { fields: unknownKeys });
      }

      const roleRaw = change.role;
      if (typeof roleRaw !== 'string' || !(VALID_ROLES as readonly string[]).includes(roleRaw)) {
        throw refuse(422, 'INVALID_TASK_EXECUTION_ROLE', "role must be 'implementer', 'shepherd', or 'verifier'", 'requester', '7', 'a task.execution_settings request names a valid Task role');
      }
      const role = roleRaw as TaskProfileRole;

      const hasSetting = SETTING_CHANGE_KEYS.some((k) => k in change);
      if (!hasSetting) {
        throw refuse(422, 'INVALID_EXECUTION_SETTINGS', 'task.execution_settings must name at least one execution setting to change', 'requester', '7', 'a request changes at least one setting');
      }

      const before = await readRoleExecutionSnapshot(pool, taskId, role);
      if (!before) throw absent();
      if (before.taskStatus === 'completed' || before.taskStatus === 'archived') {
        throw refuse(409, 'TASK_TERMINAL', `a ${before.taskStatus} Task cannot change execution settings`, 'target', '7', 'the Task must be live');
      }

      const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(change, key) && change[key] !== undefined;
      const requested: Record<string, unknown> = { role };

      let parsedModel: string | null | undefined;
      if (has('model')) {
        try {
          parsedModel = normalizeModelValue(change.model, 'model');
        } catch (e: any) {
          throw refuse(e?.status ?? 422, e?.code ?? 'INVALID_MODEL_VALUE', e?.message ?? 'invalid model', 'requester', '7', 'model must be string or null');
        }
        requested.model = parsedModel;
      }

      let parsedEffort: string | null | undefined;
      if (has('effort')) {
        try {
          parsedEffort = normalizeReasoningEffort(change.effort, 'effort');
        } catch (e: any) {
          throw refuse(e?.status ?? 422, e?.code ?? 'INVALID_EFFORT_VALUE', e?.message ?? 'invalid effort', 'requester', '7', 'effort must be a valid effort level or null');
        }
        requested.effort = parsedEffort;
      }

      if (has('personalityId')) {
        if (change.personalityId === null || change.personalityId === '') {
          requested.personalityId = null;
        } else if (typeof change.personalityId !== 'string' || !UUID_PATTERN.test(change.personalityId)) {
          throw refuse(422, 'INVALID_PERSONALITY_ID', 'personalityId must be a valid UUID or null', 'requester', '7', 'personalityId is a UUID or null');
        } else {
          const pFound = await pool.query('SELECT id FROM personalities WHERE id = $1::uuid', [change.personalityId]);
          if (pFound.rows.length === 0) {
            throw refuse(422, 'PERSONALITY_NOT_FOUND', 'personalityId resolves to no personality', 'requester', '7', 'personality must exist');
          }
          requested.personalityId = lower(change.personalityId);
        }
      }

      let targetServiceId: string | null = before.effectiveServiceId;
      let targetDescriptorVersion: number | null = before.effectiveDescriptorVersion;
      let explicitConnectorChange = false;

      if (has('serviceId')) {
        if (change.serviceId === null || change.serviceId === '') {
          targetServiceId = null;
          targetDescriptorVersion = null;
          requested.serviceId = null;
          requested.descriptorVersion = null;
          explicitConnectorChange = before.serviceId !== null;
        } else if (typeof change.serviceId !== 'string' || !UUID_PATTERN.test(change.serviceId)) {
          throw refuse(422, 'PROFILE_INVALID', 'serviceId must be a valid Service UUID or null', 'requester', '7', 'serviceId names a registered Service');
        } else {
          const canRead = await canReadConnectorServiceIfEnforced(pool, ctx.filer, change.serviceId);
          if (!canRead) {
            throw refuse(404, 'SERVICE_NOT_FOUND', 'serviceId resolves to no readable Service', 'target', '4.2', 'service must be readable');
          }
          let svc;
          try {
            svc = await serviceRegistry.getByIdOrSlug(change.serviceId);
          } catch {
            throw refuse(422, 'PROFILE_SERVICE_NOT_FOUND', 'serviceId names no registered Service', 'target', '7', 'service must exist');
          }
          if (svc.status !== 'published') {
            throw refuse(422, 'CONNECTOR_UNAVAILABLE', `Connector '${svc.id}' is not published`, 'target', '7', 'Connector must be published');
          }
          const ev = await connectorSelectabilityService.evaluateNaming(pool, {
            targetType: 'task',
            targetId: taskId,
            role,
            serviceId: svc.id,
            actor: ctx.filer,
          });
          if (ev.isConnector && ev.outcome === 'needs_approval') {
            throw refuse(403, 'CONNECTOR_NOT_SELECTABLE',
              `Connector '${svc.id}' requires owner selection approval via task.connector_selection`,
              'requester', '3(c)', 'on_approval Connectors are requested via task.connector_selection');
          }
          targetServiceId = svc.id;
          explicitConnectorChange = targetServiceId !== before.effectiveServiceId;
          if (has('descriptorVersion') && change.descriptorVersion !== null) {
            if (typeof change.descriptorVersion !== 'number' || !Number.isInteger(change.descriptorVersion) || change.descriptorVersion < 1) {
              throw refuse(422, 'PROFILE_INVALID_VALUE', 'descriptorVersion must be a positive integer', 'requester', '7', 'descriptorVersion is a positive integer');
            }
            targetDescriptorVersion = change.descriptorVersion;
          } else {
            const verRes = await pool.query('SELECT current_descriptor_version FROM services WHERE id = $1::uuid', [svc.id]);
            targetDescriptorVersion = verRes.rows[0]?.current_descriptor_version ? Number(verRes.rows[0].current_descriptor_version) : svc.currentDescriptorVersion ?? null;
          }
          requested.serviceId = targetServiceId;
          requested.descriptorVersion = targetDescriptorVersion;
        }
      } else if (has('descriptorVersion')) {
        if (!targetServiceId) {
          throw refuse(422, 'PROFILE_INVALID', 'descriptorVersion requires an assigned Connector serviceId', 'requester', '7', 'descriptorVersion applies to a Connector');
        }
        if (typeof change.descriptorVersion !== 'number' || !Number.isInteger(change.descriptorVersion) || change.descriptorVersion < 1) {
          throw refuse(422, 'PROFILE_INVALID_VALUE', 'descriptorVersion must be a positive integer', 'requester', '7', 'descriptorVersion is a positive integer');
        }
        targetDescriptorVersion = change.descriptorVersion;
        requested.descriptorVersion = targetDescriptorVersion;
      }

      const descriptor = targetServiceId
        ? await loadConnectorPinnedDescriptor(pool, targetServiceId, targetDescriptorVersion)
        : null;
      if (targetServiceId && !descriptor) {
        throw refuse(422, 'DESCRIPTOR_VERSION_NOT_FOUND', `Pinned descriptor version ${String(targetDescriptorVersion)} does not exist on Connector ${targetServiceId}`, 'requester', '7', 'descriptor version must exist');
      }

      let targetUnitRef: string | null = explicitConnectorChange ? null : before.unitRef;
      if (has('unitRef')) {
        if (change.unitRef === null || change.unitRef === '') {
          targetUnitRef = null;
          requested.unitRef = null;
        } else if (typeof change.unitRef !== 'string' || !UNIT_REF_PATTERN.test(change.unitRef)) {
          throw refuse(422, 'INVALID_UNIT_REF', 'unitRef must match ^[a-z0-9][a-z0-9._:-]{0,127}$', 'requester', '7', 'unitRef must be valid');
        } else if (!targetServiceId || !descriptor) {
          throw refuse(422, 'INVALID_UNIT_REF', 'unitRef requires an assigned Connector serviceId', 'requester', '7', 'unitRef belongs to a Connector');
        } else {
          targetUnitRef = change.unitRef;
          requested.unitRef = targetUnitRef;
        }
      }

      let requestedUnitInputs: Record<string, string | number | boolean> = {};
      if (has('unitInputs')) {
        if (change.unitInputs === null) {
          requested.unitInputs = {};
        } else {
          if (role !== 'implementer') {
            throw refuse(
              422,
              'UNIT_INPUTS_IMPLEMENTER_ONLY',
              `unitInputs on task.execution_settings applies only to role 'implementer' (set ${role} unitInputs directly on the Task role profile)`,
              'requester',
              '7',
              'task.execution_settings unitInputs applies to implementer',
            );
          }
          if (!targetServiceId || !descriptor || !targetUnitRef) {
            throw refuse(422, 'INVALID_UNIT_REF', 'unitInputs requires both a Connector and unitRef', 'requester', '7', 'unitInputs binds to a unit');
          }
          const unit = (descriptor.units ?? []).find((u) => u.unitRef === targetUnitRef);
          if (!unit) {
            throw refuse(422, 'INVALID_UNIT_REF', `unitRef '${targetUnitRef}' is not declared by this Connector descriptor`, 'requester', '7', 'unit must exist');
          }
          requestedUnitInputs = validateStrictUnitInputs(unit.inputs ?? [], change.unitInputs, 'unitInputs');
          requested.unitInputs = requestedUnitInputs;
        }
      }

      let requestedOptions: Record<string, string | number | boolean> = {};
      if (has('options')) {
        if (change.options === null) {
          requested.options = {};
        } else {
          if (!targetServiceId || !descriptor || targetDescriptorVersion === null) {
            throw refuse(422, 'PROFILE_INVALID', 'options requires an assigned Connector and pinned descriptor version', 'requester', '7', 'options belong to a Connector');
          }
          try {
            const norm = normalizeConnectorProfileOptions(
              { options: change.options, ...(targetUnitRef ? { unitRef: targetUnitRef } : {}) },
              targetServiceId,
              targetDescriptorVersion,
              descriptor,
              { role, requireRequiredInputs: false, executionChoicesEnforced: await readExecutionChoicesEnforced(pool) },
            );
            requestedOptions = norm.options;
          } catch (e: any) {
            if (e instanceof ProfileValidationError) {
              throw refuse(e.status, e.code, e.message, 'requester', '7', 'options must be offered by the Connector');
            }
            throw e;
          }
          requested.options = requestedOptions;
        }
      }

      let requestedParameters: Record<string, Record<string, string | number | boolean>> | null = null;
      if (has('parameters')) {
        if (change.parameters === null) {
          requested.parameters = null;
        } else {
          if (!targetServiceId || !descriptor || targetDescriptorVersion === null) {
            throw refuse(422, 'PROFILE_INVALID', 'parameters requires an assigned Connector and pinned descriptor version', 'requester', '7', 'parameters belong to a Connector');
          }
          const baseOptsForParams = has('options') ? requestedOptions : (explicitConnectorChange ? {} : before.options);
          try {
            const norm = normalizeConnectorProfileOptions(
              { options: baseOptsForParams, parameters: change.parameters, ...(targetUnitRef ? { unitRef: targetUnitRef } : {}) },
              targetServiceId,
              targetDescriptorVersion,
              descriptor,
              { role, requireRequiredInputs: false, executionChoicesEnforced: await readExecutionChoicesEnforced(pool) },
            );
            requestedParameters = norm.parameters ?? null;
          } catch (e: any) {
            if (e instanceof ProfileValidationError) {
              throw refuse(e.status, e.code, e.message, 'requester', '7', 'parameters must be offered by the Connector');
            }
            throw e;
          }
          requested.parameters = requestedParameters;
        }
      }

      if (descriptor) {
        const candidateOptions = has('options') ? requestedOptions : (explicitConnectorChange ? {} : before.options);
        const candidateUnitInputs = has('unitInputs') ? requestedUnitInputs : (explicitConnectorChange ? {} : before.unitInputs);
        const candidateParameters = has('parameters') ? requestedParameters : (explicitConnectorChange ? null : before.parameters);

        // Enforce §18 row 8 block/run field conflict rules before filing.
        const copyRes = resolveBlockAndRunFieldCopy({
          role: role as ExecutionPolicyRole,
          descriptor,
          unitRef: targetUnitRef,
          heldRunModel: before.model,
          heldRunEffort: before.effort,
          heldBlockOptions: before.options,
          writtenBlockOptions: candidateOptions,
          hasBlockOptionsInWrite: has('options'),
          writtenRunModel: parsedModel,
          hasRunModelInWrite: has('model'),
          writtenRunEffort: parsedEffort,
          hasRunEffortInWrite: has('effort'),
        });
        for (const audit of copyRes.wouldRefuseAudits) {
          if (audit.code === 'PROFILE_MODEL_CONFLICT' || audit.code === 'PROFILE_EFFORT_CONFLICT') {
            throw refuse(422, audit.code, `Requested ${audit.field} conflicts between block options and run field`, 'requester', '7', 'block and run values must agree');
          }
        }

        assertConnectorChoicesOfferedAndAvailable({
          role,
          descriptor,
          unitRef: targetUnitRef,
          candidateOptions,
          candidateUnitInputs,
          candidateParameters,
          requestedOptions,
          requestedUnitInputs,
          requestedParameters,
          requestedModel: parsedModel,
          requestedEffort: parsedEffort,
        });
      }

      if (has('executionWarrantId')) {
        if (change.executionWarrantId === null || change.executionWarrantId === '') {
          requested.executionWarrantId = null;
        } else {
          if (role !== 'implementer') {
            throw refuse(
              422,
              'INVALID_WARRANT_ID',
              `executionWarrantId applies only to role 'implementer' (set ${role} Warrant directly on the Task role profile or PATCH /tasks/:id/roles)`,
              'requester',
              '8.3',
              'warrant attachment on task.execution_settings is implementer-only',
            );
          }
          if (typeof change.executionWarrantId !== 'string' || !UUID_PATTERN.test(change.executionWarrantId)) {
            throw refuse(422, 'INVALID_WARRANT_ID', 'executionWarrantId must be a Warrant UUID or null', 'requester', '8.3', 'warrantId must be a UUID');
          }
          if (!targetServiceId) {
            throw refuse(422, 'WARRANT_WITHOUT_ASSIGNMENT', 'executionWarrantId requires an assigned execution Connector', 'requester', '8.3', 'a Warrant rides an execution Connector assignment');
          }
          const wId = lower(change.executionWarrantId);
          const wRes = await pool.query(
            `SELECT w.id::text AS id, w.status, w.expires_at, w.holder_principal_id::text AS holder_principal_id,
                    ap.published_version_id::text AS published_version_id,
                    s.principal_id::text AS connector_principal_id
               FROM warrants w
               LEFT JOIN access_profile_versions apv ON apv.id = w.ceiling_profile_version_id
               LEFT JOIN access_profiles ap ON ap.id = apv.profile_id
               LEFT JOIN services s ON s.id = $2::uuid
              WHERE w.id = $1::uuid`,
            [wId, targetServiceId],
          );
          const warrant = wRes.rows[0];
          const filerPrincipalRes = await pool.query('SELECT kind, legacy_identity FROM principals WHERE id = $1::uuid', [ctx.filer.principalId]);
          const filerP = filerPrincipalRes.rows[0];
          const visible = warrant
            ? await credentialLifecycleService.warrantVisibleToCaller(
                {
                  principalId: ctx.filer.principalId,
                  principalKind: filerP?.kind ? String(filerP.kind) : null,
                  legacyIdentity: Boolean(filerP?.legacy_identity),
                  authMethod: isStoredLoginSessionKind(ctx.filer.scopes?.includes('root') ? 'session' : undefined) ? 'session' : (ctx.tier !== 'user' ? 'session' : undefined),
                  isRoot: ctx.tier === 'root',
                },
                warrant.holder_principal_id,
              )
            : false;
          // Note: also allow holders in the filer's own subtree (e.g. a bearer Connector/Agent under the same Account).
          const holderInFilerAccount = warrant && (lower(String(warrant.holder_principal_id)) === lower(ctx.accountId) || await credentialLifecycleService.isDescendant(ctx.accountId, String(warrant.holder_principal_id)));
          if (!warrant || (!visible && !holderInFilerAccount && ctx.tier === 'user')) {
            throw refuse(404, 'WARRANT_NOT_FOUND', 'No such warrant', 'target', '4.2', 'warrant must exist and be visible');
          }
          if (String(warrant.status) !== 'active' || (warrant.expires_at && new Date(warrant.expires_at).getTime() <= Date.now())) {
            throw refuse(409, 'WARRANT_NOT_LIVE', `the warrant is ${warrant.status} and cannot carry an assignment`, 'target', '8.3', 'warrant must be live');
          }
          const connPrincipalId = warrant.connector_principal_id ? String(warrant.connector_principal_id) : null;
          const chainIds = connPrincipalId ? (await delegationService.resolveChain(connPrincipalId)).links.map((l) => l.principalId) : [];
          if (!chainIds.includes(String(warrant.holder_principal_id))) {
            throw refuse(409, 'WARRANT_HOLDER_MISMATCH', 'the warrant is held by a principal outside the Connector chain', 'target', '8.3', 'warrant holder must cover Connector');
          }
          const contained = await pool.query(
            `SELECT 1 FROM warrant_anchors wa
              WHERE wa.warrant_id = $1::uuid AND (
                (wa.anchor_type = 'task' AND wa.anchor_id = $2::uuid)
                OR (wa.anchor_type = 'phase' AND wa.anchor_id IN (SELECT phase_id FROM tasks WHERE id = $2::uuid AND phase_id IS NOT NULL))
                OR (wa.anchor_type = 'project' AND wa.anchor_id IN (SELECT project_id FROM tasks WHERE id = $2::uuid AND project_id IS NOT NULL))
              ) LIMIT 1`,
            [wId, taskId],
          );
          if (contained.rows.length === 0) {
            throw refuse(409, 'WARRANT_DOES_NOT_CONTAIN_TASK', 'the warrant anchor union does not contain this Task', 'target', '8.3', 'warrant must contain the Task');
          }
          if (!warrant.published_version_id) {
            throw refuse(409, 'CEILING_NOT_MATERIALIZABLE', 'the warrant ceiling profile has no published version', 'target', '8.3', 'warrant ceiling must be published');
          }
          requested.executionWarrantId = wId;
        }
      }

      if (has('reason') && typeof change.reason === 'string' && change.reason.trim()) {
        requested.reason = change.reason.trim().slice(0, 1000);
      }

      const objects = [{ objectId: `task:${taskId}`, ownerIds: before.ownerIds }];
      await ctx.standing({ objects });

      return {
        targetType: TASK_EXECUTION_SETTINGS_TARGET,
        targetId: taskId,
        targetObjects: null,
        grantee: null,
        before,
        requested,
        objects,
        scope: { projectIds: before.projectId ? [before.projectId] : [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `execution settings (${role}) for task ${taskId}`,
      };
    },
    stale: async (client, row, spec) => taskExecutionSettingsStaleReason(client, row, spec),
    apply: async (client, row, approved, input, actor) => {
      const taskId = String(row.target_id).toLowerCase();
      const spec = parseJsonObj<Record<string, any>>(row.change_spec, {});
      const before = (spec.before ?? {}) as RoleExecutionSnapshot;
      const role = String(approved.role ?? before.role) as TaskProfileRole;
      const req = input.deciderRequest;

      // Re-verify §18 row 20 Warrant decider inside the decide transaction as well.
      if (typeof approved.executionWarrantId === 'string' && approved.executionWarrantId) {
        const wRefusal = await taskExecutionWarrantDeciderRefusal(
          client,
          {
            principalId: input.deciderPrincipalId,
            isRoot: Boolean(req?.scopes?.includes('root') || input.viewer?.isRoot),
            administratorOk: Boolean(input.viewer?.administratorOk),
            authMethod: req?.authMethod ?? input.viewer?.authMethod ?? null,
          },
          String(row.id),
        );
        if (wRefusal) {
          throw refuse(wRefusal.status, wRefusal.code, wRefusal.message, 'decider', '8.3', wRefusal.rule);
        }
      }

      const { taskManagerDB } = require('./TaskManagerDB') as typeof import('./TaskManagerDB');
      const taskActor = {
        principalId: req.principalId,
        handle: req.handle,
        authMethod: req.authMethod as AuditAuthMethod,
        credentialId: req.credentialId,
        sessionId: req.sessionId,
        authorization: req.authorization,
      };
      const feedActor = { principalId: req.principalId, handle: actor.handle };
      const transaction = { client, actor: taskActor, source: 'ordinary', afterCommit: () => undefined } as any;

      const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(approved, k);
      const updates: Record<string, unknown> = {};

      if (role === 'implementer') {
        const clearsConnector = has('serviceId') && approved.serviceId === null;
        if (clearsConnector) {
          updates.executionProfile = null;
          updates.executionServiceId = null;
          updates.executionDescriptorVersion = null;
          updates.executionWarrantId = null;
        } else if (
          has('serviceId') || has('descriptorVersion') || has('unitRef')
          || has('unitInputs') || has('options') || has('parameters')
        ) {
          const targetServiceId = has('serviceId') ? String(approved.serviceId) : before.effectiveServiceId;
          const targetDescVer = has('descriptorVersion')
            ? Number(approved.descriptorVersion)
            : before.effectiveDescriptorVersion;
          const explicitConnectorChange = Boolean(has('serviceId') && targetServiceId !== before.effectiveServiceId);
          const mergedUnitRef = has('unitRef')
            ? (approved.unitRef ? String(approved.unitRef) : undefined)
            : (explicitConnectorChange ? undefined : (before.unitRef ?? undefined));
          const mergedUnitInputs = has('unitInputs')
            ? (approved.unitInputs as Record<string, string | number | boolean>)
            : (explicitConnectorChange ? {} : (before.unitInputs ?? {}));
          const mergedOptions = has('options')
            ? (approved.options as Record<string, string | number | boolean>)
            : (explicitConnectorChange ? {} : (before.options ?? {}));
          const mergedParameters = has('parameters')
            ? (approved.parameters as Record<string, Record<string, string | number | boolean>> | null)
            : (explicitConnectorChange ? null : (before.parameters ?? null));
          const ep: ConnectorExecutionProfile = {
            serviceId: String(targetServiceId),
            descriptorVersion: Number(targetDescVer),
            ...(mergedUnitRef ? { unitRef: mergedUnitRef } : {}),
            ...(Object.keys(mergedUnitInputs).length > 0 ? { unitInputs: mergedUnitInputs } : {}),
            options: mergedOptions,
            ...(mergedParameters ? { parameters: mergedParameters } : {}),
          };
          recordExecutionProfilePresence(ep, {
            ...(has('unitRef') ? { unitRef: mergedUnitRef ?? null } : {}),
            ...(has('options') ? { options: mergedOptions } : {}),
            ...(has('parameters') ? { parameters: mergedParameters } : {}),
          });
          updates.executionProfile = ep;
          updates.executionServiceId = ep.serviceId;
          updates.executionDescriptorVersion = ep.descriptorVersion;
        }
        if (has('model')) updates.model = approved.model ?? null;
        if (has('effort')) updates.thinking = approved.effort ?? null;
        if (has('personalityId')) updates.personalityId = approved.personalityId ?? null;
        if (has('executionWarrantId')) updates.executionWarrantId = approved.executionWarrantId ?? null;
      } else {
        const rpPatch: Record<string, unknown> = {};
        if (has('serviceId')) {
          rpPatch.serviceId = approved.serviceId ?? null;
        } else if ((has('unitRef') || has('options') || has('parameters')) && before.effectiveServiceId) {
          rpPatch.serviceId = before.effectiveServiceId;
          if (before.effectiveDescriptorVersion !== null && before.effectiveDescriptorVersion !== undefined) {
            rpPatch.descriptorVersion = before.effectiveDescriptorVersion;
          }
        }
        if (has('descriptorVersion')) rpPatch.descriptorVersion = approved.descriptorVersion ?? null;
        if (has('unitRef')) rpPatch.unitRef = approved.unitRef ?? null;
        if (has('options')) rpPatch.options = approved.options ?? {};
        if (has('parameters')) rpPatch.parameters = approved.parameters ?? null;
        if (has('model')) rpPatch.model = approved.model ?? null;
        if (has('effort')) rpPatch.effort = approved.effort ?? null;
        if (has('personalityId')) rpPatch.personalityId = approved.personalityId ?? null;
        updates.roleProfiles = { [role]: rpPatch };
      }

      // E1286: run human writer with decider as actor AND namer.
      try {
        await taskManagerDB.updateTask(
          taskId,
          updates as any,
          taskActor,
          undefined,
          transaction,
          undefined,
          undefined,
          feedActor,
          taskActor,
          undefined,
          { namedByPrincipalId: req.principalId },
        );
      } catch (e: any) {
        if (e instanceof ApprovalError) throw e;
        if (e && typeof e === 'object' && typeof e.status === 'number' && typeof e.code === 'string') {
          throw refuse(e.status, e.code, String(e.message ?? e.code), 'target', '7', String(e.message ?? e.code));
        }
        throw e;
      }

      const afterSnap = await readRoleExecutionSnapshot(client, taskId, role);
      const after: Record<string, unknown> = afterSnap
        ? {
            role,
            serviceId: afterSnap.serviceId,
            descriptorVersion: afterSnap.descriptorVersion,
            unitRef: afterSnap.unitRef,
            unitInputs: afterSnap.unitInputs,
            options: afterSnap.options,
            parameters: afterSnap.parameters,
            model: afterSnap.model,
            effort: afterSnap.effort,
            personalityId: afterSnap.personalityId,
            executionWarrantId: afterSnap.executionWarrantId,
          }
        : { ...approved };

      return {
        after,
        effect: {
          taskId,
          role,
          deciderAsNamer: req.principalId,
          ...(input.selfApproved ? { selfApproved: true, selfCases: input.selfCases ?? [] } : {}),
        },
        revertAt: null,
      };
    },
  });
}

registerTaskExecutionChangeTargets();
