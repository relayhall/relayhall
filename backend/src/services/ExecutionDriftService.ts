/**
 * ExecutionDriftService — Connector option lifecycle, slice OL-2 (card e8abb985,
 * design v0.2 §2.3, §4.1, §4.2, §4.5).
 *
 * "Needs adjustment" is computed on read from the live role rows and the
 * holder Connectors' immutable descriptor versions; nothing is stored. This
 * module is the ONE place that:
 *   - classifies a Task's roles (`driftedRolesForTask`, pure classes in utils/optionDrift.ts);
 *   - holds automatic runs: `assertNoRoleNeedsAdjustment` (409 ROLE_NEEDS_ADJUSTMENT at
 *     arm, re-arm, claim, ready-claim, Agent mint and native execution) and
 *     `suppressWakeIfNeedsAdjustment` (wakes); a Task born armed is created parked
 *     (`parkIfBornArmedNeedsAdjustment`). It is called BESIDE every existing
 *     "selection invalid" check (census: optionDriftRunPathCensus.test.ts);
 *   - writes the reserved timeline entry `task.execution_needs_adjustment` and the
 *     owner notice, once per (Task, role, class, current version);
 *   - projects the read fields per reader (`readTaskNeedsAdjustment`, concealment C2).
 *
 * It never refuses or blocks a WRITE, never clears or rewrites a held value and
 * never stops a run already started (the lease heartbeat is not gated, §11 Q8).
 * A role held by a Person, and a worker with no Connector ("Anyone"), never drift.
 *
 * Concealment (C2): descriptor detail (items, addresses, held values, legacy
 * labels, retirement versions and dates, serviceId) goes only to a reader who
 * can read the Connector (`canReadConnectorService`); anyone else sees the role,
 * `blocksAutoRun` and the class names. Unit input values (C3) never leave the
 * row: an item carries a held value only when the descriptor declares it, and
 * the timeline entry, notice and audit carry role, classes and version only.
 */
import { Pool } from 'pg';
import type { AuthorizationActor } from './AuthorizationService';
import { auditService, type AuditActor } from './AuditService';
import { canReadConnectorService, type Queryable } from './ConnectorSelectabilityService';
import { feedEventService } from './FeedEventService';
import { readExecutionChoicesEnforced, type ExecutionOptionWarning } from '../utils/executionOptionsPolicy';
import { RequestFaultError } from '../utils/httpErrors';
import {
  classifyRoleDrift,
  driftBlocksAutoRun,
  type DriftClass,
  type DriftHeld,
  type DriftItem,
  type DriftRole,
  type DriftVersionRow,
} from '../utils/optionDrift';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

export const EXECUTION_NEEDS_ADJUSTMENT_EVENT_TYPE = 'task.execution_needs_adjustment' as const;
export const ROLE_NEEDS_ADJUSTMENT_CODE = 'ROLE_NEEDS_ADJUSTMENT' as const;

export interface DriftedRole {
  role: DriftRole;
  serviceId: string;
  classes: DriftClass[];
  items: DriftItem[];
  pinnedVersion: number | null;
  currentVersion: number;
  blocksAutoRun: boolean;
}

/** The read projection of one role (C2: `items`/`serviceId`/versions only for a reader of the Connector). */
export interface RoleNeedsAdjustment {
  blocksAutoRun: boolean;
  classes: DriftClass[];
  serviceId?: string;
  currentVersion?: number;
  pinnedVersion?: number | null;
  items?: Array<Omit<DriftItem, 'class'> & { class: DriftClass; effective: string }>;
}

export class RoleNeedsAdjustmentError extends RequestFaultError {
  readonly details: Record<string, unknown>;
  constructor(public readonly role: DriftRole, details: Record<string, unknown>) {
    super(
      409,
      ROLE_NEEDS_ADJUSTMENT_CODE,
      `The ${role} role needs adjustment: a Connector choice it holds is no longer offered. Automatic runs are held until a person adjusts it.`,
    );
    this.name = 'RoleNeedsAdjustmentError';
    this.details = details;
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function int(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const ROLES: readonly DriftRole[] = ['implementer', 'shepherd', 'verifier'];

interface RoleHolder {
  role: DriftRole;
  serviceId: string;
  pinnedVersion: number | null;
  held: DriftHeld;
}

/** The Connector holders of one Task's roles, from its row and its profile rows (shared by the point and list reads). */
function holdersFromRows(t: any, profiles: Map<string, any>, roles: readonly DriftRole[]): RoleHolder[] {
  const out: RoleHolder[] = [];
  for (const role of roles) {
    const p = profiles.get(role);
    if (role === 'implementer') {
      const sid = text(p?.service_id) ?? text(t.execution_service_id);
      if (!sid) continue; // "Anyone": the board catalog, never drifts
      const pinnedVersion = text(p?.service_id) ? int(p?.descriptor_version) : int(t.execution_descriptor_version);
      const ep = record(t.execution_profile);
      out.push({
        role,
        serviceId: sid,
        pinnedVersion,
        held: p
          ? {
            unitRef: text(p.unit_ref), options: record(p.options), parameters: record(p.parameters),
            unitInputs: record(p.unit_inputs), model: text(p.model), effort: text(p.effort),
            effortEstimated: t.thinking_auto_estimated === true,
          }
          : {
            unitRef: text(ep.unitRef), options: record(ep.options), parameters: record(ep.parameters),
            unitInputs: record(ep.unitInputs), model: text(t.task_model), effort: text(t.task_effort),
            effortEstimated: t.thinking_auto_estimated === true,
          },
      });
      continue;
    }
    // Shepherd / Verifier: a Person holder's values are greyed and unused (v3.8 §5.3).
    if ((role === 'shepherd' ? t.shepherd_kind : t.verifier_kind) === 'human') continue;
    if (!p) continue; // nothing held, nothing sent
    const holderSid = text(role === 'shepherd' ? t.shepherd_service_id : t.verifier_service_id);
    const ownSid = text(p.service_id);
    const sid = ownSid ?? holderSid;
    if (!sid) continue;
    out.push({
      role,
      serviceId: sid,
      // C1: a profile with no Connector of its own has no pin; the catalog stands in.
      pinnedVersion: ownSid ? int(p.descriptor_version) : null,
      held: {
        unitRef: text(p.unit_ref), options: record(p.options), parameters: record(p.parameters),
        unitInputs: record(p.unit_inputs), model: text(p.model), effort: text(p.effort),
      },
    });
  }
  return out;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function substitutedText(value: string): boolean {
  return /\{\{|\}\}/.test(value);
}

/** The Blueprint builder's field keys for one role entry (TaskForm, mode "blueprint"). */
interface BlueprintRoleFields {
  service: string;
  unitRef: string;
  model: string;
  effort: string;
  optionPrefix: string;
  paramPrefix: string;
  unitInputPrefix: string;
}

const BLUEPRINT_WORKER_FIELDS: BlueprintRoleFields = {
  service: 'defaults.executionProfile.service',
  unitRef: 'defaults.executionProfile.unitRef',
  model: 'defaults.model',
  effort: 'thinking',
  optionPrefix: 'defaults.executionProfile.options',
  paramPrefix: 'defaults.executionProfile.parameters',
  unitInputPrefix: 'defaults.executionProfile.unitInputs',
};

function blueprintRoleFields(role: 'shepherd' | 'verifier'): BlueprintRoleFields {
  return {
    service: `roleProfiles.${role}.service`,
    unitRef: `roleProfiles.${role}.unitRef`,
    model: `roleProfiles.${role}.model`,
    effort: `roleProfiles.${role}.effort`,
    optionPrefix: `roleProfiles.${role}.executionProfile.options`,
    paramPrefix: `roleProfiles.${role}.executionProfile.parameters`,
    unitInputPrefix: `roleProfiles.${role}.executionProfile.unitInputs`,
  };
}

/** The builder field an item belongs under; anything without its own field sits under the Connector. */
function blueprintFieldFor(f: BlueprintRoleFields, address: string, cls: DriftClass): string {
  if (address.startsWith('model=')) return f.model;
  if (address.startsWith('effort=')) return f.effort;
  if (cls === 'REQUIRED_MISSING') return f.service;
  // A declared value may follow '=' and contain dots; unit refs may contain dots, keys never do.
  const bare = address.split('=')[0];
  if (bare.startsWith('unit:')) return f.unitRef;
  const unitInput = /^unitInput:.+\.([^.]+)$/.exec(bare);
  if (unitInput) return `${f.unitInputPrefix}.${unitInput[1]}`;
  const param = /^param:(.+)\.([^.]+)$/.exec(bare);
  if (param) return `${f.paramPrefix}.${param[1]}.${param[2]}`;
  const option = /^option:(.+)$/.exec(bare);
  if (option) return `${f.optionPrefix}.${option[1]}`;
  return f.service;
}

/** One judged role entry of a Blueprint draft (design §2.3; C2 by resolution, C3: no held value). */
export interface BlueprintDraftNeedsAdjustment {
  taskKey: string;
  role: DriftRole;
  /** The builder field of the entry's Connector. */
  field: string;
  /** The Connector reference itself is a {{…}} substitution: judged at setup, not now (substituted choice values on a concrete Connector are skipped by the classifier while concrete choices on that role stay judged). */
  checkedAtSetup: boolean;
  classes: DriftClass[];
  /** What the same values would do on a Task (NEVER_OFFERED counted as with the switch OFF). */
  blocksAutoRun: boolean;
  serviceId?: string;
  connectorName?: string;
  currentVersion?: number;
  items?: Array<Omit<DriftItem, 'heldValue'> & { field: string }>;
}

// Only a pool's committed, immutable version bodies are reusable (§2.1).
// A transaction can observe a version that rolls back and is then reused.
const bodyCaches = new WeakMap<Pool, Map<string, ServiceDescriptor>>();
const BODY_CACHE_LIMIT = 1024;

/** Maximum distinct concrete Connector references judged per Blueprint draft/review document. */
export const BLUEPRINT_CONNECTOR_REF_CAP = 100;

export interface BlueprintDocumentJudgment {
  marks: BlueprintDraftNeedsAdjustment[];
  truncated: boolean;
  evaluatedRefCount: number;
  totalRefCount: number;
  cap: number;
}

export class ExecutionDriftService {
  /** The holders of a Task's roles that run on a Connector (design §2.3). */
  private async holders(q: Queryable, taskId: string, roles: readonly DriftRole[]): Promise<RoleHolder[]> {
    const taskRes = await q.query(
      `SELECT t.execution_service_id::text AS execution_service_id,
              t.execution_descriptor_version,
              t.model AS task_model, t.thinking_budget AS task_effort,
              t.thinking_auto_estimated, t.execution_profile,
              sp.kind AS shepherd_kind, ss.id::text AS shepherd_service_id,
              vp.kind AS verifier_kind, vs.id::text AS verifier_service_id
         FROM tasks t
         LEFT JOIN principals sp ON sp.id = t.shepherd_principal_id
         LEFT JOIN services ss ON ss.principal_id = t.shepherd_principal_id AND ss.kind = 'connector'
         LEFT JOIN principals vp ON vp.id = t.verifier_principal_id
         LEFT JOIN services vs ON vs.principal_id = t.verifier_principal_id AND vs.kind = 'connector'
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const t = taskRes?.rows?.[0];
    if (!t) return [];
    const profRes = await q.query(
      `SELECT role, service_id::text AS service_id, descriptor_version, unit_ref, options, parameters,
              unit_inputs, model, effort
         FROM task_role_profiles
        WHERE task_id = $1::uuid`,
      [taskId],
    );
    const profiles = new Map<string, any>();
    for (const row of profRes?.rows ?? []) if (row && typeof row.role === 'string') profiles.set(row.role, row);
    return holdersFromRows(t, profiles, roles);
  }

  private async versionsFor(q: Queryable, serviceIds: string[]): Promise<Map<string, { current: number | null; rows: DriftVersionRow[] }>> {
    const out = new Map<string, { current: number | null; rows: DriftVersionRow[] }>();
    if (serviceIds.length === 0) return out;
    const meta = await q.query(
      `SELECT s.id::text AS service_id, s.current_descriptor_version,
              v.version, v.created_at, v.retired_at
         FROM services s
         JOIN service_descriptor_versions v ON v.service_id = s.id
        WHERE s.id = ANY($1::uuid[])
        ORDER BY s.id, v.version`,
      [serviceIds],
    );
    let cache: Map<string, ServiceDescriptor> | undefined;
    if (q instanceof Pool) {
      cache = bodyCaches.get(q);
      if (!cache) {
        cache = new Map();
        bodyCaches.set(q, cache);
      }
    }
    // Snapshot every hit before fetching misses. Eviction (even by another
    // read while we await SQL) must never discard part of this judgment.
    const local = new Map<string, ServiceDescriptor>();
    const missing = new Map<string, { sid: string; version: number }>();
    for (const r of meta?.rows ?? []) {
      const sid = text(r?.service_id);
      const version = int(r?.version);
      if (!sid || version === null) continue;
      const entry = out.get(sid) ?? { current: int(r.current_descriptor_version), rows: [] };
      entry.rows.push({
        version,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
        retiredAt: r.retired_at ? new Date(r.retired_at).toISOString() : null,
        descriptor: null,
      });
      out.set(sid, entry);
      const key = `${sid}:${version}`;
      const hit = cache?.get(key);
      if (hit) local.set(key, hit);
      else missing.set(key, { sid, version });
    }
    if (missing.size > 0) {
      const wanted = [...missing.values()];
      const bodies = await q.query(
        `SELECT service_id::text AS service_id, version, descriptor
           FROM service_descriptor_versions
          WHERE (service_id, version) IN (SELECT * FROM unnest($1::uuid[], $2::integer[]))`,
        [wanted.map((m) => m.sid), wanted.map((m) => m.version)],
      );
      for (const b of bodies?.rows ?? []) {
        const sid = text(b?.service_id);
        const version = int(b?.version);
        if (!sid || version === null || !b.descriptor) continue;
        const key = `${sid}:${version}`;
        if (!missing.delete(key)) continue;
        const descriptor = b.descriptor as ServiceDescriptor;
        local.set(key, descriptor);
        if (!cache || cache.has(key)) continue;
        if (cache.size >= BODY_CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, descriptor);
      }
    }
    // A missing row stays absent. Never substitute a later shared cache fill.
    for (const [sid, entry] of out) {
      for (const row of entry.rows) row.descriptor = local.get(`${sid}:${row.version}`) ?? null;
    }
    return out;
  }

  /**
   * Every role of `roles` on this Task that drifted (any class). `blocksAutoRun`
   * applies the owner's switch to NEVER_OFFERED (read in the caller's transaction).
   */
  async driftedRolesForTask(q: Queryable, taskId: string, roles: readonly DriftRole[] = ROLES): Promise<DriftedRole[]> {
    const holders = await this.holders(q, taskId, roles);
    if (holders.length === 0) return [];
    const versions = await this.versionsFor(q, [...new Set(holders.map((h) => h.serviceId))]);
    return this.classifyHolders(q, holders, versions);
  }

  /** Classify holders against their Connectors' versions; NEVER_OFFERED blocks only with the switch ON. */
  private async classifyHolders(
    q: Queryable,
    holders: readonly RoleHolder[],
    versions: Map<string, { current: number | null; rows: DriftVersionRow[] }>,
    // An adjustment poll already observed this setting for its revision key.
    enforced: boolean | null = null,
  ): Promise<DriftedRole[]> {
    const out: DriftedRole[] = [];
    for (const h of holders) {
      const v = versions.get(h.serviceId);
      if (!v || v.current === null) continue;
      if (!v.rows.some((r) => r.version === v.current && r.descriptor)) continue;
      const drift = classifyRoleDrift({
        role: h.role,
        held: h.held,
        pinnedVersion: h.pinnedVersion,
        currentVersion: v.current,
        versions: v.rows,
      });
      if (drift.classes.length === 0) continue;
      if (drift.classes.includes('NEVER_OFFERED') && enforced === null) enforced = await readExecutionChoicesEnforced(q);
      out.push({
        role: h.role,
        serviceId: h.serviceId,
        classes: drift.classes,
        items: drift.items,
        pinnedVersion: drift.pinnedVersion,
        currentVersion: drift.currentVersion,
        blocksAutoRun: driftBlocksAutoRun(drift.classes, enforced === true),
      });
    }
    return out;
  }

  /**
   * Card e8abb985 OL-2c (design §4.4 board badge, §4.2 C2): the Task-level
   * flag for MANY Tasks at once, for list and board items. It answers ONLY
   * whether a role's drift holds automatic runs - the same boolean as the
   * point read's `executionNeedsAdjustment` - and carries no role, class,
   * address, label, version or serviceId, so it needs no per-reader filter.
   * The caller passes ids it has already admitted (no existence is decided
   * here). Three statements serve the whole page: Tasks, profiles, versions.
   */
  async executionNeedsAdjustmentForTasks(q: Queryable, taskIds: readonly string[]): Promise<Set<string>> {
    const flagged = new Set<string>();
    for (const [taskId, drifted] of await this.driftedRolesForTasks(q, taskIds)) {
      if (drifted.some((d) => d.blocksAutoRun)) flagged.add(taskId);
    }
    return flagged;
  }

  /**
   * Card e8abb985 OL-3: every drifted role (any class) of MANY Tasks at once,
   * keyed by lower-case Task id; a Task with no drifted role is absent. The
   * list flag above and the "Affected assignments" queue share it. The caller
   * passes ids it has already admitted (no existence or read is decided here).
   */
  async driftedRolesForTasks(q: Queryable, taskIds: readonly string[], enforced?: boolean): Promise<Map<string, DriftedRole[]>> {
    const ids = [...new Set(taskIds.map((id) => String(id).toLowerCase()).filter((id) => UUID_SHAPE.test(id)))];
    const drifted = new Map<string, DriftedRole[]>();
    if (ids.length === 0) return drifted;
    const taskRes = await q.query(
      `SELECT t.id::text AS task_id,
              t.execution_service_id::text AS execution_service_id,
              t.execution_descriptor_version,
              t.model AS task_model, t.thinking_budget AS task_effort,
              t.thinking_auto_estimated, t.execution_profile,
              sp.kind AS shepherd_kind, ss.id::text AS shepherd_service_id,
              vp.kind AS verifier_kind, vs.id::text AS verifier_service_id
         FROM tasks t
         LEFT JOIN principals sp ON sp.id = t.shepherd_principal_id
         LEFT JOIN services ss ON ss.principal_id = t.shepherd_principal_id AND ss.kind = 'connector'
         LEFT JOIN principals vp ON vp.id = t.verifier_principal_id
         LEFT JOIN services vs ON vs.principal_id = t.verifier_principal_id AND vs.kind = 'connector'
        WHERE t.id = ANY($1::uuid[])`,
      [ids],
    );
    const profRes = await q.query(
      `SELECT task_id::text AS task_id, role, service_id::text AS service_id, descriptor_version, unit_ref,
              options, parameters, unit_inputs, model, effort
         FROM task_role_profiles
        WHERE task_id = ANY($1::uuid[])`,
      [ids],
    );
    const profilesByTask = new Map<string, Map<string, any>>();
    for (const row of profRes?.rows ?? []) {
      if (!row || typeof row.role !== 'string' || typeof row.task_id !== 'string') continue;
      const key = row.task_id.toLowerCase();
      const m = profilesByTask.get(key) ?? new Map<string, any>();
      m.set(row.role, row);
      profilesByTask.set(key, m);
    }
    const holdersByTask = new Map<string, RoleHolder[]>();
    for (const t of taskRes?.rows ?? []) {
      if (!t || typeof t.task_id !== 'string') continue;
      const key = t.task_id.toLowerCase();
      const hs = holdersFromRows(t, profilesByTask.get(key) ?? new Map(), ROLES);
      if (hs.length > 0) holdersByTask.set(key, hs);
    }
    if (holdersByTask.size === 0) return drifted;
    const versions = await this.versionsFor(q, [...new Set([...holdersByTask.values()].flat().map((h) => h.serviceId))]);
    for (const [taskId, hs] of holdersByTask) {
      const roles = await this.classifyHolders(q, hs, versions, enforced);
      if (roles.length > 0) drifted.set(taskId, roles);
    }
    return drifted;
  }

  /**
   * Card e8abb985 OL-2c (design §2.3 holders, §4.4 defaults panel): the
   * drift of a Project's or Phase's default Shepherd/Verifier profiles,
   * per reader (C2: detail only for a reader of the Connector). A default
   * pinned to a Connector is judged against its pin; one with no Connector of
   * its own is judged against the scope's effective default holder (a
   * Phase's own, else its Project's) through the catalog (C1). A default
   * held by a Person never drifts.
   */
  async readScopeDefaultsNeedsAdjustment(
    q: Queryable,
    scopeType: 'project' | 'phase',
    scopeId: string,
    viewer: AuthorizationActor | null,
  ): Promise<Partial<Record<'shepherd' | 'verifier', RoleNeedsAdjustment>>> {
    const drifted = await this.driftedScopeDefaults(q, scopeType, scopeId);
    const out: Partial<Record<'shepherd' | 'verifier', RoleNeedsAdjustment>> = {};
    for (const d of drifted) {
      out[d.role as 'shepherd' | 'verifier'] = await this.projectFor(q, d, viewer);
    }
    return out;
  }

  /**
   * Card e8abb985 OL-3: the drifted default Shepherd/Verifier profiles of one
   * Project or Phase, unprojected (the defaults read above projects them per
   * reader; the "Affected assignments" queue groups them). The caller decides
   * who may see the scope.
   */
  async driftedScopeDefaults(q: Queryable, scopeType: 'project' | 'phase', scopeId: string, enforced?: boolean): Promise<DriftedRole[]> {
    const rowsRes = await q.query(
      `SELECT role, service_id::text AS service_id, descriptor_version, unit_ref, options, parameters,
              unit_inputs, model, effort
         FROM scope_default_role_profiles
        WHERE scope_type = $1 AND scope_id = $2::uuid AND role IN ('implementer', 'shepherd', 'verifier')`,
      [scopeType, scopeId],
    );
    const rows = (rowsRes?.rows ?? []).filter((r: any) => r && (r.role === 'implementer' || r.role === 'shepherd' || r.role === 'verifier'));
    if (rows.length === 0) return [];
    const holderRes = await q.query(
      scopeType === 'project'
        ? `SELECT wp.kind AS worker_kind, ws.id::text AS worker_service_id,
                  sp.kind AS shepherd_kind, ss.id::text AS shepherd_service_id,
                  vp.kind AS verifier_kind, vs.id::text AS verifier_service_id
             FROM projects p
             LEFT JOIN principals wp ON wp.id = p.default_worker_principal_id
             LEFT JOIN services ws ON ws.principal_id = p.default_worker_principal_id AND ws.kind = 'connector'
             LEFT JOIN principals sp ON sp.id = p.default_shepherd_principal_id
             LEFT JOIN services ss ON ss.principal_id = p.default_shepherd_principal_id AND ss.kind = 'connector'
             LEFT JOIN principals vp ON vp.id = p.default_verifier_principal_id
             LEFT JOIN services vs ON vs.principal_id = p.default_verifier_principal_id AND vs.kind = 'connector'
            WHERE p.id = $1::uuid`
        : `SELECT wp.kind AS worker_kind, ws.id::text AS worker_service_id,
                  sp.kind AS shepherd_kind, ss.id::text AS shepherd_service_id,
                  vp.kind AS verifier_kind, vs.id::text AS verifier_service_id
             FROM phases ph
             JOIN projects p ON p.id = ph.project_id
             LEFT JOIN principals wp ON wp.id = COALESCE(ph.default_worker_principal_id, p.default_worker_principal_id)
             LEFT JOIN services ws ON ws.principal_id = COALESCE(ph.default_worker_principal_id, p.default_worker_principal_id) AND ws.kind = 'connector'
             LEFT JOIN principals sp ON sp.id = COALESCE(ph.default_shepherd_principal_id, p.default_shepherd_principal_id)
             LEFT JOIN services ss ON ss.principal_id = COALESCE(ph.default_shepherd_principal_id, p.default_shepherd_principal_id) AND ss.kind = 'connector'
             LEFT JOIN principals vp ON vp.id = COALESCE(ph.default_verifier_principal_id, p.default_verifier_principal_id)
             LEFT JOIN services vs ON vs.principal_id = COALESCE(ph.default_verifier_principal_id, p.default_verifier_principal_id) AND vs.kind = 'connector'
            WHERE ph.id = $1::uuid`,
      [scopeId],
    );
    const h = holderRes?.rows?.[0] ?? {};
    const holders: RoleHolder[] = [];
    for (const p of rows) {
      const role = p.role as 'implementer' | 'shepherd' | 'verifier';
      const holderKind = role === 'implementer' ? h.worker_kind : (role === 'shepherd' ? h.shepherd_kind : h.verifier_kind);
      if (holderKind === 'human' || holderKind === 'group') continue;
      const ownSid = text(p.service_id);
      const fallbackSid = role === 'implementer' ? h.worker_service_id : (role === 'shepherd' ? h.shepherd_service_id : h.verifier_service_id);
      const sid = ownSid ?? text(fallbackSid);
      if (!sid) continue;
      holders.push({
        role,
        serviceId: sid,
        pinnedVersion: ownSid ? int(p.descriptor_version) : null,
        held: {
          unitRef: text(p.unit_ref), options: record(p.options), parameters: record(p.parameters),
          unitInputs: record(p.unit_inputs), model: text(p.model), effort: text(p.effort),
        },
      });
    }
    if (holders.length === 0) return [];
    const versions = await this.versionsFor(q, [...new Set(holders.map((x) => x.serviceId))]);
    return this.classifyHolders(q, holders, versions, enforced);
  }

  /**
   * Card e8abb985 OL-2c (design §2.3: "a Blueprint version in draft or
   * review"; OL-1/OL-2 leftover): judge a Blueprint draft document's role
   * entries against each named Connector's CURRENT version. A Blueprint
   * carries no pin, so every finding means "not in the current version"
   * (CHOICE_WITHDRAWN / UNIT_WITHDRAWN when an earlier version declared it,
   * NEVER_OFFERED when none did, CHOICE_UNAVAILABLE / REQUIRED_MISSING as for
   * any holder). A role whose Connector reference carries {{…}} substitution
   * produces one `checkedAtSetup: true` entry (the Connector is only known at
   * setup). On a concrete Connector (`checkedAtSetup: false`), substituted
   * choice values (`{{…}}`) are skipped by the option-drift classifier while
   * concrete choices on that role are still judged. A Connector this reader
   * cannot read is neither resolved nor judged, so the answer says nothing
   * about it - not even that it exists (C2). No held value is returned (C3).
   */
  async judgeBlueprintDocument(
    q: Queryable,
    document: unknown,
    viewer: AuthorizationActor | null,
  ): Promise<BlueprintDraftNeedsAdjustment[]> {
    return (await this.judgeBlueprintDocumentWithMeta(q, document, viewer)).marks;
  }

  /**
   * Like `judgeBlueprintDocument`, also reporting when distinct concrete
   * Connector references exceed `BLUEPRINT_CONNECTOR_REF_CAP` (`100`) instead of
   * silently dropping trailing references without notice.
   */
  async judgeBlueprintDocumentWithMeta(
    q: Queryable,
    document: unknown,
    viewer: AuthorizationActor | null,
  ): Promise<BlueprintDocumentJudgment> {
    const doc = record(document);
    const tasks = Array.isArray(doc.tasks) ? doc.tasks : [];
    const entries: Array<{ taskKey: string; role: DriftRole; ref: string | null; checkedAtSetup: boolean; held: DriftHeld; fields: BlueprintRoleFields }> = [];
    for (const raw of tasks) {
      const t = record(raw);
      const taskKey = text(t.key);
      if (!taskKey) continue;
      const defaults = record(t.defaults);
      const ep = record(defaults.executionProfile);
      const workerRef = text(ep.service);
      if (workerRef) {
        const effort = text(defaults.effort) ?? text(t.thinking);
        entries.push({
          taskKey, role: 'implementer', ref: workerRef, checkedAtSetup: substitutedText(workerRef),
          held: { unitRef: text(ep.unitRef), options: record(ep.options), parameters: record(ep.parameters), unitInputs: record(ep.unitInputs), model: text(defaults.model), effort },
          fields: BLUEPRINT_WORKER_FIELDS,
        });
      }
      const rps = record(t.roleProfiles);
      for (const role of ['shepherd', 'verifier'] as const) {
        const rp = record(rps[role]);
        if (Object.keys(rp).length === 0) continue;
        const rpEp = record(rp.executionProfile);
        const ref = text(rp.service) ?? text(rpEp.service);
        if (!ref) continue;
        entries.push({
          taskKey, role, ref, checkedAtSetup: substitutedText(ref),
          held: {
            unitRef: text(rp.unitRef) ?? text(rpEp.unitRef),
            options: record(rpEp.options), parameters: record(rpEp.parameters),
            unitInputs: Object.keys(record(rp.unitInputs)).length > 0 ? record(rp.unitInputs) : record(rpEp.unitInputs),
            model: text(rp.model), effort: text(rp.effort),
          },
          fields: blueprintRoleFields(role),
        });
      }
    }
    if (entries.length === 0) {
      return { marks: [], truncated: false, evaluatedRefCount: 0, totalRefCount: 0, cap: BLUEPRINT_CONNECTOR_REF_CAP };
    }
    // Resolve each named Connector the way setup does (id or slug, published, a connector), then keep
    // only those this reader may read: an unreadable one is answered as if it were not there.
    const allRefs = [...new Set(entries.filter((e) => !e.checkedAtSetup && e.ref).map((e) => e.ref as string))];
    const truncated = allRefs.length > BLUEPRINT_CONNECTOR_REF_CAP;
    const refs = allRefs.slice(0, BLUEPRINT_CONNECTOR_REF_CAP);
    const serviceByRef = new Map<string, { id: string; name: string }>();
    if (refs.length > 0) {
      const found = await q.query(
        `SELECT id::text AS id, slug, name
           FROM services
          WHERE kind = 'connector' AND status = 'published' AND (id::text = ANY($1::text[]) OR slug = ANY($1::text[]))`,
        [refs],
      );
      for (const row of found?.rows ?? []) {
        const id = text(row?.id);
        if (!id || !viewer || !(await canReadConnectorService(q, viewer, id))) continue;
        for (const ref of refs) {
          if (ref === id || ref === row.slug) serviceByRef.set(ref, { id, name: text(row.name) ?? text(row.slug) ?? id });
        }
      }
    }
    const versions = await this.versionsFor(q, [...new Set([...serviceByRef.values()].map((x) => x.id))]);
    const out: BlueprintDraftNeedsAdjustment[] = [];
    for (const e of entries) {
      if (e.checkedAtSetup) {
        out.push({ taskKey: e.taskKey, role: e.role, field: e.fields.service, checkedAtSetup: true, classes: [], blocksAutoRun: false });
        continue;
      }
      const svc = e.ref ? serviceByRef.get(e.ref) : undefined;
      if (!svc) continue;
      const v = versions.get(svc.id);
      if (!v || v.current === null || !v.rows.some((r) => r.version === v.current && r.descriptor)) continue;
      const drift = classifyRoleDrift({ role: e.role, held: e.held, pinnedVersion: null, currentVersion: v.current, versions: v.rows });
      if (drift.classes.length === 0) continue;
      out.push({
        taskKey: e.taskKey,
        role: e.role,
        field: e.fields.service,
        checkedAtSetup: false,
        classes: drift.classes,
        blocksAutoRun: driftBlocksAutoRun(drift.classes, false),
        serviceId: svc.id,
        connectorName: svc.name,
        currentVersion: v.current,
        // C3: a Blueprint answer carries no held value at all.
        items: drift.items.map((item) => ({
          class: item.class,
          address: item.address,
          legacyLabel: item.legacyLabel,
          ...(item.retiredInVersion !== undefined ? { retiredInVersion: item.retiredInVersion, retiredAt: item.retiredAt ?? null } : {}),
          field: blueprintFieldFor(e.fields, item.address, item.class),
        })),
      });
    }
    return {
      marks: out,
      truncated,
      evaluatedRefCount: refs.length,
      totalRefCount: allRefs.length,
      cap: BLUEPRINT_CONNECTOR_REF_CAP,
    };
  }

  /** The read projection of one drifted role for this reader (C2). */
  private async projectFor(q: Queryable, d: DriftedRole, viewer: AuthorizationActor | null): Promise<RoleNeedsAdjustment> {
    const readable = viewer ? await canReadConnectorService(q, viewer, d.serviceId) : false;
    return readable
      ? {
        blocksAutoRun: d.blocksAutoRun,
        classes: d.classes,
        serviceId: d.serviceId,
        currentVersion: d.currentVersion,
        pinnedVersion: d.pinnedVersion,
        items: d.items.map(projectItem),
      }
      : { blocksAutoRun: d.blocksAutoRun, classes: d.classes };
  }

  /** The roles whose drift holds automatic runs. */
  async blockingRolesForTask(q: Queryable, taskId: string, roles: readonly DriftRole[]): Promise<DriftedRole[]> {
    return (await this.driftedRolesForTask(q, taskId, roles)).filter((r) => r.blocksAutoRun);
  }

  /** The 409 body: detail only for a reader of the Connector (C2, as CONNECTOR_SELECTION_INVALID). */
  async refusalFor(q: Queryable, drifted: DriftedRole, actor: AuthorizationActor | null): Promise<RoleNeedsAdjustmentError> {
    const readable = actor ? await canReadConnectorService(q, actor, drifted.serviceId) : false;
    const blocking: DriftClass[] = drifted.classes.filter((c) => c !== 'PIN_BEHIND' && c !== 'ESTIMATE_WITHDRAWN');
    return new RoleNeedsAdjustmentError(drifted.role, readable
      ? {
        role: drifted.role,
        classes: blocking,
        serviceId: drifted.serviceId,
        currentVersion: drifted.currentVersion,
        items: drifted.items.filter((i) => blocking.includes(i.class)).map(projectItem),
      }
      : { role: drifted.role, classes: blocking });
  }

  /**
   * Arm, re-arm, claim, ready-claim, Agent mint and native execution: refuse
   * with 409 ROLE_NEEDS_ADJUSTMENT when a checked role's drift holds runs.
   */
  async assertNoRoleNeedsAdjustment(
    q: Queryable,
    taskId: string,
    roles: readonly DriftRole[],
    actor: AuthorizationActor | null,
  ): Promise<void> {
    const blocking = await this.blockingRolesForTask(q, taskId, roles);
    if (blocking.length === 0) return;
    throw await this.refusalFor(q, blocking[0], actor);
  }

  /**
   * A Task born armed whose roles need adjustment is created PARKED (design §4.1
   * row 1; the create is never refused). Returns the warning to add to the
   * create receipt, or null when nothing drifted.
   */
  async parkIfBornArmedNeedsAdjustment(
    q: Queryable,
    taskId: string,
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
  ): Promise<ExecutionOptionWarning | null> {
    const blocking = await this.blockingRolesForTask(q, taskId, ROLES);
    if (blocking.length === 0) return null;
    await q.query(`UPDATE tasks SET auto_start = FALSE WHERE id = $1::uuid`, [taskId]);
    for (const d of blocking) await this.recordNeedsAdjustment(q, taskId, d, actor);
    return {
      code: ROLE_NEEDS_ADJUSTMENT_CODE,
      message: 'The Task was created parked: a Connector choice one of its roles holds is no longer offered. Adjust it, then arm the Task.',
      details: { roles: blocking.map((d) => d.role), autoStart: false },
    };
  }

  /** Before every wake: suppress it (true) when the woken role's drift holds runs, with one notice. */
  async suppressWakeIfNeedsAdjustment(
    q: Queryable,
    taskId: string,
    role: DriftRole,
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
  ): Promise<boolean> {
    const blocking = await this.blockingRolesForTask(q, taskId, [role]);
    if (blocking.length === 0) return false;
    await this.recordNeedsAdjustment(q, taskId, blocking[0], actor);
    return true;
  }

  /**
   * The server-written timeline entry (reserved type) and the owner notice,
   * once per (Task, role, class set, current version). Role, classes and the
   * version only: no descriptor detail, no held value (§4.1, C2, C3).
   */
  async recordNeedsAdjustment(
    q: Queryable,
    taskId: string,
    drifted: DriftedRole,
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
  ): Promise<void> {
    const classes: DriftClass[] = drifted.classes.filter((c) => c !== 'PIN_BEHIND' && c !== 'ESTIMATE_WITHDRAWN');
    const seen = await q.query(
      `SELECT 1 FROM task_stream_entries
        WHERE task_id = $1::uuid AND event_type = $2
          AND metadata->>'role' = $3 AND metadata->>'currentVersion' = $4 AND metadata->>'classKey' = $5
        LIMIT 1`,
      [taskId, EXECUTION_NEEDS_ADJUSTMENT_EVENT_TYPE, drifted.role, String(drifted.currentVersion), classes.join(',')],
    );
    if ((seen?.rows ?? []).length > 0) return;
    const taskRes = await q.query(
      `SELECT t.project_id::text AS project_id,
              COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS effective_owner_id,
              t.shepherd_principal_id::text AS shepherd_id
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const t = taskRes?.rows?.[0];
    const recipient = t?.shepherd_id ? String(t.shepherd_id) : (t?.effective_owner_id ? String(t.effective_owner_id) : null);
    const metadata = {
      role: drifted.role,
      classes,
      classKey: classes.join(','),
      currentVersion: String(drifted.currentVersion),
      blocksAutoRun: true,
      notifyPrincipalId: recipient,
    };
    await q.query(
      `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
       VALUES ($1::uuid, 'system', $2, $3, NULL, $4::jsonb, TRUE)`,
      [
        taskId,
        EXECUTION_NEEDS_ADJUSTMENT_EVENT_TYPE,
        `The ${drifted.role} role needs adjustment (${classes.join(', ')}). Automatic runs are held until a person adjusts it.`,
        JSON.stringify(metadata),
      ],
    );
    await auditService.record(
      {
        action: 'task.execution_needs_adjustment.notice',
        actor,
        resourceType: 'task',
        resourceId: taskId,
        metadata,
      },
      q as any,
    ).catch(() => undefined);
    await feedEventService.emit(q as any, {
      name: 'task.updated',
      objectType: 'task',
      objectId: taskId,
      actorPrincipalId: actor.principalId ?? null,
      actorHandle: actor.handle,
      projectId: t?.project_id ?? null,
      ownerPrincipalId: recipient,
      payload: { fields: ['roleProfiles'], noticeKind: 'execution_needs_adjustment', needsAdjustment: { role: drifted.role } },
    }).catch(() => undefined);
  }

  /**
   * Task read / Brief projection, per reader (C2). `roles` lists only roles
   * that drifted; `executionNeedsAdjustment` is true when any role's drift
   * holds automatic runs.
   */
  async readTaskNeedsAdjustment(
    q: Queryable,
    taskId: string,
    viewer: AuthorizationActor | null,
  ): Promise<{ executionNeedsAdjustment: boolean; roles: Partial<Record<DriftRole, RoleNeedsAdjustment>> }> {
    const drifted = await this.driftedRolesForTask(q, taskId, ROLES);
    const roles: Partial<Record<DriftRole, RoleNeedsAdjustment>> = {};
    for (const d of drifted) {
      roles[d.role] = await this.projectFor(q, d, viewer);
    }
    return { executionNeedsAdjustment: drifted.some((d) => d.blocksAutoRun), roles };
  }
}

/** A reader-of-the-Connector item: the effective value reads "withdrawn: <legacy label>", never empty (§4.2). */
export function projectItem(item: DriftItem): Omit<DriftItem, 'class'> & { class: DriftClass; effective: string } {
  const effective = item.class === 'CHOICE_WITHDRAWN' || item.class === 'UNIT_WITHDRAWN' || item.class === 'ESTIMATE_WITHDRAWN'
    ? `withdrawn: ${item.legacyLabel}`
    : item.class === 'CHOICE_UNAVAILABLE'
      ? `unavailable: ${item.legacyLabel}`
      : item.class === 'NEVER_OFFERED'
        ? `not offered: ${item.legacyLabel}`
        : item.class === 'REQUIRED_MISSING'
          ? `missing: ${item.legacyLabel}`
          : item.legacyLabel;
  return { ...item, effective };
}

export const executionDriftService = new ExecutionDriftService();
