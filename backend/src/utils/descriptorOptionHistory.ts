// descriptorOptionHistory.ts — Connector option lifecycle, slice OL-1 (card e8abb985).
//
// The withdrawn-option ("retired-option") catalog and the descriptor diff are
// PURE FUNCTIONS of a Connector's immutable descriptor version rows
// (migration 076: versions are append-only and never change). Nothing here
// reads or writes the database and no table backs it (design §2.1, §2.2).
//
// Address grammar of one choice (design §2.1):
//   model / effort                       the Connector-level convention setting
//   model=<value> / effort=<value>       one convention value at Connector level
//   option:<key>  option:<key>=<value>   any other Connector option / enum value
//   param:<option>.<key>[=<value>]       an option's parameter / enum value
//   unit:<unitRef>                       a declared unit
//   unitInput:<unitRef>.<key>[=<value>]  a unit input / enum value (a unit's
//                                        `model`/`effort` input is the per-unit
//                                        convention, marked `convention`)
//
// Only values the DESCRIPTOR declares are ever named (enum choices). A value a
// holder typed into a free-text unit input never enters an address, an audit
// row or a count (Verifier condition C3).
import {
  CONVENTION_KEYS,
  type DescriptorAvailabilityCondition,
  type DescriptorParameter,
  type ServiceDescriptor,
} from './serviceDescriptor';

export type ChoiceKind =
  | 'setting'
  | 'value'
  | 'parameter'
  | 'parameterValue'
  | 'unit'
  | 'unitInput'
  | 'unitInputValue';

export interface ChoiceEntry {
  address: string;
  kind: ChoiceKind;
  /** Display label: label, else unit title, else the raw value or key. */
  label: string;
  /** Declared type of a setting / parameter / unit input; units carry their unit kind. */
  type: string | null;
  /** `model` or `effort` when this address belongs to the execution-options convention. */
  convention: 'model' | 'effort' | null;
  required: boolean;
  /** Canonical JSON of availableWhen, or null. */
  availableWhen: string | null;
  /** Units only: the roles the unit is marked for (default implementer). */
  roles: string[] | null;
}

export interface DiffEntry {
  address: string;
  kind: ChoiceKind;
  label: string;
  type: string | null;
  convention: 'model' | 'effort' | null;
  /** True when the address stayed but its declared type changed (shown as withdrawn + added). */
  typeChanged?: true;
}

export interface ChangedEntry {
  address: string;
  kind: ChoiceKind;
  /** Label in the FROM version. */
  label: string;
  fields: Array<'label' | 'required' | 'availableWhen' | 'roles'>;
  from: Partial<Pick<ChoiceEntry, 'label' | 'required' | 'roles'>> & { availableWhen?: unknown };
  to: Partial<Pick<ChoiceEntry, 'label' | 'required' | 'roles'>> & { availableWhen?: unknown };
}

export interface DescriptorDiff {
  added: DiffEntry[];
  withdrawn: DiffEntry[];
  changed: ChangedEntry[];
}

export interface DescriptorDiffCounts {
  added: number;
  withdrawn: number;
  changed: number;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`).join(',')}}`;
}

function conditions(raw: DescriptorAvailabilityCondition[] | undefined): string | null {
  return Array.isArray(raw) && raw.length > 0 ? canonical(raw) : null;
}

function isConventionKey(key: string): key is 'model' | 'effort' {
  return (CONVENTION_KEYS as readonly string[]).includes(key);
}

function addParam(
  out: Map<string, ChoiceEntry>,
  param: DescriptorParameter,
  settingAddress: string,
  settingKind: ChoiceKind,
  valuePrefix: string,
  valueKind: ChoiceKind,
  convention: 'model' | 'effort' | null,
): void {
  out.set(settingAddress, {
    address: settingAddress,
    kind: settingKind,
    label: typeof param.label === 'string' && param.label.length > 0 ? param.label : param.key,
    type: param.type ?? null,
    convention,
    required: param.required === true,
    availableWhen: conditions(param.availableWhen),
    roles: null,
  });
  if (param.type === 'enum' && Array.isArray(param.values)) {
    for (const choice of param.values) {
      if (!choice || typeof choice.value !== 'string') continue;
      const address = `${valuePrefix}=${choice.value}`;
      out.set(address, {
        address,
        kind: valueKind,
        label: typeof choice.label === 'string' && choice.label.length > 0 ? choice.label : choice.value,
        type: null,
        convention,
        required: false,
        availableWhen: conditions(choice.availableWhen),
        roles: null,
      });
    }
  }
}

// Version bodies are immutable, so the address map of one body object is too
// (callers never mutate the returned map). Memoised per object.
const choicesMemo = new WeakMap<object, Map<string, ChoiceEntry>>();

/** Every addressable choice one descriptor version declares, keyed by address. Treat the result as read-only. */
export function descriptorChoices(descriptor: ServiceDescriptor | null | undefined): Map<string, ChoiceEntry> {
  if (!descriptor || typeof descriptor !== 'object') return new Map();
  const memo = choicesMemo.get(descriptor);
  if (memo) return memo;
  const out = computeChoices(descriptor);
  choicesMemo.set(descriptor, out);
  return out;
}

function computeChoices(descriptor: ServiceDescriptor): Map<string, ChoiceEntry> {
  const out = new Map<string, ChoiceEntry>();
  const options = Array.isArray(descriptor.options) ? descriptor.options : [];
  for (const option of options) {
    if (!option || typeof option.key !== 'string') continue;
    const conv = isConventionKey(option.key) ? option.key : null;
    const settingAddress = conv ?? `option:${option.key}`;
    addParam(out, option, settingAddress, 'setting', settingAddress, 'value', conv);
    for (const param of Array.isArray(option.parameters) ? option.parameters : []) {
      if (!param || typeof param.key !== 'string') continue;
      const address = `param:${option.key}.${param.key}`;
      addParam(out, param, address, 'parameter', address, 'parameterValue', null);
    }
  }
  const units = Array.isArray(descriptor.units) ? descriptor.units : [];
  for (const unit of units) {
    if (!unit || typeof unit.unitRef !== 'string') continue;
    const address = `unit:${unit.unitRef}`;
    out.set(address, {
      address,
      kind: 'unit',
      label: typeof unit.title === 'string' && unit.title.length > 0 ? unit.title : unit.unitRef,
      type: unit.kind ?? null,
      convention: null,
      required: false,
      availableWhen: null,
      roles: Array.isArray(unit.roles) && unit.roles.length > 0 ? [...unit.roles].sort() : ['implementer'],
    });
    for (const input of Array.isArray(unit.inputs) ? unit.inputs : []) {
      if (!input || typeof input.key !== 'string') continue;
      const inputAddress = `unitInput:${unit.unitRef}.${input.key}`;
      addParam(
        out, input, inputAddress, 'unitInput', inputAddress, 'unitInputValue',
        isConventionKey(input.key) ? input.key : null,
      );
    }
  }
  return out;
}

function diffEntry(entry: ChoiceEntry, typeChanged = false): DiffEntry {
  return {
    address: entry.address,
    kind: entry.kind,
    label: entry.label,
    type: entry.type,
    convention: entry.convention,
    ...(typeChanged ? { typeChanged: true as const } : {}),
  };
}

/**
 * diff(from, to) over the addresses above (design §2.2). `from` may be null
 * (the first version: everything is added). A type change is a withdrawal of
 * the old address and an addition of the new one, both marked `typeChanged`.
 * Output order is deterministic (sorted by address).
 */
export function diffDescriptors(
  from: ServiceDescriptor | null | undefined,
  to: ServiceDescriptor | null | undefined,
): DescriptorDiff {
  const a = descriptorChoices(from);
  const b = descriptorChoices(to);
  const added: DiffEntry[] = [];
  const withdrawn: DiffEntry[] = [];
  const changed: ChangedEntry[] = [];
  const addresses = [...new Set([...a.keys(), ...b.keys()])].sort();
  for (const address of addresses) {
    const before = a.get(address);
    const after = b.get(address);
    if (before && !after) { withdrawn.push(diffEntry(before)); continue; }
    if (!before && after) { added.push(diffEntry(after)); continue; }
    if (!before || !after) continue;
    if (before.type !== after.type) {
      withdrawn.push(diffEntry(before, true));
      added.push(diffEntry(after, true));
      continue;
    }
    const fields: ChangedEntry['fields'] = [];
    const fromVals: ChangedEntry['from'] = {};
    const toVals: ChangedEntry['to'] = {};
    if (before.label !== after.label) { fields.push('label'); fromVals.label = before.label; toVals.label = after.label; }
    if (before.required !== after.required) { fields.push('required'); fromVals.required = before.required; toVals.required = after.required; }
    if (before.availableWhen !== after.availableWhen) {
      fields.push('availableWhen');
      fromVals.availableWhen = before.availableWhen === null ? null : JSON.parse(before.availableWhen);
      toVals.availableWhen = after.availableWhen === null ? null : JSON.parse(after.availableWhen);
    }
    if (canonical(before.roles) !== canonical(after.roles)) { fields.push('roles'); fromVals.roles = before.roles ?? undefined; toVals.roles = after.roles ?? undefined; }
    if (fields.length > 0) changed.push({ address, kind: before.kind, label: before.label, fields, from: fromVals, to: toVals });
  }
  return { added, withdrawn, changed };
}

export function diffCounts(diff: DescriptorDiff): DescriptorDiffCounts {
  return { added: diff.added.length, withdrawn: diff.withdrawn.length, changed: diff.changed.length };
}

// ---------------------------------------------------------------------------
// History: the withdrawn-option catalog (design §2.1).

export interface HistoryVersionInput {
  version: number;
  createdAt: string;
  createdByPrincipalId: string | null;
  retiredAt: string | null;
  contentHash?: string;
  descriptor: ServiceDescriptor;
}

export interface ChoiceInterval {
  fromVersion: number;
  /** Last version that offered it; null while the current version still offers it. */
  toVersion: number | null;
  retiredInVersion?: number;
  retiredAt?: string;
  retiredByPrincipalId?: string | null;
  /** Why the interval closed. */
  endReason?: 'withdrawn' | 'type_changed';
}

export interface ChoiceHistory {
  address: string;
  kind: ChoiceKind;
  /** The last display label the Connector declared for it. */
  label: string;
  /** Last declared type. */
  type: string | null;
  convention: 'model' | 'effort' | null;
  status: 'offered' | 'withdrawn';
  intervals: ChoiceInterval[];
}

export interface VersionHistoryEntry {
  version: number;
  createdAt: string;
  createdByPrincipalId: string | null;
  retiredAt: string | null;
  contentHash?: string;
  current: boolean;
  /** Counts against the previous version (the first version: everything added). */
  added: number;
  withdrawn: number;
  changed: number;
}

export interface OptionHistory {
  currentVersion: number | null;
  /** Newest first. */
  versions: VersionHistoryEntry[];
  /** Sorted by address. */
  choices: ChoiceHistory[];
  withdrawnCount: number;
}

/**
 * Walk versions 1..head in order (design §2.1). Each address gets a list of
 * intervals; a closed interval names the version that withdrew it, that
 * version's time and its publisher. A reintroduced choice opens a new
 * interval; a type change closes one interval and opens the next. A version
 * retired as a whole is listed with its date and does not by itself withdraw
 * its choices.
 */
export function buildOptionHistory(
  rows: HistoryVersionInput[],
  currentVersion: number | null,
): OptionHistory {
  const ordered = [...rows].sort((x, y) => x.version - y.version);
  const open = new Map<string, { entry: ChoiceEntry; fromVersion: number }>();
  const history = new Map<string, ChoiceHistory>();
  const versions: VersionHistoryEntry[] = [];
  let previous: ServiceDescriptor | null = null;
  let lastVersion: number | null = null;

  for (const row of ordered) {
    const choices = descriptorChoices(row.descriptor);
    const counts = diffCounts(diffDescriptors(previous, row.descriptor));
    versions.push({
      version: row.version,
      createdAt: row.createdAt,
      createdByPrincipalId: row.createdByPrincipalId,
      retiredAt: row.retiredAt,
      ...(row.contentHash ? { contentHash: row.contentHash } : {}),
      current: row.version === currentVersion,
      ...counts,
    });

    for (const [address, state] of [...open.entries()]) {
      const next = choices.get(address);
      if (next && next.type === state.entry.type) continue;
      const h = history.get(address)!;
      h.intervals.push({
        fromVersion: state.fromVersion,
        toVersion: lastVersion,
        retiredInVersion: row.version,
        retiredAt: row.createdAt,
        retiredByPrincipalId: row.createdByPrincipalId,
        endReason: next ? 'type_changed' : 'withdrawn',
      });
      open.delete(address);
    }
    for (const [address, entry] of choices) {
      const state = open.get(address);
      if (state) { state.entry = entry; } else { open.set(address, { entry, fromVersion: row.version }); }
      const h = history.get(address);
      if (h) {
        h.label = entry.label;
        h.type = entry.type;
        h.kind = entry.kind;
        h.convention = entry.convention;
      } else {
        history.set(address, {
          address, kind: entry.kind, label: entry.label, type: entry.type,
          convention: entry.convention, status: 'offered', intervals: [],
        });
      }
    }
    previous = row.descriptor;
    lastVersion = row.version;
  }

  for (const [address, state] of open) {
    history.get(address)!.intervals.push({ fromVersion: state.fromVersion, toVersion: null });
  }
  const choices = [...history.values()]
    .map((h) => ({ ...h, status: (open.has(h.address) ? 'offered' : 'withdrawn') as ChoiceHistory['status'] }))
    .sort((x, y) => (x.address < y.address ? -1 : x.address > y.address ? 1 : 0));
  return {
    currentVersion,
    versions: versions.reverse(),
    choices,
    withdrawnCount: choices.filter((c) => c.status === 'withdrawn').length,
  };
}

// ---------------------------------------------------------------------------
// Publish impact (design §2.4): which holders a publish puts into a blocking
// class. OL-1 computes the classes a DIFF can cause; the availability class
// (CHOICE_UNAVAILABLE) and the run gate arrive with the drift engine (OL-2).

export const PUBLISH_IMPACT_CLASSES = ['UNIT_WITHDRAWN', 'CHOICE_WITHDRAWN', 'REQUIRED_MISSING'] as const;
export type PublishImpactClass = (typeof PUBLISH_IMPACT_CLASSES)[number];

export interface HeldChoices {
  role: 'implementer' | 'shepherd' | 'verifier';
  unitRef?: string | null;
  options?: Record<string, unknown> | null;
  parameters?: Record<string, unknown> | null;
  unitInputs?: Record<string, unknown> | null;
  model?: string | null;
  /** Leave null for an effort the board estimated (not blocking, design §11 Q2). */
  effort?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function substituted(value: unknown): boolean {
  return typeof value === 'string' && /\{\{|\}\}/.test(value);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/**
 * The addresses a holder's SENT values occupy, read against `reference` (the
 * version under which they were chosen) to place the convention values at
 * Connector or unit level. A value under substitution (`{{…}}`, Blueprints)
 * is not judged. A free-text value only ever adds its setting address, and a
 * value `reference` does not declare (never offered there) adds none.
 */
export function heldChoiceAddresses(held: HeldChoices, reference: ServiceDescriptor | null | undefined): Set<string> {
  const out = new Set<string>();
  const declared = descriptorChoices(reference);
  const unitRef = typeof held.unitRef === 'string' && held.unitRef.length > 0 && !substituted(held.unitRef) ? held.unitRef : null;
  if (unitRef) out.add(`unit:${unitRef}`);
  // C3: a value address is formed only when `reference` DECLARES it (an enum
  // choice), so a free-text value never becomes an address, even in memory.
  const valueAddress = (prefix: string, value: unknown) => {
    out.add(prefix);
    if (typeof value === 'string' && !substituted(value) && declared.has(`${prefix}=${value}`)) out.add(`${prefix}=${value}`);
  };
  for (const [key, value] of Object.entries(isRecord(held.options) ? held.options : {})) {
    if (!present(value) || substituted(value)) continue;
    valueAddress(isConventionKey(key) ? key : `option:${key}`, value);
  }
  for (const [optKey, map] of Object.entries(isRecord(held.parameters) ? held.parameters : {})) {
    if (!isRecord(map)) continue;
    for (const [pKey, value] of Object.entries(map)) {
      if (!present(value) || substituted(value)) continue;
      valueAddress(`param:${optKey}.${pKey}`, value);
    }
  }
  if (unitRef) {
    for (const [key, value] of Object.entries(isRecord(held.unitInputs) ? held.unitInputs : {})) {
      if (!present(value) || substituted(value)) continue;
      valueAddress(`unitInput:${unitRef}.${key}`, value);
    }
  }
  const refUnit = unitRef ? reference?.units?.find((u) => u?.unitRef === unitRef) : undefined;
  for (const conv of ['model', 'effort'] as const) {
    const value = held[conv];
    if (typeof value !== 'string' || value.length === 0 || substituted(value)) continue;
    const unitDeclares = Boolean(refUnit?.inputs?.some((p) => p?.key === conv));
    const address = unitDeclares ? `unitInput:${unitRef}.${conv}=${value}` : `${conv}=${value}`;
    if (declared.has(address)) out.add(address);
  }
  return out;
}

function hasHeldValueFor(held: HeldChoices, entry: ChoiceEntry, unitRef: string | null): boolean {
  const opts = isRecord(held.options) ? held.options : {};
  if (entry.kind === 'setting') {
    const key = entry.convention ?? entry.address.slice('option:'.length);
    if (entry.convention && present(held[entry.convention])) return true;
    return present(opts[key]);
  }
  if (entry.kind === 'parameter') {
    const [optKey, pKey] = entry.address.slice('param:'.length).split('.', 2);
    if (!present(opts[optKey])) return true; // the option is not chosen: its parameter is not asked for
    const params = isRecord(held.parameters) ? held.parameters : {};
    const map = isRecord(params[optKey]) ? params[optKey] as Record<string, unknown> : {};
    return present(map[pKey]);
  }
  if (entry.kind === 'unitInput') {
    const rest = entry.address.slice('unitInput:'.length);
    const dot = rest.indexOf('.');
    const ref = rest.slice(0, dot);
    const key = rest.slice(dot + 1);
    if (ref !== unitRef) return true; // another unit's input: not this holder's concern
    if (entry.convention && present(held[entry.convention])) return true;
    const inputs = isRecord(held.unitInputs) ? held.unitInputs : {};
    return present(inputs[key]);
  }
  return true;
}

/**
 * The blocking classes one holder ENTERS because `to` replaces `from`
 * (design §2.3 classes a diff can cause). Pure.
 */
export function publishImpactClasses(
  held: HeldChoices,
  from: ServiceDescriptor | null | undefined,
  to: ServiceDescriptor | null | undefined,
  diff: DescriptorDiff = diffDescriptors(from, to),
): Set<PublishImpactClass> {
  const out = new Set<PublishImpactClass>();
  const before = descriptorChoices(from);
  const after = descriptorChoices(to);
  const withdrawn = new Set(diff.withdrawn.map((w) => w.address));
  const unitRef = typeof held.unitRef === 'string' && held.unitRef.length > 0 && !substituted(held.unitRef) ? held.unitRef : null;
  let unitGone = false;
  if (unitRef) {
    const was = before.get(`unit:${unitRef}`);
    const now = after.get(`unit:${unitRef}`);
    const roleWas = Boolean(was?.roles?.includes(held.role));
    const roleNow = Boolean(now?.roles?.includes(held.role));
    if (was && roleWas && (!now || !roleNow || withdrawn.has(`unit:${unitRef}`))) {
      out.add('UNIT_WITHDRAWN');
      unitGone = true;
    }
  }
  for (const address of heldChoiceAddresses(held, from)) {
    if (address.startsWith('unit:')) continue;
    if (unitGone && address.startsWith(`unitInput:${unitRef}.`)) continue;
    if (withdrawn.has(address)) { out.add('CHOICE_WITHDRAWN'); break; }
  }
  for (const entry of after.values()) {
    if (!entry.required) continue;
    if (entry.kind !== 'setting' && entry.kind !== 'parameter' && entry.kind !== 'unitInput') continue;
    if (entry.kind === 'unitInput' && (unitGone || !unitRef)) continue;
    const previously = before.get(entry.address);
    if (previously && previously.required && previously.type === entry.type) continue; // not newly required
    if (!hasHeldValueFor(held, entry, unitRef)) { out.add('REQUIRED_MISSING'); break; }
  }
  return out;
}
