/**
 * Card d7d19694 (E1190 S1): per-role execution profiles on the dashboard.
 *
 * TRM v1.4 §2 / §3.1: the Assignee (implementer), the Shepherd and the
 * Verifier each carry their own execution settings — a Connector with its
 * descriptor options and unit, a model, an effort and a personality. The
 * server owns every rule: these helpers only turn a form draft into the body
 * the existing routes already take (`PATCH /tasks/:id`, `POST /tasks`,
 * `PUT /{projects|phases}/:id/default-role-profiles/:role`) and turn a stored
 * profile back into a draft. Nothing here decides who may write what.
 */
import type { TaskExecutionProfile } from '../../types/task';

export type ProfileRole = 'implementer' | 'shepherd' | 'verifier';
export type DefaultProfileRole = ProfileRole;

export const PROFILE_ROLES: readonly ProfileRole[] = ['implementer', 'shepherd', 'verifier'];
export const DEFAULT_PROFILE_ROLES: readonly DefaultProfileRole[] = ['implementer', 'shepherd', 'verifier'];

/** The role as the dashboard names it (the wire keeps `implementer`). */
export const PROFILE_ROLE_LABEL: Record<ProfileRole, string> = {
  implementer: 'Worker',
  shepherd: 'Shepherd',
  verifier: 'Verifier',
};

/** A stored profile as the Task read (`task.roleProfiles[role]`) and the
 *  default-role-profiles read (`profiles[role]`) return it. */
export interface StoredRoleProfile {
  role?: ProfileRole;
  serviceId?: string | null;
  descriptorVersion?: number | null;
  unitRef?: string | null;
  unitInputs?: Record<string, string | number | boolean> | null;
  options?: Record<string, string | number | boolean> | null;
  parameters?: Record<string, Record<string, string | number | boolean>> | null;
  model?: string | null;
  effort?: string | null;
  personalityId?: string | null;
  personalityName?: string | null;
  warrantId?: string | null;
  permissionMode?: 'auto' | 'warrant';
  warrant?: {
    id: string;
    name?: string | null;
    status?: string | null;
    expiresAt?: string | null;
    autoManaged?: boolean;
    ceilingScopes?: string[] | null;
    ceilingProfileId?: string | null;
    ceilingRulesCount?: number;
    anchors?: Array<{ anchorType: string; anchorId: string }>;
  } | null;
  setByPrincipalId?: string | null;
  updatedByPrincipalId?: string | null;
  updatedAt?: string;
}

export type StoredRoleProfiles = Partial<Record<ProfileRole, StoredRoleProfile>>;

/** What a role panel edits. Empty strings mean "not set". */
export interface RoleProfileDraft {
  execution: TaskExecutionProfile | null;
  unitRef: string;
  unitInputs: Record<string, string | number | boolean>;
  model: string;
  effort: string;
  personalityId: string;
  warrantId?: string | null;
}

export const EMPTY_ROLE_PROFILE_DRAFT: RoleProfileDraft = {
  execution: null, unitRef: '', unitInputs: {}, model: '', effort: '', personalityId: '', warrantId: null,
};

export function storedRoleProfiles(raw: unknown): StoredRoleProfiles {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: StoredRoleProfiles = {};
  for (const role of PROFILE_ROLES) {
    const entry = (raw as Record<string, unknown>)[role];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) out[role] = entry as StoredRoleProfile;
  }
  return out;
}

export function draftFromStored(profile: StoredRoleProfile | null | undefined): RoleProfileDraft {
  if (!profile) return { ...EMPTY_ROLE_PROFILE_DRAFT };
  const mergedOptions: Record<string, string | number | boolean> = { ...(profile.options || {}) };
  if (profile.model && mergedOptions.model === undefined) mergedOptions.model = profile.model;
  if (profile.effort && mergedOptions.effort === undefined) mergedOptions.effort = profile.effort;
  return {
    execution: profile.serviceId
      ? {
          serviceId: profile.serviceId,
          ...(typeof profile.descriptorVersion === 'number' ? { descriptorVersion: profile.descriptorVersion } : {}),
          ...(profile.unitRef ? { unitRef: profile.unitRef } : {}),
          ...(profile.unitInputs && Object.keys(profile.unitInputs).length > 0 ? { unitInputs: { ...profile.unitInputs } } : {}),
          options: mergedOptions,
          ...(profile.parameters && Object.keys(profile.parameters).length > 0 ? { parameters: profile.parameters } : {}),
        }
      : null,
    unitRef: profile.unitRef || '',
    unitInputs: profile.unitInputs ? { ...profile.unitInputs } : {},
    model: profile.model || (typeof profile.options?.model === 'string' ? profile.options.model : ''),
    effort: profile.effort || (typeof profile.options?.effort === 'string' ? profile.options.effort : ''),
    personalityId: profile.personalityId || '',
    warrantId: profile.warrantId ?? null,
  };
}

export function isEmptyDraft(draft: RoleProfileDraft): boolean {
  return !draft.execution?.serviceId && !draft.unitRef.trim()
    && Object.keys(draft.unitInputs || {}).length === 0
    && !draft.model.trim() && !draft.effort && !draft.personalityId;
}

/** True when a stored profile names nothing at all. */
export function isEmptyStored(profile: StoredRoleProfile | null | undefined): boolean {
  return isEmptyDraft(draftFromStored(profile));
}

const orNull = (value: string): string | null => (value.trim() === '' ? null : value.trim());

/**
 * The whole profile for one role, as `roleProfiles.<role>` and the
 * default-role-profiles PUT take it. The server REPLACES a role's stored
 * profile with what it is sent, so cleared fields travel as explicit nulls.
 *
 * `connector: false` leaves the Connector out entirely. It is used for the
 * Assignee on Task create, where the Connector is the execution ASSIGNMENT
 * that the Execution section makes through `executionProfile` (the one
 * checked assignment path); the role profile then carries model, effort
 * and personality only and the server mirrors the assignment into it.
 */
export function roleProfileBody(
  draft: RoleProfileDraft,
  { connector, includeWarrant = false }: { connector: boolean; includeWarrant?: boolean },
): Record<string, unknown> {
  const execution = draft.execution;
  const optModel = typeof execution?.options?.model === 'string' ? orNull(execution.options.model) : null;
  const optEffort = typeof execution?.options?.effort === 'string' ? orNull(execution.options.effort) : null;
  const body: Record<string, unknown> = {
    model: orNull(draft.model) ?? (connector ? optModel : null),
    effort: (draft.effort || null) ?? (connector ? optEffort : null),
    personalityId: draft.personalityId || null,
  };
  if (!connector) return body;
  if (execution?.serviceId) {
    body.serviceId = execution.serviceId;
    if (typeof execution.descriptorVersion === 'number') body.descriptorVersion = execution.descriptorVersion;
    body.options = execution.options || {};
    if (execution.parameters && Object.keys(execution.parameters).length > 0) body.parameters = execution.parameters;
    const resolvedUnit = orNull(draft.unitRef) ?? orNull(execution.unitRef ?? '');
    body.unitRef = resolvedUnit;
    const inputs = execution.unitInputs ?? draft.unitInputs;
    if (resolvedUnit && inputs && Object.keys(inputs).length > 0) {
      body.unitInputs = inputs;
    }
    if (includeWarrant) {
      body.warrantId = draft.warrantId || null;
    }
  } else {
    body.serviceId = null;
    if (includeWarrant) {
      body.warrantId = null;
    }
  }
  return body;
}

/**
 * The Assignee's model / effort / personality on an existing Task. They ride
 * the Task's own fields (`model`, `thinking`, `personalityId`) on
 * `PATCH /tasks/:id`, which the server folds into the implementer profile
 * while keeping its Connector, options and unit (syncImplementerFromTaskFields).
 * The Connector itself is changed only in the Execution section.
 *
 * Only changed fields are sent, so a Shepherd's escalation body stays the
 * `{ model, thinking }` shape the Shepherd rule admits; the server decides.
 */
export function implementerFieldsPatch(
  draft: RoleProfileDraft,
  stored: { model?: string | null; thinking?: string | null; personalityId?: string | null },
): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  const model = orNull(draft.model);
  if (model !== (stored.model || null)) patch.model = model;
  const thinking = draft.effort || null;
  if (thinking !== (stored.thinking || null)) patch.thinking = thinking;
  const personalityId = draft.personalityId || null;
  if (personalityId !== (stored.personalityId || null)) patch.personalityId = personalityId;
  return patch;
}

/** The server's refusal, verbatim, with its code when it sent one. */
export function refusalText(data: unknown, fallback: string): string {
  if (!data || typeof data !== 'object') return fallback;
  const row = data as Record<string, unknown>;
  const message = [row.error, row.message].find(value => typeof value === 'string' && value.length > 0) as string | undefined;
  const code = typeof row.code === 'string' && row.code.length > 0 ? row.code : null;
  if (!message && !code) return fallback;
  return code ? `${message || fallback} (${code})` : (message as string);
}

export type RoleProfileDrafts = Partial<Record<ProfileRole, RoleProfileDraft>>;

/**
 * `roleProfiles` for `POST /tasks`. A role left empty is NOT sent, so the
 * server's Phase / Project default profile still applies to it. The
 * Assignee's profile is sent only beside a Connector assignment (without one,
 * the Execution section's Model / Thinking / Personality already are the
 * Assignee's profile), and never names the Connector itself.
 */
export function createRoleProfilesPayload(
  drafts: RoleProfileDrafts,
  { assigneeHasConnector }: { assigneeHasConnector: boolean },
): Record<string, Record<string, unknown>> | undefined {
  const out: Record<string, Record<string, unknown>> = {};
  for (const role of ['shepherd', 'verifier'] as const) {
    const draft = drafts[role];
    if (draft && !isEmptyDraft(draft)) out[role] = roleProfileBody(draft, { connector: true });
  }
  const implementer = drafts.implementer;
  if (assigneeHasConnector && implementer && !isEmptyDraft({ ...implementer, execution: null, unitRef: '' })) {
    out.implementer = roleProfileBody(implementer, { connector: false });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Format `warnings` and `cleared` feedback returned by Task execution PATCH routes (v3.8 §4.4, §18 row 11). */
export function formatExecutionWriteNotice(data: Record<string, unknown>): string | undefined {
  const warnings = Array.isArray(data.warnings)
    ? data.warnings
        .map((w: unknown) =>
          w && typeof w === 'object' && typeof (w as { message?: unknown }).message === 'string'
            ? (w as { message: string }).message
            : '',
        )
        .filter(Boolean)
    : [];
  const clearedItems = Array.isArray(data.cleared)
    ? data.cleared
        .map((c: unknown) => {
          if (typeof c === 'string') return c;
          if (c && typeof c === 'object') {
            const obj = c as { message?: unknown; field?: unknown; setting?: unknown };
            if (typeof obj.message === 'string') return obj.message;
            if (typeof obj.field === 'string') return obj.field;
            if (typeof obj.setting === 'string') return obj.setting;
          }
          return '';
        })
        .filter(Boolean)
    : [];
  const parts = [
    ...(typeof data.warning === 'string' ? [data.warning] : warnings),
    ...(clearedItems.length > 0 ? [`Cleared unavailable settings: ${clearedItems.join(', ')}.`] : []),
  ];
  return parts.length > 0 ? parts.join(' ') : undefined;
}
