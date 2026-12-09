import type { DelegationActorLink } from '../services/AuthorizationService';

/**
 * Card 754c6f9f (E1190 S5; owner ruling E1212 item 4; Verifier V-19 policy
 * point): a role-bound Agent edits only its OWN role's execution profile.
 *
 * - an implementer Agent: the implementer profile only (roleProfiles.implementer,
 *   executionProfile and its Warrant/expiry keys, and the Task fields that write
 *   the implementer profile: model, thinking, effort, personalityId);
 * - a verifier Agent: roleProfiles.verifier only (its act cap already refuses
 *   every Task write; this is the second, independent layer);
 * - a shepherd Agent: the implementer's model and effort only (E1212: never
 *   the Verifier's profile, its own Shepherd profile or the Connector
 *   assignment): the Task fields model, thinking, effort, and
 *   roleProfiles.implementer carrying only model and/or effort.
 *
 * Every other caller is not decided here: the Task's account owner, the
 * Project owner and administrators are people, never Agents, and keep the
 * edit rights the ordinary write path gives them. An Agent bound to ANOTHER
 * Task, or an Agent with no bound role at all, holds no role on this one, so
 * every profile key it sends is foreign.
 *
 * Pure: reads only the acting link, the Task id of the route and the body,
 * so the refusal reveals nothing about the Task and runs before any write.
 * A role key whose value is null is left out: the write treats a null role
 * as "unchanged". Malformed roleProfiles maps are left to the writer's own
 * refusals (INVALID_ROLE_PROFILE, UNKNOWN_FIELD).
 */
export type ProfileRole = 'implementer' | 'shepherd' | 'verifier';

export interface CrossRoleProfileEdit {
  /** The request field that edits another role's profile. */
  field: string;
  /** Whose profile that field edits. */
  profileRole: ProfileRole;
  /** The acting Agent's bound role, or null when it holds no role on this Task. */
  agentRole: string | null;
}

/** Task fields whose write edits the implementer profile. */
const IMPLEMENTER_TASK_FIELDS = [
  'executionProfile', 'executionWarrantId', 'roleGrantExpiresAt',
  'model', 'thinking', 'effort', 'personalityId',
] as const;
/** Of those, the ones a Shepherd may send (E1212: model and effort). */
const SHEPHERD_TASK_FIELDS: ReadonlySet<string> = new Set(['model', 'thinking', 'effort']);
const SHEPHERD_PROFILE_FIELDS: ReadonlySet<string> = new Set(['model', 'effort']);
const PROFILE_ROLES: ReadonlySet<string> = new Set(['implementer', 'shepherd', 'verifier']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function shepherdImplementerProfile(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const fields = Object.keys(value);
  return fields.length > 0 && fields.every((field) => SHEPHERD_PROFILE_FIELDS.has(field));
}

function firstCrossRoleProfile(
  acting: Pick<DelegationActorLink, 'kind' | 'boundTaskId' | 'boundTaskRole'> | null | undefined,
  body: unknown,
  scope: { create: true } | { taskId: string },
): CrossRoleProfileEdit | null {
  if (!acting || acting.kind !== 'agent') return null;
  if (!isPlainObject(body)) return null;
  const sameTask = 'create' in scope
    ? true
    : (typeof acting.boundTaskId === 'string'
      && acting.boundTaskId.toLowerCase() === String(scope.taskId).toLowerCase());
  // V-57 C1: an Agent with no bound role (the column allows NULL) holds no
  // role on any Task, so every profile key it sends is refused.
  const agentRole = sameTask && acting.boundTaskRole ? acting.boundTaskRole : null;
  const allowed = (profileRole: ProfileRole, shepherdMay: boolean): boolean => {
    if (agentRole === 'implementer' || agentRole === 'verifier') return agentRole === profileRole;
    if (agentRole === 'shepherd') return profileRole === 'implementer' && shepherdMay;
    return false; // another Task, no bound role, or an unknown role: fail closed
  };

  for (const field of IMPLEMENTER_TASK_FIELDS) {
    if (!(field in body)) continue;
    if (!allowed('implementer', SHEPHERD_TASK_FIELDS.has(field))) {
      return { field, profileRole: 'implementer', agentRole };
    }
  }
  const map = body.roleProfiles;
  if (isPlainObject(map)) {
    for (const role of Object.keys(map)) {
      if (!PROFILE_ROLES.has(role) || map[role] === null || map[role] === undefined) continue;
      const profileRole = role as ProfileRole;
      const shepherdMay = profileRole === 'implementer' && shepherdImplementerProfile(map[role]);
      if (!allowed(profileRole, shepherdMay)) {
        return { field: `roleProfiles.${role}`, profileRole, agentRole };
      }
    }
  }
  return null;
}

export function crossRoleProfileEdit(
  acting: Pick<DelegationActorLink, 'kind' | 'boundTaskId' | 'boundTaskRole'> | null | undefined,
  taskId: string,
  body: unknown,
): CrossRoleProfileEdit | null {
  return firstCrossRoleProfile(acting, body, { taskId });
}

/**
 * E1190 S5 follow-up (da785162): POST /tasks creates a brand-new Task, so no
 * Task id exists yet for a same-Task check. Apply the same own-role rule by
 * the acting Agent's bound role so an implementer Agent cannot stamp verifier
 * or shepherd profiles onto child Tasks it creates, and a roleless Agent fails
 * closed on any profile key.
 */
export function crossRoleProfileCreate(
  acting: Pick<DelegationActorLink, 'kind' | 'boundTaskId' | 'boundTaskRole'> | null | undefined,
  body: unknown,
): CrossRoleProfileEdit | null {
  return firstCrossRoleProfile(acting, body, { create: true });
}
