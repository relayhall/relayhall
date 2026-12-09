import { describe, expect, test } from 'vitest';
import type { BlueprintDocument } from '../../types/blueprint';
import type { ConnectorDescriptor } from '../../hooks/useConnectorOptions';
import {
  buildServiceCatalogFromConnectors,
  canMarkBlueprintField,
  filterPortablePrincipals,
  getFieldMarkState,
  setFieldMark,
  syncDocumentReferences,
  updateParameterMetadata,
} from './blueprintMarks';

const baseDoc = (): BlueprintDocument => ({
  schemaVersion: 'rh.blueprint/1.0',
  blueprint: {
    key: 'marks-check',
    version: 1,
    name: 'Marks Check',
    summary: 'Test marks',
    tags: ['ops'],
    provenance: 'human-authored',
  },
  parameters: [],
  references: [],
  target: { mode: 'new-project', project: { name: 'Target Project' } },
  phases: [{ key: 'build', name: 'Build' }],
  tasks: [
    {
      key: 'inspect',
      title: 'Inspect evidence',
      description: 'Review all evidence',
      phase: 'build',
      status: 'todo',
      priority: 'high',
      thinking: 'medium',
      roles: {},
      defaults: { maxRetries: 3 },
      definitionOfDone: ['Evidence recorded'],
      successCriteria: ['Zero regressions'],
      constraints: ['No network writes'],
      subtasks: [{ text: 'Check logs' }],
    },
  ],
  humanGates: [
    {
      key: 'ship-gate',
      title: 'Approve ship',
      decisionPrompt: 'Ship release?',
      decider: 'alice',
      arms: [{ key: 'go', label: 'Go', tasks: ['inspect'] }],
    },
  ],
  reports: [],
  dependencies: [],
});

describe('blueprintMarks', () => {
  test('text, enum, and maxRetries transitions between Fixed, Can change, and Must fill', () => {
    let doc = baseDoc();

    // Description: Fixed -> Can change (preserves author default, required: false, type: 'text')
    doc = setFieldMark(doc, ['tasks', 0, 'description'], 'can-change', { label: 'Task description' });
    expect(doc.tasks[0].description).toBe('{{field_tasks_0_description}}');
    expect(doc.parameters).toEqual([
      {
        key: 'field_tasks_0_description',
        label: 'Task description',
        promptText: 'Task description',
        type: 'text',
        required: false,
        default: 'Review all evidence',
      },
    ]);
    expect(getFieldMarkState(doc, ['tasks', 0, 'description']).mark).toBe('can-change');

    // Update label, help, and default
    doc = updateParameterMetadata(doc, 'field_tasks_0_description', {
      label: 'Evidence summary',
      help: 'Provide concise evidence details',
      default: 'Updated default',
    });
    expect(doc.parameters[0]).toMatchObject({
      label: 'Evidence summary',
      promptText: 'Evidence summary',
      help: 'Provide concise evidence details',
      default: 'Updated default',
    });

    // Can change -> Must fill: omits default, sets required: true, preserves label/help
    doc = setFieldMark(doc, ['tasks', 0, 'description'], 'must-fill');
    expect(doc.tasks[0].description).toBe('{{field_tasks_0_description}}');
    expect(doc.parameters[0].required).toBe(true);
    expect('default' in doc.parameters[0]).toBe(false);
    expect(doc.parameters[0].label).toBe('Evidence summary');
    expect(doc.parameters[0].help).toBe('Provide concise evidence details');

    // Must fill -> Fixed: writes literal and prunes orphaned parameter
    doc = setFieldMark(doc, ['tasks', 0, 'description'], 'fixed', { literalValue: 'Final evidence' });
    expect(doc.tasks[0].description).toBe('Final evidence');
    expect(doc.parameters).toHaveLength(0);

    // Priority (enum)
    doc = setFieldMark(doc, ['tasks', 0, 'priority'], 'can-change');
    expect(doc.parameters[0]).toMatchObject({
      type: 'enum',
      required: false,
      default: 'high',
      constraints: { enum: ['urgent', 'high', 'normal', 'low', 'someday'] },
    });

    // maxRetries (integer bounded 1..10)
    doc = setFieldMark(doc, ['tasks', 0, 'defaults', 'maxRetries'], 'can-change');
    expect(doc.parameters[1]).toMatchObject({
      type: 'integer',
      required: false,
      default: 3,
      constraints: { min: 1, max: 10 },
    });
    doc = setFieldMark(doc, ['tasks', 0, 'defaults', 'maxRetries'], 'must-fill');
    expect(doc.parameters[1].required).toBe(true);
    expect('default' in doc.parameters[1]).toBe(false);
    expect(doc.parameters[1].constraints).toEqual({ min: 1, max: 10 });
  });

  test('reference fields omit default on Can change & Must fill and maintain/prune references[]', () => {
    let doc = syncDocumentReferences(baseDoc());
    expect(doc.references).toEqual([
      { kind: 'principal', name: 'alice', requirement: 'required', usedBy: ['ship-gate'] },
    ]);

    // Set fixed shepherd 'bob' and fixed verifier 'alice'
    doc = setFieldMark(doc, ['tasks', 0, 'roles', 'shepherd'], 'fixed', { literalValue: 'bob' });
    doc = setFieldMark(doc, ['tasks', 0, 'roles', 'verifier'], 'fixed', { literalValue: 'alice' });
    expect(doc.references).toEqual([
      { kind: 'principal', name: 'bob', requirement: 'required', usedBy: ['inspect'] },
      { kind: 'principal', name: 'alice', requirement: 'required', usedBy: ['inspect', 'ship-gate'] },
    ]);

    // Switch shepherd to Can change: -ref MUST omit default, and 'bob' is pruned from references[]
    doc = setFieldMark(doc, ['tasks', 0, 'roles', 'shepherd'], 'can-change', { label: 'Shepherd' });
    const shepherdParam = doc.parameters.find(p => p.key === 'field_tasks_0_roles_shepherd');
    expect(shepherdParam).toMatchObject({
      type: 'principal-ref',
      required: false,
      label: 'Shepherd',
    });
    expect('default' in shepherdParam!).toBe(false);
    expect(doc.references.some(r => r.name === 'bob')).toBe(false);

    // Switch verifier to Must fill: -ref MUST omit default, 'alice' stays only on 'ship-gate'
    doc = setFieldMark(doc, ['tasks', 0, 'roles', 'verifier'], 'must-fill');
    const verifierParam = doc.parameters.find(p => p.key === 'field_tasks_0_roles_verifier');
    expect(verifierParam?.required).toBe(true);
    expect('default' in verifierParam!).toBe(false);
    expect(doc.references).toEqual([
      { kind: 'principal', name: 'alice', requirement: 'required', usedBy: ['ship-gate'] },
    ]);

    // Fixed service ref pins minVersion and descriptorSha256 from service descriptor
    const descriptor: ConnectorDescriptor = {
      version: 4,
      contentHash: 'a'.repeat(64),
      retired: false,
      options: [{ key: 'region', type: 'string', label: 'Region' }],
    };
    const catalog = buildServiceCatalogFromConnectors(
      [{ id: 'svc-1', slug: 'runner', name: 'Runner Service', currentDescriptorVersion: 4 }],
      'Runner Service',
      descriptor,
    );
    doc = setFieldMark(doc, ['tasks', 0, 'defaults', 'executionProfile', 'service'], 'fixed', {
      literalValue: 'Runner Service',
      referenceCatalog: catalog,
    });
    expect(doc.references).toContainEqual({
      kind: 'service',
      name: 'Runner Service',
      requirement: 'required',
      usedBy: ['inspect'],
      minVersion: 4,
      descriptorSha256: 'a'.repeat(64),
    });

    // Parameterizing service ref removes service entry from references[] and omits default
    doc = setFieldMark(doc, ['tasks', 0, 'defaults', 'executionProfile', 'service'], 'can-change', {
      referenceCatalog: catalog,
    });
    expect(doc.references.some(r => r.kind === 'service')).toBe(false);
    const serviceParam = doc.parameters.find(p => p.type === 'service-ref');
    expect(serviceParam).toBeDefined();
    expect('default' in serviceParam!).toBe(false);

    // Fixed personality ref and phase ref
    doc = setFieldMark(doc, ['tasks', 0, 'defaults', 'personality'], 'fixed', { literalValue: 'generalist' });
    expect(doc.references).toContainEqual({
      kind: 'personality',
      name: 'generalist',
      requirement: 'required',
      usedBy: ['inspect'],
    });
    doc = setFieldMark(doc, ['tasks', 0, 'phase'], 'can-change');
    const phaseParam = doc.parameters.find(p => p.type === 'phase-ref');
    expect(phaseParam?.required).toBe(false);
    expect('default' in phaseParam!).toBe(false);
  });

  test('enforces allow-list and descriptor-driven string connector option rules', () => {
    const descriptor: ConnectorDescriptor = {
      version: 2,
      contentHash: 'b'.repeat(64),
      retired: false,
      options: [
        {
          key: 'branch',
          type: 'string',
          label: 'Branch',
          parameters: [
            { key: 'prefix', type: 'string', label: 'Prefix' },
            { key: 'depth', type: 'number', label: 'Depth' },
          ],
        },
        { key: 'retries', type: 'number', label: 'Retries' },
        { key: 'dryRun', type: 'boolean', label: 'Dry run' },
        { key: 'mode', type: 'enum', label: 'Mode', values: [{ value: 'fast' }] },
        { key: 'cred', type: 'secretReference', label: 'Credential', allowedReferences: ['gh'] },
      ],
    };

    // Disallowed non-substitutable fields
    expect(canMarkBlueprintField(['tasks', 0, 'status']).allowed).toBe(false);
    expect(canMarkBlueprintField(['tasks', 0, 'key']).allowed).toBe(false);
    expect(canMarkBlueprintField(['blueprint', 'name']).allowed).toBe(false);
    expect(canMarkBlueprintField(['references', 0, 'name']).allowed).toBe(false);
    expect(canMarkBlueprintField(['tasks', 0, 'tags']).allowed).toBe(false);
    expect(canMarkBlueprintField(['tasks', 0, 'tags', 0]).allowed).toBe(true);

    // target.project existing-project allows Can change / Must fill but forbids Fixed
    const targetCap = canMarkBlueprintField(['target', 'project'], { targetMode: 'existing-project' });
    expect(targetCap).toMatchObject({ allowed: true, parameterType: 'project-ref', fixedAllowed: false });
    expect(canMarkBlueprintField(['target', 'project'], { targetMode: 'new-project' }).allowed).toBe(false);
    expect(canMarkBlueprintField(['target', 'project', 'name'], { targetMode: 'new-project' }).allowed).toBe(true);

    // Connector options without descriptor are disabled
    expect(canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'options', 'branch']).allowed).toBe(false);

    // Connector string option & string nested param allowed; non-string disallowed
    expect(canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'options', 'branch'], { descriptor })).toMatchObject({
      allowed: true,
      parameterType: 'string',
    });
    expect(
      canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'parameters', 'branch', 'prefix'], { descriptor }),
    ).toMatchObject({ allowed: true, parameterType: 'string' });
    expect(
      canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'parameters', 'branch', 'depth'], { descriptor }).allowed,
    ).toBe(false);
    expect(
      canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'options', 'retries'], { descriptor }).allowed,
    ).toBe(false);
    expect(
      canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'options', 'dryRun'], { descriptor }).allowed,
    ).toBe(false);
    expect(
      canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'options', 'mode'], { descriptor }).allowed,
    ).toBe(false);
    expect(
      canMarkBlueprintField(['tasks', 0, 'defaults', 'executionProfile', 'options', 'cred'], { descriptor }).allowed,
    ).toBe(false);

    // Applying mark on a string connector option succeeds while non-string is a no-op
    let doc = baseDoc();
    doc.tasks[0].defaults = { executionProfile: { service: 'runner', options: { branch: 'main', retries: 2 }, parameters: { branch: { prefix: 'feat/' } } } };
    doc = setFieldMark(doc, ['tasks', 0, 'defaults', 'executionProfile', 'options', 'branch'], 'can-change', { descriptor });
    expect((doc.tasks[0].defaults as any).executionProfile.options.branch).toBe('{{field_tasks_0_defaults_executionprofile_options_branch}}');
    expect(doc.parameters[0]).toMatchObject({ type: 'string', required: false, default: 'main' });

    const beforeNoop = doc;
    doc = setFieldMark(doc, ['tasks', 0, 'defaults', 'executionProfile', 'options', 'retries'], 'must-fill', { descriptor });
    expect(doc).toBe(beforeNoop);
  });

  test('filterPortablePrincipals omits inactive principals, missing handles, and handles > 68 chars', () => {
    const filtered = filterPortablePrincipals([
      { id: '1', kind: 'human', handle: 'alice', displayName: 'Alice', status: 'active' },
      { id: '2', kind: 'human', handle: '', displayName: 'No Handle', status: 'active' },
      { id: '3', kind: 'human', handle: 'x'.repeat(69), displayName: 'Too Long', status: 'active' },
      { id: '4', kind: 'human', handle: 'x'.repeat(68), displayName: 'Exact 68', status: 'active' },
      { id: '5', kind: 'human', handle: 'bob', displayName: 'Disabled', status: 'disabled' },
    ]);
    expect(filtered.map(p => p.handle)).toEqual(['alice', 'x'.repeat(68)]);
  });

  test('humanGates.decider, reports fields, target.project, and lockedFields obey mark rules', () => {
    let doc = baseDoc();

    // humanGates.decider is principal-ref; -ref omits default and fixed syncs references[] + usedBy
    doc = setFieldMark(doc, ['humanGates', 0, 'decider'], 'can-change');
    expect(doc.humanGates[0].decider).toBe('{{field_humangates_0_decider}}');
    expect(doc.parameters.at(-1)).toMatchObject({
      type: 'principal-ref',
      required: false,
    });
    expect('default' in doc.parameters.at(-1)!).toBe(false);
    expect(doc.references.some(r => r.kind === 'principal' && r.name === 'alice')).toBe(false);

    doc = setFieldMark(doc, ['humanGates', 0, 'decider'], 'fixed', { literalValue: 'bob' });
    expect(doc.humanGates[0].decider).toBe('bob');
    expect(doc.references).toContainEqual({
      kind: 'principal',
      name: 'bob',
      requirement: 'required',
      usedBy: ['ship-gate'],
    });

    // reports[].title, summary, content are markable; key and tasks are not
    doc.reports = [{ key: 'summary-rep', title: 'Summary', summary: 'Quick', content: 'Body', tasks: ['inspect'] }];
    expect(canMarkBlueprintField(['reports', 0, 'key']).allowed).toBe(false);
    expect(canMarkBlueprintField(['reports', 0, 'tasks']).allowed).toBe(false);
    doc = setFieldMark(doc, ['reports', 0, 'title'], 'can-change');
    doc = setFieldMark(doc, ['reports', 0, 'summary'], 'must-fill');
    doc = setFieldMark(doc, ['reports', 0, 'content'], 'can-change');
    expect(doc.reports[0].title).toBe('{{field_reports_0_title}}');
    expect(doc.reports[0].summary).toBe('{{field_reports_0_summary}}');
    expect(doc.reports[0].content).toBe('{{field_reports_0_content}}');

    // target.project in new-project allows name/description/goal, existing-project uses project-ref omitting default
    doc = setFieldMark(doc, ['target', 'project', 'description'], 'can-change');
    expect((doc.target.project as Record<string, unknown>).description).toBe('{{field_target_project_description}}');
    doc.target = { mode: 'existing-project', project: '' };
    doc = setFieldMark(doc, ['target', 'project'], 'can-change', { targetMode: 'existing-project' });
    expect(doc.target.project).toBe('{{field_target_project}}');
    const targetParam = doc.parameters.find(p => p.key === 'field_target_project')!;
    expect(targetParam.type).toBe('project-ref');
    expect('default' in targetParam).toBe(false);

    // lockedFields / lockedReason blocks marking and setFieldMark is a no-op
    const lockedCap = canMarkBlueprintField(['tasks', 0, 'roles', 'shepherd'], {
      lockedFields: { 'roles.shepherd': 'Shepherd: controlled by gate ship-gate decider' },
    });
    expect(lockedCap).toEqual({
      allowed: false,
      kind: 'forbidden',
      reason: 'Shepherd: controlled by gate ship-gate decider',
    });
    const beforeLocked = doc;
    doc = setFieldMark(doc, ['tasks', 0, 'roles', 'shepherd'], 'must-fill', {
      lockedReason: 'Shepherd: controlled by gate ship-gate decider',
    });
    expect(doc).toBe(beforeLocked);
  });

  test('v3.8 §6.5 (X6): marks string unitInputs only and upgrades schemaVersion to rh.blueprint/1.2', () => {
    let doc = baseDoc();
    doc.tasks[0].defaults = {
      executionProfile: {
        service: 'runner-svc',
        unitRef: 'deploy-web',
        options: {},
        unitInputs: { targetEnv: 'staging', dryRun: false },
      },
    };
    const descriptor = {
      version: 2,
      retired: false,
      options: [],
      units: [
        {
          unitRef: 'deploy-web',
          title: 'Deploy Web',
          roles: ['implementer'],
          inputs: [
            { key: 'targetEnv', type: 'string' as const, label: 'Target env' },
            { key: 'dryRun', type: 'boolean' as const, label: 'Dry run' },
          ],
        },
      ],
    };

    const strCap = canMarkBlueprintField(
      ['tasks', 0, 'defaults', 'executionProfile', 'unitInputs', 'targetEnv'],
      { descriptor, unitRef: 'deploy-web' },
    );
    expect(strCap).toEqual({
      allowed: true,
      kind: 'descriptor-option',
      parameterType: 'string',
      fixedAllowed: true,
    });

    const boolCap = canMarkBlueprintField(
      ['tasks', 0, 'defaults', 'executionProfile', 'unitInputs', 'dryRun'],
      { descriptor, unitRef: 'deploy-web' },
    );
    expect(boolCap.allowed).toBe(false);
    expect(boolCap.reason).toContain('Only text unit inputs can be marked');

    doc = setFieldMark(
      doc,
      ['tasks', 0, 'defaults', 'executionProfile', 'unitInputs', 'targetEnv'],
      'must-fill',
      { descriptor, unitRef: 'deploy-web', label: 'Target env' },
    );
    expect(doc.schemaVersion).toBe('rh.blueprint/1.2');
    expect((doc.tasks[0].defaults as any).executionProfile.unitInputs.targetEnv).toMatch(/^\{\{.+\}\}$/);
  });
});
