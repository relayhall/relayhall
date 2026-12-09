import {
  UNPHASED_BAND,
  uniqueMapEdges,
  type MapEdge,
  type MapGraph,
  type MapPhase,
  type MapTaskNode,
} from '../map/mapGraphModel';
import type { BlueprintDocument } from '../../types/blueprint';
import type { BlueprintRoleProfileFormValue, TaskFormValue } from '../tasks/TaskForm';
import type { TaskExecutionProfile, TaskPriority, TaskStatus } from '../../types/task';
import {
  isPlaceholderString,
  pruneOrphanedParameters,
  syncDocumentReferences,
  type BlueprintReferenceCatalog,
} from './blueprintMarks';

export const CHOSEN_AT_USE_LABEL = 'Chosen at use';

export interface BlueprintBandMeta {
  id: string;
  key: string | null;
  name: string;
  goal: string | null;
  isUnphased: boolean;
  bindingLabel: string | null;
}

const SLUG_VALID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function slugifyPrefix(prefix: string): string {
  const cleaned = prefix
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return SLUG_VALID.test(cleaned) ? cleaned : 'item';
}

/**
 * Exact client-side port of `expandedDependencies(document)` from
 * `backend/src/utils/blueprintDocument.ts:345-354`.
 */
export function expandedDependencies(document: BlueprintDocument): Array<{ task: string; dependsOn: string }> {
  const edges = new Map(
    (document.dependencies ?? []).map(edge => [`${edge.task}:${edge.dependsOn}`, { task: edge.task, dependsOn: edge.dependsOn }]),
  );
  for (const gate of document.humanGates ?? []) {
    const gateKey = String(gate.key ?? '');
    if (!gateKey) continue;
    const arms = Array.isArray(gate.arms) ? gate.arms : [];
    const reachable = new Set<string>(
      arms.flatMap((arm: Record<string, unknown>) =>
        Array.isArray(arm?.tasks) ? arm.tasks.map(t => String(t)) : [],
      ),
    );
    let changed = true;
    while (changed) {
      changed = false;
      for (const edge of document.dependencies ?? []) {
        if (reachable.has(edge.dependsOn) && !reachable.has(edge.task)) {
          reachable.add(edge.task);
          changed = true;
        }
      }
    }
    for (const task of reachable) {
      edges.set(`${task}:${gateKey}`, { task, dependsOn: gateKey });
    }
  }
  return [...edges.values()].sort(
    (a, b) => a.task.localeCompare(b.task) || a.dependsOn.localeCompare(b.dependsOn),
  );
}

/**
 * Returns a cycle node list if `expandedDependencies(document)` contains a cycle,
 * or `null` when the dependency graph is acyclic.
 */
export function findDependencyCycle(document: BlueprintDocument): string[] | null {
  const nodes = new Set<string>([
    ...(document.tasks ?? []).map(task => String(task.key ?? '')).filter(Boolean),
    ...(document.humanGates ?? []).map(gate => String(gate.key ?? '')).filter(Boolean),
  ]);
  const edges = expandedDependencies(document);
  for (const edge of edges) {
    if (edge.task === edge.dependsOn) return [edge.task, edge.dependsOn];
  }
  const depsOf = new Map<string, string[]>();
  for (const id of nodes) depsOf.set(id, []);
  for (const edge of edges) {
    if (!depsOf.has(edge.task)) depsOf.set(edge.task, []);
    depsOf.get(edge.task)!.push(edge.dependsOn);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      return start >= 0 ? [...stack.slice(start), id] : [id, id];
    }
    if (visited.has(id)) return null;
    visiting.add(id);
    stack.push(id);
    for (const dep of depsOf.get(id) ?? []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return null;
  };

  for (const id of nodes) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return null;
}

export function wouldCreateDependencyCycle(
  document: BlueprintDocument,
  taskKey: string,
  dependsOnKey: string,
): boolean {
  if (!taskKey || !dependsOnKey) return false;
  if (taskKey === dependsOnKey) return true;
  const candidate: BlueprintDocument = {
    ...document,
    dependencies: [
      ...(document.dependencies ?? []).filter(
        edge => !(edge.task === taskKey && edge.dependsOn === dependsOnKey),
      ),
      { task: taskKey, dependsOn: dependsOnKey },
    ],
  };
  return findDependencyCycle(candidate) !== null;
}

/**
 * Project display label for Blueprint map nodes.
 */
export function blueprintProjectLabel(document: BlueprintDocument): string {
  if (document.target?.mode === 'existing-project') {
    return CHOSEN_AT_USE_LABEL;
  }
  const project = document.target?.project;
  if (project && typeof project === 'object' && typeof project.name === 'string' && project.name.trim()) {
    return project.name.trim();
  }
  if (typeof document.blueprint?.name === 'string' && document.blueprint.name.trim()) {
    return document.blueprint.name.trim();
  }
  return 'New Project';
}

/**
 * Returns the ordered band descriptors for a Blueprint canvas, always including
 * declared `doc.phases` plus the `"No phase"` (`UNPHASED_BAND`) band.
 * On `existing-project` targets, the `"No phase"` band displays `"Chosen at use"`.
 */
export function blueprintBands(document: BlueprintDocument): BlueprintBandMeta[] {
  const existingTarget = document.target?.mode === 'existing-project';
  const declared: BlueprintBandMeta[] = (document.phases ?? []).map(phase => {
    const key = String(phase.key ?? '');
    return {
      id: key,
      key,
      name: String(phase.name || key),
      goal: typeof phase.goal === 'string' && phase.goal.trim() ? phase.goal.trim() : null,
      isUnphased: false,
      bindingLabel: existingTarget ? CHOSEN_AT_USE_LABEL : null,
    };
  });
  declared.push({
    id: UNPHASED_BAND,
    key: null,
    name: 'No phase',
    goal: null,
    isUnphased: true,
    bindingLabel: existingTarget ? CHOSEN_AT_USE_LABEL : null,
  });
  return declared;
}

/**
 * Pure adapter converting a `BlueprintDocument` into a `MapGraph` keyed
 * strictly by local keys (`task.key`, `gate.key`, `phase.key`), never UUIDs.
 */
export function blueprintToMapGraph(document: BlueprintDocument): MapGraph {
  const projectLabel = blueprintProjectLabel(document);
  const phases: MapPhase[] = (document.phases ?? []).map((phase, index) => ({
    id: String(phase.key ?? ''),
    name: String(phase.name || phase.key || ''),
    goal: typeof phase.goal === 'string' && phase.goal.trim() ? phase.goal.trim() : null,
    projectId: null,
    position: index,
  }));
  const phaseKeys = new Set(phases.map(phase => phase.id));

  const resolvePhaseId = (rawPhase: unknown): string | null =>
    typeof rawPhase === 'string' && phaseKeys.has(rawPhase) ? rawPhase : null;

  const taskNodes: MapTaskNode[] = (document.tasks ?? []).map(task => ({
    id: String(task.key ?? ''),
    title: String(task.title || task.key || ''),
    status: String(task.status || 'ideas'),
    priority: String(task.priority || 'normal'),
    project: projectLabel,
    phaseId: resolvePhaseId(task.phase),
    updated: '',
    nodeKind: 'task',
  }));

  const gateNodes: MapTaskNode[] = (document.humanGates ?? []).map(gate => ({
    id: String(gate.key ?? ''),
    title: String(gate.title || gate.key || ''),
    status: 'review',
    priority: 'normal',
    project: projectLabel,
    phaseId: resolvePhaseId(gate.phase),
    updated: '',
    nodeKind: 'gate',
  }));

  const explicitKeys = new Set(
    (document.dependencies ?? []).map(edge => `${edge.task}:${edge.dependsOn}`),
  );

  const explicitEdges: MapEdge[] = (document.dependencies ?? []).map(edge => ({
    from: edge.task,
    to: edge.dependsOn,
    kind: 'dependency',
  }));

  const implicitEdges: MapEdge[] = expandedDependencies(document)
    .filter(edge => !explicitKeys.has(`${edge.task}:${edge.dependsOn}`))
    .map(edge => ({
      from: edge.task,
      to: edge.dependsOn,
      kind: 'implicit-gate',
    }));

  return {
    nodes: [...taskNodes, ...gateNodes],
    edges: uniqueMapEdges([...explicitEdges, ...implicitEdges]),
    phases,
  };
}

export function existingDocumentKeys(document: BlueprintDocument): Set<string> {
  return new Set([
    ...(document.phases ?? []).map(phase => String(phase.key ?? '')),
    ...(document.tasks ?? []).map(task => String(task.key ?? '')),
    ...(document.humanGates ?? []).map(gate => String(gate.key ?? '')),
    ...(document.reports ?? []).map(report => String(report.key ?? '')),
  ]);
}

export function isValidBlueprintSlug(key: string): boolean {
  return key.length >= 1 && key.length <= 64 && SLUG_VALID.test(key);
}

export function nextUniqueKey(used: ReadonlySet<string>, prefix: string): string {
  const base = slugifyPrefix(prefix);
  let index = 1;
  while (used.has(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

export function addTaskToDocument(
  document: BlueprintDocument,
  options?: { phaseKey?: string | null; afterKey?: string | null },
): { document: BlueprintDocument; taskKey: string } {
  const used = existingDocumentKeys(document);
  const taskKey = nextUniqueKey(used, 'task');
  const afterKey = options?.afterKey ?? null;
  const afterNode = afterKey
    ? ([...(document.tasks ?? []), ...(document.humanGates ?? [])].find(n => String(n.key) === afterKey) ?? null)
    : null;
  const inheritedPhase =
    options?.phaseKey !== undefined
      ? options.phaseKey
      : typeof afterNode?.phase === 'string'
        ? afterNode.phase
        : null;

  const newTask: Record<string, unknown> = {
    key: taskKey,
    title: 'New Task',
    description: '',
    status: 'ideas',
    priority: 'normal',
    subtasks: [],
    tags: [],
    roles: {},
    defaults: {},
    ...(inheritedPhase ? { phase: inheritedPhase } : {}),
  };

  const nextDeps =
    afterKey && afterKey !== taskKey
      ? [...(document.dependencies ?? []), { task: taskKey, dependsOn: afterKey }]
      : [...(document.dependencies ?? [])];

  return {
    taskKey,
    document: {
      ...document,
      tasks: [...(document.tasks ?? []), newTask],
      dependencies: nextDeps,
    },
  };
}

export function deleteTaskFromDocument(document: BlueprintDocument, taskKey: string): BlueprintDocument {
  const nextTasks = (document.tasks ?? []).filter(task => String(task.key) !== taskKey);
  const nextDeps = (document.dependencies ?? []).filter(
    edge => edge.task !== taskKey && edge.dependsOn !== taskKey,
  );
  const nextGates: Record<string, unknown>[] = (document.humanGates ?? []).map(gate => {
    const arms = Array.isArray(gate.arms) ? gate.arms : [];
    return {
      ...gate,
      arms: arms.map((arm: Record<string, unknown>) => ({
        ...arm,
        tasks: Array.isArray(arm.tasks) ? arm.tasks.filter(k => String(k) !== taskKey) : [],
      })),
    };
  });
  const nextReports = (document.reports ?? []).map(report => ({
    ...report,
    tasks: Array.isArray(report.tasks) ? report.tasks.filter(k => String(k) !== taskKey) : [],
  }));
  const remainingNodeKeys = new Set([
    ...nextTasks.map(task => String(task.key)),
    ...nextGates.map(gate => String(gate.key ?? '')),
  ]);
  const nextReferences = (document.references ?? [])
    .map(ref => {
      if (!Array.isArray(ref.usedBy)) return ref;
      return {
        ...ref,
        usedBy: ref.usedBy.filter(k => String(k) !== taskKey && remainingNodeKeys.has(String(k))),
      };
    })
    .filter(ref => !Array.isArray(ref.usedBy) || ref.usedBy.length > 0);

  return syncDocumentReferences(
    pruneOrphanedParameters({
      ...document,
      tasks: nextTasks,
      dependencies: nextDeps,
      humanGates: nextGates,
      reports: nextReports,
      references: nextReferences,
    }),
  );
}

export function addDependencyEdge(
  document: BlueprintDocument,
  taskKey: string,
  dependsOnKey: string,
): { ok: true; document: BlueprintDocument } | { ok: false; error: string } {
  if (!taskKey || !dependsOnKey || taskKey === dependsOnKey) {
    return { ok: false, error: 'A Task cannot depend on itself.' };
  }
  const exists = (document.dependencies ?? []).some(
    edge => edge.task === taskKey && edge.dependsOn === dependsOnKey,
  );
  if (exists) {
    return { ok: true, document };
  }
  if (wouldCreateDependencyCycle(document, taskKey, dependsOnKey)) {
    return {
      ok: false,
      error: `Adding ${taskKey} -> ${dependsOnKey} would create a dependency cycle.`,
    };
  }
  return {
    ok: true,
    document: {
      ...document,
      dependencies: [...(document.dependencies ?? []), { task: taskKey, dependsOn: dependsOnKey }],
    },
  };
}

export function removeDependencyEdge(
  document: BlueprintDocument,
  taskKey: string,
  dependsOnKey: string,
): BlueprintDocument {
  return {
    ...document,
    dependencies: (document.dependencies ?? []).filter(
      edge => !(edge.task === taskKey && edge.dependsOn === dependsOnKey),
    ),
  };
}

export function setTaskDependencies(
  document: BlueprintDocument,
  taskKey: string,
  dependsOnKeys: readonly string[],
): { ok: true; document: BlueprintDocument } | { ok: false; error: string } {
  const uniqueDeps = [...new Set(dependsOnKeys.filter(k => k && k !== taskKey))];
  if (dependsOnKeys.includes(taskKey)) {
    return { ok: false, error: 'A Task cannot depend on itself.' };
  }
  const otherDeps = (document.dependencies ?? []).filter(edge => edge.task !== taskKey);
  const candidate: BlueprintDocument = {
    ...document,
    dependencies: [...otherDeps, ...uniqueDeps.map(dependsOn => ({ task: taskKey, dependsOn }))],
  };
  const cycle = findDependencyCycle(candidate);
  if (cycle) {
    return {
      ok: false,
      error: `Dependency cycle refused (${cycle.join(' -> ')}).`,
    };
  }
  return { ok: true, document: candidate };
}

export function moveTaskToPhase(
  document: BlueprintDocument,
  nodeKey: string,
  phaseKey: string | null,
): BlueprintDocument {
  const setPhase = (row: Record<string, unknown>) => {
    if (String(row.key) !== nodeKey) return row;
    if (!phaseKey) {
      const rest = { ...row };
      delete rest.phase;
      return rest;
    }
    return { ...row, phase: phaseKey };
  };
  return {
    ...document,
    tasks: (document.tasks ?? []).map(setPhase),
    humanGates: (document.humanGates ?? []).map(setPhase),
  };
}

export function addPhaseToDocument(
  document: BlueprintDocument,
  name?: string,
): { document: BlueprintDocument; phaseKey: string } {
  const used = new Set((document.phases ?? []).map(phase => String(phase.key ?? '')));
  const phaseKey = nextUniqueKey(used, 'phase');
  const nextIndex = (document.phases ?? []).length + 1;
  const phaseName = name?.trim() || `Phase ${nextIndex}`;
  return {
    phaseKey,
    document: {
      ...document,
      phases: [...(document.phases ?? []), { key: phaseKey, name: phaseName }],
    },
  };
}

export function renamePhaseInDocument(
  document: BlueprintDocument,
  phaseKey: string,
  name: string,
): BlueprintDocument {
  const trimmed = name.trim();
  if (!trimmed) return document;
  return {
    ...document,
    phases: (document.phases ?? []).map(phase =>
      String(phase.key) === phaseKey ? { ...phase, name: trimmed } : phase,
    ),
  };
}

export function reorderPhaseInDocument(
  document: BlueprintDocument,
  phaseKey: string,
  direction: 'up' | 'down',
): BlueprintDocument {
  const phases = [...(document.phases ?? [])];
  const index = phases.findIndex(phase => String(phase.key) === phaseKey);
  if (index < 0) return document;
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= phases.length) return document;
  const [moved] = phases.splice(index, 1);
  phases.splice(targetIndex, 0, moved);
  return { ...document, phases };
}

export function deletePhaseFromDocument(
  document: BlueprintDocument,
  phaseKey: string,
): BlueprintDocument {
  const clearPhase = (row: Record<string, unknown>) => {
    if (row.phase !== phaseKey) return row;
    const rest = { ...row };
    delete rest.phase;
    return rest;
  };
  return {
    ...document,
    phases: (document.phases ?? []).filter(phase => String(phase.key) !== phaseKey),
    tasks: (document.tasks ?? []).map(clearPhase),
    humanGates: (document.humanGates ?? []).map(clearPhase),
  };
}

export function emptyBlueprintRoleProfile(): BlueprintRoleProfileFormValue {
  return {
    serviceName: '',
    unitRef: '',
    personality: '',
    model: '',
    effort: '',
    executionProfile: null,
  };
}

function readBlueprintRoleProfile(
  raw: unknown,
): BlueprintRoleProfileFormValue {
  const rp = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
  if (!rp) return emptyBlueprintRoleProfile();
  const rpExec = (rp.executionProfile && typeof rp.executionProfile === 'object'
    ? rp.executionProfile
    : null) as Record<string, unknown> | null;
  const serviceName =
    (typeof rpExec?.service === 'string' && rpExec.service) ||
    (typeof rp.service === 'string' && rp.service) ||
    '';
  const unitRef =
    (typeof rp.unitRef === 'string' && rp.unitRef) ||
    (typeof rpExec?.unitRef === 'string' && rpExec.unitRef) ||
    '';
  const rawUnitInputs =
    (rpExec?.unitInputs && typeof rpExec.unitInputs === 'object' && !Array.isArray(rpExec.unitInputs)
      ? rpExec.unitInputs
      : rp.unitInputs && typeof rp.unitInputs === 'object' && !Array.isArray(rp.unitInputs)
        ? rp.unitInputs
        : null) as Record<string, string | number | boolean> | null;
  const hasUnitInputs = Boolean(rawUnitInputs && Object.keys(rawUnitInputs).length > 0);
  return {
    serviceName,
    unitRef,
    personality: typeof rp.personality === 'string' ? rp.personality : '',
    model: typeof rp.model === 'string' ? rp.model : '',
    effort: typeof rp.effort === 'string' ? rp.effort : '',
    executionProfile: rpExec
      ? {
          serviceId: serviceName,
          ...(unitRef ? { unitRef } : {}),
          options:
            rpExec.options && typeof rpExec.options === 'object' && !Array.isArray(rpExec.options)
              ? (rpExec.options as Record<string, string | number | boolean>)
              : {},
          ...(rpExec.parameters && typeof rpExec.parameters === 'object' && !Array.isArray(rpExec.parameters)
            ? { parameters: rpExec.parameters as Record<string, Record<string, string>> }
            : {}),
          ...(hasUnitInputs ? { unitInputs: rawUnitInputs! } : {}),
        }
      : serviceName && !isPlaceholderString(serviceName)
        ? { serviceId: serviceName, ...(unitRef ? { unitRef } : {}), options: {}, ...(hasUnitInputs ? { unitInputs: rawUnitInputs! } : {}) }
        : null,
  };
}

export function taskToFormValue(
  task: Record<string, unknown>,
  document: BlueprintDocument,
): TaskFormValue {
  const roles = (task.roles && typeof task.roles === 'object' ? task.roles : {}) as Record<string, unknown>;
  const defaults = (task.defaults && typeof task.defaults === 'object' ? task.defaults : {}) as Record<string, unknown>;
  const roleProfiles = (task.roleProfiles && typeof task.roleProfiles === 'object'
    ? task.roleProfiles
    : {}) as Record<string, unknown>;
  const implRp = readBlueprintRoleProfile(roleProfiles.implementer);
  const exec = (defaults.executionProfile && typeof defaults.executionProfile === 'object'
    ? defaults.executionProfile
    : null) as Record<string, unknown> | null;
  const serviceName =
    (typeof exec?.service === 'string' ? exec.service : '') ||
    implRp.serviceName;
  const unitRef =
    (typeof exec?.unitRef === 'string' ? exec.unitRef : '') ||
    implRp.unitRef;
  const execUnitInputs =
    exec?.unitInputs && typeof exec.unitInputs === 'object' && !Array.isArray(exec.unitInputs)
      ? (exec.unitInputs as Record<string, string | number | boolean>)
      : undefined;
  const effectiveExec: TaskExecutionProfile | null = exec
    ? {
        serviceId: serviceName,
        ...(unitRef ? { unitRef } : {}),
        options:
          exec.options && typeof exec.options === 'object' && !Array.isArray(exec.options)
            ? (exec.options as Record<string, string | number | boolean>)
            : {},
        ...(exec.parameters && typeof exec.parameters === 'object' && !Array.isArray(exec.parameters)
          ? { parameters: exec.parameters as Record<string, Record<string, string>> }
          : {}),
        ...(execUnitInputs && Object.keys(execUnitInputs).length > 0 ? { unitInputs: execUnitInputs } : {}),
      }
    : implRp.executionProfile;
  const projectName =
    document.target?.mode === 'new-project' &&
    document.target.project &&
    typeof document.target.project === 'object' &&
    typeof document.target.project.name === 'string'
      ? document.target.project.name
      : '';

  const textList = (raw: unknown): string =>
    Array.isArray(raw) ? raw.map(String).join('\n') : typeof raw === 'string' ? raw : '';

  const toItems = (raw: unknown): string[] | undefined => {
    if (Array.isArray(raw)) return raw.map(String);
    if (typeof raw === 'string') return undefined;
    return [];
  };

  return {
    title: String(task.title ?? ''),
    description: String(task.description ?? ''),
    definitionOfDone: textList(task.definitionOfDone),
    definitionOfDoneItems: toItems(task.definitionOfDone),
    successCriteria: textList(task.successCriteria),
    successCriteriaItems: toItems(task.successCriteria),
    constraints: textList(task.constraints),
    constraintsItems: toItems(task.constraints),
    status: (task.status === 'todo' ? 'todo' : 'ideas') as TaskStatus,
    priority: (typeof task.priority === 'string' ? task.priority : 'normal') as TaskPriority,
    projectName,
    phaseId: typeof task.phase === 'string' ? task.phase : '',
    tags: Array.isArray(task.tags) ? task.tags.map(String).join(', ') : '',
    dueAt: null,
    personalityId:
      (typeof defaults.personality === 'string' ? defaults.personality : '') ||
      implRp.personality,
    model:
      (typeof defaults.model === 'string' ? defaults.model : '') ||
      implRp.model,
    thinking:
      (typeof task.thinking === 'string' ? task.thinking : '') ||
      (typeof defaults.effort === 'string' ? defaults.effort : '') ||
      implRp.effort,
    maxRetries: defaults.maxRetries !== undefined ? (defaults.maxRetries as number | string) : undefined,
    executionProfile: effectiveExec,
    executionWarrantId: null,
    subtasks: Array.isArray(task.subtasks)
      ? task.subtasks.map((sub, idx) => ({
          id: `sub-${idx}`,
          text: typeof sub === 'object' && sub && 'text' in sub ? String((sub as { text: unknown }).text ?? '') : '',
          completed: false,
          status: 'empty' as const,
        }))
      : [],
    links: [],
    blockedReason: '',
    verifierPrincipalId: null,
    verificationNone: task.verification === 'none',
    shepherdHandle: typeof roles.shepherd === 'string' ? roles.shepherd : '',
    verifierHandle: typeof roles.verifier === 'string' ? roles.verifier : '',
    intendedAssigneeHandle: typeof roles.intendedAssignee === 'string' ? roles.intendedAssignee : '',
    implementerServiceName: serviceName,
    implementerUnitRef: unitRef,
    shepherdProfile: readBlueprintRoleProfile(roleProfiles.shepherd),
    verifierProfile: readBlueprintRoleProfile(roleProfiles.verifier),
  };
}

function serializeBlueprintRoleProfile(
  profile: BlueprintRoleProfileFormValue | undefined,
): Record<string, unknown> | null {
  if (!profile) return null;
  const out: Record<string, unknown> = {};
  const serviceName = profile.serviceName.trim();
  const unitRef = profile.unitRef.trim();
  const personality = profile.personality.trim();
  const model = profile.model.trim();
  const effort = profile.effort.trim();

  if (serviceName) {
    out.service = serviceName;
    if (!isPlaceholderString(serviceName)) {
      const unitInputs = profile.executionProfile?.unitInputs;
      const hasUnitInputs = Boolean(unitInputs && Object.keys(unitInputs).length > 0);
      out.executionProfile = {
        service: serviceName,
        ...(unitRef ? { unitRef } : {}),
        options: profile.executionProfile?.options ?? {},
        ...(profile.executionProfile?.parameters && Object.keys(profile.executionProfile.parameters).length > 0
          ? { parameters: profile.executionProfile.parameters }
          : {}),
        ...(hasUnitInputs ? { unitInputs } : {}),
      };
      if (unitRef) out.unitRef = unitRef;
      if (hasUnitInputs) out.unitInputs = unitInputs;
    }
  }
  if (personality) out.personality = personality;
  if (model) out.model = model;
  if (effort) out.effort = effort;

  return Object.keys(out).length > 0 ? out : null;
}

export function applyFormValueToTask(
  document: BlueprintDocument,
  taskKey: string,
  value: TaskFormValue,
  referenceCatalog?: BlueprintReferenceCatalog,
): BlueprintDocument {
  const existingTask = (document.tasks ?? []).find(t => String(t.key) === taskKey);
  if (!existingTask) return document;

  const parseLines = (text: string) =>
    text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const parseTags = (text: string) =>
    text.split(',').map(tag => tag.trim()).filter(Boolean);

  const existingRoles = (existingTask.roles && typeof existingTask.roles === 'object'
    ? existingTask.roles
    : {}) as Record<string, unknown>;
  const roles: Record<string, string> = {};
  if (typeof existingRoles.accountOwner === 'string' && existingRoles.accountOwner.trim()) {
    roles.accountOwner = existingRoles.accountOwner.trim();
  }
  if (value.intendedAssigneeHandle?.trim()) {
    roles.intendedAssignee = value.intendedAssigneeHandle.trim();
  }
  if (value.shepherdHandle.trim()) roles.shepherd = value.shepherdHandle.trim();
  if (!value.verificationNone && value.verifierHandle.trim()) roles.verifier = value.verifierHandle.trim();

  const defaults: Record<string, unknown> = {};
  if (value.maxRetries !== undefined && value.maxRetries !== '') {
    if (isPlaceholderString(value.maxRetries)) {
      defaults.maxRetries = value.maxRetries;
    } else {
      const parsed = Number(value.maxRetries);
      if (Number.isFinite(parsed)) {
        defaults.maxRetries = Math.min(10, Math.max(1, Math.round(parsed)));
      }
    }
  }
  const implementerService = value.implementerServiceName.trim();
  const implementerUnit = (value.implementerUnitRef ?? '').trim();
  const implementerUnitInputs =
    value.executionProfile?.unitInputs && Object.keys(value.executionProfile.unitInputs).length > 0
      ? value.executionProfile.unitInputs
      : undefined;
  if (implementerService) {
    defaults.executionProfile = {
      service: implementerService,
      ...(implementerUnit && !isPlaceholderString(implementerService) ? { unitRef: implementerUnit } : {}),
      options: value.executionProfile?.options ?? {},
      ...(value.executionProfile?.parameters ? { parameters: value.executionProfile.parameters } : {}),
      ...(implementerUnitInputs ? { unitInputs: implementerUnitInputs } : {}),
    };
  }
  if (value.personalityId.trim()) defaults.personality = value.personalityId.trim();
  if (value.model.trim()) defaults.model = value.model.trim();
  if (value.thinking.trim()) defaults.effort = value.thinking.trim();

  const existingRoleProfiles = (existingTask.roleProfiles && typeof existingTask.roleProfiles === 'object'
    ? existingTask.roleProfiles
    : {}) as Record<string, unknown>;
  const existingImplRp = (existingRoleProfiles.implementer && typeof existingRoleProfiles.implementer === 'object'
    ? existingRoleProfiles.implementer
    : null) as Record<string, unknown> | null;

  const roleProfiles: Record<string, unknown> = {};
  const implProfile: Record<string, unknown> = {};
  // Preserve explicit roleProfiles.implementer service/executionProfile if an imported doc set them directly
  // without defaults.executionProfile, while writing model/effort/personality to Kanban Task roleProfiles.implementer.
  if (existingImplRp && !(existingTask.defaults as Record<string, unknown> | undefined)?.executionProfile) {
    if (typeof existingImplRp.service === 'string' && existingImplRp.service) {
      implProfile.service = implementerService || existingImplRp.service;
    }
    if (existingImplRp.executionProfile && implementerService) {
      implProfile.executionProfile = {
        service: implementerService,
        ...(implementerUnit ? { unitRef: implementerUnit } : {}),
        options: value.executionProfile?.options ?? {},
        ...(value.executionProfile?.parameters ? { parameters: value.executionProfile.parameters } : {}),
        ...(implementerUnitInputs ? { unitInputs: implementerUnitInputs } : {}),
      };
      if (implementerUnit) implProfile.unitRef = implementerUnit;
      if (implementerUnitInputs) implProfile.unitInputs = implementerUnitInputs;
    }
  }
  if (value.personalityId.trim()) implProfile.personality = value.personalityId.trim();
  if (value.model.trim()) implProfile.model = value.model.trim();
  if (value.thinking.trim()) implProfile.effort = value.thinking.trim();
  if (Object.keys(implProfile).length > 0) roleProfiles.implementer = implProfile;

  const shepherdSerialized = serializeBlueprintRoleProfile(value.shepherdProfile);
  if (shepherdSerialized) roleProfiles.shepherd = shepherdSerialized;

  const verifierSerialized = value.verificationNone
    ? null
    : serializeBlueprintRoleProfile(value.verifierProfile);
  if (verifierSerialized) roleProfiles.verifier = verifierSerialized;

  const nextStatus: TaskStatus = value.verificationNone ? 'todo' : (value.status === 'todo' ? 'todo' : 'ideas');
  const nextTask: Record<string, unknown> = {
    ...existingTask,
    key: taskKey,
    title: value.title,
    description: value.description,
    status: nextStatus,
    priority: value.priority,
    tags: parseTags(value.tags),
    subtasks: value.subtasks.map(sub => ({ text: sub.text })).filter(sub => sub.text.trim().length > 0),
    roles,
    defaults,
  };
  if (Object.keys(roleProfiles).length > 0) nextTask.roleProfiles = roleProfiles;
  else delete nextTask.roleProfiles;

  if (value.phaseId) nextTask.phase = value.phaseId;
  else delete nextTask.phase;

  if (value.thinking) nextTask.thinking = value.thinking;
  else delete nextTask.thinking;

  const assignListOrText = (
    field: 'definitionOfDone' | 'successCriteria' | 'constraints',
    items: string[] | undefined,
    textVal: string | undefined,
  ) => {
    if (items !== undefined) {
      if (items.length > 0) nextTask[field] = items;
      else delete nextTask[field];
      return;
    }
    const raw = textVal ?? '';
    if (isPlaceholderString(raw) || (typeof existingTask[field] === 'string' && raw.trim())) {
      nextTask[field] = raw;
      return;
    }
    const lines = parseLines(raw);
    if (lines.length) nextTask[field] = lines;
    else delete nextTask[field];
  };

  assignListOrText('definitionOfDone', value.definitionOfDoneItems, value.definitionOfDone);
  assignListOrText('successCriteria', value.successCriteriaItems, value.successCriteria);
  assignListOrText('constraints', value.constraintsItems, value.constraints);

  if (value.verificationNone) nextTask.verification = 'none';
  else delete nextTask.verification;

  const nextTasks = (document.tasks ?? []).map(t => (String(t.key) === taskKey ? nextTask : t));
  return syncDocumentReferences(
    pruneOrphanedParameters({
      ...document,
      tasks: nextTasks,
    }),
    referenceCatalog,
  );
}


export interface GateArmOwnership {
  gates: Array<{ key: string; title: string; decider: string }>;
  controllingGate: { key: string; title: string; decider: string } | null;
  hasConflict: boolean;
  distinctDeciders: string[];
}

export function getTaskGateArmOwnership(document: BlueprintDocument, taskKey: string): GateArmOwnership {
  const gates: Array<{ key: string; title: string; decider: string }> = [];
  for (const gate of document.humanGates ?? []) {
    const gateKey = String(gate.key ?? '');
    if (!gateKey) continue;
    const arms = Array.isArray(gate.arms) ? gate.arms : [];
    const claimsTask = arms.some(
      (arm: Record<string, unknown>) =>
        Array.isArray(arm?.tasks) && arm.tasks.some(entry => String(entry) === taskKey),
    );
    if (claimsTask) {
      gates.push({
        key: gateKey,
        title: String(gate.title || gateKey),
        decider: typeof gate.decider === 'string' ? gate.decider : '',
      });
    }
  }
  const distinctDeciders = [...new Set(gates.map(g => g.decider.trim()))];
  return {
    gates,
    controllingGate: gates[0] ?? null,
    hasConflict: gates.length > 1 && distinctDeciders.length > 1,
    distinctDeciders,
  };
}

export function addGateToDocument(
  document: BlueprintDocument,
  options?: { phaseKey?: string | null; defaultDecider?: string | null },
): { document: BlueprintDocument; gateKey: string } {
  const used = existingDocumentKeys(document);
  const gateKey = nextUniqueKey(used, 'gate');
  let nextParameters = [...(document.parameters ?? [])];
  const candidateDecider = typeof options?.defaultDecider === 'string' ? options.defaultDecider.trim() : '';
  let decider = '';

  if (candidateDecider && candidateDecider.length <= 68 && !isPlaceholderString(candidateDecider)) {
    decider = candidateDecider;
  } else {
    const usedParamKeys = new Set(nextParameters.map(p => p.key));
    let paramKey = `${gateKey.replace(/-/g, '_')}_decider`;
    let suffix = 2;
    while (usedParamKeys.has(paramKey)) {
      paramKey = `${gateKey.replace(/-/g, '_')}_decider_${suffix}`;
      suffix += 1;
    }
    nextParameters = [
      ...nextParameters,
      {
        key: paramKey,
        label: 'Gate decider',
        promptText: 'Gate decider',
        type: 'principal-ref',
        required: true,
      },
    ];
    decider = `{{${paramKey}}}`;
  }

  const newGate: Record<string, unknown> = {
    key: gateKey,
    title: 'Human Gate',
    ...(options?.phaseKey ? { phase: options.phaseKey } : {}),
    decisionPrompt: 'Review and decide next steps.',
    decider,
    arms: [{ key: 'approve', label: 'Approve', tasks: [] }],
  };

  return {
    gateKey,
    document: syncDocumentReferences({
      ...document,
      parameters: nextParameters,
      humanGates: [...(document.humanGates ?? []), newGate],
    }),
  };
}

export function deleteGateFromDocument(document: BlueprintDocument, gateKey: string): BlueprintDocument {
  const nextGates = (document.humanGates ?? []).filter(gate => String(gate.key) !== gateKey);
  const nextDeps = (document.dependencies ?? []).filter(
    edge => edge.task !== gateKey && edge.dependsOn !== gateKey,
  );
  const nextReports = (document.reports ?? []).map(report => ({
    ...report,
    tasks: Array.isArray(report.tasks) ? report.tasks.filter(k => String(k) !== gateKey) : [],
  }));
  const remainingNodeKeys = new Set([
    ...(document.tasks ?? []).map(task => String(task.key ?? '')),
    ...nextGates.map(gate => String(gate.key ?? '')),
  ]);
  const nextReferences = (document.references ?? [])
    .map(ref => {
      if (!Array.isArray(ref.usedBy)) return ref;
      return {
        ...ref,
        usedBy: ref.usedBy.filter(k => String(k) !== gateKey && remainingNodeKeys.has(String(k))),
      };
    })
    .filter(ref => !Array.isArray(ref.usedBy) || ref.usedBy.length > 0);

  return syncDocumentReferences(
    pruneOrphanedParameters({
      ...document,
      humanGates: nextGates,
      dependencies: nextDeps,
      reports: nextReports,
      references: nextReferences,
    }),
  );
}

export function renameGateKeyInDocument(
  document: BlueprintDocument,
  oldKey: string,
  rawNewKey: string,
): { ok: true; document: BlueprintDocument; gateKey: string } | { ok: false; error: string } {
  const newKey = rawNewKey.trim();
  if (newKey === oldKey) return { ok: true, document, gateKey: oldKey };
  if (!isValidBlueprintSlug(newKey)) {
    return { ok: false, error: 'Gate key must be a lowercase kebab-case slug (1-64 chars).' };
  }
  const used = existingDocumentKeys(document);
  if (used.has(newKey)) {
    return { ok: false, error: `Key "${newKey}" is already used in this Blueprint.` };
  }
  const nextGates = (document.humanGates ?? []).map(gate =>
    String(gate.key) === oldKey ? { ...gate, key: newKey } : gate,
  );
  const nextDeps = (document.dependencies ?? []).map(edge => ({
    task: edge.task === oldKey ? newKey : edge.task,
    dependsOn: edge.dependsOn === oldKey ? newKey : edge.dependsOn,
  }));
  const nextReports = (document.reports ?? []).map(report => ({
    ...report,
    tasks: Array.isArray(report.tasks)
      ? report.tasks.map(k => (String(k) === oldKey ? newKey : String(k)))
      : [],
  }));
  const nextRefs = (document.references ?? []).map(ref =>
    Array.isArray(ref.usedBy)
      ? { ...ref, usedBy: ref.usedBy.map(k => (String(k) === oldKey ? newKey : String(k))) }
      : ref,
  );
  return {
    ok: true,
    gateKey: newKey,
    document: syncDocumentReferences({
      ...document,
      humanGates: nextGates,
      dependencies: nextDeps,
      reports: nextReports,
      references: nextRefs,
    }),
  };
}

export function updateGateInDocument(
  document: BlueprintDocument,
  gateKey: string,
  patch: Partial<{ title: string; decisionPrompt: string; decider: string; phase: string | null }>,
): BlueprintDocument {
  const claimedTaskKeys = new Set<string>();
  const nextGates = (document.humanGates ?? []).map(gate => {
    if (String(gate.key) !== gateKey) return gate;
    const nextGate: Record<string, unknown> = { ...gate, ...patch };
    if (patch.phase === null || patch.phase === '') {
      delete nextGate.phase;
    }
    if (patch.decider !== undefined && Array.isArray(nextGate.arms)) {
      for (const arm of nextGate.arms as Array<Record<string, unknown>>) {
        if (Array.isArray(arm?.tasks)) {
          for (const tk of arm.tasks) claimedTaskKeys.add(String(tk));
        }
      }
    }
    return nextGate;
  });
  let nextTasks = document.tasks ?? [];
  if (patch.decider !== undefined && claimedTaskKeys.size > 0) {
    const newDecider = patch.decider.trim();
    nextTasks = nextTasks.map(task => {
      if (!claimedTaskKeys.has(String(task.key ?? ''))) return task;
      const roles = (task.roles && typeof task.roles === 'object'
        ? { ...(task.roles as Record<string, unknown>) }
        : {}) as Record<string, unknown>;
      if (typeof roles.shepherd === 'string' && roles.shepherd.trim() && roles.shepherd.trim() !== newDecider) {
        delete roles.shepherd;
        return { ...task, roles };
      }
      return task;
    });
  }
  return syncDocumentReferences(
    pruneOrphanedParameters({
      ...document,
      tasks: nextTasks,
      humanGates: nextGates,
    }),
  );
}

export function addGateArm(
  document: BlueprintDocument,
  gateKey: string,
): { document: BlueprintDocument; armKey: string } {
  let createdArmKey = 'arm-1';
  const nextGates = (document.humanGates ?? []).map(gate => {
    if (String(gate.key) !== gateKey) return gate;
    const arms = Array.isArray(gate.arms) ? (gate.arms as Record<string, unknown>[]) : [];
    const used = new Set(arms.map(a => String(a.key ?? '')));
    createdArmKey = nextUniqueKey(used, 'arm');
    return {
      ...gate,
      arms: [...arms, { key: createdArmKey, label: `Option ${arms.length + 1}`, tasks: [] }],
    };
  });
  return {
    armKey: createdArmKey,
    document: { ...document, humanGates: nextGates },
  };
}

export function deleteGateArm(
  document: BlueprintDocument,
  gateKey: string,
  armIndex: number,
): { ok: true; document: BlueprintDocument } | { ok: false; error: string } {
  const gate = (document.humanGates ?? []).find(g => String(g.key) === gateKey);
  const arms = Array.isArray(gate?.arms) ? (gate.arms as Record<string, unknown>[]) : [];
  if (arms.length <= 1) {
    return { ok: false, error: 'A Human Gate must have at least one arm.' };
  }
  const nextGates = (document.humanGates ?? []).map(g => {
    if (String(g.key) !== gateKey) return g;
    const gArms = Array.isArray(g.arms) ? (g.arms as Record<string, unknown>[]) : [];
    return { ...g, arms: gArms.filter((_, idx) => idx !== armIndex) };
  });
  return {
    ok: true,
    document: pruneOrphanedParameters({ ...document, humanGates: nextGates }),
  };
}

export function updateGateArmMeta(
  document: BlueprintDocument,
  gateKey: string,
  armIndex: number,
  patch: Partial<{ key: string; label: string }>,
): { ok: true; document: BlueprintDocument } | { ok: false; error: string } {
  const gate = (document.humanGates ?? []).find(g => String(g.key) === gateKey);
  const arms = Array.isArray(gate?.arms) ? (gate.arms as Record<string, unknown>[]) : [];
  if (armIndex < 0 || armIndex >= arms.length) {
    return { ok: false, error: 'Arm not found.' };
  }
  if (patch.key !== undefined) {
    const trimmedKey = patch.key.trim();
    if (!isValidBlueprintSlug(trimmedKey)) {
      return { ok: false, error: 'Arm key must be a lowercase kebab-case slug.' };
    }
    const duplicate = arms.some((arm, idx) => idx !== armIndex && String(arm.key) === trimmedKey);
    if (duplicate) {
      return { ok: false, error: `Arm key "${trimmedKey}" already exists on this gate.` };
    }
  }
  const nextGates = (document.humanGates ?? []).map(g => {
    if (String(g.key) !== gateKey) return g;
    const gArms = Array.isArray(g.arms) ? (g.arms as Record<string, unknown>[]) : [];
    return {
      ...g,
      arms: gArms.map((arm, idx) => (idx === armIndex ? { ...arm, ...patch } : arm)),
    };
  });
  return { ok: true, document: { ...document, humanGates: nextGates } };
}

export function setGateArmTasks(
  document: BlueprintDocument,
  gateKey: string,
  armIndex: number,
  taskKeys: ReadonlyArray<string>,
): { ok: true; document: BlueprintDocument } | { ok: false; error: string } {
  const validTaskKeys = new Set((document.tasks ?? []).map(t => String(t.key ?? '')));
  for (const key of taskKeys) {
    if (!validTaskKeys.has(key)) {
      return { ok: false, error: 'Gate arms may only include Tasks, never the gate itself or another gate.' };
    }
  }
  const uniqueTasks = [...new Set(taskKeys)];
  const targetGate = (document.humanGates ?? []).find(g => String(g.key) === gateKey);
  const gateDecider = typeof targetGate?.decider === 'string' ? targetGate.decider : '';

  const nextGates = (document.humanGates ?? []).map(gate => {
    if (String(gate.key) !== gateKey) return gate;
    const arms = Array.isArray(gate.arms) ? (gate.arms as Record<string, unknown>[]) : [];
    return {
      ...gate,
      arms: arms.map((arm, idx) => (idx === armIndex ? { ...arm, tasks: uniqueTasks } : arm)),
    };
  });

  const addedSet = new Set(uniqueTasks);
  const nextTasks = (document.tasks ?? []).map(task => {
    if (!addedSet.has(String(task.key ?? ''))) return task;
    const roles = (task.roles && typeof task.roles === 'object' ? { ...(task.roles as Record<string, unknown>) } : {}) as Record<string, unknown>;
    if (typeof roles.shepherd === 'string' && roles.shepherd.trim() && roles.shepherd.trim() !== gateDecider.trim()) {
      delete roles.shepherd;
      return { ...task, roles };
    }
    return task;
  });

  const candidate: BlueprintDocument = {
    ...document,
    tasks: nextTasks,
    humanGates: nextGates,
  };
  const cycle = findDependencyCycle(candidate);
  if (cycle) {
    return {
      ok: false,
      error: `Arm task selection would create a dependency cycle (${cycle.join(' -> ')}).`,
    };
  }
  return {
    ok: true,
    document: syncDocumentReferences(pruneOrphanedParameters(candidate)),
  };
}

export function toggleGateArmTask(
  document: BlueprintDocument,
  gateKey: string,
  armIndex: number,
  taskKey: string,
): { ok: true; document: BlueprintDocument } | { ok: false; error: string } {
  const gate = (document.humanGates ?? []).find(g => String(g.key) === gateKey);
  const arms = Array.isArray(gate?.arms) ? (gate.arms as Record<string, unknown>[]) : [];
  const arm = arms[armIndex];
  if (!arm) return { ok: false, error: 'Arm not found.' };
  const current = Array.isArray(arm.tasks) ? arm.tasks.map(String) : [];
  const next = current.includes(taskKey)
    ? current.filter(k => k !== taskKey)
    : [...current, taskKey];
  return setGateArmTasks(document, gateKey, armIndex, next);
}

export function addReportToDocument(document: BlueprintDocument): { document: BlueprintDocument; reportKey: string } {
  const used = existingDocumentKeys(document);
  const reportKey = nextUniqueKey(used, 'report');
  const nextReport: Record<string, unknown> = {
    key: reportKey,
    title: 'Blueprint Report',
    summary: '',
    content: '',
    tasks: [],
    tags: [],
  };
  return {
    reportKey,
    document: {
      ...document,
      reports: [...(document.reports ?? []), nextReport],
    },
  };
}

export function deleteReportFromDocument(document: BlueprintDocument, reportIndex: number): BlueprintDocument {
  const nextReports = (document.reports ?? []).filter((_, idx) => idx !== reportIndex);
  return pruneOrphanedParameters({
    ...document,
    reports: nextReports,
  });
}
