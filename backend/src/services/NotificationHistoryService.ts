/**
 * NotificationHistoryService — shared SQL helpers for the Timeline and
 * change-request approval views (card 5854f0d6; owner rulings E44 Q4, E325,
 * E394).
 *
 * The notification history routes (`GET /tasks/notifications*`) and their
 * per-item unread writes retired in the E394 section 5 retirement release
 * (card 48095ad2). What remains here are the two exported SQL builders that
 * `TimelineService` and the change-request / Group-ownership drills share:
 *   - `APPROVAL_ACTOR_HANDLE`: withholds the decider handle on an approval row
 *     from a requester-side viewer (E325 sections 4.3 and 6);
 *   - `myWorkTaskCondition`: the "My work" task narrowing (E44 Q4; AZ-A12
 *     clause 13: Group ownership counts at the edit tier only).
 */
import { groupOwnerCondition } from '../utils/groupOwnerCondition';

/**
 * AZ-A12 clause 13 (card a9b1e69c): "My work" counts GROUP ownership at the
 * EDIT tier only — a Task whose effective account owner (its own, else its
 * Project's, the evaluator's COALESCE) is a Group in which the viewer holds a
 * live manager or owner row — so a large Group does not flood every member's
 * bell. A plain member's view of the same Task is under "Everything I can see".
 */
const MY_WORK_GROUP_OWNER =
  'COALESCE(tk.account_owner_principal_id, (SELECT my_work_project.owner_principal_id FROM projects my_work_project WHERE my_work_project.id = tk.project_id))';

/**
 * WHO ACTED ON AN APPROVAL, as the viewer's history row says it (change-request
 * design sections 4.3 and 6, ratified by owner ruling E325: the requester's view
 * never carries the decider identity). A viewer on the REQUESTER side of an item
 * — the requester is the viewer or lies in its subtree, the self-approval case
 * (a) reading — sees the handle of its own identities' acts only; every other
 * act (the decision, a lapse or revert by the board) is listed with its action
 * and time and no actor. A decider-side viewer (root, an administrator, a scoped
 * decider) keeps the handle. Every kind alike, as every requester view does.
 */
export const APPROVAL_ACTOR_HANDLE = `CASE
                 WHEN ae.actor_principal_id IN (SELECT id FROM my_subtree) THEN ae.actor_handle
                 WHEN a.requester_principal_id IN (SELECT id FROM my_subtree) THEN NULL
                 ELSE ae.actor_handle END`;

/**
 * The `my_subtree` CTE the My-work rule and the approval actor rule read: the
 * viewer's own principal (bound at `me`) and every principal whose parent
 * chain leads to it, at any depth. For an Account that is the Account, its
 * Connectors and their Agents; for a Connector, itself and its Agents; for an
 * Agent, itself. The walk goes DOWN from the viewer only, never up to a parent.
 * UNION, so a repeated row (or a legacy cycle) ends the walk.
 */
export function mySubtreeCte(me: string): string {
  return `WITH RECURSIVE my_subtree(id) AS (
        SELECT id FROM principals WHERE id = ${me}::uuid
        UNION
        SELECT c.id FROM principals c JOIN my_subtree s ON c.parent_principal_id = s.id
      )`;
}

/**
 * "MINE" on the Task surfaces (owner ruling E826, card f6325cbb): the ids of
 * the Tasks that are My work for the viewer at `me`, in ONE statement - the
 * viewer's subtree (`mySubtreeCte`) and the My-work rule below, never a copy.
 * The board, the list, the id scope, the aggregates and the Map graph all
 * narrow with it (`TaskManagerDB.buildTaskWhere`, `t.id IN (...)`), each still
 * behind the caller's own read authorization: it only narrows rows the caller
 * may already read.
 */
export function myWorkTaskIdsSql(me: string): string {
  return `${mySubtreeCte(me)}
      SELECT tk.id FROM tasks tk WHERE ${myWorkTaskCondition(me)}`;
}

/**
 * "MY WORK" for a task row (E44 Q4; AZ-A12 clause 13), over the task aliased
 * `tk`, a `my_subtree` CTE and the placeholder `me` bound to the viewer's
 * principal id. Exported (card 5854f0d6, Notifications and Timeline design
 * section 4.3): the Timeline's "My work" scope applies THIS rule, never a copy.
 */
export function myWorkTaskCondition(me: string): string {
  return `(
            tk.owner_principal_id IN (SELECT id FROM my_subtree)
         OR tk.account_owner_principal_id IN (SELECT id FROM my_subtree)
         OR tk.creator_principal_id IN (SELECT id FROM my_subtree)
         OR tk.shepherd_principal_id IN (SELECT id FROM my_subtree)
         OR tk.verifier_principal_id IN (SELECT id FROM my_subtree)
         OR ${groupOwnerCondition({ owner: MY_WORK_GROUP_OWNER, account: me, tier: 'edit' })}
         OR EXISTS (SELECT 1 FROM task_assignments ta WHERE ta.task_id = tk.id AND (
              ta.claimant_principal_id IN (SELECT id FROM my_subtree)
           OR ta.shepherd_principal_id IN (SELECT id FROM my_subtree)
           OR ta.verifier_principal_id IN (SELECT id FROM my_subtree))))`;
}
