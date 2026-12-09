/**
 * driftRemap — the bulk remap (Connector option lifecycle, card e8abb985,
 * design v0.2 section 6, Amendment 1, slice OL-4).
 *
 *   POST /services/:id/drift/remap?dryRun=true   the preview: per item before,
 *        after, cascaded clears, eligibility, the pending change requests the
 *        write makes stale, and `previewHash`. Writes nothing.
 *   POST /services/:id/drift/remap               the apply: the same body with
 *        `expectedPreviewHash` and an Idempotency-Key (operation
 *        `connector.drift.remap`, scope credential, replay return). A login
 *        session or CLI session only (section 6.3).
 *
 * ONE Connector, ONE address (a group of the "Affected assignments" queue),
 * ONE action (`replace`, `clear`, `useDefault`, `repin`). The candidates are
 * the holders the queue lists for this caller (its read narrowing, C2/Q9):
 * an item the caller cannot read is absent; one it may read but not change
 * is `ineligible: not_yours` and is never written.
 *
 * EVERY ITEM IS WRITTEN THROUGH THE ORDINARY WRITER OF ITS HOLDER KIND, in the
 * caller's one transaction (Amendment 1 A4):
 *   - a Task role: `applyTaskRoleRemapWrite` (the PATCH /tasks/:id pipeline:
 *     `resolveExecutionProfileWrite` then `updateTask`). The implementer is
 *     written as an `executionProfile` that names only the remapped field, so
 *     the keep-or-clear cascade of a re-pin applies to every other field;
 *     a Shepherd or Verifier as `roleProfiles.<role>` (`upsertTaskRoleProfile`
 *     merges what is not named). `cleared[]`, the timeline entry and the owner
 *     notice are the writer's own (D-70: a login-session caller gets no owner
 *     notice, the same as one edit);
 *   - a Project or Phase default: `writeDefaultRoleProfileInTx`, a FULL replace;
 *     what the re-pin clears is reconciled here by the same keep-or-clear helper
 *     and listed in `cleared[]`;
 *   - a Blueprint draft: `BlueprintRegistryService.save` with the transaction;
 *     a version in review is `ineligible: not_a_draft` (A4).
 * Each item runs under a SAVEPOINT and is judged again after its write: an item
 * whose address still drifts, or whose writer refused, is rolled back to the
 * savepoint and reported ineligible. The preview runs the very same writes and
 * rolls the whole transaction back, so the preview and the apply cannot
 * disagree about what a write does.
 *
 * C3 (section 4.5): a free-valued unit input never enters the preview, the hash
 * input or the audit row: items carry the drift engine's `heldValue` (present
 * only for a declared choice), a replacement unit input value must be a choice
 * the current descriptor declares, a `useDefault` target is named by its source
 * only, and the hash binds each item by its row revision, never by a value.
 */
import { createHash, randomUUID } from 'crypto';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { CreationTransaction } from '../db/creationTransaction';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest, filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { auditService } from '../services/AuditService';
import { BlueprintRegistryService } from '../services/BlueprintRegistryService';
import {
  connectorDriftQueueService, DRIFT_HOLDER_KINDS, type DriftHolderKind, type RemapCandidate,
} from '../services/ConnectorDriftQueueService';
import { OPEN_TASK_STATUSES } from '../services/DescriptorPublishImpact';
import { executionDriftService } from '../services/ExecutionDriftService';
import type { TaskExecutionWriteReceipt } from '../services/TaskManagerDB';
import { isLoginSessionKind } from '../utils/administratorSession';
import { sendApiError } from '../utils/apiErrors';
import { auditActorFromRequest } from '../utils/auditActor';
import {
  loadConnectorPinnedDescriptor, reconcileOnConnectorChange, redactClearedPreviousValues, type ClearedExecutionItem,
} from '../utils/executionOptionsPolicy';
import { jsonBodyOptions } from '../utils/jsonBodyTypes';
import type { DriftRole } from '../utils/optionDrift';
import { runInRemapBatch } from '../utils/remapBatchContext';
import { TELEMETRY_REASONING_EFFORTS } from '../types/TelemetryEnvelope';
import { applyTaskRoleRemapWrite, requestActor } from './tasks';
import { writeDefaultRoleProfileInTx } from './defaultRoleDefaultsRoute';

export const REMAP_ACTIONS = ['replace', 'clear', 'useDefault', 'repin'] as const;
export type RemapAction = (typeof REMAP_ACTIONS)[number];
/** At most this many items per call (design 6.2); a larger group pages by the preview's item keys. */
export const REMAP_MAX_ITEMS = 200;
export const REMAP_AUDIT_ACTION = 'connector.drift.remap' as const;

const BODY_KEYS = ['address', 'action', 'target', 'filters', 'items', 'expectedPreviewHash'];
const TARGET_KEYS = ['value', 'unitRef', 'carryInputs'];
const FILTER_KEYS = ['projectId', 'phaseId', 'holderKinds', 'statuses'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIT_REF = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const SETTING_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

type Scalar = string | number | boolean;

/** The parsed address (design 2.1). A free value never appears in one (C3). */
export type RemapAddress =
  | { kind: 'option'; key: string; value?: string }
  | { kind: 'param'; option: string; key: string; value?: string }
  | { kind: 'unit'; unitRef: string }
  | { kind: 'unitInput'; unitRef: string; key: string; value?: string }
  | { kind: 'conv'; conv: 'model' | 'effort'; value?: string }
  | { kind: 'pin'; version: number }
  | { kind: 'version'; version: number };

export function parseRemapAddress(raw: unknown): RemapAddress | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 300) return null;
  let m = /^(pin|version):([1-9][0-9]{0,8})$/.exec(raw);
  if (m) return { kind: m[1] as 'pin' | 'version', version: Number(m[2]) };
  m = /^unit:(.+)$/.exec(raw);
  if (m) return UNIT_REF.test(m[1]) ? { kind: 'unit', unitRef: m[1] } : null;
  m = /^(model|effort)(?:=(.+))?$/.exec(raw);
  if (m) return { kind: 'conv', conv: m[1] as 'model' | 'effort', ...(m[2] !== undefined ? { value: m[2] } : {}) };
  const eq = (s: string): [string, string | undefined] => {
    const i = s.indexOf('=');
    return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + 1)];
  };
  if (raw.startsWith('option:')) {
    const [key, value] = eq(raw.slice('option:'.length));
    return SETTING_KEY.test(key) ? { kind: 'option', key, ...(value !== undefined ? { value } : {}) } : null;
  }
  if (raw.startsWith('param:')) {
    const [path, value] = eq(raw.slice('param:'.length));
    const dot = path.indexOf('.');
    if (dot <= 0) return null;
    const option = path.slice(0, dot);
    const key = path.slice(dot + 1);
    return SETTING_KEY.test(option) && SETTING_KEY.test(key) ? { kind: 'param', option, key, ...(value !== undefined ? { value } : {}) } : null;
  }
  if (raw.startsWith('unitInput:')) {
    const [path, value] = eq(raw.slice('unitInput:'.length));
    const dot = path.lastIndexOf('.');
    if (dot <= 0) return null;
    const unitRef = path.slice(0, dot);
    const key = path.slice(dot + 1);
    return UNIT_REF.test(unitRef) && SETTING_KEY.test(key) ? { kind: 'unitInput', unitRef, key, ...(value !== undefined ? { value } : {}) } : null;
  }
  return null;
}

/** The held execution choices of one role, in the role-profile shape. */
interface Held {
  serviceId: string | null;
  descriptorVersion: number | null;
  unitRef: string | null;
  unitInputs: Record<string, unknown>;
  options: Record<string, unknown>;
  parameters: Record<string, Record<string, unknown>> | null;
  model: string | null;
  effort: string | null;
  personalityId?: string | null;
}

/** The fields one remap changes (only the remapped field; nothing else is named). */
type Patch = Partial<Pick<Held, 'unitRef' | 'unitInputs' | 'options' | 'parameters' | 'model' | 'effort'>>;

export interface RemapTarget { value?: Scalar; unitRef?: string; carryInputs?: string[] }

export interface RemapRequest {
  address: RemapAddress;
  addressText: string;
  action: RemapAction;
  target: RemapTarget;
  filters: { projectId?: string; phaseId?: string; holderKinds?: DriftHolderKind[]; statuses?: string[] };
  items: string[] | null;
  expectedPreviewHash: string | null;
}

/** What the caller asked, parsed and refused before anything is read (400 / 422). */
export function parseRemapBody(body: unknown): RemapRequest | { status: number; code: string; message: string; field?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, code: 'INVALID_BODY', message: 'The body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).find((k) => !BODY_KEYS.includes(k));
  if (unknown) return { status: 400, code: 'UNKNOWN_FIELD', message: `Unknown field '${unknown}'`, field: unknown };
  const address = parseRemapAddress(b.address);
  if (!address) return { status: 422, code: 'REMAP_ADDRESS_INVALID', message: 'address must be one address of an affected-assignments group', field: 'address' };
  if (typeof b.action !== 'string' || !(REMAP_ACTIONS as readonly string[]).includes(b.action)) {
    return { status: 422, code: 'REMAP_ACTION_INVALID', message: `action must be one of ${REMAP_ACTIONS.join(', ')}`, field: 'action' };
  }
  const action = b.action as RemapAction;
  // Design 6.1: repin is for PIN_BEHIND only; nothing else applies to a pin address.
  if ((action === 'repin') !== (address.kind === 'pin')) {
    return { status: 422, code: 'REMAP_ACTION_INVALID', message: 'repin applies to a pin:N address (PIN_BEHIND) and only repin applies to it', field: 'action' };
  }
  // Strictest reading (EVIDENCE question): a retired pinned version has no remap
  // action of its own in design 6.1; each holder is re-pinned by a single edit.
  if (address.kind === 'version') {
    return { status: 422, code: 'REMAP_ACTION_INVALID', message: 'a retired version (version:N) is not remapped in bulk; remap the withdrawn choices, or edit the role', field: 'address' };
  }
  let target: RemapTarget = {};
  if (b.target !== undefined && b.target !== null) {
    if (typeof b.target !== 'object' || Array.isArray(b.target)) return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'target must be an object', field: 'target' };
    const t = b.target as Record<string, unknown>;
    const bad = Object.keys(t).find((k) => !TARGET_KEYS.includes(k));
    if (bad) return { status: 400, code: 'UNKNOWN_FIELD', message: `Unknown field 'target.${bad}'`, field: `target.${bad}` };
    if (t.value !== undefined && !['string', 'number', 'boolean'].includes(typeof t.value)) {
      return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'target.value must be a string, number or boolean', field: 'target.value' };
    }
    if (typeof t.value === 'string' && (t.value.length === 0 || t.value.length > 200)) {
      return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'target.value must be 1 to 200 characters', field: 'target.value' };
    }
    if (t.unitRef !== undefined && (typeof t.unitRef !== 'string' || !UNIT_REF.test(t.unitRef))) {
      return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'target.unitRef must be a unit reference', field: 'target.unitRef' };
    }
    if (t.carryInputs !== undefined && (!Array.isArray(t.carryInputs) || t.carryInputs.length > 50
      || t.carryInputs.some((k) => typeof k !== 'string' || !SETTING_KEY.test(k)))) {
      return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'target.carryInputs must be a list of input keys', field: 'target.carryInputs' };
    }
    target = {
      ...(t.value !== undefined ? { value: t.value as Scalar } : {}),
      ...(t.unitRef !== undefined ? { unitRef: t.unitRef as string } : {}),
      ...(t.carryInputs !== undefined ? { carryInputs: [...new Set(t.carryInputs as string[])].sort() } : {}),
    };
  }
  if (action === 'replace') {
    if (address.kind === 'unit') {
      if (!target.unitRef || target.value !== undefined) return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'replacing a unit names target.unitRef (and optionally target.carryInputs)', field: 'target' };
    } else if (target.value === undefined || target.unitRef !== undefined || target.carryInputs !== undefined) {
      return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'replace names target.value', field: 'target.value' };
    }
    if (address.kind === 'conv' && address.conv === 'effort' && !(TELEMETRY_REASONING_EFFORTS as readonly string[]).includes(String(target.value))) {
      return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'an effort is one of the reasoning efforts', field: 'target.value' };
    }
    if (address.kind === 'conv' && typeof target.value !== 'string') {
      return { status: 422, code: 'REMAP_TARGET_INVALID', message: 'a model or effort is a string', field: 'target.value' };
    }
  } else if (Object.keys(target).length > 0) {
    return { status: 422, code: 'REMAP_TARGET_INVALID', message: `${action} takes no target`, field: 'target' };
  }
  const filters: RemapRequest['filters'] = {};
  if (b.filters !== undefined && b.filters !== null) {
    if (typeof b.filters !== 'object' || Array.isArray(b.filters)) return { status: 422, code: 'REMAP_FILTER_INVALID', message: 'filters must be an object', field: 'filters' };
    const f = b.filters as Record<string, unknown>;
    const bad = Object.keys(f).find((k) => !FILTER_KEYS.includes(k));
    if (bad) return { status: 400, code: 'UNKNOWN_FIELD', message: `Unknown field 'filters.${bad}'`, field: `filters.${bad}` };
    for (const k of ['projectId', 'phaseId'] as const) {
      if (f[k] === undefined || f[k] === null) continue;
      if (typeof f[k] !== 'string' || !UUID.test(f[k] as string)) return { status: 422, code: 'REMAP_FILTER_INVALID', message: `filters.${k} must be a UUID`, field: `filters.${k}` };
      filters[k] = String(f[k]).toLowerCase();
    }
    if (f.holderKinds !== undefined && f.holderKinds !== null) {
      if (!Array.isArray(f.holderKinds) || f.holderKinds.length === 0 || f.holderKinds.some((k) => !(DRIFT_HOLDER_KINDS as readonly string[]).includes(k as string))) {
        return { status: 422, code: 'REMAP_FILTER_INVALID', message: `filters.holderKinds lists ${DRIFT_HOLDER_KINDS.join(', ')}`, field: 'filters.holderKinds' };
      }
      filters.holderKinds = [...new Set(f.holderKinds as DriftHolderKind[])];
    }
    if (f.statuses !== undefined && f.statuses !== null) {
      if (!Array.isArray(f.statuses) || f.statuses.length === 0 || f.statuses.some((s) => !(OPEN_TASK_STATUSES as readonly string[]).includes(s as string))) {
        return { status: 422, code: 'REMAP_FILTER_INVALID', message: `filters.statuses lists open statuses (${OPEN_TASK_STATUSES.join(', ')})`, field: 'filters.statuses' };
      }
      filters.statuses = [...new Set(f.statuses as string[])];
    }
  }
  let items: string[] | null = null;
  if (b.items !== undefined && b.items !== null) {
    if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > REMAP_MAX_ITEMS
      || b.items.some((k) => typeof k !== 'string' || k.length === 0 || k.length > 400)) {
      return { status: 422, code: 'REMAP_ITEMS_INVALID', message: `items lists 1 to ${REMAP_MAX_ITEMS} item keys from the preview`, field: 'items' };
    }
    items = [...new Set(b.items as string[])];
  }
  let expectedPreviewHash: string | null = null;
  if (b.expectedPreviewHash !== undefined && b.expectedPreviewHash !== null) {
    if (typeof b.expectedPreviewHash !== 'string' || !/^[0-9a-f]{64}$/.test(b.expectedPreviewHash)) {
      return { status: 422, code: 'REMAP_PREVIEW_HASH_INVALID', message: 'expectedPreviewHash is the previewHash the dry run returned', field: 'expectedPreviewHash' };
    }
    expectedPreviewHash = b.expectedPreviewHash;
  }
  return { address, addressText: String(b.address), action, target, filters, items, expectedPreviewHash };
}

/** A canonical JSON (sorted keys) for the hash. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`;
}

function obj(v: unknown): Record<string, any> {
  return v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}
function int(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}
function sameJson(a: unknown, b: unknown): boolean {
  return canonical(a ?? null) === canonical(b ?? null);
}

/** The field of a profile an address names (for before/after and for useDefault). */
function fieldOf(a: RemapAddress): { field: string; key?: string } {
  switch (a.kind) {
    case 'option': return { field: 'options', key: a.key };
    case 'param': return { field: 'parameters', key: `${a.option}.${a.key}` };
    case 'unit': return { field: 'unitRef' };
    case 'unitInput': return { field: 'unitInputs', key: a.key };
    case 'conv': return { field: a.conv };
    default: return { field: 'descriptorVersion' };
  }
}

/** The value one held profile has at an address (the remap's own read, never echoed for a unit input). */
function valueAt(h: Held, a: RemapAddress): unknown {
  switch (a.kind) {
    case 'option': return h.options[a.key];
    case 'param': return obj(h.parameters?.[a.option])[a.key];
    case 'unit': return h.unitRef;
    case 'unitInput': return h.unitRef === a.unitRef ? h.unitInputs[a.key] : undefined;
    case 'conv': return a.conv === 'model' ? h.model : h.effort;
    default: return undefined;
  }
}

/** The patch that sets (or, with `value === undefined`, clears) the address on a held profile. */
function patchFor(h: Held, a: RemapAddress, value: unknown, target: RemapTarget): Patch | { refused: string } {
  switch (a.kind) {
    case 'option': {
      const options = { ...h.options };
      if (value === undefined) delete options[a.key]; else options[a.key] = value;
      return { options };
    }
    case 'param': {
      const parameters: Record<string, Record<string, unknown>> = {};
      for (const [k, v] of Object.entries(h.parameters ?? {})) parameters[k] = obj(v);
      const one = { ...(parameters[a.option] ?? {}) };
      if (value === undefined) delete one[a.key]; else one[a.key] = value;
      if (Object.keys(one).length === 0) delete parameters[a.option]; else parameters[a.option] = one;
      return { parameters };
    }
    case 'unit': {
      if (value === undefined) return { unitRef: null, unitInputs: {} };
      const carried: Record<string, unknown> = {};
      for (const k of target.carryInputs ?? []) if (h.unitInputs[k] !== undefined) carried[k] = h.unitInputs[k];
      return { unitRef: String(value), unitInputs: carried };
    }
    case 'unitInput': {
      if (h.unitRef !== a.unitRef) return { refused: 'unit_changed' };
      const unitInputs = { ...h.unitInputs };
      if (value === undefined) delete unitInputs[a.key]; else unitInputs[a.key] = value;
      return { unitInputs };
    }
    case 'conv':
      return a.conv === 'model' ? { model: value === undefined ? null : String(value) } : { effort: value === undefined ? null : String(value) };
    default:
      return {};
  }
}

function patchChanges(h: Held, p: Patch): boolean {
  return (Object.keys(p) as Array<keyof Patch>).some((k) => !sameJson((h as any)[k], (p as any)[k]));
}

/** A value shown in the preview: declared choices and Connector settings; a unit input by key only unless declared (C3). */
function shown(a: RemapAddress, value: unknown, declared: boolean): Record<string, unknown> {
  const f = fieldOf(a);
  const base: Record<string, unknown> = { field: f.field, ...(f.key ? { key: f.key } : {}) };
  if (value === undefined || value === null) return { ...base, value: null };
  if (a.kind === 'unitInput' && !declared) return base;
  return { ...base, value };
}

export interface RemapItemResult {
  itemKey: string;
  holder: RemapCandidate['holder'];
  revision: string;
  eligibility: 'actionable' | 'already_at_target' | 'ineligible';
  reason?: string;
  before: Record<string, unknown>;
  after?: Record<string, unknown>;
  cleared: ClearedExecutionItem[];
  staleRequests: string[];
}

interface ItemContext {
  req: AuthRequest;
  client: PoolClient;
  tx: CreationTransaction;
  request: RemapRequest;
  serviceId: string;
  currentVersion: number;
  writableTasks: Set<string>;
  /** The declared choices of D_cur for the target check (C3). */
  targetDeclared: boolean;
}

const blueprintRegistry = new BlueprintRegistryService(jsonBodyOptions);

/** Whether the target value of a replace is a choice D_cur declares at the address (C3 for unit inputs). */
async function targetIsDeclaredChoice(client: PoolClient, serviceId: string, a: RemapAddress, value: unknown): Promise<boolean> {
  const d = await loadConnectorPinnedDescriptor(client, serviceId, null) as any;
  if (!d) return false;
  const enumHas = (decl: any) => decl && decl.type === 'enum' && Array.isArray(decl.values) && decl.values.some((v: any) => v && v.value === value);
  if (a.kind === 'unitInput') {
    const unit = (Array.isArray(d.units) ? d.units : []).find((u: any) => u && u.unitRef === a.unitRef);
    return enumHas((Array.isArray(unit?.inputs) ? unit.inputs : []).find((p: any) => p && p.key === a.key));
  }
  if (a.kind === 'option') return enumHas((Array.isArray(d.options) ? d.options : []).find((o: any) => o && o.key === a.key));
  if (a.kind === 'param') {
    const opt = (Array.isArray(d.options) ? d.options : []).find((o: any) => o && o.key === a.option);
    return enumHas((Array.isArray(opt?.parameters) ? opt.parameters : []).find((p: any) => p && p.key === a.key));
  }
  return false;
}

function addressesOf(d: { items: Array<{ address: string }>; classes: string[]; pinnedVersion?: number | null }): string[] {
  const out = d.items.map((i) => i.address);
  if (d.classes.includes('PIN_BEHIND') && d.pinnedVersion !== null && d.pinnedVersion !== undefined) out.push(`pin:${d.pinnedVersion}`);
  return out;
}

/**
 * The writer's refusal as an item reason, never a message (C3). A concealed or
 * generic authority refusal is `not_yours`; a refusal with its own code (a unit
 * dispatch switched off, a choice not offered) is that code, as the single edit
 * would say it.
 */
const AUTHORITY_CODES = new Set(['FORBIDDEN', 'NOT_FOUND', 'TASK_NOT_FOUND', 'INSUFFICIENT_SCOPE', 'ACCESS_DENIED', 'PERMISSION_DENIED']);
function refusalReason(err: unknown): string {
  const e = err as { status?: number; code?: string } | null;
  const code = e && typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(e.code) ? e.code : null;
  if (e && (e.status === 404 || (e.status === 403 && (!code || AUTHORITY_CODES.has(code))))) return 'not_yours';
  if (code) return code.toLowerCase();
  throw err;
}

async function heldForTask(client: PoolClient, taskId: string, role: DriftRole): Promise<{ held: Held; updatedAt: string; status: string; phaseId: string | null; projectId: string | null }> {
  const t = (await client.query(
    `SELECT t.execution_service_id::text AS execution_service_id, t.execution_descriptor_version, t.model, t.thinking_budget,
            t.execution_profile, t.status, t.phase_id::text AS phase_id, t.project_id::text AS project_id,
            to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS updated_at
       FROM tasks t WHERE t.id = $1::uuid`,
    [taskId],
  )).rows[0];
  const p = (await client.query(
    `SELECT service_id::text AS service_id, descriptor_version, unit_ref, unit_inputs, options, parameters, model, effort
       FROM task_role_profiles WHERE task_id = $1::uuid AND role = $2`,
    [taskId, role],
  )).rows[0] ?? null;
  const ep = obj(t?.execution_profile);
  // The implementer is read exactly as the drift engine reads it (ExecutionDriftService
  // holdersFromRows): its role profile row when there is one, else the Task's own fields.
  const held: Held = role === 'implementer'
    ? (p
      ? {
        serviceId: str(p.service_id) ?? str(t?.execution_service_id),
        descriptorVersion: str(p.service_id) ? int(p.descriptor_version) : int(t?.execution_descriptor_version),
        unitRef: str(p.unit_ref),
        unitInputs: obj(p.unit_inputs),
        options: obj(p.options),
        parameters: (p.parameters && Object.keys(obj(p.parameters)).length > 0 ? p.parameters : null) as Held['parameters'],
        model: str(p.model),
        effort: str(p.effort),
      }
      : {
        serviceId: str(t?.execution_service_id),
        descriptorVersion: int(t?.execution_descriptor_version),
        unitRef: str(ep.unitRef),
        unitInputs: obj(ep.unitInputs),
        options: obj(ep.options),
        parameters: (ep.parameters && Object.keys(obj(ep.parameters)).length > 0 ? ep.parameters : null) as Held['parameters'],
        model: str(t?.model),
        effort: str(t?.thinking_budget),
      })
    : {
      serviceId: str(p?.service_id),
      descriptorVersion: int(p?.descriptor_version),
      unitRef: str(p?.unit_ref),
      unitInputs: obj(p?.unit_inputs),
      options: obj(p?.options),
      parameters: (p?.parameters ?? null) as Held['parameters'],
      model: str(p?.model),
      effort: str(p?.effort),
    };
  return { held, updatedAt: String(t?.updated_at ?? ''), status: String(t?.status ?? ''), phaseId: t?.phase_id ?? null, projectId: t?.project_id ?? null };
}

async function heldForDefault(client: PoolClient, scope: 'project' | 'phase', id: string, role: DriftRole): Promise<{ held: Held | null; revision: string; updatedAt: string }> {
  const scopeRow = (await client.query(scope === 'project' ? 'SELECT revision FROM projects WHERE id = $1::uuid' : 'SELECT revision FROM phases WHERE id = $1::uuid', [id])).rows[0];
  const r = (await client.query(
    `SELECT service_id::text AS service_id, descriptor_version, unit_ref, unit_inputs, options, parameters, model, effort,
            personality_id::text AS personality_id,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS updated_at
       FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2::uuid AND role = $3`,
    [scope, id, role],
  )).rows[0];
  const revision = String(scopeRow?.revision ?? '');
  if (!r) return { held: null, revision, updatedAt: '' };
  return {
    held: {
      serviceId: str(r.service_id), descriptorVersion: int(r.descriptor_version), unitRef: str(r.unit_ref),
      unitInputs: obj(r.unit_inputs), options: obj(r.options),
      parameters: (r.parameters && Object.keys(obj(r.parameters)).length > 0 ? r.parameters : null) as Held['parameters'],
      model: str(r.model), effort: str(r.effort), personalityId: str(r.personality_id),
    },
    revision,
    updatedAt: String(r.updated_at ?? ''),
  };
}

/** The default a Task role would copy for `useDefault`: the Phase's, else the Project's (design 6.1). */
async function defaultForTask(client: PoolClient, projectId: string | null, phaseId: string | null, role: DriftRole): Promise<{ scope: 'project' | 'phase'; id: string; held: Held } | null> {
  for (const [scope, id] of [['phase', phaseId], ['project', projectId]] as Array<['project' | 'phase', string | null]>) {
    if (!id) continue;
    const found = await heldForDefault(client, scope, id, role);
    if (found.held) return { scope, id, held: found.held };
  }
  return null;
}

/** Plan and (under a savepoint) write ONE item. Throws only for a fault that is not the item's. */
async function remapItem(ctx: ItemContext, cand: RemapCandidate, index: number): Promise<RemapItemResult> {
  const { client, request } = ctx;
  const a = request.address;
  const h = cand.holder;
  const result: RemapItemResult = {
    itemKey: cand.itemKey, holder: h, revision: '', eligibility: 'ineligible',
    before: shown(a, cand.heldValue, cand.heldValue !== undefined), cleared: [], staleRequests: [],
  };
  const done = (reason: string) => ({ ...result, eligibility: 'ineligible' as const, reason });

  // The value the address takes (undefined: cleared).
  let value: unknown;
  let declared = ctx.targetDeclared;
  if (request.action === 'replace') value = a.kind === 'unit' ? request.target.unitRef : request.target.value;
  if (request.action === 'clear') value = undefined;

  if (h.kind === 'task') {
    const { held, updatedAt, phaseId, projectId } = await heldForTask(client, h.id, h.role);
    result.revision = updatedAt;
    if (!ctx.writableTasks.has(h.id)) return done('not_yours');
    if (request.action === 'useDefault') {
      if (h.role === 'implementer') return done('no_default');
      const dflt = await defaultForTask(client, projectId, phaseId, h.role);
      if (!dflt) return done('no_default');
      if (!dflt.held.serviceId || dflt.held.serviceId.toLowerCase() !== ctx.serviceId) return done('default_other_connector');
      const dv = valueAt(dflt.held, a);
      if (dv === undefined || dv === null) return done('default_has_no_value');
      const drifted = await executionDriftService.driftedScopeDefaults(client, dflt.scope, dflt.id);
      if (drifted.some((d) => d.role === h.role)) return done('default_needs_adjustment');
      value = dv;
      declared = a.kind === 'unitInput' ? await targetIsDeclaredChoice(client, ctx.serviceId, a, dv) : true;
    }
    const pinned = held.descriptorVersion;
    const repin = held.serviceId !== null && pinned !== null && pinned !== ctx.currentVersion;
    const patch = request.action === 'repin' ? {} : patchFor(held, a, value, request.target);
    if ('refused' in patch) return done(patch.refused);
    if (!repin && !patchChanges(held, patch)) return { ...result, eligibility: 'already_at_target', after: result.before };
    const body: Record<string, unknown> = {};
    if (h.role === 'implementer') {
      const epKeys = (['unitRef', 'unitInputs', 'options', 'parameters'] as const).filter((k) => k in patch);
      if (repin || epKeys.length > 0) {
        if (!held.serviceId) return done('no_connector');
        // Re-pin: name ONLY the remapped field, so the cascade keeps or clears the rest (A4).
        // Same pin: the executionProfile write is a full one, so the held fields are named as held.
        const ep: Record<string, unknown> = { serviceId: held.serviceId, descriptorVersion: repin ? ctx.currentVersion : pinned };
        if (!repin) {
          if (held.unitRef) ep.unitRef = held.unitRef;
          if (held.unitRef && Object.keys(held.unitInputs).length > 0) ep.unitInputs = held.unitInputs;
          ep.options = held.options;
          if (held.parameters) ep.parameters = held.parameters;
        }
        for (const k of epKeys) {
          const v = (patch as any)[k];
          if (k === 'unitRef' && v === null) delete ep.unitRef; else ep[k] = v;
        }
        // Unit inputs belong to their unit: a write naming inputs names the unit they are for (kept as held).
        if ('unitInputs' in patch && !('unitRef' in patch) && held.unitRef) ep.unitRef = held.unitRef;
        body.executionProfile = ep;
      }
      if ('model' in patch) body.model = patch.model;
      if ('effort' in patch) body.thinking = patch.effort;
    } else {
      const rp: Record<string, unknown> = {};
      if (held.serviceId) {
        rp.serviceId = held.serviceId;
        rp.descriptorVersion = ctx.currentVersion;
      } else if (request.action === 'repin') {
        return done('not_pinned');
      }
      Object.assign(rp, patch);
      body.roleProfiles = { [h.role]: rp };
    }
    result.staleRequests = (await client.query(
      `SELECT id::text AS id FROM approvals
        WHERE target_type = 'task.execution_settings' AND target_id = $1 AND status = 'pending'
          AND change_spec->'before'->>'role' = $2
        ORDER BY id`,
      [h.id, h.role],
    )).rows.map((r: any) => String(r.id));
    await client.query(`SAVEPOINT remap_item_${index}`);
    try {
      const receipt: TaskExecutionWriteReceipt = { warnings: [], cleared: [] };
      await applyTaskRoleRemapWrite(ctx.req, h.id, body, ctx.tx, receipt);
      const after = await executionDriftService.driftedRolesForTask(client, h.id, [h.role]);
      if (after.some((d) => addressesOf(d).includes(request.addressText))) {
        await client.query(`ROLLBACK TO SAVEPOINT remap_item_${index}`);
        return { ...done('still_needs_adjustment'), staleRequests: [] };
      }
      await client.query(`RELEASE SAVEPOINT remap_item_${index}`);
      result.cleared = redactClearedPreviousValues(receipt.cleared);
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT remap_item_${index}`);
      return { ...done(refusalReason(err)), staleRequests: [] };
    }
    return { ...result, eligibility: 'actionable', after: request.action === 'repin' ? { field: 'descriptorVersion', value: ctx.currentVersion } : shown(a, value, declared) };
  }

  if (h.kind === 'projectDefault' || h.kind === 'phaseDefault') {
    const scope = h.kind === 'projectDefault' ? 'project' : 'phase';
    const found = await heldForDefault(client, scope, h.id, h.role);
    result.revision = `${found.revision}|${found.updatedAt}`;
    if (request.action === 'useDefault') return done('not_a_task');
    if (!found.held || !found.held.serviceId) return done('not_pinned');
    const held = found.held;
    const repin = held.descriptorVersion !== ctx.currentVersion;
    const patch = request.action === 'repin' ? {} : patchFor(held, a, value, request.target);
    if ('refused' in patch) return done(patch.refused);
    if (!repin && !patchChanges(held, patch)) return { ...result, eligibility: 'already_at_target', after: result.before };
    // A FULL replace (A4): compose the whole profile; on a re-pin keep-or-clear the
    // fields the remap does not name, by the writers' own helper, and list what it cleared.
    let next: Held = { ...held };
    let cleared: ClearedExecutionItem[] = [];
    if (repin) {
      const newDescriptor = await loadConnectorPinnedDescriptor(client, held.serviceId, ctx.currentVersion);
      const named = new Set(Object.keys(patch));
      const rec = reconcileOnConnectorChange({
        role: h.role,
        newDescriptor,
        oldState: {
          model: held.model, effort: held.effort, personalityId: held.personalityId ?? null, unitRef: held.unitRef,
          unitInputs: held.unitInputs, options: held.options, parameters: held.parameters,
        },
        explicitInWrite: {
          model: named.has('model'), effort: named.has('effort'), personalityId: true, unitRef: named.has('unitRef'),
          unitInputs: named.has('unitInputs'), options: named.has('options'), parameters: named.has('parameters'),
        },
      });
      next = {
        ...held, descriptorVersion: ctx.currentVersion,
        model: rec.model, effort: rec.effort, unitRef: rec.unitRef, unitInputs: rec.unitInputs, options: rec.options,
        parameters: rec.parameters as Held['parameters'],
      };
      cleared = rec.cleared;
    }
    next = { ...next, ...patch };
    const profile: Record<string, unknown> = {
      serviceId: next.serviceId, descriptorVersion: next.descriptorVersion, options: next.options,
      ...(next.unitRef ? { unitRef: next.unitRef } : {}),
      ...(next.unitRef && Object.keys(next.unitInputs).length > 0 ? { unitInputs: next.unitInputs } : {}),
      ...(next.parameters && Object.keys(next.parameters).length > 0 ? { parameters: next.parameters } : {}),
      ...(next.model ? { model: next.model } : {}),
      ...(next.effort ? { effort: next.effort } : {}),
      ...(next.personalityId ? { personalityId: next.personalityId } : {}),
    };
    await client.query(`SAVEPOINT remap_item_${index}`);
    try {
      const written = await writeDefaultRoleProfileInTx(client, ctx.req, scope, h.id, h.role as 'shepherd' | 'verifier', profile, found.revision);
      if (written.pending) {
        await client.query(`ROLLBACK TO SAVEPOINT remap_item_${index}`);
        return done('connector_needs_approval');
      }
      const after = await executionDriftService.driftedScopeDefaults(client, scope, h.id);
      if (after.some((d) => d.role === h.role && addressesOf(d).includes(request.addressText))) {
        await client.query(`ROLLBACK TO SAVEPOINT remap_item_${index}`);
        return done('still_needs_adjustment');
      }
      await client.query(`RELEASE SAVEPOINT remap_item_${index}`);
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT remap_item_${index}`);
      return done(refusalReason(err));
    }
    return {
      ...result, eligibility: 'actionable', cleared: redactClearedPreviousValues(cleared),
      after: request.action === 'repin' ? { field: 'descriptorVersion', value: ctx.currentVersion } : shown(a, value, declared),
    };
  }

  // A Blueprint draft: unpinned (judged against D_cur), so no re-pin and no cascade.
  const row = (await client.query(
    `SELECT v.status, v.document, v.content_sha256 FROM blueprint_versions v WHERE v.blueprint_id = $1::uuid AND v.version = $2`,
    [h.id, h.version],
  )).rows[0];
  result.revision = `${row?.content_sha256 ?? ''}|${row?.status ?? ''}`;
  if (!row) return done('not_found');
  if (row.status !== 'draft') return done('not_a_draft');
  if (request.action === 'useDefault') return done('not_a_task');
  const doc = JSON.parse(JSON.stringify(row.document ?? {})) as Record<string, any>;
  const entry = (Array.isArray(doc.tasks) ? doc.tasks : []).find((t: any) => t && t.key === h.taskKey);
  if (!entry) return done('not_found');
  const edited = editBlueprintEntry(entry, h.role, a, value, request.target);
  if (edited === 'unchanged') return { ...result, eligibility: 'already_at_target', after: result.before };
  if (edited !== 'ok') return done(edited);
  await client.query(`SAVEPOINT remap_item_${index}`);
  try {
    const actor = ctx.req.authorizationActor ?? actorFromRequest(ctx.req);
    await blueprintRegistry.save(
      { actor, audit: auditActorFromRequest(ctx.req), rootSession: isLoginSessionKind(ctx.req.authMethod) && !!actor.principalId && !!actor.scopes?.includes('root') },
      doc, h.id, h.version, { transaction: client },
    );
    const marks = await executionDriftService.judgeBlueprintDocument(client, doc, actor);
    if (marks.some((m) => m.taskKey === h.taskKey && m.role === h.role && (m.items ?? []).some((i) => i.address === request.addressText))) {
      await client.query(`ROLLBACK TO SAVEPOINT remap_item_${index}`);
      return done('still_needs_adjustment');
    }
    await client.query(`RELEASE SAVEPOINT remap_item_${index}`);
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT remap_item_${index}`);
    return done(refusalReason(err));
  }
  return { ...result, eligibility: 'actionable', after: shown(a, value, declared) };
}

/**
 * Edit one role entry of a Blueprint task in place (the fields the drift engine
 * reads it from, `ExecutionDriftService.judgeBlueprintDocument`).
 */
function editBlueprintEntry(entry: Record<string, any>, role: DriftRole, a: RemapAddress, value: unknown, target: RemapTarget): 'ok' | 'unchanged' | string {
  const before = JSON.stringify(entry);
  const setOrDelete = (o: Record<string, any>, k: string, v: unknown) => { if (v === undefined || v === null) delete o[k]; else o[k] = v; };
  if (role === 'implementer') {
    entry.defaults = obj(entry.defaults);
    const d = entry.defaults;
    d.executionProfile = obj(d.executionProfile);
    const ep = d.executionProfile;
    if (a.kind === 'conv') {
      if (a.conv === 'model') setOrDelete(d, 'model', value);
      else if (typeof d.effort === 'string' || typeof entry.thinking !== 'string') setOrDelete(d, 'effort', value);
      else setOrDelete(entry, 'thinking', value);
    } else if (a.kind === 'option') {
      ep.options = obj(ep.options);
      setOrDelete(ep.options, a.key, value);
    } else if (a.kind === 'param') {
      ep.parameters = obj(ep.parameters);
      ep.parameters[a.option] = obj(ep.parameters[a.option]);
      setOrDelete(ep.parameters[a.option], a.key, value);
      if (Object.keys(ep.parameters[a.option]).length === 0) delete ep.parameters[a.option];
    } else if (a.kind === 'unit') {
      const inputs = obj(ep.unitInputs);
      setOrDelete(ep, 'unitRef', value);
      const carried: Record<string, unknown> = {};
      if (value !== undefined) for (const k of target.carryInputs ?? []) if (inputs[k] !== undefined) carried[k] = inputs[k];
      if (Object.keys(carried).length > 0) ep.unitInputs = carried; else delete ep.unitInputs;
    } else if (a.kind === 'unitInput') {
      if (ep.unitRef !== a.unitRef) return 'unit_changed';
      ep.unitInputs = obj(ep.unitInputs);
      setOrDelete(ep.unitInputs, a.key, value);
    } else {
      return 'not_pinned';
    }
  } else {
    entry.roleProfiles = obj(entry.roleProfiles);
    const rp = entry.roleProfiles[role] = obj(entry.roleProfiles[role]);
    const rpEp = obj(rp.executionProfile);
    const unitOnTop = typeof rp.unitRef === 'string';
    const inputsOnTop = Object.keys(obj(rp.unitInputs)).length > 0;
    if (a.kind === 'conv') setOrDelete(rp, a.conv, value);
    else if (a.kind === 'option') { rpEp.options = obj(rpEp.options); setOrDelete(rpEp.options, a.key, value); rp.executionProfile = rpEp; }
    else if (a.kind === 'param') {
      rpEp.parameters = obj(rpEp.parameters);
      rpEp.parameters[a.option] = obj(rpEp.parameters[a.option]);
      setOrDelete(rpEp.parameters[a.option], a.key, value);
      if (Object.keys(rpEp.parameters[a.option]).length === 0) delete rpEp.parameters[a.option];
      rp.executionProfile = rpEp;
    } else if (a.kind === 'unit') {
      const inputs = inputsOnTop ? obj(rp.unitInputs) : obj(rpEp.unitInputs);
      const carried: Record<string, unknown> = {};
      if (value !== undefined) for (const k of target.carryInputs ?? []) if (inputs[k] !== undefined) carried[k] = inputs[k];
      if (unitOnTop) setOrDelete(rp, 'unitRef', value); else { setOrDelete(rpEp, 'unitRef', value); rp.executionProfile = rpEp; }
      if (inputsOnTop) { if (Object.keys(carried).length > 0) rp.unitInputs = carried; else delete rp.unitInputs; }
      else if (Object.keys(carried).length > 0) { rpEp.unitInputs = carried; rp.executionProfile = rpEp; } else if (rp.executionProfile) delete rp.executionProfile.unitInputs;
    } else if (a.kind === 'unitInput') {
      const held = unitOnTop ? rp.unitRef : rpEp.unitRef;
      if (held !== a.unitRef) return 'unit_changed';
      if (inputsOnTop) { rp.unitInputs = obj(rp.unitInputs); setOrDelete(rp.unitInputs, a.key, value); }
      else { rpEp.unitInputs = obj(rpEp.unitInputs); setOrDelete(rpEp.unitInputs, a.key, value); rp.executionProfile = rpEp; }
    } else {
      return 'not_pinned';
    }
  }
  return JSON.stringify(entry) === before ? 'unchanged' : 'ok';
}

export interface RemapAnswer {
  dryRun: boolean;
  serviceId: string;
  address: string;
  action: RemapAction;
  currentVersion: number;
  previewHash: string;
  items: RemapItemResult[];
  counts: { items: number; actionable: number; alreadyAtTarget: number; ineligible: number };
  applyRequiresLoginSession: boolean;
  batchId?: string;
}

/** The target as it may be shown, hashed and audited (C3: a unit input value only when D_cur declares it; useDefault by source). */
function publicTarget(request: RemapRequest, declared: boolean): Record<string, unknown> {
  const t = request.target;
  if (request.action === 'useDefault') return { source: 'default' };
  if (request.action !== 'replace') return {};
  if (request.address.kind === 'unit') return { unitRef: t.unitRef, ...(t.carryInputs ? { carryInputs: t.carryInputs } : {}) };
  return declared || request.address.kind !== 'unitInput' ? { value: t.value } : {};
}

/** The hash input (design 6.2): the items with their revision and eligibility, the action, the target, D_cur. No held value (C3). */
export function remapHashInput(serviceId: string, request: RemapRequest, currentVersion: number, target: Record<string, unknown>, items: RemapItemResult[]): string {
  return canonical({
    serviceId,
    address: request.addressText,
    action: request.action,
    target,
    currentVersion,
    items: items
      .map((i) => ({ itemKey: i.itemKey, revision: i.revision, eligibility: i.eligibility, reason: i.reason ?? null }))
      .sort((x, y) => (x.itemKey < y.itemKey ? -1 : x.itemKey > y.itemKey ? 1 : 0)),
  });
}

/** A refusal the run returns (never throws), so no caught value reaches a response (the error-envelope taint gate). */
export type RemapRefusal =
  | { refused: 'REMAP_PREVIEW_STALE'; previewHash: string }
  | { refused: 'REMAP_TOO_MANY_ITEMS'; count: number };

/**
 * Run the remap: the preview (`dryRun`) or the apply. One transaction; the
 * preview always rolls back, the apply commits only when the recomputed hash
 * equals `expectedPreviewHash`.
 */
export async function runDriftRemap(req: AuthRequest, serviceId: string, request: RemapRequest, dryRun: boolean): Promise<RemapAnswer | RemapRefusal> {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  const viewer = { actor, narrow: async (type: any, action: any, ids: string[]) => {
    if (ids.length === 0) return new Set<string>();
    const admitted = await filterAuthorizedResources(req, action, ids, (id) => ({ type, id }));
    return new Set(admitted.map((id) => String(id).toLowerCase()));
  } };
  const client = await pool.connect();
  const effects: Array<() => void | Promise<void>> = [];
  const tx: CreationTransaction = { client, actor: requestActor(req), source: 'ordinary', afterCommit: (e) => { effects.push(e); } };
  const batchId = randomUUID();
  let answer: RemapAnswer;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const svc = (await client.query('SELECT current_descriptor_version FROM services WHERE id = $1::uuid', [serviceId])).rows[0];
    const currentVersion = int(svc?.current_descriptor_version) ?? 0;
    let candidates = await connectorDriftQueueService.remapCandidates(client, viewer, serviceId, request.addressText);
    candidates = await filterCandidates(client, candidates, request);
    if (candidates.length > REMAP_MAX_ITEMS) {
      await client.query('ROLLBACK');
      client.release();
      return { refused: 'REMAP_TOO_MANY_ITEMS', count: candidates.length };
    }
    // Defaults first (design 6.1), then Tasks, then Blueprint drafts (the queue order).
    const order: Record<string, number> = { projectDefault: 0, phaseDefault: 1, task: 2, blueprintDraft: 3 };
    candidates.sort((x, y) => (order[x.holder.kind] - order[y.holder.kind]) || (x.itemKey < y.itemKey ? -1 : x.itemKey > y.itemKey ? 1 : 0));
    const taskIds = [...new Set(candidates.filter((c) => c.holder.kind === 'task').map((c) => c.holder.id))];
    const writableTasks = new Set((await filterAuthorizedResources(req, 'write', taskIds, (id) => ({ type: 'task', id })))
      .map((id) => String(id).toLowerCase()));
    const declared = request.action === 'replace' && request.target.value !== undefined
      ? await targetIsDeclaredChoice(client, serviceId, request.address, request.target.value)
      : false;
    if (request.action === 'replace' && request.address.kind === 'unitInput' && !declared) {
      // C3: a remap never carries a typed unit input value (into an item, the hash or the audit row).
      const err = new Error('REMAP_TARGET_INVALID') as Error & { status: number; code: string };
      err.status = 422; err.code = 'REMAP_TARGET_INVALID';
      throw err;
    }
    const ctx: ItemContext = { req, client, tx, request, serviceId, currentVersion, writableTasks, targetDeclared: declared };
    const items: RemapItemResult[] = [];
    await runInRemapBatch(batchId, async () => {
      let i = 0;
      for (const cand of candidates) items.push(await remapItem(ctx, cand, i++));
    });
    const target = publicTarget(request, declared);
    const previewHash = createHash('sha256').update(remapHashInput(serviceId, request, currentVersion, target, items)).digest('hex');
    const counts = {
      items: items.length,
      actionable: items.filter((i) => i.eligibility === 'actionable').length,
      alreadyAtTarget: items.filter((i) => i.eligibility === 'already_at_target').length,
      ineligible: items.filter((i) => i.eligibility === 'ineligible').length,
    };
    answer = {
      dryRun, serviceId, address: request.addressText, action: request.action, currentVersion, previewHash,
      items, counts, applyRequiresLoginSession: true,
    };
    if (dryRun) {
      await client.query('ROLLBACK');
    } else {
      if (previewHash !== request.expectedPreviewHash) {
        // Nothing is written: the transaction is rolled back and the new hash returned.
        await client.query('ROLLBACK');
        client.release();
        return { refused: 'REMAP_PREVIEW_STALE', previewHash };
      }
      const key = req.headers['idempotency-key'];
      const keyText = Array.isArray(key) ? key[0] : key;
      await auditService.record({
        action: REMAP_AUDIT_ACTION,
        actor: auditActorFromRequest(req),
        resourceType: 'service',
        resourceId: serviceId,
        metadata: {
          batchId,
          address: request.addressText,
          action: request.action,
          target,
          currentVersion,
          itemCount: counts.actionable,
          items: items.filter((i) => i.eligibility === 'actionable').map((i) => ({ kind: i.holder.kind, id: i.holder.id, role: i.holder.role, ...(i.holder.version !== undefined ? { version: i.holder.version, taskKey: i.holder.taskKey } : {}) })),
          previewHash,
          idempotencyKeyHash: keyText ? createHash('sha256').update(String(keyText)).digest('hex') : null,
        },
      }, client as any);
      await client.query('COMMIT');
      answer.batchId = batchId;
    }
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* the connection is released below */ }
    client.release();
    throw err;
  }
  client.release();
  if (!dryRun) {
    await runInRemapBatch(batchId, async () => {
      for (const effect of effects) {
        try { await effect(); } catch { /* a post-commit notifier never turns a committed remap into a failure */ }
      }
    });
  }
  return answer;
}

async function filterCandidates(client: PoolClient, candidates: RemapCandidate[], request: RemapRequest): Promise<RemapCandidate[]> {
  const f = request.filters;
  let out = candidates;
  if (f.holderKinds) out = out.filter((c) => f.holderKinds!.includes(c.holder.kind));
  if (request.items) {
    const wanted = new Set(request.items);
    out = out.filter((c) => wanted.has(c.itemKey));
  }
  const taskIds = [...new Set(out.filter((c) => c.holder.kind === 'task').map((c) => c.holder.id))];
  const tasks = new Map<string, { status: string; phaseId: string | null; projectId: string | null }>();
  if (taskIds.length > 0 && (f.projectId || f.phaseId || f.statuses)) {
    const rows = (await client.query(
      'SELECT id::text AS id, status, phase_id::text AS phase_id, project_id::text AS project_id FROM tasks WHERE id = ANY($1::uuid[])',
      [taskIds],
    )).rows;
    for (const r of rows) tasks.set(String(r.id).toLowerCase(), { status: String(r.status), phaseId: r.phase_id ?? null, projectId: r.project_id ?? null });
  }
  if (f.statuses) out = out.filter((c) => c.holder.kind !== 'task' || f.statuses!.includes(tasks.get(c.holder.id)?.status ?? ''));
  if (f.projectId) {
    out = out.filter((c) => (c.holder.kind === 'task' ? tasks.get(c.holder.id)?.projectId === f.projectId
      : c.holder.kind === 'blueprintDraft' ? false : String(c.holder.projectId ?? '').toLowerCase() === f.projectId));
  }
  if (f.phaseId) {
    out = out.filter((c) => (c.holder.kind === 'task' ? tasks.get(c.holder.id)?.phaseId === f.phaseId
      : c.holder.kind === 'phaseDefault' ? c.holder.id === f.phaseId : false));
  }
  return out;
}

/** The handler of POST /services/:id/drift/remap (the services router resolved and admitted the Connector). */
export async function answerDriftRemap(req: AuthRequest, res: Response, serviceId: string): Promise<void> {
  const unknownQuery = Object.keys(req.query ?? {}).find((k) => k !== 'dryRun');
  if (unknownQuery) { sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown query parameter '${unknownQuery}' (use dryRun)`); return; }
  const rawDry = req.query.dryRun;
  if (rawDry !== undefined && rawDry !== 'true' && rawDry !== 'false') { sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'dryRun must be true or false', 'dryRun'); return; }
  const dryRun = rawDry === 'true';
  const parsed = parseRemapBody(req.body);
  if ('status' in parsed) { sendApiError(res, parsed.status, parsed.code, parsed.message, parsed.field); return; }
  if (!dryRun) {
    // Design 6.3: the apply is a person's act - a login session or CLI session, never a bearer.
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Applying a bulk remap needs a login session (the dashboard or `relayhall login`); a credential may only preview it');
      return;
    }
    const key = req.headers['idempotency-key'];
    if (typeof (Array.isArray(key) ? key[0] : key) !== 'string' || String(Array.isArray(key) ? key[0] : key).length === 0) {
      sendApiError(res, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Applying a bulk remap needs an Idempotency-Key header');
      return;
    }
    if (!parsed.expectedPreviewHash) {
      sendApiError(res, 400, 'REMAP_PREVIEW_HASH_REQUIRED', 'Applying a bulk remap needs expectedPreviewHash from its dry run', 'expectedPreviewHash');
      return;
    }
  } else if (parsed.expectedPreviewHash) {
    sendApiError(res, 400, 'REMAP_PREVIEW_HASH_UNEXPECTED', 'A dry run takes no expectedPreviewHash', 'expectedPreviewHash');
    return;
  }
  try {
    const answer = await runDriftRemap(req, serviceId, parsed, dryRun);
    if ('refused' in answer) {
      if (answer.refused === 'REMAP_PREVIEW_STALE') {
        sendApiError(res, 409, 'REMAP_PREVIEW_STALE', 'The affected assignments changed since the preview; nothing was written. Preview again.', undefined, { previewHash: answer.previewHash });
      } else {
        sendApiError(res, 422, 'REMAP_TOO_MANY_ITEMS', `A remap writes at most ${REMAP_MAX_ITEMS} items; narrow it with filters or items`, undefined, { count: answer.count, max: REMAP_MAX_ITEMS });
      }
      return;
    }
    res.json({ success: true, ...answer });
  } catch (err) {
    const e = err as { code?: string } | null;
    if (e && e.code === 'REMAP_TARGET_INVALID') {
      sendApiError(res, 422, 'REMAP_TARGET_INVALID', 'A unit input is remapped only to a choice the current descriptor declares', 'target.value');
      return;
    }
    throw err;
  }
}
