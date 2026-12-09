import { validateDescriptor } from '../utils/serviceDescriptor';

describe('F9 ServiceDescriptor units[] validation (v1.5 §2.2)', () => {
  it('accepts valid Connector units with roles, inputs, tags, and schemaOrigin', () => {
    const desc = validateDescriptor({
      options: [],
      units: [
        {
          unitRef: 'workflow:triage-v1',
          kind: 'workflow',
          title: 'Triage Issues',
          description: 'Triages incoming issues',
          version: '1.0.0',
          tags: ['triage', 'ops'],
          roles: ['implementer', 'shepherd'],
          inputs: [
            { key: 'severity', type: 'string', label: 'Severity', required: true },
          ],
          schemaOrigin: 'declared',
        },
      ],
    });
    expect(desc.units).toHaveLength(1);
    expect(desc.units![0].unitRef).toBe('workflow:triage-v1');
  });

  it('rejects malformed unitRef, duplicate unitRef, invalid kind/role, and >128 units', () => {
    expect(() => validateDescriptor({
      options: [],
      units: [{ unitRef: 'bad ref!', kind: 'workflow', title: 'Bad' }],
    })).toThrow();

    expect(() => validateDescriptor({
      options: [],
      units: [
        { unitRef: 'agent:one', kind: 'agent', title: 'One' },
        { unitRef: 'agent:one', kind: 'agent', title: 'Dup' },
      ],
    })).toThrow();

    expect(() => validateDescriptor({
      options: [],
      units: [{ unitRef: 'agent:one', kind: 'invalid_kind', title: 'BadKind' }],
    })).toThrow();

    expect(() => validateDescriptor({
      options: [],
      units: Array.from({ length: 129 }, (_, i) => ({
        unitRef: `agent:u-${i}`,
        kind: 'agent',
        title: `Unit ${i}`,
      })),
    })).toThrow();
  });
});
