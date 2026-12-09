/**
 * Execution Options v3.8 X4 — Unit roles (§3.6 E1367/N3), unitInputs validation &
 * availableWhen cascade (§6.2, §3.3), secret non-rule & zero value leakage (§6.4),
 * and Connector-change keep-or-clear reconciliation (§4.4 E1356).
 */
import type { PoolClient } from 'pg';
import {
  ProfileValidationError,
  normalizeConnectorProfileOptions,
  validateUnitRoleAndInputs,
} from '../utils/executionProfile';
import {
  reconcileOnConnectorChange,
  recordConnectorSettingsClearedEffects,
} from '../utils/executionOptionsPolicy';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

const DESCRIPTOR_WITH_ROLES_AND_INPUTS: ServiceDescriptor = {
  options: [
    {
      key: 'mode',
      label: 'Mode',
      type: 'enum',
      values: [
        { value: 'fast', label: 'Fast' },
        { value: 'deep', label: 'Deep' },
      ],
    },
  ],
  units: [
    {
      unitRef: 'worker-default',
      kind: 'workflow',
      title: 'Worker Default (no explicit roles)',
      inputs: [
        { key: 'repo', label: 'Repository', type: 'string', required: true },
        {
          key: 'depth',
          label: 'Depth',
          type: 'enum',
          values: [
            { value: 'shallow', label: 'Shallow' },
            { value: 'full', label: 'Full', availableWhen: [{ setting: 'mode', in: ['deep'] }] },
          ],
        },
        {
          key: 'traceTag',
          label: 'Trace Tag',
          type: 'string',
          availableWhen: [{ setting: 'depth', in: ['full'] }],
        },
        {
          key: 'tokenRef',
          label: 'Token Reference',
          type: 'secretReference',
          allowedReferences: ['vault/deploy-token'],
        },
      ],
    },
    {
      unitRef: 'shepherd-check',
      kind: 'workflow',
      title: 'Shepherd & Verifier Check',
      roles: ['shepherd', 'verifier'],
      inputs: [
        { key: 'strict', label: 'Strict', type: 'boolean', required: true },
        { key: 'note', label: 'Note', type: 'string' },
      ],
    },
  ],
};

describe('X4 §3.6 Unit roles (E1367 / N3)', () => {
  it('defaults omitted unit.roles to implementer-only and enforces across all roles', () => {
    const implOk = validateUnitRoleAndInputs({
      role: 'implementer',
      unitRef: 'worker-default',
      rawUnitInputs: { repo: 'nim/relayhall' },
      descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
    });
    expect(implOk.unitInputs).toEqual({ repo: 'nim/relayhall' });

    for (const badRole of ['shepherd', 'verifier'] as const) {
      expect(() => validateUnitRoleAndInputs({
        role: badRole,
        unitRef: 'worker-default',
        rawUnitInputs: { repo: 'nim/relayhall' },
        descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
      })).toThrow(ProfileValidationError);
      try {
        validateUnitRoleAndInputs({
          role: badRole,
          unitRef: 'worker-default',
          rawUnitInputs: { repo: 'nim/relayhall' },
          descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
        });
      } catch (e: any) {
        expect(e.status).toBe(422);
        expect(e.code).toBe('UNIT_ROLE_NOT_ALLOWED');
      }
    }

    expect(validateUnitRoleAndInputs({
      role: 'shepherd',
      unitRef: 'shepherd-check',
      rawUnitInputs: { strict: true },
      descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
    }).unitInputs).toEqual({ strict: true });

    try {
      validateUnitRoleAndInputs({
        role: 'implementer',
        unitRef: 'shepherd-check',
        rawUnitInputs: { strict: true },
        descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
      });
      throw new Error('expected UNIT_ROLE_NOT_ALLOWED');
    } catch (e: any) {
      expect(e.status).toBe(422);
      expect(e.code).toBe('UNIT_ROLE_NOT_ALLOWED');
    }
  });
});

describe('X4 §6.2 & §6.4 unitInputs validation, availableWhen cascade & no secret-pattern refusal', () => {
  it('validates types, choices, secretReference, required, and availableWhen against parent options & sibling inputs', () => {
    // Missing required input -> 422 UNIT_INPUT_REQUIRED
    expect(() => normalizeConnectorProfileOptions(
      { unitRef: 'worker-default', options: { mode: 'fast' }, unitInputs: {} },
      'svc-1',
      1,
      DESCRIPTOR_WITH_ROLES_AND_INPUTS, { executionChoicesEnforced: false }
    )).toThrow(/required/i);

    // Undeclared input -> 422 UNIT_INPUT_UNDECLARED
    try {
      validateUnitRoleAndInputs({
        role: 'implementer',
        unitRef: 'worker-default',
        rawUnitInputs: { repo: 'nim/relayhall', extra: 'nope' },
        descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
      });
      throw new Error('expected UNIT_INPUT_UNDECLARED');
    } catch (e: any) {
      expect(e.code).toBe('UNIT_INPUT_UNDECLARED');
    }

    // Choice gated by availableWhen on parent option (`mode: 'fast'` forbids `depth: 'full'`)
    try {
      validateUnitRoleAndInputs({
        role: 'implementer',
        unitRef: 'worker-default',
        rawUnitInputs: { repo: 'nim/relayhall', depth: 'full' },
        currentOptions: { mode: 'fast' },
        descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
      });
      throw new Error('expected UNIT_INPUT_NOT_AVAILABLE');
    } catch (e: any) {
      expect(e.code).toBe('UNIT_INPUT_NOT_AVAILABLE');
    }

    // Input gated by sibling input (`traceTag` requires `depth === 'full'` which requires `mode === 'deep'`)
    const validDeep = validateUnitRoleAndInputs({
      role: 'implementer',
      unitRef: 'worker-default',
      rawUnitInputs: { repo: 'nim/relayhall', depth: 'full', traceTag: 't-1' },
      currentOptions: { mode: 'deep' },
      descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
    });
    expect(validDeep.unitInputs).toEqual({ repo: 'nim/relayhall', depth: 'full', traceTag: 't-1' });

    // Changing mode back to 'fast' cascades and clears held `depth: 'full'` AND `traceTag`
    const cascaded = validateUnitRoleAndInputs({
      role: 'implementer',
      unitRef: 'worker-default',
      rawUnitInputs: undefined,
      currentOptions: { mode: 'fast' },
      currentUnitInputs: { repo: 'nim/relayhall', depth: 'full', traceTag: 't-1' },
      descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
    });
    expect(cascaded.unitInputs).toEqual({ repo: 'nim/relayhall' });
    expect(cascaded.clearedInputKeys.sort()).toEqual(['depth', 'traceTag']);
  });

  it('§6.4 (E1364, row 28): never refuses text inputs that look like secrets', () => {
    const secretLike = validateUnitRoleAndInputs({
      role: 'implementer',
      unitRef: 'worker-default',
      rawUnitInputs: {
        repo: 'sk-live-secret1234567890abcdef',
        depth: 'full',
        traceTag: 'ghp_abcdefghijklmnopqrstuvwxyz1234567890',
        tokenRef: 'vault/deploy-token',
      },
      currentOptions: { mode: 'deep' },
      descriptor: DESCRIPTOR_WITH_ROLES_AND_INPUTS,
    });
    expect(secretLike.unitInputs.repo).toBe('sk-live-secret1234567890abcdef');
    expect(secretLike.unitInputs.traceTag).toBe('ghp_abcdefghijklmnopqrstuvwxyz1234567890');
  });
});

describe('X4 §4.4 (E1356) & §6.4 Connector change keep-or-clear with keys-only logging', () => {
  it('keeps compatible unitInputs on same unit & role, clears incompatible ones without copying values to events/audit', async () => {
    const newDescriptor: ServiceDescriptor = {
      options: [{ key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'fast', label: 'Fast' }] }],
      units: [
        {
          unitRef: 'worker-default',
          kind: 'workflow',
          title: 'Worker Default',
          roles: ['implementer'],
          inputs: [
            { key: 'repo', label: 'Repository', type: 'string', required: true },
            { key: 'depth', label: 'Depth', type: 'enum', values: [{ value: 'shallow', label: 'Shallow' }] },
          ],
        },
      ],
    };

    const rec = reconcileOnConnectorChange({
      role: 'implementer',
      newDescriptor,
      oldState: {
        model: null,
        effort: null,
        personalityId: null,
        unitRef: 'worker-default',
        unitInputs: {
          repo: 'sk-secret-do-not-leak',
          depth: 'full',
          traceTag: 'secret-tag-value',
        },
        options: { mode: 'fast' },
        parameters: null,
      },
    });
    expect(rec.unitRef).toBe('worker-default');
    expect(rec.unitInputs).toEqual({ repo: 'sk-secret-do-not-leak' });
    const clearedInputs = rec.cleared.filter((c) => c.field === 'unitInputs');
    expect(clearedInputs.map((c) => c.key).sort()).toEqual(['depth', 'traceTag']);
    // §6.4: never copy unitInputs values into cleared[]
    for (const item of clearedInputs) {
      expect(item.previousValue).toBeUndefined();
      expect(JSON.stringify(item)).not.toContain('secret-tag-value');
    }

    const recordedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const fakeClient = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        recordedQueries.push({ sql, params });
        if (sql.includes('FROM principals WHERE id =')) {
          return { rows: [{ id: 'agent-1', kind: 'agent', parent_principal_id: 'owner-1' }] };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    await recordConnectorSettingsClearedEffects(fakeClient, {
      taskId: '00000000-0000-4000-8000-000000000001',
      projectId: '00000000-0000-4000-8000-000000000002',
      taskOwnerPrincipalId: '00000000-0000-4000-8000-000000000003',
      actor: { principalId: '00000000-0000-4000-8000-000000000004', handle: 'agent', role: 'user', scopes: null, authenticated: true },
      auditActor: { principalId: '00000000-0000-4000-8000-000000000004', handle: 'agent', authMethod: 'principal_api_key' },
      cleared: [
        ...rec.cleared,
        { role: 'implementer', field: 'unitInputs', key: 'synthetic', previousValue: 'MUST_BE_STRIPPED_SECRET', reason: 'TEST' },
      ],
    });
    const allSerialized = JSON.stringify(recordedQueries);
    expect(allSerialized).toContain('traceTag');
    expect(allSerialized).not.toContain('MUST_BE_STRIPPED_SECRET');
    expect(allSerialized).not.toContain('secret-tag-value');
  });

  it('clears unitRef and unitInputs when unit is not marked for the role on the new Connector', () => {
    const newDescriptor: ServiceDescriptor = {
      options: [],
      units: [
        {
          unitRef: 'worker-default',
          kind: 'workflow',
          title: 'Worker Default',
          roles: ['shepherd'],
          inputs: [{ key: 'repo', label: 'Repository', type: 'string' }],
        },
      ],
    };
    const rec = reconcileOnConnectorChange({
      role: 'implementer',
      newDescriptor,
      oldState: {
        model: null,
        effort: null,
        personalityId: null,
        unitRef: 'worker-default',
        unitInputs: { repo: 'nim/relayhall' },
        options: {},
        parameters: null,
      },
    });
    expect(rec.unitRef).toBeNull();
    expect(rec.unitInputs).toEqual({});
    expect(rec.cleared.map((c) => c.field)).toEqual(expect.arrayContaining(['unitRef', 'unitInputs']));
  });
});
