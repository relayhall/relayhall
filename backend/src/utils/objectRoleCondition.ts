import type { AuthorizationAction } from '../services/AuthorizationService';

export type ObjectAccessType = 'project' | 'phase' | 'task' | 'report' | 'skill' | 'blueprint';
export type DelegatedObjectRole = 'admin' | 'manager' | 'user';
export type EffectiveObjectTier = 'owner' | DelegatedObjectRole | 'none';

export const OBJECT_ROLE_TYPES: readonly ObjectAccessType[] = [
  'project', 'phase', 'task', 'report', 'skill', 'blueprint',
] as const;

export const DELEGATED_OBJECT_ROLES: readonly DelegatedObjectRole[] = ['user', 'manager', 'admin'] as const;

export const ROLE_RANK: Record<EffectiveObjectTier, number> = {
  none: 0,
  user: 1,
  manager: 2,
  admin: 3,
  owner: 4,
};

export function isObjectAccessType(value: unknown): value is ObjectAccessType {
  return typeof value === 'string' && (OBJECT_ROLE_TYPES as readonly string[]).includes(value);
}

export function isDelegatedObjectRole(value: unknown): value is DelegatedObjectRole {
  return typeof value === 'string' && (DELEGATED_OBJECT_ROLES as readonly string[]).includes(value);
}

/**
 * Runtime kill-switch (E950 rollback safety).
 * When `RELAYHALL_OBJECT_ROLE_SHARING === 'off'`, delegated object-role SQL arms
 * evaluate to FALSE and mutations refuse 503 FEATURE_DISABLED.
 */
export function isObjectRoleSharingEnabled(): boolean {
  return process.env.RELAYHALL_OBJECT_ROLE_SHARING !== 'off';
}

/** Direct delegated object roles that confer `action` (strict User = read + use boundary; never invoke/admin/shepherd/verify). */
export function allowedRolesForAction(action: AuthorizationAction): ReadonlyArray<DelegatedObjectRole> {
  if (action === 'read' || action === 'use') return ['admin', 'manager', 'user'];
  if (action === 'write' || action === 'claim' || action === 'finish' || action === 'release') return ['admin', 'manager'];
  return [];
}

/**
 * Inherited Project/Confidential-Phase roles reaching Phases and Tasks:
 * - User -> read only
 * - Manager / Admin -> read, write, claim, finish, release
 * - Never use, invoke, admin, shepherd, verify (preserves 0e6f09a0).
 */
export function inheritedRolesForAction(action: AuthorizationAction): ReadonlyArray<DelegatedObjectRole> {
  if (action === 'read') return ['admin', 'manager', 'user'];
  if (action === 'write' || action === 'claim' || action === 'finish' || action === 'release') return ['admin', 'manager'];
  return [];
}

/**
 * Single shared SQL predicate fragment for `public.object_role_grants` (S7 active-member parity).
 * Requires an active parentless non-legacy human Account and (for Groups) an active Group principal.
 */
export interface ObjectRoleAssumeInput {
  groupParam: string;
  syntheticBlank?: boolean;
}

export function activeObjectRoleTargetsCondition(input: {
  targetClauses: readonly string[];
  accountParam: string;
  assumeMembership?: ObjectRoleAssumeInput;
}): string {
  if (!isObjectRoleSharingEnabled() || input.targetClauses.length === 0) return 'FALSE';
  const { targetClauses, accountParam, assumeMembership } = input;
  const targetSql = targetClauses.length === 1 ? targetClauses[0] : `(${targetClauses.join(' OR ')})`;
  const assumedGroupBranch = assumeMembership
    ? `
          UNION ALL
          SELECT ${assumeMembership.groupParam}::uuid
           WHERE EXISTS (
             SELECT 1 FROM principals gp_assumed
              WHERE gp_assumed.id = ${assumeMembership.groupParam}::uuid
                AND gp_assumed.kind = 'group'
                AND gp_assumed.status = 'active'
           )`
    : '';
  const principalCheck = assumeMembership?.syntheticBlank
    ? 'TRUE'
    : `EXISTS (
         SELECT 1
           FROM principals mp
          WHERE mp.id = ${accountParam}::uuid
            AND mp.kind = 'human'
            AND mp.status = 'active'
            AND mp.parent_principal_id IS NULL
            AND NOT mp.legacy_identity
       )`;
  return `EXISTS (
    SELECT 1
      FROM object_role_grants org
     WHERE ${targetSql}
       AND (org.expires_at IS NULL OR org.expires_at > NOW())
       AND (
         (org.subject_type = 'account' AND org.subject_id = ${accountParam}::uuid)
         OR (
           org.subject_type = 'group'
           AND org.subject_id IN (
             SELECT gm.group_id
               FROM group_members gm
               JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
              WHERE gm.account_principal_id = ${accountParam}::uuid${assumedGroupBranch}
           )
         )
       )
       AND ${principalCheck}
  )`;
}

export function activeObjectRoleCondition(input: {
  objectTypeSql: string;
  objectIdSql: string;
  accountParam: string;
  rolesSql: string;
  assumeMembership?: ObjectRoleAssumeInput;
}): string {
  const { objectTypeSql, objectIdSql, accountParam, rolesSql, assumeMembership } = input;
  return activeObjectRoleTargetsCondition({
    targetClauses: [`(org.object_type = ${objectTypeSql} AND org.object_id = ${objectIdSql} AND org.role = ANY(${rolesSql}::text[]))`],
    accountParam,
    assumeMembership,
  });
}
