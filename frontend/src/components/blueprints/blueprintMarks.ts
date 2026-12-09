import type {
  BlueprintDocument,
  BlueprintParameter,
  BlueprintParameterType,
  BlueprintValue,
} from '../../types/blueprint';
import type { ConnectorDescriptor, ConnectorSummary } from '../../hooks/useConnectorOptions';
import type { DirectoryPrincipal } from '../principals/principalDirectory';

export type BlueprintMark = 'fixed' | 'can-change' | 'must-fill';
export type BlueprintPath = ReadonlyArray<string | number>;

export const MAX_BLUEPRINT_HANDLE_LEN = 68;
export const PLACEHOLDER_RE = /^\{\{([a-z][a-z0-9_]*)\}\}$/;
const PLACEHOLDER_GLOBAL_RE = /\{\{([a-z][a-z0-9_]*)\}\}/g;
const PARAMETER_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const CREDENTIAL_WORD_RE = /(?:password|secret|token|api[ _-]?key|private[ _-]?key|credential|passphrase)/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const PRIORITY_CHOICES = ['urgent', 'high', 'normal', 'low', 'someday'] as const;
export const THINKING_CHOICES = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export const TEXT_PARAMETER_TYPES = new Set<BlueprintParameterType>([
  'string',
  'text',
  'integer',
  'boolean',
  'enum',
  'date',
]);

export const BINDING_SLOTS: Readonly<Record<string, BlueprintParameterType>> = Object.freeze({
  'tasks.roles.shepherd': 'principal-ref',
  'tasks.roles.verifier': 'principal-ref',
  'tasks.roles.intendedAssignee': 'principal-ref',
  'humanGates.decider': 'principal-ref',
  'target.project': 'project-ref',
  'tasks.phase': 'phase-ref',
  'tasks.defaults.personality': 'personality-ref',
  'tasks.defaults.executionProfile.service': 'service-ref',
  'tasks.roleProfiles.implementer.service': 'service-ref',
  'tasks.roleProfiles.shepherd.service': 'service-ref',
  'tasks.roleProfiles.verifier.service': 'service-ref',
  'tasks.roleProfiles.implementer.personality': 'personality-ref',
  'tasks.roleProfiles.shepherd.personality': 'personality-ref',
  'tasks.roleProfiles.verifier.personality': 'personality-ref',
});

const TEXT_FIELDS = new Set([
  'name',
  'title',
  'summary',
  'description',
  'goal',
  'definitionOfDone',
  'successCriteria',
  'constraints',
  'notes',
  'text',
  'content',
  'decisionPrompt',
  'label',
]);

const MULTILINE_TEXT_FIELDS = new Set([
  'summary',
  'description',
  'goal',
  'definitionOfDone',
  'successCriteria',
  'constraints',
  'notes',
  'text',
  'content',
  'decisionPrompt',
]);

export interface ServicePinMeta {
  minVersion?: number | null;
  descriptorSha256?: string | null;
}

export interface BlueprintReferenceCatalog {
  services?: Readonly<Record<string, ServicePinMeta>>;
}

export interface FieldMarkCapability {
  allowed: boolean;
  kind: 'text' | 'ref' | 'descriptor-option' | 'forbidden';
  parameterType?: BlueprintParameterType;
  choices?: string[];
  min?: number;
  max?: number;
  fixedAllowed?: boolean;
  reason?: string;
}

export interface FieldMarkContext {
  descriptor?: ConnectorDescriptor | null;
  unitRef?: string;
  targetMode?: 'new-project' | 'existing-project';
  parameterType?: BlueprintParameterType;
  choices?: string[];
  min?: number;
  max?: number;
  lockedReason?: string;
  lockedFields?: Readonly<Record<string, string | boolean>>;
}

export interface FieldMarkState {
  mark: BlueprintMark;
  parameterKey: string | null;
  parameter: BlueprintParameter | null;
  rawValue: unknown;
}

export interface SetFieldMarkOptions extends FieldMarkContext {
  label?: string;
  help?: string;
  literalValue?: unknown;
  fallbackValue?: unknown;
  parameterKey?: string;
  referenceCatalog?: BlueprintReferenceCatalog;
}

export function extractPlaceholderKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = PLACEHOLDER_RE.exec(value);
  return match ? match[1] : null;
}

export function isPlaceholderString(value: unknown): boolean {
  return extractPlaceholderKey(value) !== null;
}

export function filterPortablePrincipals(
  principals: ReadonlyArray<DirectoryPrincipal>,
): DirectoryPrincipal[] {
  return principals.filter(
    p => p.status === 'active' && typeof p.handle === 'string' && p.handle.length > 0 && p.handle.length <= MAX_BLUEPRINT_HANDLE_LEN,
  );
}

export function bindingTypeForPath(path: BlueprintPath): BlueprintParameterType | undefined {
  const normalized = path.map(String).filter(segment => !/^\d+$/.test(segment)).join('.');
  return BINDING_SLOTS[normalized];
}

export function isSubstitutablePath(path: BlueprintPath): boolean {
  const str = path.map(String);
  if (str.length === 0) return false;
  if (str.includes('executionProfile') && (str.includes('options') || str.includes('parameters') || str.includes('unitInputs'))) {
    return false;
  }
  if (str.includes('roleProfiles') && str.includes('unitInputs')) {
    return false;
  }
  if (str[0] === 'references' || str[0] === 'parameters' || str[0] === 'blueprint') {
    return false;
  }
  const last = str[str.length - 1];
  const secondLast = str.length >= 2 ? str[str.length - 2] : '';
  return (
    last === 'priority' ||
    last === 'thinking' ||
    last === 'effort' ||
    last === 'model' ||
    last === 'maxRetries' ||
    last === 'unitRef' ||
    TEXT_FIELDS.has(last) ||
    secondLast === 'tags' ||
    secondLast === 'definitionOfDone' ||
    secondLast === 'successCriteria' ||
    secondLast === 'constraints'
  );
}

export function isDescriptorOptionSlot(path: BlueprintPath): boolean {
  const str = path.map(String);
  if (str[0] !== 'tasks' || !/^\d+$/.test(str[1] ?? '')) return false;
  const isDefaults =
    str[2] === 'defaults' &&
    str[3] === 'executionProfile' &&
    ((str.length === 6 && str[4] === 'options') || (str.length === 7 && str[4] === 'parameters'));
  const isRoleProfile =
    str[2] === 'roleProfiles' &&
    ['implementer', 'shepherd', 'verifier'].includes(str[3] ?? '') &&
    str[4] === 'executionProfile' &&
    ((str.length === 7 && str[5] === 'options') || (str.length === 8 && str[5] === 'parameters'));
  return isDefaults || isRoleProfile;
}

export function isUnitInputSlot(path: BlueprintPath): boolean {
  const str = path.map(String);
  if (str[0] !== 'tasks' || !/^\d+$/.test(str[1] ?? '')) return false;
  const isDefaults =
    str[2] === 'defaults' &&
    str[3] === 'executionProfile' &&
    str[4] === 'unitInputs' &&
    str.length === 6;
  const isRoleExec =
    str[2] === 'roleProfiles' &&
    ['implementer', 'shepherd', 'verifier'].includes(str[3] ?? '') &&
    str[4] === 'executionProfile' &&
    str[5] === 'unitInputs' &&
    str.length === 7;
  const isRoleFlat =
    str[2] === 'roleProfiles' &&
    ['implementer', 'shepherd', 'verifier'].includes(str[3] ?? '') &&
    str[4] === 'unitInputs' &&
    str.length === 6;
  return isDefaults || isRoleExec || isRoleFlat;
}

export function canMarkBlueprintField(
  path: BlueprintPath,
  context: FieldMarkContext = {},
): FieldMarkCapability {
  const str = path.map(String);
  if (context.lockedReason) {
    return {
      allowed: false,
      kind: 'forbidden',
      reason: context.lockedReason,
    };
  }
  if (context.lockedFields) {
    const noIdx = str.filter(segment => !/^\d+$/.test(segment));
    const taskFieldKey = str[0] === 'tasks' && /^\d+$/.test(str[1] ?? '') ? str.slice(2).join('.') : '';
    const gateFieldKey = str[0] === 'humanGates' && /^\d+$/.test(str[1] ?? '') ? str.slice(2).join('.') : '';
    const fullFieldKey = noIdx.join('.');
    const lockEntry =
      (taskFieldKey ? context.lockedFields[taskFieldKey] : undefined) ??
      (gateFieldKey ? context.lockedFields[gateFieldKey] : undefined) ??
      context.lockedFields[fullFieldKey];
    if (lockEntry) {
      return {
        allowed: false,
        kind: 'forbidden',
        reason: typeof lockEntry === 'string' && lockEntry.length > 0 ? lockEntry : 'This field is locked.',
      };
    }
  }
  const slot = bindingTypeForPath(path);

  if (slot) {
    if (slot === 'project-ref' && context.targetMode === 'new-project') {
      return {
        allowed: false,
        kind: 'forbidden',
        reason: 'Mark individual New Project fields instead of the target object.',
      };
    }
    if (slot === 'project-ref' && context.targetMode === 'existing-project') {
      return {
        allowed: true,
        kind: 'ref',
        parameterType: 'project-ref',
        fixedAllowed: false,
        reason: 'Existing-project targets require a parameter binding at use time.',
      };
    }
    return {
      allowed: true,
      kind: 'ref',
      parameterType: slot,
      fixedAllowed: true,
    };
  }

  if (isDescriptorOptionSlot(path)) {
    const descriptor = context.descriptor;
    if (!descriptor) {
      return {
        allowed: false,
        kind: 'descriptor-option',
        reason: 'Connector options require their descriptor types before marking.',
      };
    }
    const isRoleProfile = str[2] === 'roleProfiles';
    const optionKeyIdx = isRoleProfile ? 6 : 5;
    const paramKeyIdx = isRoleProfile ? 7 : 6;
    const optionKey = str[optionKeyIdx];
    const optionField = descriptor.options.find(opt => opt.key === optionKey);
    const targetField =
      str.length === paramKeyIdx + 1
        ? optionField?.parameters?.find(param => param.key === str[paramKeyIdx])
        : optionField;

    if (!targetField) {
      return {
        allowed: false,
        kind: 'descriptor-option',
        reason: 'Connector options require their descriptor types before marking.',
      };
    }
    if (targetField.type !== 'string') {
      return {
        allowed: false,
        kind: 'descriptor-option',
        reason: `Only string connector options can be marked (${targetField.type} stays fixed).`,
      };
    }
    return {
      allowed: true,
      kind: 'descriptor-option',
      parameterType: 'string',
      fixedAllowed: true,
    };
  }

  if (isUnitInputSlot(path)) {
    const descriptor = context.descriptor;
    if (!descriptor) {
      return {
        allowed: false,
        kind: 'descriptor-option',
        reason: 'Unit inputs require their unit schema before marking.',
      };
    }
    const inputKey = str[str.length - 1];
    const unit = context.unitRef
      ? descriptor.units?.find(u => u.unitRef === context.unitRef)
      : descriptor.units?.find(u => u.inputs?.some(inp => inp.key === inputKey));
    const targetInput = unit?.inputs?.find(inp => inp.key === inputKey);
    if (!targetInput) {
      return {
        allowed: false,
        kind: 'descriptor-option',
        reason: 'Unit inputs require their unit schema before marking.',
      };
    }
    if (targetInput.type !== 'string') {
      return {
        allowed: false,
        kind: 'descriptor-option',
        reason: `Only text unit inputs can be marked (${targetInput.type} stays fixed).`,
      };
    }
    return {
      allowed: true,
      kind: 'descriptor-option',
      parameterType: 'string',
      fixedAllowed: true,
    };
  }

  if (isSubstitutablePath(path)) {
    const last = str[str.length - 1];
    const secondLast = str.length >= 2 ? str[str.length - 2] : '';

    if (last === 'priority') {
      return {
        allowed: true,
        kind: 'text',
        parameterType: 'enum',
        choices: [...PRIORITY_CHOICES],
        fixedAllowed: true,
      };
    }
    if (last === 'thinking' || last === 'effort') {
      return {
        allowed: true,
        kind: 'text',
        parameterType: 'enum',
        choices: [...THINKING_CHOICES],
        fixedAllowed: true,
      };
    }
    if (last === 'maxRetries') {
      return {
        allowed: true,
        kind: 'text',
        parameterType: 'integer',
        min: 1,
        max: 10,
        fixedAllowed: true,
      };
    }

    let parameterType: BlueprintParameterType =
      MULTILINE_TEXT_FIELDS.has(last) ||
      secondLast === 'definitionOfDone' ||
      secondLast === 'successCriteria' ||
      secondLast === 'constraints'
        ? 'text'
        : 'string';

    if (context.parameterType && TEXT_PARAMETER_TYPES.has(context.parameterType)) {
      parameterType = context.parameterType;
    }

    return {
      allowed: true,
      kind: 'text',
      parameterType,
      ...(context.choices ? { choices: context.choices } : {}),
      ...(context.min !== undefined ? { min: context.min } : {}),
      ...(context.max !== undefined ? { max: context.max } : {}),
      fixedAllowed: true,
    };
  }

  return {
    allowed: false,
    kind: 'forbidden',
    reason: 'This field cannot be parameterized in a portable Blueprint.',
  };
}

export function readAtPath(document: unknown, path: BlueprintPath): unknown {
  let current: unknown = document;
  for (const segment of path) {
    if (current == null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[String(segment)];
  }
  return current;
}

function writeAtPath(document: BlueprintDocument, path: BlueprintPath, value: unknown): BlueprintDocument {
  if (path.length === 0) return document;
  const clone = structuredClone(document) as unknown as Record<string, unknown>;
  let current: Record<string, unknown> = clone;

  for (let i = 0; i < path.length - 1; i++) {
    const key = String(path[i]);
    const nextKey = path[i + 1];
    const existing = current[key];
    if (existing == null || typeof existing !== 'object') {
      if (value === undefined) return clone as unknown as BlueprintDocument;
      current[key] = typeof nextKey === 'number' ? [] : {};
    }
    current = current[key] as Record<string, unknown>;
  }

  const leafKey = String(path[path.length - 1]);
  if (value === undefined) {
    if (Array.isArray(current)) {
      const idx = Number(leafKey);
      if (Number.isInteger(idx) && idx >= 0 && idx < current.length) {
        current.splice(idx, 1);
      }
    } else {
      delete current[leafKey];
    }
  } else {
    current[leafKey] = value;
  }

  return clone as unknown as BlueprintDocument;
}

export function getFieldMarkState(document: BlueprintDocument, path: BlueprintPath): FieldMarkState {
  const rawValue = readAtPath(document, path);
  const parameterKey = extractPlaceholderKey(rawValue);
  if (!parameterKey) {
    return { mark: 'fixed', parameterKey: null, parameter: null, rawValue };
  }
  const parameter = (document.parameters ?? []).find(p => p.key === parameterKey) ?? null;
  const mark: BlueprintMark = parameter?.required ? 'must-fill' : 'can-change';
  return { mark, parameterKey, parameter, rawValue };
}

export function generateParameterKey(
  path: BlueprintPath,
  existingParameters: ReadonlyArray<BlueprintParameter>,
  preferredKey?: string,
): string {
  const used = new Set(existingParameters.map(p => p.key));
  const sanitize = (raw: string): string => {
    let normalized = raw
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!normalized || !/^[a-z]/.test(normalized)) {
      normalized = `param_${normalized || 'field'}`;
    }
    if (CREDENTIAL_WORD_RE.test(normalized)) {
      normalized = 'param_value';
    }
    return normalized.slice(0, 64);
  };

  let rawPath = 'field';
  for (const segment of path) rawPath += `_${String(segment)}`;
  const base = preferredKey ? sanitize(preferredKey) : sanitize(rawPath);

  if (PARAMETER_KEY_RE.test(base) && !used.has(base)) return base;

  for (let i = 2; i < 1000; i++) {
    const suffix = `_${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (PARAMETER_KEY_RE.test(candidate) && !used.has(candidate)) {
      return candidate;
    }
  }
  return `param_${Date.now().toString(36)}`;
}

export function collectReferencedParameterKeys(document: BlueprintDocument): Set<string> {
  const keys = new Set<string>();
  const scan = (val: unknown) => {
    if (typeof val === 'string') {
      for (const match of val.matchAll(PLACEHOLDER_GLOBAL_RE)) {
        keys.add(match[1]);
      }
    } else if (Array.isArray(val)) {
      val.forEach(scan);
    } else if (val && typeof val === 'object') {
      Object.values(val).forEach(scan);
    }
  };
  scan(document.target);
  scan(document.phases);
  scan(document.tasks);
  scan(document.humanGates);
  scan(document.reports);
  return keys;
}

export function pruneOrphanedParameters(document: BlueprintDocument): BlueprintDocument {
  const used = collectReferencedParameterKeys(document);
  const filtered = (document.parameters ?? []).filter(p => used.has(p.key));
  if (filtered.length === (document.parameters ?? []).length) return document;
  return { ...document, parameters: filtered };
}

export function buildServiceCatalogFromConnectors(
  connectors: ReadonlyArray<ConnectorSummary>,
  activeServiceName?: string | null,
  activeDescriptor?: ConnectorDescriptor | null,
  extraDescriptors?: ReadonlyArray<{ serviceName?: string | null; descriptor?: ConnectorDescriptor | null }>,
): BlueprintReferenceCatalog {
  const services: Record<string, ServicePinMeta> = {};
  const descriptorPairs = [
    ...(activeServiceName && activeDescriptor ? [{ serviceName: activeServiceName, descriptor: activeDescriptor }] : []),
    ...(extraDescriptors ?? []).filter((item): item is { serviceName: string; descriptor: ConnectorDescriptor } => Boolean(item.serviceName && item.descriptor)),
  ];
  for (const connector of connectors) {
    const matchedPair = descriptorPairs.find(
      pair => connector.name === pair.serviceName || connector.slug === pair.serviceName,
    );

    const meta: ServicePinMeta = {
      ...(matchedPair && matchedPair.descriptor.version > 0
        ? { minVersion: matchedPair.descriptor.version }
        : connector.currentDescriptorVersion != null
          ? { minVersion: connector.currentDescriptorVersion }
          : {}),
      ...(matchedPair && matchedPair.descriptor.contentHash && SHA256_HEX_RE.test(matchedPair.descriptor.contentHash)
        ? { descriptorSha256: matchedPair.descriptor.contentHash }
        : {}),
    };

    if (connector.name) services[connector.name] = meta;
    if (connector.slug) services[connector.slug] = meta;
  }
  for (const pair of descriptorPairs) {
    if (!services[pair.serviceName]) {
      services[pair.serviceName] = {
        ...(pair.descriptor.version > 0 ? { minVersion: pair.descriptor.version } : {}),
        ...(pair.descriptor.contentHash && SHA256_HEX_RE.test(pair.descriptor.contentHash)
          ? { descriptorSha256: pair.descriptor.contentHash }
          : {}),
      };
    }
  }
  return { services };
}

const AUTO_MANAGED_REF_KINDS = new Set(['principal', 'personality', 'service']);

export function resolveBlueprintSchemaVersion(document: BlueprintDocument): string {
  const hasNonEmptyObject = (val: unknown) =>
    Boolean(val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val as Record<string, unknown>).length > 0);
  let requiresV12 = false;
  let requiresV13 = false;
  let hasRoleProfiles = false;

  for (const task of document.tasks ?? []) {
    const defaults = (task.defaults && typeof task.defaults === 'object' ? task.defaults : null) as Record<string, unknown> | null;
    const defExec = (defaults?.executionProfile && typeof defaults.executionProfile === 'object'
      ? defaults.executionProfile
      : null) as Record<string, unknown> | null;
    if (typeof defExec?.unitRef === 'string' && defExec.unitRef.trim()) {
      requiresV12 = true;
    }
    if (hasNonEmptyObject(defExec?.unitInputs)) {
      requiresV12 = true;
    }
    const roleProfiles = (task.roleProfiles && typeof task.roleProfiles === 'object'
      ? task.roleProfiles
      : null) as Record<string, unknown> | null;
    if (roleProfiles && Object.keys(roleProfiles).length > 0) {
      hasRoleProfiles = true;
      for (const rp of Object.values(roleProfiles)) {
        const rpObj = (rp && typeof rp === 'object' ? rp : null) as Record<string, unknown> | null;
        const rpExec = (rpObj?.executionProfile && typeof rpObj.executionProfile === 'object'
          ? rpObj.executionProfile
          : null) as Record<string, unknown> | null;
        if (hasNonEmptyObject(rpObj?.unitInputs) || hasNonEmptyObject(rpExec?.unitInputs)) {
          requiresV12 = true;
        }
        // F7-QUOTA C4: a role profile's quota suggestion exists in rh.blueprint/1.3 only.
        if (hasNonEmptyObject(rpObj?.quota)) requiresV13 = true;
      }
    }
  }

  if (requiresV13) return 'rh.blueprint/1.3';
  if (requiresV12) return 'rh.blueprint/1.2';
  if (document.schemaVersion === 'rh.blueprint/1.2' || document.schemaVersion === 'rh.blueprint/1.3') {
    return hasRoleProfiles ? 'rh.blueprint/1.1' : 'rh.blueprint/1.0';
  }
  return document.schemaVersion || 'rh.blueprint/1.0';
}

export function syncDocumentReferences(
  document: BlueprintDocument,
  catalog: BlueprintReferenceCatalog = {},
): BlueprintDocument {
  const usages = new Map<string, { kind: string; name: string; usedBy: Set<string> }>();
  const addUsage = (kind: string, rawName: unknown, ownerKey: string) => {
    if (typeof rawName !== 'string') return;
    const name = rawName.trim();
    if (!name || isPlaceholderString(name)) return;
    const id = `${kind}:${name}`;
    let entry = usages.get(id);
    if (!entry) {
      entry = { kind, name, usedBy: new Set<string>() };
      usages.set(id, entry);
    }
    if (ownerKey) entry.usedBy.add(ownerKey);
  };

  for (const task of document.tasks ?? []) {
    const taskKey = String(task.key ?? '');
    const roles = (task.roles && typeof task.roles === 'object' ? task.roles : {}) as Record<string, unknown>;
    addUsage('principal', roles.shepherd, taskKey);
    addUsage('principal', roles.verifier, taskKey);
    addUsage('principal', roles.intendedAssignee, taskKey);

    const defaults = (task.defaults && typeof task.defaults === 'object' ? task.defaults : {}) as Record<string, unknown>;
    addUsage('personality', defaults.personality, taskKey);

    const exec = (defaults.executionProfile && typeof defaults.executionProfile === 'object'
      ? defaults.executionProfile
      : null) as Record<string, unknown> | null;
    if (exec) {
      addUsage('service', exec.service, taskKey);
    }

    const roleProfiles = (task.roleProfiles && typeof task.roleProfiles === 'object'
      ? task.roleProfiles
      : {}) as Record<string, unknown>;
    for (const roleKey of ['implementer', 'shepherd', 'verifier'] as const) {
      const rp = (roleProfiles[roleKey] && typeof roleProfiles[roleKey] === 'object'
        ? roleProfiles[roleKey]
        : null) as Record<string, unknown> | null;
      if (!rp) continue;
      addUsage('personality', rp.personality, taskKey);
      const rpExec = (rp.executionProfile && typeof rp.executionProfile === 'object'
        ? rp.executionProfile
        : null) as Record<string, unknown> | null;
      addUsage('service', rpExec?.service ?? rp.service, taskKey);
    }

    if (Array.isArray(task.references)) {
      for (const refName of task.references) {
        if (typeof refName !== 'string') continue;
        for (const existing of document.references ?? []) {
          if (AUTO_MANAGED_REF_KINDS.has(String(existing.kind)) && String(existing.name) === refName) {
            addUsage(String(existing.kind), refName, taskKey);
          }
        }
      }
    }
  }

  for (const gate of document.humanGates ?? []) {
    const gateKey = String(gate.key ?? '');
    addUsage('principal', gate.decider, gateKey);
  }

  const existingByKey = new Map<string, Record<string, unknown>>();
  const preservedNonManaged: Record<string, unknown>[] = [];
  const taskKeys = new Set((document.tasks ?? []).map(t => String(t.key ?? '')));
  const gateKeys = new Set((document.humanGates ?? []).map(g => String(g.key ?? '')));

  for (const ref of document.references ?? []) {
    const kind = String(ref.kind ?? '');
    const name = String(ref.name ?? '');
    if (AUTO_MANAGED_REF_KINDS.has(kind)) {
      existingByKey.set(`${kind}:${name}`, ref);
    } else {
      if (Array.isArray(ref.usedBy)) {
        const filteredUsedBy = ref.usedBy
          .map(String)
          .filter(k => taskKeys.has(k) || gateKeys.has(k));
        if (filteredUsedBy.length === 0) continue;
        preservedNonManaged.push({ ...ref, usedBy: filteredUsedBy });
      } else {
        preservedNonManaged.push(ref);
      }
    }
  }

  const managedRefs: Record<string, unknown>[] = [];
  for (const [id, usage] of usages.entries()) {
    const prev = existingByKey.get(id);
    const nextRef: Record<string, unknown> = {
      ...(prev ?? {}),
      kind: usage.kind,
      name: usage.name,
      requirement: prev?.requirement === 'optional' ? 'optional' : 'required',
      usedBy: [...usage.usedBy],
    };

    if (usage.kind === 'service') {
      const meta = catalog.services?.[usage.name];
      if (meta?.minVersion != null && Number.isInteger(meta.minVersion) && meta.minVersion >= 1) {
        nextRef.minVersion = meta.minVersion;
      }
      if (meta?.descriptorSha256 && SHA256_HEX_RE.test(meta.descriptorSha256)) {
        nextRef.descriptorSha256 = meta.descriptorSha256;
      }
    }

    managedRefs.push(nextRef);
  }

  return {
    ...document,
    schemaVersion: resolveBlueprintSchemaVersion(document),
    references: [...managedRefs, ...preservedNonManaged],
  };
}

function defaultLabelForPath(path: BlueprintPath): string {
  const last = String(path[path.length - 1] ?? 'Parameter');
  const secondLast = path.length >= 2 ? String(path[path.length - 2]) : '';
  const target = /^\d+$/.test(last) && secondLast ? secondLast : last;
  const map: Record<string, string> = {
    title: 'Title',
    description: 'Description',
    definitionOfDone: 'Definition of done',
    successCriteria: 'Success criteria',
    constraints: 'Constraints',
    priority: 'Priority',
    thinking: 'Thinking',
    effort: 'Effort',
    model: 'Model',
    maxRetries: 'Max retries',
    shepherd: 'Shepherd',
    verifier: 'Verifier',
    intendedAssignee: 'Assignee',
    decider: 'Decider',
    decisionPrompt: 'Decision prompt',
    label: 'Label',
    summary: 'Summary',
    content: 'Content',
    phase: 'Phase',
    personality: 'Personality',
    service: 'Connector',
    unitRef: 'Unit',
    project: 'Project',
    name: 'Name',
    goal: 'Goal',
    text: 'Subtask',
  };
  return map[target] ?? target;
}

function sanitizeLabel(raw: string, fallback: string): string {
  const cleaned = raw.trim();
  if (!cleaned || CREDENTIAL_WORD_RE.test(cleaned)) return fallback;
  return cleaned.slice(0, 1000);
}

function clampMaxRetries(val: unknown): number {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) return 3;
  return Math.min(10, Math.max(1, Math.round(num)));
}

function normalizeDefaultForType(
  parameterType: BlueprintParameterType,
  rawCandidate: unknown,
  capability: FieldMarkCapability,
): BlueprintValue | undefined {
  if (parameterType.endsWith('-ref')) return undefined;
  if (parameterType === 'integer') {
    const min = capability.min ?? Number.MIN_SAFE_INTEGER;
    const max = capability.max ?? Number.MAX_SAFE_INTEGER;
    const parsed = typeof rawCandidate === 'number' ? rawCandidate : Number(rawCandidate);
    if (Number.isSafeInteger(parsed) && parsed >= min && parsed <= max) return parsed;
    if (capability.min === 1 && capability.max === 10) return clampMaxRetries(rawCandidate);
    return min > 0 ? min : 0;
  }
  if (parameterType === 'boolean') {
    return typeof rawCandidate === 'boolean' ? rawCandidate : false;
  }
  if (parameterType === 'enum') {
    const choices = capability.choices ?? [];
    if (typeof rawCandidate === 'string' && choices.includes(rawCandidate)) return rawCandidate;
    if (choices.includes('normal')) return 'normal';
    if (choices.includes('medium')) return 'medium';
    return choices[0];
  }
  if (parameterType === 'date') {
    return typeof rawCandidate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawCandidate)
      ? rawCandidate
      : undefined;
  }
  if (parameterType === 'string') {
    const str = rawCandidate == null ? '' : String(rawCandidate).replace(/[\r\n]+/g, ' ');
    return str.slice(0, 8192);
  }
  // 'text'
  return rawCandidate == null ? '' : String(rawCandidate).slice(0, 8192);
}

export function setFieldMark(
  document: BlueprintDocument,
  path: BlueprintPath,
  mark: BlueprintMark,
  options: SetFieldMarkOptions = {},
): BlueprintDocument {
  const targetMode = options.targetMode ?? document.target?.mode;
  const capability = canMarkBlueprintField(path, { ...options, targetMode });
  if (!capability.allowed || !capability.parameterType) return document;
  if (mark === 'fixed' && capability.fixedAllowed === false) return document;

  const currentRaw = readAtPath(document, path);
  const existingKey = extractPlaceholderKey(currentRaw);
  const existingParam = existingKey
    ? (document.parameters ?? []).find(p => p.key === existingKey)
    : undefined;

  let nextDoc = document;

  if (mark === 'fixed') {
    let literal: unknown;
    if (options.literalValue !== undefined) {
      literal = options.literalValue;
    } else if (existingParam?.default !== undefined && existingParam?.default !== null) {
      literal = existingParam.default;
    } else if (options.fallbackValue !== undefined) {
      literal = options.fallbackValue;
    } else if (capability.parameterType === 'enum') {
      literal = capability.choices?.includes('normal') ? 'normal' : (capability.choices?.[0] ?? undefined);
    } else if (capability.parameterType === 'integer') {
      literal = capability.min === 1 && capability.max === 10 ? 3 : (capability.min ?? 0);
    } else if (capability.parameterType.endsWith('-ref')) {
      literal = path.map(String).at(-1) === 'decider' ? '' : undefined;
    } else {
      literal = '';
    }

    const strPath = path.map(String);
    const joinedPath = strPath.join('.');
    if (
      (literal === '' || literal == null) &&
      (joinedPath.endsWith('.roles.shepherd') ||
        joinedPath.endsWith('.roles.verifier') ||
        joinedPath.endsWith('.roles.intendedAssignee') ||
        joinedPath.endsWith('.phase') ||
        joinedPath.endsWith('.defaults.personality') ||
        joinedPath.endsWith('.defaults.model') ||
        joinedPath.endsWith('.defaults.effort') ||
        joinedPath.endsWith('.defaults.executionProfile.unitRef') ||
        joinedPath.endsWith('.thinking') ||
        /\.roleProfiles\.(implementer|shepherd|verifier)\.(personality|model|effort|unitRef)$/.test(joinedPath))
    ) {
      literal = undefined;
    }

    if (joinedPath.endsWith('.defaults.executionProfile.service') && (!literal || literal === '')) {
      nextDoc = writeAtPath(nextDoc, path.slice(0, -1), undefined);
    } else if (/\.roleProfiles\.(implementer|shepherd|verifier)\.service$/.test(joinedPath) && (!literal || literal === '')) {
      nextDoc = writeAtPath(nextDoc, path, undefined);
      nextDoc = writeAtPath(nextDoc, [...path.slice(0, -1), 'executionProfile'], undefined);
      nextDoc = writeAtPath(nextDoc, [...path.slice(0, -1), 'unitRef'], undefined);
    } else {
      nextDoc = writeAtPath(nextDoc, path, literal);
    }
    if (strPath[0] === 'humanGates' && strPath[2] === 'decider') {
      const gateIdx = Number(strPath[1]);
      const gate = (nextDoc.humanGates ?? [])[gateIdx];
      const claimed = new Set<string>(
        Array.isArray(gate?.arms)
          ? (gate.arms as Array<Record<string, unknown>>).flatMap(arm =>
              Array.isArray(arm?.tasks) ? arm.tasks.map(String) : [],
            )
          : [],
      );
      if (claimed.size > 0) {
        const nextDecider = typeof gate?.decider === 'string' ? gate.decider.trim() : '';
        nextDoc = {
          ...nextDoc,
          tasks: (nextDoc.tasks ?? []).map(task => {
            if (!claimed.has(String(task.key ?? ''))) return task;
            const roles = (task.roles && typeof task.roles === 'object'
              ? { ...(task.roles as Record<string, unknown>) }
              : {}) as Record<string, unknown>;
            if (typeof roles.shepherd === 'string' && roles.shepherd.trim() && roles.shepherd.trim() !== nextDecider) {
              delete roles.shepherd;
              return { ...task, roles };
            }
            return task;
          }),
        };
      }
    }
    nextDoc = pruneOrphanedParameters(nextDoc);
    return syncDocumentReferences(nextDoc, options.referenceCatalog);
  }

  // mark === 'can-change' | 'must-fill'
  const paramKey = existingKey ?? generateParameterKey(path, document.parameters ?? [], options.parameterKey);
  const fallbackLabel = defaultLabelForPath(path);
  const label = sanitizeLabel(options.label ?? existingParam?.label ?? fallbackLabel, fallbackLabel);
  const promptText = sanitizeLabel(existingParam?.promptText ?? label, label);
  const helpRaw = options.help !== undefined ? options.help : existingParam?.help;
  const help = helpRaw && helpRaw.trim() && !CREDENTIAL_WORD_RE.test(helpRaw) ? helpRaw.trim().slice(0, 1000) : undefined;

  const constraints: BlueprintParameter['constraints'] = {};
  if (capability.parameterType === 'enum' && capability.choices?.length) {
    constraints.enum = [...capability.choices];
  }
  if (capability.parameterType === 'integer') {
    if (capability.min !== undefined) constraints.min = capability.min;
    if (capability.max !== undefined) constraints.max = capability.max;
  }

  const nextParam: BlueprintParameter = {
    key: paramKey,
    label,
    promptText,
    type: capability.parameterType,
    required: mark === 'must-fill',
    ...(help ? { help } : {}),
    ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
  };

  if (mark === 'can-change' && capability.kind !== 'ref') {
    const candidateDefault = !isPlaceholderString(currentRaw) ? currentRaw : existingParam?.default;
    const normalizedDefault = normalizeDefaultForType(capability.parameterType, candidateDefault, capability);
    if (normalizedDefault !== undefined) {
      nextParam.default = normalizedDefault;
    }
  }
  // Note: for mark === 'must-fill' OR any '-ref' parameter, `default` is deliberately omitted.

  nextDoc = writeAtPath(nextDoc, path, `{{${paramKey}}}`);

  // A task with verification: 'none' cannot also name or parameterize a verifier.
  const strPath = path.map(String);
  if (strPath[0] === 'tasks' && strPath[2] === 'roles' && strPath[3] === 'verifier') {
    nextDoc = writeAtPath(nextDoc, ['tasks', strPath[1], 'verification'], undefined);
  }

  const existingIndex = (nextDoc.parameters ?? []).findIndex(p => p.key === paramKey);
  const nextParams = [...(nextDoc.parameters ?? [])];
  if (existingIndex >= 0) {
    nextParams[existingIndex] = nextParam;
  } else {
    nextParams.push(nextParam);
  }
  nextDoc = { ...nextDoc, parameters: nextParams };
  if (strPath[0] === 'humanGates' && strPath[2] === 'decider') {
    const gateIdx = Number(strPath[1]);
    const gate = (nextDoc.humanGates ?? [])[gateIdx];
    const claimed = new Set<string>(
      Array.isArray(gate?.arms)
        ? (gate.arms as Array<Record<string, unknown>>).flatMap(arm =>
            Array.isArray(arm?.tasks) ? arm.tasks.map(String) : [],
          )
        : [],
    );
    if (claimed.size > 0) {
      const nextDecider = typeof gate?.decider === 'string' ? gate.decider.trim() : '';
      nextDoc = {
        ...nextDoc,
        tasks: (nextDoc.tasks ?? []).map(task => {
          if (!claimed.has(String(task.key ?? ''))) return task;
          const roles = (task.roles && typeof task.roles === 'object'
            ? { ...(task.roles as Record<string, unknown>) }
            : {}) as Record<string, unknown>;
          if (typeof roles.shepherd === 'string' && roles.shepherd.trim() && roles.shepherd.trim() !== nextDecider) {
            delete roles.shepherd;
            return { ...task, roles };
          }
          return task;
        }),
      };
    }
  }
  nextDoc = pruneOrphanedParameters(nextDoc);
  return syncDocumentReferences(nextDoc, options.referenceCatalog);
}

export function updateParameterMetadata(
  document: BlueprintDocument,
  parameterKey: string,
  patch: { label?: string; help?: string; default?: BlueprintValue },
  capability?: FieldMarkCapability,
): BlueprintDocument {
  const idx = (document.parameters ?? []).findIndex(p => p.key === parameterKey);
  if (idx < 0) return document;
  const existing = document.parameters[idx];
  const next: BlueprintParameter = { ...existing };

  if (patch.label !== undefined) {
    const label = sanitizeLabel(patch.label, existing.label || parameterKey);
    next.label = label;
    next.promptText = label;
  }

  if (patch.help !== undefined) {
    const cleaned = patch.help.trim();
    if (!cleaned || CREDENTIAL_WORD_RE.test(cleaned)) {
      delete next.help;
    } else {
      next.help = cleaned.slice(0, 1000);
    }
  }

  if ('default' in patch && !existing.required && !existing.type.endsWith('-ref')) {
    if (patch.default === undefined || patch.default === null) {
      delete next.default;
    } else {
      const cap: FieldMarkCapability = capability ?? {
        allowed: true,
        kind: 'text',
        parameterType: existing.type,
        choices: existing.constraints?.enum ?? undefined,
        min: existing.constraints?.min ?? undefined,
        max: existing.constraints?.max ?? undefined,
      };
      const normalized = normalizeDefaultForType(existing.type, patch.default, cap);
      if (normalized !== undefined) next.default = normalized;
    }
  }

  const nextParams = [...document.parameters];
  nextParams[idx] = next;
  return { ...document, parameters: nextParams };
}
