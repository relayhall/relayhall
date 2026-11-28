/**
 * KnowledgeOwnAudience.ts — whose searches and reads a knowledge figure counts
 * when it is not the administrator estate: the ONE definition both knowledge
 * figure reads share (F14 Knowledge pages, design ratified as E497; owner
 * rulings E563, E574 and E575, the F14 design's amendment lines 2, 4 and 5):
 *
 *   GET /knowledge-source-statistics   the status panel's recorded figures
 *                                      (services/KnowledgeStatistics.ts)
 *   GET /knowledge-source-status/:id   the Sources tab's per-source line
 *                                      "your searches and reads of this
 *                                      source" (services/KnowledgeSourceStatus.ts)
 *
 * TWO OWN ARMS, chosen by the SERVER from the principal the authentication
 * resolved, never from a request parameter:
 *
 *   account    a login session of a parentless Account (a person or a service
 *              Account): the rows of the Account itself AND of its own
 *              Connectors and Agents, the subtree read from the stored
 *              principal chain (`accountSubtreeSql`): the Account, the
 *              principals whose parent it is, and theirs, to the chain's depth
 *              bound. Never a principal under another Account, never one it
 *              does not parent.
 *   principal  every other caller (a Connector, an Agent, a session that
 *              resolved to a parented principal): only the rows its OWN
 *              principal wrote, never its Account's, its parent's or a
 *              sibling's.
 *
 * CONNECTORS AND AGENTS ONLY (owner ruling E577, a generic principal-type
 * rule): below the Account the walk follows only principals whose kind is a
 * Connector (`service`) or an Agent (`agent`). Any other principal kind that a
 * chain may hold under an Account (a person, a Group) is not the Account's own
 * Connector or Agent, so neither it nor anything under it is counted. The rule
 * names principal kinds only: no flag, id, date or name of any one install.
 *
 * HISTORY, NOT ACCESS (owner ruling E575): the walk does not filter on a
 * principal's status. A revoked, disabled or terminated Connector's or Agent's
 * past searches stay in its parent Account's own view; the credential can no
 * longer search, and the record stays visible to its Account.
 *
 * Any later narrowing of the walk for both reads lands HERE, once.
 */
import { MAX_CHAIN_DEPTH } from './DelegationService';

export type OwnAudience =
  | { kind: 'account'; accountId: string }
  | { kind: 'principal'; principalId: string };

/** The arm of a figure read: the estate (no caller filter) or one of the two own arms. */
export type CallerArm = 'estate' | OwnAudience['kind'];

/**
 * The deepest level below an Account in its delegation chain (Account ->
 * Connector -> Agent: the Account is level 0, an Agent at most level 2).
 */
export const ACCOUNT_SUBTREE_DEPTH = MAX_CHAIN_DEPTH - 1;

/** The principal kinds of an Account's own chain below it (E577): its Connectors and its Agents. */
export const ACCOUNT_CHAIN_KINDS: readonly string[] = ['service', 'agent'];

/**
 * The principals of an Account's own delegation subtree (E563): the Account
 * at `param`, only when it is parentless, then every principal whose parent is
 * already in the subtree and whose kind is a Connector or an Agent (E577), to
 * ACCOUNT_SUBTREE_DEPTH, whatever its status (E575). UNION, so nothing repeats.
 */
export function accountSubtreeSql(param: string): string {
  return `WITH RECURSIVE subtree AS (
      SELECT p.id, 0 AS depth FROM principals p WHERE p.id = ${param} AND p.parent_principal_id IS NULL
      UNION
      SELECT c.id, s.depth + 1 FROM subtree s JOIN principals c ON c.parent_principal_id = s.id WHERE s.depth < ${ACCOUNT_SUBTREE_DEPTH}
        AND c.kind IN (${ACCOUNT_CHAIN_KINDS.map((kind) => `'${kind}'`).join(', ')})
    ) SELECT subtree.id FROM subtree`;
}

/** The caller filter of an arm on `column`, with the caller's principal at `param`; none for the estate. */
export function callerFilterSql(arm: CallerArm, column: string, param: string): string {
  if (arm === 'principal') return `\n   AND ${column} = ${param}`;
  if (arm === 'account') return `\n   AND ${column} IN (${accountSubtreeSql(param)})`;
  return '';
}

/** The bound value of an own arm's filter: the Account or the caller's own principal. */
export function ownAudienceParam(audience: OwnAudience): string {
  return audience.kind === 'account' ? audience.accountId : audience.principalId;
}

/** The fields of the authenticated principal this decision reads. */
export interface ResolvedPrincipal {
  id?: unknown;
  kind?: unknown;
  parentPrincipalId?: unknown;
}

/**
 * A parentless Account (a person or a service Account): the only principal
 * whose own view is its delegation subtree. Read from the principal the
 * authentication resolved, never from the request.
 */
export function isTopLevelAccount(principal: ResolvedPrincipal | undefined | null): boolean {
  return Boolean(principal) && principal!.parentPrincipalId === null && ['human', 'service'].includes(String(principal!.kind));
}

/**
 * The own arm of a LOGIN SESSION that is not the estate: its Account's subtree
 * for a parentless Account, else only its own principal's rows. The caller has
 * already checked that the principal resolved. An rh_ bearer never comes here:
 * a credential reads its own principal's rows only, always.
 */
export function sessionOwnAudience(principal: ResolvedPrincipal & { id: unknown }): OwnAudience {
  if (isTopLevelAccount(principal)) return { kind: 'account', accountId: String(principal.id) };
  return { kind: 'principal', principalId: String(principal.id) };
}
