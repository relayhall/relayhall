import { liveStewardRows } from './liveStewardCondition';

export const APPROVAL_KINDS = ['agent-mint', 'grant', 'credential', 'authority-edit', 'change'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
/** The kinds an administrator session decides and sees in full (clause 6).
 * E43 Q1 extended the administrator arm to EVERY kind decided on /approvals,
 * agent-mint included (D-01); §6.1's deciders for agent-mint stay beside it. */
export const ADMINISTRATOR_DECIDED_KINDS: readonly ApprovalKind[] = [...APPROVAL_KINDS];

/**
 * THE APPROVALS SELF-SCOPE, as a SQL conjunct over the approvals alias
 * `alias` (§6.1/§9.1; AZ-A9 clause 6). `list()` reads through it, and so does
 * the notification history's approval arm (card b1e3b16d, hub lane L2), and
 * FeedEventService's session-only approval filter (E1058), so none can disagree
 * on which approvals a session may see: root sees every item (null: no conjunct);
 * any other session sees the items whose requester lies in its own subtree,
 * itself included; an administrator session additionally sees every item of the
 * kinds it decides.
 */
export function approvalSelfScopeCondition(
  viewer: { principalId: string; isRoot: boolean; isAdministrator?: boolean },
  params: unknown[],
  alias = 'a',
  offset = 0,
): string | null {
  if (viewer.isRoot) return null;
  params.push(viewer.principalId);
  const viewerParam = `$${offset + params.length}`;
  const subtree = approvalSubtreeCondition(alias, viewerParam);
  if (viewer.isAdministrator) {
    params.push([...ADMINISTRATOR_DECIDED_KINDS]);
    return `(${subtree} OR ${alias}.kind = ANY($${offset + params.length}::text[]))`;
  }
  return `(${subtree} OR ${changeOwnerScopeCondition(alias, viewerParam)} OR ${toolManagerScopeCondition(alias, viewerParam)})`;
}

/**
 * THE CHAIN (My requests design v0.2 section 2, card aa3f2a58): the approvals
 * whose requester is the principal bound to `viewerParam` or a descendant of it
 * by `parent_principal_id` (an Account, its Connectors, their Agents), read
 * live. It is the ONE copy of the subtree text: the self-scope above and the
 * My requests read (`view=mine`, the bearer `scope=subtree` status) both call
 * it, so the two cannot drift. It carries no administrator, root,
 * scoped-decider or Tool-manager arm.
 */
export function approvalSubtreeCondition(alias: string, viewerParam: string): string {
  return `${alias}.requester_principal_id IN (
        WITH RECURSIVE subtree AS (
          SELECT id FROM principals WHERE id = ${viewerParam}
          UNION ALL
          SELECT p.id FROM principals p JOIN subtree s ON p.parent_principal_id = s.id
        ) SELECT id FROM subtree)`;
}

/**
 * THE SCOPED-DECIDER ARM (change-request design section 5.6, B1; card
 * 502fb19e S2), by CONTAINMENT so that no object outside the viewer's scope is
 * disclosed.
 */
export function changeOwnerScopeCondition(alias: string, viewerParam: string): string {
  const live = liveStewardRows({ group: null, account: `${viewerParam}::uuid`, roles: "ARRAY['owner', 'manager']::text[]" });
  return `(${alias}.kind = 'change'
        AND EXISTS (SELECT 1 FROM approval_change_objects scope_object WHERE scope_object.approval_id = ${alias}.id)
        AND NOT EXISTS (SELECT 1 FROM approval_change_objects scope_object WHERE scope_object.approval_id = ${alias}.id
          AND NOT (scope_object.owner_ids && (ARRAY[${viewerParam}::uuid] || (SELECT coalesce(array_agg(scope_live.group_id), '{}'::uuid[])
            FROM (${live}) scope_live)))))`;
}

/**
 * F9 Tool Registry v1.5 (§5.2, F9-R3-B2 / F9-R3-B3): active local-only Tool Managers Group
 * visibility arm restricted strictly to tool.connector.enable / tool.connector.disable.
 * Queries group_members alone (zero group_members.status, zero direct group_stewards SQL).
 */
export function toolManagerScopeCondition(alias: string, viewerParam: string): string {
  return `(${alias}.kind = 'change'
        AND ${alias}.target_type IN ('tool.connector.enable', 'tool.connector.disable')
        AND EXISTS (
          SELECT 1 FROM tool_registry_settings trs
            JOIN principals gp ON gp.id = trs.manager_group_principal_id AND gp.kind = 'group' AND gp.status = 'active'
            JOIN groups g ON g.id = gp.id AND g.identity_provider_id IS NULL AND g.external_group_ref IS NULL
           WHERE trs.id = TRUE
             AND EXISTS (SELECT 1 FROM principals vp WHERE vp.id = ${viewerParam}::uuid AND vp.kind = 'human' AND vp.status = 'active' AND NOT vp.legacy_identity AND vp.parent_principal_id IS NULL)
             AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = gp.id AND gm.account_principal_id = ${viewerParam}::uuid)
        ))`;
}
