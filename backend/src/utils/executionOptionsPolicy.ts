/**
 * Execution Options v3.8 policy module (ad038133, Slice X1).
 *
 * Centralizes:
 *   - The one reader of the owner's switch `executionChoicesEnforced` (Q10a; the
 *     database row written by an administrator session with step-up, X3), read in
 *     the caller's transaction (card ad038133 round 2, B5 / design C4).
 *   - Convention inspection (`§3.2`, `§18 rows 1, 3`): exact keys `model` and `effort`
 *     only (never `reasoningEffort`), with selected unit's `inputs` winning over
 *     Connector `options`.
 *   - Effective value resolution (`§4.2`, `§5.2`, `§5.3`, `§18 row 12`) — never fills
 *     descriptor defaults into stored or effective fields.
 *   - One-place block <-> run-field copy & conflict checks (`§4.1`, `§4.3`).
 *   - Keep-or-clear reconciliation on Connector changes (`§3.5`, `§4.4`, `§8.2`, `§18 rows 10, 11, 16`).
 *   - Deploy-immediate agent checks (`§2`, `§2.1`, `§5.6` E1348, `§5.3` no Agent in role).
 */
import type { PoolClient } from 'pg';
import { auditService, type AuditActor } from '../services/AuditService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import type { AuthorizationActor } from '../services/AuthorizationService';
import {
  callerRootAccount,
  resolveConnectorService,
  resolvePrincipalRoot,
  type Queryable,
} from '../services/ConnectorSelectabilityService';
import { feedEventService } from '../services/FeedEventService';
import { executionChoicesSettingsService } from '../services/ExecutionChoicesSettingsService';
import { TELEMETRY_REASONING_EFFORTS, type TelemetryReasoningEffort } from '../types/TelemetryEnvelope';
import type { DescriptorOption, DescriptorParameter, ServiceDescriptor } from './serviceDescriptor';
import { currentRemapBatchId } from './remapBatchContext';

/**
 * Q10a (#338) and card ad038133 round 2 (B5, design C4): the ONE reader of the
 * owner's switch. The X1 compile-time constant (`false as const`) and its sync
 * twin are gone: X3 shipped the database toggle, and a constant meant switching
 * it on refused nothing. Every check that the switch governs receives the value
 * as a required parameter, read here inside the caller's own transaction (pass
 * the transaction client). Default row: FALSE (migration 226), so with the switch
 * OFF behaviour is what it was under the constant.
 */
export async function readExecutionChoicesEnforced(q: Queryable): Promise<boolean> {
  return executionChoicesSettingsService.isEnforced(q);
}

export const CONNECTOR_SETTINGS_CLEARED_EVENT_TYPE = 'task.connector_settings_cleared' as const;
export const AGENT_ROLE_CLEARED_ON_REOPEN_EVENT_TYPE = 'task.agent_role_cleared_on_reopen' as const;

export type ExecutionPolicyRole = 'implementer' | 'shepherd' | 'verifier';

export interface ExecutionOptionWarning {
  code: string;
  message: string;
  role?: ExecutionPolicyRole;
  field?: string;
  details?: Record<string, unknown>;
}

export interface ClearedExecutionItem {
  role: ExecutionPolicyRole;
  field: string;
  key?: string;
  previousValue?: unknown;
  reason: string;
}

export interface AvailableWhenClause {
  setting: string;
  in: Array<string | boolean>;
}

type MaybeAvailableEnumValue = { value: string; label?: string; availableWhen?: AvailableWhenClause[] };

type MaybeAvailableParameter = Omit<DescriptorParameter, 'values'> & {
  availableWhen?: AvailableWhenClause[];
  values?: MaybeAvailableEnumValue[];
};

export interface DescriptorConventionInfo {
  followsModelConvention: boolean;
  followsEffortConvention: boolean;
  modelDecl: MaybeAvailableParameter | null;
  effortDecl: MaybeAvailableParameter | null;
  offeredModels: string[] | null;
  offeredEfforts: string[] | null;
  modelSource: 'unit' | 'connector' | null;
  effortSource: 'unit' | 'connector' | null;
  declaredOptions: MaybeAvailableParameter[];
  declaredUnitInputs: MaybeAvailableParameter[];
}

export interface EffectiveRoleExecution {
  model: string | null;
  effort: TelemetryReasoningEffort | null;
  options: Record<string, string | number | boolean>;
  parameters: Record<string, Record<string, string | number | boolean>> | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Evaluate optional `availableWhen` clauses (`§3.3` / X2) defensively without
 * depending on X2's types. Missing or malformed clauses default to available.
 */
export function areAvailabilityClausesMet(
  clauses: AvailableWhenClause[] | undefined,
  values: Record<string, unknown>,
): boolean {
  if (!Array.isArray(clauses) || clauses.length === 0) return true;
  for (const clause of clauses) {
    if (!clause || typeof clause.setting !== 'string' || !Array.isArray(clause.in)) continue;
    const current = values[clause.setting];
    if (!clause.in.some((allowed) => allowed === current)) {
      return false;
    }
  }
  return true;
}

/**
 * Inspect whether a descriptor (at its pinned version, optionally with a chosen
 * `unitRef`) follows the `model` / `effort` convention (`§3.2`, `§18 rows 1, 3`).
 * NEVER treats `reasoningEffort` as `effort`.
 */
export function inspectDescriptorConvention(
  descriptor: ServiceDescriptor | null | undefined,
  unitRef?: string | null,
): DescriptorConventionInfo {
  const declaredOptions: MaybeAvailableParameter[] = Array.isArray(descriptor?.options)
    ? (descriptor.options as MaybeAvailableParameter[])
    : [];
  const selectedUnit = unitRef && Array.isArray(descriptor?.units)
    ? descriptor.units.find((u) => u && u.unitRef === unitRef)
    : undefined;
  const declaredUnitInputs: MaybeAvailableParameter[] = Array.isArray(selectedUnit?.inputs)
    ? (selectedUnit.inputs as MaybeAvailableParameter[])
    : [];

  const unitModel = declaredUnitInputs.find((p) => p.key === 'model') ?? null;
  const connModel = declaredOptions.find((p) => p.key === 'model') ?? null;
  const modelDecl = unitModel ?? connModel;
  const modelSource: 'unit' | 'connector' | null = unitModel ? 'unit' : connModel ? 'connector' : null;

  const unitEffort = declaredUnitInputs.find((p) => p.key === 'effort') ?? null;
  const connEffort = declaredOptions.find((p) => p.key === 'effort') ?? null;
  const effortDecl = unitEffort ?? connEffort;
  const effortSource: 'unit' | 'connector' | null = unitEffort ? 'unit' : connEffort ? 'connector' : null;

  const followsModelConvention = Boolean(
    modelDecl && modelDecl.type === 'enum' && Array.isArray(modelDecl.values) && modelDecl.values.length > 0,
  );
  const followsEffortConvention = Boolean(
    effortDecl && effortDecl.type === 'enum' && Array.isArray(effortDecl.values) && effortDecl.values.length > 0,
  );

  const offeredModels = followsModelConvention
    ? modelDecl!.values!.map((v) => String(v.value))
    : null;
  const offeredEfforts = followsEffortConvention
    ? effortDecl!.values!.map((v) => String(v.value))
    : null;

  return {
    followsModelConvention,
    followsEffortConvention,
    modelDecl,
    effortDecl,
    offeredModels,
    offeredEfforts,
    modelSource,
    effortSource,
    declaredOptions,
    declaredUnitInputs,
  };
}

function isScalarAcceptableForDecl(
  decl: MaybeAvailableParameter,
  value: unknown,
): value is string | number | boolean {
  const t = decl.type;
  if (t === 'boolean') return typeof value === 'boolean';
  if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (t === 'string' || t === 'resourceSelector') return typeof value === 'string' && value.length <= 4096;
  if (t === 'enum') {
    return typeof value === 'string' && Array.isArray(decl.values) && decl.values.some((v) => v.value === value);
  }
  if (t === 'secretReference') {
    return typeof value === 'string' && Array.isArray(decl.allowedReferences) && decl.allowedReferences.includes(value);
  }
  return false;
}

/**
 * Compute effective values for one role (`§4.2`, `§5.2`, `§5.3`, `§18 row 12`).
 * Never injects descriptor defaults into stored or effective fields.
 */
export function computeEffectiveRoleExecution(input: {
  role: ExecutionPolicyRole;
  hasConnector: boolean;
  isPersonHolder: boolean;
  descriptor: ServiceDescriptor | null | undefined;
  unitRef?: string | null;
  heldModel: string | null | undefined;
  heldEffort: string | null | undefined;
  heldOptions?: Record<string, unknown> | null;
  heldParameters?: Record<string, unknown> | null;
}): EffectiveRoleExecution {
  const heldModel = typeof input.heldModel === 'string' && input.heldModel.length > 0 ? input.heldModel : null;
  const heldEffort = typeof input.heldEffort === 'string' && input.heldEffort.length > 0
    ? (input.heldEffort as TelemetryReasoningEffort)
    : null;

  if (input.isPersonHolder) {
    // §5.3 (E1342): values are kept, shown greyed as not used while a Person holds the role.
    return { model: null, effort: null, options: {}, parameters: null };
  }
  if (!input.hasConnector) {
    // §5.2: unassigned Assignee ("Anyone") uses the board's catalog & 7 effort levels.
    if (input.role !== 'implementer') {
      return { model: null, effort: null, options: {}, parameters: null };
    }
    return { model: heldModel, effort: heldEffort, options: {}, parameters: null };
  }
  if (!input.descriptor) {
    return { model: null, effort: null, options: {}, parameters: null };
  }

  const conv = inspectDescriptorConvention(input.descriptor, input.unitRef ?? null);
  const rawOptions = isPlainRecord(input.heldOptions) ? input.heldOptions : {};
  const rawParameters = isPlainRecord(input.heldParameters) ? input.heldParameters : null;

  const declaredOptionMap = new Map(conv.declaredOptions.map((o) => [o.key, o]));
  const effectiveOptions: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(rawOptions)) {
    const decl = declaredOptionMap.get(k);
    if (!decl || !isScalarAcceptableForDecl(decl, v)) continue;
    if (!areAvailabilityClausesMet(decl.availableWhen, rawOptions)) continue;
    if (decl.type === 'enum') {
      const choice = decl.values?.find((c) => c.value === v) as MaybeAvailableEnumValue | undefined;
      if (choice && !areAvailabilityClausesMet(choice.availableWhen, rawOptions)) continue;
    }
    effectiveOptions[k] = v;
  }

  let effectiveParameters: Record<string, Record<string, string | number | boolean>> | null = null;
  if (rawParameters) {
    const outParams: Record<string, Record<string, string | number | boolean>> = {};
    for (const [optKey, paramVal] of Object.entries(rawParameters)) {
      if (!(optKey in effectiveOptions) || !isPlainRecord(paramVal)) continue;
      const optDecl = declaredOptionMap.get(optKey) as (DescriptorOption & MaybeAvailableParameter) | undefined;
      const declaredParams = (optDecl?.parameters ?? []) as MaybeAvailableParameter[];
      if (declaredParams.length === 0) continue;
      const pMap = new Map(declaredParams.map((p) => [p.key, p]));
      const keptSub: Record<string, string | number | boolean> = {};
      for (const [pk, pv] of Object.entries(paramVal)) {
        const pDecl = pMap.get(pk);
        if (!pDecl || !isScalarAcceptableForDecl(pDecl, pv)) continue;
        if (!areAvailabilityClausesMet(pDecl.availableWhen, { ...rawOptions, ...paramVal })) continue;
        keptSub[pk] = pv;
      }
      if (Object.keys(keptSub).length > 0) outParams[optKey] = keptSub;
    }
    if (Object.keys(outParams).length > 0) effectiveParameters = outParams;
  }

  // Model & effort convention values: evaluate against Connector/unit offers + availability.
  const combinedValues: Record<string, unknown> = { ...effectiveOptions };
  let effectiveModel: string | null;
  if (conv.followsModelConvention && conv.modelDecl) {
    const choice = (heldModel ? conv.modelDecl.values?.find((c) => c.value === heldModel) : undefined) as MaybeAvailableEnumValue | undefined;
    const avail = Boolean(
      choice
      && areAvailabilityClausesMet(conv.modelDecl.availableWhen, combinedValues)
      && areAvailabilityClausesMet(choice.availableWhen, combinedValues),
    );
    effectiveModel = avail ? heldModel : null;
  } else {
    // Connector does not follow `model` convention (§3.2): board rules do not restrict it.
    effectiveModel = heldModel;
  }

  let effectiveEffort: TelemetryReasoningEffort | null;
  if (conv.followsEffortConvention && conv.effortDecl) {
    const valuesWithModel = effectiveModel ? { ...combinedValues, model: effectiveModel } : combinedValues;
    const choice = (heldEffort ? conv.effortDecl.values?.find((c) => c.value === heldEffort) : undefined) as MaybeAvailableEnumValue | undefined;
    const avail = Boolean(
      choice
      && areAvailabilityClausesMet(conv.effortDecl.availableWhen, valuesWithModel)
      && areAvailabilityClausesMet(choice.availableWhen, valuesWithModel),
    );
    effectiveEffort = avail ? heldEffort : null;
  } else {
    effectiveEffort = heldEffort;
  }

  return {
    model: effectiveModel,
    effort: effectiveEffort,
    options: effectiveOptions,
    parameters: effectiveParameters,
  };
}

/**
 * §4.3 (E1351): Under a Connector, the board estimates an effort ONLY among the
 * efforts that Connector offers under the `effort` convention, and sets none if it
 * offers none.
 */
export function estimateEffortForConnector(
  baseEstimate: TelemetryReasoningEffort,
  descriptor: ServiceDescriptor | null | undefined,
  unitRef?: string | null,
): { thinking: TelemetryReasoningEffort | null; thinkingAutoEstimated: boolean } {
  const conv = inspectDescriptorConvention(descriptor, unitRef);
  if (!conv.followsEffortConvention || !conv.offeredEfforts || conv.offeredEfforts.length === 0) {
    return { thinking: null, thinkingAutoEstimated: false };
  }
  const offeredSet = new Set(conv.offeredEfforts);
  if (offeredSet.has(baseEstimate) && (TELEMETRY_REASONING_EFFORTS as readonly string[]).includes(baseEstimate)) {
    return { thinking: baseEstimate, thinkingAutoEstimated: true };
  }
  const baseIdx = TELEMETRY_REASONING_EFFORTS.indexOf(baseEstimate);
  let best: TelemetryReasoningEffort | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < TELEMETRY_REASONING_EFFORTS.length; i += 1) {
    const level = TELEMETRY_REASONING_EFFORTS[i];
    if (!offeredSet.has(level)) continue;
    const dist = Math.abs(i - (baseIdx >= 0 ? baseIdx : 0));
    if (dist < bestDist) {
      bestDist = dist;
      best = level;
    }
  }
  if (!best) return { thinking: null, thinkingAutoEstimated: false };
  return { thinking: best, thinkingAutoEstimated: true };
}

/**
 * §4.4 + §3.5 + §8.2 keep-or-clear reconciliation when a role's Connector changes
 * (or re-pins). Never clears `personalityId` (E1355).
 */
export function reconcileOnConnectorChange(input: {
  role: ExecutionPolicyRole;
  newDescriptor: ServiceDescriptor | null | undefined;
  oldState: {
    model: string | null;
    effort: string | null;
    personalityId: string | null;
    unitRef: string | null;
    unitInputs?: Record<string, unknown> | null;
    options: Record<string, unknown>;
    parameters: Record<string, unknown> | null;
    warrantId?: string | null;
  };
  explicitInWrite?: {
    model?: boolean;
    effort?: boolean;
    personalityId?: boolean;
    unitRef?: boolean;
    unitInputs?: boolean;
    options?: boolean;
    parameters?: boolean;
    warrantId?: boolean;
  };
  warrantResetToAuto?: boolean;
}): {
  model: string | null;
  effort: TelemetryReasoningEffort | null;
  personalityId: string | null;
  unitRef: string | null;
  unitInputs: Record<string, string | number | boolean>;
  options: Record<string, string | number | boolean>;
  parameters: Record<string, Record<string, string | number | boolean>> | null;
  cleared: ClearedExecutionItem[];
  warnings: ExecutionOptionWarning[];
} {
  const cleared: ClearedExecutionItem[] = [];
  const warnings: ExecutionOptionWarning[] = [];
  const explicit = input.explicitInWrite ?? {};
  const desc = input.newDescriptor ?? null;

  // 1. Unit (`§4.4`, E1356): kept only if new Connector declares the same unit for this role.
  let unitRef: string | null = null;
  if (!explicit.unitRef && input.oldState.unitRef) {
    const units = Array.isArray(desc?.units) ? desc!.units! : [];
    const matched = units.find((u) => {
      if (!u || u.unitRef !== input.oldState.unitRef) return false;
      const roles = Array.isArray(u.roles) && u.roles.length > 0 ? u.roles : ['implementer'];
      return roles.includes(input.role);
    });
    if (matched) {
      unitRef = input.oldState.unitRef;
    } else {
      cleared.push({
        role: input.role,
        field: 'unitRef',
        previousValue: input.oldState.unitRef,
        reason: 'UNIT_NOT_SUPPORTED_BY_NEW_CONNECTOR',
      });
      warnings.push({
        code: 'CONNECTOR_SETTING_CLEARED',
        role: input.role,
        field: 'unitRef',
        message: `Cleared ${input.role} unit '${input.oldState.unitRef}' because the new Connector does not declare it for this role.`,
      });
    }
  }

  const conv = inspectDescriptorConvention(desc, unitRef);

  // 2. Options & Parameters (`§4.4`, §0.2): keep only matching key, type, and accepted value.
  const keptOptions: Record<string, string | number | boolean> = {};
  const declaredOptMap = new Map(conv.declaredOptions.map((o) => [o.key, o]));
  if (!explicit.options) {
    const oldOpts = isPlainRecord(input.oldState.options) ? input.oldState.options : {};
    for (const [k, v] of Object.entries(oldOpts)) {
      const decl = declaredOptMap.get(k);
      if (decl && isScalarAcceptableForDecl(decl, v)) {
        keptOptions[k] = v;
      } else {
        cleared.push({
          role: input.role,
          field: 'options',
          key: k,
          previousValue: v,
          reason: 'OPTION_NOT_SUPPORTED_BY_NEW_CONNECTOR',
        });
        warnings.push({
          code: 'CONNECTOR_SETTING_CLEARED',
          role: input.role,
          field: `options.${k}`,
          message: `Cleared ${input.role} setting '${k}' because the new Connector does not accept it.`,
        });
      }
    }
    // §3.3 cascading availability clear if kept options depend on something cleared
    let changed = true;
    while (changed) {
      changed = false;
      for (const k of Object.keys(keptOptions)) {
        const decl = declaredOptMap.get(k);
        if (!decl) continue;
        const val = keptOptions[k];
        const choice = (decl.type === 'enum' ? decl.values?.find((c) => c.value === val) : undefined) as MaybeAvailableEnumValue | undefined;
        if (!areAvailabilityClausesMet(decl.availableWhen, keptOptions)
          || (choice && !areAvailabilityClausesMet(choice.availableWhen, keptOptions))) {
          delete keptOptions[k];
          cleared.push({
            role: input.role,
            field: 'options',
            key: k,
            previousValue: val,
            reason: 'OPTION_NOT_AVAILABLE_ON_NEW_CONNECTOR',
          });
          warnings.push({
            code: 'CONNECTOR_SETTING_CLEARED',
            role: input.role,
            field: `options.${k}`,
            message: `Cleared ${input.role} setting '${k}' because its availability condition is not met on the new Connector.`,
          });
          changed = true;
        }
      }
    }
  }

  let keptParameters: Record<string, Record<string, string | number | boolean>> | null = null;
  if (!explicit.parameters && isPlainRecord(input.oldState.parameters)) {
    const nextParams: Record<string, Record<string, string | number | boolean>> = {};
    for (const [optKey, pMapRaw] of Object.entries(input.oldState.parameters)) {
      if (!isPlainRecord(pMapRaw)) continue;
      const optDecl = declaredOptMap.get(optKey) as (DescriptorOption & MaybeAvailableParameter) | undefined;
      const optKept = optKey in keptOptions;
      const paramDecls = new Map(((optDecl?.parameters ?? []) as MaybeAvailableParameter[]).map((p) => [p.key, p]));
      const keptSub: Record<string, string | number | boolean> = {};
      for (const [pk, pv] of Object.entries(pMapRaw)) {
        const pDecl = paramDecls.get(pk);
        if (optKept && pDecl && isScalarAcceptableForDecl(pDecl, pv)) {
          keptSub[pk] = pv;
        } else {
          cleared.push({
            role: input.role,
            field: 'parameters',
            key: `${optKey}.${pk}`,
            previousValue: pv,
            reason: 'PARAMETER_NOT_SUPPORTED_BY_NEW_CONNECTOR',
          });
          warnings.push({
            code: 'CONNECTOR_SETTING_CLEARED',
            role: input.role,
            field: `parameters.${optKey}.${pk}`,
            message: `Cleared ${input.role} parameter '${optKey}.${pk}' because the new Connector does not accept it.`,
          });
        }
      }
      if (Object.keys(keptSub).length > 0) nextParams[optKey] = keptSub;
    }
    if (Object.keys(nextParams).length > 0) keptParameters = nextParams;
  }

  // 2b. Unit inputs (`§4.4` E1356, `§6.4` keys only): kept only if unitRef was kept
  // and each input matches key, type, offered choices, and availability on the new unit.
  let keptUnitInputs: Record<string, string | number | boolean> = {};
  const oldUnitInputs = isPlainRecord(input.oldState.unitInputs) ? input.oldState.unitInputs : {};
  if (!explicit.unitInputs) {
    if (unitRef) {
      const units = Array.isArray(desc?.units) ? desc!.units! : [];
      const matchedUnit = units.find((u) => u && u.unitRef === unitRef) ?? null;
      const declaredInputs = (matchedUnit?.inputs ?? []) as MaybeAvailableParameter[];
      const declaredInputMap = new Map(declaredInputs.map((d) => [d.key, d]));
      for (const [k, v] of Object.entries(oldUnitInputs)) {
        const decl = declaredInputMap.get(k);
        if (decl && isScalarAcceptableForDecl(decl, v)) {
          keptUnitInputs[k] = v;
        } else {
          // §6.4: never copy unitInputs values into cleared/audit/events (keys only).
          cleared.push({
            role: input.role,
            field: 'unitInputs',
            key: k,
            reason: 'UNIT_INPUT_NOT_SUPPORTED_BY_NEW_CONNECTOR',
          });
          warnings.push({
            code: 'CONNECTOR_SETTING_CLEARED',
            role: input.role,
            field: `unitInputs.${k}`,
            message: `Cleared ${input.role} unit input '${k}' because the new Connector does not accept it.`,
          });
        }
      }
      const envValues: Record<string, unknown> = { ...keptOptions, ...keptUnitInputs };
      let inputChanged = true;
      while (inputChanged) {
        inputChanged = false;
        for (const k of Object.keys(keptUnitInputs)) {
          const decl = declaredInputMap.get(k);
          if (!decl) continue;
          const val = keptUnitInputs[k];
          const choice = (decl.type === 'enum' ? decl.values?.find((c) => c.value === val) : undefined) as MaybeAvailableEnumValue | undefined;
          if (!areAvailabilityClausesMet(decl.availableWhen, envValues)
            || (choice && !areAvailabilityClausesMet(choice.availableWhen, envValues))) {
            delete keptUnitInputs[k];
            delete envValues[k];
            inputChanged = true;
            cleared.push({
              role: input.role,
              field: 'unitInputs',
              key: k,
              reason: 'UNIT_INPUT_NOT_AVAILABLE_ON_NEW_CONNECTOR',
            });
            warnings.push({
              code: 'CONNECTOR_SETTING_CLEARED',
              role: input.role,
              field: `unitInputs.${k}`,
              message: `Cleared ${input.role} unit input '${k}' because its dependencies are not met on the new Connector.`,
            });
          }
        }
      }
      // If the new unit introduces an available required input missing from keptUnitInputs, clear unitRef + inputs (§4.4).
      const finalEnv: Record<string, unknown> = { ...keptOptions, ...keptUnitInputs };
      const missingReq = declaredInputs.some((decl) => decl.required && areAvailabilityClausesMet(decl.availableWhen, finalEnv) && !(decl.key in keptUnitInputs));
      if (missingReq) {
        for (const k of Object.keys(keptUnitInputs)) {
          cleared.push({
            role: input.role,
            field: 'unitInputs',
            key: k,
            reason: 'UNIT_NOT_SUPPORTED_BY_NEW_CONNECTOR',
          });
          warnings.push({
            code: 'CONNECTOR_SETTING_CLEARED',
            role: input.role,
            field: `unitInputs.${k}`,
            message: `Cleared ${input.role} unit input '${k}' because the unit on the new Connector requires additional inputs.`,
          });
        }
        keptUnitInputs = {};
        if (!explicit.unitRef) {
          cleared.push({
            role: input.role,
            field: 'unitRef',
            previousValue: unitRef,
            reason: 'UNIT_NOT_SUPPORTED_BY_NEW_CONNECTOR',
          });
          warnings.push({
            code: 'CONNECTOR_SETTING_CLEARED',
            role: input.role,
            field: 'unitRef',
            message: `Cleared ${input.role} unit '${unitRef}' because the new Connector does not declare matching inputs for it.`,
          });
          unitRef = null;
        }
      }
    } else if (Object.keys(oldUnitInputs).length > 0) {
      for (const k of Object.keys(oldUnitInputs)) {
        cleared.push({
          role: input.role,
          field: 'unitInputs',
          key: k,
          reason: 'UNIT_NOT_SUPPORTED_BY_NEW_CONNECTOR',
        });
        warnings.push({
          code: 'CONNECTOR_SETTING_CLEARED',
          role: input.role,
          field: `unitInputs.${k}`,
          message: `Cleared ${input.role} unit input '${k}' because the unit is no longer selected.`,
        });
      }
    }
  }

  // 3. Model & Effort (`§4.4`, E1251): kept if offered by new Connector (or if new Connector
  // does not declare the convention), else cleared and said.
  let model = input.oldState.model;
  if (!explicit.model && model) {
    if (conv.followsModelConvention && (!conv.offeredModels || !conv.offeredModels.includes(model))) {
      cleared.push({
        role: input.role,
        field: 'model',
        previousValue: model,
        reason: 'MODEL_NOT_OFFERED_BY_NEW_CONNECTOR',
      });
      warnings.push({
        code: 'CONNECTOR_SETTING_CLEARED',
        role: input.role,
        field: 'model',
        message: `Cleared ${input.role} model '${model}' because the new Connector does not offer it.`,
      });
      model = null;
    }
  }

  let effort = input.oldState.effort as TelemetryReasoningEffort | null;
  if (!explicit.effort && effort) {
    if (conv.followsEffortConvention && (!conv.offeredEfforts || !conv.offeredEfforts.includes(effort))) {
      cleared.push({
        role: input.role,
        field: 'effort',
        previousValue: effort,
        reason: 'EFFORT_NOT_OFFERED_BY_NEW_CONNECTOR',
      });
      warnings.push({
        code: 'CONNECTOR_SETTING_CLEARED',
        role: input.role,
        field: 'effort',
        message: `Cleared ${input.role} effort '${effort}' because the new Connector does not offer it.`,
      });
      effort = null;
    }
  }

  // 4. Warrant reset on Who change (`§8.2`, `§18 row 16`)
  if (input.warrantResetToAuto && input.oldState.warrantId && !explicit.warrantId) {
    cleared.push({
      role: input.role,
      field: 'executionWarrantId',
      reason: 'WHO_CHANGED_PERMISSION_AUTO',
    });
    warnings.push({
      code: 'CONNECTOR_SETTING_CLEARED',
      role: input.role,
      field: 'executionWarrantId',
      message: `Reset ${input.role} permission from Warrant to Auto because the assigned Connector changed.`,
    });
  }

  return {
    model,
    effort,
    personalityId: input.oldState.personalityId, // §3.5 (E1355): always kept!
    unitRef,
    unitInputs: keptUnitInputs,
    options: keptOptions,
    parameters: keptParameters,
    cleared,
    warnings,
  };
}

/**
 * §4.1 + §18 rows 8 & 12: Resolve block `options.model`/`options.effort` vs run fields
 * (`tasks.model`/`thinking_budget` or `roleProfiles.<role>.model`/`effort`) under a Connector.
 * Only treats a field as "sent" if present in the write AND different from the held value.
 */
export function resolveBlockAndRunFieldCopy(input: {
  role: ExecutionPolicyRole;
  descriptor: ServiceDescriptor | null | undefined;
  unitRef?: string | null;
  heldRunModel: string | null;
  heldRunEffort: string | null;
  heldBlockOptions: Record<string, unknown> | null | undefined;
  writtenBlockOptions?: Record<string, unknown> | null;
  hasBlockOptionsInWrite?: boolean;
  writtenRunModel?: string | null;
  hasRunModelInWrite?: boolean;
  writtenRunEffort?: string | null;
  hasRunEffortInWrite?: boolean;
}): {
  resolvedModel: string | null | undefined;
  resolvedEffort: TelemetryReasoningEffort | null | undefined;
  copyModelToRun: boolean;
  copyEffortToRun: boolean;
  warnings: ExecutionOptionWarning[];
  wouldRefuseAudits: Array<{ code: string; field: string; value: unknown; reason: string }>;
} {
  const conv = inspectDescriptorConvention(input.descriptor, input.unitRef);
  const warnings: ExecutionOptionWarning[] = [];
  const wouldRefuseAudits: Array<{ code: string; field: string; value: unknown; reason: string }> = [];

  const heldBlockModel = isPlainRecord(input.heldBlockOptions) && typeof input.heldBlockOptions.model === 'string' && input.heldBlockOptions.model.length > 0
    ? input.heldBlockOptions.model
    : null;
  const heldBlockEffort = isPlainRecord(input.heldBlockOptions) && typeof input.heldBlockOptions.effort === 'string' && input.heldBlockOptions.effort.length > 0
    ? input.heldBlockOptions.effort
    : null;

  const blockOpts = isPlainRecord(input.writtenBlockOptions) ? input.writtenBlockOptions : null;
  const rawBlockModel = blockOpts && typeof blockOpts.model === 'string' && blockOpts.model.length > 0 ? blockOpts.model : null;
  const rawBlockEffort = blockOpts && typeof blockOpts.effort === 'string' && blockOpts.effort.length > 0 ? blockOpts.effort : null;

  // §18 row 12: "A value is 'sent' only if present in the write and different from the held one."
  const sentBlockModel = input.hasBlockOptionsInWrite && rawBlockModel !== null && rawBlockModel !== heldBlockModel
    ? rawBlockModel
    : undefined;
  const sentBlockEffort = input.hasBlockOptionsInWrite && rawBlockEffort !== null && rawBlockEffort !== heldBlockEffort
    ? rawBlockEffort
    : undefined;

  const normRunModel = input.writtenRunModel === '' ? null : input.writtenRunModel;
  const sentRunModel = input.hasRunModelInWrite && normRunModel !== input.heldRunModel
    ? (normRunModel ?? null)
    : undefined;

  const normRunEffort = input.writtenRunEffort === '' ? null : input.writtenRunEffort;
  const sentRunEffort = input.hasRunEffortInWrite && normRunEffort !== input.heldRunEffort
    ? (normRunEffort ?? null)
    : undefined;

  let resolvedModel: string | null | undefined = input.hasRunModelInWrite ? normRunModel : undefined;
  let copyModelToRun = false;

  if (conv.followsModelConvention) {
    if (sentBlockModel !== undefined && sentRunModel !== undefined && sentRunModel !== null && sentBlockModel !== sentRunModel) {
      warnings.push({
        code: 'PROFILE_MODEL_CONFLICT',
        role: input.role,
        field: 'model',
        message: `${input.role} execution block model '${sentBlockModel}' conflicts with run model '${sentRunModel}'; keeping run field without copying block value`,
        details: { blockValue: sentBlockModel, runValue: sentRunModel },
      });
      wouldRefuseAudits.push({
        code: 'PROFILE_MODEL_CONFLICT',
        field: 'model',
        value: { block: sentBlockModel, run: sentRunModel },
        reason: 'PROFILE_MODEL_CONFLICT',
      });
    } else if (sentBlockModel !== undefined && (sentRunModel === undefined || sentRunModel === null)) {
      resolvedModel = sentBlockModel;
      copyModelToRun = true;
    }

    const effectiveCheckModel = resolvedModel !== undefined ? resolvedModel : sentBlockModel;
    if (effectiveCheckModel && conv.offeredModels && !conv.offeredModels.includes(effectiveCheckModel)) {
      warnings.push({
        code: 'MODEL_NOT_OFFERED',
        role: input.role,
        field: 'model',
        message: `Model '${effectiveCheckModel}' is not offered by the ${input.role} Connector (offered: ${conv.offeredModels.join(', ')})`,
        details: { value: effectiveCheckModel, offered: conv.offeredModels },
      });
      wouldRefuseAudits.push({
        code: 'MODEL_NOT_OFFERED',
        field: 'model',
        value: effectiveCheckModel,
        reason: 'MODEL_NOT_OFFERED',
      });
    }
  }

  let resolvedEffort: TelemetryReasoningEffort | null | undefined = input.hasRunEffortInWrite
    ? (normRunEffort as TelemetryReasoningEffort | null)
    : undefined;
  let copyEffortToRun = false;

  if (conv.followsEffortConvention) {
    if (sentBlockEffort !== undefined && sentRunEffort !== undefined && sentRunEffort !== null && sentBlockEffort !== sentRunEffort) {
      warnings.push({
        code: 'PROFILE_EFFORT_CONFLICT',
        role: input.role,
        field: 'effort',
        message: `${input.role} execution block effort '${sentBlockEffort}' conflicts with run effort '${sentRunEffort}'; keeping run field without copying block value`,
        details: { blockValue: sentBlockEffort, runValue: sentRunEffort },
      });
      wouldRefuseAudits.push({
        code: 'PROFILE_EFFORT_CONFLICT',
        field: 'effort',
        value: { block: sentBlockEffort, run: sentRunEffort },
        reason: 'PROFILE_EFFORT_CONFLICT',
      });
    } else if (sentBlockEffort !== undefined && (sentRunEffort === undefined || sentRunEffort === null)) {
      if ((TELEMETRY_REASONING_EFFORTS as readonly string[]).includes(sentBlockEffort)) {
        resolvedEffort = sentBlockEffort as TelemetryReasoningEffort;
        copyEffortToRun = true;
      } else {
        warnings.push({
          code: 'EFFORT_NOT_OFFERED',
          role: input.role,
          field: 'effort',
          message: `Effort '${sentBlockEffort}' is not a supported board reasoning effort level`,
          details: { value: sentBlockEffort, offered: conv.offeredEfforts },
        });
        wouldRefuseAudits.push({
          code: 'EFFORT_NOT_OFFERED',
          field: 'effort',
          value: sentBlockEffort,
          reason: 'EFFORT_NOT_OFFERED',
        });
      }
    }

    const effectiveCheckEffort = resolvedEffort !== undefined ? resolvedEffort : sentBlockEffort;
    if (effectiveCheckEffort && conv.offeredEfforts && !conv.offeredEfforts.includes(effectiveCheckEffort)) {
      warnings.push({
        code: 'EFFORT_NOT_OFFERED',
        role: input.role,
        field: 'effort',
        message: `Effort '${effectiveCheckEffort}' is not offered by the ${input.role} Connector (offered: ${conv.offeredEfforts.join(', ')})`,
        details: { value: effectiveCheckEffort, offered: conv.offeredEfforts },
      });
      wouldRefuseAudits.push({
        code: 'EFFORT_NOT_OFFERED',
        field: 'effort',
        value: effectiveCheckEffort,
        reason: 'EFFORT_NOT_OFFERED',
      });
    }
  }

  return {
    resolvedModel,
    resolvedEffort,
    copyModelToRun,
    copyEffortToRun,
    warnings,
    wouldRefuseAudits,
  };
}

export interface ActorExecutionClassification {
  isAgent: boolean;
  isMintedAgent: boolean;
  isConnector: boolean;
  isAutomationConnector: boolean;
  ownerRootId: string | null;
  ownerRootKind: string | null;
}

/**
 * §2 & §2.1: Classify who is acting for agent-only limits & N4 notices.
 * In X1 (before X3 adds the `automation_marked` DB column):
 *   - Minted Agent (`kind === 'agent'`) -> agent (`isMintedAgent = true`).
 *   - Connector (`kind === 'service'`) whose owner root is NOT `human` -> treated as
 *     automation Connector (`isAutomationConnector = true`, `isAgent = true`).
 *   - Person-owned Connector -> unmarked in X1 (`isAgent = false`), acts like its owner.
 */
export async function classifyExecutionActor(
  q: Queryable,
  actor: AuthorizationActor | null | undefined,
): Promise<ActorExecutionClassification> {
  if (!actor?.principalId) {
    return {
      isAgent: false,
      isMintedAgent: false,
      isConnector: false,
      isAutomationConnector: false,
      ownerRootId: null,
      ownerRootKind: null,
    };
  }
  const pRes = await q.query(
    `SELECT kind FROM principals WHERE id = $1::uuid`,
    [actor.principalId],
  );
  const kind = pRes.rows[0]?.kind ? String(pRes.rows[0].kind) : null;
  const ownerRoot = await callerRootAccount(q, actor);
  if (kind === 'agent') {
    return {
      isAgent: true,
      isMintedAgent: true,
      isConnector: false,
      isAutomationConnector: false,
      ownerRootId: ownerRoot?.rootId ?? null,
      ownerRootKind: ownerRoot?.rootKind ?? null,
    };
  }
  if (kind === 'service') {
    const isPersonOwned = Boolean(ownerRoot && ownerRoot.rootKind === 'human');
    return {
      isAgent: !isPersonOwned,
      isMintedAgent: false,
      isConnector: true,
      isAutomationConnector: !isPersonOwned,
      ownerRootId: ownerRoot?.rootId ?? null,
      ownerRootKind: ownerRoot?.rootKind ?? null,
    };
  }
  return {
    isAgent: false,
    isMintedAgent: false,
    isConnector: false,
    isAutomationConnector: false,
    ownerRootId: ownerRoot?.rootId ?? null,
    ownerRootKind: ownerRoot?.rootKind ?? null,
  };
}

/**
 * §5.6 (E1348), ACTIVE FROM DEPLOY (not behind the executionChoicesEnforced switch):
 * When an agent (minted Agent or non-person-owner Connector in X1) names another
 * Account's Connector as the worker, require object-level `invoke` on that Connector itself.
 * People (and unmarked person-owned Connectors) are not newly refused.
 */
export async function assertAgentWorkerConnectorInvoke(
  q: Queryable,
  actor: AuthorizationActor | null | undefined,
  serviceId: string,
): Promise<{ ok: true } | { ok: false; code: 'SERVICE_INVOKE_REQUIRED'; message: string }> {
  if (!actor?.authenticated) return { ok: true };
  const cls = await classifyExecutionActor(q, actor);
  if (!cls.isAgent) return { ok: true };

  const svc = await resolveConnectorService(q, { serviceId });
  if (!svc) return { ok: true };

  const sameOwnerAccount = Boolean(
    cls.ownerRootKind === 'human'
    && svc.ownerRootKind === 'human'
    && cls.ownerRootId
    && svc.ownerRootId
    && cls.ownerRootId === svc.ownerRootId,
  );
  if (sameOwnerAccount) return { ok: true };

  const allowed = await authorizationRepository.authorizedIds(actor, 'service', [serviceId], 'invoke', q as any);
  if (!allowed.has(serviceId)) {
    return {
      ok: false,
      code: 'SERVICE_INVOKE_REQUIRED',
      message: `An agent naming another Account's Connector (${serviceId}) as worker requires invoke authority on that Connector`,
    };
  }
  return { ok: true };
}

/**
 * Fields whose previous value never leaves the server in a cleared item:
 * - unitInputs (§6.4: keys only, never values);
 * - executionWarrantId (card ad038133 round 2, B3): a Warrant id is concealed
 *   from anyone who may not see the Warrant, and a Task reader is not such a
 *   person by being a Task reader. The item still says WHICH role's
 *   permission was reset to Auto; it never names the Warrant.
 * Producers do not set previousValue for a Warrant; this is the one
 * sanitizer for every sink (timeline metadata, audit notice, feed payload).
 */
const CLEARED_VALUE_CONCEALED_FIELDS: ReadonlySet<string> = new Set(['unitInputs', 'executionWarrantId']);

export function redactClearedPreviousValues(items: readonly ClearedExecutionItem[]): ClearedExecutionItem[] {
  return items.map((item) => {
    if (CLEARED_VALUE_CONCEALED_FIELDS.has(item.field) && 'previousValue' in item) {
      const { previousValue: _omit, ...rest } = item;
      return rest;
    }
    return item;
  });
}

/**
 * Record server-written timeline entry + N4 owner notice (`§4.4`, `§18 row 11`) when a
 * Connector change cleared one or more settings on a Task.
 */
export async function recordConnectorSettingsClearedEffects(
  client: PoolClient,
  input: {
    taskId: string;
    projectId: string | null;
    taskOwnerPrincipalId: string | null;
    actor: AuthorizationActor | null | undefined;
    auditActor: AuditActor;
    cleared: ClearedExecutionItem[];
  },
): Promise<void> {
  if (input.cleared.length === 0) return;
  const cls = await classifyExecutionActor(client, input.actor);
  const taskOwnerRoot = input.taskOwnerPrincipalId
    ? await resolvePrincipalRoot(client, input.taskOwnerPrincipalId)
    : null;

  const sanitizedCleared = redactClearedPreviousValues(input.cleared);

  // 1. Server-written Task timeline entry every time something is cleared (`§4.4`, E1365).
  const summaryParts = sanitizedCleared.map((c) => `${c.role}.${c.key ? `${c.field}.${c.key}` : c.field}`);
  await client.query(
    `INSERT INTO task_stream_entries
       (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
     VALUES ($1::uuid, 'system', $2, $3, $4::uuid, $5::jsonb, TRUE)`,
    [
      input.taskId,
      CONNECTOR_SETTINGS_CLEARED_EVENT_TYPE,
      `Connector change cleared incompatible settings: ${summaryParts.join(', ')}.`,
      input.actor?.principalId ?? null,
      JSON.stringify({
        cleared: sanitizedCleared,
        byPrincipalId: input.actor?.principalId ?? null,
        byIsAgent: cls.isAgent,
        byIsConnector: cls.isConnector,
        // OL-4 (design v0.2 section 6.3): a bulk remap names its batch on every entry.
        ...(currentRemapBatchId() ? { remapBatchId: currentRemapBatchId() } : {}),
      }),
    ],
  );

  // 2. N4 (E1401): Owner notice ONLY when minted Agent, automation Connector, or
  // someone else's Connector made the change. NO notice when the owner's own
  // unmarked Connector acted (or when a human owner acted directly).
  const sameOwnerConnector = cls.isConnector
    && !cls.isAutomationConnector
    && Boolean(cls.ownerRootId && taskOwnerRoot?.rootId && cls.ownerRootId === taskOwnerRoot.rootId);
  const someoneElsesConnector = cls.isConnector
    && !cls.isAutomationConnector
    && !sameOwnerConnector;
  const shouldNotifyOwner = cls.isMintedAgent || cls.isAutomationConnector || someoneElsesConnector;

  if (shouldNotifyOwner && input.taskOwnerPrincipalId) {
    await auditService.record(
      {
        action: 'task.connector_settings_cleared.notice',
        actor: input.auditActor,
        resourceType: 'task',
        resourceId: input.taskId,
        metadata: {
          notifyPrincipalId: input.taskOwnerPrincipalId,
          cleared: sanitizedCleared,
          byIsMintedAgent: cls.isMintedAgent,
          byIsAutomationConnector: cls.isAutomationConnector,
          bySomeoneElsesConnector: someoneElsesConnector,
        },
      },
      client as any,
    );
    await feedEventService.emit(client, {
      name: 'task.updated',
      objectType: 'task',
      objectId: input.taskId,
      actorPrincipalId: input.actor?.principalId ?? null,
      actorHandle: input.auditActor.handle ?? null,
      projectId: input.projectId,
      ownerPrincipalId: input.taskOwnerPrincipalId,
      payload: {
        fields: ['roleProfiles'],
        noticeKind: 'connector_settings_cleared',
        cleared: sanitizedCleared,
      },
    });
  }
}

/** Findings the owner's switch turns from warn-and-audit into a refusal (§9). */
export const EXECUTION_CHOICE_REFUSABLE_CODES: ReadonlySet<string> = new Set(['MODEL_NOT_OFFERED', 'EFFORT_NOT_OFFERED']);

/**
 * §9 warn-only mode vs enforcement (card ad038133 round 2, B5 / design C4).
 * `executionChoicesEnforced` is required and comes from readExecutionChoicesEnforced
 * in the caller's transaction. OFF (the default row): unchanged — the findings
 * are audited as `task.execution_choices.would_refuse` (when an audit actor is
 * known) and the write goes ahead with its warnings. ON: the first
 * MODEL_NOT_OFFERED / EFFORT_NOT_OFFERED finding refuses the write with 422 and
 * that code, so the caller's transaction rolls back; conflict findings stay
 * warnings either way.
 */
export async function recordExecutionChoiceWouldRefuseAudit(
  q: Queryable,
  input: {
    auditActor: AuditActor | null | undefined;
    resourceType: 'task' | 'project' | 'phase';
    resourceId: string;
    role: ExecutionPolicyRole;
    audits: Array<{ code: string; field: string; value: unknown; reason: string }>;
    executionChoicesEnforced: boolean;
  },
): Promise<void> {
  if (input.audits.length === 0) return;
  if (input.executionChoicesEnforced) {
    const refusal = input.audits.find((a) => EXECUTION_CHOICE_REFUSABLE_CODES.has(a.code));
    if (refusal) {
      const { ProfileValidationError } = require('./executionProfile') as typeof import('./executionProfile');
      throw new ProfileValidationError(
        422,
        refusal.code,
        `${input.role} ${refusal.field} '${String(refusal.value)}' is not offered by the ${input.role} Connector`,
        `roleProfiles.${input.role}.${refusal.field}`,
      );
    }
  }
  if (!input.auditActor) return;
  await auditService.record(
    {
      action: 'task.execution_choices.would_refuse',
      actor: input.auditActor,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      metadata: {
        enforced: input.executionChoicesEnforced,
        role: input.role,
        findings: input.audits,
      },
    },
    q as any,
  );
}

export async function loadConnectorPinnedDescriptor(
  q: Queryable,
  serviceId: string | null | undefined,
  version: number | null | undefined,
): Promise<ServiceDescriptor | null> {
  if (!serviceId) return null;
  if (version !== null && version !== undefined) {
    const res = await q.query(
      `SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1::uuid AND version = $2`,
      [serviceId, version],
    );
    return (res?.rows?.[0]?.descriptor as ServiceDescriptor | undefined) ?? null;
  }
  const res = await q.query(
    `SELECT d.descriptor
       FROM services s
       JOIN service_descriptor_versions d ON d.service_id = s.id AND d.version = s.current_descriptor_version
      WHERE s.id = $1::uuid`,
    [serviceId],
  );
  return (res?.rows?.[0]?.descriptor as ServiceDescriptor | undefined) ?? null;
}

export async function recordAgentRoleClearedOnReopen(
  client: PoolClient,
  input: {
    taskId: string;
    actor: AuthorizationActor | null | undefined;
    auditActor: AuditActor;
    clearedRoles: Array<{ role: string; principalId: string }>;
  },
): Promise<void> {
  if (input.clearedRoles.length === 0) return;
  const summary = input.clearedRoles.map((r) => r.role).join(', ');
  await client.query(
    `INSERT INTO task_stream_entries
       (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
     VALUES ($1::uuid, 'system', $2, $3, $4::uuid, $5::jsonb, TRUE)`,
    [
      input.taskId,
      AGENT_ROLE_CLEARED_ON_REOPEN_EVENT_TYPE,
      `Cleared Agent role naming(s) on Task reopen (${summary}); an Agent from an earlier run cannot hold a role again.`,
      input.actor?.principalId ?? null,
      JSON.stringify({ clearedRoles: input.clearedRoles }),
    ],
  );
  await auditService.record(
    {
      action: AGENT_ROLE_CLEARED_ON_REOPEN_EVENT_TYPE,
      actor: input.auditActor,
      resourceType: 'task',
      resourceId: input.taskId,
      metadata: { clearedRoles: input.clearedRoles },
    },
    client as any,
  );
}
