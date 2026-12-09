/**
 * Execution Options v3.8 §3.3 & §3.6 client-side availability and role helpers.
 * Mirrors backend `evaluateBlockAvailability` / cascade pruning so unavailable
 * settings and choices disappear dynamically and stale dependent inputs clear.
 */
import type {
  DescriptorAvailabilityCondition,
  DescriptorField,
  DescriptorUnit,
  DescriptorUnitRole,
} from '../../hooks/useConnectorOptions';

export type DescriptorScalar = string | number | boolean;

/** §3.6 (E1367 / N3): units with omitted `roles` default to `['implementer']`. */
export function unitAllowsRole(unit: DescriptorUnit, role: DescriptorUnitRole): boolean {
  if (!Array.isArray(unit.roles) || unit.roles.length === 0) {
    return role === 'implementer';
  }
  return unit.roles.includes(role);
}

export function unitDisplayLabel(unit: DescriptorUnit): string {
  return unit.title || unit.label || unit.unitRef;
}

interface ScopedItem {
  id: string;
  isOwn: boolean;
  field: DescriptorField;
}

function resolveConditionTarget(
  setting: string,
  isOwnConsumer: boolean,
  ownMap: Map<string, ScopedItem>,
  parentMap: Map<string, ScopedItem>,
): ScopedItem | undefined {
  if (isOwnConsumer) {
    return ownMap.get(setting) ?? parentMap.get(setting);
  }
  return parentMap.get(setting);
}

function topologicalOrder(
  ownItems: ScopedItem[],
  parentItems: ScopedItem[],
  ownMap: Map<string, ScopedItem>,
  parentMap: Map<string, ScopedItem>,
): ScopedItem[] {
  const all = [...parentItems, ...ownItems];
  const byId = new Map(all.map(item => [item.id, item]));
  const state = new Map<string, 1 | 2>();
  const ordered: ScopedItem[] = [];

  const visit = (item: ScopedItem): boolean => {
    const s = state.get(item.id);
    if (s === 2) return true;
    if (s === 1) return false;
    state.set(item.id, 1);
    const deps: DescriptorAvailabilityCondition[] = [
      ...(item.field.availableWhen ?? []),
      ...(item.field.values ?? []).flatMap(v => v.availableWhen ?? []),
    ];
    for (const cond of deps) {
      const target = resolveConditionTarget(cond.setting, item.isOwn, ownMap, parentMap);
      if (target && byId.has(target.id)) {
        if (!visit(target)) return false;
      }
    }
    state.set(item.id, 2);
    ordered.push(item);
    return true;
  };

  for (const item of all) {
    if (!visit(item)) return all;
  }
  return ordered;
}

export interface DescriptorAvailabilityEvaluation {
  availableSettings: Set<string>;
  availableChoices: Map<string, Set<string>>;
}

export function evaluateDescriptorAvailability(
  ownFields: ReadonlyArray<DescriptorField>,
  ownValues: Record<string, DescriptorScalar | null | undefined>,
  parentFields: ReadonlyArray<DescriptorField> = [],
  parentValues: Record<string, DescriptorScalar | null | undefined> = {},
): DescriptorAvailabilityEvaluation {
  const parentItems: ScopedItem[] = parentFields.map(field => ({
    id: `parent:${field.key}`,
    isOwn: false,
    field,
  }));
  const ownItems: ScopedItem[] = ownFields.map(field => ({
    id: `own:${field.key}`,
    isOwn: true,
    field,
  }));
  const parentMap = new Map(parentItems.map(item => [item.field.key, item]));
  const ownMap = new Map(ownItems.map(item => [item.field.key, item]));
  const ordered = topologicalOrder(ownItems, parentItems, ownMap, parentMap);

  const env = new Map<string, string | boolean>();
  const seed = (items: ScopedItem[], values: Record<string, DescriptorScalar | null | undefined>) => {
    for (const item of items) {
      const v = values[item.field.key];
      if (typeof v === 'string' && v !== '') env.set(item.id, v);
      else if (typeof v === 'boolean') env.set(item.id, v);
    }
  };
  seed(parentItems, parentValues);
  seed(ownItems, ownValues);

  const condsMet = (conds: DescriptorAvailabilityCondition[] | undefined, isOwn: boolean): boolean => {
    if (!conds || conds.length === 0) return true;
    return conds.every(cond => {
      const target = resolveConditionTarget(cond.setting, isOwn, ownMap, parentMap);
      if (!target) return false;
      const val = env.get(target.id);
      return val !== undefined && cond.in.includes(val);
    });
  };

  const availableSettings = new Set<string>();
  const availableChoices = new Map<string, Set<string>>();

  for (const item of ordered) {
    if (!condsMet(item.field.availableWhen, item.isOwn)) {
      env.delete(item.id);
      continue;
    }
    if (item.isOwn) availableSettings.add(item.field.key);
    if (item.field.type === 'enum') {
      const choices = new Set<string>();
      for (const ch of item.field.values ?? []) {
        if (condsMet(ch.availableWhen, item.isOwn)) {
          choices.add(ch.value);
        }
      }
      if (item.isOwn) availableChoices.set(item.field.key, choices);
      const current = env.get(item.id);
      if (typeof current !== 'string' || !choices.has(current)) {
        env.delete(item.id);
      }
    }
  }

  return { availableSettings, availableChoices };
}

/**
 * Removes any values whose setting or enum choice is no longer available under
 * topological `availableWhen` evaluation.
 */
export function pruneUnavailableValues(
  ownFields: ReadonlyArray<DescriptorField>,
  ownValues: Record<string, DescriptorScalar>,
  parentFields: ReadonlyArray<DescriptorField> = [],
  parentValues: Record<string, DescriptorScalar> = {},
): Record<string, DescriptorScalar> {
  const { availableSettings, availableChoices } = evaluateDescriptorAvailability(
    ownFields,
    ownValues,
    parentFields,
    parentValues,
  );
  const next: Record<string, DescriptorScalar> = {};
  for (const field of ownFields) {
    const val = ownValues[field.key];
    if (val === undefined) continue;
    if (!availableSettings.has(field.key)) continue;
    if (field.type === 'enum') {
      const choices = availableChoices.get(field.key);
      if (typeof val !== 'string' || !choices?.has(val)) continue;
    }
    next[field.key] = val;
  }
  return next;
}
