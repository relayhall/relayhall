/**
 * AZ-A12 build 2 (card ee81ee0f; amendment AZ-A12 clauses 6-8, ratified E72):
 * THE ONE SHARED FRAGMENT by which the evaluator's owner arm resolves a Group
 * owner.
 *
 * Today's owner arm is `X = actor`, where X is the owner value the arm already
 * reads (the Project owner, the Phase's Project owner, the Task's
 * `COALESCE(account owner, Project owner)`, the Report's account owner). It
 * becomes `X = actor` OR X is an ACTIVE Group principal G and the acting
 * Account is an ACTIVE member of G, at the TIER the action requires:
 *
 *   use  (member):            read, use, invoke
 *   edit (manager or owner):  read, write, claim, finish, release, use, invoke
 *
 * `admin`, `shepherd` and `verify` are NEVER admitted through Group ownership:
 * `groupOwnerTierFor` answers null for them and the evaluator then renders no
 * Group arm at all, so no row of this fragment can reach those actions.
 *
 * The edit tier composes LENSES-c's live-steward fragment
 * (`utils/liveStewardCondition`, design delta C.2) rather than writing a second
 * one: a manager or owner row confers the edit tier only while it is LIVE
 * (holder active, a member of the Group by any source, not an elevated role).
 *
 * The tier is chosen in TypeScript from the action (`groupOwnerTierFor`), so
 * the text and the bound parameters of a statement are fixed per action, the
 * `equalityLazy` discipline of `AuthorizationService.sqlCondition`. The role
 * list is a literal, so the edit tier binds nothing of its own.
 *
 * Every Group-owner arm in the evaluator - the Account plane, the Account side
 * of the delegation chain and therefore every list surface that reads the
 * predicate (`listScope`, `authorizedIds`, the authority preview, the mint
 * ceiling) - goes through THIS text and no other. Point/list parity is then
 * structural, as it is for `GrantService.activeGrantCondition`.
 *
 * The aliases (`owning_group`, `owning_group_member`, `owning_group_account`)
 * are long and unique because the fragment is embedded inside
 * outer queries that alias `principals` and `group_members` themselves.
 */
import { liveStewardCondition, type LiveStewardAssumeInput } from './liveStewardCondition';

/** The tier names of AZ-A12 clause 6. */
export type GroupOwnerTier = 'use' | 'edit';

/** The actions each tier admits (clause 6's table), as RUNTIME lists so the
 * parity test can walk them. Kept as plain strings so this file need not
 * import the evaluator it is imported by. */
export const GROUP_USE_TIER_ACTIONS: readonly string[] = ['read', 'use', 'invoke'];
export const GROUP_EDIT_TIER_ACTIONS: readonly string[] = ['read', 'write', 'claim', 'finish', 'release', 'use', 'invoke'];

/** The resource types whose owner value may name a Group in this build
 * (clause 4: `projects.owner_principal_id`, `tasks.account_owner_principal_id`
 * and `reports.account_owner_principal_id`; a Phase reads its Project's
 * owner; and build 4's `skills.owner_principal_id`, M-c, migration 162, card
 * d67e6990, whose use tier is read and `use`, and edit tier write). */
export const GROUP_OWNABLE_TYPES: readonly string[] = ['project', 'phase', 'task', 'report', 'skill', 'blueprint', 'tool'];

/**
 * The tier an action REQUIRES through Group ownership, or null when no tier
 * admits it. The use tier is the lowest tier that admits the action; an edit
 * holder is always also a member, so the member condition covers them for
 * read/use/invoke wherever no restriction rule intervenes.
 */
export function groupOwnerTierFor(action: string): GroupOwnerTier | null {
  if (GROUP_USE_TIER_ACTIONS.includes(action)) return 'use';
  if (GROUP_EDIT_TIER_ACTIONS.includes(action)) return 'edit';
  return null;
}

export interface GroupOwnerInput {
  /** SQL expression for the owner value X (a uuid column or COALESCE). */
  owner: string;
  /** SQL expression for the acting ACCOUNT's principal id (a bound uuid parameter). */
  account: string;
  /** The tier the condition tests. */
  tier: GroupOwnerTier;
  /** Read-only simulation input (isolated by AST census to /access-map/simulate). */
  assumeMembership?: LiveStewardAssumeInput;
}

/**
 * TRUE iff `owner` names an active Group principal of which `account` is an
 * active member, and - for the edit tier - holds a LIVE owner or manager row.
 */
/**
 * SQL SELECT yielding active owning Group IDs for `accountParam` at `tier`.
 * Shares the exact active-group / active-member / live-steward predicates with
 * `groupOwnerCondition` so CTE-backed list queries cannot drift.
 */
export function groupOwnerCteGroupIdsSql(accountParam: string, tier: GroupOwnerTier): string {
  const edit = tier === 'edit'
    ? `\n   AND ${liveStewardCondition({
      group: 'owning_group.id',
      account: 'owning_group_account.id',
      roles: "ARRAY['owner', 'manager']::text[]",
    })}`
    : '';
  return `SELECT owning_group.id
  FROM principals owning_group
  JOIN group_members owning_group_member
    ON owning_group_member.group_id = owning_group.id
  JOIN principals owning_group_account
    ON owning_group_account.id = owning_group_member.account_principal_id
   AND owning_group_account.status = 'active'
 WHERE owning_group_account.id = ${accountParam}::uuid
   AND owning_group.kind = 'group'
   AND owning_group.status = 'active'${edit}`;
}

export function groupOwnerCondition(input: GroupOwnerInput): string {
  const assumed = input.assumeMembership;
  if (!assumed) {
    const base = groupOwnerCteGroupIdsSql(input.account, input.tier);
    return `EXISTS (${base.replace('SELECT owning_group.id', 'SELECT 1').replace('WHERE ', `WHERE owning_group.id = ${input.owner}\n   AND `)})`;
  }
  const realEdit = input.tier === 'edit'
    ? `\n                  AND ${liveStewardCondition({
      group: 'owning_group.id',
      account: 'owning_group_account.id',
      roles: "ARRAY['owner', 'manager']::text[]",
      assumeMembership: assumed,
    })}`
    : '';
  const assumedAccountActive = assumed.syntheticBlank
    ? 'TRUE'
    : `EXISTS (SELECT 1 FROM principals owning_group_account WHERE owning_group_account.id = ${input.account}::uuid AND owning_group_account.status = 'active')`;
  const assumedEdit = input.tier === 'edit'
    ? ` AND ${liveStewardCondition({
      group: 'owning_group.id',
      account: `${input.account}::uuid`,
      roles: "ARRAY['owner', 'manager']::text[]",
      assumeMembership: assumed,
    })}`
    : '';
  return `EXISTS (SELECT 1 FROM principals owning_group
              WHERE owning_group.id = ${input.owner}
                AND owning_group.kind = 'group'
                AND owning_group.status = 'active'
                AND (
                  EXISTS (
                    SELECT 1 FROM group_members owning_group_member
                      JOIN principals owning_group_account
                        ON owning_group_account.id = owning_group_member.account_principal_id
                       AND owning_group_account.status = 'active'
                     WHERE owning_group_member.group_id = owning_group.id
                       AND owning_group_account.id = ${input.account}::uuid${realEdit}
                  )
                  OR (
                    owning_group.id = ${assumed.groupParam}::uuid
                    AND ${assumedAccountActive}${assumedEdit}
                  )
                ))`;
}

export function intendedAssigneeGroupMemberCondition(groupExpr: string, account: string): string {
  return `EXISTS (SELECT 1 FROM principals ia_g JOIN group_members ia_gm ON ia_gm.group_id = ia_g.id WHERE ia_g.id = ${groupExpr} AND ia_g.kind = 'group' AND ia_g.status = 'active' AND ia_gm.account_principal_id = ${account})`;
}

export function roleGroupMemberCondition(groupExpr: string, account: string): string {
  return `EXISTS (SELECT 1 FROM principals rg_g JOIN group_members rg_gm ON rg_gm.group_id = rg_g.id JOIN principals rg_a ON rg_a.id = rg_gm.account_principal_id WHERE rg_g.id = ${groupExpr} AND rg_g.kind = 'group' AND rg_g.status = 'active' AND rg_a.status = 'active' AND rg_a.parent_principal_id IS NULL AND rg_gm.account_principal_id = ${account})`;
}
