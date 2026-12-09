// StewardGrantService.ts — LENSES-c slice c2: THE STEWARD GRANT ARM. AUTHZ
// amendment AZ-A8 (ratified 2026-10-25 with edits 1-3 and answers 1-4), built
// on the Group-scoped route its ratification names, beside the SR-2 read
// (GET /groups/{id}/grants).
//
// THE TWO ACTS, AND NOTHING ELSE:
//   SA-1  POST /groups/{id}/grants: a LIVE owner or manager of Group G (answer
//         2: a live row through the shared fragment), on a LOGIN SESSION of a
//         human Account acting as itself, shares an object it HOLDS with G
//         and only G. The grantee is the route's Group; the body cannot name
//         one. Conditions, all of them, in this order, in ONE transaction:
//           - resourceType in {project, skill, service}   (clause 3(d))
//           - resourceId names one object, never NULL     (clause 3(b))
//           - verb in {read, write, use, invoke}          (clause 3(a))
//           - for a manager, the verb inside the write set (the manager
//             write-set ceiling, change requests section 5.1 (5))
//           - the object exists and the caller may read it now; a miss is a
//             404 that does not say which                 (clause 4)
//           - the content cap: the conferred (type, id, verb) lies in the
//             caller's live grant or Access-profile authority, decided by the
//             SAME seams the request path composes, AND the request path's
//             own point decision admits the caller to that verb on it now,
//             its role ceiling included                   (clause 2)
//           - for a Project share whose verb the request path's exact-only
//             arm carries down to the Project's Tasks (read, write), an
//             EXACT live grant source of the steward's own whose verb covers
//             that reach; a profile rule or a typed wildcard reaches no Task,
//             so it backs no such share. The exact source and the membership
//             that carries it are held FOR SHARE from this check until the
//             share commits, and the held rows are found again through the
//             cap's own seam, excludeVehicleRole included (clause 2)
//           - expiry inside the covering horizon, which for that Project
//             share is taken from the exact sources alone (clause 5)
//           - ONE step-up bound to ('group.steward_grant', the Group id)
//             (answer 1), consumed last, so no refusal spends it
//         and the row is written with origin `steward` (clause 11).
//   SA-4  DELETE /groups/{id}/grants/{grantId}: any live steward of G revokes
//         any row of origin `steward` whose grantee is G (answer 3), with ONE
//         step-up bound to ('group.steward_revoke', the Group id). A row of
//         another grantee is a 404; a manual or creation-default row on G is
//         refused by name (clause 6).
//
// WHAT IT NEVER DOES: grant to a principal or to another Group (clause 3(c));
// confer `admin` or a typed wildcard; reach a type outside the three; read the
// caller's authority from a cached scope set or a listing (clause 2); run for
// a bearer, a Connector, an Agent or MCP; admit root, an administrator or an
// operator (they hold no live row: an elevated role makes a row inert); touch
// /grants, which keeps `root` on every method (clause 12's reading). A held
// object whose access is later lost gives no NEW authority: the cap is read at
// every write. A row already written stays (clause 11's declared residue).
//
// Every refusal is a GroupError with a name, durably audited as
// `steward.refuse` after the act's transaction has rolled back.
import type { PoolClient } from 'pg';

import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import {
  AUTHORIZATION_ACTIONS, grantAllows, inheritedProjectGrantAllows, type AuthorizationActor,
} from './AuthorizationService';
import { accessProfileService, renderAuthoritySeam } from './AccessProfileService';
import { canonicalGroupId, GroupError } from './GroupService';
import {
  GRANT_VERBS, GrantError, grantService,
  type GrantRecord, type GrantResourceType, type GrantVerb,
} from './GrantService';
import { stepUpService, StepUpError } from './StepUpService';
import { auditChainFor } from '../utils/auditChain';
import { isLoginSessionKind } from '../utils/administratorSession';
import { GROUP_EDIT_TIER_ACTIONS } from '../utils/groupOwnerCondition';
import { liveStewardRows, type GroupStewardRole } from '../utils/liveStewardCondition';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The step-up acts (answer 1: one per act, bound to the Group). */
export const STEWARD_GRANT_ACT = 'group.steward_grant';
export const STEWARD_REVOKE_ACT = 'group.steward_revoke';

/** Clause 3(d): the three resource types the owner named that exist. */
export const STEWARD_GRANT_RESOURCE_TYPES: readonly GrantResourceType[] = ['project', 'skill', 'service', 'tool'];
/** Clause 3(a) and SA-1(ii): every grant verb but `admin`. */
export const STEWARD_GRANT_VERBS: readonly GrantVerb[] = ['read', 'write', 'use', 'invoke'];

export const STEWARD_GRANT_REQUIRES_SESSION = 'STEWARD_GRANT_REQUIRES_SESSION';
export const STEWARD_GRANT_REQUIRES_STEWARD = 'STEWARD_GRANT_REQUIRES_STEWARD';

export type StewardAct = 'grant.create' | 'grant.revoke';
export type StewardStanding = 'group-owner' | 'group-manager';

export interface StewardCaller {
  authMethod: string | undefined;
  principalId: string | null;
  /** The acting chain's length; an Account acting as itself has at most one link. */
  chainLength: number;
}

/** One live source the cap found (clause 5: `capSources`). */
export interface CapSource {
  kind: 'grant' | 'profile';
  id: string;
  /** NULL contributes infinity to the horizon (a profile rule has no expiry column). */
  expiresAt: string | null;
  /** The source verb the seam matched (one of `sourceVerbsFor(verb)`). */
  verb: GrantVerb;
  /** A grant row naming this one object (never a typed wildcard, never a profile rule). */
  exact: boolean;
}

/** What the grant row's own audit row carries for a steward-written row. */
export interface StewardGrantContext {
  standing: StewardStanding;
  groupId: string;
  stepUpTokenId: string;
  horizon: string | null;
  sources: CapSource[];
}

/**
 * The verbs a steward of `role` may confer: clause 3(a)'s four, and for a
 * manager only those inside the write set. `ceiling` is a parameter so the
 * unit suite can prove the manager arm reads it (with today's write set the
 * intersection equals the four).
 */
export function stewardGrantVerbsFor(
  role: GroupStewardRole,
  ceiling: readonly string[] = GROUP_EDIT_TIER_ACTIONS,
): GrantVerb[] {
  return STEWARD_GRANT_VERBS.filter((verb) => role === 'owner' || ceiling.includes(verb));
}

/**
 * The covering horizon (clause 5): the LATEST expiry among the live sources,
 * NULL (infinity) when any source has none. Undefined when there is no
 * source at all, which the cap has already refused.
 */
export function coveringHorizon(
  sources: ReadonlyArray<Pick<CapSource, 'expiresAt'> & Partial<CapSource>>,
): string | null | undefined {
  if (sources.length === 0) return undefined;
  if (sources.some((source) => source.expiresAt === null)) return null;
  return sources
    .map((source) => new Date(String(source.expiresAt)))
    .reduce((latest, next) => (next.getTime() > latest.getTime() ? next : latest))
    .toISOString();
}

/** Whether a requested expiry lies inside the horizon: NULL only under an infinite one. */
export function withinHorizon(expiresAt: string | null, horizon: string | null): boolean {
  if (horizon === null) return true;
  if (expiresAt === null) return false;
  return new Date(expiresAt).getTime() <= new Date(horizon).getTime();
}

const SEAM_HEAD = 'EXISTS (SELECT 1 ';

/**
 * THE PROJECTION CHANGE (clause 5; design B-L6a): a Boolean seam
 * `EXISTS (SELECT 1 <body>)` becomes `SELECT <projection> <body>`. The body,
 * every join and WHERE term included, is the seam's own text, byte for byte;
 * a seam of any other shape fails closed here rather than being re-written.
 */
export function sourcesFromSeam(existsSql: string, projection: string): string {
  if (!existsSql.startsWith(SEAM_HEAD) || !existsSql.endsWith(')')) {
    throw new Error('steward cap: the authority seam no longer has the EXISTS (SELECT 1 ...) shape');
  }
  return `SELECT ${projection} ${existsSql.slice(SEAM_HEAD.length, -1)}`;
}

/** The source verbs the request path admits for an action (`grantAllows`), in GRANT_VERBS order. */
export function sourceVerbsFor(verb: GrantVerb): GrantVerb[] {
  return GRANT_VERBS.filter((source) => grantAllows(source, verb));
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * `capSources` (clause 2 and clause 5): every LIVE grant row and published
 * Access-profile rule through which `principalId` holds `verb` on
 * (`resourceType`, `resourceId`), read at the write. It composes the two
 * seams the request path composes in `AuthorizationService.sqlCondition`'s
 * object-authority core - `activeGrantCondition` (with `excludeVehicleRole`,
 * as there) and `activeProfileCondition` - once per source verb the request
 * path admits for the action, rendered against the resource shape the shared
 * predicate uses (`AuthorizationRepository.sqlResource`), with the resource id
 * BOUND as a parameter. Only the projection changes. No cached scope set, no
 * listing of sources, no second predicate.
 */
export async function capSources(
  q: Queryable, principalId: string, resourceType: GrantResourceType, resourceId: string, verb: GrantVerb,
): Promise<CapSource[]> {
  const { from, resource } = authorizationRepository.sqlResource(resourceType);
  const params: unknown[] = [resourceId];
  const parts: string[] = [];
  for (const source of sourceVerbsFor(verb)) {
    const grant = grantService.activeGrantCondition(params.length + 1, { excludeVehicleRole: true });
    // `exact`: the seam admits a grant row whose resource_id is this object
    // or NULL (the typed wildcard), so a non-NULL resource_id IS the exact
    // coordinate the request path's exact-only arm reads.
    parts.push(sourcesFromSeam(renderAuthoritySeam(grant.sql, resource.id, resource.project),
      "'grant'::text AS kind, g.id::text AS source_id, g.expires_at AS expires_at, g.verb::text AS source_verb,"
      + ' (g.resource_id IS NOT NULL) AS exact'));
    params.push(...grant.bind(principalId, resourceType, source));
    const profile = accessProfileService.activeProfileCondition(params.length + 1);
    parts.push(sourcesFromSeam(renderAuthoritySeam(profile.sql, resource.id, resource.project),
      `'profile'::text AS kind, apr.id::text AS source_id, NULL::timestamptz AS expires_at, $${params.length + 3}::text AS source_verb,`
      + ' FALSE AS exact'));
    params.push(...profile.bind(principalId, resourceType, source));
  }
  const result = await q.query(
    `SELECT DISTINCT cap_source.kind, cap_source.source_id, cap_source.expires_at, cap_source.source_verb, cap_source.exact
       FROM ${from}
       CROSS JOIN LATERAL (${parts.join(' UNION ALL ')}) cap_source
      WHERE ${resource.id} = $1::uuid
      ORDER BY cap_source.kind, cap_source.source_id, cap_source.source_verb`,
    params,
  );
  return result.rows.map((row: any) => ({
    kind: row.kind,
    id: String(row.source_id),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : new Date(row.expires_at).toISOString(),
    verb: row.source_verb as GrantVerb,
    exact: row.exact === true,
  }));
}

/**
 * Whether a Project share of `verb` reaches BELOW the Project: the request
 * path's one exact-only arm (`inheritedProjectGrantAllows`, the Project to
 * Task arm) carries an exact live Project grant of this verb to some action on
 * the Project's Tasks. The arm reads exact grant rows only - no Access-profile
 * rule and no typed wildcard - and every row this act writes is exact, so such
 * a share must stand on an exact grant of the steward's own (probe Q7).
 * Derived from the request path's own function, never a copied verb list.
 */
export function shareNeedsExactSource(resourceType: GrantResourceType, verb: GrantVerb): boolean {
  return resourceType === 'project' && AUTHORIZATION_ACTIONS.some((action) => inheritedProjectGrantAllows(verb, action));
}

/**
 * Whether an exact Project grant of `sourceVerb` reaches every Task action an
 * exact Project grant of `verb` reaches, by the same function: the steward's
 * own reach below the Project must cover what the share gives the Group.
 */
export function coversTaskReach(sourceVerb: GrantVerb, verb: GrantVerb): boolean {
  return AUTHORIZATION_ACTIONS.every((action) => !inheritedProjectGrantAllows(verb, action)
    || inheritedProjectGrantAllows(sourceVerb, action));
}

/** The cap's sources that can back a share needing an exact source: exact grant rows covering its Task reach. */
export function exactSourcesFor(verb: GrantVerb, sources: readonly CapSource[]): CapSource[] {
  return sources.filter((source) => source.kind === 'grant' && source.exact && coversTaskReach(source.verb, verb));
}

/**
 * Hold the exact sources from this check until the share commits (a grant
 * revoked, edited or handed over mid-share): each grant row FOR SHARE, and
 * for a Group grant the steward's membership row in that Group FOR SHARE. A
 * concurrent revoke, in-place edit, handover to a task-bounded role (which
 * rewrites the grant row first) or member removal therefore waits for the act.
 *
 * Then the held rows are looked up AGAIN, not column by column but through the cap's
 * OWN seam: `activeGrantCondition` with the request path's exact-only
 * coordinate and `excludeVehicleRole`, once per source verb, for this object
 * of this type, restricted to the rows this act holds. A fresh statement in
 * READ COMMITTED sees every change that committed before the lock was granted,
 * so a row that was revoked, expired, edited away from this object, re-typed,
 * moved to another grantee, or handed over to a task-bounded role is no longer
 * found. What the seam finds goes through `exactSourcesFor` (the Task-reach
 * coverage) as at the cap. Answers the sources found.
 */
export async function lockExactSources(
  q: Queryable, principalId: string, resourceType: GrantResourceType, resourceId: string, verb: GrantVerb,
  exact: readonly CapSource[],
): Promise<CapSource[]> {
  if (exact.length === 0) return [];
  const locked = (await q.query(
    `SELECT g.id::text AS id, g.grantee_type, g.grantee_id::text AS grantee_id
       FROM grants g
      WHERE g.id = ANY($1::uuid[])
      ORDER BY g.id
        FOR SHARE OF g`,
    [exact.map((source) => source.id)],
  )).rows;
  if (locked.length === 0) return [];
  const groups = locked.filter((row: any) => row.grantee_type === 'group').map((row: any) => String(row.grantee_id));
  if (groups.length > 0) {
    await q.query(
      `SELECT gm.group_id FROM group_members gm
        WHERE gm.account_principal_id = $1 AND gm.group_id = ANY($2::uuid[])
        ORDER BY gm.group_id
          FOR SHARE OF gm`,
      [principalId, groups],
    );
  }
  const { from, resource } = authorizationRepository.sqlResource(resourceType);
  const params: unknown[] = [resourceId, locked.map((row: any) => String(row.id))];
  const parts: string[] = [];
  for (const source of sourceVerbsFor(verb)) {
    const seam = grantService.activeGrantCondition(params.length + 1, { exactOnly: true, excludeVehicleRole: true });
    parts.push(sourcesFromSeam(renderAuthoritySeam(seam.sql, resource.id, resource.project),
      'g.id::text AS source_id, g.expires_at AS expires_at, g.verb::text AS source_verb')
      + ' AND g.id = ANY($2::uuid[])');
    params.push(...seam.bind(principalId, resourceType, source));
  }
  const fresh: CapSource[] = (await q.query(
    `SELECT DISTINCT held_source.source_id, held_source.expires_at, held_source.source_verb
       FROM ${from}
       CROSS JOIN LATERAL (${parts.join(' UNION ALL ')}) held_source
      WHERE ${resource.id} = $1::uuid
      ORDER BY held_source.source_id`,
    params,
  )).rows.map((row: any) => ({
    kind: 'grant' as const,
    id: String(row.source_id),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : new Date(row.expires_at).toISOString(),
    verb: row.source_verb as GrantVerb,
    exact: true,
  }));
  return exactSourcesFor(verb, fresh);
}

/** Each refusal's condition name, the `steward.refuse` row's key (v7). A
 * plain GroupError keeps the routes' one refusal envelope; the name rides
 * beside it rather than on a new error class. */
const REFUSAL_CONDITIONS = new WeakMap<GroupError, string>();

function refuse(status: number, code: string, message: string, condition: string, field?: string, details?: Record<string, unknown>): GroupError {
  const refusal = new GroupError(status, code, message, field, details);
  REFUSAL_CONDITIONS.set(refusal, condition);
  return refusal;
}

/** The 404 for an object that does not exist OR that the caller may not read: one body (clause 4). */
const TARGET_HIDDEN = () => refuse(404, 'STEWARD_GRANT_TARGET_NOT_FOUND',
  'No such object for you to share', 'target', 'resourceId');

export interface StewardGrantInput {
  resourceType?: unknown;
  resourceId?: unknown;
  verb?: unknown;
  expiresAt?: unknown;
}

export class StewardGrantService {
  /**
   * THE STANDING, inside the act's transaction: a login session (the one
   * classification); a human Account acting as itself (kind human, active,
   * parentless, not legacy, at most one chain link); a LIVE owner or manager
   * row on this Group, through the shared fragment with its row locks, so a
   * concurrent member removal or role removal waits for the act. An absent
   * Group answers the steward code, so the gate is no existence oracle.
   */
  async requireStewardStanding(
    client: Queryable, groupId: string, caller: StewardCaller, act: string,
  ): Promise<{ principalId: string; role: GroupStewardRole }> {
    if (!isLoginSessionKind(caller.authMethod)) {
      throw refuse(403, STEWARD_GRANT_REQUIRES_SESSION,
        `${act} is a login-session act (AZ-18): bearer credentials, Connectors and Agents never perform it.`, 'session');
    }
    const notSteward = () => refuse(403, STEWARD_GRANT_REQUIRES_STEWARD,
      `${act} requires a signed-in person who holds a live owner or manager role in this group`, 'steward');
    if (!caller.principalId || caller.chainLength > 1) throw notSteward();
    const self = await client.query(
      'SELECT kind, status, parent_principal_id, legacy_identity FROM principals WHERE id = $1 FOR SHARE',
      [caller.principalId],
    );
    const person = self.rows[0];
    if (!person || person.kind !== 'human' || person.status !== 'active' || person.parent_principal_id
      || person.legacy_identity) {
      throw notSteward();
    }
    const group = await client.query('SELECT 1 FROM groups WHERE id = $1 FOR SHARE', [groupId]);
    if (group.rows.length === 0) throw notSteward();
    const live = await client.query(
      liveStewardRows({ group: '$1', account: '$2', roles: "ARRAY['owner', 'manager']::text[]", lock: true }),
      [groupId, caller.principalId],
    );
    if (live.rows.length === 0) throw notSteward();
    return { principalId: caller.principalId, role: live.rows[0].role as GroupStewardRole };
  }

  /**
   * SA-1: share an object the caller holds with this Group. `authorization`
   * is the request's own actor (actorFromRequest), the one the clause 4 read
   * decision is asked for.
   */
  async create(
    groupId: string,
    input: StewardGrantInput,
    caller: StewardCaller,
    authorization: AuthorizationActor,
    stepUpToken: string,
    actor: AuditActor,
  ): Promise<{ grant: GrantRecord; standing: StewardStanding; stepUpTokenId: string }> {
    const id = canonicalGroupId(groupId);
    const client = await pool.connect();
    let standing: StewardStanding | null = null;
    try {
      await client.query('BEGIN');
      const steward = await this.requireStewardStanding(client, id, caller, 'Sharing an object with a Group');
      standing = steward.role === 'owner' ? 'group-owner' : 'group-manager';

      // Clause 3(d), (b), (a), and the manager write-set ceiling, in that order.
      if (typeof input.resourceType !== 'string'
        || !(STEWARD_GRANT_RESOURCE_TYPES as readonly string[]).includes(input.resourceType)) {
        throw refuse(422, 'STEWARD_GRANT_TYPE_REFUSED',
          `A steward shares a ${STEWARD_GRANT_RESOURCE_TYPES.join(', ')} only`, 'resource_type', 'resourceType');
      }
      const resourceType = input.resourceType as GrantResourceType;
      if (input.resourceId === undefined || input.resourceId === null) {
        throw refuse(422, 'STEWARD_GRANT_WILDCARD_REFUSED',
          'A steward shares one named object: resourceId is required (the typed wildcard is refused)', 'wildcard', 'resourceId');
      }
      if (typeof input.resourceId !== 'string' || !UUID_PATTERN.test(input.resourceId)) {
        throw refuse(422, 'INVALID_GRANT_VALUE', 'resourceId must be a full UUID', 'resource_id', 'resourceId');
      }
      const resourceId = input.resourceId.toLowerCase();
      if (typeof input.verb !== 'string' || !(STEWARD_GRANT_VERBS as readonly string[]).includes(input.verb)) {
        throw refuse(422, 'STEWARD_GRANT_VERB_REFUSED',
          `A steward shares with verb ${STEWARD_GRANT_VERBS.join(', ')} only (admin is refused)`, 'verb', 'verb');
      }
      const verb = input.verb as GrantVerb;
      if (!stewardGrantVerbsFor(steward.role).includes(verb)) {
        throw refuse(403, 'STEWARD_GRANT_CEILING_EXCEEDED',
          `A Group manager shares within the write set only: ${verb} is beyond it`, 'ceiling', 'verb');
      }
      let expiresAt: string | null;
      try {
        ({ expiresAt } = await grantService.validateGrantFields(
          { resourceType, resourceId, verb, expiresAt: input.expiresAt }, actor, 'grant.create'));
      } catch (e) {
        if (e instanceof GrantError) throw refuse(e.status, e.code, e.message, 'value', e.field);
        throw e;
      }

      // Clause 4: the object exists and the caller may read it NOW, by the
      // shared predicate; absent and unreadable answer the same 404.
      const readable = await authorizationRepository.authorizedIds(authorization, resourceType, [resourceId], 'read', client);
      if (!readable.has(resourceId)) throw TARGET_HIDDEN();

      // Clause 2: the content cap, then clause 5: the covering horizon.
      const sources = await capSources(client, steward.principalId, resourceType, resourceId, verb);
      if (sources.length === 0) {
        throw refuse(403, 'STEWARD_GRANT_CONTENT_CAP', 'A steward shares only what it holds itself', 'content_cap');
      }
      // Clause 2 and decision 2, the other half of the cap: a source the
      // steward cannot itself EXERCISE confers nothing. The request path
      // refuses an action above the actor's role ceiling before any grant or
      // profile seam is read, so a viewer holding a write grant cannot write.
      // The conferred (type, id, verb) must therefore also pass the request
      // path's own point decision for the steward - the SAME shared predicate
      // (its role and scope ceilings included), on the act's transaction - so
      // the share lies inside the intersection of the sources and what the
      // steward may do now.
      const exercisable = await authorizationRepository.authorizedIds(authorization, resourceType, [resourceId], verb, client);
      if (!exercisable.has(resourceId)) {
        throw refuse(403, 'STEWARD_GRANT_CONTENT_CAP', 'A steward shares only what it may do itself', 'content_cap_decision');
      }
      // Clause 2 and clause 5, probe Q7: a Project share whose verb reaches
      // the Project's Tasks lands as an EXACT Group grant, which the request
      // path's exact-only arm carries down to every Task of the Project. A
      // steward holding the Project through a profile rule or a typed wildcard
      // reaches none of them, so only an exact live grant of its own whose
      // verb covers that reach backs the share, held FOR SHARE until the share
      // commits and found again through the cap's own seam, and the
      // horizon is taken from those exact grants alone.
      const backing = shareNeedsExactSource(resourceType, verb)
        ? await lockExactSources(client, steward.principalId, resourceType, resourceId, verb, exactSourcesFor(verb, sources))
        : sources;
      if (backing.length === 0) {
        throw refuse(403, 'STEWARD_GRANT_CONTENT_CAP',
          'A steward shares project read or write only through an exact grant it holds on that project', 'content_cap_exact');
      }
      const horizon = coveringHorizon(backing) ?? null;
      if (!withinHorizon(expiresAt, horizon)) {
        throw refuse(422, 'STEWARD_GRANT_BEYOND_HORIZON',
          `A steward shares only for as long as its own authority lasts: expiresAt must be on or before ${horizon}`,
          'horizon', 'expiresAt', { horizon });
      }

      // A row already there is named before the step-up (the unique key carries no origin).
      const existing = await client.query(
        `SELECT 1 FROM grants WHERE grantee_type = 'group' AND grantee_id = $1
            AND resource_type = $2 AND resource_id = $3 AND verb = $4`,
        [id, resourceType, resourceId, verb],
      );
      if (existing.rows.length > 0) {
        throw refuse(409, 'GRANT_EXISTS', 'An identical grant already exists (grantee, resource, verb)', 'exists');
      }

      // Answer 1: ONE step-up, bound to the act and the Group, consumed last.
      let stepUpTokenId: string;
      try {
        const evidence = await stepUpService.consume(client, {
          token: stepUpToken,
          principalId: steward.principalId,
          action: STEWARD_GRANT_ACT,
          targetId: id,
        });
        stepUpTokenId = evidence.tokenId;
      } catch (e) {
        if (e instanceof StepUpError) throw GroupError.fromStepUp(e);
        throw e;
      }

      let grant: GrantRecord;
      try {
        grant = await grantService.create(
          { granteeType: 'group', granteeId: id, resourceType, resourceId, verb, expiresAt },
          actor, client as PoolClient, undefined,
          { standing, groupId: id, stepUpTokenId, horizon, sources: backing },
        );
      } catch (e) {
        if (e instanceof GrantError) throw refuse(e.status, e.code, e.message, 'write', e.field);
        throw e;
      }
      await client.query('COMMIT');
      return { grant, standing, stepUpTokenId };
    } catch (e) {
      await client.query('ROLLBACK');
      await this.auditRefusal('grant.create', id, standing, e, actor, {
        resourceType: typeof input.resourceType === 'string' ? input.resourceType : null,
        resourceId: typeof input.resourceId === 'string' ? input.resourceId.toLowerCase() : null,
        verb: typeof input.verb === 'string' ? input.verb : null,
      });
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * SA-4: revoke a steward-written row on this Group. The target is resolved
   * from the EXISTING row, never the request; a row whose grantee is not this
   * Group is a 404 (outside the projection); a row on this Group that a
   * steward did not write is refused by name.
   */
  async revoke(
    groupId: string,
    grantId: string,
    caller: StewardCaller,
    stepUpToken: string,
    actor: AuditActor,
  ): Promise<{ grant: GrantRecord; standing: StewardStanding; stepUpTokenId: string }> {
    const id = canonicalGroupId(groupId);
    const client = await pool.connect();
    let standing: StewardStanding | null = null;
    const target = typeof grantId === 'string' ? grantId.toLowerCase() : '';
    try {
      await client.query('BEGIN');
      const steward = await this.requireStewardStanding(client, id, caller, 'Revoking a Group share');
      standing = steward.role === 'owner' ? 'group-owner' : 'group-manager';
      if (!UUID_PATTERN.test(target)) {
        throw refuse(400, 'INVALID_GRANT_ID', 'grant id must be a full UUID', 'grant_id');
      }
      const row = await client.query(
        `SELECT origin FROM grants WHERE id = $1 AND grantee_type = 'group' AND grantee_id = $2 FOR UPDATE`,
        [target, id],
      );
      if (row.rows.length === 0) {
        throw refuse(404, 'STEWARD_GRANT_NOT_FOUND', 'No such grant on this group', 'projection');
      }
      if (row.rows[0].origin !== 'steward') {
        throw refuse(403, 'STEWARD_REVOKE_ORIGIN_REFUSED',
          'A steward revokes only grants a steward wrote; this grant was written another way (AZ-A8 clause 6)',
          'origin', undefined, { origin: row.rows[0].origin });
      }
      let stepUpTokenId: string;
      try {
        const evidence = await stepUpService.consume(client, {
          token: stepUpToken,
          principalId: steward.principalId,
          action: STEWARD_REVOKE_ACT,
          targetId: id,
        });
        stepUpTokenId = evidence.tokenId;
      } catch (e) {
        if (e instanceof StepUpError) throw GroupError.fromStepUp(e);
        throw e;
      }
      let grant: GrantRecord;
      try {
        grant = await grantService.remove(target, actor, client as PoolClient, {
          groupId: id, deciderStanding: standing, stepUpTokenId, via: 'rest',
          chain: await auditChainFor(client, steward.principalId),
        });
      } catch (e) {
        if (e instanceof GrantError) throw refuse(e.status, e.code, e.message, 'write', e.field);
        throw e;
      }
      await client.query('COMMIT');
      return { grant, standing, stepUpTokenId };
    } catch (e) {
      await client.query('ROLLBACK');
      await this.auditRefusal('grant.revoke', id, standing, e, actor, { grantId: target || null });
      throw e;
    } finally {
      client.release();
    }
  }

  /** `steward.refuse` (v7): the failing condition by name, written after the rollback. */
  private async auditRefusal(
    act: StewardAct, groupId: string, standing: StewardStanding | null, e: unknown, actor: AuditActor,
    target: Record<string, unknown>,
  ): Promise<void> {
    if (!(e instanceof GroupError)) return;
    const condition = REFUSAL_CONDITIONS.get(e) ?? (e.code === 'STEP_UP_REQUIRED' ? 'step_up' : 'other');
    await auditService.record({
      action: 'steward.refuse',
      actor,
      outcome: 'denied',
      resourceType: 'group',
      resourceId: groupId,
      metadata: {
        act, refusal: e.code, condition, groupId, standing, ...target, via: 'rest',
        chain: actor.principalId ? await auditChainFor(pool, actor.principalId) : [],
      },
    }).catch(() => undefined);
  }
}

export const stewardGrantService = new StewardGrantService();
