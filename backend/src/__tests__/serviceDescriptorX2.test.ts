/**
 * Execution Options v3.8 X2 — Descriptor format, §3.3 dependency evaluation &
 * cascade, §3.4 publish shape check & bounded valid-combination walk, §3.5
 * personality: 'ignored' hint, §3.6 unit roles default, and §15 mutants.
 */
import {
  DESCRIPTOR_VALID_COMBO_MAX_STEPS,
  DescriptorError,
  descriptorFollowsConvention,
  evaluateBlockAvailability,
  inspectDescriptorWarnings,
  TELEMETRY_REASONING_EFFORTS,
  validateAndCascadeBlockWrite,
  validateDescriptor,
  validateDescriptorWithWarnings,
} from '../utils/serviceDescriptor';

function expectDescriptorRejection(input: unknown, code: string, fieldContains?: string): DescriptorError {
  try {
    validateDescriptor(input);
    throw new Error(`Expected DescriptorError(${code}), got success`);
  } catch (err) {
    expect(err).toBeInstanceOf(DescriptorError);
    const e = err as DescriptorError;
    expect(e.code).toBe(code);
    if (fieldContains) expect(e.field).toContain(fieldContains);
    return e;
  }
}

describe('Execution Options v3.8 X2 — §3.4 publish shape checks', () => {
  it('accepts model and effort following the convention and attaches rules cleanly', () => {
    const { descriptor, warnings } = validateDescriptorWithWarnings({
      personality: 'ignored',
      options: [
        {
          key: 'model',
          type: 'enum',
          required: true,
          values: [
            { value: 'claude-opus-4-5' },
            { value: 'claude-sonnet-4-5' },
            { value: 'org/custom+model:v1.0_beta' },
          ],
        },
        {
          key: 'effort',
          type: 'enum',
          values: [
            { value: 'low' },
            { value: 'medium' },
            { value: 'high', availableWhen: [{ setting: 'model', in: ['claude-opus-4-5'] }] },
          ],
        },
      ],
    });
    expect(warnings).toEqual([]);
    expect(descriptor.personality).toBe('ignored');
    expect(descriptorFollowsConvention(descriptor)).toEqual({ model: true, effort: true });
  });

  it('refuses model or effort when not declared as an enum list', () => {
    expectDescriptorRejection(
      { options: [{ key: 'model', type: 'string' }] },
      'DESCRIPTOR_INVALID_CONVENTION_SETTING',
      'descriptor.options[0].type',
    );
    expectDescriptorRejection(
      { options: [{ key: 'effort', type: 'string' }] },
      'DESCRIPTOR_INVALID_CONVENTION_SETTING',
      'descriptor.options[0].type',
    );
    expectDescriptorRejection(
      {
        options: [],
        units: [{
          unitRef: 'agent:worker',
          kind: 'agent',
          title: 'Worker',
          inputs: [{ key: 'effort', type: 'boolean' }],
        }],
      },
      'DESCRIPTOR_INVALID_CONVENTION_SETTING',
      'descriptor.units[0].inputs[0].type',
    );
  });

  it('refuses custom effort levels under the name effort, naming to use another name', () => {
    const err = expectDescriptorRejection(
      {
        options: [{
          key: 'effort',
          type: 'enum',
          values: [{ value: 'low' }, { value: 'turbo' }],
        }],
      },
      'DESCRIPTOR_INVALID_EFFORT_LEVEL',
      'descriptor.options[0].values[1].value',
    );
    expect(err.message).toContain('use another setting name');
    // All 7 board levels pass.
    const ok = validateDescriptor({
      options: [{
        key: 'effort',
        type: 'enum',
        values: TELEMETRY_REASONING_EFFORTS.map((value) => ({ value })),
      }],
    });
    expect(ok.options[0].values).toHaveLength(7);
  });

  it('does NOT refuse non-convention names such as reasoningEffort or connectors without model/effort', () => {
    const d1 = validateDescriptor({
      options: [{
        key: 'reasoningEffort',
        type: 'enum',
        values: [{ value: 'turbo' }, { value: 'extreme-custom' }],
      }],
    });
    expect(descriptorFollowsConvention(d1)).toEqual({ model: false, effort: false });

    const d2 = validateDescriptor({
      options: [{ key: 'ansiblePlaybook', type: 'string', required: true }],
    });
    expect(descriptorFollowsConvention(d2)).toEqual({ model: false, effort: false });
  });

  it('refuses model values outside the 80-char ring character set', () => {
    expectDescriptorRejection(
      {
        options: [{
          key: 'model',
          type: 'enum',
          values: [{ value: 'model with spaces' }],
        }],
      },
      'DESCRIPTOR_INVALID_MODEL_VALUE',
      'descriptor.options[0].values[0].value',
    );
    expectDescriptorRejection(
      {
        options: [{
          key: 'model',
          type: 'enum',
          values: [{ value: 'a'.repeat(81) }],
        }],
      },
      'DESCRIPTOR_INVALID_MODEL_VALUE',
      'descriptor.options[0].values[0].value',
    );
  });

  it('validates personality: ignored and refuses invalid personality values', () => {
    expect(validateDescriptor({ options: [], personality: 'ignored' }).personality).toBe('ignored');
    expect(validateDescriptor({ options: [] }).personality).toBeUndefined();
    expectDescriptorRejection(
      { options: [], personality: 'required' },
      'DESCRIPTOR_INVALID_PERSONALITY',
      'descriptor.personality',
    );
  });

  it('defaults unit roles to [implementer] per §3.6 / N3 / E1400', () => {
    const desc = validateDescriptor({
      options: [],
      units: [{ unitRef: 'workflow:auto', kind: 'workflow', title: 'Auto' }],
    });
    expect(desc.units![0].roles).toEqual(['implementer']);
  });
});

describe('Execution Options v3.8 X2 — §3.4 dependency well-formedness, cycles & valid-combo walk', () => {
  it('refuses unknown settings, non-enum/boolean targets, undeclared values, and cycles', () => {
    expectDescriptorRejection(
      {
        options: [
          { key: 'extra', type: 'string', availableWhen: [{ setting: 'missing', in: ['a'] }] },
        ],
      },
      'DESCRIPTOR_UNKNOWN_DEPENDENCY_SETTING',
    );
    expectDescriptorRejection(
      {
        options: [
          { key: 'note', type: 'string' },
          { key: 'flag', type: 'boolean', availableWhen: [{ setting: 'note', in: ['hi'] }] },
        ],
      },
      'DESCRIPTOR_INVALID_DEPENDENCY_TYPE',
    );
    expectDescriptorRejection(
      {
        options: [
          { key: 'count', type: 'number' },
          { key: 'flag', type: 'boolean', availableWhen: [{ setting: 'count', in: ['1'] }] },
        ],
      },
      'DESCRIPTOR_INVALID_DEPENDENCY_TYPE',
    );
    expectDescriptorRejection(
      {
        options: [
          { key: 'mode', type: 'enum', values: [{ value: 'fast' }] },
          { key: 'flag', type: 'boolean', availableWhen: [{ setting: 'mode', in: ['undeclared'] }] },
        ],
      },
      'DESCRIPTOR_INVALID_DEPENDENCY_VALUE',
    );
    expectDescriptorRejection(
      {
        options: [
          { key: 'enabled', type: 'boolean' },
          { key: 'extra', type: 'string', availableWhen: [{ setting: 'enabled', in: ['true'] }] },
        ],
      },
      'DESCRIPTOR_INVALID_DEPENDENCY_VALUE',
    );
    // Self cycle
    expectDescriptorRejection(
      {
        options: [
          { key: 'a', type: 'boolean', availableWhen: [{ setting: 'a', in: [true] }] },
        ],
      },
      'DESCRIPTOR_DEPENDENCY_CYCLE',
    );
    // Multi-hop cycle (including choice-level cycle)
    expectDescriptorRejection(
      {
        options: [
          { key: 'a', type: 'enum', values: [{ value: 'a1', availableWhen: [{ setting: 'b', in: ['b1'] }] }] },
          { key: 'b', type: 'enum', values: [{ value: 'b1' }], availableWhen: [{ setting: 'a', in: ['a1'] }] },
        ],
      },
      'DESCRIPTOR_DEPENDENCY_CYCLE',
    );
  });

  it('allows unit inputs to depend on Connector options and unit inputs (shadowing Connector keys)', () => {
    const { descriptor, warnings } = validateDescriptorWithWarnings({
      options: [
        { key: 'model', type: 'enum', required: true, values: [{ value: 'm1' }, { value: 'm2' }] },
        { key: 'strict', type: 'boolean' },
      ],
      units: [
        {
          unitRef: 'workflow:deploy',
          kind: 'workflow',
          title: 'Deploy',
          inputs: [
            { key: 'model', type: 'enum', required: true, values: [{ value: 'unit-m1' }] },
            {
              key: 'env',
              type: 'enum',
              required: true,
              values: [{ value: 'prod' }],
              availableWhen: [
                { setting: 'strict', in: [true] },
                { setting: 'model', in: ['unit-m1'] },
              ],
            },
          ],
        },
      ],
    });
    expect(warnings).toEqual([]);
    expect(descriptor.units).toHaveLength(1);
  });

  it('refuses a block shown to have no valid combination', () => {
    // mode is required (only choice 'a' needs flag=true), target is required (only choice 'x' needs flag=false) -> impossible!
    expectDescriptorRejection(
      {
        options: [
          { key: 'flag', type: 'boolean', required: true },
          {
            key: 'mode',
            type: 'enum',
            required: true,
            values: [{ value: 'a', availableWhen: [{ setting: 'flag', in: [true] }] }],
          },
          {
            key: 'target',
            type: 'enum',
            required: true,
            values: [{ value: 'x', availableWhen: [{ setting: 'flag', in: [false] }] }],
          },
        ],
      },
      'DESCRIPTOR_NO_VALID_COMBINATION',
      'descriptor.options',
    );
  });

  it('publishes with warning when bounded walk exceeds step budget ("not checked for a valid combination: too many")', () => {
    const controllers = Array.from({ length: 14 }, (_, i) => ({
      key: `c${i}`,
      type: 'boolean' as const,
      required: true,
    }));
    // Every controller is read by the gate's only choice, together with a contradiction on c0, so the
    // walk must branch on all 14 booleans (2^14 leaves > 4096 steps) before it could prove anything.
    const descriptorInput = {
      options: [
        ...controllers,
        {
          key: 'gate',
          type: 'enum',
          required: true,
          values: [{
            value: 'only',
            availableWhen: [
              ...controllers.map((c) => ({ setting: c.key, in: [true] })),
              { setting: 'c0', in: [false] },
            ],
          }],
        },
      ],
    };
    expect(DESCRIPTOR_VALID_COMBO_MAX_STEPS).toBe(4096);
    const { descriptor, warnings } = validateDescriptorWithWarnings(descriptorInput);
    expect(descriptor.options).toHaveLength(15);
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'DESCRIPTOR_COMBINATION_WALK_BOUNDED',
        message: 'not checked for a valid combination: too many',
        field: 'descriptor.options',
      }),
    ]);
    // Non-throwing stored inspection produces the identical warning.
    expect(inspectDescriptorWarnings(descriptor)).toEqual(warnings);
  });

  it('publishes with warning when a choice or optional setting can never be available', () => {
    const { descriptor, warnings } = validateDescriptorWithWarnings({
      options: [
        { key: 'flag', type: 'boolean', required: true },
        {
          key: 'mode',
          type: 'enum',
          required: true,
          values: [
            { value: 'always' },
            {
              value: 'impossible-choice',
              availableWhen: [
                { setting: 'flag', in: [true] },
                { setting: 'flag', in: [false] },
              ],
            },
          ],
        },
        {
          key: 'deadSetting',
          type: 'string',
          availableWhen: [
            { setting: 'flag', in: [true] },
            { setting: 'flag', in: [false] },
          ],
        },
      ],
    });
    expect(descriptor.options).toHaveLength(3);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'DESCRIPTOR_CHOICE_NEVER_AVAILABLE',
          field: 'descriptor.options[1].values[1]',
        }),
        expect.objectContaining({
          code: 'DESCRIPTOR_SETTING_NEVER_AVAILABLE',
          field: 'descriptor.options[2]',
        }),
      ]),
    );
  });

  it('inspectDescriptorWarnings never throws on legacy stored descriptors (§3.4)', () => {
    expect(inspectDescriptorWarnings({ options: [{ key: 'effort', type: 'string' }] })).toEqual([]);
    expect(inspectDescriptorWarnings(null)).toEqual([]);
  });
});

describe('Execution Options v3.8 X2 — §3.3 dependency evaluation & cascade helpers', () => {
  const { descriptor } = validateDescriptorWithWarnings({
    options: [
      {
        key: 'mode',
        type: 'enum',
        required: true,
        values: [{ value: 'fast' }, { value: 'custom' }],
      },
      {
        key: 'profile',
        type: 'enum',
        availableWhen: [{ setting: 'mode', in: ['custom'] }],
        values: [
          { value: 'standard' },
          { value: 'turbo' },
        ],
      },
      {
        key: 'turboBoost',
        type: 'enum',
        required: true,
        availableWhen: [{ setting: 'profile', in: ['turbo'] }],
        values: [{ value: 'x2' }, { value: 'x4' }],
      },
      {
        key: 'effort',
        type: 'enum',
        required: true,
        values: [
          { value: 'low' },
          { value: 'high', availableWhen: [{ setting: 'mode', in: ['custom'] }] },
        ],
      },
    ],
  });

  it('evaluates available settings & choices in dependency order', () => {
    const evalFast = evaluateBlockAvailability(descriptor.options, {
      mode: 'fast',
      profile: 'turbo', // unavailable because mode=fast -> must not unlock turboBoost!
    });
    expect(evalFast.availableSettings.has('profile')).toBe(false);
    expect(evalFast.availableSettings.has('turboBoost')).toBe(false);
    expect([...(evalFast.availableChoices.get('effort') ?? [])]).toEqual(['low']);

    const evalCustom = evaluateBlockAvailability(descriptor.options, {
      mode: 'custom',
      profile: 'turbo',
    });
    expect(evalCustom.availableSettings.has('profile')).toBe(true);
    expect(evalCustom.availableSettings.has('turboBoost')).toBe(true);
    expect([...(evalCustom.availableChoices.get('effort') ?? [])]).toEqual(['low', 'high']);
  });

  it('refuses SETTING_NOT_AVAILABLE when write sets an unavailable setting or choice', () => {
    const res1 = validateAndCascadeBlockWrite({
      params: descriptor.options,
      storedValues: { mode: 'fast', effort: 'low' },
      writtenValues: { profile: 'standard' },
    });
    expect(res1).toMatchObject({
      ok: false,
      code: 'SETTING_NOT_AVAILABLE',
      setting: 'profile',
      unmetCondition: { setting: 'mode', in: ['custom'] },
    });

    const res2 = validateAndCascadeBlockWrite({
      params: descriptor.options,
      storedValues: { mode: 'fast', effort: 'low' },
      writtenValues: { effort: 'high' },
    });
    expect(res2).toMatchObject({
      ok: false,
      code: 'SETTING_NOT_AVAILABLE',
      setting: 'effort',
      choice: 'high',
      unmetCondition: { setting: 'mode', in: ['custom'] },
    });
  });

  it('cascade-clears stored dependants across hops when controlling setting changes', () => {
    // Switching mode from custom -> fast clears profile, which cascades to clear turboBoost!
    const res = validateAndCascadeBlockWrite({
      params: descriptor.options,
      storedValues: { mode: 'custom', profile: 'turbo', turboBoost: 'x4', effort: 'low' },
      writtenValues: { mode: 'fast' },
    });
    expect(res).toEqual({
      ok: true,
      values: { mode: 'fast', effort: 'low' },
      cleared: ['profile', 'turboBoost'],
    });
  });

  it('refuses REQUIRED_SETTING_MISSING when cascade clears a required available setting unless write supplies a new value', () => {
    // Here effort='high' was only available when mode='custom'; changing mode='fast' clears effort, leaving required available effort empty!
    const refused = validateAndCascadeBlockWrite({
      params: descriptor.options,
      storedValues: { mode: 'custom', effort: 'high' },
      writtenValues: { mode: 'fast' },
    });
    expect(refused).toMatchObject({
      ok: false,
      code: 'REQUIRED_SETTING_MISSING',
      setting: 'effort',
    });

    const ok = validateAndCascadeBlockWrite({
      params: descriptor.options,
      storedValues: { mode: 'custom', effort: 'high' },
      writtenValues: { mode: 'fast', effort: 'low' },
    });
    expect(ok).toEqual({
      ok: true,
      values: { mode: 'fast', effort: 'low' },
      cleared: [],
    });
  });
});

describe('Execution Options v3.8 §15 — X2 mutant checks', () => {
  it('mutant: ignores availableWhen on write -> would wrongly accept unavailable setting/choice', () => {
    const { descriptor } = validateDescriptorWithWarnings({
      options: [
        { key: 'mode', type: 'enum', values: [{ value: 'a' }, { value: 'b' }] },
        { key: 'onlyB', type: 'string', availableWhen: [{ setting: 'mode', in: ['b'] }] },
      ],
    });
    const res = validateAndCascadeBlockWrite({
      params: descriptor.options,
      storedValues: { mode: 'a' },
      writtenValues: { onlyB: 'forbidden' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('SETTING_NOT_AVAILABLE');
  });

  it('mutant: accepts custom effort under key effort or bad model chars -> killed at publish', () => {
    expect(() => validateDescriptor({
      options: [{ key: 'effort', type: 'enum', values: [{ value: 'super-high' }] }],
    })).toThrow(DescriptorError);
    expect(() => validateDescriptor({
      options: [{ key: 'model', type: 'enum', values: [{ value: 'bad model' }] }],
    })).toThrow(DescriptorError);
  });

  it('mutant: accepts cyclic availableWhen or impossible required combination -> killed at publish', () => {
    expect(() => validateDescriptor({
      options: [
        { key: 'a', type: 'boolean', availableWhen: [{ setting: 'b', in: [true] }] },
        { key: 'b', type: 'boolean', availableWhen: [{ setting: 'a', in: [true] }] },
      ],
    })).toThrow(DescriptorError);
    expect(() => validateDescriptor({
      options: [
        { key: 'a', type: 'boolean', required: true },
        { key: 'b', type: 'enum', required: true, values: [{ value: 'x', availableWhen: [{ setting: 'a', in: [true] }] }] },
        { key: 'c', type: 'enum', required: true, values: [{ value: 'y', availableWhen: [{ setting: 'a', in: [false] }] }] },
      ],
    })).toThrow(DescriptorError);
  });
});
