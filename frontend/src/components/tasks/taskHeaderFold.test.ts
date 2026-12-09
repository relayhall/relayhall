import { describe, expect, test } from 'vitest';
import {
  HEADER_FOLD_STEPS, MENU_FOLD_KEYS, PHONE_FOLD_STEPS, applicableSteps, formsAtLevel, lastAppliedStep, planHeaderFold, rowWidthAtLevel,
  type FoldItem, type FoldKey,
} from './taskHeaderFold';

// E1418 (card 08e36f18, design 49dae6fb section 3): the planner over measured widths.
const NEVER_MENU: FoldKey[] = ['arm', 'claim', 'notices', 'chip', 'labels'];
const GAP = 8;

function item(key: FoldKey, full: number, icon: number): FoldItem {
  return { key, full, icon };
}

// Widths of the order a real row has (labels, chip, lifecycle, utilities); the frame holds gaps and the menu button.
const WIDTHS: Record<FoldKey, [number, number]> = {
  labels: [250, 170], chip: [120, 30], arm: [80, 44], rearm: [100, 44], markStuck: [120, 44], returnFeedback: [190, 44],
  claim: [120, 44], notices: [110, 44], timeline: [110, 44], copyLink: [110, 44], share: [90, 44], accessMap: [180, 44], context: [130, 44],
};
const set = (keys: FoldKey[], frame = 200): FoldItem[] => [...keys.map(key => item(key, ...WIDTHS[key])), { key: 'frame', full: frame, icon: frame }];

const SETS: Record<string, FoldItem[]> = {
  // her card: To Do, unclaimed, 2 notices, Re-arm and Claim (Timeline present: 768-1279 px)
  'to do unclaimed + notices + Re-arm + Claim': set(['labels', 'chip', 'arm', 'rearm', 'claim', 'notices', 'timeline', 'copyLink', 'share', 'accessMap', 'context']),
  'review with Return and Mark Stuck': set(['labels', 'chip', 'arm', 'returnFeedback', 'markStuck', 'claim', 'notices', 'copyLink', 'share', 'accessMap', 'context']),
  'reader with no Arm or Claim': set(['labels', 'chip', 'notices', 'copyLink', 'share', 'context']),
  'no notices': set(['labels', 'chip', 'arm', 'claim', 'copyLink', 'share', 'accessMap', 'context']),
};

describe('planHeaderFold (E1418)', () => {
  test('her order comes first: View context, then Open in Access map, each to its icon', () => {
    expect(HEADER_FOLD_STEPS.slice(0, 2)).toEqual([{ key: 'context', to: 'icon' }, { key: 'accessMap', to: 'icon' }]);
    // every control turns to its icon before any control moves into the menu
    const firstMenu = HEADER_FOLD_STEPS.findIndex(step => step.to === 'menu');
    expect(HEADER_FOLD_STEPS.slice(firstMenu).every(step => step.to === 'menu')).toBe(true);
    // the menu takes them in the same order
    expect(MENU_FOLD_KEYS).toEqual(['context', 'accessMap', 'share', 'copyLink', 'timeline', 'markStuck', 'returnFeedback', 'rearm']);
    // Claim Task is the last lifecycle action to lose its word; never-menu controls have no menu step
    expect(HEADER_FOLD_STEPS.filter(step => step.to === 'menu').some(step => NEVER_MENU.includes(step.key))).toBe(false);
  });

  for (const [name, items] of Object.entries(SETS)) {
    test(`${name}: L is minimal and monotonic, steps in table order, never-fold controls stay, the menu holds exactly the folded set`, () => {
      const steps = applicableSteps(items);
      const present = new Set(items.map(i => i.key));
      // absent controls take no step
      expect(steps.every(step => present.has(step.key))).toBe(true);
      expect(steps).toEqual(HEADER_FOLD_STEPS.filter(step => present.has(step.key)));
      let previous = Number.POSITIVE_INFINITY;
      for (let available = 0; available <= 2400; available += 7) {
        const level = planHeaderFold(available, items, GAP);
        expect(level).toBeGreaterThanOrEqual(0);
        expect(level).toBeLessThanOrEqual(steps.length);
        // minimal: it fits at L (unless the last level, the scroll resort) and did not fit at L - 1
        if (level < steps.length) expect(rowWidthAtLevel(items, level, GAP)).toBeLessThanOrEqual(available);
        if (level > 0) expect(rowWidthAtLevel(items, level - 1, GAP)).toBeGreaterThan(available);
        // monotonic: more room never folds more
        expect(level).toBeLessThanOrEqual(previous);
        previous = level;
        // steps applied in table order: exactly the first L applicable steps
        const forms = formsAtLevel(items, level);
        for (const [index, step] of steps.entries()) {
          const form = forms.get(step.key);
          if (index < level) {
            const laterStep = steps.slice(index + 1, level).find(s => s.key === step.key);
            expect(form).toBe(laterStep ? laterStep.to : step.to);
          }
        }
        // never-fold controls never reach the menu
        for (const key of NEVER_MENU) if (present.has(key)) expect(forms.get(key)).not.toBe('menu');
        // the menu holds exactly the folded set
        const inMenu = [...forms].filter(([, form]) => form === 'menu').map(([key]) => key);
        const expectedMenu = steps.slice(0, level).filter(step => step.to === 'menu').map(step => step.key);
        expect(inMenu.sort()).toEqual([...expectedMenu].sort());
      }
      expect(planHeaderFold(100_000, items, GAP)).toBe(0);
      expect(planHeaderFold(0, items, GAP)).toBe(steps.length);
    });
  }

  test('a control in the menu takes its gap with it; the last applied step is named', () => {
    const items = set(['labels', 'chip', 'arm', 'claim', 'share', 'context'], 100);
    const steps = applicableSteps(items);
    const contextMenu = steps.findIndex(step => step.key === 'context' && step.to === 'menu') + 1;
    expect(rowWidthAtLevel(items, contextMenu, GAP)).toBe(rowWidthAtLevel(items, contextMenu - 1, GAP) - WIDTHS.context[1] - GAP);
    expect(lastAppliedStep(items, 0)).toBeNull();
    expect(lastAppliedStep(items, 1)).toBe('context:icon');
    expect(lastAppliedStep(items, contextMenu)).toBe('context:menu');
  });

  test('a row that cannot fit at the last level returns the last level (the row then scrolls inside itself)', () => {
    const items = SETS['to do unclaimed + notices + Re-arm + Claim'];
    const last = applicableSteps(items).length;
    expect(planHeaderFold(rowWidthAtLevel(items, last, GAP) - 1, items, GAP)).toBe(last);
    const forms = formsAtLevel(items, last);
    expect(['arm', 'claim', 'notices', 'chip', 'labels'].map(key => forms.get(key))).toEqual(['icon', 'icon', 'icon', 'icon', 'icon']);
  });

  test('option A (V-172): on a phone Arm/Park then Claim Task are the last two steps, into the menu; never above the phone range', () => {
    const items = SETS['to do unclaimed + notices + Re-arm + Claim'];
    const desktop = applicableSteps(items);
    const phone = applicableSteps(items, true);
    expect(phone.slice(0, desktop.length)).toEqual(desktop);
    expect(phone.slice(desktop.length)).toEqual([...PHONE_FOLD_STEPS]);
    expect(PHONE_FOLD_STEPS).toEqual([{ key: 'arm', to: 'menu' }, { key: 'claim', to: 'menu' }]);
    // above the phone range they never reach the menu, at any width
    for (let available = 0; available <= 2400; available += 50) {
      const forms = formsAtLevel(items, planHeaderFold(available, items, GAP), false);
      expect(forms.get('arm')).not.toBe('menu');
      expect(forms.get('claim')).not.toBe('menu');
    }
    // on a phone, a row that fits once both are in the menu stops there, and Arm goes first
    const last = phone.length;
    const fitsAtLast = rowWidthAtLevel(items, last, GAP, true);
    expect(planHeaderFold(fitsAtLast, items, GAP, true)).toBe(last);
    expect(lastAppliedStep(items, last, true)).toBe('claim:menu');
    const armOnly = formsAtLevel(items, last - 1, true);
    expect([armOnly.get('arm'), armOnly.get('claim')]).toEqual(['menu', 'icon']);
    expect(rowWidthAtLevel(items, last, GAP, true)).toBe(rowWidthAtLevel(items, last - 2, GAP, true) - WIDTHS.arm[1] - WIDTHS.claim[1] - 2 * GAP);
  });

  test('E1463 right-to-left collapse: utility group icon-only -> notices icon-only -> Claim Task icon-only while Arm/Return/Mark Stuck keep labels', () => {
    const items = SETS['review with Return and Mark Stuck'];
    // Step 1: right utility group collapsed to icon-only; notices keeps label
    const step1 = formsAtLevel(items, 4);
    expect([step1.get('context'), step1.get('accessMap'), step1.get('share'), step1.get('copyLink')]).toEqual(['icon', 'icon', 'icon', 'icon']);
    expect(step1.get('notices')).toBe('full');
    expect(step1.get('claim')).toBe('full');
    // Step 2: notices collapses to icon-only too; Claim Task + lifecycle keep labels
    const step2 = formsAtLevel(items, 5);
    expect(step2.get('notices')).toBe('icon');
    expect([step2.get('claim'), step2.get('markStuck'), step2.get('returnFeedback'), step2.get('arm')]).toEqual(['full', 'full', 'full', 'full']);
    // Step 3: Claim Task collapses to icon-only; Arm, Return with feedback, Mark Stuck keep labels
    const step3 = formsAtLevel(items, 6);
    expect(step3.get('claim')).toBe('icon');
    expect([step3.get('arm'), step3.get('returnFeedback'), step3.get('markStuck')]).toEqual(['full', 'full', 'full']);
  });
});
