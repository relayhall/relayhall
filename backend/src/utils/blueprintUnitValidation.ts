import type { PoolClient } from 'pg';
import type { AuthorizationActor } from '../services/AuthorizationService';
import type { DescriptorParameter, ServiceDescriptor, UnitRole } from './serviceDescriptor';
import { areAvailabilityClausesMet, classifyExecutionActor, type AvailableWhenClause } from './executionOptionsPolicy';

export type BlueprintUnitMisfitKind =
  | 'connector_unavailable'
  | 'descriptor_changed'
  | 'unit_missing'
  | 'unit_role_not_marked'
  | 'unit_disabled'
  | 'input_missing'
  | 'input_type_changed'
  | 'input_choice_not_offered'
  | 'input_unavailable'
  | 'required_input_missing'
  | 'parameter_not_text';

export interface BlueprintUnitMisfit {
  code: string;
  kind: BlueprintUnitMisfitKind;
  role: UnitRole;
  unitRef?: string;
  key?: string;
  field: string;
  message: string;
}

export type BlueprintUnitInputSource = 'fixed' | 'parameter';

const PLACEHOLDER_EXACT = /^\{\{([a-z][a-z0-9_]*)\}\}$/;
const PLACEHOLDER_ANY = /\{\{([a-z][a-z0-9_]*)\}\}/g;

function matchesScalarType(
  declared: DescriptorParameter,
  value: unknown,
): { ok: true; value: string | number | boolean } | { ok: false; kind: 'input_type_changed' | 'input_choice_not_offered'; message: string } {
  switch (declared.type) {
    case 'string':
      if (typeof value !== 'string') {
        return { ok: false, kind: 'input_type_changed', message: `Input '${declared.key}' expects text (string)` };
      }
      return { ok: true, value };
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, kind: 'input_type_changed', message: `Input '${declared.key}' expects a finite number` };
      }
      return { ok: true, value };
    case 'boolean':
      if (typeof value !== 'boolean') {
        return { ok: false, kind: 'input_type_changed', message: `Input '${declared.key}' expects a boolean` };
      }
      return { ok: true, value };
    case 'enum': {
      if (typeof value !== 'string') {
        return { ok: false, kind: 'input_type_changed', message: `Input '${declared.key}' expects an enum string` };
      }
      const allowed = (declared.values ?? []).map((v) => v.value);
      if (!allowed.includes(value)) {
        return { ok: false, kind: 'input_choice_not_offered', message: `Choice '${value}' is no longer offered for input '${declared.key}'` };
      }
      return { ok: true, value };
    }
    case 'secretReference': {
      if (typeof value !== 'string' || value.length === 0) {
        return { ok: false, kind: 'input_type_changed', message: `Input '${declared.key}' expects a secret reference name` };
      }
      if (Array.isArray(declared.allowedReferences) && declared.allowedReferences.length > 0
        && !declared.allowedReferences.includes(value)) {
        return { ok: false, kind: 'input_choice_not_offered', message: `Secret reference '${value}' is not in allowedReferences for input '${declared.key}'` };
      }
      return { ok: true, value };
    }
    case 'resourceSelector':
      if (typeof value !== 'string' || value.length === 0) {
        return { ok: false, kind: 'input_type_changed', message: `Input '${declared.key}' expects a resource selector string` };
      }
      return { ok: true, value };
    default:
      return { ok: false, kind: 'input_type_changed', message: `Unsupported declared input type '${String(declared.type)}'` };
  }
}

/**
 * Validate a Blueprint unitRef + unitInputs block against a Connector descriptor
 * for the target role (`§6.5`), returning resolved scalar unitInputs, Fixed vs
 * parameter provenance (`E1402`), and per-field misfits rather than throwing.
 */
export function validateBlueprintUnitAndInputs(input: {
  role: UnitRole;
  fieldPrefix: string;
  descriptor: ServiceDescriptor | null | undefined;
  unitRef?: string | null;
  rawUnitInputs?: Record<string, unknown> | null;
  parameterValues?: Record<string, unknown>;
  substituteText?: (raw: string, values: Record<string, unknown>) => string;
}): {
  unitInputs: Record<string, string | number | boolean>;
  unitInputSources: Record<string, BlueprintUnitInputSource>;
  misfits: BlueprintUnitMisfit[];
} {
  const { role, fieldPrefix, descriptor, unitRef, rawUnitInputs, parameterValues, substituteText } = input;
  const misfits: BlueprintUnitMisfit[] = [];
  const unitInputs: Record<string, string | number | boolean> = {};
  const unitInputSources: Record<string, BlueprintUnitInputSource> = {};
  const rawEntries = rawUnitInputs && typeof rawUnitInputs === 'object' ? Object.entries(rawUnitInputs) : [];

  if (!unitRef) {
    if (rawEntries.length > 0) {
      misfits.push({
        code: 'UNIT_REF_REQUIRED_FOR_INPUTS',
        kind: 'unit_missing',
        role,
        field: `${fieldPrefix}.unitInputs`,
        message: 'unitInputs requires a declared unitRef',
      });
    }
    return { unitInputs, unitInputSources, misfits };
  }

  if (!descriptor) {
    misfits.push({
      code: 'CONNECTOR_UNAVAILABLE',
      kind: 'connector_unavailable',
      role,
      unitRef,
      field: fieldPrefix,
      message: `Connector descriptor is unavailable to validate unit '${unitRef}'`,
    });
    return { unitInputs, unitInputSources, misfits };
  }

  const units = descriptor.units ?? [];
  const unit = units.find((u) => u.unitRef === unitRef);
  if (!unit) {
    misfits.push({
      code: 'UNIT_NOT_IN_DESCRIPTOR',
      kind: 'unit_missing',
      role,
      unitRef,
      field: `${fieldPrefix}.unitRef`,
      message: `Unit '${unitRef}' is no longer declared by this Connector`,
    });
    return { unitInputs, unitInputSources, misfits };
  }

  if (Array.isArray(unit.roles) && !unit.roles.includes(role)) {
    misfits.push({
      code: 'UNIT_ROLE_NOT_ALLOWED',
      kind: 'unit_role_not_marked',
      role,
      unitRef,
      field: `${fieldPrefix}.unitRef`,
      message: `Unit '${unitRef}' is not marked for role '${role}'`,
    });
  }

  const declaredInputs = unit.inputs ?? [];
  const declaredByKey = new Map(declaredInputs.map((decl) => [decl.key, decl]));

  for (const [key, rawValue] of rawEntries) {
    const entryField = `${fieldPrefix}.unitInputs.${key}`;
    if (rawValue === undefined || rawValue === null) continue;
    const declared = declaredByKey.get(key);
    if (!declared) {
      misfits.push({
        code: 'INPUT_NOT_DECLARED',
        kind: 'input_missing',
        role,
        unitRef,
        key,
        field: entryField,
        message: `Input '${key}' is no longer declared on unit '${unitRef}'`,
      });
      continue;
    }

    const hasPlaceholder = typeof rawValue === 'string' && PLACEHOLDER_ANY.test(rawValue);
    PLACEHOLDER_ANY.lastIndex = 0;
    if (hasPlaceholder) {
      unitInputSources[key] = 'parameter';
      if (declared.type !== 'string') {
        misfits.push({
          code: 'BLUEPRINT_INVALID',
          kind: 'parameter_not_text',
          role,
          unitRef,
          key,
          field: entryField,
          message: `Parameter substitution for '${key}' requires a text input (declared '${declared.type}')`,
        });
        continue;
      }
      const exactMatch = PLACEHOLDER_EXACT.exec(rawValue as string);
      if (exactMatch && parameterValues && (parameterValues[exactMatch[1]] === null || parameterValues[exactMatch[1]] === undefined)) {
        // Optional parameter left blank: do not populate input value
        continue;
      }
      const resolved = substituteText && parameterValues
        ? substituteText(rawValue as string, parameterValues)
        : String(rawValue);
      unitInputs[key] = resolved;
      continue;
    }

    unitInputSources[key] = 'fixed';
    const checked = matchesScalarType(declared, rawValue);
    if (!checked.ok) {
      misfits.push({
        code: checked.kind === 'input_choice_not_offered' ? 'INPUT_CHOICE_NOT_OFFERED' : 'INPUT_TYPE_CHANGED',
        kind: checked.kind,
        role,
        unitRef,
        key,
        field: entryField,
        message: checked.message,
      });
      continue;
    }
    unitInputs[key] = checked.value;
  }

  // Evaluate availableWhen dependencies and required inputs against materialized values
  for (const [key, val] of Object.entries(unitInputs)) {
    const decl = declaredByKey.get(key) as (DescriptorParameter & { availableWhen?: AvailableWhenClause[] }) | undefined;
    if (!decl) continue;
    const entryField = `${fieldPrefix}.unitInputs.${key}`;
    if (!areAvailabilityClausesMet(decl.availableWhen, unitInputs)) {
      misfits.push({
        code: 'INPUT_UNAVAILABLE',
        kind: 'input_unavailable',
        role,
        unitRef,
        key,
        field: entryField,
        message: `Input '${key}' availability condition is not met on unit '${unitRef}'`,
      });
      continue;
    }
    if (decl.type === 'enum' && typeof val === 'string') {
      const choice = (decl.values ?? []).find((c) => c.value === val) as { value: string; availableWhen?: AvailableWhenClause[] } | undefined;
      if (choice && !areAvailabilityClausesMet(choice.availableWhen, unitInputs)) {
        misfits.push({
          code: 'INPUT_UNAVAILABLE',
          kind: 'input_unavailable',
          role,
          unitRef,
          key,
          field: entryField,
          message: `Choice '${val}' for input '${key}' is unavailable with current settings`,
        });
      }
    }
  }

  for (const decl of declaredInputs as Array<DescriptorParameter & { availableWhen?: AvailableWhenClause[] }>) {
    if (!decl.required) continue;
    if (!areAvailabilityClausesMet(decl.availableWhen, unitInputs)) continue;
    const present = unitInputs[decl.key];
    if ((present === undefined || present === null || present === '') && decl.default === undefined) {
      misfits.push({
        code: 'REQUIRED_INPUT_MISSING',
        kind: 'required_input_missing',
        role,
        unitRef,
        key: decl.key,
        field: `${fieldPrefix}.unitInputs.${decl.key}`,
        message: `Required input '${decl.key}' on unit '${unitRef}' must be supplied`,
      });
    }
  }

  return { unitInputs, unitInputSources, misfits };
}

/**
 * E1402 (§6.5 N5): partition unitInputs into Fixed vs parameter-filled inputs
 * for an automation running Blueprint setup.
 *  - Human login or human's unmarked Connector: applies all inputs directly.
 *  - Minted Agent or marked/non-person Connector: Fixed inputs apply directly
 *    without a request; parameter-filled ("Can change" / "Must fill") inputs
 *    require a §7 approval request.
 */
export async function evaluateAutomationUnitInputsForSetup(
  q: PoolClient,
  actor: AuthorizationActor | null | undefined,
  unitInputs: Record<string, unknown> | null | undefined,
  unitInputSources?: Record<string, BlueprintUnitInputSource> | null,
): Promise<{
  isAutomation: boolean;
  fixedInputs: Record<string, unknown>;
  parameterInputs: Record<string, unknown>;
}> {
  const cls = await classifyExecutionActor(q, actor);
  let isAutomation = cls.isAgent;

  // Hook for X3 (226_execution_choices_and_automation_mark.sql): once
  // services.automation_marked exists, treat a marked Connector credential as
  // an automation even when its root owner is a person.
  if (!isAutomation && cls.isConnector && actor?.principalId) {
    const colCheck = await q.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'services' AND column_name = 'automation_marked' LIMIT 1`,
    );
    if (colCheck.rows.length > 0) {
      const svcMark = await q.query(
        `SELECT automation_marked FROM services WHERE principal_id = $1 LIMIT 1`,
        [actor.principalId],
      );
      if (svcMark.rows[0]?.automation_marked === true) {
        isAutomation = true;
      }
    }
  }

  const fixedInputs: Record<string, unknown> = {};
  const parameterInputs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(unitInputs ?? {})) {
    if (v === undefined || v === null) continue;
    const src = unitInputSources?.[k] ?? 'fixed';
    if (src === 'parameter') parameterInputs[k] = v;
    else fixedInputs[k] = v;
  }

  return { isAutomation, fixedInputs, parameterInputs };
}
