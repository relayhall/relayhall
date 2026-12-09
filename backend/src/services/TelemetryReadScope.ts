/**
 * TelemetryReadScope — the ONE narrowing every telemetry projection read
 * carries, and the reason a projection cannot be read unnarrowed (RH-TW1c,
 * card `50e74c1d`).
 *
 * ── WHAT IT IS ──
 *
 * Design `7d5c0cdc` §5.3 makes the selectable object the **telemetry source**
 * — `(owning connector_id, source.product)` — and roots it in **the owning
 * Connector's Account**: "a grant can never match a source whose owning
 * Account lies outside the grantor's subtree". At TW1c there are no telemetry
 * grants yet (the `telemetry-contents:read` selector machinery is TW5 scope
 * and this module does not claim it exists), so the reachable narrowing is
 * the subtree root itself:
 *
 *   - `root` — the A12.1 global sentinel — reads every source;
 *   - every other caller reads exactly the sources whose `account_id` is the
 *     Account at the head of its OWN authenticated chain.
 *
 * **Administrators are narrowed like everyone else.** That is not an
 * oversight: owner ruling `623632b0` option (a) settled the same question for
 * `knowledge-contents:read` — "the selector is enforced for every NON-ROOT
 * caller, administrators included", because an arm that returns TRUE for a
 * whole ROLE is a flat estate-wide grant. A presence projection names who is
 * running which AI product, when, and how much it cost; it is a disclosure of
 * the same family, so it inherits the same rule rather than the work-plane's
 * blanket administrator arm.
 *
 * ── WHY IT IS A TYPE AND A REQUIRED PARAMETER ──
 *
 * `middleware/sharedAuthorization.ts` states the shape this follows, for the
 * Task narrowing, in its own words: the service is given the same decision
 * "as a REQUIRED parameter, so a caller that forgets it fails to compile, and
 * the service stays ignorant of Express". Every method on
 * `TelemetryProjectionService` therefore takes a `TelemetryReadScope` as its
 * FIRST parameter, with no default and no optional marker. There is no
 * "unscoped" overload to reach for, no `scope?: TelemetryReadScope`, and no
 * `{ kind: 'all' }` member: the widest value in the union is `root`, and only
 * `telemetryReadScopeFor` can produce it — from the sentinel scope, never from
 * a role, a handle or a header.
 *
 * ── FAIL CLOSED ──
 *
 * `telemetryReadScopeFor` returns `null` — never a scope — for a caller it
 * cannot place: unauthenticated, or authenticated with no resolvable Account.
 * A null is a refusal at the route, not a wide read. The union has no member
 * that means "everything I could not narrow".
 *
 * ── READ SCOPE STRING ──
 *
 * There is deliberately NO `telemetry:read`. Design §5.3: "Tier 0/1 events and
 * rollups ride existing read scopes", and A17.7's condition is that no
 * `telemetry:read` exists — `telemetryFrames.test.ts` asserts its absence from
 * `ALL_SCOPES` and this card does not disturb that. The existing read scope
 * these surfaces ride is `services:read`, because the object they are about IS
 * a registry row: per `utils/connectorRegistry.ts` a Connector is "a `services`
 * row with `kind = 'connector'` whose REQUIRED `principal_id` names the acting
 * principal". The scope-map rules live in `utils/scopeMap.ts`; the row-level
 * narrowing lives here, and the two are not substitutes for one another — the
 * scope is the ceiling, this is the subtree.
 */
import type { AuthorizationActor } from './AuthorizationService';

/**
 * The narrowing, as a closed union.
 *
 * `root` is the A12.1 sentinel and nothing else; `account` names ONE Account
 * principal. There is no third member, so "read everything" is not expressible
 * by any caller that is not root.
 */
export type TelemetryReadScope =
  | { readonly kind: 'root' }
  | { readonly kind: 'account'; readonly accountId: string };

/** A rendered SQL fragment plus the parameters it binds, offset-aware. */
export interface TelemetryScopeSql {
  readonly sql: string;
  readonly params: unknown[];
}

/**
 * The Account at the head of an authenticated chain, or the acting principal
 * when there is no chain.
 *
 * The chain arrives ACTING FIRST and Account last (`middleware/auth.ts` builds
 * it from `DelegationService.resolveChain`), which is the same ordering
 * `TelemetryPrincipalService.derive` reads on the WRITE side — the read side
 * takes the head of the same chain so a Connector reads back exactly the
 * Account its own events were written under.
 *
 * A caller with no delegation chain is Account-plane: it IS its own Account.
 * That is the ordinary signed-in person, and it is why a human sees their own
 * Connectors' sources without any grant.
 */
export function accountAtHeadOfChain(actor: AuthorizationActor): string | null {
  const links = actor.delegation?.links ?? null;
  if (links && links.length > 1 && !links[0].legacyIdentity) {
    const head = links[links.length - 1];
    if (head?.principalId) return String(head.principalId);
  }
  return actor.principalId ? String(actor.principalId) : null;
}

/**
 * Derive the scope, or refuse.
 *
 * `null` means REFUSE. It is returned for an unauthenticated caller and for an
 * authenticated one whose Account cannot be resolved, and the route turns it
 * into a 403 — the union deliberately offers nothing wider to fall back on.
 */
export function telemetryReadScopeFor(actor: AuthorizationActor): TelemetryReadScope | null {
  if (!actor.authenticated) return null;
  // A12.1: the global sentinel, and ONLY the sentinel. Not a role, not a
  // handle — `AuthorizationService.sqlCondition` reads the same field the same
  // way, so root-ness cannot mean two things in one deployment.
  if (actor.scopes?.includes('root')) return { kind: 'root' };
  const accountId = accountAtHeadOfChain(actor);
  if (!accountId) return null;
  return { kind: 'account', accountId };
}

/**
 * ── WHOSE SESSIONS: "MINE" OR "ALL I MAY SEE" (card 89796bca, owner ruling E1432) ──
 *
 * The Sessions list, its counts and the presence read take one more request
 * choice, `whose`: `mine` (the default, by omission) is the sessions of the
 * Account at the head of the caller's own chain; `all` is everything the
 * caller's scope above already reaches. The choice can only NARROW: it never
 * produces a scope wider than the one `telemetryReadScopeFor` derived, and it
 * adds no member to the union, so owner ruling 623632b0 ("no third member")
 * holds. Only a `root` scope has anything to narrow, so only root can widen
 * by asking for `all`; for every other caller `mine` and `all` are the same
 * set, and the answer says so (`whose: 'mine'`, `canWiden: false`).
 *
 * Root-ness is read from the A12.1 sentinel in the scope, never from the
 * transport. A bearer is not root because no credential is ISSUED with root
 * (an Account's own credential is refused root at issue, and every parented
 * principal has root stripped live); a parentless credential that nonetheless
 * carried root would be treated as root here, exactly as by
 * `telemetryReadScopeFor`. The truth-table test pins that row.
 */
export type TelemetryWhose = 'mine' | 'all';

/** The values `whose` accepts, in the order the help names them. */
export const TELEMETRY_WHOSE_VALUES: readonly TelemetryWhose[] = Object.freeze(['mine', 'all'] as const);

/** The result of {@link telemetryScopeForWhose}: the scope to read under and what to report. */
export interface TelemetryWhoseScope {
  /** The narrowing the read runs under: never wider than the input scope. */
  readonly scope: TelemetryReadScope;
  /** The EFFECTIVE choice: `all` only when the caller is root and asked for it. */
  readonly whose: TelemetryWhose;
  /** True only for a root caller: the switch changes nothing for anyone else. */
  readonly canWiden: boolean;
  /** The caller's own Account (the chain head), or null when it has none. */
  readonly ownAccountId: string | null;
}

/**
 * The request value, by SHAPE: absent → `mine`; exactly `mine` or `all` → that
 * value; anything else (another spelling, an empty string, the parameter
 * repeated) → null, which the route answers 400 INVALID_SESSION_WHOSE before
 * anything is read. A refusal about the request, never about a row.
 */
export function parseTelemetryWhose(raw: unknown): TelemetryWhose | null {
  if (raw === undefined) return 'mine';
  if (raw === 'mine' || raw === 'all') return raw;
  return null;
}

/**
 * Narrow `scope` to the caller's choice. Narrow-only: the result is `root`
 * only when the input is `root` AND `whose` is `all`. `null` means refuse
 * (a root caller asking for its own Account when it resolves to none), and the
 * route answers it with the same 403 as an unplaceable caller.
 */
export function telemetryScopeForWhose(
  scope: TelemetryReadScope,
  actor: AuthorizationActor,
  whose: TelemetryWhose,
): TelemetryWhoseScope | null {
  const canWiden = scope.kind === 'root';
  const ownAccountId = actor.authenticated ? accountAtHeadOfChain(actor) : null;
  if (scope.kind === 'account') {
    return { scope, whose: 'mine', canWiden, ownAccountId: scope.accountId };
  }
  if (whose === 'all') return { scope, whose: 'all', canWiden, ownAccountId };
  if (!ownAccountId) return null;
  return { scope: { kind: 'account', accountId: ownAccountId }, whose: 'mine', canWiden, ownAccountId };
}

/**
 * Render the narrowing against an `account_id` column expression.
 *
 * `column` is a column reference this module's callers write as a literal —
 * never caller text. Parameters start at `paramOffset`, in the same convention
 * `AuthorizationService.sqlCondition` uses, so a projection query can compose
 * this with its own placeholders.
 */
export function renderTelemetryScopeSql(
  scope: TelemetryReadScope,
  column: string,
  paramOffset: number,
): TelemetryScopeSql {
  if (scope.kind === 'root') return { sql: 'TRUE', params: [] };
  return { sql: `${column} = $${paramOffset}`, params: [scope.accountId] };
}

/** A stable, loggable label. Carries no Account identifier for the root arm. */
export function describeTelemetryReadScope(scope: TelemetryReadScope): string {
  return scope.kind === 'root' ? 'root' : `account:${scope.accountId}`;
}
