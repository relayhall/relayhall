import {
  BLUEPRINT_SCHEMA,
  BLUEPRINT_SCHEMA_V1_1,
  BLUEPRINT_SCHEMA_V1_2,
  BlueprintError,
  substituteBlueprint,
  validateBlueprintDocument,
  type BlueprintDocument,
} from '../utils/blueprintDocument';
import { buildBlueprintPlan, enforceBlueprintPlan, type BlueprintPlanContext } from '../services/BlueprintPlanService';

const config = { limit: 102400 };

function baseDoc(schemaVersion: string = BLUEPRINT_SCHEMA_V1_2): BlueprintDocument {
  return {
    schemaVersion,
    blueprint: {
      key: 'x6-unit-test',
      name: 'X6 Unit Test',
      version: 1,
      summary: '',
      description: '',
      tags: [],
      provenance: 'human-authored',
    },
    parameters: [
      { key: 'decider', label: 'Decider', promptText: 'Decider?', type: 'principal-ref', required: true },
      { key: 'branch', label: 'Branch', promptText: 'Branch?', type: 'string', required: true },
      { key: 'note', label: 'Note', promptText: 'Optional note?', type: 'string', required: false, default: 'default-note' },
    ],
    references: [
      { kind: 'service', name: 'runner', requirement: 'required', usedBy: ['work'] },
    ],
    target: { mode: 'new-project', project: { name: 'X6 Test Project' } },
    phases: [],
    tasks: [
      {
        key: 'work',
        title: 'Work',
        roles: { verifier: '{{decider}}' },
        defaults: {
          executionProfile: {
            service: 'runner',
            unitRef: 'deploy',
            unitInputs: {
              repo: 'relayhall',
              branch: '{{branch}}',
              note: '{{note}}',
              env: 'staging',
              dryRun: false,
            },
            options: {},
          },
        },
      },
    ],
    humanGates: [],
    reports: [],
    dependencies: [],
  };
}

function makePlanContext(descriptor: any, descriptorVersion = 1): BlueprintPlanContext {
  return {
    target: { mode: 'new-project', projectId: '11111111-1111-4111-8111-111111111111' },
    authorize: async () => true,
    executionChoicesEnforced: async () => false,
    resolve: async (kind, name) => {
      if (kind === 'service') {
        return { kind, name, id: '22222222-2222-4222-8222-222222222222', version: descriptorVersion, serviceKind: 'connector', descriptor };
      }
      return { kind, name, id: '33333333-3333-4333-8333-333333333333', handle: name };
    },
  };
}

describe('Execution Options v3.8 X6 (rh.blueprint/1.2 schema, unitInputs, & preview)', () => {
  test('1.0 and 1.1 remain valid unchanged; unitInputs requires rh.blueprint/1.2', () => {
    const v10 = baseDoc(BLUEPRINT_SCHEMA);
    delete v10.tasks[0].defaults.executionProfile.unitInputs;
    delete v10.tasks[0].defaults.executionProfile.unitRef;
    expect(validateBlueprintDocument(v10, config).schemaVersion).toBe(BLUEPRINT_SCHEMA);

    const v11 = baseDoc(BLUEPRINT_SCHEMA_V1_1);
    delete v11.tasks[0].defaults.executionProfile.unitInputs;
    delete v11.tasks[0].defaults.executionProfile.unitRef;
    v11.tasks[0].roleProfiles = { shepherd: { service: 'runner', unitRef: 'review' } };
    expect(validateBlueprintDocument(v11, config).schemaVersion).toBe(BLUEPRINT_SCHEMA_V1_1);

    for (const oldSchema of [BLUEPRINT_SCHEMA, BLUEPRINT_SCHEMA_V1_1]) {
      const bad = baseDoc(oldSchema);
      expect(() => validateBlueprintDocument(bad, config)).toThrow(expect.objectContaining({
        status: 422,
        code: 'BLUEPRINT_DOCUMENT_REFUSED',
        field: 'tasks.0.defaults.executionProfile.unitInputs',
      }));
    }
  });

  test('validates 1.2 unitInputs across defaults.executionProfile and roleProfiles, allows secret-shaped keys/text (§6.4), and defers substitution', () => {
    const doc = baseDoc(BLUEPRINT_SCHEMA_V1_2);
    doc.tasks[0].defaults.executionProfile.unitInputs = {
      ...doc.tasks[0].defaults.executionProfile.unitInputs,
      api_token_input: 'sk-custom-literal-1234',
    };
    doc.tasks[0].roleProfiles = {
      shepherd: {
        service: 'runner',
        unitRef: 'review',
        unitInputs: { checklist: '{{branch}}', strict: true },
      },
    };
    const validated = validateBlueprintDocument(doc, config);
    expect(validated.schemaVersion).toBe(BLUEPRINT_SCHEMA_V1_2);

    // substituteBlueprint defers unitInputs placeholders to BlueprintPlanService (so text-only input checks run)
    const sub = substituteBlueprint(validated, { decider: 'alice', branch: 'main', note: 'custom' });
    expect(sub.tasks[0].defaults.executionProfile.unitInputs.branch).toBe('{{branch}}');
    expect(sub.tasks[0].roleProfiles.shepherd.unitInputs.checklist).toBe('{{branch}}');
  });

  test('preview compiles Fixed, Can change, and Must fill unitInputs and checks unit.roles + availableWhen + choices', async () => {
    const descriptor = {
      options: [],
      units: [
        {
          unitRef: 'deploy',
          kind: 'workflow',
          title: 'Deploy',
          roles: ['implementer'],
          inputs: [
            { key: 'repo', type: 'string', required: true },
            { key: 'branch', type: 'string', required: true },
            { key: 'note', type: 'string', required: false },
            { key: 'env', type: 'enum', values: [{ value: 'staging' }, { value: 'prod' }] },
            { key: 'dryRun', type: 'boolean', availableWhen: [{ setting: 'env', in: ['staging'] }] },
          ],
        },
        {
          unitRef: 'review',
          kind: 'workflow',
          title: 'Review',
          roles: ['shepherd'],
          inputs: [
            { key: 'checklist', type: 'string', required: true },
          ],
        },
      ],
    };
    const doc = baseDoc(BLUEPRINT_SCHEMA_V1_2);
    doc.tasks[0].roleProfiles = {
      shepherd: { service: 'runner', unitRef: 'review', unitInputs: { checklist: '{{branch}}' } },
    };

    const plan = await buildBlueprintPlan(doc, { decider: 'alice', branch: 'release/x6' }, config, makePlanContext(descriptor));
    expect(plan.refusals).toEqual([]);
    expect(plan.unitMisfits).toBeUndefined();
    expect(plan.tasks[0].executionProfile).toMatchObject({
      unitRef: 'deploy',
      unitInputs: {
        repo: 'relayhall',
        branch: 'release/x6',
        note: 'default-note',
        env: 'staging',
        dryRun: false,
      },
    });
    expect(plan.tasks[0].roleProfiles.shepherd.unitInputs).toEqual({ checklist: 'release/x6' });
    expect(() => enforceBlueprintPlan(plan)).not.toThrow();
  });

  test('preview reports per-Task misfits when descriptor changed (unit missing, wrong role, input removed, non-text parameter, choice removed, availableWhen unmet) without leaking raw descriptor', async () => {
    const doc = baseDoc(BLUEPRINT_SCHEMA_V1_2);
    doc.tasks[0].roleProfiles = {
      verifier: { service: 'runner', unitRef: 'impl-only', unitInputs: { flag: '{{branch}}' } },
    };
    const driftedDescriptor = {
      options: [],
      units: [
        {
          unitRef: 'deploy',
          kind: 'workflow',
          title: 'Deploy',
          roles: ['implementer'],
          inputs: [
            { key: 'repo', type: 'string', required: true },
            { key: 'branch', type: 'enum', values: [{ value: 'main' }] }, // changed from string to enum!
            { key: 'env', type: 'enum', values: [{ value: 'prod' }] }, // 'staging' removed!
            { key: 'dryRun', type: 'boolean', availableWhen: [{ setting: 'env', in: ['staging'] }] },
            // 'note' removed!
            { key: 'approvalTicket', type: 'string', required: true }, // newly required!
          ],
        },
        {
          unitRef: 'impl-only',
          kind: 'workflow',
          title: 'Impl Only',
          roles: ['implementer'], // NOT marked for verifier!
          inputs: [{ key: 'flag', type: 'string' }],
        },
      ],
    };

    const plan = await buildBlueprintPlan(doc, { decider: 'alice', branch: 'main' }, config, makePlanContext(driftedDescriptor, 2));
    expect(plan.unitMisfits?.length).toBeGreaterThanOrEqual(5);
    const kinds = new Set(plan.unitMisfits?.map((m) => m.kind));
    expect(kinds).toEqual(new Set([
      'parameter_not_text',
      'input_missing',
      'input_choice_not_offered',
      'input_unavailable',
      'required_input_missing',
      'unit_role_not_marked',
    ]));
    expect(JSON.stringify(plan)).not.toContain('Impl Only');
    expect(() => enforceBlueprintPlan(plan)).toThrow(BlueprintError);
  });
});
