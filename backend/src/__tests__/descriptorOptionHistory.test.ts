/**
 * Connector option lifecycle, slice OL-1 (card e8abb985, design §2.1-§2.4):
 * the withdrawn-option catalog, the descriptor diff and the publish-impact
 * classes are pure functions of immutable descriptor versions.
 *
 * Property checks (design §8 OL-1): diff(a, a) is empty for every fixture;
 * diff(a, b) and diff(b, a) are mirror images; add then remove closes exactly
 * one interval; reintroduce opens a second; labels survive withdrawal. And
 * condition C3: a free-text unit input value never becomes an address.
 */
import {
  buildOptionHistory,
  descriptorChoices,
  diffCounts,
  diffDescriptors,
  heldChoiceAddresses,
  publishImpactClasses,
  type HistoryVersionInput,
} from '../utils/descriptorOptionHistory';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';
import { CLAUDE_CODE_DESCRIPTOR, N8N_DESCRIPTOR } from './fixtures/serviceDescriptors';

const d = (x: unknown) => x as ServiceDescriptor;

const BASE = d({
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'm-old', label: 'Old model' }, { value: 'm-new', label: 'New model' }] },
    { key: 'effort', type: 'enum', values: [{ value: 'low' }, { value: 'high' }] },
    { key: 'sandbox', label: 'Sandbox', type: 'enum', values: [{ value: 'ro', label: 'Read only' }, { value: 'rw' }],
      parameters: [{ key: 'mode', type: 'enum', values: [{ value: 'strict' }, { value: 'loose' }] }] },
    { key: 'note', type: 'string' },
  ],
  units: [
    { unitRef: 'review-flow', kind: 'workflow', title: 'Review flow', roles: ['verifier', 'shepherd'],
      inputs: [
        { key: 'model', type: 'enum', values: [{ value: 'u-model', label: 'Unit model' }] },
        { key: 'target', type: 'string' },
      ] },
  ],
});

const FIXTURES: ServiceDescriptor[] = [d(CLAUDE_CODE_DESCRIPTOR), d(N8N_DESCRIPTOR), BASE, d({ options: [] })];

function version(n: number, descriptor: ServiceDescriptor, by = `p${n}`): HistoryVersionInput {
  return { version: n, createdAt: `2026-12-0${n}T00:00:00.000Z`, createdByPrincipalId: by, retiredAt: null, descriptor };
}

describe('address model', () => {
  it('names convention values at Connector level, parameters, units and unit inputs (per-unit convention marked)', () => {
    const keys = [...descriptorChoices(BASE).keys()].sort();
    expect(keys).toEqual([
      'effort', 'effort=high', 'effort=low',
      'model', 'model=m-new', 'model=m-old',
      'option:note',
      'option:sandbox', 'option:sandbox=ro', 'option:sandbox=rw',
      'param:sandbox.mode', 'param:sandbox.mode=loose', 'param:sandbox.mode=strict',
      'unit:review-flow',
      'unitInput:review-flow.model', 'unitInput:review-flow.model=u-model',
      'unitInput:review-flow.target',
    ]);
    const choices = descriptorChoices(BASE);
    expect(choices.get('unitInput:review-flow.model=u-model')).toMatchObject({ convention: 'model', label: 'Unit model' });
    expect(choices.get('unit:review-flow')).toMatchObject({ label: 'Review flow', type: 'workflow', roles: ['shepherd', 'verifier'] });
    expect(choices.get('option:sandbox=rw')!.label).toBe('rw');
  });
});

describe('diff properties', () => {
  it.each(FIXTURES.map((f, i) => [i, f] as const))('diff(a, a) is empty (fixture %i)', (_i, f) => {
    expect(diffDescriptors(f, f)).toEqual({ added: [], withdrawn: [], changed: [] });
  });

  it('diff(a, b) and diff(b, a) are mirror images for every fixture pair', () => {
    for (const a of FIXTURES) {
      for (const b of FIXTURES) {
        const ab = diffDescriptors(a, b);
        const ba = diffDescriptors(b, a);
        expect(ab.added.map((x) => x.address)).toEqual(ba.withdrawn.map((x) => x.address));
        expect(ab.withdrawn.map((x) => x.address)).toEqual(ba.added.map((x) => x.address));
        expect(ab.changed.map((x) => x.address)).toEqual(ba.changed.map((x) => x.address));
      }
    }
  });

  it('the first version adds everything it declares', () => {
    expect(diffCounts(diffDescriptors(null, BASE))).toEqual({ added: descriptorChoices(BASE).size, withdrawn: 0, changed: 0 });
  });

  it('a withdrawn value carries its label from the FROM version; a type change is withdrawn + added', () => {
    const next = d({
      options: [
        { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'm-new', label: 'New model' }] },
        BASE.options[1],
        BASE.options[2],
        { key: 'note', type: 'number' },
      ],
      units: BASE.units,
    });
    const diff = diffDescriptors(BASE, next);
    expect(diff.withdrawn).toEqual([
      { address: 'model=m-old', kind: 'value', label: 'Old model', type: null, convention: 'model' },
      { address: 'option:note', kind: 'setting', label: 'note', type: 'string', convention: null, typeChanged: true },
    ]);
    expect(diff.added).toEqual([
      { address: 'option:note', kind: 'setting', label: 'note', type: 'number', convention: null, typeChanged: true },
    ]);
  });

  it('changed: label, required, availableWhen and unit roles', () => {
    const next = d({
      options: [
        { ...BASE.options[0], label: 'Model name', required: true },
        BASE.options[1],
        { ...BASE.options[2], availableWhen: [{ setting: 'model', in: ['m-new'] }] },
        BASE.options[3],
      ],
      units: [{ ...BASE.units![0], roles: ['verifier'] }],
    });
    const changed = diffDescriptors(BASE, next).changed;
    expect(changed.map((c) => [c.address, c.fields])).toEqual([
      ['model', ['label', 'required']],
      ['option:sandbox', ['availableWhen']],
      ['unit:review-flow', ['roles']],
    ]);
    expect(changed[2].to.roles).toEqual(['verifier']);
  });
});

describe('history walk', () => {
  const v2 = d({ options: [BASE.options[0], BASE.options[1], BASE.options[3]] }); // sandbox + unit withdrawn
  const v3 = BASE;                                                                 // both reintroduced

  it('add then remove closes exactly one interval, named by version, time and publisher', () => {
    const h = buildOptionHistory([version(1, BASE), version(2, v2)], 2);
    const sandbox = h.choices.find((c) => c.address === 'option:sandbox')!;
    expect(sandbox).toMatchObject({ status: 'withdrawn', label: 'Sandbox' });
    expect(sandbox.intervals).toEqual([{
      fromVersion: 1, toVersion: 1, retiredInVersion: 2, retiredAt: '2026-12-02T00:00:00.000Z',
      retiredByPrincipalId: 'p2', endReason: 'withdrawn',
    }]);
    expect(h.choices.filter((c) => c.status === 'withdrawn').map((c) => c.address)).toEqual([
      'option:sandbox', 'option:sandbox=ro', 'option:sandbox=rw',
      'param:sandbox.mode', 'param:sandbox.mode=loose', 'param:sandbox.mode=strict',
      'unit:review-flow', 'unitInput:review-flow.model', 'unitInput:review-flow.model=u-model',
      'unitInput:review-flow.target',
    ]);
    expect(h.withdrawnCount).toBe(10);
  });

  it('reintroduce opens a second interval and keeps the first', () => {
    const h = buildOptionHistory([version(3, v3), version(1, BASE), version(2, v2)], 3);
    const unit = h.choices.find((c) => c.address === 'unit:review-flow')!;
    expect(unit.status).toBe('offered');
    expect(unit.intervals).toEqual([
      expect.objectContaining({ fromVersion: 1, toVersion: 1, retiredInVersion: 2 }),
      { fromVersion: 3, toVersion: null },
    ]);
    expect(h.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(h.versions[0]).toMatchObject({ current: true, added: 10, withdrawn: 0 });
  });

  it('a type change closes one interval with type_changed and opens the next', () => {
    const typed = d({ options: [{ key: 'note', type: 'number' }] });
    const h = buildOptionHistory([version(1, d({ options: [{ key: 'note', type: 'string' }] })), version(2, typed)], 2);
    const note = h.choices.find((c) => c.address === 'option:note')!;
    expect(note.type).toBe('number');
    expect(note.intervals).toEqual([
      expect.objectContaining({ fromVersion: 1, toVersion: 1, retiredInVersion: 2, endReason: 'type_changed' }),
      { fromVersion: 2, toVersion: null },
    ]);
  });

  it('a version retired as a whole does not by itself withdraw its choices', () => {
    const h = buildOptionHistory([{ ...version(1, BASE), retiredAt: '2026-12-03T00:00:00.000Z' }, version(2, BASE)], 2);
    expect(h.withdrawnCount).toBe(0);
    expect(h.versions[1].retiredAt).toBe('2026-12-03T00:00:00.000Z');
  });
});

describe('held addresses and publish-impact classes', () => {
  it('C3: a free-text unit input value never becomes an address; a declared enum value does', () => {
    const held = heldChoiceAddresses({
      role: 'verifier', unitRef: 'review-flow',
      unitInputs: { target: 'secret-ish free text', model: 'u-model' },
    }, BASE);
    expect([...held].sort()).toEqual([
      'unit:review-flow',
      'unitInput:review-flow.model', 'unitInput:review-flow.model=u-model',
      'unitInput:review-flow.target',
    ]);
    expect([...held].some((a) => a.includes('secret-ish'))).toBe(false);
  });

  it('places the model at unit level when the held unit declares it, else at Connector level; substitutions are not judged', () => {
    expect(heldChoiceAddresses({ role: 'verifier', unitRef: 'review-flow', model: 'u-model' }, BASE))
      .toEqual(new Set(['unit:review-flow', 'unitInput:review-flow.model=u-model']));
    expect(heldChoiceAddresses({ role: 'implementer', model: 'm-old', effort: '{{effort}}' }, BASE))
      .toEqual(new Set(['model=m-old']));
  });

  const withdrawModel = d({ ...BASE, options: [{ ...BASE.options[0], values: [BASE.options[0].values![1]] }, ...BASE.options.slice(1)] });

  it('CHOICE_WITHDRAWN when a held value is withdrawn; nothing when an unheld one is', () => {
    expect(publishImpactClasses({ role: 'implementer', model: 'm-old' }, BASE, withdrawModel)).toEqual(new Set(['CHOICE_WITHDRAWN']));
    expect(publishImpactClasses({ role: 'implementer', model: 'm-new' }, BASE, withdrawModel)).toEqual(new Set());
  });

  it('UNIT_WITHDRAWN when the held unit goes or stops being marked for the role (its inputs are not double counted)', () => {
    const noUnit = d({ options: BASE.options });
    expect(publishImpactClasses({ role: 'verifier', unitRef: 'review-flow', unitInputs: { model: 'u-model' } }, BASE, noUnit))
      .toEqual(new Set(['UNIT_WITHDRAWN']));
    const verifierOnly = d({ ...BASE, units: [{ ...BASE.units![0], roles: ['verifier'] }] });
    expect(publishImpactClasses({ role: 'shepherd', unitRef: 'review-flow' }, BASE, verifierOnly)).toEqual(new Set(['UNIT_WITHDRAWN']));
    expect(publishImpactClasses({ role: 'verifier', unitRef: 'review-flow' }, BASE, verifierOnly)).toEqual(new Set());
  });

  it('REQUIRED_MISSING only for a NEWLY required setting the holder has no value for', () => {
    const requireNote = d({ ...BASE, options: BASE.options.map((o) => (o.key === 'note' ? { ...o, required: true } : o)) });
    expect(publishImpactClasses({ role: 'implementer', options: {} }, BASE, requireNote)).toEqual(new Set(['REQUIRED_MISSING']));
    expect(publishImpactClasses({ role: 'implementer', options: { note: 'x' } }, BASE, requireNote)).toEqual(new Set());
    expect(publishImpactClasses({ role: 'implementer', options: {} }, requireNote, requireNote)).toEqual(new Set());
  });

  it('a holder whose value was already invalid before the publish does not "enter" a class', () => {
    expect(publishImpactClasses({ role: 'implementer', model: 'never-offered' }, BASE, withdrawModel)).toEqual(new Set());
  });
});
