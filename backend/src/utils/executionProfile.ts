/**
 * Connector-first execution-profile validation (RH-P2.2, task a44b9b06;
 * vocabulary D-15, strategy §2.1, RH-DESIGN.5 R5, design report 2e51b732).
 *
 * An execution profile names a Connector and carries ONLY options that
 * Connector declared in its pinned capability-descriptor version:
 *
 *   { serviceId, descriptorVersion, options: {key: scalar},
 *     parameters?: {optionKey: {paramKey: scalar}} }
 *
 * The board validates choices against the pinned version and never
 * interprets the values (§2.1). Retired pins fail closed (R5): validation
 * refuses a retired descriptor version by name, and re-pinning forces full
 * re-validation because validation always runs against the requested pin.
 *
 * LEGACY blobs (the retired mode/harness/accessProfile shape) are held,
 * reported and never dropped: isLegacyExecutionProfile() classifies stored
 * values so reads can surface them separately; nothing here rewrites them.
 */
import {
  serviceRegistry,
  ServiceRegistryError,
} from '../services/ServiceRegistry';
import {
  DescriptorOption,
  DescriptorParameter,
  DescriptorUnit,
  ServiceDescriptor,
  UNIT_REF_PATTERN,
  UnitRole,
  validateAndCascadeBlockWrite,
} from './serviceDescriptor';
import type { AuthorizationActor } from '../services/AuthorizationService';
import { canReadConnectorServiceIfEnforced } from '../services/ConnectorSelectabilityService';
import { toolRegistryService, ToolRegistryError } from '../services/ToolRegistryService';
import { assertAgentWorkerConnectorInvoke } from './executionOptionsPolicy';

export class ProfileValidationError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = 'ProfileValidationError';
  }
}

const err = (status: number, code: string, message: string, field?: string) =>
  new ProfileValidationError(status, code, message, field);

export interface ConnectorExecutionProfile {
  serviceId: string;
  descriptorVersion: number;
  unitRef?: string;
  unitInputs?: Record<string, string | number | boolean>;
  options: Record<string, string | number | boolean>;
  parameters?: Record<string, Record<string, string | number | boolean>>;
}

export interface ExecutionProfileInputPresence {
  hasOptions: boolean;
  hasParameters: boolean;
  hasUnitRef: boolean;
  hasUnitInputs: boolean;
}

const profilePresenceMap = new WeakMap<object, ExecutionProfileInputPresence>();

export function recordExecutionProfilePresence(
  profile: ConnectorExecutionProfile,
  rawInput: unknown,
): void {
  if (!isPlainObject(rawInput)) return;
  profilePresenceMap.set(profile, {
    hasOptions: Object.prototype.hasOwnProperty.call(rawInput, 'options') && rawInput.options !== undefined,
    hasParameters: Object.prototype.hasOwnProperty.call(rawInput, 'parameters') && rawInput.parameters !== undefined,
    hasUnitRef: Object.prototype.hasOwnProperty.call(rawInput, 'unitRef') && rawInput.unitRef !== undefined,
    hasUnitInputs: Object.prototype.hasOwnProperty.call(rawInput, 'unitInputs') && rawInput.unitInputs !== undefined,
  });
}

export function getExecutionProfilePresence(profile: unknown): ExecutionProfileInputPresence | null {
  if (!profile || typeof profile !== 'object') return null;
  return profilePresenceMap.get(profile) ?? null;
}

/** The retired legacy shape — recognized so stored bytes surface honestly. */
export function isLegacyExecutionProfile(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.serviceId === 'string') return false;
  return ['mode', 'harness', 'accessProfile', 'requiredCapabilities', 'allowOverrideAtSpawn']
    .some((key) => key in obj);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean {
  return ['string', 'number', 'boolean'].includes(typeof value);
}

/**
 * Card ad038133 round 2 (B5, design C4): `executionChoicesEnforced` is the
 * owner's switch (execution_choices_settings, Q10a) as read from the database
 * by the CALLER, inside the caller's transaction (readExecutionChoicesEnforced).
 * It is a required parameter with no default on every function from here up
 * to validateConnectorProfile and normalizeConnectorProfileOptions, so a
 * caller that forgets it does not compile (census: executionChoicesSwitchCensus.test.ts).
 */
function validateScalarAgainst(
  declared: DescriptorParameter,
  value: unknown,
  field: string,
  executionChoicesEnforced: boolean,
): string | number | boolean {
  const t = declared.type;
  const ok =
    (t === 'boolean' && typeof value === 'boolean') ||
    (t === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
    ((t === 'string' || t === 'resourceSelector') && typeof value === 'string' && value.length <= 4096) ||
    (t === 'enum' && typeof value === 'string') ||
    (t === 'secretReference' && typeof value === 'string');
  if (!ok) {
    throw err(422, 'PROFILE_INVALID_VALUE', `'${declared.key}' must match its declared type '${t}'`, field);
  }
  if (t === 'enum' && !(declared.values ?? []).some((v) => v.value === value)) {
    const isConventionKey = declared.key === 'model' || declared.key === 'effort';
    if (isConventionKey && !executionChoicesEnforced) {
      // §9 warn-only mode: non-offered model/effort succeeds with a warning & audit row
      // (emitted downstream by resolveBlockAndRunFieldCopy); reads expose effective as empty (§4.2).
      return value as string;
    }
    const errCode = declared.key === 'model'
      ? 'MODEL_NOT_OFFERED'
      : declared.key === 'effort'
        ? 'EFFORT_NOT_OFFERED'
        : 'PROFILE_INVALID_VALUE';
    throw err(
      422,
      errCode,
      `'${declared.key}' must be one of the declared enum values: ${(declared.values ?? []).map((v) => v.value).join(', ')}`,
      field,
    );
  }
  if (t === 'secretReference' && !(declared.allowedReferences ?? []).includes(value as string)) {
    // R5: only connector-resolved reference NAMES are pinnable — never
    // free-form caller input, never secret bytes.
    throw err(
      422,
      'PROFILE_INVALID_SECRET_REFERENCE',
      `'${declared.key}' must be one of the connector's declared reference names`,
      field,
    );
  }
  return value as string | number | boolean;
}

function validateEntryMap(
  declaredList: DescriptorParameter[],
  raw: unknown,
  field: string,
  requiredCheck: boolean,
  executionChoicesEnforced: boolean,
): Record<string, string | number | boolean> {
  if (!isPlainObject(raw)) {
    throw err(422, 'PROFILE_INVALID_VALUE', `${field} must be an object of key: value entries`, field);
  }
  const declaredByKey = new Map(declaredList.map((d) => [d.key, d]));
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    // §18 row 8: an explicit null or empty value is 'absent' and never refused.
    if (value === null || value === undefined || value === '') {
      continue;
    }
    const declared = declaredByKey.get(key);
    if (!declared) {
      throw err(
        422,
        'PROFILE_UNDECLARED_KEY',
        `'${key}' is not declared by the pinned descriptor version — declared keys: ${[...declaredByKey.keys()].join(', ') || '(none)'}`,
        `${field}.${key}`,
      );
    }
    if (!isScalar(value)) {
      throw err(422, 'PROFILE_INVALID_VALUE', `'${key}' must be a scalar value`, `${field}.${key}`);
    }
    out[key] = validateScalarAgainst(declared, value, `${field}.${key}`, executionChoicesEnforced);
  }
  if (requiredCheck) {
    for (const declared of declaredList) {
      if (declared.required && !(declared.key in out)) {
        throw err(
          422,
          'PROFILE_MISSING_REQUIRED',
          `required '${declared.key}' is missing`,
          `${field}.${declared.key}`,
        );
      }
    }
  }
  return out;
}

/**
 * Validate a caller-supplied connector profile against the registry.
 * Returns the normalized profile (descriptorVersion resolved to the pin).
 * Throws ProfileValidationError with the exact field named (E-11).
 */
function validateUnitInputScalarAgainst(
  declared: DescriptorParameter,
  value: unknown,
  field: string,
): string | number | boolean {
  const t = declared.type;
  const ok =
    (t === 'boolean' && typeof value === 'boolean') ||
    (t === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
    ((t === 'string' || t === 'resourceSelector') && typeof value === 'string' && value.length <= 4096) ||
    (t === 'enum' && typeof value === 'string') ||
    (t === 'secretReference' && typeof value === 'string');
  if (!ok) {
    throw err(422, 'UNIT_INPUT_INVALID_VALUE', `'${declared.key}' must match its declared type '${t}'`, field);
  }
  if (t === 'enum' && !(declared.values ?? []).some((v) => v.value === value)) {
    throw err(
      422,
      'UNIT_INPUT_INVALID_VALUE',
      `'${declared.key}' must be one of the declared enum values: ${(declared.values ?? []).map((v) => v.value).join(', ')}`,
      field,
    );
  }
  if (t === 'secretReference' && !(declared.allowedReferences ?? []).includes(value as string)) {
    throw err(
      422,
      'PROFILE_INVALID_SECRET_REFERENCE',
      `'${declared.key}' must be one of the connector's declared reference names`,
      field,
    );
  }
  return value as string | number | boolean;
}

export function validateUnitRoleAndInputs(input: {
  role?: UnitRole;
  unitRef: string;
  rawUnitInputs?: unknown;
  descriptor: ServiceDescriptor;
  currentOptions?: Record<string, string | number | boolean | null | undefined>;
  currentUnitInputs?: Record<string, string | number | boolean | null | undefined>;
  fieldPrefix?: string;
  requireRequiredInputs?: boolean;
}): { unit: DescriptorUnit; unitInputs: Record<string, string | number | boolean>; clearedInputKeys: string[] } {
  const fieldPrefix = input.fieldPrefix ?? 'executionProfile';
  const targetRole: UnitRole = input.role ?? 'implementer';
  const units = input.descriptor.units ?? [];
  const unit = units.find((u) => u && u.unitRef === input.unitRef);
  if (!unit) {
    throw err(
      422,
      'UNIT_NOT_IN_DESCRIPTOR',
      `unitRef '${input.unitRef}' is not declared in descriptor`,
      `${fieldPrefix}.unitRef`,
    );
  }
  const declaredRoles: readonly UnitRole[] = Array.isArray(unit.roles) && unit.roles.length > 0
    ? unit.roles
    : ['implementer'];
  if (!declaredRoles.includes(targetRole)) {
    throw err(
      422,
      'UNIT_ROLE_NOT_ALLOWED',
      `unitRef '${input.unitRef}' is not marked for role '${targetRole}' (declared roles: ${declaredRoles.join(', ')})`,
      `${fieldPrefix}.unitRef`,
    );
  }

  const declaredInputs: DescriptorParameter[] = Array.isArray(unit.inputs) ? unit.inputs : [];
  const declaredByKey = new Map(declaredInputs.map((d) => [d.key, d]));
  const writtenValues: Record<string, string | number | boolean | null> = {};

  if (input.rawUnitInputs !== undefined && input.rawUnitInputs !== null) {
    if (!isPlainObject(input.rawUnitInputs)) {
      throw err(422, 'INVALID_UNIT_INPUTS', `${fieldPrefix}.unitInputs must be an object of key: value entries`, `${fieldPrefix}.unitInputs`);
    }
    for (const [key, value] of Object.entries(input.rawUnitInputs)) {
      const declared = declaredByKey.get(key);
      if (!declared) {
        throw err(
          422,
          'UNIT_INPUT_UNDECLARED',
          `'${key}' is not declared on unit '${input.unitRef}'`,
          `${fieldPrefix}.unitInputs.${key}`,
        );
      }
      if (value === null || value === undefined || value === '') {
        writtenValues[key] = null;
        continue;
      }
      if (!isScalar(value)) {
        throw err(422, 'UNIT_INPUT_INVALID_VALUE', `'${key}' must be a scalar value`, `${fieldPrefix}.unitInputs.${key}`);
      }
      // §6.4: No secret-pattern regex scan on text inputs.
      writtenValues[key] = validateUnitInputScalarAgainst(declared, value, `${fieldPrefix}.unitInputs.${key}`);
    }
  }

  const cascade = validateAndCascadeBlockWrite({
    params: declaredInputs,
    storedValues: input.currentUnitInputs ?? {},
    writtenValues,
    parentParams: input.descriptor.options ?? [],
    parentValues: input.currentOptions ?? {},
    checkRequired: input.requireRequiredInputs === false ? 'none' : 'all',
  });
  if (!cascade.ok) {
    if (cascade.code === 'SETTING_NOT_AVAILABLE') {
      throw err(422, 'UNIT_INPUT_NOT_AVAILABLE', cascade.message, `${fieldPrefix}.unitInputs.${cascade.setting}`);
    }
    throw err(422, 'UNIT_INPUT_REQUIRED', cascade.message, `${fieldPrefix}.unitInputs.${cascade.setting}`);
  }
  return { unit, unitInputs: cascade.values, clearedInputKeys: cascade.cleared };
}

export async function validateConnectorProfile(
  input: unknown,
  actor: AuthorizationActor | null | undefined,
  executionChoicesEnforced: boolean,
  validateOptions?: {
    enforceAgentWorkerInvoke?: boolean;
    role?: UnitRole;
    currentOptions?: Record<string, string | number | boolean | null | undefined>;
    currentUnitInputs?: Record<string, string | number | boolean | null | undefined>;
    requireRequiredInputs?: boolean;
  },
): Promise<ConnectorExecutionProfile> {
  if (!isPlainObject(input)) {
    throw err(422, 'PROFILE_INVALID', 'executionProfile must be an object', 'executionProfile');
  }
  const obj = input as Record<string, unknown>;
  const allowed = ['serviceId', 'descriptorVersion', 'unitRef', 'unitInputs', 'options', 'parameters'];
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw err(
        400,
        'UNKNOWN_FIELD',
        `Unknown executionProfile field '${key}' — accepted fields are: ${allowed.join(', ')} (the legacy mode/harness/accessProfile shape retired with vocabulary D-15)`,
        `executionProfile.${key}`,
      );
    }
  }
  if (typeof obj.serviceId !== 'string' || obj.serviceId.length === 0) {
    throw err(422, 'PROFILE_INVALID', 'executionProfile.serviceId must name a registered Service', 'executionProfile.serviceId');
  }

  let service;
  try {
    service = await serviceRegistry.getByIdOrSlug(obj.serviceId);
  } catch (e) {
    if (e instanceof ServiceRegistryError && e.status === 404) {
      throw err(422, 'PROFILE_SERVICE_NOT_FOUND', 'executionProfile.serviceId names no registered Service', 'executionProfile.serviceId');
    }
    throw e;
  }
  if (actor?.authenticated) {
    const { pool } = require('../db/connection') as typeof import('../db/connection');
    if (!(await canReadConnectorServiceIfEnforced(pool, actor, service.id))) {
      throw err(422, 'PROFILE_SERVICE_NOT_FOUND', 'executionProfile.serviceId names no registered Service', 'executionProfile.serviceId');
    }
  }
  if (service.kind !== 'connector') {
    throw err(
      422,
      'PROFILE_SERVICE_NOT_CONNECTOR',
      `'${service.slug}' is a plain Service — an execution profile names a Connector (a kind of Service that pulls and executes work, D-5/D-15)`,
      'executionProfile.serviceId',
    );
  }
  if (service.status !== 'published') {
    throw err(
      422,
      'PROFILE_SERVICE_NOT_PUBLISHED',
      `'${service.slug}' is ${service.status} — only a published Connector can be targeted`,
      'executionProfile.serviceId',
    );
  }

  let version: number;
  if (obj.descriptorVersion === undefined) {
    if (service.currentDescriptorVersion === null) {
      throw err(422, 'PROFILE_NO_DESCRIPTOR', `'${service.slug}' has no capability descriptor yet`, 'executionProfile.serviceId');
    }
    version = service.currentDescriptorVersion;
  } else if (
    typeof obj.descriptorVersion !== 'number' ||
    !Number.isInteger(obj.descriptorVersion) ||
    obj.descriptorVersion < 1
  ) {
    throw err(422, 'PROFILE_INVALID', 'executionProfile.descriptorVersion must be a positive integer', 'executionProfile.descriptorVersion');
  } else {
    version = obj.descriptorVersion;
  }

  const descriptorVersion = await serviceRegistry.getDescriptorVersion(service.id, version);
  if (descriptorVersion.retiredAt !== null) {
    // R5: retired pins fail closed — by name, at validation time.
    throw err(
      409,
      'PROFILE_DESCRIPTOR_RETIRED',
      `descriptor version ${version} of '${service.slug}' is retired — pin a live version (retirement stops new consumers; existing pins keep resolving read-only)`,
      'executionProfile.descriptorVersion',
    );
  }
  if (actor?.authenticated && validateOptions?.enforceAgentWorkerInvoke !== false) {
    const { pool } = require('../db/connection') as typeof import('../db/connection');
    const invokeCheck = await assertAgentWorkerConnectorInvoke(pool, actor, service.id);
    if (!invokeCheck.ok) {
      throw err(403, invokeCheck.code, invokeCheck.message, 'executionProfile.serviceId');
    }
  }
  const profile = normalizeConnectorProfileOptions(obj, service.id, version, descriptorVersion.descriptor, {
    executionChoicesEnforced,
    role: validateOptions?.role,
    currentOptions: validateOptions?.currentOptions,
    currentUnitInputs: validateOptions?.currentUnitInputs,
    requireRequiredInputs: validateOptions?.requireRequiredInputs,
  });
  if (obj.unitRef !== undefined && obj.unitRef !== null && obj.unitRef !== '') {
    if (typeof obj.unitRef !== 'string' || !UNIT_REF_PATTERN.test(obj.unitRef)) {
      throw err(422, 'UNIT_NOT_IN_DESCRIPTOR', 'executionProfile.unitRef is invalid', 'executionProfile.unitRef');
    }
    const { pool } = require('../db/connection') as typeof import('../db/connection');
    try {
      await toolRegistryService.assertConnectorRunnable(pool, actor ?? null, service.id, obj.unitRef);
    } catch (e) {
      if (e instanceof ToolRegistryError) {
        throw err(e.status, e.code, e.message, 'executionProfile.unitRef');
      }
      throw e;
    }
    const units = descriptorVersion.descriptor.units ?? [];
    if (!units.some((u) => u.unitRef === obj.unitRef)) {
      throw err(422, 'UNIT_NOT_IN_DESCRIPTOR', `unitRef '${obj.unitRef}' is not declared in descriptor version ${version}`, 'executionProfile.unitRef');
    }
    profile.unitRef = obj.unitRef;
  }
  return profile;
}

/** Pure option validation shared with a visibility-resolved Blueprint plan.
 * The caller owns Service liveness and immutable descriptor pin validation.
 * This preserves the ordinary writer's required/default semantics. */
export function normalizeConnectorProfileOptions(
  obj: { options?: unknown; parameters?: unknown; unitRef?: unknown; unitInputs?: unknown },
  serviceId: string,
  version: number,
  descriptor: ServiceDescriptor,
  normOpts: {
    executionChoicesEnforced: boolean;
    role?: UnitRole;
    currentOptions?: Record<string, string | number | boolean | null | undefined>;
    currentUnitInputs?: Record<string, string | number | boolean | null | undefined>;
    requireRequiredInputs?: boolean;
  },
): ConnectorExecutionProfile {
  const declaredOptions: DescriptorOption[] = descriptor.options ?? [];

  const options = validateEntryMap(
    declaredOptions,
    obj.options === undefined ? {} : obj.options,
    'executionProfile.options',
    true,
    normOpts.executionChoicesEnforced,
  );

  const profile: ConnectorExecutionProfile = {
    serviceId,
    descriptorVersion: version,
    options,
  };

  const hasUnitRef = obj.unitRef !== undefined && obj.unitRef !== null && obj.unitRef !== '';
  if (hasUnitRef) {
    if (typeof obj.unitRef !== 'string' || !UNIT_REF_PATTERN.test(obj.unitRef)) {
      throw err(422, 'INVALID_UNIT_REF', 'executionProfile.unitRef must match ^[a-z0-9][a-z0-9._:-]{0,127}$', 'executionProfile.unitRef');
    }
    const { unitInputs } = validateUnitRoleAndInputs({
      role: normOpts?.role ?? 'implementer',
      unitRef: obj.unitRef,
      rawUnitInputs: obj.unitInputs,
      descriptor,
      currentOptions: { ...(normOpts?.currentOptions ?? {}), ...options },
      currentUnitInputs: normOpts?.currentUnitInputs,
      fieldPrefix: 'executionProfile',
      requireRequiredInputs: normOpts?.requireRequiredInputs ?? true,
    });
    profile.unitRef = obj.unitRef;
    if (Object.keys(unitInputs).length > 0) {
      profile.unitInputs = unitInputs;
    }
  } else if (obj.unitInputs !== undefined && obj.unitInputs !== null) {
    if (!isPlainObject(obj.unitInputs)) {
      throw err(422, 'INVALID_UNIT_INPUTS', 'executionProfile.unitInputs must be an object', 'executionProfile.unitInputs');
    }
    const nonEmpty = Object.entries(obj.unitInputs).some(([, v]) => v !== null && v !== undefined && v !== '');
    if (nonEmpty) {
      throw err(422, 'INVALID_UNIT_INPUTS', 'executionProfile.unitInputs requires a unitRef', 'executionProfile.unitInputs');
    }
  }

  if (obj.unitInputs !== undefined) {
    if (!isPlainObject(obj.unitInputs)) {
      throw err(422, 'PROFILE_INVALID_VALUE', 'executionProfile.unitInputs must be an object keyed by unit input keys', 'executionProfile.unitInputs');
    }
    const rawKeys = Object.entries(obj.unitInputs).filter(([, v]) => v !== undefined && v !== null);
    if (rawKeys.length > 0 && !profile.unitRef) {
      throw err(422, 'INVALID_UNIT_REF', 'executionProfile.unitInputs requires unitRef', 'executionProfile.unitInputs');
    }
    if (profile.unitRef) {
      const unit = (descriptor.units ?? []).find((u) => u.unitRef === profile.unitRef);
      const unitInputs = validateEntryMap(
        unit?.inputs ?? [],
        obj.unitInputs,
        'executionProfile.unitInputs',
        true,
        normOpts.executionChoicesEnforced,
      );
      if (Object.keys(unitInputs).length > 0) profile.unitInputs = unitInputs;
    }
  }

  if (obj.parameters !== undefined) {
    if (!isPlainObject(obj.parameters)) {
      throw err(422, 'PROFILE_INVALID_VALUE', 'executionProfile.parameters must be an object keyed by option key', 'executionProfile.parameters');
    }
    const parameters: Record<string, Record<string, string | number | boolean>> = {};
    for (const [optionKey, paramMap] of Object.entries(obj.parameters)) {
      const declared = declaredOptions.find((o) => o.key === optionKey);
      if (!declared) {
        throw err(422, 'PROFILE_UNDECLARED_KEY', `parameters are keyed by declared option keys; '${optionKey}' is not declared`, `executionProfile.parameters.${optionKey}`);
      }
      if (!declared.parameters || declared.parameters.length === 0) {
        throw err(422, 'PROFILE_UNDECLARED_KEY', `option '${optionKey}' declares no parameters`, `executionProfile.parameters.${optionKey}`);
      }
      if (!(optionKey in options)) {
        throw err(422, 'PROFILE_INVALID_VALUE', `parameters for '${optionKey}' require the option itself to be set`, `executionProfile.parameters.${optionKey}`);
      }
      parameters[optionKey] = validateEntryMap(
        declared.parameters,
        paramMap,
        `executionProfile.parameters.${optionKey}`,
        true,
        normOpts.executionChoicesEnforced,
      );
    }
    if (Object.keys(parameters).length > 0) profile.parameters = parameters;
  }

  // Options that carry required parameters must have them supplied even when
  // the caller sent no parameters object at all.
  for (const declared of declaredOptions) {
    if (declared.key in options && declared.parameters?.some((p) => p.required)) {
      const supplied = profile.parameters?.[declared.key] ?? {};
      for (const param of declared.parameters) {
        if (param.required && !(param.key in supplied)) {
          throw err(
            422,
            'PROFILE_MISSING_REQUIRED',
            `option '${declared.key}' requires parameter '${param.key}'`,
            `executionProfile.parameters.${declared.key}.${param.key}`,
          );
        }
      }
    }
  }

  return profile;
}
