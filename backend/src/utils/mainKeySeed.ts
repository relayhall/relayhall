// The seed of an appointed Main's keys (F2-MAIN E697, E703, E717; RF-4
// review items 4.1-4.3), in ONE place: the seed helper, the narrowing of a new
// key, rotation, the edit of a Main key and the OAuth Main transition review
// all read these definitions. No database access here.
import { delegableScopes, scopesForRole } from './identityScopes';

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

/**
 * Review 4.3: the stamp a key carries once its narrowing has been decided (by
 * a seed, by the narrowing of a new key on an appointed Main, or by an edit of
 * an appointed Main's key). The E697 seed script never touches a stamped key,
 * so a scope the owner lifted stays lifted when the script runs again. The
 * stamp is written once and never moved (COALESCE keeps the first instant).
 */
export const SEEDED_STAMP_KEY = 'narrowed_scopes_seeded_at';
export const SEEDED_STAMP_SQL =
  `jsonb_set(COALESCE(metadata, '{}'::jsonb), '{${SEEDED_STAMP_KEY}}', COALESCE(metadata -> '${SEEDED_STAMP_KEY}', to_jsonb(clock_timestamp())))`;

/**
 * Owner ruling E776: on an unstamped key, the scopes a role promotion added to
 * its narrowing. Such a narrowing was nobody's decision about the key, so the
 * E697 seed still seeds the key.
 */
export const PROMOTION_NARROWED_KEY = 'promotion_narrowed_scopes';

/**
 * The scope set an appointed Main's key could ever derive from its Account
 * role: the role's whole delegable set. A seed or a new key's narrowing is
 * measured against THIS, never against today's own() of the Connector, so a
 * later own() widening, or the own() bypass of an OAuth Main transition,
 * cannot open a scope the key did not store (E717, E703, review 4.1).
 */
export function mainRoleBase(accountRole: string | null | undefined): string[] {
  return delegableScopes(scopesForRole(accountRole ?? null));
}

/**
 * THE ONE DEFINITION of the E697/E717 seed of one key (the seed helper and the
 * OAuth Main transition review's preview both call it). Null when the key is
 * not seeded: pinned `mcp` (it derives in full, E717), holding `holds:write`
 * (never derives), or OAuth-issued (its narrowing is the transition receipt's,
 * design 3.3). Otherwise the key's next narrowing: its existing narrowing plus
 * every role scope it does not store, so it holds its stored list (E717).
 */
export function mainKeySeedNarrowing(
  row: { transport?: unknown; scopes?: unknown; narrowed_scopes?: unknown; metadata?: unknown; credential_type?: unknown },
  accountRole: string | null | undefined,
): string[] | null {
  if (String(row.transport ?? 'any') === 'mcp') return null;
  const stored = parseJson<string[]>(row.scopes, []);
  if (stored.includes('holds:write')) return null;
  const metadata = parseJson<Record<string, unknown>>(row.metadata, {});
  if (row.credential_type === 'oauth_access_token' || metadata.issued_by === 'oauth') return null;
  const existing = parseJson<string[]>(row.narrowed_scopes, []);
  return [...new Set([...existing, ...mainRoleBase(accountRole).filter((scope) => !stored.includes(scope))])];
}

/**
 * Owner rulings E755, E773, E776: the scopes a role promotion adds to this live
 * credential's narrowing (THE ONE DEFINITION; AuthorityEditExecutor
 * .narrowMainKeysOnPromotion reads it). Every live credential of an appointed
 * Main is covered, stamped or not: a key never gains scopes through a role
 * change. A key holding `holds:write` never derives, so only what it stores can
 * reach it; a key that holds nothing else gets no narrowing at all.
 */
export function promotionNarrowing(
  row: { scopes?: unknown; narrowed_scopes?: unknown },
  gained: readonly string[],
): string[] {
  const stored = parseJson<string[]>(row.scopes, []);
  const existing = parseJson<string[]>(row.narrowed_scopes, []);
  const reachable = stored.includes('holds:write') ? gained.filter((scope) => stored.includes(scope)) : gained;
  return reachable.filter((scope) => !existing.includes(scope));
}

/**
 * The credential's metadata after a promotion narrowed `added` on it. An
 * unstamped key records what the promotion added, so the E697 seed can tell a
 * promotion's narrowing from a decided one (narrowingDecided). A stamped key is
 * already decided, so it records nothing.
 */
export function metadataAfterPromotion(
  row: { metadata?: unknown },
  added: readonly string[],
): Record<string, unknown> {
  const metadata = parseJson<Record<string, unknown>>(row.metadata, {});
  if (metadata[SEEDED_STAMP_KEY] !== undefined) return metadata;
  const earlier = parseJson<string[]>(metadata[PROMOTION_NARROWED_KEY], []);
  return { ...metadata, [PROMOTION_NARROWED_KEY]: [...new Set([...earlier, ...added])] };
}

/**
 * Whether this key's narrowing was decided, so the E697 seed never touches it
 * and a scope the owner lifted stays lifted: it carries the seeded stamp, or it
 * has a narrowing beyond what a promotion added. A key whose only narrowing is
 * a promotion's was never seeded, and E697 still seeds it.
 */
export function narrowingDecided(row: { narrowed_scopes?: unknown; metadata?: unknown }): boolean {
  const metadata = parseJson<Record<string, unknown>>(row.metadata, {});
  if (metadata[SEEDED_STAMP_KEY] !== undefined) return true;
  const fromPromotion = parseJson<string[]>(metadata[PROMOTION_NARROWED_KEY], []);
  return parseJson<string[]>(row.narrowed_scopes, []).some((scope) => !fromPromotion.includes(scope));
}

/**
 * Owner ruling E773 (THE ONE DEFINITION; AuthorityEditExecutor reads it): the
 * narrowing an edit writes on an appointed Main's key that it takes off
 * `holds:write`. Such a key never derived, so the edit measured it on its
 * stored list; once off `holds:write` it derives its Account role, and with no
 * narrowing it would hold the whole role. The narrowing is the role base minus
 * the requested scopes, so the key holds what the edit requested, switch on or
 * off. An earlier narrowing stays, except on a scope the edit adds beyond the
 * stored list: that one the edit classified as a widening and decided. A scope
 * the key already stored kept its narrowing in that classification, so the
 * edit does not lift it (a key never gains scopes without an explicit
 * widening). Null when the key does not hold `holds:write` or the edit keeps it.
 */
export function holdsWriteExitNarrowing(
  row: { scopes?: unknown; narrowed_scopes?: unknown },
  requested: readonly string[],
  accountRole: string | null | undefined,
): string[] | null {
  const stored = parseJson<string[]>(row.scopes, []);
  if (!stored.includes('holds:write') || requested.includes('holds:write')) return null;
  const decidedWidening = requested.filter((scope) => !stored.includes(scope));
  const existing = parseJson<string[]>(row.narrowed_scopes, []).filter((scope) => !decidedWidening.includes(scope));
  return [...new Set([...existing, ...mainRoleBase(accountRole).filter((scope) => !requested.includes(scope))])].sort();
}

/** Rotation copies the narrowing, so the successor of an unseeded promoted key carries its record too. */
export function carriedPromotionRecord(metadata: unknown): Record<string, unknown> {
  const recorded = parseJson<Record<string, unknown>>(metadata, {})[PROMOTION_NARROWED_KEY];
  return recorded === undefined ? {} : { [PROMOTION_NARROWED_KEY]: recorded };
}
