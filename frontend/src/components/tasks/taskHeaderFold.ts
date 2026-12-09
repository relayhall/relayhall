/**
 * E1418 (card 08e36f18, design 49dae6fb section 1): the Task page's action row
 * is ONE line at every width. Space is reclaimed one step at a time, in a fixed
 * order (the owner's order first), from MEASURED widths, until the row fits.
 * No fixed fold breakpoints: the widths come from the row's hidden ruler.
 *
 * This module is pure: no DOM. The page measures, this plans.
 */

/** The controls that can fold, plus `labels` (the Status and Priority prefixes). */
export type FoldKey =
  | 'context' | 'accessMap' | 'share' | 'copyLink' | 'timeline'
  | 'rearm' | 'markStuck' | 'returnFeedback'
  | 'arm' | 'claim' | 'notices' | 'chip' | 'labels';

export type FoldForm = 'full' | 'icon' | 'menu';

export interface FoldStep {
  key: FoldKey;
  /** What the step does to the control: its words go (`icon`) or it moves into the More menu (`menu`). */
  to: 'icon' | 'menu';
}

/**
 * The fold order (design table, section 1). One step per level; a step applies
 * only when its control is present, so an absent control takes no level.
 * Status, Priority, the chip, Notices, Arm/Park, Claim Task and the menu button
 * never reach the menu.
 */
export const HEADER_FOLD_STEPS: ReadonlyArray<FoldStep> = [
  { key: 'context', to: 'icon' },
  { key: 'accessMap', to: 'icon' },
  { key: 'share', to: 'icon' },
  { key: 'copyLink', to: 'icon' },
  { key: 'timeline', to: 'icon' },
  { key: 'notices', to: 'icon' },
  { key: 'claim', to: 'icon' },
  { key: 'markStuck', to: 'icon' },
  { key: 'returnFeedback', to: 'icon' },
  { key: 'rearm', to: 'icon' },
  { key: 'arm', to: 'icon' },
  { key: 'chip', to: 'icon' },
  { key: 'labels', to: 'icon' },
  { key: 'context', to: 'menu' },
  { key: 'accessMap', to: 'menu' },
  { key: 'share', to: 'menu' },
  { key: 'copyLink', to: 'menu' },
  { key: 'timeline', to: 'menu' },
  { key: 'markStuck', to: 'menu' },
  { key: 'returnFeedback', to: 'menu' },
  { key: 'rearm', to: 'menu' },
];

/**
 * Option A (Verifier V-172, E1418): on a phone (below 768 px) the row cannot
 * hold the controls that never fold elsewhere, so Arm/Park and then Claim Task
 * become the last two steps, into the More menu (same labels). Above the phone
 * range they never fold into the menu.
 */
export const PHONE_FOLD_STEPS: ReadonlyArray<FoldStep> = [
  { key: 'arm', to: 'menu' },
  { key: 'claim', to: 'menu' },
];

/** The keys that may move into the More menu, in the menu's order. */
export const MENU_FOLD_KEYS: ReadonlyArray<FoldKey> = HEADER_FOLD_STEPS.filter(step => step.to === 'menu').map(step => step.key);

/**
 * One item of the row as measured. `full` and `icon` are its widths in each
 * form (a menu item takes no width). An item whose key is not a FoldKey (the
 * row's frame: gaps, separators, the menu button) never folds.
 */
export interface FoldItem {
  key: FoldKey | string;
  full: number;
  icon: number;
}

/** The steps that apply to this set of present items, in order. */
export function applicableSteps(items: ReadonlyArray<FoldItem>, phone = false): FoldStep[] {
  const present = new Set(items.map(item => item.key));
  return [...HEADER_FOLD_STEPS, ...(phone ? PHONE_FOLD_STEPS : [])].filter(step => present.has(step.key));
}

/** Each item's form at fold level `level` (0 = everything in full). */
export function formsAtLevel(items: ReadonlyArray<FoldItem>, level: number, phone = false): Map<string, FoldForm> {
  const forms = new Map<string, FoldForm>(items.map(item => [item.key, 'full' as FoldForm]));
  const steps = applicableSteps(items, phone);
  for (const step of steps.slice(0, Math.max(0, level))) forms.set(step.key, step.to);
  return forms;
}

/**
 * The row's width at a level. `gap` is the space between two neighbouring
 * controls: a control that moves into the menu takes its width AND one gap
 * with it. The frame item carries every gap as if every control were shown.
 */
export function rowWidthAtLevel(items: ReadonlyArray<FoldItem>, level: number, gap: number, phone = false): number {
  const forms = formsAtLevel(items, level, phone);
  let width = 0;
  for (const item of items) {
    const form = forms.get(item.key) ?? 'full';
    if (form === 'menu') width -= gap;
    else width += form === 'icon' ? item.icon : item.full;
  }
  return width;
}

/**
 * The smallest fold level at which the row fits `available` pixels. When even
 * the last level does not fit (about 320 px with a long Status value), the
 * last level is returned and the row scrolls inside itself; it never wraps.
 */
export function planHeaderFold(available: number, items: ReadonlyArray<FoldItem>, gap: number, phone = false): number {
  const max = applicableSteps(items, phone).length;
  for (let level = 0; level <= max; level += 1) {
    if (rowWidthAtLevel(items, level, gap, phone) <= available) return level;
  }
  return max;
}

/** The step that level `level` applied last (null at level 0), as `key:to`. */
export function lastAppliedStep(items: ReadonlyArray<FoldItem>, level: number, phone = false): string | null {
  if (level <= 0) return null;
  const step = applicableSteps(items, phone)[level - 1];
  return step ? `${step.key}:${step.to}` : null;
}
