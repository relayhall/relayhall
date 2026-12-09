// optionDrift.ts — Connector option lifecycle, slice OL-2 (card e8abb985, design v0.2 §2.3).
//
// "Needs adjustment" is COMPUTED ON READ: a PURE function of the holder's held
// values, the descriptor version the values were chosen under (the pin) and the
// holder Connector's immutable version rows. Nothing here reads or writes the
// database (the gate and the reads live in services/ExecutionDriftService.ts).
//
// Classes (design §2.3):
//   VERSION_RETIRED    the pinned version is retired                         blocks
//   UNIT_WITHDRAWN     the held unit is gone from D_cur or not for the role  blocks
//   CHOICE_WITHDRAWN   a value valid under its pin is gone / retyped in D_cur blocks
//   CHOICE_UNAVAILABLE declared in D_cur but not available (availableWhen)   blocks
//   REQUIRED_MISSING   D_cur newly requires a setting the holder has no value blocks
//   NEVER_OFFERED      a held value was not valid under its own pin either   blocks only with the switch ON
//   ESTIMATE_WITHDRAWN the board-estimated effort is no longer offered       notice only (§11 Q2)
//   PIN_BEHIND         every value still valid, the pin is older            notice only (§11 Q6)
//
// An UNPINNED holder (a Shepherd or Verifier role profile with no Connector of
// its own, condition C1) has no pin: the retired-option catalog stands in for
// it. A value some earlier version of the holder Connector declared and D_cur
// does not is CHOICE_WITHDRAWN / UNIT_WITHDRAWN (holds runs); a value no version
// ever declared is NEVER_OFFERED. VERSION_RETIRED and PIN_BEHIND never apply.
//
// Unit input values (condition C3): an item carries `heldValue` ONLY when the
// value is a choice the descriptor itself declares (an enum value). A value a
// person typed never leaves this module, not even in an address.
import {
  areAvailabilityClausesMet,
  inspectDescriptorConvention,
} from './executionOptionsPolicy';
import type {
  DescriptorOption,
  DescriptorParameter,
  DescriptorUnit,
  ServiceDescriptor,
} from './serviceDescriptor';

export const DRIFT_CLASSES = [
  'VERSION_RETIRED',
  'UNIT_WITHDRAWN',
  'CHOICE_WITHDRAWN',
  'CHOICE_UNAVAILABLE',
  'REQUIRED_MISSING',
  'NEVER_OFFERED',
  'ESTIMATE_WITHDRAWN',
  'PIN_BEHIND',
] as const;
export type DriftClass = (typeof DRIFT_CLASSES)[number];

/** The classes that hold automatic runs regardless of the owner's switch (design §4.3). */
export const BLOCKING_DRIFT_CLASSES: ReadonlySet<DriftClass> = new Set<DriftClass>([
  'VERSION_RETIRED',
  'UNIT_WITHDRAWN',
  'CHOICE_WITHDRAWN',
  'CHOICE_UNAVAILABLE',
  'REQUIRED_MISSING',
]);

export type DriftRole = 'implementer' | 'shepherd' | 'verifier';

export interface DriftVersionRow {
  version: number;
  createdAt: string | null;
  retiredAt: string | null;
  descriptor: ServiceDescriptor | null;
}

export interface DriftHeld {
  unitRef?: string | null;
  options?: Record<string, unknown> | null;
  parameters?: Record<string, unknown> | null;
  unitInputs?: Record<string, unknown> | null;
  model?: string | null;
  effort?: string | null;
  /** The worker's effort is the board's estimate (tasks.thinking_auto_estimated). */
  effortEstimated?: boolean;
}

export interface DriftItem {
  class: DriftClass;
  /** Address of the choice (design §2.1). A value appears in it only when the descriptor declares that value. */
  address: string;
  /** The label the Connector declared for it (in the version that offered it), else its key or title. */
  legacyLabel: string;
  /** Only when the held value is a declared choice (C3). */
  heldValue?: string;
  retiredInVersion?: number;
  retiredAt?: string | null;
}

export interface RoleDrift {
  classes: DriftClass[];
  items: DriftItem[];
  pinnedVersion: number | null;
  currentVersion: number;
}

export interface RoleDriftInput {
  role: DriftRole;
  held: DriftHeld;
  /** null: the holder is unpinned (C1) and is judged against the catalog. */
  pinnedVersion: number | null;
  currentVersion: number;
  /** Every stored version of the holder Connector (any order). */
  versions: DriftVersionRow[];
}

/** Whether a role with these classes holds automatic runs (`executionChoicesEnforced` from the database). */
export function driftBlocksAutoRun(classes: readonly DriftClass[], executionChoicesEnforced: boolean): boolean {
  return classes.some((c) => BLOCKING_DRIFT_CLASSES.has(c) || (c === 'NEVER_OFFERED' && executionChoicesEnforced));
}

// ---------------------------------------------------------------------------

type Scalar = string | number | boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

function substituted(value: unknown): boolean {
  return typeof value === 'string' && /\{\{|\}\}/.test(value);
}

function labelOf(p: { key: string; label?: string }): string {
  return typeof p.label === 'string' && p.label.length > 0 ? p.label : p.key;
}

function acceptable(decl: DescriptorParameter, value: unknown): boolean {
  const t = decl.type;
  if (t === 'boolean') return typeof value === 'boolean';
  if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (t === 'string' || t === 'resourceSelector') return typeof value === 'string' && value.length <= 4096;
  if (t === 'enum') return typeof value === 'string' && Array.isArray(decl.values) && decl.values.some((v) => v && v.value === value);
  if (t === 'secretReference') return typeof value === 'string' && Array.isArray(decl.allowedReferences) && decl.allowedReferences.includes(value);
  return false;
}

/** One held, sent value (or the held unit). */
type Slot =
  | { kind: 'unit'; unitRef: string }
  | { kind: 'option'; key: string; value: Scalar }
  | { kind: 'param'; option: string; key: string; value: Scalar }
  | { kind: 'unitInput'; unitRef: string; key: string; value: Scalar }
  | { kind: 'conv'; conv: 'model' | 'effort'; value: string; estimated: boolean };

function heldSlots(held: DriftHeld): { slots: Slot[]; unitRef: string | null } {
  const slots: Slot[] = [];
  const unitRef = typeof held.unitRef === 'string' && held.unitRef.length > 0 && !substituted(held.unitRef) ? held.unitRef : null;
  if (unitRef) slots.push({ kind: 'unit', unitRef });
  const options = isRecord(held.options) ? held.options : {};
  const convFromOptions: Partial<Record<'model' | 'effort', string>> = {};
  for (const [key, value] of Object.entries(options)) {
    if (!present(value) || substituted(value)) continue;
    if (key === 'model' || key === 'effort') {
      if (typeof value === 'string') convFromOptions[key] = value;
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') slots.push({ kind: 'option', key, value });
  }
  const params = isRecord(held.parameters) ? held.parameters : {};
  for (const [option, map] of Object.entries(params)) {
    if (!isRecord(map) || !present(options[option])) continue; // a parameter of an option not chosen is not sent
    for (const [key, value] of Object.entries(map)) {
      if (!present(value) || substituted(value)) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') slots.push({ kind: 'param', option, key, value });
    }
  }
  if (unitRef) {
    const inputs = isRecord(held.unitInputs) ? held.unitInputs : {};
    for (const [key, value] of Object.entries(inputs)) {
      if (key === 'model' || key === 'effort') {
        if (typeof value === 'string' && present(value) && !substituted(value)) convFromOptions[key] = convFromOptions[key] ?? value;
        continue;
      }
      if (!present(value) || substituted(value)) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') slots.push({ kind: 'unitInput', unitRef, key, value });
    }
  }
  for (const conv of ['model', 'effort'] as const) {
    const column = held[conv];
    const value = typeof column === 'string' && column.length > 0 && !substituted(column) ? column : convFromOptions[conv];
    if (typeof value !== 'string' || value.length === 0) continue;
    slots.push({ kind: 'conv', conv, value, estimated: conv === 'effort' && held.effortEstimated === true });
  }
  return { slots, unitRef };
}

type Verdict =
  | { state: 'ok' | 'unavailable'; address: string; label: string; declaredValue: boolean }
  | { state: 'absent'; address: string; label: string | null; declaredValue: false }
  | { state: 'undeclared' }  // a convention value where the descriptor declares no such setting: not judged
  | { state: 'covered' };    // a unit input of a unit the descriptor does not declare (UNIT_WITHDRAWN covers it)

function findUnit(d: ServiceDescriptor | null, unitRef: string): DescriptorUnit | undefined {
  return Array.isArray(d?.units) ? d!.units!.find((u) => u && u.unitRef === unitRef) : undefined;
}

function findOption(d: ServiceDescriptor | null, key: string): DescriptorOption | undefined {
  return Array.isArray(d?.options) ? d!.options!.find((o) => o && o.key === key) : undefined;
}

function scalarVerdict(
  decl: DescriptorParameter | undefined,
  value: Scalar,
  settingAddress: string,
  availabilityValues: Record<string, unknown>,
): Verdict {
  if (!decl) return { state: 'absent', address: settingAddress, label: null, declaredValue: false };
  const isEnum = decl.type === 'enum';
  const choice = isEnum && typeof value === 'string' ? decl.values?.find((v) => v && v.value === value) : undefined;
  const address = choice ? `${settingAddress}=${choice.value}` : settingAddress;
  const label = choice ? (typeof choice.label === 'string' && choice.label.length > 0 ? choice.label : choice.value) : labelOf(decl);
  if (!acceptable(decl, value)) return { state: 'absent', address: settingAddress, label: labelOf(decl), declaredValue: false };
  const available = areAvailabilityClausesMet(decl.availableWhen as any, availabilityValues)
    && (!choice || areAvailabilityClausesMet(choice.availableWhen as any, availabilityValues));
  return { state: available ? 'ok' : 'unavailable', address, label, declaredValue: Boolean(choice) };
}

function judge(slot: Slot, d: ServiceDescriptor | null, held: DriftHeld, role: DriftRole, unitRef: string | null): Verdict {
  const options = isRecord(held.options) ? held.options : {};
  if (slot.kind === 'unit') {
    const unit = findUnit(d, slot.unitRef);
    const address = `unit:${slot.unitRef}`;
    if (!unit) return { state: 'absent', address, label: null, declaredValue: false };
    const roles = Array.isArray(unit.roles) && unit.roles.length > 0 ? unit.roles : ['implementer'];
    const label = typeof unit.title === 'string' && unit.title.length > 0 ? unit.title : unit.unitRef;
    if (!roles.includes(role)) return { state: 'absent', address, label, declaredValue: false };
    return { state: 'ok', address, label, declaredValue: false };
  }
  if (slot.kind === 'option') {
    return scalarVerdict(findOption(d, slot.key), slot.value, `option:${slot.key}`, options);
  }
  if (slot.kind === 'param') {
    const optDecl = findOption(d, slot.option);
    const pDecl = Array.isArray(optDecl?.parameters) ? optDecl!.parameters!.find((p) => p && p.key === slot.key) : undefined;
    const params = isRecord(held.parameters) && isRecord(held.parameters[slot.option]) ? held.parameters[slot.option] as Record<string, unknown> : {};
    return scalarVerdict(pDecl, slot.value, `param:${slot.option}.${slot.key}`, { ...options, ...params });
  }
  if (slot.kind === 'unitInput') {
    const unit = findUnit(d, slot.unitRef);
    if (!unit) return { state: 'covered' };
    const decl = Array.isArray(unit.inputs) ? unit.inputs.find((p) => p && p.key === slot.key) : undefined;
    const inputs = isRecord(held.unitInputs) ? held.unitInputs : {};
    return scalarVerdict(decl, slot.value, `unitInput:${slot.unitRef}.${slot.key}`, { ...options, ...inputs });
  }
  // Convention value: the selected unit's input wins over the Connector option (v3.8 §3.2).
  const conv = inspectDescriptorConvention(d, unitRef);
  const decl = slot.conv === 'model' ? conv.modelDecl : conv.effortDecl;
  const source = slot.conv === 'model' ? conv.modelSource : conv.effortSource;
  if (!decl) return { state: 'undeclared' };
  const settingAddress = source === 'unit' && unitRef ? `unitInput:${unitRef}.${slot.conv}` : slot.conv;
  const values: Record<string, unknown> = { ...options };
  if (slot.conv === 'effort' && present(held.model)) values.model = held.model;
  return scalarVerdict(decl as DescriptorParameter, slot.value, settingAddress, values);
}

function declared(v: Verdict): v is Extract<Verdict, { state: 'ok' | 'unavailable' }> {
  return v.state === 'ok' || v.state === 'unavailable';
}

/**
 * Classify one role (design §2.3). `versions` must hold the pin (when pinned)
 * and the current version; the whole history is used for labels, retirement
 * dates and, for an unpinned holder, the catalog.
 */
export function classifyRoleDrift(input: RoleDriftInput): RoleDrift {
  const { role, held, pinnedVersion, currentVersion } = input;
  const ordered = [...input.versions].filter((v) => v && Number.isInteger(v.version)).sort((a, b) => a.version - b.version);
  const byVersion = new Map(ordered.map((v) => [v.version, v]));
  const cur = byVersion.get(currentVersion)?.descriptor ?? null;
  const pinRow = pinnedVersion !== null ? byVersion.get(pinnedVersion) ?? null : null;
  const pinned = pinnedVersion !== null;
  const classes = new Set<DriftClass>();
  const items: DriftItem[] = [];
  const { slots, unitRef } = heldSlots(held);

  if (pinned && pinRow?.retiredAt) {
    classes.add('VERSION_RETIRED');
    items.push({ class: 'VERSION_RETIRED', address: `version:${pinnedVersion}`, legacyLabel: `v${pinnedVersion}`, retiredAt: pinRow.retiredAt });
  }

  // The version that withdrew a choice: the first version after the last one
  // (from `from` on) that still declares it.
  const retirement = (slot: Slot, from: number): { retiredInVersion?: number; retiredAt?: string | null; label?: string } => {
    let last: { version: number; label: string } | null = null;
    for (const row of ordered) {
      if (row.version < from) continue;
      const v = judge(slot, row.descriptor, held, role, unitRef);
      if (declared(v)) { last = { version: row.version, label: v.label }; continue; }
      if (last) return { retiredInVersion: row.version, retiredAt: row.createdAt, label: last.label };
    }
    return last ? { label: last.label } : {};
  };

  let unitGone = false;
  for (const slot of slots) {
    const now = judge(slot, cur, held, role, unitRef);
    if (now.state === 'covered') continue;
    if (now.state === 'unavailable') {
      if (slot.kind === 'conv' && slot.estimated) {
        classes.add('ESTIMATE_WITHDRAWN');
        items.push({ class: 'ESTIMATE_WITHDRAWN', address: now.address, legacyLabel: now.label, heldValue: slot.value });
        continue;
      }
      classes.add('CHOICE_UNAVAILABLE');
      items.push({
        class: 'CHOICE_UNAVAILABLE', address: now.address, legacyLabel: now.label,
        ...(now.declaredValue && typeof (slot as any).value === 'string' ? { heldValue: String((slot as any).value) } : {}),
      });
      continue;
    }
    if (now.state === 'ok') continue;

    // Not offered by D_cur (absent, retyped, or a convention no longer declared).
    let origin: Verdict | null = null;
    let originVersion: number | null = null;
    if (pinned) {
      const atPin = judge(slot, pinRow?.descriptor ?? null, held, role, unitRef);
      if (atPin.state === 'undeclared' || atPin.state === 'covered') continue; // not judged under its own pin
      if (declared(atPin)) { origin = atPin; originVersion = pinnedVersion; }
    } else {
      for (const row of ordered) {
        const v = judge(slot, row.descriptor, held, role, unitRef);
        if (declared(v)) { origin = v; originVersion = row.version; }
      }
      if (!origin && now.state === 'undeclared') {
        const everDeclaredSetting = ordered.some((row) => judge(slot, row.descriptor, held, role, unitRef).state !== 'undeclared');
        if (!everDeclaredSetting) continue; // a convention no version ever declared: not judged
      }
    }

    if (!origin || originVersion === null) {
      // Not valid under its own pin (or never declared by any version): NEVER_OFFERED.
      const address = now.state === 'absent' ? now.address : (slot.kind === 'conv' ? slot.conv : 'unknown');
      classes.add('NEVER_OFFERED');
      items.push({
        class: 'NEVER_OFFERED',
        address,
        legacyLabel: now.state === 'absent' && now.label ? now.label : (slot.kind === 'unit' ? slot.unitRef : slot.kind === 'conv' ? slot.conv : slot.key),
      });
      continue;
    }

    const ret = retirement(slot, pinned ? originVersion : ordered.find((r) => declared(judge(slot, r.descriptor, held, role, unitRef)))?.version ?? originVersion);
    const legacyLabel = ret.label ?? origin.label;
    const heldValue = origin.declaredValue && (slot.kind === 'conv' || typeof (slot as any).value === 'string') ? String((slot as any).value) : undefined;
    const cls: DriftClass = slot.kind === 'unit'
      ? 'UNIT_WITHDRAWN'
      : slot.kind === 'conv' && slot.estimated ? 'ESTIMATE_WITHDRAWN' : 'CHOICE_WITHDRAWN';
    if (slot.kind === 'unit') unitGone = true;
    classes.add(cls);
    items.push({
      class: cls,
      address: origin.address,
      legacyLabel,
      ...(heldValue !== undefined ? { heldValue } : {}),
      ...(ret.retiredInVersion !== undefined ? { retiredInVersion: ret.retiredInVersion, retiredAt: ret.retiredAt ?? null } : {}),
    });
  }

  // REQUIRED_MISSING: a setting D_cur requires that the holder has no value
  // for, and that was not already required where the values were chosen.
  if (cur && (pinned || slots.length > 0)) {
    const options = isRecord(held.options) ? held.options : {};
    const required: Array<{ address: string; label: string; has: boolean; reqIn: (d: ServiceDescriptor | null) => boolean }> = [];
    for (const opt of Array.isArray(cur.options) ? cur.options : []) {
      if (!opt || typeof opt.key !== 'string') continue;
      const conv = opt.key === 'model' || opt.key === 'effort' ? opt.key : null;
      if (opt.required) {
        required.push({
          address: conv ?? `option:${opt.key}`,
          label: labelOf(opt),
          has: present(options[opt.key]) || (conv !== null && present(held[conv])),
          reqIn: (d) => Boolean(findOption(d, opt.key)?.required && findOption(d, opt.key)?.type === opt.type),
        });
      }
      if (!present(options[opt.key])) continue; // parameters are asked for only once their option is chosen
      for (const p of Array.isArray(opt.parameters) ? opt.parameters : []) {
        if (!p?.required) continue;
        const map = isRecord(held.parameters) && isRecord(held.parameters[opt.key]) ? held.parameters[opt.key] as Record<string, unknown> : {};
        required.push({
          address: `param:${opt.key}.${p.key}`,
          label: labelOf(p),
          has: present(map[p.key]),
          reqIn: (d) => {
            const pd = findOption(d, opt.key)?.parameters?.find((x) => x && x.key === p.key);
            return Boolean(pd?.required && pd.type === p.type);
          },
        });
      }
    }
    const curUnit = unitRef && !unitGone ? findUnit(cur, unitRef) : undefined;
    if (curUnit) {
      const inputs = isRecord(held.unitInputs) ? held.unitInputs : {};
      for (const inp of Array.isArray(curUnit.inputs) ? curUnit.inputs : []) {
        if (!inp?.required) continue;
        const conv = inp.key === 'model' || inp.key === 'effort' ? inp.key : null;
        required.push({
          address: `unitInput:${curUnit.unitRef}.${inp.key}`,
          label: labelOf(inp),
          has: present(inputs[inp.key]) || (conv !== null && present(held[conv])),
          reqIn: (d) => {
            const ud = findUnit(d, curUnit.unitRef)?.inputs?.find((x) => x && x.key === inp.key);
            return Boolean(ud?.required && ud.type === inp.type);
          },
        });
      }
    }
    for (const r of required) {
      if (r.has) continue;
      const newly = pinned
        ? !r.reqIn(pinRow?.descriptor ?? null)
        : ordered.some((row) => row.version !== currentVersion && !r.reqIn(row.descriptor));
      if (!newly) continue;
      classes.add('REQUIRED_MISSING');
      items.push({ class: 'REQUIRED_MISSING', address: r.address, legacyLabel: r.label });
    }
  }

  // PIN_BEHIND only when EVERY held value is still valid in D_cur (design §2.3).
  if (pinned && pinnedVersion! < currentVersion && classes.size === 0) {
    classes.add('PIN_BEHIND');
  }

  const order = new Map(DRIFT_CLASSES.map((c, i) => [c, i]));
  return {
    classes: [...classes].sort((a, b) => order.get(a)! - order.get(b)!),
    items,
    pinnedVersion,
    currentVersion,
  };
}
