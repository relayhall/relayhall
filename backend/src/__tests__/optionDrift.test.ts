/**
 * Connector option lifecycle, slice OL-2 (card e8abb985, design v0.2 §2.3):
 * the pure drift classifier. Every class, the unpinned Shepherd/Verifier rule
 * (C1) and the unit input value rule (C3: a free value never leaves the row).
 */
import { classifyRoleDrift, driftBlocksAutoRun, type DriftVersionRow } from '../utils/optionDrift';

const at = (n: number) => `2026-12-0${n}T10:00:00.000Z`;
function versions(...bodies: any[]): DriftVersionRow[] {
  return bodies.map((descriptor, i) => ({ version: i + 1, createdAt: at(i + 1), retiredAt: null, descriptor }));
}
const MODEL = (...values: Array<[string, string]>) => ({
  key: 'model', label: 'Model', type: 'enum', values: values.map(([value, label]) => ({ value, label })),
});
const EFFORT = (...values: string[]) => ({ key: 'effort', label: 'Effort', type: 'enum', values: values.map((value) => ({ value })) });

const V1 = {
  options: [MODEL(['m-old', 'Old model'], ['m-new', 'New model']), EFFORT('low', 'high'), { key: 'speed', label: 'Speed', type: 'enum', values: [{ value: 'fast', label: 'Fast' }, { value: 'slow', label: 'Slow' }] }],
  units: [{
    unitRef: 'flow:a', kind: 'workflow', title: 'Flow A', roles: ['implementer', 'shepherd'],
    inputs: [{ key: 'notes', label: 'Notes', type: 'string' }, { key: 'tier', label: 'Tier', type: 'enum', values: [{ value: 'gold', label: 'Gold' }, { value: 'tin', label: 'Tin' }] }],
  }],
};
const V2_NO_OLD = { ...V1, options: [MODEL(['m-new', 'New model']), EFFORT('low', 'high'), V1.options[2]] };

describe('OL-2 drift classifier (design §2.3)', () => {
  it('a pinned value withdrawn by a later version is CHOICE_WITHDRAWN with its legacy label and retirement; it blocks', () => {
    const d = classifyRoleDrift({ role: 'implementer', held: { model: 'm-old' }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, V2_NO_OLD) });
    expect(d.classes).toEqual(['CHOICE_WITHDRAWN']);
    expect(d.items).toEqual([{ class: 'CHOICE_WITHDRAWN', address: 'model=m-old', legacyLabel: 'Old model', heldValue: 'm-old', retiredInVersion: 2, retiredAt: at(2) }]);
    expect(driftBlocksAutoRun(d.classes, false)).toBe(true);
  });

  it('a value still offered under an older pin is PIN_BEHIND (notice only); the same version is clean', () => {
    const behind = classifyRoleDrift({ role: 'implementer', held: { model: 'm-new' }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, V2_NO_OLD) });
    expect(behind.classes).toEqual(['PIN_BEHIND']);
    expect(driftBlocksAutoRun(behind.classes, true)).toBe(false);
    const same = classifyRoleDrift({ role: 'implementer', held: { model: 'm-new' }, pinnedVersion: 2, currentVersion: 2, versions: versions(V1, V2_NO_OLD) });
    expect(same.classes).toEqual([]);
  });

  it('a unit gone from D_cur, or no longer marked for the role, is UNIT_WITHDRAWN; its inputs are covered by it', () => {
    const noUnit = { ...V1, units: [] };
    const d = classifyRoleDrift({ role: 'implementer', held: { unitRef: 'flow:a', unitInputs: { tier: 'gold' } }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, noUnit) });
    expect(d.classes).toEqual(['UNIT_WITHDRAWN']);
    expect(d.items.map((i) => [i.class, i.address, i.legacyLabel])).toEqual([['UNIT_WITHDRAWN', 'unit:flow:a', 'Flow A']]);
    const notForShepherd = { ...V1, units: [{ ...V1.units[0], roles: ['implementer'] }] };
    const s = classifyRoleDrift({ role: 'shepherd', held: { unitRef: 'flow:a' }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, notForShepherd) });
    expect(s.classes).toEqual(['UNIT_WITHDRAWN']);
  });

  it('a declared value made unavailable by availableWhen is CHOICE_UNAVAILABLE', () => {
    const v2 = { ...V1, options: [V1.options[0], V1.options[1], { ...V1.options[2], values: [{ value: 'fast', label: 'Fast', availableWhen: [{ setting: 'model', in: ['m-new'] }] }, { value: 'slow' }] }] };
    const d = classifyRoleDrift({ role: 'implementer', held: { options: { speed: 'fast', model: 'm-old' }, model: 'm-old' }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, v2) });
    expect(d.classes).toEqual(['CHOICE_UNAVAILABLE']);
    expect(d.items[0]).toMatchObject({ address: 'option:speed=fast', legacyLabel: 'Fast', heldValue: 'fast' });
  });

  it('a newly required setting the holder has no value for is REQUIRED_MISSING; one already required at the pin is not', () => {
    const req = { ...V1, options: [...V1.options, { key: 'region', label: 'Region', type: 'string', required: true }] };
    const d = classifyRoleDrift({ role: 'implementer', held: { model: 'm-new' }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, req) });
    expect(d.classes).toEqual(['REQUIRED_MISSING']);
    expect(d.items[0]).toMatchObject({ address: 'option:region', legacyLabel: 'Region' });
    const pinnedAtReq = classifyRoleDrift({ role: 'implementer', held: { model: 'm-new' }, pinnedVersion: 2, currentVersion: 2, versions: versions(V1, req) });
    expect(pinnedAtReq.classes).toEqual([]);
  });

  it('a pinned version retired as a whole is VERSION_RETIRED', () => {
    const rows = versions(V1, V2_NO_OLD);
    rows[0].retiredAt = at(3);
    const d = classifyRoleDrift({ role: 'implementer', held: { model: 'm-new' }, pinnedVersion: 1, currentVersion: 2, versions: rows });
    expect(d.classes).toEqual(['VERSION_RETIRED']);
    expect(driftBlocksAutoRun(d.classes, false)).toBe(true);
  });

  it('a value not valid under its own pin is NEVER_OFFERED: it blocks only with the switch ON', () => {
    const d = classifyRoleDrift({ role: 'implementer', held: { model: 'm-never' }, pinnedVersion: 1, currentVersion: 1, versions: versions(V1) });
    expect(d.classes).toEqual(['NEVER_OFFERED']);
    expect(d.items[0]).toMatchObject({ class: 'NEVER_OFFERED', address: 'model' });
    expect(d.items[0].heldValue).toBeUndefined();
    expect(driftBlocksAutoRun(d.classes, false)).toBe(false);
    expect(driftBlocksAutoRun(d.classes, true)).toBe(true);
  });

  it('the board-estimated effort no longer offered is ESTIMATE_WITHDRAWN (notice, never blocking); a chosen one blocks', () => {
    const v2 = { ...V1, options: [V1.options[0], EFFORT('high'), V1.options[2]] };
    const est = classifyRoleDrift({ role: 'implementer', held: { effort: 'low', effortEstimated: true }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, v2) });
    expect(est.classes).toEqual(['ESTIMATE_WITHDRAWN']);
    expect(driftBlocksAutoRun(est.classes, true)).toBe(false);
    const chosen = classifyRoleDrift({ role: 'implementer', held: { effort: 'low' }, pinnedVersion: 1, currentVersion: 2, versions: versions(V1, v2) });
    expect(chosen.classes).toEqual(['CHOICE_WITHDRAWN']);
  });

  it('a convention the Connector never declared is not judged (the board does not restrict it)', () => {
    const free = { options: [] };
    const d = classifyRoleDrift({ role: 'implementer', held: { model: 'anything' }, pinnedVersion: 1, currentVersion: 2, versions: versions(free, free) });
    expect(d.classes).toEqual(['PIN_BEHIND']);
  });

  describe('C1: an unpinned Shepherd/Verifier value is judged against the retired-option catalog', () => {
    it('a value an earlier version declared and D_cur withdrew is CHOICE_WITHDRAWN with the catalog label; it blocks', () => {
      const d = classifyRoleDrift({ role: 'shepherd', held: { model: 'm-old' }, pinnedVersion: null, currentVersion: 2, versions: versions(V1, V2_NO_OLD) });
      expect(d.classes).toEqual(['CHOICE_WITHDRAWN']);
      expect(d.items[0]).toMatchObject({ address: 'model=m-old', legacyLabel: 'Old model', retiredInVersion: 2, retiredAt: at(2) });
      expect(driftBlocksAutoRun(d.classes, false)).toBe(true);
    });
    it('a unit an earlier version declared for the role is UNIT_WITHDRAWN', () => {
      const d = classifyRoleDrift({ role: 'verifier', held: { unitRef: 'flow:a' }, pinnedVersion: null, currentVersion: 2,
        versions: versions({ ...V1, units: [{ ...V1.units[0], roles: ['verifier'] }] }, { ...V1, units: [] }) });
      expect(d.classes).toEqual(['UNIT_WITHDRAWN']);
    });
    it('a value no version ever declared is NEVER_OFFERED (blocks only with the switch ON)', () => {
      const d = classifyRoleDrift({ role: 'shepherd', held: { model: 'm-never' }, pinnedVersion: null, currentVersion: 2, versions: versions(V1, V2_NO_OLD) });
      expect(d.classes).toEqual(['NEVER_OFFERED']);
      expect(driftBlocksAutoRun(d.classes, false)).toBe(false);
    });
    it('VERSION_RETIRED and PIN_BEHIND never apply; a value still offered is clean', () => {
      const rows = versions(V1, V2_NO_OLD);
      rows[0].retiredAt = at(4);
      const d = classifyRoleDrift({ role: 'shepherd', held: { model: 'm-new' }, pinnedVersion: null, currentVersion: 2, versions: rows });
      expect(d.classes).toEqual([]);
    });
  });

  describe('C3: a free unit input value never leaves the row', () => {
    const SENTINEL = 'SENTINEL-free-text-7f3a91';
    it('a withdrawn free-valued input is addressed by key only; a declared enum value may be named', () => {
      const v2 = { ...V1, units: [{ ...V1.units[0], inputs: [] }] };
      const d = classifyRoleDrift({
        role: 'implementer', held: { unitRef: 'flow:a', unitInputs: { notes: SENTINEL, tier: 'gold' } },
        pinnedVersion: 1, currentVersion: 2, versions: versions(V1, v2),
      });
      expect(d.classes).toEqual(['CHOICE_WITHDRAWN']);
      expect(d.items.map((i) => i.address).sort()).toEqual(['unitInput:flow:a.notes', 'unitInput:flow:a.tier=gold']);
      expect(d.items.find((i) => i.address === 'unitInput:flow:a.tier=gold')?.heldValue).toBe('gold');
      expect(d.items.find((i) => i.address === 'unitInput:flow:a.notes')?.heldValue).toBeUndefined();
      expect(JSON.stringify(d)).not.toContain(SENTINEL);
    });
    it('a free value that was never valid (unpinned) is NEVER_OFFERED without the value', () => {
      const d = classifyRoleDrift({
        role: 'shepherd', held: { unitRef: 'flow:a', unitInputs: { ghost: SENTINEL } },
        pinnedVersion: null, currentVersion: 1, versions: versions(V1),
      });
      expect(d.classes).toEqual(['NEVER_OFFERED']);
      expect(JSON.stringify(d)).not.toContain(SENTINEL);
    });
  });

  it('a substituted Blueprint value ({{…}}) is not judged', () => {
    const d = classifyRoleDrift({ role: 'implementer', held: { model: '{{model}}' }, pinnedVersion: 2, currentVersion: 2, versions: versions(V1, V2_NO_OLD) });
    expect(d.classes).toEqual([]);
  });
});
