import { describe, expect, test } from 'vitest';
import {
  addDependencyEdge,
  addGateArm,
  addGateToDocument,
  addPhaseToDocument,
  addReportToDocument,
  addTaskToDocument,
  applyFormValueToTask,
  blueprintBands,
  blueprintToMapGraph,
  deleteGateArm,
  deleteGateFromDocument,
  deletePhaseFromDocument,
  deleteReportFromDocument,
  deleteTaskFromDocument,
  expandedDependencies,
  getTaskGateArmOwnership,
  moveTaskToPhase,
  removeDependencyEdge,
  renameGateKeyInDocument,
  renamePhaseInDocument,
  reorderPhaseInDocument,
  setGateArmTasks,
  setTaskDependencies,
  taskToFormValue,
  toggleGateArmTask,
  updateGateArmMeta,
  updateGateInDocument,
  wouldCreateDependencyCycle,
} from './blueprintToMapGraph';
import { UNPHASED_BAND } from '../map/mapGraphModel';
import type { BlueprintDocument } from '../../types/blueprint';

const baseDoc = (): BlueprintDocument => ({
  schemaVersion: 'rh.blueprint/1.0',
  blueprint: {
    key: 'incident-flow',
    version: 1,
    name: 'Incident Flow',
    summary: 'Handle incidents cleanly.',
    tags: ['incident'],
    provenance: 'human-authored',
  },
  parameters: [],
  references: [],
  target: { mode: 'new-project', project: { name: 'Incident Project' } },
  phases: [
    { key: 'triage', name: 'Triage', goal: 'Assess severity' },
    { key: 'resolve', name: 'Resolve' },
  ],
  tasks: [
    { key: 'assess', title: 'Assess', phase: 'triage', status: 'todo', priority: 'high', roles: {} },
    { key: 'mitigate', title: 'Mitigate', phase: 'resolve', status: 'ideas', priority: 'normal', roles: {} },
    { key: 'cleanup', title: 'Cleanup', status: 'ideas', priority: 'low', roles: {} },
  ],
  humanGates: [
    {
      key: 'approval-gate',
      title: 'Approve mitigation',
      phase: 'triage',
      decisionPrompt: 'Proceed with mitigation?',
      decider: 'owner',
      arms: [{ key: 'proceed', label: 'Proceed', tasks: ['mitigate'] }],
    },
  ],
  reports: [],
  dependencies: [{ task: 'cleanup', dependsOn: 'mitigate' }],
});

describe('blueprintToMapGraph', () => {
  test('maps tasks and humanGates keyed strictly by local key, never UUIDs', () => {
    const graph = blueprintToMapGraph(baseDoc());
    expect(graph.nodes.map(n => [n.id, n.nodeKind, n.phaseId, n.project])).toEqual([
      ['assess', 'task', 'triage', 'Incident Project'],
      ['mitigate', 'task', 'resolve', 'Incident Project'],
      ['cleanup', 'task', null, 'Incident Project'],
      ['approval-gate', 'gate', 'triage', 'Incident Project'],
    ]);
    expect(graph.phases).toEqual([
      { id: 'triage', name: 'Triage', goal: 'Assess severity', projectId: null, position: 0 },
      { id: 'resolve', name: 'Resolve', goal: null, projectId: null, position: 1 },
    ]);
  });

  test('marks No phase band as Chosen at use on existing-project targets', () => {
    const doc = baseDoc();
    doc.target = { mode: 'existing-project', project: '{{target_project}}' };
    doc.phases = [];
    doc.tasks[0].phase = '{{target_phase}}';
    const graph = blueprintToMapGraph(doc);
    expect(graph.nodes.every(n => n.project === 'Chosen at use')).toBe(true);
    expect(graph.nodes[0].phaseId).toBeNull();
    const bands = blueprintBands(doc);
    expect(bands).toEqual([
      {
        id: UNPHASED_BAND,
        key: null,
        name: 'No phase',
        goal: null,
        isUnphased: true,
        bindingLabel: 'Chosen at use',
      },
    ]);
  });

  test('computes explicit dependency edges and implicit-gate edges via expandedDependencies', () => {
    const doc = baseDoc();
    const expanded = expandedDependencies(doc);
    expect(expanded).toEqual([
      { task: 'cleanup', dependsOn: 'approval-gate' },
      { task: 'cleanup', dependsOn: 'mitigate' },
      { task: 'mitigate', dependsOn: 'approval-gate' },
    ]);

    const graph = blueprintToMapGraph(doc);
    expect(graph.edges).toEqual([
      { from: 'cleanup', to: 'mitigate', kind: 'dependency' },
      { from: 'cleanup', to: 'approval-gate', kind: 'implicit-gate' },
      { from: 'mitigate', to: 'approval-gate', kind: 'implicit-gate' },
    ]);
  });

  test('detects dependency cycles across explicit and gate-arm closure', () => {
    const doc = baseDoc();
    expect(wouldCreateDependencyCycle(doc, 'mitigate', 'cleanup')).toBe(true);
    expect(wouldCreateDependencyCycle(doc, 'approval-gate', 'cleanup')).toBe(true);
    expect(wouldCreateDependencyCycle(doc, 'approval-gate', 'assess')).toBe(false);

    const refused = addDependencyEdge(doc, 'approval-gate', 'cleanup');
    expect(refused.ok).toBe(false);

    const added = addDependencyEdge(doc, 'mitigate', 'assess');
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.document.dependencies).toContainEqual({ task: 'mitigate', dependsOn: 'assess' });
      const removed = removeDependencyEdge(added.document, 'mitigate', 'assess');
      expect(removed.dependencies).not.toContainEqual({ task: 'mitigate', dependsOn: 'assess' });
    }

    const panelRefused = setTaskDependencies(doc, 'mitigate', ['cleanup']);
    expect(panelRefused.ok).toBe(false);
  });

  test('task, phase, and form value mutations preserve invariants', () => {
    let doc = baseDoc();
    const added = addTaskToDocument(doc, { phaseKey: 'triage', afterKey: 'assess' });
    doc = added.document;
    const created = doc.tasks.find(t => t.key === added.taskKey)!;
    expect(created.roles).toEqual({});
    expect(created.phase).toBe('triage');
    expect(doc.dependencies).toContainEqual({ task: added.taskKey, dependsOn: 'assess' });

    const moved = moveTaskToPhase(doc, added.taskKey, null);
    expect(moved.tasks.find(t => t.key === added.taskKey)?.phase).toBeUndefined();

    const pAdded = addPhaseToDocument(moved, 'Verify');
    doc = renamePhaseInDocument(pAdded.document, pAdded.phaseKey, 'Verify & Ship');
    expect(doc.phases.at(-1)?.name).toBe('Verify & Ship');
    doc = reorderPhaseInDocument(doc, pAdded.phaseKey, 'up');
    expect(doc.phases[1].key).toBe(pAdded.phaseKey);

    doc = moveTaskToPhase(doc, added.taskKey, pAdded.phaseKey);
    doc = deletePhaseFromDocument(doc, pAdded.phaseKey);
    expect(doc.phases.some(p => p.key === pAdded.phaseKey)).toBe(false);
    expect(doc.tasks.find(t => t.key === added.taskKey)?.phase).toBeUndefined();

    const formVal = taskToFormValue(doc.tasks[0], doc);
    const updated = applyFormValueToTask(doc, 'assess', {
      ...formVal,
      title: 'Assess updated',
      shepherdHandle: 'alice',
      verificationNone: true,
    });
    expect(updated.tasks[0].title).toBe('Assess updated');
    expect(updated.tasks[0].roles).toEqual({ shepherd: 'alice' });
    expect(updated.tasks[0].verification).toBe('none');
    expect(updated.tasks[0].status).toBe('todo');
    expect(updated.references).toContainEqual({
      kind: 'principal',
      name: 'alice',
      requirement: 'required',
      usedBy: ['assess'],
    });

    const deleted = deleteTaskFromDocument(updated, 'assess');
    expect(deleted.tasks.some(t => t.key === 'assess')).toBe(false);
    expect(deleted.dependencies.some(e => e.task === 'assess' || e.dependsOn === 'assess')).toBe(false);
    expect(deleted.references.some(r => r.name === 'alice')).toBe(false);
  });

  test('gate add/delete/rename, arm task selection, cycle refusal, arm Shepherd ownership, and reports helpers', () => {
    let doc = baseDoc();
    doc.reports = [{ key: 'audit-rep', title: 'Audit', content: 'Body', tasks: ['approval-gate', 'assess'] }];
    doc.references = [
      { kind: 'principal', name: 'owner', requirement: 'required', usedBy: ['approval-gate'] },
    ];

    // Add gate with defaultDecider
    const addedGate = addGateToDocument(doc, { phaseKey: 'triage', defaultDecider: 'bob' });
    doc = addedGate.document;
    const newGate = doc.humanGates.find(g => g.key === addedGate.gateKey)!;
    expect(newGate.phase).toBe('triage');
    expect(newGate.decider).toBe('bob');
    expect(newGate.arms).toEqual([{ key: 'approve', label: 'Approve', tasks: [] }]);
    expect(doc.references).toContainEqual({
      kind: 'principal',
      name: 'bob',
      requirement: 'required',
      usedBy: [addedGate.gateKey],
    });

    // Add gate without defaultDecider -> creates principal-ref parameter with no default
    const paramGate = addGateToDocument(doc);
    doc = paramGate.document;
    const g2 = doc.humanGates.find(g => g.key === paramGate.gateKey)!;
    expect(String(g2.decider)).toMatch(/^\{\{.*\}\}$/);
    const g2Param = doc.parameters.find(p => `{{${p.key}}}` === g2.decider)!;
    expect(g2Param.type).toBe('principal-ref');
    expect('default' in g2Param).toBe(false);

    // Rename gate key cascades dependencies, reports, references
    const renamed = renameGateKeyInDocument(doc, 'approval-gate', 'release-gate');
    expect(renamed.ok).toBe(true);
    if (renamed.ok) doc = renamed.document;
    expect(doc.reports[0].tasks).toContain('release-gate');
    expect(doc.references.find(r => r.name === 'owner')?.usedBy).toEqual(['release-gate']);

    // Arm CRUD & task validation (never allow gate in arm.tasks; cycle refusal)
    const addedArm = addGateArm(doc, 'release-gate');
    doc = addedArm.document;
    const metaUpd = updateGateArmMeta(doc, 'release-gate', 1, { key: 'reject', label: 'Reject' });
    expect(metaUpd.ok).toBe(true);
    if (metaUpd.ok) doc = metaUpd.document;

    // Self or another gate cannot be added to arm.tasks
    const selfRefused = setGateArmTasks(doc, 'release-gate', 1, ['release-gate']);
    expect(selfRefused.ok).toBe(false);
    const otherGateRefused = setGateArmTasks(doc, 'release-gate', 1, [addedGate.gateKey]);
    expect(otherGateRefused.ok).toBe(false);

    // Cycle refusal: release-gate dependsOn assess, so adding assess to arm creates cycle
    const withDep = addDependencyEdge(doc, 'release-gate', 'assess');
    expect(withDep.ok).toBe(true);
    if (withDep.ok) doc = withDep.document;
    const armCycle = toggleGateArmTask(doc, 'release-gate', 1, 'assess');
    expect(armCycle.ok).toBe(false);

    // Arm Shepherd ownership & conflict detection
    const singleOwn = getTaskGateArmOwnership(doc, 'mitigate');
    expect(singleOwn.controllingGate?.key).toBe('release-gate');
    expect(singleOwn.hasConflict).toBe(false);

    const claimConflict = toggleGateArmTask(doc, addedGate.gateKey, 0, 'mitigate');
    expect(claimConflict.ok).toBe(true);
    if (claimConflict.ok) doc = claimConflict.document;
    const conflictOwn = getTaskGateArmOwnership(doc, 'mitigate');
    expect(conflictOwn.hasConflict).toBe(true);
    expect(conflictOwn.distinctDeciders).toEqual(['owner', 'bob']);

    // Deleting gate cleans dependencies, reports, references
    doc = deleteGateFromDocument(doc, 'release-gate');
    expect(doc.humanGates.some(g => g.key === 'release-gate')).toBe(false);
    expect(doc.dependencies.some(e => e.task === 'release-gate' || e.dependsOn === 'release-gate')).toBe(false);
    expect(doc.reports[0].tasks).toEqual(['assess']);
    expect(doc.references.some(r => r.name === 'owner')).toBe(false);

    // Delete arm enforces min 1 arm
    const delArmOk = deleteGateArm(doc, addedGate.gateKey, 0);
    expect(delArmOk.ok).toBe(false);

    // Changing gate.decider clears mismatched task.roles.shepherd on claimed arm tasks
    const baseForDecider = baseDoc();
    baseForDecider.tasks[1].roles = { shepherd: 'owner' };
    baseForDecider.references = [
      { kind: 'principal', name: 'owner', requirement: 'required', usedBy: ['mitigate', 'approval-gate'] },
    ];
    const updatedDecider = updateGateInDocument(baseForDecider, 'approval-gate', { decider: 'bob' });
    expect((updatedDecider.tasks[1].roles as Record<string, unknown>).shepherd).toBeUndefined();
    expect(updatedDecider.references).toEqual([
      { kind: 'principal', name: 'bob', requirement: 'required', usedBy: ['approval-gate'] },
    ]);

    // Report add & delete
    const repAdded = addReportToDocument(doc);
    expect(repAdded.document.reports.length).toBe(2);
    const repDeleted = deleteReportFromDocument(repAdded.document, 1);
    expect(repDeleted.reports.length).toBe(1);
  });
});
