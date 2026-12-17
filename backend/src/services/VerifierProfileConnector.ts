/**
 * E1190 S3 (card be301477; TRM Verifier Profile Connector delta v2, ratified
 * with conditions K1-K5): the Verifier role profile's Connector must BE the
 * Task's Verifier.
 *
 * The rule, exactly: a verifier role profile with a non-null `serviceId` is
 * valid only when `services.principal_id` of that Service equals
 * `tasks.verifier_principal_id`. A profile without a Connector (model, effort,
 * unit only) always matches. A person, an Agent, no Verifier, or verification
 * none never matches a Connector-naming profile. There is deliberately no
 * "or a Connector of the Verifier" arm: an Agent minted under such a Connector
 * could never verify (verificationGuardSql.ts, verifierAgentEligibleSql), so
 * admitting it would make authority follow the profile.
 *
 * Who may verify is NOT decided here. The profile is routing data only: this
 * module refuses writes that would contradict the Verifier and never admits
 * anything new.
 */
import type { Response } from 'express';
import { RequestFaultError } from '../utils/httpErrors';
import { sendApiError } from '../utils/apiErrors';
import { validateConnectorProfile } from '../utils/executionProfile';
import { readExecutionChoicesEnforced } from '../utils/executionOptionsPolicy';
import type { DelegationActorLink } from './AuthorizationService';
import {
  reconcileOnConnectorChange,
  type ClearedExecutionItem,
  type ExecutionOptionWarning,
} from '../utils/executionOptionsPolicy';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

export const VERIFIER_PROFILE_CONNECTOR_MISMATCH = 'VERIFIER_PROFILE_CONNECTOR_MISMATCH';
/** Fixed text (delta v2 C9): no principal, Service or Task id is ever echoed. */
export const VERIFIER_PROFILE_CONNECTOR_MISMATCH_MESSAGE = "The Verifier role profile's Connector must be the Task's Verifier.";
/**
 * Card 3402be18 (owner rulings E1254, E1255 "B, profile follows"): the same
 * refusal, answered to an Agent that tries to change the Verifier. People are
 * trusted; only Agents are restricted (E1212 intact). Fixed text, no ids.
 */
export const VERIFIER_PROFILE_CONNECTOR_MISMATCH_AGENT_MESSAGE = `${VERIFIER_PROFILE_CONNECTOR_MISMATCH_MESSAGE} An Agent cannot change the Verifier while the profile names a Connector; a person can make this change, and the profile then follows the new Verifier.`;

export type VerifierProfileMismatchField =
  | 'roleProfiles.verifier.serviceId'
  | 'defaultRoleProfiles.verifier.serviceId'
  | 'verifierPrincipalId'
  | 'principalId'
  | 'verificationNone';

/** The one refusal type. It propagates through assignTaskRoles (delta v2 B2). */
export class VerifierProfileConnectorMismatchError extends RequestFaultError {
  /** `toAgent`: the refused caller is an Agent changing the Verifier (card 3402be18). */
  constructor(readonly field: VerifierProfileMismatchField, toAgent = false) {
    super(422, VERIFIER_PROFILE_CONNECTOR_MISMATCH,
      toAgent ? VERIFIER_PROFILE_CONNECTOR_MISMATCH_AGENT_MESSAGE : VERIFIER_PROFILE_CONNECTOR_MISMATCH_MESSAGE);
  }
}

/**
 * Card 3402be18 (E1255): who is changing the Verifier. The classification is
 * the S5 guard's, read from the same acting link (roleProfileEditGuard.ts
 * crossRoleProfileEdit: a non-Agent acting link is never restricted): an Agent
 * (any bound role, a Shepherd's Agent included) is 'agent'; a person's session,
 * an Account credential and a Connector acting with its Account's access and no
 * Agent are 'person'. Pure.
 */
export type VerifierChangeActor = 'person' | 'agent';
export function verifierChangeActorOf(acting: Pick<DelegationActorLink, 'kind'> | null | undefined): VerifierChangeActor {
  return acting && acting.kind === 'agent' ? 'agent' : 'person';
}

/**
 * The answer element that says what followed (receipt shape: the create
 * receipt's warnings[]). `changed` lists the profile fields this act wrote;
 * `kept` the ones it left as they were.
 */
export interface VerifierProfileFollowed {
  code: 'VERIFIER_PROFILE_FOLLOWED';
  /** task: the Task's verifier role profile; project / phase: that scope's default verifier profile. */
  scope: 'task' | 'project' | 'phase';
  /** followed: the profile now names the new Verifier's Connector; cleared: it names no Connector. */
  action: 'followed' | 'cleared';
  serviceId: string | null;
  descriptorVersion: number | null;
  previousServiceId: string;
  changed: string[];
  kept: string[];
  message: string;
  cleared?: ClearedExecutionItem[];
  clearedWarnings?: ExecutionOptionWarning[];
}

/**
 * The caller's request to let the profile follow, and the place the result is
 * written. Absent: the S3 refusal stands for every caller (change requests,
 * bulk apply, Blueprints, the create default; card 3402be18 does not extend
 * the follow rule there).
 */
export interface VerifierProfileFollowRequest {
  actor: VerifierChangeActor;
  result?: VerifierProfileFollowed;
}

const FOLLOWED_FIELDS = ['serviceId', 'descriptorVersion', 'unitRef', 'options', 'parameters'];
/** Model and effort are not tied to a Connector's declared options yet; they are kept as they are. */
const KEPT_FIELDS = ['model', 'effort', 'personalityId'];

/**
 * The Connector a profile follows to: the published Connector Service whose
 * principal is `principalId`, pinned to its current descriptor version with
 * the descriptor's default options (the ordinary validator, no caller-supplied
 * options). null when the principal is not such a Connector, or its
 * descriptor cannot be pinned (then the profile's Connector is cleared).
 */
async function followTarget(q: Queryable, principalId: string | null):
  Promise<{ serviceId: string; descriptorVersion: number; descriptor: ServiceDescriptor | null } | null> {
  if (!principalId) return null;
  const rows = (await q.query(
    `SELECT id::text AS id FROM services WHERE principal_id = $1 AND kind = 'connector'`,
    [principalId])).rows;
  // Two Connector Services on one principal would make the target ambiguous: clear instead.
  if (rows.length !== 1) return null;
  try {
    const pinned = await validateConnectorProfile({ serviceId: String(rows[0].id), options: {} }, null, await readExecutionChoicesEnforced(q));
    const descRes = await q.query(
      `SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1::uuid AND version = $2`,
      [pinned.serviceId, pinned.descriptorVersion],
    );
    return {
      serviceId: pinned.serviceId,
      descriptorVersion: pinned.descriptorVersion,
      descriptor: (descRes.rows[0]?.descriptor as ServiceDescriptor | undefined) ?? null,
    };
  } catch (error) {
    // ProfileValidationError / ServiceRegistryError: not published, no descriptor, required options.
    if (typeof (error as { status?: unknown })?.status === 'number') return null;
    throw error;
  }
}

function followedAnswer(scope: VerifierProfileFollowed['scope'], previous: string,
  target: { serviceId: string; descriptorVersion: number } | null): VerifierProfileFollowed {
  const what = scope === 'task' ? "The Verifier role profile" : `The ${scope === 'project' ? 'Project' : 'Phase'} default Verifier profile`;
  return {
    code: 'VERIFIER_PROFILE_FOLLOWED',
    scope,
    action: target ? 'followed' : 'cleared',
    serviceId: target?.serviceId ?? null,
    descriptorVersion: target?.descriptorVersion ?? null,
    previousServiceId: previous,
    changed: [...FOLLOWED_FIELDS],
    kept: [...KEPT_FIELDS],
    message: target
      ? `${what} followed the Verifier change: its Connector is now the new Verifier, pinned to its current descriptor version; unit, options and parameters were reset. Model and effort were kept unchanged.`
      : `${what} followed the Verifier change: the new Verifier is not a Connector, so the profile's Connector, unit, options and parameters were cleared. Model and effort were kept unchanged.`,
  };
}

/**
 * Card 3402be18 (E1255): the Task's verifier profile follows a person's
 * Verifier change. The caller holds the Task row lock (K1: assignTaskRoles'
 * `FOR UPDATE`, setTaskVerificationNoneWithin's) on `q` and writes the Verifier
 * in the same transaction, so no reader ever sees the two disagree.
 */
export async function followTaskVerifierProfile(q: Queryable, taskId: string, nextVerifier: string | null,
  actorPrincipalId: string | null): Promise<VerifierProfileFollowed | null> {
  const previous = await storedVerifierProfileService(q, taskId);
  if (!previous) return null;
  const curRes = await q.query(
    `SELECT model, effort, personality_id, unit_ref, unit_inputs, options, parameters, warrant_id
       FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'`,
    [taskId],
  );
  const cur = curRes.rows[0] ?? {};
  const previousWarrantId = cur.warrant_id ? String(cur.warrant_id) : null;
  const target = await followTarget(q, nextVerifier);
  if (target && target.descriptor) {
    const parseObj = <T>(v: unknown, fb: T): T => {
      if (v === null || v === undefined) return fb;
      if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fb; } }
      return v as T;
    };
    const rec = reconcileOnConnectorChange({
      role: 'verifier',
      newDescriptor: target.descriptor,
      oldState: {
        model: cur.model ? String(cur.model) : null,
        effort: cur.effort ? String(cur.effort) : null,
        personalityId: cur.personality_id ? String(cur.personality_id) : null,
        unitRef: cur.unit_ref ? String(cur.unit_ref) : null,
        unitInputs: parseObj<Record<string, unknown>>(cur.unit_inputs, {}),
        options: parseObj<Record<string, unknown>>(cur.options, {}),
        parameters: parseObj<Record<string, unknown> | null>(cur.parameters, null),
        warrantId: previousWarrantId,
      },
      warrantResetToAuto: Boolean(previousWarrantId),
    });
    await q.query(
      `UPDATE task_role_profiles
          SET service_id = $3, descriptor_version = $4, unit_ref = $5, unit_inputs = $6::jsonb, options = $7::jsonb, parameters = $8::jsonb,
              model = $9, effort = $10, warrant_id = NULL, set_by_principal_id = $11, revision = gen_random_uuid(), updated_at = NOW()
        WHERE task_id = $1 AND role = $2`,
      [
        taskId,
        'verifier',
        target.serviceId,
        target.descriptorVersion,
        rec.unitRef,
        JSON.stringify(rec.unitInputs ?? {}),
        JSON.stringify(rec.options ?? {}),
        JSON.stringify(rec.parameters ?? {}),
        rec.model,
        rec.effort,
        actorPrincipalId,
      ],
    );
    const base = followedAnswer('task', previous, target);
    return {
      ...base,
      ...(rec.cleared.length > 0 ? { cleared: rec.cleared, clearedWarnings: rec.warnings } : {}),
    };
  }
  await q.query(
    `UPDATE task_role_profiles
        SET service_id = $3, descriptor_version = $4, unit_ref = NULL, unit_inputs = '{}'::jsonb, options = '{}'::jsonb, parameters = '{}'::jsonb,
            warrant_id = NULL, set_by_principal_id = $5, revision = gen_random_uuid(), updated_at = NOW()
      WHERE task_id = $1 AND role = $2`,
    [taskId, 'verifier', target?.serviceId ?? null, target?.descriptorVersion ?? null, actorPrincipalId]);
  const base = followedAnswer('task', previous, target);
  if (!previousWarrantId) return base;
  return {
    ...base,
    cleared: [{
      role: 'verifier',
      field: 'executionWarrantId',
      reason: 'WHO_CHANGED_PERMISSION_AUTO',
    }],
    clearedWarnings: [{
      code: 'CONNECTOR_SETTING_CLEARED',
      role: 'verifier',
      field: 'executionWarrantId',
      message: target
        ? 'Reset verifier permission from Warrant to Auto because the assigned Connector changed.'
        : 'Reset verifier permission from Warrant to Auto because the assigned Connector was cleared.',
    }],
  };
}

/**
 * The same follow for a Project or Phase default verifier profile, when a
 * person changes that scope's default Verifier on the direct door (always a
 * login session). `effective` is the scope's effective default Verifier after
 * the change (a Phase without its own value: its Project's). The caller holds
 * the scope row lock.
 */
export async function followScopeDefaultVerifierProfile(q: Queryable, scopeType: 'project' | 'phase', scopeId: string,
  effective: string | null, actorPrincipalId: string | null): Promise<VerifierProfileFollowed | null> {
  const row = (await q.query(
    `SELECT * FROM scope_default_role_profiles
      WHERE scope_type = $1 AND scope_id = $2 AND role = 'verifier'`, [scopeType, scopeId])).rows[0];
  if (!row?.service_id) return null;
  const target = await followTarget(q, effective);
  if (target && target.descriptor) {
    const parseObj = <T>(v: unknown, fb: T): T => {
      if (v === null || v === undefined) return fb;
      if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fb; } }
      return v as T;
    };
    const rec = reconcileOnConnectorChange({
      role: 'verifier',
      newDescriptor: target.descriptor,
      oldState: {
        model: row.model ? String(row.model) : null,
        effort: row.effort ? String(row.effort) : null,
        personalityId: row.personality_id ? String(row.personality_id) : null,
        unitRef: row.unit_ref ? String(row.unit_ref) : null,
        options: parseObj<Record<string, unknown>>(row.options, {}),
        parameters: parseObj<Record<string, unknown> | null>(row.parameters, null),
      },
    });
    await q.query(
      `UPDATE scope_default_role_profiles
          SET service_id = $3, descriptor_version = $4, unit_ref = $5, options = $6::jsonb, parameters = $7::jsonb,
              model = $8, effort = $9, warrant_id = NULL, updated_by_principal_id = $10, updated_at = NOW()
        WHERE scope_type = $1 AND scope_id = $2 AND role = 'verifier'`,
      [
        scopeType,
        scopeId,
        target.serviceId,
        target.descriptorVersion,
        rec.unitRef,
        JSON.stringify(rec.options ?? {}),
        JSON.stringify(rec.parameters ?? {}),
        rec.model,
        rec.effort,
        actorPrincipalId,
      ],
    );
    const base = followedAnswer(scopeType, String(row.service_id), target);
    return {
      ...base,
      ...(rec.cleared.length > 0 ? { cleared: rec.cleared, clearedWarnings: rec.warnings } : {}),
    };
  }
  await q.query(
    `UPDATE scope_default_role_profiles
        SET service_id = $3, descriptor_version = $4, unit_ref = NULL, options = '{}'::jsonb, parameters = '{}'::jsonb,
            warrant_id = NULL, updated_by_principal_id = $5, updated_at = NOW()
      WHERE scope_type = $1 AND scope_id = $2 AND role = 'verifier'`,
    [scopeType, scopeId, target?.serviceId ?? null, target?.descriptorVersion ?? null, actorPrincipalId]);
  return followedAnswer(scopeType, String(row.service_id), target);
}

/** Delta v2 D2: an inherited verifier default whose Connector was not copied (a warning, never a refusal). */
export interface DefaultVerifierProfileWarning {
  code: 'DEFAULT_VERIFIER_PROFILE_MISMATCH';
  source: 'inherited-phase' | 'inherited-project';
  message: string;
}

interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

/** The Connector principal a Service carries (null for a Service with no principal, or no Service). */
export async function connectorPrincipalOf(q: Queryable, serviceId: string | null | undefined): Promise<string | null> {
  if (!serviceId) return null;
  const row = (await q.query('SELECT principal_id::text AS principal_id FROM services WHERE id = $1', [serviceId])).rows[0];
  return row?.principal_id ? String(row.principal_id).toLowerCase() : null;
}

/** Does a profile naming `serviceId` match Verifier `verifierPrincipalId`? No Connector always matches. */
export async function verifierProfileMatches(
  q: Queryable, serviceId: string | null | undefined, verifierPrincipalId: string | null | undefined,
): Promise<boolean> {
  if (!serviceId) return true;
  if (!verifierPrincipalId) return false;
  const principal = await connectorPrincipalOf(q, serviceId);
  return principal !== null && principal === String(verifierPrincipalId).toLowerCase();
}

/** W1/W2: a verifier profile write against the Task's current Verifier (read in the caller's locked transaction). */
export async function assertVerifierProfileMatchesTask(q: Queryable, taskId: string, serviceId: string | null): Promise<void> {
  if (!serviceId) return;
  const task = (await q.query('SELECT verifier_principal_id::text AS verifier FROM tasks WHERE id = $1', [taskId])).rows[0];
  if (!(await verifierProfileMatches(q, serviceId, task?.verifier ?? null))) {
    throw new VerifierProfileConnectorMismatchError('roleProfiles.verifier.serviceId');
  }
}

/** The Connector the Task's stored verifier profile names, or null. */
export async function storedVerifierProfileService(q: Queryable, taskId: string): Promise<string | null> {
  const row = (await q.query(
    `SELECT service_id::text AS service_id FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'`, [taskId],
  )).rows[0];
  return row?.service_id ? String(row.service_id) : null;
}

/**
 * W3: would changing the Verifier from `current` to `next` contradict the
 * stored verifier profile? An unchanged Verifier is never refused (an
 * unrelated write on a legacy row passes).
 */
export async function verifierChangeMismatches(
  q: Queryable, taskId: string, current: string | null | undefined, next: string | null,
): Promise<boolean> {
  const before = current ? String(current).toLowerCase() : null;
  const after = next ? String(next).toLowerCase() : null;
  if (before === after) return false;
  const serviceId = await storedVerifierProfileService(q, taskId);
  return !(await verifierProfileMatches(q, serviceId, after));
}

/**
 * Verification none means no Verifier, so a stored Connector profile can never
 * match it. One behaviour on every door (the direct roles route and bulk /
 * change requests): refused while the profile names a Connector.
 */
export async function verificationNoneMismatches(q: Queryable, taskId: string): Promise<boolean> {
  return (await storedVerifierProfileService(q, taskId)) !== null;
}

/** The route answer: code, fixed message, details.field only (C9, K2). */
export function sendVerifierProfileMismatch(res: Response, error: unknown): boolean {
  if (!(error instanceof VerifierProfileConnectorMismatchError)) return false;
  sendApiError(res, error.status, error.code, error.message, undefined, { field: error.field });
  return true;
}
