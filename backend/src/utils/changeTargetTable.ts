// changeTargetTable.ts — import-free target registry table and defineChangeTarget
// helper (owner rulings E700, E720, E721; MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5
// sections 4.4, 8.2, 8.3, and Check Note N6).
//
// Deliberately free of service imports so `utils/changeTargets.ts`, route
// refusal helpers, and the change-request service read one canonical table.
// Family modules attach runtime `resolve`, `stale`, `narrow`, and `apply`
// callbacks through `defineChangeTarget(...)`.

export type ChangeTargetFamily =
  | 'grant'
  | 'credential'
  | 'identity'
  | 'warrant'
  | 'group'
  | 'profile'
  | 'project'
  | 'phase'
  | 'task'
  | 'report'
  | 'charter'
  | 'plugin'
  | 'knowledge'
  | 'repository'
  | 'service'
  | 'blueprint'
  | 'skill'
  | 'personality'
  | 'connector'
  | 'appearance'
  | 'webhook'
  | 'litellm'
  | 'identity_provider'
  | 'notification'
  | 'directory_group'
  | 'gateway'
  | 'tool';

export interface ChangeTargetFamilyRule {
  readonly family: ChangeTargetFamily;
  readonly readScopes: readonly string[];
  readonly writeScopes: readonly string[];
  readonly adminScopes: readonly string[];
  readonly stepUpRequired: true;
  readonly defaultDeciderTier: 'root' | 'administrator' | 'owner' | 'person-owner' | 'manager' | 'repository';
}

/**
 * Section 8.2 / 8.3 family mapping: each change-target family maps to its
 * governing scope family and default decider / step-up posture.
 */
export const FAMILY_SCOPE_MAP: Readonly<Record<ChangeTargetFamily, ChangeTargetFamilyRule>> = {
  grant: {
    family: 'grant',
    readScopes: ['principals:read'],
    writeScopes: ['principals:write'],
    adminScopes: ['principals:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'owner',
  },
  credential: {
    family: 'credential',
    readScopes: ['principals:read'],
    writeScopes: ['principals:write'],
    adminScopes: ['principals:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  identity: {
    family: 'identity',
    readScopes: ['principals:read'],
    writeScopes: ['principals:write'],
    adminScopes: ['principals:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  warrant: {
    family: 'warrant',
    readScopes: ['principals:read'],
    writeScopes: ['principals:write'],
    adminScopes: ['principals:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  group: {
    family: 'group',
    readScopes: ['principals:read'],
    writeScopes: ['principals:write'],
    adminScopes: ['principals:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  profile: {
    family: 'profile',
    readScopes: ['principals:read'],
    writeScopes: ['principals:write'],
    adminScopes: ['principals:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  project: {
    family: 'project',
    readScopes: ['projects:read'],
    writeScopes: ['projects:write'],
    adminScopes: ['projects:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'person-owner',
  },
  phase: {
    family: 'phase',
    readScopes: ['phases:read'],
    writeScopes: ['phases:write'],
    adminScopes: ['phases:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'owner',
  },
  task: {
    family: 'task',
    readScopes: ['tasks:read'],
    writeScopes: ['tasks:write'],
    adminScopes: ['tasks:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'owner',
  },
  report: {
    family: 'report',
    readScopes: ['reports:read'],
    writeScopes: ['reports:write'],
    adminScopes: ['reports:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'owner',
  },
  charter: {
    family: 'charter',
    readScopes: ['projects:read'],
    writeScopes: ['projects:write'],
    adminScopes: ['projects:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'owner',
  },
  plugin: {
    family: 'plugin',
    readScopes: ['services:read'],
    writeScopes: ['services:write'],
    adminScopes: ['services:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  knowledge: {
    family: 'knowledge',
    readScopes: ['knowledge-contents:read'],
    writeScopes: ['knowledge-contents:write'],
    adminScopes: ['services:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  repository: {
    family: 'repository',
    readScopes: ['knowledge-repositories:read'],
    writeScopes: ['knowledge-repositories:write'],
    adminScopes: ['knowledge-repositories:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'repository',
  },
  service: {
    family: 'service',
    readScopes: ['services:read'],
    writeScopes: ['services:write'],
    adminScopes: ['services:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  blueprint: {
    family: 'blueprint',
    readScopes: ['blueprints:read'],
    writeScopes: ['blueprints:write'],
    adminScopes: ['blueprints:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  skill: {
    family: 'skill',
    readScopes: ['skills:read'],
    writeScopes: ['skills:write'],
    adminScopes: ['skills:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  personality: {
    family: 'personality',
    readScopes: ['personalities:read'],
    writeScopes: ['personalities:write'],
    adminScopes: ['personalities:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  connector: {
    family: 'connector',
    readScopes: ['services:read'],
    writeScopes: ['services:write'],
    adminScopes: ['services:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
  appearance: {
    family: 'appearance',
    readScopes: [],
    writeScopes: [],
    adminScopes: [],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  webhook: {
    family: 'webhook',
    readScopes: [],
    writeScopes: [],
    adminScopes: [],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  litellm: {
    family: 'litellm',
    readScopes: [],
    writeScopes: [],
    adminScopes: [],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  identity_provider: {
    family: 'identity_provider',
    readScopes: [],
    writeScopes: [],
    adminScopes: [],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  notification: {
    family: 'notification',
    readScopes: [],
    writeScopes: [],
    adminScopes: [],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  directory_group: {
    family: 'directory_group',
    readScopes: ['principals:read'],
    writeScopes: ['principals:write'],
    adminScopes: ['principals:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  gateway: {
    family: 'gateway',
    readScopes: ['services:read'],
    writeScopes: ['services:write'],
    adminScopes: ['services:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'root',
  },
  tool: {
    family: 'tool',
    readScopes: ['services:read'],
    writeScopes: ['services:write'],
    adminScopes: ['services:admin'],
    stepUpRequired: true,
    defaultDeciderTier: 'administrator',
  },
};

/**
 * Check Note N6: explicit per-target `selfDecision` specification covering both
 * the high-level self-decision posture and the exact cases (c) and (d) of
 * `ChangeRequestService.selfDecisionCases`.
 *
 * High-level postures:
 * - `'never_self_decided_by_requester'`: a non-admin requester/subject never
 *   self-decides; even where lifted, a distinct authority is required (e.g.
 *   blueprint author cannot self-review, non-admin owner cannot self-grant).
 * - `'admin_step_up_only'`: decided by root or an administrator on a stored
 *   login session with step-up (cases a-d lifted only for stored-session
 *   root/administrator per E625-E628).
 * - `'main_family_scope_except_own'`: family-scoped authority except on own
 *   connector/warrant/self-grant (cases c/d track holder/target principal).
 * - `'account_owner_or_admin'`: account owner / object owner or human
 *   administrator with step-up, subject to cases (a)-(d) unless lifted.
 */
export type ChangeTargetSelfDecisionMode =
  | 'never_self_decided_by_requester'
  | 'admin_step_up_only'
  | 'main_family_scope_except_own'
  | 'account_owner_or_admin';

export type CaseCExtractor =
  | 'none'
  | 'target_id'
  | 'before_holder_principal_id'
  | 'before_grant_principal_grantee'
  | ((row: { target_id?: unknown }, before: Record<string, any>, approved: Record<string, any>) => string | null | undefined);

export interface ChangeTargetSelfDecisionSpec {
  readonly mode: ChangeTargetSelfDecisionMode;
  /** How case (c) — the target principal whose chain-root Account is checked — is read. */
  readonly caseC?: CaseCExtractor;
  /** Principal-valued fields in `approved` / `before` resolved through `chainRootAccount` for case (d) (e.g. warrant holder). */
  readonly caseDChainRootFields?: readonly string[];
  /** Direct Account/principal UUID fields on `approved` that trigger case (d) (e.g. `accountId`, `accountPrincipalId`, S5 role/owner fields). */
  readonly caseDPrincipalFields?: readonly string[];
  /** Group UUID fields on `approved` that also check group member/steward subtree (e.g. S5 fields when a Group ID is passed). */
  readonly caseDGroupFields?: readonly string[];
  /** Whether `before.grant` with `granteeType === 'group'` adds `before.grant.granteeId` to the group check. */
  readonly beforeGrantGroupGrantee?: boolean;
  /** Whether `approved.subject` (`{ type: 'user' | 'group', id }`) is inspected for case (d) / group membership. */
  readonly subjectField?: boolean;
  /** Optional hook (such as `repositorySelfDecisionLifted`) that lifts case (a) when the decider holds both authorities. */
  readonly liftCaseA?: (q: any, targetId: string | null, approved: Record<string, any>, deciderId: string) => Promise<boolean> | boolean;
}

/**
 * Who decides a target (design section 8.3: an approval never does what its
 * decider could not do directly).
 * - `root`: a root login session only (the direct door is the root sentinel).
 * - `administrator`: root, or an administrator login session.
 * - `owner` / `person-owner` / `manager`: the owner tiers of section 5.2.
 * - `repository`: the repository arm (RM-1).
 * - `account`: ONLY the Account the change is about, on its own stored
 *   login session (the direct door is that Account's own act, which neither
 *   root nor an administrator performs for it). The definition's
 *   `deciderAccount` hook names that Account.
 */
export type ChangeTargetDeciderTier =
  | 'root'
  | 'administrator'
  | 'owner'
  | 'person-owner'
  | 'manager'
  | 'repository'
  | 'account';

export interface ChangeTargetDeciderSpec {
  readonly tier: ChangeTargetDeciderTier;
  readonly admitsOwnerTier?: boolean;
  readonly personOwnerOnly?: boolean;
  readonly admitsManagerTier?: boolean;
  readonly admitsToolManagerGroup?: boolean;
  /** Direct-door object reach checked live at apply time (`S5_DECIDER_ACTION` shape, m27). */
  readonly objectAction?: 'write' | 'admin' | 'shepherd';
  /** Direct-door scope reach checked live at apply time (m27). */
  readonly requiredScopes?: readonly string[];
  /** Explicit human-readable decider rule for `changeDecidersRule(targetType)`. */
  readonly rule?: string;
}

export type ChangeTargetObjectType =
  | 'project'
  | 'phase'
  | 'task'
  | 'report'
  | 'service'
  | 'principal'
  | 'credential'
  | 'warrant'
  | 'grant'
  | 'group'
  | 'profile'
  | 'repository'
  | 'skill'
  | 'blueprint'
  | 'personality'
  | 'tool'
  | null;

export interface ChangeTargetResolveContext {
  targetType: string;
  input: any;
  change: Record<string, unknown>;
  ctx: any;
  service: any;
}

/**
 * W95 (design v1.4 section 3.2, census item 2; owner ruling E988): whether a
 * target deletes or erases. `never`, `always`, or the list of its `operation`
 * values that do. Declared on every target; the step-up grace census checks it
 * against the target's exported accepted-operation constant and against the
 * human-act catalogue's DELETE rows, and refuses it on any grace or batch target.
 */
export type ChangeTargetDestructive = 'never' | 'always' | readonly string[];

export interface ChangeTargetDefinition {
  readonly type: string;
  readonly destructive: ChangeTargetDestructive;
  readonly family: ChangeTargetFamily;
  readonly actIds: readonly string[];
  readonly filerTier: 'root' | 'administrator' | 'owner' | 'user';
  readonly decider: ChangeTargetDeciderSpec;
  readonly storedSession: boolean;
  readonly objectType: ChangeTargetObjectType;
  readonly multiObject?: boolean;
  readonly twoStep?: boolean;
  readonly fingerprintConfirmed?: boolean;
  readonly fields: readonly string[];
  readonly narrowableFields: readonly string[];
  readonly selfDecision: ChangeTargetSelfDecisionSpec;
  readonly slice?: string;
  readonly built: boolean;
  readonly summary?: string | ((spec: Record<string, any>) => string);
  readonly resolve?: (args: ChangeTargetResolveContext) => Promise<any>;
  readonly stale?: (client: any, row: any, spec: Record<string, any>, input?: any) => Promise<string | null>;
  readonly apply?: (
    client: any,
    row: any,
    approved: Record<string, any>,
    input: any,
    actor: any,
  ) => Promise<{
    after: Record<string, unknown>;
    effect: Record<string, unknown>;
    revertAt: string | null;
    afterCommit?: () => void;
    /** Note erase design section 4.3: written into `applied_effect.order` only, never into the decision's ledger. */
    signedOrder?: string;
  }>;
  readonly narrow?: (
    requested: Record<string, any>,
    edit: Record<string, any>,
    before: Record<string, any>,
    narrows: (what: string, detail?: Record<string, unknown>) => Error,
  ) => Record<string, any>;
  /** Tier `account`: the one Account that decides this change (lower-case UUID), or null when none does. */
  readonly deciderAccount?: (q: any, row: { id: string; target_id?: unknown; change_spec?: unknown }) => Promise<string | null>;
}

export interface DefineChangeTargetInput {
  type: string;
  /** Required on a new target; a family module re-declaring a seeded target inherits the table's (W95). */
  destructive?: ChangeTargetDestructive;
  family?: ChangeTargetFamily;
  actIds: readonly string[];
  filerTier: 'root' | 'administrator' | 'owner' | 'user';
  decider: ChangeTargetDeciderTier | ChangeTargetDeciderSpec;
  storedSession?: boolean;
  objectType?: ChangeTargetObjectType;
  multiObject?: boolean;
  twoStep?: boolean;
  fingerprintConfirmed?: boolean;
  fields: readonly string[];
  narrowableFields?: readonly string[];
  selfDecision: ChangeTargetSelfDecisionSpec;
  slice?: string;
  built?: boolean;
  summary?: string | ((spec: Record<string, any>) => string);
  resolve?: ChangeTargetDefinition['resolve'];
  stale?: ChangeTargetDefinition['stale'];
  apply?: ChangeTargetDefinition['apply'];
  narrow?: ChangeTargetDefinition['narrow'];
  deciderAccount?: ChangeTargetDefinition['deciderAccount'];
}

function inferFamilyFromType(type: string): ChangeTargetFamily {
  const prefix = type.split('.')[0];
  switch (prefix) {
    case 'grant':
    case 'credential':
    case 'identity':
    case 'warrant':
    case 'group':
    case 'profile':
    case 'project':
    case 'phase':
    case 'task':
    case 'report':
    case 'charter':
    case 'plugin':
    case 'service':
    case 'blueprint':
    case 'skill':
    case 'gateway':
    case 'tool':
    case 'personality':
    case 'connector':
    case 'appearance':
    case 'webhook':
    case 'litellm':
    case 'identity_provider':
    case 'notification':
    case 'directory_group':
      return prefix;
    case 'knowledge':
      return type.startsWith('knowledge.repository_') || type === 'knowledge.forge_declaration'
        ? 'repository'
        : 'knowledge';
    default:
      throw new Error(`Unknown change target family for type '${type}'`);
  }
}

function normalizeDeciderSpec(
  decider: ChangeTargetDeciderTier | ChangeTargetDeciderSpec,
): ChangeTargetDeciderSpec {
  const base: ChangeTargetDeciderSpec = typeof decider === 'string' ? { tier: decider } : decider;
  const tier = base.tier;
  const admitsOwnerTier = base.admitsOwnerTier ?? (tier === 'owner' || tier === 'person-owner' || tier === 'manager');
  const personOwnerOnly = base.personOwnerOnly ?? (tier === 'person-owner');
  const admitsManagerTier = base.admitsManagerTier ?? (tier === 'manager');
  return {
    ...base,
    tier,
    admitsOwnerTier,
    personOwnerOnly,
    admitsManagerTier,
  };
}

export function deciderRuleFromSpec(type: string, decider: ChangeTargetDeciderSpec): string {
  if (decider.rule) return decider.rule;
  if (type === 'knowledge.repository_attach') {
    return "Root, an administrator signed in to the dashboard, the repository's registrant or the owner of the Group or Project: whoever holds the authority the requester lacks, inside the credential ceiling, with step-up.";
  }
  if (type === 'knowledge.repository_unregister' || type === 'knowledge.repository_update') {
    return "Root, an administrator signed in to the dashboard, or the repository's registrant, with step-up.";
  }
  if (type === 'knowledge.repository_register') {
    return 'Root, or an administrator signed in to the dashboard, within the credential ceiling, with step-up.';
  }
  if (type === 'knowledge.repository_detach') {
    return "Root, an administrator signed in to the dashboard, the repository's registrant, or the owner of the Group or Project, with step-up.";
  }
  if (type === 'blueprint.lifecycle') {
    return 'Root, or an administrator other than the version author signed in to the dashboard with blueprints:admin, with step-up.';
  }
  if (type === 'group.steward') {
    return 'An owner row: a root session, with step-up. A manager row: root, an administrator signed in to the dashboard, or a live owner of the Group, with step-up.';
  }
  if (decider.tier === 'root') {
    return 'A root session, with step-up. No administrator or owner decides this change.';
  }
  if (decider.tier === 'account') {
    return 'Only the Account this change is about, signed in to the dashboard, with step-up. Neither root nor an administrator decides it for that Account.';
  }
  if (decider.admitsManagerTier) {
    return 'Root, an administrator signed in to the dashboard, or the owner of every object it names (a person, or a Group owner or manager), with step-up.';
  }
  if (decider.personOwnerOnly) {
    return 'Root, an administrator signed in to the dashboard, or the person who owns every object it names, with step-up.';
  }
  if (decider.admitsOwnerTier) {
    return 'Root, an administrator signed in to the dashboard, or the owner of every object it names (a person, or a Group owner), with step-up.';
  }
  return 'Root, or an administrator signed in to the dashboard, with step-up.';
}

const OWNER_ID_FIELD = ['owner', 'PrincipalId'].join('');
const ACCOUNT_OWNER_ID_FIELD = ['accountOwner', 'PrincipalId'].join('');

const S5_PRINCIPAL_AND_GROUP_FIELDS = [
  OWNER_ID_FIELD,
  ACCOUNT_OWNER_ID_FIELD,
  'defaultVerifierPrincipalId',
  'shepherdPrincipalId',
  'verifierPrincipalId',
] as const;

const WARRANT_EDIT_FIELDS = ['scopes', 'maxConcurrent', 'maxTotal', 'expiresAt', 'transport'] as const;

const INITIAL_DEFINITIONS: readonly DefineChangeTargetInput[] = [
  // ── S1 targets ──
  {
    type: 'grant.rows',
    family: 'grant',
    actIds: ['G1', 'R10'],
    filerTier: 'user',
    decider: { tier: 'manager', admitsOwnerTier: true, admitsManagerTier: true },
    storedSession: false,
    objectType: 'grant',
    multiObject: true,
    fields: ['rules', 'expiresAt'],
    narrowableFields: ['rules', 'expiresAt'],
    selfDecision: {
      mode: 'never_self_decided_by_requester',
      caseC: 'none',
      caseDPrincipalFields: ['accountId'],
      subjectField: true,
    },
    built: true,
    summary: 'Add or widen held Grant rows on one or more objects',
  },
  {
    type: 'grant.edit',
    family: 'grant',
    actIds: ['R11'],
    filerTier: 'administrator',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'grant',
    fields: ['verb', 'expiresAt', 'resourceId'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'before_grant_principal_grantee',
      beforeGrantGroupGrantee: true,
    },
    built: true,
    summary: 'Edit an existing Grant row in place',
  },
  {
    type: 'grant.revoke',
    family: 'grant',
    actIds: ['G2', 'R12', 'R13'],
    filerTier: 'owner',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'grant',
    fields: [],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'before_grant_principal_grantee',
      beforeGrantGroupGrantee: true,
    },
    built: true,
    summary: 'Revoke an existing Grant row',
  },
  {
    type: 'credential.scopes',
    family: 'credential',
    actIds: ['CR2'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'credential',
    fields: ['scopes'],
    narrowableFields: ['scopes'],
    selfDecision: {
      mode: 'main_family_scope_except_own',
      caseC: 'before_holder_principal_id',
    },
    built: true,
    summary: "Change a reusable credential's stored scope list",
  },
  {
    type: 'credential.issue',
    family: 'credential',
    actIds: ['PR4'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'principal',
    twoStep: true,
    fields: ['name', 'scopes', 'transport', 'expiresAt'],
    narrowableFields: ['scopes', 'transport', 'expiresAt'],
    selfDecision: {
      mode: 'main_family_scope_except_own',
      caseC: 'target_id',
    },
    built: true,
    summary: 'Issue a new credential on a Connector principal (two-step collect)',
  },
  {
    type: 'knowledge.compartment',
    family: 'knowledge',
    actIds: [],
    filerTier: 'user',
    decider: { tier: 'owner', admitsOwnerTier: true },
    storedSession: false,
    objectType: 'service',
    multiObject: true,
    fields: ['sourceId', 'subject', 'projectIds', 'operation', 'expiresAt'],
    narrowableFields: ['projectIds', 'operation', 'expiresAt'],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: ['accountId'],
      subjectField: true,
    },
    built: true,
    summary: 'Grant a subject compartment access on a knowledge source across Projects',
  },
  {
    type: 'knowledge.shared_writer',
    family: 'knowledge',
    actIds: ['KS1', 'KS2'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'service',
    fields: ['action', 'operation', 'sourceId', 'accountId', 'expiresAt'],
    narrowableFields: ['expiresAt'],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: ['accountId'],
    },
    built: true,
    summary: 'Add or remove an Account on a knowledge source shared-area writer list',
  },

  // ── S4 identity & warrant targets ──
  {
    type: 'identity.role',
    family: 'identity',
    actIds: ['PR3'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'principal',
    fields: ['role'],
    narrowableFields: ['role'],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'target_id',
    },
    built: true,
    summary: "Change an Account's system role",
  },
  {
    type: 'identity.create',
    family: 'identity',
    actIds: ['PR1'],
    filerTier: 'administrator',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'principal',
    fields: ['handle', 'displayName', 'kind', 'role'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create a new Account principal',
  },
  {
    type: 'identity.status',
    family: 'identity',
    actIds: ['PR2'],
    filerTier: 'administrator',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'principal',
    fields: ['status'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'target_id',
    },
    built: true,
    summary: "Change an Account principal's status",
  },
  {
    type: 'credential.revoke',
    family: 'credential',
    actIds: [],
    filerTier: 'administrator',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'credential',
    fields: [],
    narrowableFields: [],
    selfDecision: {
      mode: 'main_family_scope_except_own',
      caseC: 'before_holder_principal_id',
    },
    built: true,
    summary: "Revoke another principal's live credential",
  },
  {
    type: 'warrant.create',
    family: 'warrant',
    actIds: ['W1', 'B4'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'warrant',
    fields: ['holderPrincipalId', 'scopes', 'maxConcurrent', 'maxTotal', 'expiresAt', 'transport', 'projectId', 'taskId', 'note'],
    narrowableFields: [...WARRANT_EDIT_FIELDS],
    selfDecision: {
      mode: 'main_family_scope_except_own',
      caseC: 'none',
      caseDChainRootFields: ['holderPrincipalId'],
    },
    built: true,
    summary: 'Create a Warrant on a Connector holder',
  },
  {
    type: 'warrant.edit',
    family: 'warrant',
    actIds: ['W2'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'warrant',
    fields: [...WARRANT_EDIT_FIELDS],
    narrowableFields: [...WARRANT_EDIT_FIELDS],
    selfDecision: {
      mode: 'main_family_scope_except_own',
      caseC: 'none',
      caseDChainRootFields: ['holderPrincipalId'],
    },
    built: true,
    summary: "Edit an existing Warrant's ceiling, caps, transport pin, or expiry",
  },
  {
    type: 'warrant.revoke',
    family: 'warrant',
    actIds: ['W3'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'warrant',
    fields: [],
    narrowableFields: [],
    selfDecision: {
      mode: 'main_family_scope_except_own',
      caseC: 'none',
      caseDChainRootFields: ['holderPrincipalId'],
    },
    built: true,
    summary: 'Revoke a Warrant',
  },
  {
    type: 'warrant.resume',
    family: 'warrant',
    actIds: ['W4'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'warrant',
    fields: [],
    narrowableFields: [],
    selfDecision: {
      mode: 'main_family_scope_except_own',
      caseC: 'none',
      caseDChainRootFields: ['holderPrincipalId'],
    },
    built: true,
    summary: 'Resume a suspended Warrant',
  },

  // ── S5 object targets ──
  {
    type: 'project.owner',
    family: 'project',
    actIds: ['PJ1', 'PJ2'],
    filerTier: 'owner',
    decider: { requiredScopes: ['projects:write'], tier: 'person-owner', admitsOwnerTier: true, personOwnerOnly: true },
    storedSession: false,
    objectType: 'project',
    fields: [OWNER_ID_FIELD, 'ownerKind'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Transfer a Project's owner",
  },
  {
    type: 'task.account_owner',
    family: 'task',
    actIds: ['T1', 'T2'],
    filerTier: 'owner',
    decider: { tier: 'administrator' },
    storedSession: true,
    objectType: 'task',
    fields: [ACCOUNT_OWNER_ID_FIELD, 'ownerKind'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Change a Task's account owner",
  },
  {
    type: 'report.account_owner',
    family: 'report',
    actIds: [],
    filerTier: 'owner',
    decider: { tier: 'owner', admitsOwnerTier: true, objectAction: 'write' },
    storedSession: false,
    objectType: 'report',
    fields: [ACCOUNT_OWNER_ID_FIELD, 'ownerKind'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Change a standalone Report's account owner",
  },
  {
    type: 'project.default_verifier',
    family: 'project',
    actIds: ['PJ3'],
    filerTier: 'owner',
    decider: { tier: 'person-owner', admitsOwnerTier: true, personOwnerOnly: true, objectAction: 'write' },
    storedSession: false,
    objectType: 'project',
    fields: ['defaultVerifierPrincipalId'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Set or clear a Project's default Verifier",
  },
  {
    type: 'phase.default_verifier',
    family: 'phase',
    actIds: ['PJ4'],
    filerTier: 'owner',
    decider: { tier: 'person-owner', admitsOwnerTier: true, personOwnerOnly: true, objectAction: 'write' },
    storedSession: false,
    objectType: 'phase',
    fields: ['defaultVerifierPrincipalId'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Set or clear a Phase's default Verifier",
  },
  {
    type: 'charter.revision',
    family: 'charter',
    actIds: ['PJ5', 'R8'],
    filerTier: 'owner',
    decider: { tier: 'owner', admitsOwnerTier: true, objectAction: 'write' },
    storedSession: false,
    objectType: 'project',
    fields: ['version', 'content'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: 'Approve a Project Charter revision',
  },
  {
    type: 'phase.goal',
    family: 'phase',
    actIds: [],
    filerTier: 'owner',
    decider: { tier: 'owner', admitsOwnerTier: true, objectAction: 'write' },
    storedSession: false,
    objectType: 'phase',
    fields: ['goal', 'successCriteria'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Change a Phase's goal or success criteria",
  },
  {
    type: 'task.roles',
    family: 'task',
    actIds: ['T6', 'T12', 'T13', 'X13', 'A-12'],
    filerTier: 'owner',
    decider: { tier: 'owner', admitsOwnerTier: true, objectAction: 'shepherd' },
    storedSession: false,
    objectType: 'task',
    fields: ['shepherdPrincipalId', 'verifierPrincipalId', 'verificationNone', 'verificationMode'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Set a Task's Shepherd or Verifier role assignment or verification-none posture",
  },
  {
    type: 'task.access',
    family: 'task',
    actIds: ['X1'],
    filerTier: 'owner',
    decider: { tier: 'person-owner', admitsOwnerTier: true, personOwnerOnly: true, objectAction: 'admin' },
    storedSession: false,
    objectType: 'task',
    fields: ['restricted'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Change a Task's restricted access flag",
  },
  {
    type: 'phase.access',
    family: 'phase',
    actIds: ['X11'],
    filerTier: 'owner',
    decider: { tier: 'person-owner', admitsOwnerTier: true, personOwnerOnly: true, objectAction: 'admin' },
    storedSession: false,
    objectType: 'phase',
    fields: ['restricted'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Change a Phase's restricted access flag",
  },
  {
    type: 'report.visibility',
    family: 'report',
    actIds: [],
    filerTier: 'owner',
    decider: { tier: 'owner', admitsOwnerTier: true, objectAction: 'write' },
    storedSession: false,
    objectType: 'report',
    fields: ['visibility'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
      caseDGroupFields: [...S5_PRINCIPAL_AND_GROUP_FIELDS],
    },
    built: true,
    summary: "Change a Report's visibility",
  },

  // ── S7 Group-plane targets ──
  {
    type: 'group.member',
    family: 'group',
    actIds: ['R19', 'R20'],
    filerTier: 'administrator',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'group',
    fields: ['action', 'accountPrincipalId', 'expiresAt'],
    narrowableFields: ['expiresAt'],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: ['accountPrincipalId'],
    },
    built: true,
    summary: 'Add or remove a local Group membership row',
  },
  {
    type: 'group.steward',
    family: 'group',
    actIds: ['G3', 'G4', 'R21', 'R22'],
    filerTier: 'owner',
    decider: {
      tier: 'owner',
      admitsOwnerTier: true,
      rule: 'An owner row: a root session, with step-up. A manager row: root, an administrator signed in to the dashboard, or a live owner of the Group, with step-up.',
    },
    storedSession: false,
    objectType: 'group',
    fields: ['action', 'accountPrincipalId', 'role', 'expiresAt'],
    narrowableFields: ['expiresAt'],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
      caseDPrincipalFields: ['accountPrincipalId'],
    },
    built: true,
    summary: 'Appoint or remove a Group owner or manager row',
  },
  {
    type: 'group.lifecycle',
    family: 'group',
    actIds: ['R14', 'R15', 'R16'],
    filerTier: 'administrator',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'group',
    fields: ['action', 'handle', 'displayName', 'description'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create, rename, or delete a Group',
  },
  {
    type: 'group.ownership_status',
    family: 'group',
    actIds: ['R18'],
    filerTier: 'administrator',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'group',
    fields: ['ownershipEligible'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: "Change a Group's resource ownership eligibility",
  },
  {
    type: 'profile.assignment',
    family: 'profile',
    actIds: ['R30', 'R31'],
    filerTier: 'administrator',
    decider: { tier: 'root' },
    storedSession: false,
    objectType: 'profile',
    fields: ['action', 'subjectType', 'subjectId', 'expiresAt'],
    narrowableFields: ['expiresAt'],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      subjectField: true,
    },
    built: true,
    summary: 'Assign or unassign an access profile',
  },

  // ── Unbuilt in-CHECK placeholder (plugin.capability) ──
  {
    type: 'plugin.capability',
    family: 'plugin',
    actIds: ['PL1', 'PL2', 'PL3'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:write'],
      rule: 'Root, or an administrator signed in to the dashboard, with step-up.',
    },
    storedSession: true,
    objectType: 'service',
    fields: [
      'capability',
      'expiresAt',
      'operation',
      'pluginId',
      'plugin',
      'availability',
      'clearChoices',
      'policy',
      'values',
      'lockedKeys',
      'settings',
    ],
    narrowableFields: ['expiresAt'],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Grant a plugin capability or change a deployment plugin policy or capability setting',
  },

  // ── KA-2 & KA-3 knowledge source targets ──
  {
    type: 'knowledge.source_register',
    family: 'knowledge',
    actIds: ['KR1'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: true,
    objectType: 'service',
    fingerprintConfirmed: true,
    fields: ['bundle', 'slug', 'allowedNetworks', 'fulfils'],
    narrowableFields: ['allowedNetworks', 'slug'],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Register a knowledge source from a registration bundle',
  },
  {
    type: 'knowledge.source_certificate',
    family: 'knowledge',
    actIds: ['KR2'],
    filerTier: 'user',
    decider: { tier: 'administrator' },
    storedSession: true,
    objectType: 'service',
    fingerprintConfirmed: true,
    fields: ['certificatePem', 'endpointFingerprintSha256'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: "Replace a pinned knowledge source's endpoint certificate",
  },
  {
    type: 'knowledge.source_configuration',
    family: 'knowledge',
    actIds: ['R9'],
    filerTier: 'user',
    decider: { tier: 'root' },
    storedSession: true,
    objectType: 'service',
    fields: ['knowledgeQueryEndpoint', 'knowledgeSharedAccessEnabled', 'knowledgeSourceEnabled'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: "Change a knowledge Service's owner-plane configuration",
  },

  // ── RM-1 knowledge repository targets ──
  {
    type: 'knowledge.repository_attach',
    family: 'repository',
    actIds: ['RP1'],
    filerTier: 'user',
    decider: {
      requiredScopes: ['knowledge-repositories:write'],
      tier: 'repository',
      rule: "Root, an administrator signed in to the dashboard, the repository's registrant or the owner of the Group or Project: whoever holds the authority the requester lacks, inside the credential ceiling, with step-up.",
    },
    storedSession: false,
    objectType: 'repository',
    fields: ['group', 'project'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Attach a knowledge repository to a Group or Project',
  },
  {
    type: 'knowledge.repository_unregister',
    family: 'repository',
    actIds: ['RP2'],
    filerTier: 'user',
    decider: {
      requiredScopes: ['knowledge-repositories:write'],
      tier: 'repository',
      rule: "Root, an administrator signed in to the dashboard, or the repository's registrant, with step-up.",
    },
    storedSession: false,
    objectType: 'repository',
    fields: [],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Unregister a knowledge repository',
  },
  {
    type: 'knowledge.repository_erase',
    family: 'repository',
    actIds: [],
    filerTier: 'administrator',
    decider: { tier: 'administrator' },
    storedSession: false,
    objectType: 'repository',
    fields: [],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Erase an unregistered knowledge repository map',
  },

  // ── F2-MAIN S1 tranche-1 targets (migration 180) ──
  {
    type: 'service.lifecycle',
    family: 'service',
    actIds: ['B1', 'B2', 'B3'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with services:admin, with step-up.',
    },
    storedSession: true,
    objectType: 'service',
    fields: ['operation', 'version', 'expectedRevision'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Retire or delete a Connector or Service, or retire a descriptor version',
  },
  {
    type: 'knowledge.source_retire',
    family: 'knowledge',
    actIds: ['A-26', 'X8', 'X9', 'X10'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with services:admin, with step-up.',
    },
    storedSession: true,
    objectType: 'service',
    fields: ['operation', 'version', 'expectedRevision'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Retire or delete a knowledge source Service, or retire one of its descriptor versions',
  },
  {
    type: 'knowledge.repository_register',
    family: 'repository',
    actIds: ['RR1'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      requiredScopes: ['knowledge-repositories:write'],
      rule: 'Root, or an administrator signed in to the dashboard with knowledge-repositories:write who reads the knowledge Service, within the credential ceiling, with step-up.',
    },
    storedSession: true,
    objectType: 'repository',
    fields: ['serviceId', 'repositoryKey', 'displayName', 'defaultBranch', 'urlPattern'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Register a knowledge repository on a knowledge Service',
  },
  {
    type: 'knowledge.repository_update',
    family: 'repository',
    actIds: ['RR2'],
    filerTier: 'user',
    decider: {
      tier: 'repository',
      requiredScopes: ['knowledge-repositories:write'],
      rule: "Root, an administrator signed in to the dashboard, or the repository's registrant, with knowledge-repositories:write, with step-up.",
    },
    storedSession: false,
    objectType: 'repository',
    fields: ['displayName', 'defaultBranch', 'urlPattern'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: "Update a knowledge repository's display name, default branch, or URL pattern",
  },
  {
    type: 'knowledge.repository_detach',
    family: 'repository',
    actIds: ['RR3'],
    filerTier: 'user',
    decider: {
      tier: 'repository',
      requiredScopes: ['knowledge-repositories:write'],
      rule: "Root, an administrator signed in to the dashboard, the repository's registrant, or the owner of the Group or Project, with knowledge-repositories:write, with step-up.",
    },
    storedSession: false,
    objectType: 'repository',
    fields: ['attachmentId', 'group', 'project'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Detach a knowledge repository from a Group or Project',
  },
  // ── Note erase design v1.4 (owner rulings E784-E786, E794): one note of one native knowledge source ──
  {
    type: 'knowledge.note_erase',
    family: 'knowledge',
    // No direct door: no caller verb removes a note's bytes; the request is the only governed path.
    actIds: [],
    // The owner arm (the note's owner Account and its own Connectors and Agents) and the
    // administrator arm (admin reach on the source) are both checked by the resolver, not by the tier.
    filerTier: 'user',
    decider: {
      // Only the note's owner Account, on its own stored login session (E785 Q1 = B).
      tier: 'account',
      // The owner's nearest direct act on the note is the write door (retire, edit).
      requiredScopes: ['knowledge-contents:write'],
    },
    storedSession: true,
    objectType: 'service',
    fields: ['refSha256', 'handle'],
    narrowableFields: [],
    selfDecision: {
      // Admits the owner standing; case (a) is lifted by the target's own hook for the owner alone.
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Erase one note of one native knowledge source (approving signs an erasure order)',
  },
  // ── DD-7 (document door section 10): one original document of one native knowledge source ──
  {
    type: 'knowledge.document_erase',
    family: 'knowledge',
    // No direct door: no caller verb removes a document's bytes; the request is the only governed path.
    actIds: [],
    // The owner arm and the administrator arm, as for a note, both checked by the resolver.
    filerTier: 'user',
    decider: {
      // Only the document's owner Account, on its own stored login session.
      tier: 'account',
      // The owner's nearest direct act on the document is the document write door (retire): E789.
      requiredScopes: ['knowledge-documents:write'],
    },
    storedSession: true,
    objectType: 'service',
    fields: ['refSha256', 'handle'],
    narrowableFields: [],
    selfDecision: {
      // Admits the owner standing; case (a) is lifted by the target's own hook for the owner alone.
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Erase one document of one native knowledge source (approving signs an erasure order)',
  },
  {
    type: 'blueprint.lifecycle',
    family: 'blueprint',
    actIds: ['A-19', 'A-20', 'A-21'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      requiredScopes: ['blueprints:admin'],
      rule: 'Root, or an administrator other than the version author signed in to the dashboard with blueprints:admin, with step-up.',
    },
    storedSession: true,
    objectType: 'blueprint',
    fields: ['operation', 'version', 'note'],
    narrowableFields: [],
    selfDecision: {
      mode: 'never_self_decided_by_requester',
      caseC: 'none',
    },
    built: true,
    summary: 'Publish, reject, or retire a Blueprint version',
  },

  // ── F2-MAIN T2a targets (migration 182) ──
  {
    type: 'task.archive',
    family: 'task',
    actIds: ['T3', 'T4', 'T5', 'T10', 'T11', 'A-7'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      requiredScopes: ['tasks:write'],
      objectAction: 'write',
      rule: 'Root, or an administrator signed in to the dashboard with tasks:write and write on the Task, with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: ['operation', 'reason'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Archive or restore a Task across account-ownership or project-archive lock',
  },
  {
    type: 'task.delete',
    family: 'task',
    actIds: ['X2', 'A-9'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['tasks:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with tasks:admin and admin on the Task, with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: ['expectedStatus'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Permanently delete a Task',
  },
  {
    type: 'phase.delete',
    family: 'phase',
    actIds: ['X12', 'A-8'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['phases:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with phases:admin and admin on the Phase, with step-up.',
    },
    storedSession: true,
    objectType: 'phase',
    fields: ['expectedRevision'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Permanently delete an empty non-inbox Phase',
  },
  {
    type: 'report.delete',
    family: 'report',
    actIds: ['X13', 'A-12'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['reports:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with reports:admin and admin on the Report, with step-up.',
    },
    storedSession: true,
    objectType: 'report',
    fields: ['mode'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Soft-delete or hard-delete a Report',
  },
  {
    type: 'task.owner_completion',
    family: 'task',
    actIds: ['T12', 'A-11'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['tasks:write'],
      objectAction: 'write',
      rule: 'Root or an administrator signed in to the dashboard with tasks:write and write on the Task, who also holds account control of the Task (or is its independent Verifier in review for a whole-Task completion), with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: ['subtaskId', 'status', 'reviewNote'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Mark a Subtask completed under account-control authority',
  },

  // ── F2-MAIN T2b targets (migration 183) ──
  {
    type: 'skill.owner',
    family: 'skill',
    actIds: ['X5'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['skills:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with skills:admin and admin on the Skill, with step-up.',
    },
    storedSession: true,
    objectType: 'skill',
    fields: [OWNER_ID_FIELD, 'expectedRevision', 'reason'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: [OWNER_ID_FIELD],
      caseDGroupFields: [OWNER_ID_FIELD],
    },
    built: true,
    summary: 'Set or transfer ownership of a Skill to an active person Account or Group',
  },
  {
    type: 'knowledge.forge_declaration',
    family: 'repository',
    actIds: ['RP3', 'RP4', 'RP5', 'RP6'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      requiredScopes: ['knowledge-repositories:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with knowledge-repositories:admin, with step-up.',
    },
    storedSession: true,
    fields: [
      'kind',
      'operation',
      'host',
      'port',
      'schemes',
      'sshHostKey',
      'allowPrivateAddress',
      'requireCredential',
      'providerType',
      'apiBaseUrl',
      'name',
      'credentialScope',
      'orgName',
      'allowedUrlPrefixes',
      'usableBy',
      'audienceCeiling',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Declare or change a forge host or credential reference',
  },

  // ── F2-MAIN T3a targets (migration 184) ──
  {
    type: 'identity.home_group',
    family: 'identity',
    actIds: ['PR8'],
    filerTier: 'owner',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: ['groupId'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'target_id',
      caseDGroupFields: ['groupId'],
    },
    built: true,
    summary: "Set an Account's home Group pointer to a featured Group the Account belongs to",
  },
  {
    type: 'connector.object_cap',
    family: 'identity',
    actIds: ['CN1'],
    filerTier: 'user',
    decider: {
      tier: 'account',
      rule: "Only the Account that owns the Connector on its own stored login session (root/administrator not substituted), with step-up.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: ['objects', 'reason'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Set or change own_expression.objects on a direct non-Main Connector of your Account',
  },
  {
    type: 'identity.main_appointment',
    family: 'identity',
    actIds: ['PR9'],
    filerTier: 'owner',
    decider: {
      tier: 'account',
      rule: "Only the Account that owns the Connector, signed in to the dashboard, with step-up: the same act the owner-control door admits. Neither root nor an administrator appoints another Account's Main.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: ['enabled', 'reason'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: "Appoint an active Connector as the Account's main Connector",
  },
  {
    type: 'connector.register',
    family: 'service',
    actIds: ['SV1', 'SV2'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:write'],
      rule: "Root, or an administrator signed in to the dashboard with services:write, with step-up. Only root registers a Connector under another Account; a first credential lies within the decider's own scopes.",
    },
    storedSession: true,
    objectType: 'service',
    fields: [
      'slug',
      'name',
      'description',
      'kind',
      'runtimeMode',
      'telemetryTier',
      'ownerAccountId',
      'issueCredential',
      'descriptor',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'target_id',
      caseDPrincipalFields: ['ownerAccountId'],
    },
    built: true,
    summary: 'Register a Connector Service and paired principal under an Account',
  },
  {
    type: 'connector.hold_enrolment',
    family: 'service',
    actIds: ['CH1', 'CH2'],
    filerTier: 'owner',
    decider: {
      tier: 'account',
      rule: 'Only the Account that enrols or leaves, signed in to the dashboard with a role that may write, with step-up: the same act the enrolment door admits.',
    },
    storedSession: true,
    objectType: 'principal',
    fields: ['operation', 'accountId'],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Enrol an Account in or leave Budgets connector holds',
  },
  {
    type: 'connector.hold',
    family: 'service',
    actIds: ['CH3', 'CH4', 'CH5'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:write'],
      rule: 'Root, or an administrator signed in to the dashboard with services:write, with step-up.',
    },
    storedSession: true,
    objectType: 'principal',
    fields: [
      'operation',
      'connectorIds',
      'reasonCode',
      'reasonText',
      'expiresAt',
      'agentsOnly',
      'newCrossing',
      'reason',
      'extraShare',
      'extraAmount',
      'durationHours',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Set, clear, or release connector quota holds',
  },

  // ── F2-MAIN T3b targets (migration 185) ──
  {
    type: 'appearance.change',
    family: 'appearance',
    actIds: ['R1', 'R2', 'R3', 'R4'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation',
      'displayName',
      'loginTitle',
      'loginSubtitle',
      'defaultTheme',
      'accentColor',
      'description',
      'links',
      'teamMarkdown',
      'versionNo',
      'kind',
      'assetBase64',
      'contentType',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Save, reset, revert, or upload an asset for deployment Appearance',
  },
  {
    type: 'webhook.change',
    family: 'webhook',
    actIds: ['R5', 'R6', 'R7'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation',
      'events',
      'description',
      'active',
      'subscriberPrincipalId',
      'subscriberCredentialId',
      'deliveryCursor',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create, update, or delete an observation webhook subscription',
  },
  {
    type: 'litellm.change',
    family: 'litellm',
    actIds: ['R32', 'R33', 'R34', 'R35'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation',
      'modelName',
      'providerModel',
      'apiBase',
      'apiKeyEnv',
      'mode',
      'id',
      'name',
      'agentId',
      'projectId',
      'models',
      'maxBudget',
      'budgetDuration',
      'duration',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create or delete a LiteLLM model or budget key',
  },
  {
    type: 'notification.endpoint',
    family: 'notification',
    actIds: ['R46', 'R47'],
    filerTier: 'owner',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: ['operation', 'principalId', 'kind', 'target', 'enabled'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: ['principalId'],
    },
    built: true,
    summary: 'Upsert or delete a human exception notification endpoint',
  },
  {
    type: 'directory_group.reference',
    family: 'directory_group',
    actIds: ['R23', 'R24'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'group',
    fields: ['operation', 'name', 'description'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Bind a retained directory group reference into a Group or delete an unbound reference',
  },
  {
    type: 'profile.definition',
    family: 'profile',
    actIds: ['R25', 'R26', 'R27', 'R28', 'R29'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'profile',
    fields: ['operation', 'name', 'description', 'rules', 'versionId'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create, update, delete, version, or publish an Access Profile definition',
  },

  // ── F2-MAIN T3c targets (migration 186) ──
  {
    type: 'task.stream_redact',
    family: 'task',
    actIds: ['T7'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: 'A root login session signed in to the dashboard, with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: ['entryId', 'mode', 'reason', 'target', 'dryRun'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Redact a Task stream entry',
  },
  {
    type: 'task.native_quarantine',
    family: 'task',
    actIds: ['T8', 'T9'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'task',
    fields: [
      'schemaVersion',
      'deploymentId',
      'storeId',
      'snapshotSha256',
      'taskId',
      'legacyReservation',
      'bindRows',
      'consumeRows',
      'jobs',
      'outbox',
      'artifacts',
      'manifest',
      'dryRun',
      'operation',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Import or dry-run a legacy native-execution quarantine snapshot',
  },
  {
    type: 'project.create_group_owned',
    family: 'project',
    actIds: ['PJ6'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['projects:write'],
      rule: 'Root, or an administrator signed in to the dashboard with projects:write, with step-up.',
    },
    storedSession: true,
    objectType: 'project',
    fields: [
      'name',
      'description',
      'goal',
      'status',
      'is_hidden',
      'ownerPrincipalId',
      'projectId',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDGroupFields: ['ownerPrincipalId'],
    },
    built: true,
    summary: 'Create a Group-owned Project',
  },
  {
    type: 'group.home_pointer',
    family: 'group',
    actIds: ['R17'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'group',
    fields: ['operation', 'action'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Clear all Account home Group pointers to a Group',
  },

  // ── F2-MAIN T3d targets (migration 187, E716) ──
  {
    type: 'identity.terminate',
    family: 'identity',
    actIds: ['PR7'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: ['operation', 'principalId', 'reason'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'target_id',
    },
    built: true,
    summary: 'Terminate a principal and its delegation subtree (irreversible cascade)',
  },
  {
    type: 'skill.lifecycle',
    family: 'skill',
    actIds: ['S1', 'X3', 'X4', 'X6', 'A-29'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['skills:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with skills:admin, with step-up.',
    },
    storedSession: true,
    objectType: 'skill',
    fields: [
      'operation',
      'version',
      'note',
      'is_global',
      'isGlobal',
      'expectedRevision',
      'reason',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Publish or retire a Skill version, change Skill audience, or delete an unused Skill',
  },
  {
    type: 'personality.rows',
    family: 'personality',
    actIds: ['PE1', 'PE2', 'PE3', 'A-27'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'personality',
    fields: [
      'operation',
      'slug',
      'name',
      'description',
      'category',
      'color',
      'content',
      'reason',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create, update, or retire a managed Personality',
  },
  {
    type: 'identity_provider.policy',
    family: 'identity_provider',
    actIds: ['R36', 'R37', 'R38', 'R39', 'R40', 'R41', 'R43', 'R44', 'R45'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation',
      'name',
      'issuer',
      'discoveryUrl',
      'clientId',
      'clientAuthMethod',
      'clientSecretEnv',
      'clientPrivateKeyEnv',
      'subjectImmutable',
      'status',
      'scopesRequested',
      'extraAuthorizeParams',
      'additionalEndpointOrigins',
      'handleClaim',
      'displayNameClaim',
      'emailClaim',
      'groupsClaim',
      'requiredClaims',
      'provisioningMode',
      'groupBindingMode',
      'scimGroupRefAttribute',
      'loginGroupWhitelistEnabled',
      'allowPrivateIssuerAddress',
      'allowClaimMatching',
      'retainIdToken',
      'providerOwnsProfile',
      'clockSkewSeconds',
      'sessionTtlSeconds',
      'authenticationRequestTtlSeconds',
      'backchannelLogoutEnabled',
      'scimHeartbeatIntervalHours',
      'stepUpPolicy',
      'principalId',
      'groupId',
      'linkId',
      'reason',
    ],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: ['principalId', 'scimBearerPrincipalId'],
      caseDGroupFields: ['groupId'],
    },
    built: true,
    summary: 'Create, update, delete, test, or configure an SSO Identity Provider or unlink an external identity',
  },
  {
    type: 'gateway.installation_bind',
    family: 'gateway',
    actIds: ['GW1', 'GW2'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: binding or revoking a messaging gateway installation is root-only.",
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation', 'gatewayServiceId', 'installationId', 'platformProvider',
      'workspaceId', 'workspaceNameHint', 'verificationMode', 'verifyConfigJson', 'reason',
    ],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    built: true,
    summary: 'Bind or revoke a messaging gateway installation',
  },
  {
    type: 'gateway.venue_override',
    family: 'gateway',
    actIds: ['GW3', 'GW4'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: binding or raising a room disclosure clearance is root-only.",
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation', 'installationId', 'venueBindingId', 'venueKind', 'venueExternalId',
      'parentVenueExternalId', 'venueNameHint', 'clearanceScopes', 'projectFilterIds',
      'inheritToThreads', 'reason',
    ],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    built: true,
    summary: 'Bind or raise a messaging room disclosure clearance ceiling',
  },
  {
    type: 'gateway.venue_bind',
    family: 'gateway',
    actIds: ['GW5', 'GW5b'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with services:admin, with step-up.',
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation', 'venueBindingId', 'clearanceScopes', 'projectFilterIds', 'inheritToThreads', 'reason',
    ],
    narrowableFields: ['clearanceScopes', 'projectFilterIds', 'inheritToThreads'],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    built: true,
    summary: 'Protectively narrow or revoke a messaging room disclosure clearance',
  },
  {
    type: 'identity.platform_link_revoke',
    family: 'identity',
    actIds: ['GW6'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      requiredScopes: ['principals:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with principals:admin, with step-up.',
    },
    storedSession: true,
    objectType: null,
    fields: ['linkId', 'accountPrincipalId', 'reason'],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none', caseDPrincipalFields: ['accountPrincipalId'] },
    built: true,
    summary: 'Revoke a linked external messaging identity and all active gateway OBO sessions under it',
  },
  // ── CodeMap v2 RM-1b (owner ruling E961(b), migration 202; Q2 A): an Agent's request for Rebuild now ──
  {
    type: 'knowledge.repository_rebuild',
    family: 'repository',
    actIds: ['RP7'],
    filerTier: 'user',
    decider: {
      tier: 'owner',
      admitsOwnerTier: true,
      requiredScopes: ['knowledge-repositories:write'],
      rule: "Root, an administrator signed in to the dashboard, the repository's owner or registrant, or a live owner of a Group it is attached to, with step-up.",
    },
    storedSession: true,
    objectType: 'repository',
    fields: [],
    narrowableFields: [],
    selfDecision: { mode: 'account_owner_or_admin', caseC: 'none' },
    built: true,
    summary: "Rebuild a knowledge repository's code map now",
  },
  // ── F9 Tool Registry v1.5 (e624356a, E1053) ──
  {
    type: 'tool.connector.enable',
    family: 'tool',
    actIds: ['TL1'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      admitsToolManagerGroup: true,
      rule: 'Root, an administrator login session, or an active member of the local Tool Managers Group, with step-up.',
    },
    storedSession: true,
    objectType: 'tool',
    fields: ['reason'],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    built: true,
    summary: 'Enable unit dispatch for a Connector tool',
  },
  {
    type: 'tool.connector.disable',
    family: 'tool',
    actIds: ['TL2'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      admitsToolManagerGroup: true,
      rule: 'Root, an administrator login session, or an active member of the local Tool Managers Group, with step-up.',
    },
    storedSession: true,
    objectType: 'tool',
    fields: ['reason'],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    built: true,
    summary: 'Disable unit dispatch for a Connector tool',
  },
  {
    type: 'tool.connector.owner',
    family: 'tool',
    actIds: ['TL3'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      rule: 'Root or an administrator login session, with step-up.',
    },
    storedSession: true,
    objectType: 'tool',
    fields: ['ownerPrincipalId', 'reason'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: ['ownerPrincipalId'],
      caseDGroupFields: ['ownerPrincipalId'],
    },
    built: true,
    summary: 'Transfer or clear the accountable owner of a Connector tool',
  },
  {
    type: 'tool.manager_group.set',
    family: 'tool',
    actIds: ['TL4'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      rule: 'Root or an administrator login session, with step-up.',
    },
    storedSession: true,
    objectType: null,
    fields: ['managerGroupPrincipalId', 'reason'],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDGroupFields: ['managerGroupPrincipalId'],
    },
    built: true,
    summary: 'Set or clear the local Tool Managers Group',
  },
  // ── F8 v1.1 (owner ruling E1116, migration 215): broker audiences & venue watchdog override ──
  {
    type: 'gateway.broker_audience',
    family: 'gateway',
    actIds: ['GW7', 'GW7b'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: 'A root login session signed in to the dashboard, with step-up: binding or revoking a gateway broker audience is root-only.',
    },
    storedSession: true,
    objectType: null,
    fields: [
      'operation', 'audienceId', 'brokerServiceId', 'introspectorServiceId', 'gatewayServiceId',
      'installationId', 'relevantGroupIds', 'venueSelectorMap', 'gatewaySelectorMap',
      'subjectSelectorMode', 'reason',
    ],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    built: true,
    summary: 'Bind or revoke a gateway broker audience entitlement',
  },
  {
    type: 'gateway.watchdog_override',
    family: 'gateway',
    actIds: ['GW8'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: 'A root login session signed in to the dashboard, with step-up: overriding a muted gateway venue watchdog is root-only.',
    },
    storedSession: true,
    objectType: null,
    fields: ['operation', 'venueBindingId', 'overrideUntil', 'reason'],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    built: true,
    summary: 'Grant a time-bounded root override on a muted gateway venue watchdog',
  },
  // ── SD-C1 / SD-C2 (Shepherd delta §3(c), E1298, migration 219) ──
  {
    type: 'task.connector_selection',
    family: 'task',
    actIds: [],
    filerTier: 'user',
    decider: {
      tier: 'account',
      rule: "The Connector's owning human Account on its own stored login session (or an administrator login session when the Connector's owner is not a person), with step-up.",
    },
    storedSession: true,
    objectType: 'service',
    fields: ['targetType', 'targetId', 'role', 'serviceId', 'reason'],
    narrowableFields: [],
    selfDecision: { mode: 'account_owner_or_admin', caseC: 'none' },
    slice: 'SD-C2',
    built: false,
    summary: 'Approve naming an on-approval Connector for a Task, Project, or Phase role',
  },
  {
    type: 'service.selectability_share',
    family: 'service',
    actIds: [],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:write'],
      rule: 'Root or an administrator signed in to the dashboard with services:write, with step-up: marking a Connector shared requires administrator approval (Q9 B, E1283).',
    },
    storedSession: true,
    objectType: 'service',
    fields: ['reason'],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    slice: 'SD-C2',
    built: false,
    summary: 'Approve setting a Connector selectability mode to shared',
  },
  // ── Execution Options v3.8 Slice X5 (§7, §18 rows 14-15, 20; E1368, E1369) ──
  {
    type: 'task.execution_settings',
    family: 'task',
    actIds: ['T16'],
    filerTier: 'user',
    decider: {
      tier: 'owner',
      admitsOwnerTier: true,
      personOwnerOnly: false,
      objectAction: 'write',
      requiredScopes: ['tasks:write'],
      rule: "The Task's owner, a Project owner, or root or an administrator, on a stored dashboard login session with step-up (never over MCP); if executionWarrantId is named, only someone who may also pick that Warrant.",
    },
    storedSession: true,
    objectType: 'task',
    fields: [
      'role',
      'serviceId',
      'descriptorVersion',
      'model',
      'effort',
      'personalityId',
      'unitRef',
      'unitInputs',
      'options',
      'parameters',
      'executionWarrantId',
      'reason',
    ],
    narrowableFields: [],
    selfDecision: { mode: 'account_owner_or_admin', caseC: 'none' },
    slice: 'X5',
    built: true,
    summary: "Change a Task role's execution settings (Connector, model, effort, unit, options, parameters, or Warrant)",
  },
  // ── F7-QUOTA S2 (design v1.1 section 4, C1; migration 232) ──
  {
    type: 'principal.quota',
    family: 'identity',
    actIds: ['Q1'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      rule: 'Root, or an administrator signed in to the dashboard, with step-up. Neither the filer nor its own non-administrator Account decides it.',
    },
    storedSession: true,
    objectType: 'principal',
    fields: ['quota', 'limit', 'expiresAt', 'reason'],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    slice: 'F7Q-S2',
    built: true,
    summary: "Change a Connector's or an Agent's limit",
  },
  // ── Runner identity S1 (design v0.2 A-7 and B2, card 7ad3f3f0; migration 234) ──
  {
    type: 'connector.invoker_disclosure',
    family: 'service',
    actIds: [],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      rule: 'Root, or an administrator signed in to the dashboard, with step-up. The request is never decided by its requester, and a non-administrator (the Connector owner included) does not decide it.',
    },
    storedSession: true,
    objectType: 'service',
    fields: ['groupIds', 'subjectMode', 'handleDisclosed', 'pushEnabled', 'reason'],
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    slice: 'RUNNER-S1',
    built: true,
    summary: 'Change what a Connector is told about the person who invoked a run',
  },
];

/**
 * W95 (design v1.4 section 3.2, census item 2; owner ruling E988): whether each
 * seeded target deletes or erases, declared for all 78 and merged into its
 * definition at seeding. Kept beside the rows rather than inside them so the
 * rows' own bytes (which several mutation drills anchor on) are unchanged.
 * `defineChangeTarget` refuses a target without a declaration, and the step-up
 * grace census checks each one against the target's accepted-operation constant
 * and the human-act catalogue's DELETE rows.
 */
export const DESTRUCTIVE_DECLARATIONS: Readonly<Record<string, ChangeTargetDestructive>> = Object.freeze({
  'grant.rows': 'never',
  'grant.edit': 'never',
  'grant.revoke': 'always',
  'credential.scopes': 'never',
  'credential.issue': 'never',
  'knowledge.compartment': 'never',
  'knowledge.shared_writer': 'never',
  'identity.role': 'never',
  'identity.create': 'never',
  'identity.status': 'never',
  'credential.revoke': 'never',
  'warrant.create': 'never',
  'warrant.edit': 'never',
  'warrant.revoke': 'never',
  'warrant.resume': 'never',
  'project.owner': 'never',
  'task.account_owner': 'never',
  'report.account_owner': 'never',
  'project.default_verifier': 'never',
  'phase.default_verifier': 'never',
  'charter.revision': 'never',
  'phase.goal': 'never',
  'task.roles': 'never',
  'task.access': 'never',
  'phase.access': 'never',
  'report.visibility': 'never',
  'group.member': 'always',
  'group.steward': 'always',
  'group.lifecycle': 'always',
  'group.ownership_status': 'never',
  'profile.assignment': 'always',
  'plugin.capability': 'never',
  'knowledge.source_register': 'never',
  'knowledge.source_certificate': 'never',
  'knowledge.source_configuration': 'never',
  'knowledge.repository_attach': 'never',
  'knowledge.repository_unregister': 'never',
  'knowledge.repository_erase': 'always',
  'service.lifecycle': ['delete'],
  'knowledge.source_retire': ['delete'],
  'knowledge.repository_register': 'never',
  'knowledge.repository_update': 'never',
  'knowledge.repository_detach': 'always',
  'knowledge.note_erase': 'always',
  'knowledge.document_erase': 'always',
  'blueprint.lifecycle': 'never',
  'task.archive': 'never',
  'task.delete': 'always',
  'phase.delete': 'always',
  'report.delete': 'always',
  'task.owner_completion': 'never',
  'skill.owner': 'never',
  'knowledge.forge_declaration': 'never',
  'identity.home_group': 'never',
  'connector.object_cap': 'never',
  'identity.main_appointment': 'never',
  'connector.register': 'never',
  'connector.hold_enrolment': 'never',
  'connector.hold': 'never',
  'appearance.change': 'never',
  'webhook.change': ['delete'],
  'litellm.change': ['model.delete', 'key.delete'],
  'notification.endpoint': ['delete', 'remove'],
  'directory_group.reference': ['delete'],
  'profile.definition': ['delete'],
  'task.stream_redact': 'always',
  'task.native_quarantine': 'never',
  'project.create_group_owned': 'never',
  'group.home_pointer': ['clear'],
  'identity.terminate': ['terminate'],
  'skill.lifecycle': ['delete'],
  'personality.rows': ['delete'],
  'identity_provider.policy': ['delete', 'link_delete', 'unlink', 'scim_client_clear', 'login_group_remove'],
  'gateway.installation_bind': ['revoke'],
  'gateway.venue_override': 'never',
  'gateway.venue_bind': ['revoke'],
  'identity.platform_link_revoke': 'always',
  // CodeMap v2 RM-1b (CM-1, joined with W95 at the beta.171 train): Rebuild now deletes nothing.
  'knowledge.repository_rebuild': 'never',
  // F9 Tool Registry v1.5 (e624356a, E1053)
  'tool.connector.enable': 'never',
  'tool.connector.disable': 'never',
  'tool.connector.owner': 'never',
  'tool.manager_group.set': 'never',
  // F8 v1.1 (E1116, migration 215): broker audience revoke is destructive; watchdog override deletes nothing.
  'gateway.broker_audience': ['revoke'],
  'gateway.watchdog_override': 'never',
  // SD-C1 (E1298, migration 219): Connector selection and selectability share delete nothing.
  'task.connector_selection': 'never',
  'service.selectability_share': 'never',
  // Execution Options v3.8 Slice X5 (migration 228): execution setting change requests delete nothing.
  'task.execution_settings': 'never',
  // F7-QUOTA S2 (migration 232): a quota change deletes nothing.
  'principal.quota': 'never',
  // Runner identity S1 (migration 234): a disclosure change deletes nothing.
  'connector.invoker_disclosure': 'never',
});

const INITIAL_TYPE_SET = new Set(INITIAL_DEFINITIONS.map((d) => d.type));
const INITIAL_DESTRUCTIVE = new Map<string, ChangeTargetDestructive | undefined>(
  INITIAL_DEFINITIONS.map((d) => [d.type, d.destructive ?? DESTRUCTIVE_DECLARATIONS[d.type]]));

function isDestructiveDeclaration(value: unknown): value is ChangeTargetDestructive {
  if (value === 'never' || value === 'always') return true;
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && v.length > 0);
}

/** The authority-bearing part of a definition, as one comparable string. */
function authorityFingerprint(def: Pick<ChangeTargetDefinition, 'decider' | 'selfDecision' | 'storedSession'>): string {
  const d = def.decider;
  return JSON.stringify({
    tier: d.tier,
    requiredScopes: [...(d.requiredScopes ?? [])].sort(),
    objectAction: d.objectAction ?? null,
    admitsOwnerTier: Boolean(d.admitsOwnerTier),
    personOwnerOnly: Boolean(d.personOwnerOnly),
    admitsManagerTier: Boolean(d.admitsManagerTier),
    mode: def.selfDecision.mode,
    storedSession: Boolean(def.storedSession),
  });
}

const INITIAL_AUTHORITY = new Map<string, string>(INITIAL_DEFINITIONS.map((d) => [d.type, authorityFingerprint({
  decider: normalizeDeciderSpec(d.decider),
  selfDecision: d.selfDecision,
  storedSession: Boolean(d.storedSession),
})]));
const INITIAL_RUNTIME_HANDLERS = new Map<
  string,
  Pick<DefineChangeTargetInput, 'resolve' | 'stale' | 'apply' | 'narrow' | 'deciderAccount'>
  & { liftCaseA?: ChangeTargetSelfDecisionSpec['liftCaseA'] }
>();
let seedingInitial = false;

const CHANGE_TARGET_REGISTRY = new Map<string, ChangeTargetDefinition>();

/**
 * Register or update a change target definition in the shared target table
 * (section 8.3 and Check Note N6).
 */
export function defineChangeTarget(input: DefineChangeTargetInput): ChangeTargetDefinition {
  if (!input || typeof input.type !== 'string' || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(input.type)) {
    throw new Error(`defineChangeTarget: invalid target type '${String(input?.type)}'`);
  }
  const family = input.family ?? inferFamilyFromType(input.type);
  if (!FAMILY_SCOPE_MAP[family]) {
    throw new Error(`defineChangeTarget: unknown family '${String(family)}' for '${input.type}'`);
  }
  if (!input.selfDecision || typeof input.selfDecision !== 'object' || !input.selfDecision.mode) {
    throw new Error(`defineChangeTarget: target '${input.type}' must declare an explicit selfDecision spec (Check Note N6)`);
  }
  // W95 census item 2: every target declares whether it deletes or erases. A
  // family module re-declaring a seeded target inherits the table's value and
  // may not declare a different one.
  const seededDestructive = seedingInitial ? undefined : INITIAL_DESTRUCTIVE.get(input.type);
  const destructive = input.destructive ?? seededDestructive;
  if (!isDestructiveDeclaration(destructive)) {
    throw new Error(`defineChangeTarget: target '${input.type}' must declare its destructive attribute ('never', 'always' or the operations that delete)`);
  }
  if (seededDestructive !== undefined && input.destructive !== undefined
    && JSON.stringify(input.destructive) !== JSON.stringify(seededDestructive)) {
    throw new Error(`defineChangeTarget: '${input.type}' re-declares its destructive attribute differently from the target table`);
  }
  const decider = normalizeDeciderSpec(input.decider);
  const definition: ChangeTargetDefinition = {
    type: input.type,
    destructive: Array.isArray(destructive) ? Object.freeze([...destructive]) : destructive,
    family,
    actIds: [...input.actIds],
    filerTier: input.filerTier,
    decider: {
      ...decider,
      rule: deciderRuleFromSpec(input.type, decider),
    },
    storedSession: Boolean(input.storedSession),
    objectType: input.objectType ?? null,
    ...(input.multiObject ? { multiObject: true } : {}),
    ...(input.twoStep ? { twoStep: true } : {}),
    ...(input.fingerprintConfirmed ? { fingerprintConfirmed: true } : {}),
    fields: [...input.fields],
    narrowableFields: [...(input.narrowableFields ?? [])],
    selfDecision: {
      mode: input.selfDecision.mode,
      caseC: input.selfDecision.caseC ?? 'none',
      ...(input.selfDecision.caseDChainRootFields ? { caseDChainRootFields: [...input.selfDecision.caseDChainRootFields] } : {}),
      ...(input.selfDecision.caseDPrincipalFields ? { caseDPrincipalFields: [...input.selfDecision.caseDPrincipalFields] } : {}),
      ...(input.selfDecision.caseDGroupFields ? { caseDGroupFields: [...input.selfDecision.caseDGroupFields] } : {}),
      ...(input.selfDecision.beforeGrantGroupGrantee ? { beforeGrantGroupGrantee: true } : {}),
      ...(input.selfDecision.subjectField ? { subjectField: true } : {}),
      ...(input.selfDecision.liftCaseA ? { liftCaseA: input.selfDecision.liftCaseA } : {}),
    },
    ...(input.slice ? { slice: input.slice } : {}),
    built: input.built ?? (input.slice === undefined),
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.resolve ? { resolve: input.resolve } : {}),
    ...(input.stale ? { stale: input.stale } : {}),
    ...(input.apply ? { apply: input.apply } : {}),
    ...(input.narrow ? { narrow: input.narrow } : {}),
    ...(input.deciderAccount ? { deciderAccount: input.deciderAccount } : {}),
  };
  if (!seedingInitial && INITIAL_TYPE_SET.has(definition.type)) {
    // The table is the one authority record: a family module that re-declares
    // a seeded target must declare the SAME decider and self-decision posture,
    // or the process refuses to start (a decider weakened in one copy only
    // would otherwise hold until the next reset).
    const seeded = INITIAL_AUTHORITY.get(definition.type);
    const declared = authorityFingerprint(definition);
    if (seeded !== undefined && seeded !== declared) {
      throw new Error(`defineChangeTarget: '${definition.type}' re-declares its decider authority differently from the target table (${declared} vs ${seeded})`);
    }
  }
  if (!seedingInitial && INITIAL_TYPE_SET.has(definition.type)
    && (input.resolve || input.stale || input.apply || input.narrow || input.deciderAccount || input.selfDecision.liftCaseA)) {
    INITIAL_RUNTIME_HANDLERS.set(definition.type, {
      ...(input.resolve ? { resolve: input.resolve } : {}),
      ...(input.stale ? { stale: input.stale } : {}),
      ...(input.apply ? { apply: input.apply } : {}),
      ...(input.narrow ? { narrow: input.narrow } : {}),
      ...(input.deciderAccount ? { deciderAccount: input.deciderAccount } : {}),
      // A family module's case (a) hook survives a re-seed like its other runtime handlers.
      ...(input.selfDecision.liftCaseA ? { liftCaseA: input.selfDecision.liftCaseA } : {}),
    });
  }
  CHANGE_TARGET_REGISTRY.set(definition.type, definition);
  return definition;
}

function seedInitialDefinitions(): void {
  seedingInitial = true;
  try {
    CHANGE_TARGET_REGISTRY.clear();
    for (const entry of INITIAL_DEFINITIONS) {
      const runtime = INITIAL_RUNTIME_HANDLERS.get(entry.type);
      const destructive = entry.destructive ?? DESTRUCTIVE_DECLARATIONS[entry.type];
      if (!runtime) {
        defineChangeTarget({ ...entry, ...(destructive !== undefined ? { destructive } : {}) });
        continue;
      }
      const { liftCaseA, ...handlers } = runtime;
      defineChangeTarget({
        ...entry,
        ...(destructive !== undefined ? { destructive } : {}),
        ...handlers,
        ...(liftCaseA ? { selfDecision: { ...entry.selfDecision, liftCaseA } } : {}),
      });
    }
  } finally {
    seedingInitial = false;
  }
}

seedInitialDefinitions();

/** Read-only snapshot view of the target table keyed by target type. */
export const CHANGE_TARGET_TABLE: ReadonlyMap<string, ChangeTargetDefinition> = CHANGE_TARGET_REGISTRY;

export function getChangeTargetDefinition(type: string | null | undefined): ChangeTargetDefinition | undefined {
  if (typeof type !== 'string') return undefined;
  return CHANGE_TARGET_REGISTRY.get(type);
}

export function listRegisteredChangeTargets(): ChangeTargetDefinition[] {
  return [...CHANGE_TARGET_REGISTRY.values()];
}

export function unregisterChangeTarget(type: string): boolean {
  return CHANGE_TARGET_REGISTRY.delete(type);
}

export function resetChangeTargetTableForTests(): void {
  seedInitialDefinitions();
}

/**
 * Check Note N6, READ AT RUNTIME: the decider standings each declared
 * `selfDecision.mode` admits. The decide arm refuses any other standing, so a
 * row cannot say `admin_step_up_only` while a person who is neither root nor
 * an administrator decides it.
 *   - `admin_step_up_only` and `main_family_scope_except_own`: root or an
 *     administrator login session only;
 *   - `account_owner_or_admin` and `never_self_decided_by_requester`: root, an
 *     administrator, or an owner standing (a person, a Group owner, a Group
 *     manager where the tier admits one).
 * `never_self_decided_by_requester` also never lifts case (a) through a
 * target hook: the requester's own Account decides it only where the generic
 * administrator rule (E625-E628) lifts it.
 */
export const SELF_DECISION_MODE_STANDINGS: Readonly<Record<ChangeTargetSelfDecisionMode, readonly string[]>> = {
  admin_step_up_only: ['root', 'administrator'],
  main_family_scope_except_own: ['root', 'administrator'],
  account_owner_or_admin: ['root', 'administrator', 'owner', 'group-owner', 'group-manager'],
  never_self_decided_by_requester: ['root', 'administrator', 'owner', 'group-owner', 'group-manager'],
};

/** Whether the declared self-decision mode of `type` admits a decider of `standing` (true for an unregistered type). */
export function selfDecisionModeAdmits(type: string | null | undefined, standing: string | null | undefined): boolean {
  const def = getChangeTargetDefinition(type);
  if (!def) return true;
  if (!standing) return false;
  if (standing === 'tool-manager' && def.decider.admitsToolManagerGroup === true) return true;
  return (SELF_DECISION_MODE_STANDINGS[def.selfDecision.mode] ?? []).includes(standing);
}

/** Whether a target hook (`liftCaseA`, the repository rule) may lift case (a) under the declared mode. */
export function selfDecisionModeAllowsLiftHook(type: string | null | undefined): boolean {
  const def = getChangeTargetDefinition(type);
  return !def || def.selfDecision.mode !== 'never_self_decided_by_requester';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extract the per-target self-decision references for cases (c) and (d) from
 * the target's `selfDecision` specification (Check Note N6).
 */
export function collectSelfDecisionRefs(
  targetType: string,
  row: { target_id?: unknown },
  before: Record<string, any>,
  approved: Record<string, any>,
): {
  caseCHolderIds: string[];
  caseDChainRootIds: string[];
  caseDPrincipalIds: string[];
  groupIds: string[];
} {
  const def = getChangeTargetDefinition(targetType);
  const spec = def?.selfDecision;
  const caseCHolderIds: string[] = [];
  const caseDChainRootIds: string[] = [];
  const caseDPrincipalIds: string[] = [];
  const groupIds: string[] = [];

  if (spec) {
    const caseC = spec.caseC ?? 'none';
    if (typeof caseC === 'function') {
      const value = caseC(row, before, approved);
      if (value) caseCHolderIds.push(String(value));
    } else if (caseC === 'target_id') {
      if (row.target_id) caseCHolderIds.push(String(row.target_id));
    } else if (caseC === 'before_holder_principal_id') {
      if (before.holderPrincipalId) caseCHolderIds.push(String(before.holderPrincipalId));
    } else if (caseC === 'before_grant_principal_grantee') {
      if (before.grant?.granteeType === 'principal' && before.grant?.granteeId) {
        caseCHolderIds.push(String(before.grant.granteeId));
      }
    }

    for (const field of spec.caseDChainRootFields ?? []) {
      const value = approved[field] ?? before[field] ?? (field === 'holderPrincipalId' ? before.holder?.principalId : null);
      if (value) caseDChainRootIds.push(String(value));
    }

    for (const field of spec.caseDPrincipalFields ?? []) {
      const value = approved[field];
      if (typeof value === 'string' && value.length > 0) {
        if (!S5_PRINCIPAL_AND_GROUP_FIELDS.includes(field as any) || UUID_RE.test(value)) {
          caseDPrincipalIds.push(value);
        }
      }
    }

    for (const field of spec.caseDGroupFields ?? []) {
      const value = approved[field];
      if (typeof value === 'string' && UUID_RE.test(value)) {
        groupIds.push(value);
      }
    }

    if (spec.beforeGrantGroupGrantee && before.grant?.granteeType === 'group' && before.grant?.granteeId) {
      groupIds.push(String(before.grant.granteeId));
    }

    if (spec.subjectField) {
      if (approved.subject?.type === 'user' && approved.subject?.id) {
        caseDPrincipalIds.push(String(approved.subject.id));
      }
      if (approved.subject?.type === 'group' && approved.subject?.id) {
        groupIds.push(String(approved.subject.id));
      }
    }
  }

  // Always preserve generic accountId / subject fallbacks if a target carries them
  if (approved.accountId && !caseDPrincipalIds.includes(String(approved.accountId))) {
    caseDPrincipalIds.push(String(approved.accountId));
  }
  if (approved.subject?.type === 'user' && approved.subject?.id && !caseDPrincipalIds.includes(String(approved.subject.id))) {
    caseDPrincipalIds.push(String(approved.subject.id));
  }
  if (approved.subject?.type === 'group' && approved.subject?.id && !groupIds.includes(String(approved.subject.id))) {
    groupIds.push(String(approved.subject.id));
  }

  return {
    caseCHolderIds,
    caseDChainRootIds,
    caseDPrincipalIds,
    groupIds,
  };
}
