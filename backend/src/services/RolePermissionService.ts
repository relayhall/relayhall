/**
 * RolePermissionService — Execution Options v3.8 §8.3 & §18 row 17 (RB2).
 *
 * Pre-run resolution of `Auto` permission per Task role (`implementer`,
 * `shepherd`, `verifier`) on Task reads, enforcing strict v2.2 §R.5 / V-127 B4
 * concealment via `credentialLifecycleService.warrantVisibleToCaller`:
 *   - Visible callers (a login session that sees the Warrant/holder in the
 *     registry, or the holding Connector itself) receive the resolved state
 *     and Warrant summary (`id`, `name`, `status`, `expiresAt`).
 *   - Every other reader receives the mode only: `{ mode: 'auto' }`, or
 *     `{ mode: 'warrant' }` when the role names a Warrant (v2.2 §R.5: "Permission:
 *     Auto" or "Permission: Warrant" and nothing more; no state, no Warrant
 *     identity, no candidate count).
 */
import { pool as defaultPool } from '../db/connection';
import { RequestFaultError } from '../utils/httpErrors';
import { credentialLifecycleService } from './CredentialLifecycleService';
import { shepherdWarrantScopeSql, verifierWarrantScopeSql } from '../utils/verificationGuardSql';

export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export const ROLE_PERMISSION_STATES = [
  'under a Warrant',
  'under auto task access',
  'will ask for approval',
  'cannot run: no Warrant covers this Task',
  'two Warrants cover this Task: pick one',
] as const;

export type RolePermissionState = (typeof ROLE_PERMISSION_STATES)[number];
export type PermissionRole = 'implementer' | 'shepherd' | 'verifier';

export interface WarrantCallerContext {
  principalId?: string | null;
  principalKind?: string | null;
  legacyIdentity?: boolean;
  authMethod?: string | null;
  isRoot?: boolean;
}

export interface RolePermissionWarrantSummary {
  id: string;
  name: string;
  status: string;
  expiresAt: string | null;
  autoManaged?: boolean;
}

export interface ScopeDefaultWarrantSummary extends RolePermissionWarrantSummary {
  ceilingScopes: string[] | null;
  ceilingProfileId: string | null;
  ceilingRulesCount: number;
  anchors: Array<{ anchorType: string; anchorId: string }>;
}

export type RolePermissionEntry =
  | {
      mode: 'auto';
      state?: RolePermissionState;
      warrant?: RolePermissionWarrantSummary;
      warrants?: RolePermissionWarrantSummary[];
      candidateCount?: number;
    }
  | {
      mode: 'warrant';
      warrant?: RolePermissionWarrantSummary;
    };

export type RolePermissionsMap = Partial<Record<PermissionRole, RolePermissionEntry>>;

interface CandidateWarrantRecord extends RolePermissionWarrantSummary {
  holderPrincipalId: string;
  createdAtMs: number;
  allowsShepherd: boolean;
  allowsVerifier: boolean;
  autoManaged?: boolean;
  autoTaskId?: string | null;
  autoRole?: string | null;
  anchors: Array<{ anchorType: string; anchorId: string }>;
}

interface RolePrincipalSpec {
  role: PermissionRole;
  connectorPrincipalId: string;
  connectorActive: boolean;
  parentAccountPrincipalId: string | null;
  namedWarrantId: string | null;
}

function warrantValidationError(status: number, code: string, message: string, field?: string): RequestFaultError {
  return Object.assign(new RequestFaultError(status, code, message), field ? { field } : {});
}

function effectiveWarrantStatus(status: unknown, expiresAt: unknown): string {
  const raw = String(status ?? 'active');
  if (raw === 'active' && expiresAt && new Date(expiresAt as string | Date).getTime() <= Date.now()) {
    return 'expired';
  }
  return raw;
}

function lower(value: string): string {
  return value.toLowerCase();
}

function warrantCoversTask(
  warrant: CandidateWarrantRecord,
  taskId: string,
  phaseId: string | null,
  projectId: string | null,
): boolean {
  const tid = lower(taskId);
  const pid = phaseId ? lower(phaseId) : null;
  const prid = projectId ? lower(projectId) : null;
  return warrant.anchors.some((a) => (
    (a.anchorType === 'task' && lower(a.anchorId) === tid)
    || (a.anchorType === 'phase' && pid !== null && lower(a.anchorId) === pid)
    || (a.anchorType === 'project' && prid !== null && lower(a.anchorId) === prid)
  ));
}

/**
 * Pure per-role `Auto` / named-`Warrant` state + §18 row 17 / v2.2 §R.5 concealment projector.
 */
export async function resolveRolePermissionEntry(input: {
  role: PermissionRole;
  connectorPrincipalId: string;
  connectorActive: boolean;
  candidates: Array<RolePermissionWarrantSummary & { holderPrincipalId: string }>;
  canSeeHolder: (holderPrincipalId: string) => Promise<boolean>;
  namedWarrant?: (RolePermissionWarrantSummary & { holderPrincipalId: string }) | null;
}): Promise<RolePermissionEntry> {
  if (input.namedWarrant) {
    const visible = await input.canSeeHolder(input.namedWarrant.holderPrincipalId);
    if (!visible) return { mode: 'warrant' };
    return {
      mode: 'warrant',
      warrant: {
        id: input.namedWarrant.id,
        name: input.namedWarrant.name,
        status: input.namedWarrant.status,
        expiresAt: input.namedWarrant.expiresAt,
        ...(input.namedWarrant.autoManaged ? { autoManaged: true } : {}),
      },
    };
  }
  const effectiveCandidates = input.connectorActive ? input.candidates : [];

  if (effectiveCandidates.length === 0) {
    const rawState: RolePermissionState = input.role === 'implementer'
      ? 'will ask for approval'
      : 'cannot run: no Warrant covers this Task';
    const visible = await input.canSeeHolder(input.connectorPrincipalId);
    return visible ? { mode: 'auto', state: rawState } : { mode: 'auto' };
  }

  if (effectiveCandidates.length === 1) {
    const match = effectiveCandidates[0];
    const visible = await input.canSeeHolder(match.holderPrincipalId);
    if (!visible) return { mode: 'auto' };
    return {
      mode: 'auto',
      state: match.autoManaged ? 'under auto task access' : 'under a Warrant',
      warrant: {
        id: match.id,
        name: match.name,
        status: match.status,
        expiresAt: match.expiresAt,
        ...(match.autoManaged ? { autoManaged: true } : {}),
      },
    };
  }

  const visibilities = await Promise.all(
    effectiveCandidates.map((candidate) => input.canSeeHolder(candidate.holderPrincipalId)),
  );
  if (!visibilities.every(Boolean)) {
    return { mode: 'auto' };
  }
  return {
    mode: 'auto',
    state: 'two Warrants cover this Task: pick one',
    candidateCount: effectiveCandidates.length,
    warrants: effectiveCandidates.map((candidate) => ({
      id: candidate.id,
      name: candidate.name,
      status: candidate.status,
      expiresAt: candidate.expiresAt,
    })),
  };
}

export class RolePermissionService {
  /**
   * Batch-resolve `rolePermissions` for a set of Task IDs in bounded queries
   * (zero N+1 per Task).
   */
  async resolveForTasks(
    q: Queryable = defaultPool,
    taskIds: string[],
    caller: WarrantCallerContext,
  ): Promise<Map<string, RolePermissionsMap>> {
    const normalizedIds = Array.from(new Set(taskIds.filter(Boolean).map(lower)));
    const out = new Map<string, RolePermissionsMap>();
    if (normalizedIds.length === 0) return out;

    const taskRes = await q.query(
      `SELECT t.id::text AS task_id,
              t.phase_id::text AS phase_id,
              t.project_id::text AS project_id,
              t.verification_none,
              t.execution_warrant_id::text AS impl_named_warrant_id,
              trp_impl.warrant_id::text AS impl_profile_warrant_id,
              trp_shep.warrant_id::text AS shep_named_warrant_id,
              trp_ver.warrant_id::text AS ver_named_warrant_id,
              COALESCE(
                s_impl.principal_id,
                s_trp_impl.principal_id,
                CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END
              )::text AS impl_principal_id,
              p_impl.status AS impl_status,
              p_impl.parent_principal_id::text AS impl_parent_id,
              acct_impl.kind AS impl_parent_kind,
              acct_impl.parent_principal_id AS impl_parent_parent_id,
              CASE WHEN p_shep.kind = 'service' THEN p_shep.id::text ELSE NULL END AS shep_principal_id,
              p_shep.status AS shep_status,
              CASE WHEN NOT t.verification_none AND p_ver.kind = 'service' THEN p_ver.id::text ELSE NULL END AS ver_principal_id,
              p_ver.status AS ver_status
         FROM tasks t
         LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')
         LEFT JOIN task_role_profiles trp_impl ON trp_impl.task_id = t.id AND trp_impl.role = 'implementer'
         LEFT JOIN services s_trp_impl ON s_trp_impl.id = trp_impl.service_id AND s_trp_impl.kind IN ('connector', 'gateway')
         LEFT JOIN task_role_profiles trp_shep ON trp_shep.task_id = t.id AND trp_shep.role = 'shepherd'
         LEFT JOIN task_role_profiles trp_ver ON trp_ver.task_id = t.id AND trp_ver.role = 'verifier'
         LEFT JOIN principals p_claim ON p_claim.id = t.owner_principal_id
         LEFT JOIN principals p_impl ON p_impl.id = COALESCE(
           s_impl.principal_id,
           s_trp_impl.principal_id,
           CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END
         )
         LEFT JOIN principals acct_impl ON acct_impl.id = p_impl.parent_principal_id
         LEFT JOIN principals p_shep ON p_shep.id = t.shepherd_principal_id
         LEFT JOIN principals p_ver ON p_ver.id = t.verifier_principal_id
        WHERE t.id = ANY($1::uuid[])`,
      [normalizedIds],
    );

    const holderIds = new Set<string>();
    const namedWarrantIds = new Set<string>();
    const specsByTask = new Map<string, {
      phaseId: string | null;
      projectId: string | null;
      roles: RolePrincipalSpec[];
    }>();

    for (const row of taskRes.rows ?? []) {
      const taskId = lower(String(row.task_id));
      const roles: RolePrincipalSpec[] = [];

      const implWarrant = row.impl_named_warrant_id
        ? lower(String(row.impl_named_warrant_id))
        : (row.impl_profile_warrant_id ? lower(String(row.impl_profile_warrant_id)) : null);
      if (row.impl_principal_id) {
        const implId = lower(String(row.impl_principal_id));
        const hasServiceAccountParent = Boolean(
          row.impl_parent_id
          && String(row.impl_parent_kind ?? '') === 'service'
          && row.impl_parent_parent_id === null,
        );
        const parentAcctId = hasServiceAccountParent ? lower(String(row.impl_parent_id)) : null;
        holderIds.add(implId);
        if (parentAcctId) holderIds.add(parentAcctId);
        if (implWarrant) namedWarrantIds.add(implWarrant);
        roles.push({
          role: 'implementer',
          connectorPrincipalId: implId,
          connectorActive: String(row.impl_status ?? '') === 'active',
          parentAccountPrincipalId: parentAcctId,
          namedWarrantId: implWarrant,
        });
      }

      const shepWarrant = row.shep_named_warrant_id ? lower(String(row.shep_named_warrant_id)) : null;
      if (row.shep_principal_id) {
        const shepId = lower(String(row.shep_principal_id));
        holderIds.add(shepId);
        if (shepWarrant) namedWarrantIds.add(shepWarrant);
        roles.push({
          role: 'shepherd',
          connectorPrincipalId: shepId,
          connectorActive: String(row.shep_status ?? '') === 'active',
          parentAccountPrincipalId: null,
          namedWarrantId: shepWarrant,
        });
      }

      const verWarrant = !row.verification_none && row.ver_named_warrant_id
        ? lower(String(row.ver_named_warrant_id))
        : null;
      if (row.ver_principal_id) {
        const verId = lower(String(row.ver_principal_id));
        holderIds.add(verId);
        if (verWarrant) namedWarrantIds.add(verWarrant);
        roles.push({
          role: 'verifier',
          connectorPrincipalId: verId,
          connectorActive: String(row.ver_status ?? '') === 'active',
          parentAccountPrincipalId: null,
          namedWarrantId: verWarrant,
        });
      }

      specsByTask.set(taskId, {
        phaseId: row.phase_id ? lower(String(row.phase_id)) : null,
        projectId: row.project_id ? lower(String(row.project_id)) : null,
        roles,
      });
    }

    const warrantsByHolder = new Map<string, CandidateWarrantRecord[]>();
    const namedWarrantById = new Map<string, RolePermissionWarrantSummary & { holderPrincipalId: string }>();
    if (holderIds.size > 0 || namedWarrantIds.size > 0) {
      const warrantRes = await q.query(
        `SELECT w.id::text AS id,
                w.name,
                w.status,
                w.expires_at,
                w.created_at,
                w.holder_principal_id::text AS holder_principal_id,
                COALESCE(w.auto_managed, FALSE) AS auto_managed,
                w.auto_task_id::text AS auto_task_id,
                w.auto_role,
                (${shepherdWarrantScopeSql('w')}) AS allows_shepherd,
                (${verifierWarrantScopeSql('w')}) AS allows_verifier
           FROM warrants w
          WHERE (
              w.holder_principal_id = ANY($1::uuid[])
              AND w.status = 'active'
              AND (w.expires_at IS NULL OR w.expires_at > NOW())
            )
            OR w.id = ANY($2::uuid[])
          ORDER BY w.created_at ASC, w.id ASC`,
        [Array.from(holderIds), Array.from(namedWarrantIds)],
      );

      const warrantRows = warrantRes.rows ?? [];
      const activeHolderRows = warrantRows.filter((w: any) => (
        String(w.status ?? '') === 'active'
        && (!w.expires_at || new Date(w.expires_at).getTime() > Date.now())
      ));
      const anchorsByWarrant = new Map<string, Array<{ anchorType: string; anchorId: string }>>();
      if (activeHolderRows.length > 0) {
        const warrantIds = activeHolderRows.map((w: any) => String(w.id));
        const anchorRes = await q.query(
          `SELECT warrant_id::text AS warrant_id, anchor_type, anchor_id::text AS anchor_id
             FROM warrant_anchors
            WHERE warrant_id = ANY($1::uuid[])`,
          [warrantIds],
        );
        for (const a of anchorRes.rows ?? []) {
          const wid = lower(String(a.warrant_id));
          const list = anchorsByWarrant.get(wid) ?? [];
          list.push({ anchorType: String(a.anchor_type), anchorId: lower(String(a.anchor_id)) });
          anchorsByWarrant.set(wid, list);
        }
      }

      for (const w of warrantRows) {
        const wid = lower(String(w.id));
        const holderId = lower(String(w.holder_principal_id));
        const expiresIso = w.expires_at ? new Date(w.expires_at).toISOString() : null;
        if (namedWarrantIds.has(wid)) {
          namedWarrantById.set(wid, {
            id: wid,
            name: String(w.name ?? ''),
            status: effectiveWarrantStatus(w.status, w.expires_at),
            expiresAt: expiresIso,
            holderPrincipalId: holderId,
          });
        }
        const isLiveActive = String(w.status ?? '') === 'active'
          && (!w.expires_at || new Date(w.expires_at).getTime() > Date.now());
        if (!isLiveActive || !holderIds.has(holderId)) continue;
        const rec: CandidateWarrantRecord = {
          id: wid,
          name: String(w.name ?? ''),
          status: String(w.status ?? 'active'),
          expiresAt: expiresIso,
          holderPrincipalId: holderId,
          createdAtMs: w.created_at ? new Date(w.created_at).getTime() : 0,
          allowsShepherd: w.allows_shepherd === true,
          allowsVerifier: w.allows_verifier === true,
          autoManaged: w.auto_managed === true,
          autoTaskId: w.auto_task_id ? lower(String(w.auto_task_id)) : null,
          autoRole: w.auto_role ? String(w.auto_role) : null,
          anchors: anchorsByWarrant.get(wid) ?? [],
        };
        const list = warrantsByHolder.get(holderId) ?? [];
        list.push(rec);
        warrantsByHolder.set(holderId, list);
      }
    }

    const visibilityCache = new Map<string, Promise<boolean>>();
    const normalizedCaller: WarrantCallerContext = {
      principalId: caller.principalId ? lower(String(caller.principalId)) : null,
      principalKind: caller.principalKind ?? null,
      legacyIdentity: Boolean(caller.legacyIdentity),
      authMethod: caller.authMethod ?? null,
      isRoot: Boolean(caller.isRoot),
    };
    const canSeeHolder = (holderPrincipalId: string): Promise<boolean> => {
      const hid = lower(holderPrincipalId);
      let pending = visibilityCache.get(hid);
      if (!pending) {
        pending = credentialLifecycleService.warrantVisibleToCaller(normalizedCaller, hid);
        visibilityCache.set(hid, pending);
      }
      return pending;
    };

    for (const [taskId, spec] of specsByTask.entries()) {
      const entryMap: RolePermissionsMap = {};
      for (const roleSpec of spec.roles) {
        const ownWarrants = warrantsByHolder.get(roleSpec.connectorPrincipalId) ?? [];
        const parentWarrants = roleSpec.role === 'implementer' && roleSpec.parentAccountPrincipalId
          ? (warrantsByHolder.get(roleSpec.parentAccountPrincipalId) ?? [])
          : [];
        const poolWarrants = parentWarrants.length === 0
          ? ownWarrants
          : [...ownWarrants, ...parentWarrants].sort((a, b) => (
            a.createdAtMs !== b.createdAtMs ? a.createdAtMs - b.createdAtMs : a.id.localeCompare(b.id)
          ));

        const matching = poolWarrants.filter((w) => {
          if (w.autoManaged) {
            if (w.autoTaskId !== taskId || w.autoRole !== roleSpec.role) return false;
            if (w.holderPrincipalId !== roleSpec.connectorPrincipalId) return false;
          }
          if (!warrantCoversTask(w, taskId, spec.phaseId, spec.projectId)) return false;
          if (roleSpec.role === 'shepherd') {
            return w.holderPrincipalId === roleSpec.connectorPrincipalId && w.allowsShepherd;
          }
          if (roleSpec.role === 'verifier') {
            return w.holderPrincipalId === roleSpec.connectorPrincipalId && w.allowsVerifier;
          }
          return true;
        });
        const manualMatching = matching.filter((w) => !w.autoManaged);
        const preferredMatching = manualMatching.length > 0 ? manualMatching : matching;

        const namedWarrant = roleSpec.namedWarrantId
          ? (namedWarrantById.get(roleSpec.namedWarrantId) ?? null)
          : null;
        entryMap[roleSpec.role] = await resolveRolePermissionEntry({
          role: roleSpec.role,
          connectorPrincipalId: roleSpec.connectorPrincipalId,
          connectorActive: roleSpec.connectorActive,
          candidates: preferredMatching,
          canSeeHolder,
          namedWarrant,
        });
      }
      out.set(taskId, entryMap);
    }

    return out;
  }

  async resolveForTask(
    q: Queryable = defaultPool,
    taskId: string,
    caller: WarrantCallerContext,
  ): Promise<RolePermissionsMap> {
    const map = await this.resolveForTasks(q, [taskId], caller);
    return map.get(lower(taskId)) ?? {};
  }

  /**
   * RB3 (§8.3): List active, unexpired Warrants eligible to be picked for each
   * Task role (`implementer`, `shepherd`, `verifier`), enforcing strict
   * role-specific holder & scope-ceiling filters plus §18 row 17 / v2.2 §R.5
   * visibility concealment.
   */
  async listEligibleRoleWarrants(
    q: Queryable = defaultPool,
    taskId: string,
    caller: WarrantCallerContext,
  ): Promise<Record<PermissionRole, RolePermissionWarrantSummary[]>> {
    const out: Record<PermissionRole, RolePermissionWarrantSummary[]> = {
      implementer: [],
      shepherd: [],
      verifier: [],
    };
    const tid = lower(taskId);
    const taskRes = await q.query(
      `SELECT t.id::text AS task_id,
              t.phase_id::text AS phase_id,
              t.project_id::text AS project_id,
              t.verification_none,
              COALESCE(
                s_impl.principal_id,
                s_trp_impl.principal_id,
                CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END
              )::text AS impl_principal_id,
              p_impl.status AS impl_status,
              p_impl.parent_principal_id::text AS impl_parent_id,
              acct_impl.kind AS impl_parent_kind,
              acct_impl.parent_principal_id AS impl_parent_parent_id,
              CASE WHEN p_shep.kind = 'service' THEN p_shep.id::text ELSE NULL END AS shep_principal_id,
              p_shep.status AS shep_status,
              CASE WHEN NOT t.verification_none AND p_ver.kind = 'service' THEN p_ver.id::text ELSE NULL END AS ver_principal_id,
              p_ver.status AS ver_status
         FROM tasks t
         LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')
         LEFT JOIN task_role_profiles trp_impl ON trp_impl.task_id = t.id AND trp_impl.role = 'implementer'
         LEFT JOIN services s_trp_impl ON s_trp_impl.id = trp_impl.service_id AND s_trp_impl.kind IN ('connector', 'gateway')
         LEFT JOIN principals p_claim ON p_claim.id = t.owner_principal_id
         LEFT JOIN principals p_impl ON p_impl.id = COALESCE(
           s_impl.principal_id,
           s_trp_impl.principal_id,
           CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END
         )
         LEFT JOIN principals acct_impl ON acct_impl.id = p_impl.parent_principal_id
         LEFT JOIN principals p_shep ON p_shep.id = t.shepherd_principal_id
         LEFT JOIN principals p_ver ON p_ver.id = t.verifier_principal_id
        WHERE t.id = $1::uuid`,
      [tid],
    );
    const row = taskRes.rows?.[0];
    if (!row) return out;
    const holderIds = new Set<string>();
    const implId = row.impl_principal_id && String(row.impl_status ?? '') === 'active'
      ? lower(String(row.impl_principal_id))
      : null;
    const implParentId = implId
      && row.impl_parent_id
      && String(row.impl_parent_kind ?? '') === 'service'
      && row.impl_parent_parent_id === null
      ? lower(String(row.impl_parent_id))
      : null;
    const shepId = row.shep_principal_id && String(row.shep_status ?? '') === 'active'
      ? lower(String(row.shep_principal_id))
      : null;
    const verId = row.ver_principal_id && String(row.ver_status ?? '') === 'active'
      ? lower(String(row.ver_principal_id))
      : null;
    if (implId) holderIds.add(implId);
    if (implParentId) holderIds.add(implParentId);
    if (shepId) holderIds.add(shepId);
    if (verId) holderIds.add(verId);
    if (holderIds.size === 0) return out;

    const warrantRes = await q.query(
      `SELECT w.id::text AS id,
              w.name,
              w.status,
              w.expires_at,
              w.holder_principal_id::text AS holder_principal_id,
              (${shepherdWarrantScopeSql('w')}) AS allows_shepherd,
              (${verifierWarrantScopeSql('w')}) AS allows_verifier
         FROM warrants w
        WHERE w.holder_principal_id = ANY($1::uuid[])
          AND COALESCE(w.auto_managed, FALSE) = FALSE
          AND w.status = 'active'
          AND (w.expires_at IS NULL OR w.expires_at > NOW())
          AND EXISTS (
            SELECT 1 FROM warrant_anchors wa
             WHERE wa.warrant_id = w.id
               AND (
                 (wa.anchor_type = 'task' AND wa.anchor_id = $2::uuid)
                 OR (wa.anchor_type = 'phase' AND wa.anchor_id = $3::uuid)
                 OR (wa.anchor_type = 'project' AND wa.anchor_id = $4::uuid)
               )
          )
        ORDER BY w.created_at ASC, w.id ASC`,
      [Array.from(holderIds), tid, row.phase_id ?? null, row.project_id ?? null],
    );
    const normalizedCaller: WarrantCallerContext = {
      principalId: caller.principalId ? lower(String(caller.principalId)) : null,
      principalKind: caller.principalKind ?? null,
      legacyIdentity: Boolean(caller.legacyIdentity),
      authMethod: caller.authMethod ?? null,
      isRoot: Boolean(caller.isRoot),
    };
    const visibilityCache = new Map<string, boolean>();
    for (const w of warrantRes.rows ?? []) {
      const hid = lower(String(w.holder_principal_id));
      let vis = visibilityCache.get(hid);
      if (vis === undefined) {
        vis = await credentialLifecycleService.warrantVisibleToCaller(normalizedCaller, hid);
        visibilityCache.set(hid, vis);
      }
      if (!vis) continue;
      const summary: RolePermissionWarrantSummary = {
        id: lower(String(w.id)),
        name: String(w.name ?? ''),
        status: String(w.status ?? 'active'),
        expiresAt: w.expires_at ? new Date(w.expires_at).toISOString() : null,
      };
      if (implId && (hid === implId || hid === implParentId)) {
        out.implementer.push(summary);
      }
      if (shepId && hid === shepId && w.allows_shepherd === true) {
        out.shepherd.push(summary);
      }
      if (verId && hid === verId && w.allows_verifier === true) {
        out.verifier.push(summary);
      }
    }
    return out;
  }

  /**
   * RB3 (§8.3): Validate picking a specific Warrant for `shepherd` or
   * `verifier` on a Task. Enforces v2.2 §R.5 concealment (`404 WARRANT_NOT_FOUND`
   * when absent or hidden from caller), strict own-principal holder match
   * (never parent Account), active & unexpired status, role scope ceiling
   * (`tasks:shepherd` for Shepherd; `tasks:verify` / grandfathered `tasks:write`
   * for Verifier), and Task anchor containment.
   */
  async validateRoleWarrantSelection(
    q: Queryable,
    input: {
      taskId: string;
      // Card ad038133 round 2 (B2): the implementer's pick takes the same checks;
      // only the Shepherd and Verifier add a role scope check below.
      role: 'implementer' | 'shepherd' | 'verifier';
      warrantId: string;
      roleConnectorPrincipalId: string | null;
      caller: WarrantCallerContext;
      fieldPrefix?: string;
    },
  ): Promise<string> {
    const field = input.fieldPrefix ?? `roleProfiles.${input.role}.warrantId`;
    const wid = lower(input.warrantId);
    const row = (await q.query(
      `SELECT w.id::text AS id, w.status, w.expires_at, w.holder_principal_id::text AS holder_principal_id,
              (${shepherdWarrantScopeSql('w')}) AS allows_shepherd,
              (${verifierWarrantScopeSql('w')}) AS allows_verifier,
              EXISTS (
                SELECT 1 FROM warrant_anchors wa
                 WHERE wa.warrant_id = w.id
                   AND (
                     (wa.anchor_type = 'task' AND wa.anchor_id = $2::uuid)
                     OR (wa.anchor_type = 'phase' AND wa.anchor_id IN (SELECT t.phase_id FROM tasks t WHERE t.id = $2::uuid AND t.phase_id IS NOT NULL))
                     OR (wa.anchor_type = 'project' AND wa.anchor_id IN (SELECT t.project_id FROM tasks t WHERE t.id = $2::uuid AND t.project_id IS NOT NULL))
                   )
              ) AS covers_task
         FROM warrants w
        WHERE w.id = $1::uuid`,
      [wid, input.taskId],
    )).rows[0];

    const normalizedCaller: WarrantCallerContext = {
      principalId: input.caller.principalId ? lower(String(input.caller.principalId)) : null,
      principalKind: input.caller.principalKind ?? null,
      legacyIdentity: Boolean(input.caller.legacyIdentity),
      authMethod: input.caller.authMethod ?? null,
      isRoot: Boolean(input.caller.isRoot),
    };
    const visible = row
      ? await credentialLifecycleService.warrantVisibleToCaller(normalizedCaller, lower(String(row.holder_principal_id)))
      : false;
    if (!row || !visible) {
      throw warrantValidationError(404, 'WARRANT_NOT_FOUND', 'No such warrant', field);
    }
    let holderMatches = Boolean(
      input.roleConnectorPrincipalId
      && lower(String(row.holder_principal_id)) === lower(input.roleConnectorPrincipalId),
    );
    if (!holderMatches && input.role === 'implementer' && input.roleConnectorPrincipalId) {
      const parentAcct = await q.query(
        `SELECT acct.id::text AS id
           FROM principals c
           JOIN principals acct ON acct.id = c.parent_principal_id
          WHERE c.id = $1::uuid
            AND acct.kind = 'service'
            AND acct.parent_principal_id IS NULL`,
        [input.roleConnectorPrincipalId],
      );
      if (parentAcct.rows[0]?.id && lower(String(parentAcct.rows[0].id)) === lower(String(row.holder_principal_id))) {
        holderMatches = true;
      }
    }
    if (!holderMatches) {
      throw warrantValidationError(
        409,
        'WARRANT_HOLDER_MISMATCH',
        `the warrant must be held by the ${input.role}'s own Connector principal (§8.3)`,
        field,
      );
    }
    if (String(row.status) !== 'active') {
      throw warrantValidationError(
        409,
        'WARRANT_NOT_LIVE',
        `the warrant is ${row.status} and cannot be selected (§8.3)`,
        field,
      );
    }
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      throw warrantValidationError(
        409,
        'WARRANT_NOT_LIVE',
        'the warrant has passed its expiry and cannot be selected (§8.3)',
        field,
      );
    }
    if (input.role === 'shepherd' && row.allows_shepherd !== true) {
      throw warrantValidationError(
        403,
        'SHEPHERD_WARRANT_SCOPE_REQUIRED',
        'a Shepherd Warrant must name tasks:shepherd in its scope ceiling (§8.3)',
        field,
      );
    }
    if (input.role === 'verifier' && row.allows_verifier !== true) {
      throw warrantValidationError(
        403,
        'VERIFIER_WARRANT_SCOPE_REQUIRED',
        'a Verifier Warrant must allow verification (tasks:verify or grandfathered tasks:write / unbounded ceiling) (§8.3)',
        field,
      );
    }
    if (row.covers_task !== true) {
      throw warrantValidationError(
        409,
        'WARRANT_DOES_NOT_CONTAIN_TASK',
        'the warrant anchor union does not contain this task (§6.3)',
        field,
      );
    }
    return lower(String(row.id));
  }

  /**
   * RB3 (§8.3, §18 row 17): Read the Task role's named Warrant ID (null = Auto).
   */
  async getNamedRoleWarrantId(
    q: Queryable,
    taskId: string,
    role: PermissionRole,
  ): Promise<string | null> {
    if (role === 'implementer') {
      const r = await q.query(
        `SELECT COALESCE(t.execution_warrant_id, trp.warrant_id)::text AS wid
           FROM tasks t
           LEFT JOIN task_role_profiles trp ON trp.task_id = t.id AND trp.role = 'implementer'
          WHERE t.id = $1::uuid`,
        [taskId],
      );
      return r.rows[0]?.wid ? lower(String(r.rows[0].wid)) : null;
    }
    const r = await q.query(
      `SELECT warrant_id::text AS wid FROM task_role_profiles WHERE task_id = $1::uuid AND role = $2`,
      [taskId, role],
    );
    return r.rows[0]?.wid ? lower(String(r.rows[0].wid)) : null;
  }

  private normalizeCaller(caller: WarrantCallerContext): WarrantCallerContext {
    return {
      principalId: caller.principalId ? lower(String(caller.principalId)) : null,
      principalKind: caller.principalKind ?? null,
      legacyIdentity: Boolean(caller.legacyIdentity),
      authMethod: caller.authMethod ?? null,
      isRoot: Boolean(caller.isRoot),
    };
  }

  private async connectorHolderMatches(
    q: Queryable,
    role: PermissionRole,
    holderPrincipalId: string,
    roleConnectorPrincipalId: string | null,
  ): Promise<boolean> {
    if (!roleConnectorPrincipalId) return false;
    if (lower(holderPrincipalId) === lower(roleConnectorPrincipalId)) return true;
    if (role !== 'implementer') return false;
    const parentAcct = await q.query(
      `SELECT acct.id::text AS id
         FROM principals c
         JOIN principals acct ON acct.id = c.parent_principal_id
        WHERE c.id = $1::uuid
          AND acct.kind = 'service'
          AND acct.parent_principal_id IS NULL`,
      [roleConnectorPrincipalId],
    );
    return Boolean(parentAcct.rows[0]?.id && lower(String(parentAcct.rows[0].id)) === lower(holderPrincipalId));
  }

  async validateScopeDefaultWarrantSelection(
    q: Queryable,
    input: {
      scopeType: 'project' | 'phase';
      scopeId: string;
      role: PermissionRole;
      warrantId: string;
      roleConnectorPrincipalId: string | null;
      caller: WarrantCallerContext;
      fieldPrefix?: string;
    },
  ): Promise<string> {
    const field = input.fieldPrefix ?? `defaultRoleProfiles.${input.role}.warrantId`;
    const wid = lower(input.warrantId);
    const scopeCheckSql = input.scopeType === 'project'
      ? `EXISTS (
           SELECT 1 FROM warrant_anchors wa
            WHERE wa.warrant_id = w.id
              AND wa.anchor_type = 'project'
              AND wa.anchor_id = $2::uuid
         )`
      : `EXISTS (
           SELECT 1 FROM warrant_anchors wa
            WHERE wa.warrant_id = w.id
              AND (
                (wa.anchor_type = 'phase' AND wa.anchor_id = $2::uuid)
                OR (wa.anchor_type = 'project' AND wa.anchor_id IN (SELECT ph.project_id FROM phases ph WHERE ph.id = $2::uuid))
              )
         )`;
    const row = (await q.query(
      `SELECT w.id::text AS id, w.status, w.expires_at, COALESCE(w.auto_managed, FALSE) AS auto_managed,
              w.holder_principal_id::text AS holder_principal_id,
              (${shepherdWarrantScopeSql('w')}) AS allows_shepherd,
              (${verifierWarrantScopeSql('w')}) AS allows_verifier,
              ${scopeCheckSql} AS covers_scope
         FROM warrants w
        WHERE w.id = $1::uuid`,
      [wid, input.scopeId],
    )).rows[0];

    const normalizedCaller = this.normalizeCaller(input.caller);
    const visible = row
      ? await credentialLifecycleService.warrantVisibleToCaller(normalizedCaller, lower(String(row.holder_principal_id)))
      : false;
    if (!row || !visible) {
      throw warrantValidationError(404, 'WARRANT_NOT_FOUND', 'No such warrant', field);
    }
    if (!input.roleConnectorPrincipalId) {
      throw warrantValidationError(422, 'WARRANT_REQUIRES_CONNECTOR', `A named Warrant requires a Connector as default ${input.role}`, field);
    }
    if (!(await this.connectorHolderMatches(q, input.role, String(row.holder_principal_id), input.roleConnectorPrincipalId))) {
      throw warrantValidationError(409, 'WARRANT_HOLDER_MISMATCH', `the warrant must be held by the ${input.role}'s own Connector principal`, field);
    }
    if (row.auto_managed === true) {
      throw warrantValidationError(409, 'WARRANT_NOT_LIVE', 'auto-managed warrants cannot be picked on scope defaults', field);
    }
    if (String(row.status) !== 'active') {
      throw warrantValidationError(409, 'WARRANT_NOT_LIVE', `the warrant is ${row.status} and cannot be selected`, field);
    }
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      throw warrantValidationError(409, 'WARRANT_NOT_LIVE', 'the warrant has passed its expiry and cannot be selected', field);
    }
    if (input.role === 'shepherd' && row.allows_shepherd !== true) {
      throw warrantValidationError(403, 'SHEPHERD_WARRANT_SCOPE_REQUIRED', 'a Shepherd Warrant must name tasks:shepherd in its scope ceiling', field);
    }
    if (input.role === 'verifier' && row.allows_verifier !== true) {
      throw warrantValidationError(403, 'VERIFIER_WARRANT_SCOPE_REQUIRED', 'a Verifier Warrant must allow verification (tasks:verify or grandfathered tasks:write / unbounded ceiling)', field);
    }
    if (row.covers_scope !== true) {
      throw warrantValidationError(409, 'WARRANT_DOES_NOT_CONTAIN_SCOPE', 'the warrant anchor union does not cover this Project or Phase', field);
    }
    return lower(String(row.id));
  }

  async summarizeScopeDefaultWarrants(
    q: Queryable,
    warrantIds: string[],
    caller: WarrantCallerContext,
  ): Promise<Map<string, { visible: boolean; warrant?: ScopeDefaultWarrantSummary }>> {
    const out = new Map<string, { visible: boolean; warrant?: ScopeDefaultWarrantSummary }>();
    const uniq = Array.from(new Set(warrantIds.filter(Boolean).map(lower)));
    if (uniq.length === 0) return out;
    const res = await q.query(
      `SELECT w.id::text AS id, w.name, w.status, w.expires_at, COALESCE(w.auto_managed, FALSE) AS auto_managed,
              w.holder_principal_id::text AS holder_principal_id,
              w.ceiling_scopes, w.ceiling_rules, v.profile_id::text AS ceiling_profile_id
         FROM warrants w
         LEFT JOIN access_profile_versions v ON v.id = w.ceiling_profile_version_id
        WHERE w.id = ANY($1::uuid[])`,
      [uniq],
    );
    const anchorsRes = await q.query(
      `SELECT warrant_id::text AS warrant_id, anchor_type, anchor_id::text AS anchor_id
         FROM warrant_anchors
        WHERE warrant_id = ANY($1::uuid[])
        ORDER BY anchor_type, anchor_id`,
      [uniq],
    );
    const anchorsByWarrant = new Map<string, Array<{ anchorType: string; anchorId: string }>>();
    for (const a of anchorsRes.rows ?? []) {
      const wid = lower(String(a.warrant_id));
      const list = anchorsByWarrant.get(wid) ?? [];
      list.push({ anchorType: String(a.anchor_type), anchorId: lower(String(a.anchor_id)) });
      anchorsByWarrant.set(wid, list);
    }
    const normalizedCaller = this.normalizeCaller(caller);
    for (const row of res.rows ?? []) {
      const wid = lower(String(row.id));
      const visible = await credentialLifecycleService.warrantVisibleToCaller(normalizedCaller, lower(String(row.holder_principal_id)));
      if (!visible) {
        out.set(wid, { visible: false });
        continue;
      }
      const rawScopes = typeof row.ceiling_scopes === 'string' ? JSON.parse(row.ceiling_scopes) : row.ceiling_scopes;
      const rawRules = typeof row.ceiling_rules === 'string' ? JSON.parse(row.ceiling_rules) : row.ceiling_rules;
      out.set(wid, {
        visible: true,
        warrant: {
          id: wid,
          name: String(row.name),
          status: effectiveWarrantStatus(row.status, row.expires_at),
          expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
          ...(row.auto_managed === true ? { autoManaged: true } : {}),
          ceilingScopes: Array.isArray(rawScopes) ? rawScopes.map(String) : null,
          ceilingProfileId: row.ceiling_profile_id ? String(row.ceiling_profile_id) : null,
          ceilingRulesCount: Array.isArray(rawRules) ? rawRules.length : 0,
          anchors: anchorsByWarrant.get(wid) ?? [],
        },
      });
    }
    return out;
  }
}

export const rolePermissionService = new RolePermissionService();
