import type {
  BlueprintDocument,
  BlueprintParameter,
  BlueprintPreview,
  BlueprintSummary,
  BlueprintValue,
} from '../../types/blueprint';
export interface PrincipalLabelCandidate {
  id: string;
  kind?: string;
  handle?: string | null;
  displayName?: string | null;
}
import type { PhaseOption } from '../tasks/PhaseSelect';
import type { TaskFormValue } from '../tasks/TaskForm';
import type { TaskPriority, TaskStatus } from '../../types/task';
import { getTaskGateArmOwnership, taskToFormValue } from './blueprintToMapGraph';

const PLACEHOLDER_GLOBAL_RE = /\{\{([a-z][a-z0-9_]*)\}\}/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BlueprintTileResolvedOverlay {
  shepherdHandle?: string | null;
  verifierHandle?: string | null;
  verificationNone?: boolean;
  deciderHandle?: string | null;
  disposition?: string | null;
  allParked?: boolean;
}

export interface BlueprintUseGateDetails {
  key: string;
  title: string;
  phase: string | null;
  decisionPrompt: string;
  decider: string;
  arms: Array<{ key: string; label: string; tasks: string[] }>;
  allParked?: boolean;
  disposition?: string | null;
}

function collectPlaceholdersInValue(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PLACEHOLDER_GLOBAL_RE.exec(value)) !== null) {
      out.add(match[1]);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPlaceholdersInValue(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectPlaceholdersInValue(entry, out);
    }
  }
}

export function isParameterValueEmpty(value: BlueprintValue | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  return false;
}

/**
 * Maps each Task or Human Gate local `key` to the set of `{{param}}` keys
 * referenced anywhere in that node's document fields.
 */
export function collectNodeParameterKeys(document: BlueprintDocument): Map<string, Set<string>> {
  const byNode = new Map<string, Set<string>>();
  for (const task of document.tasks ?? []) {
    const key = String(task.key ?? '');
    if (!key) continue;
    const refs = new Set<string>();
    collectPlaceholdersInValue(task, refs);
    byNode.set(key, refs);
  }
  for (const gate of document.humanGates ?? []) {
    const key = String(gate.key ?? '');
    if (!key) continue;
    const refs = new Set<string>();
    collectPlaceholdersInValue(gate, refs);
    byNode.set(key, refs);
  }
  return byNode;
}

/**
 * Counts how many unfilled `required` parameters each Task/Gate tile references.
 */
export function computeMustFillNodeCounts(
  document: BlueprintDocument,
  parameters: ReadonlyArray<BlueprintParameter>,
  values: Readonly<Record<string, BlueprintValue>>,
): Map<string, number> {
  const unfilledRequired = new Set(
    parameters
      .filter(param => Boolean(param.required) && isParameterValueEmpty(values[param.key]))
      .map(param => param.key),
  );
  const counts = new Map<string, number>();
  if (unfilledRequired.size === 0) return counts;

  const nodeRefs = collectNodeParameterKeys(document);
  for (const [nodeKey, paramKeys] of nodeRefs.entries()) {
    let count = 0;
    for (const paramKey of paramKeys) {
      if (unfilledRequired.has(paramKey)) count += 1;
    }
    if (count > 0) counts.set(nodeKey, count);
  }
  return counts;
}

/**
 * Returns the set of Task/Gate keys affected when `focusedParamKey` receives focus.
 */
export function computeHighlightedNodeKeys(
  document: BlueprintDocument,
  focusedParamKey: string | null,
): ReadonlySet<string> {
  if (!focusedParamKey) return new Set<string>();
  const highlighted = new Set<string>();
  const nodeRefs = collectNodeParameterKeys(document);
  for (const [nodeKey, paramKeys] of nodeRefs.entries()) {
    if (paramKeys.has(focusedParamKey)) highlighted.add(nodeKey);
  }
  return highlighted;
}

function readDeciderHandle(decider: unknown): string | null {
  if (typeof decider === 'string' && decider.trim()) return decider.trim();
  if (decider && typeof decider === 'object') {
    const record = decider as Record<string, unknown>;
    if (typeof record.handle === 'string' && record.handle.trim()) return record.handle.trim();
    if (typeof record.name === 'string' && record.name.trim()) return record.name.trim();
  }
  return null;
}

/**
 * Builds post-preview overlay metadata (resolved roles & gate dispositions)
 * and materialized tile titles for `BlueprintMap`.
 */
export function buildUseOverlayData(
  preview: BlueprintPreview | null,
): {
  resolvedOverlays: ReadonlyMap<string, BlueprintTileResolvedOverlay>;
  resolvedTitles: ReadonlyMap<string, string>;
} {
  const overlays = new Map<string, BlueprintTileResolvedOverlay>();
  const titles = new Map<string, string>();
  if (!preview?.plan) {
    return { resolvedOverlays: overlays, resolvedTitles: titles };
  }

  const gateKeys = new Set((preview.plan.humanGates ?? []).map(gate => String(gate.key ?? '')));

  for (const planTask of preview.plan.tasks ?? []) {
    const key = String(planTask.key ?? '');
    if (!key) continue;
    if (typeof planTask.title === 'string' && planTask.title.trim()) {
      titles.set(key, planTask.title);
    }
    if (gateKeys.has(key)) continue;

    const roles = (planTask.roles && typeof planTask.roles === 'object'
      ? planTask.roles
      : {}) as Record<string, unknown>;
    const shepherdHandle =
      typeof roles.shepherdHandle === 'string' && roles.shepherdHandle.trim()
        ? roles.shepherdHandle.trim()
        : typeof roles.shepherd === 'string' && roles.shepherd.trim()
          ? roles.shepherd.trim()
          : null;
    const verifierHandle =
      typeof roles.verifierHandle === 'string' && roles.verifierHandle.trim()
        ? roles.verifierHandle.trim()
        : typeof roles.verifier === 'string' && roles.verifier.trim()
          ? roles.verifier.trim()
          : null;

    overlays.set(key, {
      shepherdHandle,
      verifierHandle,
      verificationNone: planTask.verificationNone === true,
    });
  }

  for (const planGate of preview.plan.humanGates ?? []) {
    const key = String(planGate.key ?? '');
    if (!key) continue;
    if (typeof planGate.title === 'string' && planGate.title.trim()) {
      titles.set(key, String(planGate.title));
    }
    overlays.set(key, {
      deciderHandle: readDeciderHandle(planGate.decider),
      disposition: typeof planGate.disposition === 'string' ? planGate.disposition : null,
      allParked: planGate.allParked === true,
    });
  }

  return { resolvedOverlays: overlays, resolvedTitles: titles };
}

/**
 * Builds `PhaseOption[]` purely from `blueprint.document` and optional `preview.plan`
 * with zero network fetches.
 */
export function buildUsePhaseOptions(
  document: BlueprintDocument,
  preview: BlueprintPreview | null,
): PhaseOption[] {
  const byId = new Map<string, PhaseOption>();
  const docPhases = document.phases ?? [];
  docPhases.forEach((phase, idx) => {
    const id = String(phase.key ?? '');
    if (!id) return;
    byId.set(id, {
      id,
      name: String(phase.name || phase.key || `Phase ${idx + 1}`),
      status: 'active',
      position: idx,
    });
  });

  if (preview?.plan?.phases) {
    preview.plan.phases.forEach((phase, idx) => {
      const id = String(phase.key ?? phase.id ?? '');
      if (!id) return;
      byId.set(id, {
        id,
        name: String(phase.name || phase.key || id),
        status: 'active',
        position: byId.get(id)?.position ?? idx,
      });
    });
  }

  return [...byId.values()];
}

function textList(raw: unknown): string {
  return Array.isArray(raw) ? raw.map(String).join('\n') : typeof raw === 'string' ? raw : '';
}

function toItems(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') return undefined;
  return [];
}

/**
 * Converts a Task in `BlueprintUse` to `TaskFormValue`, applying resolved
 * preview values when `preview?.plan` is available and gate-arm Shepherd lock rules.
 */
export function buildUseTaskFormValue(
  taskKey: string,
  document: BlueprintDocument,
  preview: BlueprintPreview | null,
): TaskFormValue | null {
  const docTask = (document.tasks ?? []).find(t => String(t.key) === taskKey);
  if (!docTask) return null;

  const base = taskToFormValue(docTask, document);
  const armOwnership = getTaskGateArmOwnership(document, taskKey);
  if (!preview?.plan) {
    if (armOwnership.controllingGate && !armOwnership.hasConflict && armOwnership.controllingGate.decider) {
      return { ...base, shepherdHandle: armOwnership.controllingGate.decider };
    }
    return base;
  }

  const planTask = (preview.plan.tasks ?? []).find(t => t.key === taskKey) as Record<string, unknown> | undefined;
  if (!planTask) return base;

  const roles = (planTask.roles && typeof planTask.roles === 'object' ? planTask.roles : {}) as Record<string, unknown>;
  const defaults = (planTask.defaults && typeof planTask.defaults === 'object' ? planTask.defaults : {}) as Record<string, unknown>;
  const service = (planTask.service && typeof planTask.service === 'object' ? planTask.service : null) as Record<string, unknown> | null;
  const exec = (defaults.executionProfile && typeof defaults.executionProfile === 'object'
    ? defaults.executionProfile
    : planTask.executionProfile && typeof planTask.executionProfile === 'object'
      ? planTask.executionProfile
      : null) as Record<string, unknown> | null;

  const serviceName =
    typeof service?.name === 'string'
      ? service.name
      : typeof exec?.service === 'string'
        ? exec.service
        : base.implementerServiceName;

  const shepherdHandle =
    typeof roles.shepherdHandle === 'string'
      ? roles.shepherdHandle
      : typeof roles.shepherd === 'string'
        ? roles.shepherd
        : typeof roles.shepherdPrincipalId === 'string'
          ? roles.shepherdPrincipalId
          : base.shepherdHandle;

  const verifierHandle =
    typeof roles.verifierHandle === 'string'
      ? roles.verifierHandle
      : typeof roles.verifier === 'string'
        ? roles.verifier
        : typeof roles.verifierPrincipalId === 'string'
          ? roles.verifierPrincipalId
          : base.verifierHandle;

  const phaseId =
    typeof planTask.phaseKey === 'string' && planTask.phaseKey
      ? planTask.phaseKey
      : typeof planTask.phase === 'string' && planTask.phase
        ? planTask.phase
        : typeof planTask.phaseId === 'string' && planTask.phaseId
          ? planTask.phaseId
          : base.phaseId;

  const subtasks = Array.isArray(planTask.subtasks)
    ? planTask.subtasks.map((sub, idx) => ({
        id: `resolved-sub-${idx}`,
        text: typeof sub === 'object' && sub && 'text' in sub ? String((sub as { text: unknown }).text ?? '') : String(sub ?? ''),
        completed: false,
        status: 'empty' as const,
      }))
    : base.subtasks;

  const projectName =
    preview.plan.project && typeof preview.plan.project.name === 'string'
      ? preview.plan.project.name
      : base.projectName;

  const executionProfile = exec
    ? {
        serviceId: typeof exec.serviceId === 'string' ? exec.serviceId : serviceName,
        options:
          exec.options && typeof exec.options === 'object' && !Array.isArray(exec.options)
            ? (exec.options as Record<string, string | number | boolean>)
            : {},
        ...(exec.parameters && typeof exec.parameters === 'object' && !Array.isArray(exec.parameters)
          ? { parameters: exec.parameters as Record<string, Record<string, string>> }
          : {}),
      }
    : base.executionProfile;

  return {
    ...base,
    title: typeof planTask.title === 'string' ? planTask.title : base.title,
    description: typeof planTask.description === 'string' ? planTask.description : base.description,
    definitionOfDone: planTask.definitionOfDone !== undefined ? textList(planTask.definitionOfDone) : base.definitionOfDone,
    definitionOfDoneItems: planTask.definitionOfDone !== undefined ? toItems(planTask.definitionOfDone) : base.definitionOfDoneItems,
    successCriteria: planTask.successCriteria !== undefined ? textList(planTask.successCriteria) : base.successCriteria,
    successCriteriaItems: planTask.successCriteria !== undefined ? toItems(planTask.successCriteria) : base.successCriteriaItems,
    constraints: planTask.constraints !== undefined ? textList(planTask.constraints) : base.constraints,
    constraintsItems: planTask.constraints !== undefined ? toItems(planTask.constraints) : base.constraintsItems,
    status: (planTask.status === 'todo' ? 'todo' : planTask.status === 'ideas' ? 'ideas' : base.status) as TaskStatus,
    priority: (typeof planTask.priority === 'string' ? planTask.priority : base.priority) as TaskPriority,
    projectName,
    phaseId,
    tags: Array.isArray(planTask.tags) ? planTask.tags.map(String).join(', ') : base.tags,
    personalityId:
      typeof defaults.personality === 'string'
        ? defaults.personality
        : typeof planTask.personalityId === 'string'
          ? planTask.personalityId
          : base.personalityId,
    model: typeof defaults.model === 'string' ? defaults.model : base.model,
    thinking: typeof planTask.thinking === 'string' ? planTask.thinking : base.thinking,
    maxRetries: defaults.maxRetries !== undefined ? (defaults.maxRetries as number | string) : base.maxRetries,
    executionProfile,
    subtasks,
    verificationNone: planTask.verificationNone === true,
    shepherdHandle,
    verifierHandle,
    implementerServiceName: serviceName,
  };
}

export function buildUseGateDetails(
  gateKey: string,
  document: BlueprintDocument,
  preview: BlueprintPreview | null,
): BlueprintUseGateDetails | null {
  const docGate = (document.humanGates ?? []).find(g => String(g.key) === gateKey);
  if (!docGate) return null;

  const planGate = preview?.plan?.humanGates?.find(g => g.key === gateKey);
  const planGateTask = preview?.plan?.tasks?.find(t => t.key === gateKey);
  const armsSource = Array.isArray(planGate?.arms)
    ? (planGate.arms as Record<string, unknown>[])
    : Array.isArray(docGate.arms)
      ? (docGate.arms as Record<string, unknown>[])
      : [];

  return {
    key: gateKey,
    title:
      typeof planGateTask?.title === 'string' && planGateTask.title
        ? planGateTask.title
        : String(docGate.title || gateKey),
    phase:
      typeof planGateTask?.phaseKey === 'string'
        ? planGateTask.phaseKey
        : typeof docGate.phase === 'string'
          ? docGate.phase
          : null,
    decisionPrompt: String(docGate.decisionPrompt ?? ''),
    decider: readDeciderHandle(planGate?.decider) ?? (typeof docGate.decider === 'string' ? docGate.decider : 'Unset'),
    arms: armsSource.map((arm, idx) => ({
      key: String(arm.key ?? `arm-${idx + 1}`),
      label: String(arm.label ?? arm.key ?? `Arm ${idx + 1}`),
      tasks: Array.isArray(arm.tasks) ? arm.tasks.map(String) : [],
    })),
    allParked: planGate?.allParked,
    disposition: typeof planGate?.disposition === 'string' ? planGate.disposition : null,
  };
}

export function isRawPrincipalUuid(value: string | null | undefined): boolean {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

/**
 * Resolves a friendly principal label from directory candidates without ever
 * leaking a raw UUID. Non-UUID identifiers (such as legacy test handles) pass
 * through only when `allowNonUuidRawFallback` is true.
 */
export function resolvePrincipalDisplayLabel(
  principalId: string | null | undefined,
  principals?: ReadonlyArray<PrincipalLabelCandidate>,
  options?: { fallback?: string; allowNonUuidRawFallback?: boolean },
): string {
  const fallback = options?.fallback ?? 'Owner undisclosed';
  if (typeof principalId !== 'string') return fallback;
  const trimmedId = principalId.trim();
  if (!trimmedId) return fallback;
  const targetId = trimmedId.toLowerCase();
  if (principals && principals.length > 0) {
    const found = principals.find(p => p.id.toLowerCase() === targetId);
    if (found) {
      const label = (found.displayName || found.handle || '').trim();
      if (label && !UUID_RE.test(label)) {
        return found.kind === 'group' ? `${label} (Group)` : label;
      }
    }
  }
  if (options?.allowNonUuidRawFallback && !UUID_RE.test(trimmedId)) {
    return trimmedId;
  }
  return fallback;
}

/**
 * Resolves a human-readable Blueprint owner name without ever exposing a raw UUID.
 */
export function resolveBlueprintOwnerDisplayName(
  blueprint: BlueprintSummary,
  principals?: ReadonlyArray<PrincipalLabelCandidate>,
): string {
  if (typeof blueprint.ownerDisplayName === 'string') {
    const trimmed = blueprint.ownerDisplayName.trim();
    if (trimmed && !UUID_RE.test(trimmed)) {
      return blueprint.ownerKind === 'group' ? `${trimmed} (Group)` : trimmed;
    }
  }

  for (const candidateId of [blueprint.authorPrincipalId, blueprint.ownerPrincipalId]) {
    const resolved = resolvePrincipalDisplayLabel(candidateId, principals, { fallback: '' });
    if (resolved) return resolved;
  }

  return 'Owner undisclosed';
}