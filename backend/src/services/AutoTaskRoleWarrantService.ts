/**
 * AutoTaskRoleWarrantService — Task 6b8cd289 (Owner ruling 13 Dec 2026):
 * Automatically provisions and revokes narrow single-task Warrants for
 * Connector-backed Worker (`implementer`), Shepherd (`shepherd`), and Verifier
 * (`verifier`) roles while strictly preserving:
 *   - explicit manual Warrant precedence (no duplicate/ambiguous Warrants);
 *   - connector effective scope boundaries (never root or *:admin);
 *   - AZ-21b pinned narrow Access Profile rules (Task, linked Reports/Skills,
 *     dependencies, Project read, Phase read, plus auto-grant context);
 *   - short Agent TTLs (`implementer` 4h, `shepherd`/`verifier` 2h) & `max_concurrent = 1`;
 *   - immediate revocation of auto-warrants, active minted Agents + credentials,
 *     and unreferenced `created_by_vehicle` grants on completion/archive, role
 *     unassign/reassignment, `verification_none = true`, or manual Warrant override.
 */
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { auditChainFor } from '../utils/auditChain';
import { delegationService } from './DelegationService';
import {
  assertGovernableSurfaceSelectors,
  assertProjectBoundedSelectors,
  type ProfileRule,
} from './AccessProfileService';
import { accessVehicleService } from './AccessVehicleService';
import { AGENT_EXCLUDED_SCOPES } from './AgentMintService';
import type { GrantResourceType, GrantVerb } from './GrantService';
import { isMintableScope } from '../utils/scopeMap';
import { shepherdWarrantScopeSql, verifierWarrantScopeSql } from '../utils/verificationGuardSql';
import type { PermissionRole } from './RolePermissionService';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES: readonly PermissionRole[] = ['implementer', 'shepherd', 'verifier'];
const SYSTEM_ACTOR: AuditActor = { handle: 'system', authMethod: 'system' };

const ROLE_MAX_CONCURRENT = 1;
const ROLE_MAX_AGE_HOURS: Record<PermissionRole, number> = {
  implementer: 4,
  shepherd: 2,
  verifier: 2,
};
const ROLE_DISPLAY_LABEL: Record<PermissionRole, string> = {
  implementer: 'Worker',
  shepherd: 'Shepherd',
  verifier: 'Verifier',
};
const ROLE_REQUIRED_SCOPE: Record<PermissionRole, string> = {
  implementer: 'tasks:write',
  shepherd: 'tasks:shepherd',
  verifier: 'tasks:verify',
};
const ROLE_FORBIDDEN_SCOPES: Record<PermissionRole, ReadonlySet<string>> = {
  implementer: new Set(['tasks:verify', 'tasks:shepherd']),
  shepherd: new Set(['tasks:write', 'tasks:verify']),
  verifier: new Set(['tasks:write', 'tasks:shepherd']),
};
const ROLE_CANDIDATE_SCOPES: Record<PermissionRole, readonly string[]> = {
  implementer: [
    'tasks:read', 'tasks:write',
    'reports:read', 'reports:write', 'projects:read', 'phases:read',
    'skills:read', 'skills:use', 'personalities:read', 'personalities:use',
    'services:read', 'telemetry:write',
  ],
  shepherd: [
    'tasks:read', 'tasks:shepherd', 'reports:read',
    'projects:read', 'phases:read', 'skills:read', 'personalities:read',
    'services:read', 'telemetry:write',
  ],
  verifier: [
    'tasks:read', 'tasks:verify', 'reports:read', 'reports:write',
    'projects:read', 'phases:read', 'skills:read', 'personalities:read',
    'services:read', 'telemetry:write',
  ],
};

function lower(value: string): string {
  return value.toLowerCase();
}

export function intersectAutoRoleScopes(role: PermissionRole, connectorScopes: readonly string[]): string[] | null {
  const held = new Set(connectorScopes);
  const forbidden = ROLE_FORBIDDEN_SCOPES[role];
  const narrowed = ROLE_CANDIDATE_SCOPES[role].filter((scope) => (
    scope !== 'root'
    && !scope.endsWith(':admin')
    && !AGENT_EXCLUDED_SCOPES.has(scope)
    && isMintableScope(scope)
    && !forbidden.has(scope)
    && held.has(scope)
  ));
  if (!narrowed.includes(ROLE_REQUIRED_SCOPE[role])) return null;
  return narrowed;
}

interface TaskRoleState {
  id: string;
  status: string;
  projectId: string | null;
  phaseId: string | null;
  accountOwnerPrincipalId: string | null;
  ownerPrincipalId: string | null;
  creatorPrincipalId: string | null;
  verificationNone: boolean;
  roles: Record<PermissionRole, {
    holderPrincipalId: string | null;
    parentAccountId: string | null;
    namedWarrantId: string | null;
  }>;
}

export interface AutoRevokeOptions {
  skipVehicleDetach?: boolean;
}

export class AutoTaskRoleWarrantService {
  /** Compute live effective scopes for an active `service` Connector principal. */
  async connectorEffectiveScopes(client: PoolClient, holderPrincipalId: string): Promise<string[]> {
    const pRes = await client.query(
      `SELECT id, kind, status FROM principals WHERE id = $1::uuid`,
      [holderPrincipalId],
    );
    const principal = pRes.rows[0];
    if (!principal || String(principal.kind) !== 'service' || String(principal.status) !== 'active') {
      return [];
    }
    const chain = await delegationService.resolveChain(holderPrincipalId, client).catch(() => null);
    if (!chain || !chain.alive || chain.links[0]?.principalId !== holderPrincipalId) {
      return [];
    }
    const credRes = await client.query(
      `SELECT scopes, narrowed_scopes, metadata
         FROM principal_credentials
        WHERE principal_id = $1::uuid
          AND credential_type NOT IN ('password', 'obo_token')
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())
          AND (grace_until IS NULL OR grace_until > NOW())`,
      [holderPrincipalId],
    );
    if (!credRes.rows.length) return [];
    const accountRole = chain.links[chain.links.length - 1]?.role ?? null;
    const union = new Set<string>();
    for (const row of credRes.rows) {
      const inForce = delegationService.scopesInForce(chain, row, accountRole);
      for (const scope of inForce.scopes) {
        if (scope !== 'root' && !scope.endsWith(':admin')) union.add(scope);
      }
    }
    return [...union];
  }

  private async loadTaskRoleState(client: PoolClient, taskId: string): Promise<TaskRoleState | null> {
    if (!UUID_RE.test(taskId)) return null;
    const res = await client.query(
      `SELECT t.id::text AS id,
              t.status,
              t.project_id::text AS project_id,
              t.phase_id::text AS phase_id,
              t.account_owner_principal_id::text AS account_owner_principal_id,
              t.owner_principal_id::text AS owner_principal_id,
              t.creator_principal_id::text AS creator_principal_id,
              t.verification_none,
              t.execution_warrant_id::text AS impl_named_warrant_id,
              trp_impl.warrant_id::text AS impl_profile_warrant_id,
              trp_shep.warrant_id::text AS shep_named_warrant_id,
              trp_ver.warrant_id::text AS ver_named_warrant_id,
              COALESCE(
                s_impl.principal_id,
                s_trp_impl.principal_id,
                CASE WHEN p_claim.kind = 'service' THEN p_claim.id ELSE NULL END
              )::text AS impl_holder_id,
              p_impl.kind AS impl_kind,
              p_impl.status AS impl_status,
              CASE WHEN acct_impl.kind = 'service' AND acct_impl.parent_principal_id IS NULL
                   THEN acct_impl.id::text ELSE NULL END AS impl_parent_acct_id,
              CASE WHEN p_shep.kind = 'service' THEN p_shep.id::text ELSE NULL END AS shep_holder_id,
              p_shep.status AS shep_status,
              CASE WHEN NOT t.verification_none AND p_ver.kind = 'service'
                   THEN p_ver.id::text ELSE NULL END AS ver_holder_id,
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
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const row = res.rows[0];
    if (!row) return null;
    const implWarrant = row.impl_named_warrant_id
      ? lower(String(row.impl_named_warrant_id))
      : (row.impl_profile_warrant_id ? lower(String(row.impl_profile_warrant_id)) : null);
    return {
      id: lower(String(row.id)),
      status: String(row.status),
      projectId: row.project_id ? lower(String(row.project_id)) : null,
      phaseId: row.phase_id ? lower(String(row.phase_id)) : null,
      accountOwnerPrincipalId: row.account_owner_principal_id ? lower(String(row.account_owner_principal_id)) : null,
      ownerPrincipalId: row.owner_principal_id ? lower(String(row.owner_principal_id)) : null,
      creatorPrincipalId: row.creator_principal_id ? lower(String(row.creator_principal_id)) : null,
      verificationNone: row.verification_none === true,
      roles: {
        implementer: {
          holderPrincipalId: row.impl_holder_id && row.impl_kind === 'service' && row.impl_status === 'active'
            ? lower(String(row.impl_holder_id))
            : null,
          parentAccountId: row.impl_parent_acct_id ? lower(String(row.impl_parent_acct_id)) : null,
          namedWarrantId: implWarrant,
        },
        shepherd: {
          holderPrincipalId: row.shep_holder_id && row.shep_status === 'active'
            ? lower(String(row.shep_holder_id))
            : null,
          parentAccountId: null,
          namedWarrantId: row.shep_named_warrant_id ? lower(String(row.shep_named_warrant_id)) : null,
        },
        verifier: {
          holderPrincipalId: row.ver_holder_id && row.ver_status === 'active'
            ? lower(String(row.ver_holder_id))
            : null,
          parentAccountId: null,
          namedWarrantId: !row.verification_none && row.ver_named_warrant_id
            ? lower(String(row.ver_named_warrant_id))
            : null,
        },
      },
    };
  }

  private async hasCoveringManualWarrant(
    client: PoolClient,
    state: TaskRoleState,
    role: PermissionRole,
    holderPrincipalId: string,
    parentAccountId: string | null,
  ): Promise<boolean> {
    const holders = role === 'implementer' && parentAccountId
      ? [holderPrincipalId, parentAccountId]
      : [holderPrincipalId];
    const roleScopeClause = role === 'verifier'
      ? `AND ${verifierWarrantScopeSql('w')}`
      : (role === 'shepherd' ? `AND ${shepherdWarrantScopeSql('w')}` : '');
    const anchorMatchSql = `(
      (wa.anchor_type = 'task' AND wa.anchor_id = $2::uuid)
      OR ($3::uuid IS NOT NULL AND wa.anchor_type = 'phase' AND wa.anchor_id = $3::uuid)
      OR ($4::uuid IS NOT NULL AND wa.anchor_type = 'project' AND wa.anchor_id = $4::uuid)
    )`;
    const res = await client.query(
      `SELECT 1
         FROM warrants w
         JOIN warrant_anchors wa ON wa.warrant_id = w.id
        WHERE w.auto_managed = FALSE
          AND w.status = 'active'
          AND (w.expires_at IS NULL OR w.expires_at > NOW())
          AND w.holder_principal_id = ANY($1::uuid[])
          ${roleScopeClause}
          AND ${anchorMatchSql}
        LIMIT 1`,
      [holders, state.id, state.phaseId, state.projectId],
    );
    return res.rows.length > 0;
  }

  private async buildNarrowRules(
    client: PoolClient,
    state: TaskRoleState,
    role: PermissionRole,
    holderPrincipalId: string,
    parentAccountId: string | null,
  ): Promise<ProfileRule[]> {
    const byTypeAndVerbs = new Map<string, Set<string>>();
    const add = (resourceType: GrantResourceType, resourceId: string | null | undefined, verbs: GrantVerb[]) => {
      if (!resourceId || !UUID_RE.test(resourceId)) return;
      const key = `${resourceType}:${[...verbs].sort().join(',')}`;
      const ids = byTypeAndVerbs.get(key) ?? new Set<string>();
      ids.add(lower(resourceId));
      byTypeAndVerbs.set(key, ids);
    };

    add('task', state.id, role === 'implementer' ? ['read', 'write'] : ['read']);
    add('phase', state.phaseId, ['read']);
    add('project', state.projectId, ['read']);

    const depsRes = await client.query(
      `SELECT depends_on_task_id::text AS id FROM task_dependencies WHERE task_id = $1::uuid`,
      [state.id],
    );
    for (const row of depsRes.rows) add('task', String(row.id), ['read']);

    const reportsRes = await client.query(
      `SELECT id::text AS id FROM reports WHERE $1::uuid = ANY(task_ids)
       UNION
       SELECT target_id::text AS id
         FROM task_references
        WHERE task_id = $1::uuid AND kind = 'report' AND target_id IS NOT NULL AND unlinked_at IS NULL`,
      [state.id],
    );
    for (const row of reportsRes.rows) add('report', String(row.id), ['read']);

    const skillsRes = await client.query(
      `SELECT target_id::text AS id
         FROM task_references
        WHERE task_id = $1::uuid AND kind = 'skill' AND target_id IS NOT NULL AND unlinked_at IS NULL`,
      [state.id],
    );
    for (const row of skillsRes.rows) add('skill', String(row.id), ['read']);

    const grantees = parentAccountId ? [holderPrincipalId, parentAccountId] : [holderPrincipalId];
    const vehicleRes = await client.query(
      `SELECT DISTINCT g.resource_type, g.resource_id::text AS resource_id
         FROM access_vehicle_links l
         JOIN grants g ON g.id = l.target_id AND l.target_kind = 'grant'
        WHERE l.task_id = $1::uuid
          AND g.grantee_id = ANY($2::uuid[])
          AND g.resource_id IS NOT NULL
          AND g.resource_type IN ('task', 'report', 'project', 'phase', 'skill')`,
      [state.id, grantees],
    );
    for (const row of vehicleRes.rows) {
      add(row.resource_type as GrantResourceType, String(row.resource_id), ['read']);
    }

    const rules: ProfileRule[] = [];
    for (const key of [...byTypeAndVerbs.keys()].sort()) {
      const [resourceType, verbList] = key.split(':');
      const ids = [...(byTypeAndVerbs.get(key) ?? [])].sort();
      if (ids.length === 0) continue;
      rules.push({
        resourceType: resourceType as GrantResourceType,
        selectorForm: 'exact',
        selectorIds: ids,
        verbs: verbList.split(',') as GrantVerb[],
      });
    }
    return rules;
  }

  private async resolveCreatorPrincipalId(
    client: PoolClient,
    state: TaskRoleState,
    holderPrincipalId: string,
    actor: AuditActor,
  ): Promise<string | null> {
    const candidates: Array<string | null> = [
      actor.principalId && UUID_RE.test(actor.principalId) ? lower(actor.principalId) : null,
      state.accountOwnerPrincipalId,
      state.creatorPrincipalId,
      state.ownerPrincipalId,
    ];
    for (const cand of candidates) {
      if (!cand) continue;
      const res = await client.query(
        `WITH RECURSIVE anc AS (
           SELECT id, kind, status, parent_principal_id, 0 AS d FROM principals WHERE id = $1::uuid
           UNION ALL
           SELECT p.id, p.kind, p.status, p.parent_principal_id, anc.d + 1
             FROM principals p JOIN anc ON p.id = anc.parent_principal_id
            WHERE anc.d < 12
         )
         SELECT id::text AS id FROM anc
          WHERE kind = 'human' AND status = 'active'
          ORDER BY d ASC LIMIT 1`,
        [cand],
      );
      if (res.rows[0]?.id) return lower(String(res.rows[0].id));
    }
    const holderRoot = await client.query(
      `WITH RECURSIVE anc AS (
         SELECT id, kind, status, parent_principal_id, 0 AS d FROM principals WHERE id = $1::uuid
         UNION ALL
         SELECT p.id, p.kind, p.status, p.parent_principal_id, anc.d + 1
           FROM principals p JOIN anc ON p.id = anc.parent_principal_id
          WHERE anc.d < 12
       )
       SELECT id::text AS id FROM anc WHERE kind = 'human' AND status = 'active' ORDER BY d ASC LIMIT 1`,
      [holderPrincipalId],
    );
    if (holderRoot.rows[0]?.id) return lower(String(holderRoot.rows[0].id));
    const adminFallback = await client.query(
      `SELECT id::text AS id FROM principals
        WHERE kind = 'human' AND status = 'active' AND role IN ('admin', 'orchestrator')
        ORDER BY created_at ASC LIMIT 1`,
    );
    if (adminFallback.rows[0]?.id) return lower(String(adminFallback.rows[0].id));
    return null;
  }

  private async publishAutoCeilingProfile(
    client: PoolClient,
    warrantName: string,
    rules: ProfileRule[],
    creatorId: string,
    actor: AuditActor,
  ): Promise<string> {
    await assertGovernableSurfaceSelectors(rules, client, actor);
    await assertProjectBoundedSelectors(rules, client);
    const suffix = randomUUID().slice(0, 8);
    const profileName = `Auto role ceiling — ${warrantName}`.slice(0, 100) + ` (${suffix})`;
    const profRes = await client.query(
      `INSERT INTO access_profiles (name, description, created_by_principal_id)
       VALUES ($1, $2, $3::uuid) RETURNING id`,
      [profileName, `Auto-managed narrow task profile for "${warrantName}".`, creatorId],
    );
    const profileId = String(profRes.rows[0].id);
    const verRes = await client.query(
      `INSERT INTO access_profile_versions (profile_id, version_number, created_by_principal_id)
       VALUES ($1::uuid, 1, $2::uuid) RETURNING id`,
      [profileId, creatorId],
    );
    const versionId = String(verRes.rows[0].id);
    for (const rule of rules) {
      await client.query(
        `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
         VALUES ($1::uuid, $2, $3, $4::uuid[], $5::text[])`,
        [versionId, rule.resourceType, rule.selectorForm, rule.selectorIds, rule.verbs],
      );
    }
    await client.query(
      `UPDATE access_profiles SET published_version_id = $2::uuid, updated_at = NOW() WHERE id = $1::uuid`,
      [profileId, versionId],
    );
    for (const action of ['profile.created', 'version.created', 'profile.published']) {
      await client.query(
        `INSERT INTO access_profile_events (profile_id, version_id, action, actor_principal_id, actor_handle, metadata)
         VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6::jsonb)`,
        [
          profileId, versionId, action, actor.principalId ?? null, actor.handle ?? 'system',
          JSON.stringify({ automatic: true, autoManagedWarrant: true }),
        ],
      );
    }
    return versionId;
  }

  private async liveMintedCount(client: PoolClient, warrantId: string): Promise<number> {
    const res = await client.query(
      `SELECT COUNT(*)::int AS live
         FROM principals p
        WHERE p.minted_under_warrant_id = $1::uuid
          AND p.status = 'active'
          AND EXISTS (
            SELECT 1 FROM principal_credentials c
             WHERE c.principal_id = p.id
               AND c.revoked_at IS NULL
               AND (c.expires_at IS NULL OR c.expires_at > NOW())
               AND (c.grace_until IS NULL OR c.grace_until > NOW())
          )`,
      [warrantId],
    );
    return Number(res.rows[0]?.live ?? 0);
  }

  private async rulesMatch(client: PoolClient, versionId: string, desiredRules: ProfileRule[]): Promise<boolean> {
    const existingRes = await client.query(
      `SELECT resource_type, selector_form, selector_ids, verbs
         FROM access_profile_rules
        WHERE version_id = $1::uuid`,
      [versionId],
    );
    const normalize = (rules: ProfileRule[]) => rules
      .map((r) => ({
        t: r.resourceType,
        f: r.selectorForm,
        ids: [...r.selectorIds].map(lower).sort(),
        v: [...r.verbs].sort(),
      }))
      .sort((a, b) => `${a.t}:${a.v.join(',')}`.localeCompare(`${b.t}:${b.v.join(',')}`));
    const cur = normalize(existingRes.rows.map((r) => ({
      resourceType: r.resource_type as GrantResourceType,
      selectorForm: r.selector_form,
      selectorIds: (r.selector_ids ?? []).map(String),
      verbs: r.verbs ?? [],
    })));
    return JSON.stringify(cur) === JSON.stringify(normalize(desiredRules));
  }

  private async revokeWarrantRows(
    client: PoolClient,
    rows: Array<{ id: string; auto_task_id: string | null; auto_role: string | null; holder_principal_id: string }>,
    reason: string,
    actor: AuditActor,
    options: AutoRevokeOptions = {},
  ): Promise<number> {
    let revokedCount = 0;
    for (const row of rows) {
      const warrantId = lower(String(row.id));
      const taskId = row.auto_task_id ? lower(String(row.auto_task_id)) : null;
      const role = row.auto_role ? (String(row.auto_role) as PermissionRole) : null;
      const holderId = lower(String(row.holder_principal_id));

      await client.query(
        `UPDATE warrants SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
          WHERE id = $1::uuid AND status IN ('active', 'suspended')`,
        [warrantId],
      );

      const agentRes = await client.query(
        `UPDATE principals
            SET status = 'disabled', updated_at = NOW()
          WHERE minted_under_warrant_id = $1::uuid
            AND kind = 'agent'
            AND status = 'active'
            AND ($2::uuid IS NULL OR bound_task_id = $2::uuid)
        RETURNING id::text AS id`,
        [warrantId, taskId],
      );
      const revokedAgentIds = agentRes.rows.map((r) => lower(String(r.id)));

      const credRes = await client.query(
        `UPDATE principal_credentials
            SET revoked_at = NOW(), grace_until = NULL
          WHERE principal_id IN (
            SELECT id FROM principals
             WHERE minted_under_warrant_id = $1::uuid
               AND ($2::uuid IS NULL OR bound_task_id = $2::uuid)
          )
            AND revoked_at IS NULL
        RETURNING id`,
        [warrantId, taskId],
      );

      if (!options.skipVehicleDetach && taskId && role) {
        if (role === 'implementer') {
          await accessVehicleService.detach(client, taskId, actor, reason);
        } else {
          await accessVehicleService.detachRole(client, taskId, role, actor, reason, holderId);
        }
      }

      await client.query(
        `INSERT INTO warrant_events (warrant_id, action, actor_principal_id, actor_handle, metadata)
         VALUES ($1::uuid, 'warrant.revoked', $2::uuid, $3, $4::jsonb)`,
        [
          warrantId,
          actor.principalId ?? null,
          actor.handle || 'system',
          JSON.stringify({ automatic: true, autoManaged: true, taskId, role, holderPrincipalId: holderId, reason, revokedAgentIds }),
        ],
      );
      await auditService.record({
        action: 'warrant.auto_revoked',
        actor,
        resourceType: 'warrant',
        resourceId: warrantId,
        metadata: {
          autoManaged: true,
          taskId,
          role,
          holderPrincipalId: holderId,
          reason,
          revokedAgentIds,
          revokedCredentialCount: credRes.rows.length,
        },
      }, client);
      revokedCount += 1;
    }
    return revokedCount;
  }

  /** Revoke all auto-managed warrants for one Task (terminal, delete, etc.). */
  async revokeTaskAutoWarrants(
    client: PoolClient,
    taskId: string,
    reason: string,
    actor: AuditActor = SYSTEM_ACTOR,
    options: AutoRevokeOptions = {},
  ): Promise<number> {
    if (!UUID_RE.test(taskId)) return 0;
    const locked = await client.query(
      `SELECT id::text AS id, auto_task_id::text AS auto_task_id, auto_role, holder_principal_id::text AS holder_principal_id
         FROM warrants
        WHERE auto_managed = TRUE
          AND auto_task_id = $1::uuid
          AND status IN ('active', 'suspended')
        ORDER BY id FOR UPDATE`,
      [taskId],
    );
    if (!locked.rows.length) return 0;
    return this.revokeWarrantRows(client, locked.rows, reason, actor, options);
  }

  /** Revoke auto-managed warrants for one `(taskId, role)` (optionally excluding `keepHolderId`). */
  async revokeRoleAutoWarrants(
    client: PoolClient,
    taskId: string,
    role: PermissionRole,
    reason: string,
    actor: AuditActor = SYSTEM_ACTOR,
    options: AutoRevokeOptions & { excludeHolderPrincipalId?: string | null } = {},
  ): Promise<number> {
    if (!UUID_RE.test(taskId)) return 0;
    const locked = await client.query(
      `SELECT id::text AS id, auto_task_id::text AS auto_task_id, auto_role, holder_principal_id::text AS holder_principal_id
         FROM warrants
        WHERE auto_managed = TRUE
          AND auto_task_id = $1::uuid
          AND auto_role = $2
          AND status IN ('active', 'suspended')
          AND ($3::uuid IS NULL OR holder_principal_id <> $3::uuid)
        ORDER BY id FOR UPDATE`,
      [taskId, role, options.excludeHolderPrincipalId ?? null],
    );
    if (!locked.rows.length) return 0;
    return this.revokeWarrantRows(client, locked.rows, reason, actor, options);
  }

  /** Revoke auto-managed warrants held by `holderPrincipalId` (connector disable / last key revoke). */
  async revokeHolderAutoWarrants(
    client: PoolClient,
    holderPrincipalId: string,
    reason: string,
    actor: AuditActor = SYSTEM_ACTOR,
  ): Promise<number> {
    if (!UUID_RE.test(holderPrincipalId)) return 0;
    const locked = await client.query(
      `SELECT id::text AS id, auto_task_id::text AS auto_task_id, auto_role, holder_principal_id::text AS holder_principal_id
         FROM warrants
        WHERE auto_managed = TRUE
          AND holder_principal_id = $1::uuid
          AND status IN ('active', 'suspended')
        ORDER BY id FOR UPDATE`,
      [holderPrincipalId],
    );
    if (!locked.rows.length) return 0;
    return this.revokeWarrantRows(client, locked.rows, reason, actor, { skipVehicleDetach: true });
  }

  /** Revoke minted Agents + credentials whenever someone manually revokes an auto-managed Warrant via `/warrants/:id/revoke`. */
  async cleanupRevokedAutoWarrantAgents(
    client: PoolClient,
    warrantId: string,
    taskId: string | null,
    reason: string,
    actor: AuditActor,
  ): Promise<void> {
    const agentRes = await client.query(
      `UPDATE principals
          SET status = 'disabled', updated_at = NOW()
        WHERE minted_under_warrant_id = $1::uuid
          AND kind = 'agent'
          AND status = 'active'
          AND ($2::uuid IS NULL OR bound_task_id = $2::uuid)
      RETURNING id::text AS id`,
      [warrantId, taskId],
    );
    const credRes = await client.query(
      `UPDATE principal_credentials
          SET revoked_at = NOW(), grace_until = NULL
        WHERE principal_id IN (
          SELECT id FROM principals
           WHERE minted_under_warrant_id = $1::uuid
             AND ($2::uuid IS NULL OR bound_task_id = $2::uuid)
        )
          AND revoked_at IS NULL
      RETURNING id`,
      [warrantId, taskId],
    );
    if (agentRes.rows.length > 0 || credRes.rows.length > 0) {
      await auditService.record({
        action: 'warrant.auto_revoked',
        actor,
        resourceType: 'warrant',
        resourceId: warrantId,
        metadata: {
          autoManaged: true,
          taskId,
          reason,
          revokedAgentIds: agentRes.rows.map((r) => lower(String(r.id))),
          revokedCredentialCount: credRes.rows.length,
        },
      }, client);
    }
  }

  /**
   * When a new manual Warrant is created, revoke any auto-managed Warrants now
   * superseded on its covered open Tasks so manual Warrants win cleanly.
   */
  async revokeSupersededAutoWarrantsForWarrant(
    client: PoolClient,
    manualWarrantId: string,
    actor: AuditActor,
  ): Promise<number> {
    const wRes = await client.query(
      `SELECT id::text AS id, holder_principal_id::text AS holder_principal_id, auto_managed, ceiling_scopes
         FROM warrants WHERE id = $1::uuid`,
      [manualWarrantId],
    );
    const manual = wRes.rows[0];
    if (!manual || manual.auto_managed === true) return 0;

    const candidates = await client.query(
      `SELECT aw.id::text AS id,
              aw.auto_task_id::text AS auto_task_id,
              aw.auto_role,
              aw.holder_principal_id::text AS holder_principal_id
         FROM warrants aw
         JOIN warrants m ON m.id = $1::uuid
         JOIN tasks t ON t.id = aw.auto_task_id
         JOIN principals h ON h.id = aw.holder_principal_id
        WHERE aw.auto_managed = TRUE
          AND aw.status IN ('active', 'suspended')
          AND (
            aw.holder_principal_id = m.holder_principal_id
            OR (aw.auto_role = 'implementer' AND h.parent_principal_id = m.holder_principal_id)
          )
          AND (
            (aw.auto_role = 'implementer')
            OR (aw.auto_role = 'shepherd' AND ${shepherdWarrantScopeSql('m')})
            OR (aw.auto_role = 'verifier' AND ${verifierWarrantScopeSql('m')})
          )
          AND EXISTS (
            SELECT 1 FROM warrant_anchors wa
             WHERE wa.warrant_id = m.id
               AND (
                 (wa.anchor_type = 'task' AND wa.anchor_id = t.id)
                 OR (wa.anchor_type = 'phase' AND wa.anchor_id = t.phase_id)
                 OR (wa.anchor_type = 'project' AND wa.anchor_id = t.project_id)
               )
          )
        ORDER BY aw.id FOR UPDATE OF aw`,
      [manualWarrantId],
    );
    if (!candidates.rows.length) return 0;
    return this.revokeWarrantRows(client, candidates.rows, 'superseded by manual Warrant', actor, {
      skipVehicleDetach: true,
    });
  }

  /**
   * Synchronize auto-managed Warrants for all 3 roles (`implementer`, `shepherd`,
   * `verifier`) on `taskId`, or for one explicit role. Safe/no-op if task is absent.
   */
  async syncTaskRoleWarrants(
    client: PoolClient,
    taskId: string,
    actor: AuditActor = SYSTEM_ACTOR,
    options: { roles?: readonly PermissionRole[] } = {},
  ): Promise<void> {
    const state = await this.loadTaskRoleState(client, taskId);
    if (!state) return;

    const terminal = state.status === 'completed' || state.status === 'archived';
    if (terminal) {
      await this.revokeTaskAutoWarrants(client, state.id, 'task reached terminal status', actor, {
        skipVehicleDetach: true,
      });
      return;
    }

    const targetRoles = options.roles ?? ROLES;
    for (const role of targetRoles) {
      const spec = state.roles[role];
      if (!spec.holderPrincipalId) {
        const reason = role === 'verifier' && state.verificationNone
          ? 'verification set to none'
          : `${role} unassigned or inactive`;
        await this.revokeRoleAutoWarrants(client, state.id, role, reason, actor, {
          skipVehicleDetach: true,
        });
        continue;
      }

      if (spec.namedWarrantId) {
        await this.revokeRoleAutoWarrants(client, state.id, role, 'explicit Warrant pinned on role', actor, {
          skipVehicleDetach: true,
        });
        continue;
      }

      const manualCovers = await this.hasCoveringManualWarrant(
        client,
        state,
        role,
        spec.holderPrincipalId,
        spec.parentAccountId,
      );
      if (manualCovers) {
        await this.revokeRoleAutoWarrants(client, state.id, role, 'manual Warrant covers role', actor, {
          skipVehicleDetach: true,
        });
        continue;
      }

      const connectorScopes = await this.connectorEffectiveScopes(client, spec.holderPrincipalId);
      const ceilingScopes = intersectAutoRoleScopes(role, connectorScopes);
      if (!ceilingScopes) {
        await this.revokeRoleAutoWarrants(client, state.id, role, 'connector lacks minimal role scopes', actor, {
          skipVehicleDetach: true,
        });
        continue;
      }

      await this.revokeRoleAutoWarrants(client, state.id, role, `${role} holder changed`, actor, {
        excludeHolderPrincipalId: spec.holderPrincipalId,
        skipVehicleDetach: true,
      });

      const narrowRules = await this.buildNarrowRules(
        client,
        state,
        role,
        spec.holderPrincipalId,
        spec.parentAccountId,
      );

      const existingRes = await client.query(
        `SELECT id::text AS id, status, ceiling_profile_version_id::text AS version_id, ceiling_scopes
           FROM warrants
          WHERE auto_managed = TRUE
            AND auto_task_id = $1::uuid
            AND auto_role = $2
            AND holder_principal_id = $3::uuid
            AND status = 'active'
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [state.id, role, spec.holderPrincipalId],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        const existingScopes = Array.isArray(existing.ceiling_scopes) ? existing.ceiling_scopes : [];
        const scopesSame = JSON.stringify([...existingScopes].sort()) === JSON.stringify([...ceilingScopes].sort());
        const rulesSame = existing.version_id
          ? await this.rulesMatch(client, String(existing.version_id), narrowRules)
          : false;
        if (scopesSame && rulesSame) continue;
        const liveAgents = await this.liveMintedCount(client, String(existing.id));
        if (liveAgents > 0) continue;
        await this.revokeWarrantRows(client, [{
          id: String(existing.id),
          auto_task_id: state.id,
          auto_role: role,
          holder_principal_id: spec.holderPrincipalId,
        }], 'refreshed auto role warrant scope or task references', actor, { skipVehicleDetach: true });
      }

      const creatorId = await this.resolveCreatorPrincipalId(client, state, spec.holderPrincipalId, actor);
      if (!creatorId) continue;

      const warrantName = `Auto ${ROLE_DISPLAY_LABEL[role]} access (${state.id.slice(0, 8)})`;
      const profileVersionId = await this.publishAutoCeilingProfile(client, warrantName, narrowRules, creatorId, actor);
      const createdRes = await client.query(
        `INSERT INTO warrants (
           name, description, holder_principal_id, created_by_principal_id,
           ceiling_profile_version_id, ceiling_rules, ceiling_scopes,
           expires_at, transport_pin, agent_max_age_hours,
           max_concurrent, max_total, auto_managed, auto_task_id, auto_role
         )
         VALUES ($1, $2, $3::uuid, $4::uuid, $5::uuid, NULL, $6::jsonb, NULL, 'any', $7, $8, NULL, TRUE, $9::uuid, $10)
         RETURNING id::text AS id`,
        [
          warrantName,
          'Automatically generated narrow task Warrant for assigned Connector role execution.',
          spec.holderPrincipalId,
          creatorId,
          profileVersionId,
          JSON.stringify(ceilingScopes),
          ROLE_MAX_AGE_HOURS[role],
          ROLE_MAX_CONCURRENT,
          state.id,
          role,
        ],
      );
      const warrantId = lower(String(createdRes.rows[0].id));
      await client.query(
        `INSERT INTO warrant_anchors (warrant_id, anchor_type, anchor_id) VALUES ($1::uuid, 'task', $2::uuid)`,
        [warrantId, state.id],
      );
      await client.query(
        `INSERT INTO warrant_events (warrant_id, action, actor_principal_id, actor_handle, metadata)
         VALUES ($1::uuid, 'warrant.created', $2::uuid, $3, $4::jsonb)`,
        [
          warrantId,
          actor.principalId ?? null,
          actor.handle || 'system',
          JSON.stringify({
            automatic: true,
            autoManaged: true,
            taskId: state.id,
            role,
            holderPrincipalId: spec.holderPrincipalId,
            ceilingProfileVersionId: profileVersionId,
            ceilingScopes,
          }),
        ],
      );
      await auditService.record({
        action: 'warrant.auto_created',
        actor,
        resourceType: 'warrant',
        resourceId: warrantId,
        metadata: {
          autoManaged: true,
          taskId: state.id,
          role,
          holderPrincipalId: spec.holderPrincipalId,
          ceilingProfileVersionId: profileVersionId,
          ceilingScopes,
          chain: await auditChainFor(client, spec.holderPrincipalId),
        },
      }, client);
    }
  }

  /**
   * On-demand provisioning for `POST /delegation/agent-mints`: when a Connector
   * assigned to `(targetTaskId, role)` mints without naming an explicit Warrant,
   * ensures its narrow auto-warrant exists before `mintUnderWarrant` resolves.
   */
  async ensureOnDemandForMint(input: {
    actingPrincipalId: string;
    targetTaskId: string;
    role: PermissionRole;
    actor?: AuditActor;
  }): Promise<void> {
    if (!UUID_RE.test(input.actingPrincipalId) || !UUID_RE.test(input.targetTaskId)) return;
    const client = await defaultPool.connect();
    try {
      await client.query('BEGIN');
      const state = await this.loadTaskRoleState(client, input.targetTaskId);
      if (!state || state.roles[input.role].holderPrincipalId !== lower(input.actingPrincipalId)) {
        await client.query('ROLLBACK');
        return;
      }
      await this.syncTaskRoleWarrants(client, input.targetTaskId, input.actor ?? SYSTEM_ACTOR, {
        roles: [input.role],
      });
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
    } finally {
      client.release();
    }
  }
}

export const autoTaskRoleWarrantService = new AutoTaskRoleWarrantService();
