/**
 * Path normalization for CLI hand-off binding (CLI step-up design §4.4 item 3,
 * N7; slice CS-2). Dependency-free on purpose: the `rhca_` branch of
 * `middleware/auth.ts` imports it, and the authentication middleware must not
 * pull the act registry's service imports into its own load.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The server's normalized path (N7): Express routes case-insensitively and
 * tolerates one trailing slash, so both are folded before any comparison. A
 * path carrying a query, a fragment, a percent escape, a doubled slash or
 * anything outside the route alphabet normalizes to null and therefore
 * matches nothing.
 */
export function normalizeHandoffPath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length === 0 || path.length > 512) return null;
  if (!/^\/[A-Za-z0-9/_-]*$/.test(path) || path.includes('//')) return null;
  const folded = path.toLowerCase();
  return folded.length > 1 && folded.endsWith('/') ? folded.slice(0, -1) : folded;
}

/** The read hand-off's route set (C2b): `GET /approvals` and `GET /approvals/:id`, nothing else. */
export function readHandoffAdmits(method: string, path: string): boolean {
  if (method !== 'GET') return false;
  const normalized = normalizeHandoffPath(path);
  if (!normalized) return false;
  if (normalized === '/approvals') return true;
  const match = /^\/approvals\/([0-9a-f-]{36})$/.exec(normalized);
  return Boolean(match && UUID.test(match[1]));
}
