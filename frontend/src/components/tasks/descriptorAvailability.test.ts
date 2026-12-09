import { describe, expect, test } from 'vitest';
import {
  evaluateDescriptorAvailability,
  pruneUnavailableValues,
  unitAllowsRole,
  unitDisplayLabel,
} from './descriptorAvailability';
import type { DescriptorField } from '../../hooks/useConnectorOptions';

const PARENT_OPTIONS: DescriptorField[] = [
  {
    key: 'mode',
    type: 'enum',
    values: [{ value: 'fast' }, { value: 'deep' }],
  },
];

const UNIT_INPUTS: DescriptorField[] = [
  { key: 'repo', type: 'string', required: true },
  {
    key: 'depth',
    type: 'enum',
    values: [
      { value: 'shallow', label: 'Shallow' },
      { value: 'full', label: 'Full', availableWhen: [{ setting: 'mode', in: ['deep'] }] },
    ],
  },
  {
    key: 'traceTag',
    type: 'string',
    availableWhen: [{ setting: 'depth', in: ['full'] }],
  },
];

describe('descriptorAvailability (X4 §3.3 & §3.6)', () => {
  test('unitAllowsRole defaults omitted roles to implementer-only', () => {
    expect(unitAllowsRole({ unitRef: 'u1', title: 'Default unit' }, 'implementer')).toBe(true);
    expect(unitAllowsRole({ unitRef: 'u1', title: 'Default unit' }, 'shepherd')).toBe(false);
    expect(unitAllowsRole({ unitRef: 'u1', title: 'Default unit' }, 'verifier')).toBe(false);
    expect(unitAllowsRole({ unitRef: 'u2', roles: ['shepherd', 'verifier'] }, 'shepherd')).toBe(true);
    expect(unitAllowsRole({ unitRef: 'u2', roles: ['shepherd', 'verifier'] }, 'implementer')).toBe(false);
    expect(unitDisplayLabel({ unitRef: 'u1', title: 'Build App', label: 'build' })).toBe('Build App');
  });

  test('evaluates and prunes chained availableWhen conditions across parent options and sibling inputs', () => {
    const deepEval = evaluateDescriptorAvailability(
      UNIT_INPUTS,
      { repo: 'nim/relayhall', depth: 'full', traceTag: 't1' },
      PARENT_OPTIONS,
      { mode: 'deep' },
    );
    expect(deepEval.availableSettings.has('traceTag')).toBe(true);
    expect(deepEval.availableChoices.get('depth')?.has('full')).toBe(true);

    const fastEval = evaluateDescriptorAvailability(
      UNIT_INPUTS,
      { repo: 'nim/relayhall', depth: 'full', traceTag: 't1' },
      PARENT_OPTIONS,
      { mode: 'fast' },
    );
    expect(fastEval.availableChoices.get('depth')?.has('full')).toBe(false);
    expect(fastEval.availableSettings.has('traceTag')).toBe(false);

    expect(
      pruneUnavailableValues(
        UNIT_INPUTS,
        { repo: 'nim/relayhall', depth: 'full', traceTag: 't1' },
        PARENT_OPTIONS,
        { mode: 'fast' },
      ),
    ).toEqual({ repo: 'nim/relayhall' });
  });
});
