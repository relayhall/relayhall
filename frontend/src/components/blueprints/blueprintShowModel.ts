import type {
  BlueprintDocument,
  BlueprintParameter,
  BlueprintValue,
} from '../../types/blueprint';
import { expandedDependencies } from './blueprintToMapGraph';

const PLACEHOLDER_GLOBAL_RE = /\{\{([a-z][a-z0-9_]*)\}\}/g;

export type VariableClassification =
  | 'required-input'
  | 'optional-input'
  | 'mixed'
  | 'fixed';

export interface ClassifiedParameter {
  key: string;
  label: string;
  promptText: string;
  help?: string;
  type: BlueprintParameter['type'];
  classification: 'required-input' | 'optional-input';
  classificationLabel: 'Required input' | 'Optional editable input';
  hasDefault: boolean;
  defaultDisplay: string | null;
  options: string[];
  constraintsSummary: string | null;
  usedIn: string[];
}

export interface InspectedFieldValue {
  rawText: string;
  classification: VariableClassification;
  classificationLabel: string;
  parameters: ClassifiedParameter[];
}

export interface BlueprintSequenceStep {
  step: number;
  nodes: Array<{
    key: string;
    title: string;
    nodeKind: 'task' | 'gate';
    phaseKey: string | null;
    phaseName: string;
    dependsOn: string[];
    unlocks: string[];
  }>;
}

export interface ShowTaskRoleSummary {
  roleKey: 'implementer' | 'shepherd' | 'verifier';
  roleLabel: string;
  identity: InspectedFieldValue | null;
  connector: InspectedFieldValue | null;
  unitRef: InspectedFieldValue | null;
  principalOrConnector: InspectedFieldValue | null;
  verificationNone?: boolean;
  model: InspectedFieldValue | null;
  effort: InspectedFieldValue | null;
  personality: InspectedFieldValue | null;
  executionOptions: Array<{ key: string; value: InspectedFieldValue }>;
}

export interface ShowTaskDetails {
  key: string;
  title: InspectedFieldValue;
  phase: InspectedFieldValue;
  status: string;
  priority: InspectedFieldValue;
  description: InspectedFieldValue | null;
  tags: string[];
  roles: ShowTaskRoleSummary[];
  maxRetries: InspectedFieldValue | null;
  definitionOfDone: InspectedFieldValue[];
  successCriteria: InspectedFieldValue[];
  constraints: InspectedFieldValue[];
  notes: InspectedFieldValue | null;
  subtasks: InspectedFieldValue[];
  references: string[];
  dependsOn: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }>;
  unlocks: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }>;
}

export interface ShowGateDetails {
  key: string;
  title: InspectedFieldValue;
  phase: InspectedFieldValue;
  decider: InspectedFieldValue;
  decisionPrompt: InspectedFieldValue;
  arms: Array<{
    key: string;
    label: InspectedFieldValue;
    tasks: Array<{ key: string; title: string }>;
  }>;
  dependsOn: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }>;
  unlocks: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }>;
}

export function formatBlueprintValue(value: BlueprintValue | unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function formatConstraintsSummary(constraints?: BlueprintParameter['constraints']): string | null {
  if (!constraints) return null;
  const parts: string[] = [];
  if (constraints.enum?.length) parts.push(`Options: ${constraints.enum.join(', ')}`);
  if (constraints.min !== undefined && constraints.min !== null) parts.push(`Min: ${constraints.min}`);
  if (constraints.max !== undefined && constraints.max !== null) parts.push(`Max: ${constraints.max}`);
  if (constraints.minLength !== undefined && constraints.minLength !== null) parts.push(`Min length: ${constraints.minLength}`);
  if (constraints.maxLength !== undefined && constraints.maxLength !== null) parts.push(`Max length: ${constraints.maxLength}`);
  if (constraints.pattern) parts.push(`Pattern: ${constraints.pattern}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function collectPlaceholderKeys(value: unknown): string[] {
  const found = new Set<string>();
  const walk = (item: unknown) => {
    if (typeof item === 'string') {
      PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PLACEHOLDER_GLOBAL_RE.exec(item)) !== null) {
        found.add(match[1]);
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const entry of item) walk(entry);
      return;
    }
    if (item && typeof item === 'object') {
      for (const entry of Object.values(item as Record<string, unknown>)) walk(entry);
    }
  };
  walk(value);
  return [...found];
}

export function classifyParameters(
  document: BlueprintDocument,
  parameters: ReadonlyArray<BlueprintParameter>,
): ClassifiedParameter[] {
  const effectiveParams = parameters.length > 0 ? parameters : (document.parameters ?? []);
  const usageMap = new Map<string, string[]>();
  const addUsage = (key: string, label: string) => {
    const list = usageMap.get(key) ?? [];
    if (!list.includes(label)) list.push(label);
    usageMap.set(key, list);
  };

  for (const key of collectPlaceholderKeys(document.target)) {
    addUsage(key, 'Target project');
  }
  for (const phase of document.phases ?? []) {
    for (const key of collectPlaceholderKeys(phase)) {
      addUsage(key, `Phase: ${String(phase.name || phase.key || '')}`);
    }
  }
  for (const task of document.tasks ?? []) {
    for (const key of collectPlaceholderKeys(task)) {
      addUsage(key, `Task: ${String(task.title || task.key || '')}`);
    }
  }
  for (const gate of document.humanGates ?? []) {
    for (const key of collectPlaceholderKeys(gate)) {
      addUsage(key, `Gate: ${String(gate.title || gate.key || '')}`);
    }
  }
  for (const report of document.reports ?? []) {
    for (const key of collectPlaceholderKeys(report)) {
      addUsage(key, `Report: ${String(report.title || report.key || '')}`);
    }
  }

  return [...effectiveParams]
    .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))
    .map(param => {
      const isRequired = Boolean(param.required);
      const defaultDisplay = formatBlueprintValue(param.default);
      return {
        key: param.key,
        label: param.label || param.key,
        promptText: param.promptText || param.label || param.key,
        help: param.help,
        type: param.type,
        classification: isRequired ? 'required-input' : 'optional-input',
        classificationLabel: isRequired ? 'Required input' : 'Optional editable input',
        hasDefault: defaultDisplay !== null,
        defaultDisplay,
        options: Array.isArray(param.constraints?.enum) ? [...param.constraints.enum] : [],
        constraintsSummary: formatConstraintsSummary(param.constraints),
        usedIn: usageMap.get(param.key) ?? [],
      };
    });
}

export function inspectFieldValue(
  raw: unknown,
  paramByKey: ReadonlyMap<string, ClassifiedParameter>,
): InspectedFieldValue {
  const rawText = raw === undefined || raw === null ? '' : String(raw);
  const keys = collectPlaceholderKeys(rawText);
  const matched = keys
    .map(k => paramByKey.get(k))
    .filter((p): p is ClassifiedParameter => Boolean(p));

  if (matched.length === 0) {
    return {
      rawText,
      classification: 'fixed',
      classificationLabel: 'Fixed value supplied by blueprint',
      parameters: [],
    };
  }

  const hasRequired = matched.some(p => p.classification === 'required-input');
  const hasOptional = matched.some(p => p.classification === 'optional-input');
  const stripped = rawText.replace(PLACEHOLDER_GLOBAL_RE, '').trim();

  if (matched.length === 1 && stripped.length === 0) {
    const only = matched[0];
    return {
      rawText,
      classification: only.classification,
      classificationLabel: only.classificationLabel,
      parameters: matched,
    };
  }

  if (hasRequired && !hasOptional && stripped.length === 0) {
    return {
      rawText,
      classification: 'required-input',
      classificationLabel: 'Required input',
      parameters: matched,
    };
  }

  if (!hasRequired && hasOptional && stripped.length === 0) {
    return {
      rawText,
      classification: 'optional-input',
      classificationLabel: 'Optional editable input',
      parameters: matched,
    };
  }

  return {
    rawText,
    classification: 'mixed',
    classificationLabel: hasRequired
      ? 'Blueprint template + required input'
      : 'Blueprint template + optional editable input',
    parameters: matched,
  };
}

export function buildBlueprintSequence(document: BlueprintDocument): BlueprintSequenceStep[] {
  const phaseNameByKey = new Map<string, string>();
  for (const phase of document.phases ?? []) {
    const key = String(phase.key ?? '');
    if (key) phaseNameByKey.set(key, String(phase.name || key));
  }

  const nodeMeta = new Map<string, { title: string; nodeKind: 'task' | 'gate'; phaseKey: string | null }>();
  const orderedKeys: string[] = [];

  for (const task of document.tasks ?? []) {
    const key = String(task.key ?? '');
    if (!key) continue;
    orderedKeys.push(key);
    nodeMeta.set(key, {
      title: String(task.title || key),
      nodeKind: 'task',
      phaseKey: typeof task.phase === 'string' && task.phase ? task.phase : null,
    });
  }
  for (const gate of document.humanGates ?? []) {
    const key = String(gate.key ?? '');
    if (!key) continue;
    orderedKeys.push(key);
    nodeMeta.set(key, {
      title: String(gate.title || key),
      nodeKind: 'gate',
      phaseKey: typeof gate.phase === 'string' && gate.phase ? gate.phase : null,
    });
  }

  const allEdges = expandedDependencies(document);
  const depsByNode = new Map<string, string[]>();
  const unlocksByNode = new Map<string, string[]>();
  for (const key of orderedKeys) {
    depsByNode.set(key, []);
    unlocksByNode.set(key, []);
  }
  for (const edge of allEdges) {
    if (!nodeMeta.has(edge.task) || !nodeMeta.has(edge.dependsOn)) continue;
    depsByNode.get(edge.task)!.push(edge.dependsOn);
    unlocksByNode.get(edge.dependsOn)!.push(edge.task);
  }

  const depthByNode = new Map<string, number>();
  const visiting = new Set<string>();
  const computeDepth = (key: string): number => {
    if (depthByNode.has(key)) return depthByNode.get(key)!;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    let maxParent = -1;
    for (const dep of depsByNode.get(key) ?? []) {
      maxParent = Math.max(maxParent, computeDepth(dep));
    }
    visiting.delete(key);
    const depth = maxParent + 1;
    depthByNode.set(key, depth);
    return depth;
  };

  for (const key of orderedKeys) computeDepth(key);

  const buckets = new Map<number, BlueprintSequenceStep['nodes']>();
  for (const key of orderedKeys) {
    const meta = nodeMeta.get(key)!;
    const depth = depthByNode.get(key) ?? 0;
    const list = buckets.get(depth) ?? [];
    list.push({
      key,
      title: meta.title,
      nodeKind: meta.nodeKind,
      phaseKey: meta.phaseKey,
      phaseName: meta.phaseKey ? (phaseNameByKey.get(meta.phaseKey) ?? meta.phaseKey) : 'No phase',
      dependsOn: depsByNode.get(key) ?? [],
      unlocks: unlocksByNode.get(key) ?? [],
    });
    buckets.set(depth, list);
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([depth, nodes]) => ({
      step: depth + 1,
      nodes,
    }));
}

function buildNodeLinkLists(
  nodeKey: string,
  document: BlueprintDocument,
): {
  dependsOn: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }>;
  unlocks: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }>;
} {
  const titleMap = new Map<string, { title: string; nodeKind: 'task' | 'gate' }>();
  for (const t of document.tasks ?? []) {
    const k = String(t.key ?? '');
    if (k) titleMap.set(k, { title: String(t.title || k), nodeKind: 'task' });
  }
  for (const g of document.humanGates ?? []) {
    const k = String(g.key ?? '');
    if (k) titleMap.set(k, { title: String(g.title || k), nodeKind: 'gate' });
  }

  const explicitSet = new Set(
    (document.dependencies ?? []).map(edge => `${edge.task}:${edge.dependsOn}`),
  );
  const allEdges = expandedDependencies(document);

  const dependsOn: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }> = [];
  const unlocks: Array<{ key: string; title: string; nodeKind: 'task' | 'gate'; implicit: boolean }> = [];

  for (const edge of allEdges) {
    if (edge.task === nodeKey) {
      const target = titleMap.get(edge.dependsOn);
      if (target) {
        dependsOn.push({
          key: edge.dependsOn,
          title: target.title,
          nodeKind: target.nodeKind,
          implicit: !explicitSet.has(`${edge.task}:${edge.dependsOn}`),
        });
      }
    }
    if (edge.dependsOn === nodeKey) {
      const target = titleMap.get(edge.task);
      if (target) {
        unlocks.push({
          key: edge.task,
          title: target.title,
          nodeKind: target.nodeKind,
          implicit: !explicitSet.has(`${edge.task}:${edge.dependsOn}`),
        });
      }
    }
  }

  return { dependsOn, unlocks };
}

function normalizeStringList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) return raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return [];
}

function extractExecutionOptions(
  exec: Record<string, unknown> | null,
  paramByKey: ReadonlyMap<string, ClassifiedParameter>,
  extraUnitInputs?: Record<string, unknown> | null,
): Array<{ key: string; value: InspectedFieldValue }> {
  const entries: Array<{ key: string; value: InspectedFieldValue }> = [];
  if (exec?.options && typeof exec.options === 'object' && !Array.isArray(exec.options)) {
    for (const [k, v] of Object.entries(exec.options as Record<string, unknown>)) {
      if (v !== undefined && v !== null && v !== '') {
        entries.push({ key: k, value: inspectFieldValue(v, paramByKey) });
      }
    }
  }
  if (exec?.parameters && typeof exec.parameters === 'object' && !Array.isArray(exec.parameters)) {
    for (const [optKey, paramMap] of Object.entries(exec.parameters as Record<string, unknown>)) {
      if (paramMap && typeof paramMap === 'object' && !Array.isArray(paramMap)) {
        for (const [pKey, pVal] of Object.entries(paramMap as Record<string, unknown>)) {
          if (pVal !== undefined && pVal !== null && pVal !== '') {
            entries.push({ key: `${optKey}.${pKey}`, value: inspectFieldValue(pVal, paramByKey) });
          }
        }
      }
    }
  }
  const unitInputsObj =
    (exec?.unitInputs && typeof exec.unitInputs === 'object' && !Array.isArray(exec.unitInputs)
      ? exec.unitInputs
      : extraUnitInputs && typeof extraUnitInputs === 'object' && !Array.isArray(extraUnitInputs)
        ? extraUnitInputs
        : null) as Record<string, unknown> | null;
  if (unitInputsObj) {
    for (const [k, v] of Object.entries(unitInputsObj)) {
      if (v !== undefined && v !== null && v !== '') {
        entries.push({ key: `unitInputs.${k}`, value: inspectFieldValue(v, paramByKey) });
      }
    }
  }
  return entries;
}

export function buildTaskShowDetails(
  taskKey: string,
  document: BlueprintDocument,
  paramByKey: ReadonlyMap<string, ClassifiedParameter>,
): ShowTaskDetails | null {
  const task = (document.tasks ?? []).find(t => String(t.key) === taskKey);
  if (!task) return null;

  const phaseNameByKey = new Map<string, string>();
  for (const phase of document.phases ?? []) {
    const k = String(phase.key ?? '');
    if (k) phaseNameByKey.set(k, String(phase.name || k));
  }

  const rawPhase = typeof task.phase === 'string' && task.phase ? task.phase : null;
  const phaseDisplay = rawPhase
    ? (phaseNameByKey.get(rawPhase) ?? rawPhase)
    : (document.target?.mode === 'existing-project' ? 'Chosen at use' : 'No phase');

  const roles = (task.roles && typeof task.roles === 'object' ? task.roles : {}) as Record<string, unknown>;
  const defaults = (task.defaults && typeof task.defaults === 'object' ? task.defaults : {}) as Record<string, unknown>;
  const roleProfiles = (task.roleProfiles && typeof task.roleProfiles === 'object'
    ? task.roleProfiles
    : {}) as Record<string, unknown>;
  const legacyExec = (defaults.executionProfile && typeof defaults.executionProfile === 'object'
    ? defaults.executionProfile
    : null) as Record<string, unknown> | null;

  const buildRoleSummary = (
    roleKey: 'implementer' | 'shepherd' | 'verifier',
    roleLabel: string,
  ): ShowTaskRoleSummary => {
    const rp = (roleProfiles[roleKey] && typeof roleProfiles[roleKey] === 'object'
      ? roleProfiles[roleKey]
      : null) as Record<string, unknown> | null;
    const rpExec = (rp?.executionProfile && typeof rp.executionProfile === 'object'
      ? rp.executionProfile
      : null) as Record<string, unknown> | null;

    if (roleKey === 'implementer') {
      const identityVal = typeof roles.intendedAssignee === 'string' ? roles.intendedAssignee : '';
      const connectorVal =
        (typeof rp?.service === 'string' && rp.service) ||
        (typeof rpExec?.service === 'string' && rpExec.service) ||
        (typeof legacyExec?.service === 'string' && legacyExec.service) ||
        '';
      const unitVal =
        (typeof rp?.unitRef === 'string' && rp.unitRef) ||
        (typeof rpExec?.unitRef === 'string' && rpExec.unitRef) ||
        (typeof legacyExec?.unitRef === 'string' && legacyExec.unitRef) ||
        '';
      const modelVal = (typeof rp?.model === 'string' && rp.model) || (typeof defaults.model === 'string' && defaults.model) || '';
      const effortVal =
        (typeof rp?.effort === 'string' && rp.effort) ||
        (typeof defaults.effort === 'string' && defaults.effort) ||
        (typeof task.thinking === 'string' && task.thinking) ||
        '';
      const personalityVal =
        (typeof rp?.personality === 'string' && rp.personality) ||
        (typeof defaults.personality === 'string' && defaults.personality) ||
        '';
      const identity = identityVal ? inspectFieldValue(identityVal, paramByKey) : null;
      const connector = connectorVal ? inspectFieldValue(connectorVal, paramByKey) : null;
      return {
        roleKey,
        roleLabel,
        identity,
        connector,
        unitRef: unitVal ? inspectFieldValue(unitVal, paramByKey) : null,
        principalOrConnector: connector ?? identity,
        model: modelVal ? inspectFieldValue(modelVal, paramByKey) : null,
        effort: effortVal ? inspectFieldValue(effortVal, paramByKey) : null,
        personality: personalityVal ? inspectFieldValue(personalityVal, paramByKey) : null,
        executionOptions: extractExecutionOptions(rpExec ?? legacyExec, paramByKey),
      };
    }

    const handleVal =
      roleKey === 'shepherd'
        ? (typeof roles.shepherd === 'string' ? roles.shepherd : '')
        : (typeof roles.verifier === 'string' ? roles.verifier : '');
    const connectorVal =
      (typeof rp?.service === 'string' && rp.service) ||
      (typeof rpExec?.service === 'string' && rpExec.service) ||
      '';
    const unitVal =
      (typeof rp?.unitRef === 'string' && rp.unitRef) ||
      (typeof rpExec?.unitRef === 'string' && rpExec.unitRef) ||
      '';
    const identity = handleVal ? inspectFieldValue(handleVal, paramByKey) : null;
    const connector = connectorVal ? inspectFieldValue(connectorVal, paramByKey) : null;
    const modelVal = typeof rp?.model === 'string' ? rp.model : '';
    const effortVal = typeof rp?.effort === 'string' ? rp.effort : '';
    const personalityVal = typeof rp?.personality === 'string' ? rp.personality : '';

    return {
      roleKey,
      roleLabel,
      identity,
      connector,
      unitRef: unitVal ? inspectFieldValue(unitVal, paramByKey) : null,
      principalOrConnector: identity ?? connector,
      verificationNone: roleKey === 'verifier' && task.verification === 'none',
      model: modelVal ? inspectFieldValue(modelVal, paramByKey) : null,
      effort: effortVal ? inspectFieldValue(effortVal, paramByKey) : null,
      personality: personalityVal ? inspectFieldValue(personalityVal, paramByKey) : null,
      executionOptions: extractExecutionOptions(rpExec, paramByKey, rp?.unitInputs as Record<string, unknown> | undefined),
    };
  };

  const { dependsOn, unlocks } = buildNodeLinkLists(taskKey, document);

  return {
    key: taskKey,
    title: inspectFieldValue(task.title ?? taskKey, paramByKey),
    phase: inspectFieldValue(phaseDisplay, paramByKey),
    status: String(task.status ?? 'ideas'),
    priority: inspectFieldValue(task.priority ?? 'normal', paramByKey),
    description: typeof task.description === 'string' && task.description.trim()
      ? inspectFieldValue(task.description, paramByKey)
      : null,
    tags: Array.isArray(task.tags) ? task.tags.map(String).filter(Boolean) : [],
    roles: [
      buildRoleSummary('implementer', 'Assignee / Implementer'),
      buildRoleSummary('shepherd', 'Shepherd'),
      buildRoleSummary('verifier', 'Verifier'),
    ],
    maxRetries: defaults.maxRetries !== undefined && defaults.maxRetries !== null
      ? inspectFieldValue(defaults.maxRetries, paramByKey)
      : null,
    definitionOfDone: normalizeStringList(task.definitionOfDone).map(item => inspectFieldValue(item, paramByKey)),
    successCriteria: normalizeStringList(task.successCriteria).map(item => inspectFieldValue(item, paramByKey)),
    constraints: normalizeStringList(task.constraints).map(item => inspectFieldValue(item, paramByKey)),
    notes: typeof task.notes === 'string' && task.notes.trim()
      ? inspectFieldValue(task.notes, paramByKey)
      : null,
    subtasks: Array.isArray(task.subtasks)
      ? task.subtasks
          .map(sub => (typeof sub === 'object' && sub && 'text' in sub ? String((sub as { text: unknown }).text ?? '') : String(sub ?? '')))
          .filter(Boolean)
          .map(text => inspectFieldValue(text, paramByKey))
      : [],
    references: Array.isArray(task.references) ? task.references.map(String).filter(Boolean) : [],
    dependsOn,
    unlocks,
  };
}

export function buildGateShowDetails(
  gateKey: string,
  document: BlueprintDocument,
  paramByKey: ReadonlyMap<string, ClassifiedParameter>,
): ShowGateDetails | null {
  const gate = (document.humanGates ?? []).find(g => String(g.key) === gateKey);
  if (!gate) return null;

  const phaseNameByKey = new Map<string, string>();
  for (const phase of document.phases ?? []) {
    const k = String(phase.key ?? '');
    if (k) phaseNameByKey.set(k, String(phase.name || k));
  }
  const taskTitleByKey = new Map<string, string>();
  for (const t of document.tasks ?? []) {
    const k = String(t.key ?? '');
    if (k) taskTitleByKey.set(k, String(t.title || k));
  }

  const rawPhase = typeof gate.phase === 'string' && gate.phase ? gate.phase : null;
  const phaseDisplay = rawPhase
    ? (phaseNameByKey.get(rawPhase) ?? rawPhase)
    : (document.target?.mode === 'existing-project' ? 'Chosen at use' : 'No phase');

  const rawArms = Array.isArray(gate.arms) ? (gate.arms as Array<Record<string, unknown>>) : [];
  const { dependsOn, unlocks } = buildNodeLinkLists(gateKey, document);

  return {
    key: gateKey,
    title: inspectFieldValue(gate.title ?? gateKey, paramByKey),
    phase: inspectFieldValue(phaseDisplay, paramByKey),
    decider: inspectFieldValue(gate.decider ?? '', paramByKey),
    decisionPrompt: inspectFieldValue(gate.decisionPrompt ?? gate.prompt ?? '', paramByKey),
    arms: rawArms.map(arm => {
      const armKey = String(arm.key ?? '');
      const armTasks = Array.isArray(arm.tasks) ? arm.tasks.map(String).filter(Boolean) : [];
      return {
        key: armKey,
        label: inspectFieldValue(arm.label ?? armKey, paramByKey),
        tasks: armTasks.map(tk => ({ key: tk, title: taskTitleByKey.get(tk) ?? tk })),
      };
    }),
    dependsOn,
    unlocks,
  };
}
