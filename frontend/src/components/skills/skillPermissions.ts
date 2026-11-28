/**
 * THE SKILL PAGE'S NAMED PANEL GUARDS (design SK-S2, section 6.2).
 *
 * Each guard is a necessary condition mirrored from a server predicate, at
 * most as wide as the server's ceiling; none grants anything, and the server
 * still decides every act and every row. A panel or control narrower than the
 * page mounts behind exactly one of these. While the session's principal is
 * unresolved, `scopes` is undefined and every scope guard is false (fail
 * closed, rule 6.1.4).
 *
 * Owner ruling E988, Q-A A: a control a session can never use is hidden.
 */

import type { SkillVersion } from '../../types/skill';

type Scopes = string[] | null | undefined;

const has = (scopes: Scopes, scope: string) => Array.isArray(scopes) && scopes.includes(scope);

/**
 * Registry administration: root or skills:admin (card d67e6990). Exactly the
 * ceiling of publish, retire, audience, owner and delete (backend
 * utils/scopeMap.ts) and the handler's `administers` (routes/skills.ts).
 */
export function administersSkills(scopes: Scopes): boolean {
  return has(scopes, 'root') || has(scopes, 'skills:admin');
}

/**
 * Drafting: root or skills:write, exactly the ceiling of create, new draft,
 * submit-review and reject. `scopesSatisfy` has no admin-implies-write rule,
 * so a skills:admin-only credential is not offered these controls: the
 * ceiling would refuse it.
 */
export function mayWriteSkills(scopes: Scopes): boolean {
  return has(scopes, 'root') || has(scopes, 'skills:write');
}

/**
 * Publish: an administrator, and never on a Version this person created (the
 * server refuses that with 409 INDEPENDENT_REVIEW_REQUIRED). Unknown identity
 * or unknown creator is false.
 */
export function mayPublishVersion(
  scopes: Scopes,
  me: { id: string } | null | undefined,
  version: Pick<SkillVersion, 'created_by_principal_id'> | null | undefined,
): boolean {
  if (!administersSkills(scopes) || !me?.id || !version?.created_by_principal_id) return false;
  return version.created_by_principal_id.toLowerCase() !== me.id.toLowerCase();
}

/** The answer of one content read (`GET …/versions/:n/content`). */
export type SkillContentAnswer =
  | { kind: 'loading' }
  | { kind: 'ready'; version: SkillVersion }
  | { kind: 'failed'; status: number; message: string };

/**
 * The content read answered 200. Server predicate: the skills:use ceiling and
 * Version visibility. NEVER derived from scopes.
 */
export function skillContentReadable(answer: SkillContentAnswer): answer is { kind: 'ready'; version: SkillVersion } {
  return answer.kind === 'ready';
}
