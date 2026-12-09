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

/** SQL EXISTS checking that `accountParam` is an active parentless non-legacy human Account. */
export function activeHumanPrincipalSql(accountParam: string): string {
  return `EXISTS (
    SELECT 1
      FROM principals mp
     WHERE mp.id = ${accountParam}::uuid
       AND mp.kind = 'human'
       AND mp.status = 'active'
       AND mp.parent_principal_id IS NULL
       AND NOT mp.legacy_identity
  )`;
}

function activeObjectRoleGroupIdsSql(accountParam: string): string {
  return `SELECT gm.group_id
               FROM group_members gm
               JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
              WHERE gm.account_principal_id = ${accountParam}::uuid`;
}

/** SQL SELECT yielding object_ids granted to `accountParam` (directly or via active Group) for `objectType`. */
export function activeObjectRoleObjectIdsSql(input: {
  objectType: ObjectAccessType;
  accountParam: string;
  rolesSql: string;
  activeGroupsCte?: string;
}): string {
  if (!isObjectRoleSharingEnabled()) return 'SELECT NULL::uuid WHERE FALSE';
  const groupIdsSql = input.activeGroupsCte
    ? `SELECT id FROM ${input.activeGroupsCte}`
    : activeObjectRoleGroupIdsSql(input.accountParam);
  return `SELECT org.object_id
    FROM object_role_grants org
   WHERE org.object_type = '${input.objectType}'
     AND org.role = ANY(${input.rolesSql}::text[])
     AND (org.expires_at IS NULL OR org.expires_at > NOW())
     AND (
       (org.subject_type = 'account' AND org.subject_id = ${input.accountParam}::uuid)
       OR (org.subject_type = 'group' AND org.subject_id IN (${groupIdsSql}))
     )`;
}

export interface ObjectRoleGrantAssumeInput {
  objectTypeParam: string;
  objectIdParam: string;
  roleParam: string;
  subjectTypeParam: string;
  subjectIdParam: string;
  syntheticBlank?: boolean;
}

export interface PhaseRoleGrantAssumeInput {
  phaseIdParam: string;
  roleParam: string;
  subjectTypeParam: string;
  subjectIdParam: string;
  syntheticBlank?: boolean;
}

/** One named place for a transient object-role assumption (E1299). */
export function assumedObjectRoleClause(assumeObjectRole: ObjectRoleGrantAssumeInput): string {
  return `SELECT ${assumeObjectRole.objectTypeParam}::text AS object_type, `
    + `${assumeObjectRole.objectIdParam}::uuid AS object_id, `
    + `${assumeObjectRole.roleParam}::text AS role, `
    + `${assumeObjectRole.subjectTypeParam}::text AS subject_type, `
    + `${assumeObjectRole.subjectIdParam}::uuid AS subject_id, `
    + `NULL::timestamptz AS expires_at`;
}

/** One named place for a transient Phase-role assumption (E1299). */
export function assumedPhaseRoleClause(assumePhaseRole: PhaseRoleGrantAssumeInput): string {
  return `SELECT 'phase'::text AS object_type, `
    + `${assumePhaseRole.phaseIdParam}::uuid AS object_id, `
    + `${assumePhaseRole.roleParam}::text AS role, `
    + `${assumePhaseRole.subjectTypeParam}::text AS subject_type, `
    + `${assumePhaseRole.subjectIdParam}::uuid AS subject_id, `
    + `NULL::timestamptz AS expires_at`;
}

export function activeObjectRoleTargetsCondition(input: {
  targetClauses: readonly string[];
  accountParam: string;
  assumeMembership?: ObjectRoleAssumeInput;
  assumeObjectRole?: ObjectRoleGrantAssumeInput;
  assumePhaseRole?: PhaseRoleGrantAssumeInput;
}): string {
  if (!isObjectRoleSharingEnabled() || input.targetClauses.length === 0) return 'FALSE';
  const { targetClauses, accountParam, assumeMembership, assumeObjectRole, assumePhaseRole } = input;
  const targetSql = targetClauses.length === 1 ? targetClauses[0] : `(${targetClauses.join(' OR ')})`;
  const assumedRole = assumeObjectRole ?? assumePhaseRole;
  const assumedOrgSource = assumeObjectRole
    ? assumedObjectRoleClause(assumeObjectRole)
    : assumePhaseRole
      ? assumedPhaseRoleClause(assumePhaseRole)
      : null;
  const orgFrom = assumedOrgSource
    ? `(SELECT object_type, object_id, role, subject_type, subject_id, expires_at FROM object_role_grants UNION ALL ${assumedOrgSource}) org`
    : 'object_role_grants org';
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
    : assumedRole?.syntheticBlank
      ? `
          UNION ALL
          SELECT ${assumedRole.subjectIdParam}::uuid
           WHERE ${assumedRole.subjectTypeParam} = 'group'
             AND EXISTS (
               SELECT 1 FROM principals gp_assumed
                WHERE gp_assumed.id = ${assumedRole.subjectIdParam}::uuid
                  AND gp_assumed.kind = 'group'
                  AND gp_assumed.status = 'active'
             )`
      : '';
  const principalCheck = (assumeMembership?.syntheticBlank || assumedRole?.syntheticBlank)
    ? 'TRUE'
    : activeHumanPrincipalSql(accountParam);
  return `EXISTS (
    SELECT 1
      FROM ${orgFrom}
     WHERE ${targetSql}
       AND (org.expires_at IS NULL OR org.expires_at > NOW())
       AND (
         (org.subject_type = 'account' AND org.subject_id = ${accountParam}::uuid)
         OR (
           org.subject_type = 'group'
           AND org.subject_id IN (
             ${activeObjectRoleGroupIdsSql(accountParam)}${assumedGroupBranch}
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
  assumeObjectRole?: ObjectRoleGrantAssumeInput;
  assumePhaseRole?: PhaseRoleGrantAssumeInput;
}): string {
  const { objectTypeSql, objectIdSql, accountParam, rolesSql, assumeMembership, assumeObjectRole, assumePhaseRole } = input;
  return activeObjectRoleTargetsCondition({
    targetClauses: [`(org.object_type = ${objectTypeSql} AND org.object_id = ${objectIdSql} AND org.role = ANY(${rolesSql}::text[]))`],
    accountParam,
    assumeMembership,
    assumeObjectRole,
    assumePhaseRole,
  });
}
