import {
  CHANGE_TARGET_TABLE,
  FAMILY_SCOPE_MAP,
  collectSelfDecisionRefs,
  deciderRuleFromSpec,
  defineChangeTarget,
  getChangeTargetDefinition,
  listRegisteredChangeTargets,
  resetChangeTargetTableForTests,
  selfDecisionModeAdmits,
  selfDecisionModeAllowsLiftHook,
  SELF_DECISION_MODE_STANDINGS,
  unregisterChangeTarget,
  type CaseCExtractor,
  type ChangeTargetDeciderSpec,
  type ChangeTargetDeciderTier,
  type ChangeTargetDefinition,
  type ChangeTargetFamily,
  type ChangeTargetFamilyRule,
  type ChangeTargetObjectType,
  type ChangeTargetResolveContext,
  type ChangeTargetSelfDecisionMode,
  type ChangeTargetSelfDecisionSpec,
  type DefineChangeTargetInput,
} from './changeTargetTable';

export {
  CHANGE_TARGET_TABLE,
  FAMILY_SCOPE_MAP,
  collectSelfDecisionRefs,
  deciderRuleFromSpec,
  defineChangeTarget,
  getChangeTargetDefinition,
  listRegisteredChangeTargets,
  resetChangeTargetTableForTests,
  selfDecisionModeAdmits,
  selfDecisionModeAllowsLiftHook,
  SELF_DECISION_MODE_STANDINGS,
  unregisterChangeTarget,
  type CaseCExtractor,
  type ChangeTargetDeciderSpec,
  type ChangeTargetDeciderTier,
  type ChangeTargetDefinition,
  type ChangeTargetFamily,
  type ChangeTargetFamilyRule,
  type ChangeTargetObjectType,
  type ChangeTargetResolveContext,
  type ChangeTargetSelfDecisionMode,
  type ChangeTargetSelfDecisionSpec,
  type DefineChangeTargetInput,
};

// changeTargets.ts — the target vocabulary of the universal change request
// (kind `change`; design ratified by owner ruling E325, sections 3, 4.2 and
// 5.1; card 502fb19e). One module with no imports, so the request service, the
// decide route and the approvals hub read ONE copy of each list.
//
// Every authority or configuration change a person can make in Settings is a
// target type, IN (requestable) or OUT by a declared rule. The IN list is the
// closed vocabulary migration 158 binds as `approvals_target_type_check`, and
// migration 176 widens with the two knowledge-source management targets
// (owner ruling E612, the E597 amendment section 4.2, slice KA-2), migration
// 178 with the three knowledge-repository targets (repository map design,
// owner ruling E538, slice RM-1), and migration 179 with a knowledge
// Service's owner-plane configuration (KA-3).

/** Every IN target type (section 3), in the order migrations 158, 176, 178 and 179 list them. */
export const CHANGE_TARGET_TYPES = [
  'grant.rows', 'grant.edit', 'grant.revoke',
  'credential.scopes', 'credential.issue', 'credential.revoke',
  'identity.create', 'identity.role', 'identity.status',
  'warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume',
  'group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status',
  'profile.assignment',
  'project.owner', 'task.account_owner', 'report.account_owner',
  'project.default_verifier', 'phase.default_verifier',
  'task.roles', 'charter.revision', 'phase.goal', 'task.access', 'phase.access', 'report.visibility',
  'plugin.capability', 'knowledge.compartment', 'knowledge.shared_writer',
  // migration 176 (KA-2): register a knowledge source; replace a pinned source's endpoint certificate.
  'knowledge.source_register', 'knowledge.source_certificate',
  // migration 178 (RM-1): attach a repository to a Group or a Project; unregister it; erase its map.
  'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase',
  // migration 179 (KA-3): change a knowledge Service's owner-plane configuration.
  'knowledge.source_configuration',
  // migration 180 (F2-MAIN S1): tranche-1 service, knowledge source, repository, and blueprint targets.
  'service.lifecycle', 'knowledge.source_retire',
  'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_detach',
  'blueprint.lifecycle',
  // migration 182 (F2-MAIN T2a): task, phase, and report lifecycle / owner-completion targets.
  'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
  // migration 183 (F2-MAIN T2b): skill ownership and forge host/credential declaration targets.
  'skill.owner', 'knowledge.forge_declaration',
  // migration 184 (F2-MAIN T3a): identity home group, main appointment, and connector register/hold targets.
  'identity.home_group', 'identity.main_appointment', 'connector.register',
  'connector.hold_enrolment', 'connector.hold',
  // migration 185 (F2-MAIN T3b): deployment, directory, profile, and notification config targets.
  'appearance.change', 'webhook.change', 'litellm.change',
  'notification.endpoint', 'directory_group.reference', 'profile.definition',
  // migration 186 (F2-MAIN T3c): task stream redact, native quarantine, group-owned project create, and group home pointer targets.
  'task.stream_redact', 'task.native_quarantine',
  'project.create_group_owned', 'group.home_pointer',
  // migration 187 (F2-MAIN T3d / E716): principal termination, skill lifecycle, personality rows, and identity-provider policy targets.
  'identity.terminate', 'skill.lifecycle',
  'personality.rows', 'identity_provider.policy',
  // migration 189 (note erase design v1.4, E794): erase one note of one native knowledge source.
  'knowledge.note_erase',
  // migration 190 (document door section 10, DD-7): erase one document of one native knowledge source.
  'knowledge.document_erase',
  // migration 198 (D1 Option A2, card 33329326, E945): Connector own_expression.objects cap.
  'connector.object_cap',
  // migration 200 (F8 Messaging Gateway border, E743/E752/E944): installation, venue override, protective narrow/revoke, platform link revoke.
  'gateway.installation_bind',
  'gateway.venue_override',
  'gateway.venue_bind',
  'identity.platform_link_revoke',
  // migration 202 (CodeMap design v2 RM-1b, E961(b), CQ4 / Q2 A): an Agent's request to rebuild one repository's code map now.
  'knowledge.repository_rebuild',
  // migration 207 (F9 Tool Registry v1.5, E1053)
  'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set',
  // migration 215 (F8 Messaging Gateway Completion v1.1, E1116): broker audience entitlement and venue watchdog override.
  'gateway.broker_audience',
  'gateway.watchdog_override',
  // migration 219 (SD-C1 Shepherd delta §3(c), E1298): Connector selection approval & share request.
  'task.connector_selection',
  'service.selectability_share',
  // migration 228 (Execution Options v3.8 Slice X5, §7, §18 rows 14-15, 20): Task role execution setting change requests.
  'task.execution_settings',
  // migration 232 (F7-QUOTA design v1.1 section 4, slice S2): a Connector's or an Agent's request for another limit.
  'principal.quota',
  // migration 234 (Runner Connector and invoker identity design v0.2, A-7 and D slice S1; card 7ad3f3f0): widening what a
  // Connector is told about the person who invoked a run, decided by an administrator only.
  'connector.invoker_disclosure',
] as const;
export type ChangeTargetType = (typeof CHANGE_TARGET_TYPES)[number];

/**
 * The knowledge-source management targets slice KA-2 builds (the E597
 * amendment, owner ruling E612, sections 4.2-4.4). Anyone the filing door
 * admits PREPARES one (an Agent included); a person decides it on the
 * dashboard with ONE step-up and a fingerprint confirmation, and the decision
 * runs the act's own core function as that person. Each changes no principal
 * and names no grantee.
 */
export const KNOWLEDGE_SOURCE_TARGET_TYPES: readonly ChangeTargetType[] = [
  'knowledge.source_register', 'knowledge.source_certificate',
];

/**
 * The third knowledge-source management target, slice KA-3 (the E597
 * amendment, owner ruling E612, sections 4.2-4.3; K-C6): a knowledge Service's
 * owner-plane configuration, filed with the "before" value of every field it
 * changes. Prepared by anyone the filing door admits; decided by a ROOT session
 * only (ROOT_SESSION_ONLY_TARGETS: the direct owner-plane act is the root
 * sentinel's, so an operator administrator sees the item and cannot decide it),
 * on a stored login session, with one step-up and no fingerprint. It reverses
 * the OUT entry `service.owner_plane` for knowledge Services only.
 */
export const KNOWLEDGE_CONFIGURATION_TARGET = 'knowledge.source_configuration' as const;

/**
 * The knowledge-repository targets slice RM-1 builds (repository map design,
 * owner ruling E538, sections 3.4 and 9.2). Each is about ONE repository
 * record, named by targetId, and names no grantee:
 *   - attach: `{group}` or `{project}`; it needs the authority over the record
 *     (its registrant or `knowledge-repositories:admin`) AND over the target
 *     (a Project's owner, a live Group owner row, or an administrator), and
 *     the decider holds the authority the requester lacks;
 *   - unregister: `{}`; decided by the registrant or an administrator;
 *   - erase: `{}`; only for an unregistered record; decided by an
 *     administrator, and approving records the erasure order.
 */
export const KNOWLEDGE_REPOSITORY_TARGET_TYPES: readonly ChangeTargetType[] = [
  'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase',
];

export const S1_KNOWLEDGE_REPOSITORY_TARGET_TYPES: readonly ChangeTargetType[] = [
  'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_detach',
];

export const S1_TRANCHE1_TARGET_TYPES: readonly ChangeTargetType[] = [
  'service.lifecycle', 'knowledge.source_retire',
  'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_detach',
  'blueprint.lifecycle',
];

export const T2A_TASK_TARGET_TYPES: readonly ChangeTargetType[] = [
  'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
];

export const T2B_REGISTRY_TARGET_TYPES: readonly ChangeTargetType[] = [
  'skill.owner', 'knowledge.forge_declaration',
];

export const T3A_IDENTITY_TARGET_TYPES: readonly ChangeTargetType[] = [
  'identity.home_group', 'identity.main_appointment', 'connector.register',
  'connector.hold_enrolment', 'connector.hold',
];

export const T3B_CONFIG_TARGET_TYPES: readonly ChangeTargetType[] = [
  'appearance.change', 'webhook.change', 'litellm.change',
  'notification.endpoint', 'directory_group.reference', 'profile.definition',
];

export const T3C_REST_TARGET_TYPES: readonly ChangeTargetType[] = [
  'task.stream_redact', 'task.native_quarantine',
  'project.create_group_owned', 'group.home_pointer',
];

export const T3D_E716_TARGET_TYPES: readonly ChangeTargetType[] = [
  'identity.terminate', 'skill.lifecycle',
  'personality.rows', 'identity_provider.policy',
];

/**
 * The note erase target (note erase design v1.4, owner rulings E784-E786 and
 * E794): one note of one native knowledge source, named by the source as
 * targetId and the note's ref sha256 (or a sealed handle the core discards).
 * Filed by the note's owner Account (or its own Connectors and Agents) or by
 * an administrator with admin reach on the source; decided by the owner
 * Account alone, on its own stored login session, with step-up. Approving it
 * signs an erasure ORDER a person carries to the source's host; the core
 * erases nothing.
 */
export const KNOWLEDGE_NOTE_ERASE_TARGET = 'knowledge.note_erase' as const;
export const KNOWLEDGE_NOTE_ERASE_TARGET_TYPES: readonly ChangeTargetType[] = [KNOWLEDGE_NOTE_ERASE_TARGET];
/** DD-7 (document door section 10): the same request, decision and order for one original document. */
export const KNOWLEDGE_DOCUMENT_ERASE_TARGET = 'knowledge.document_erase' as const;
export const KNOWLEDGE_DOCUMENT_ERASE_TARGET_TYPES: readonly ChangeTargetType[] = [KNOWLEDGE_DOCUMENT_ERASE_TARGET];
/** D1 Option A2 (E945, DQ3 Option A): set or change own_expression.objects on a non-Main Connector. */
export const CONNECTOR_OBJECT_CAP_TARGET = 'connector.object_cap' as const;
export const D1_OPTION_A2_TARGET_TYPES: readonly ChangeTargetType[] = [CONNECTOR_OBJECT_CAP_TARGET];
/** SD-C1 / SD-C2 (§3(c), E1298): Connector selectability approval targets. */
export const SD_C1_CONNECTOR_SELECTABILITY_TARGET_TYPES: readonly ChangeTargetType[] = [
  'task.connector_selection',
  'service.selectability_share',
];
/** Execution Options v3.8 Slice X5 (§7, §18 rows 14-15, 20; E1368, E1369). */
export const TASK_EXECUTION_SETTINGS_TARGET = 'task.execution_settings' as const;
export const EXECUTION_OPTIONS_X5_TARGET_TYPES: readonly ChangeTargetType[] = [
  TASK_EXECUTION_SETTINGS_TARGET,
];
/** F7-QUOTA S2 (design v1.1 section 4, migration 232): decided by an administrator only. */
export const F7_QUOTA_TARGET_TYPES: readonly ChangeTargetType[] = [
  'principal.quota',
];
/** Runner identity S1 (design v0.2 A-7, B2; migration 234): an administrator decides, never the requester. */
export const INVOKER_DISCLOSURE_TARGET = 'connector.invoker_disclosure' as const;
export const RUNNER_IDENTITY_S1_TARGET_TYPES: readonly ChangeTargetType[] = [
  INVOKER_DISCLOSURE_TARGET,
];

export function isKnowledgeRepositoryTarget(targetType: string | null | undefined): boolean {
  return typeof targetType === 'string'
    && ((KNOWLEDGE_REPOSITORY_TARGET_TYPES as readonly string[]).includes(targetType)
      || (S1_KNOWLEDGE_REPOSITORY_TARGET_TYPES as readonly string[]).includes(targetType));
}

/**
 * The targets whose approval carries `fingerprintConfirmation` (section 4.4.2):
 * the decider confirms the certificate fingerprint read from the host. The
 * approve route reads the field for these targets only and refuses it as
 * UNKNOWN_FIELD on every other item (the configuration target included).
 */
export const FINGERPRINT_CONFIRMED_TARGETS: readonly ChangeTargetType[] = KNOWLEDGE_SOURCE_TARGET_TYPES;

export function changeTargetNeedsFingerprint(targetType: string | null | undefined): boolean {
  return typeof targetType === 'string' && (FINGERPRINT_CONFIRMED_TARGETS as readonly string[]).includes(targetType);
}

/**
 * The target types slice S1 of train T1 builds (section 11). Every other IN
 * type is refused TARGET_NOT_AVAILABLE, naming the slice that builds it, before
 * anything is written.
 */
export const S1_TARGET_TYPES: readonly ChangeTargetType[] = [
  'grant.rows', 'grant.edit', 'grant.revoke', 'credential.scopes', 'credential.issue',
  'knowledge.compartment', 'knowledge.shared_writer',
];

/**
 * The identity targets slice S4 of train T2 builds (section 11, T2 S4; card
 * 9ce0b0b0): a role, a new Account, an Account's status, another principal's
 * credential revoked, and the four warrant acts.
 */
export const S4_TARGET_TYPES: readonly ChangeTargetType[] = [
  'identity.role', 'identity.create', 'identity.status', 'credential.revoke',
  'warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume',
];

/**
 * The object targets slice S5 of train T2 builds (section 11, T2 S5; card
 * 9ce0b0b0): a Project's owner, a Task's or a standalone Report's account
 * owner, a Project's or a Phase's default Verifier, a Charter revision, a
 * Phase goal, a Task's Shepherd and Verifier, a Task's or a Phase's restricted
 * access, and a Report's opening visibility. Each is about ONE object, named
 * by targetId, and names no grantee: the principal it puts on the object is a
 * field of the change (section 5.5 (d)).
 */
export const S5_TARGET_TYPES: readonly ChangeTargetType[] = [
  'project.owner', 'task.account_owner', 'report.account_owner',
  'project.default_verifier', 'phase.default_verifier',
  'charter.revision', 'phase.goal', 'task.roles', 'task.access', 'phase.access', 'report.visibility',
];

/**
 * The Group-plane targets slice S7 of train T3 builds (section 11, T3 S7; card
 * a09cc8e7): a local membership row, a Group role row (gate (iii) included), a
 * Group's create, rename and delete, a Group's ownership status and a profile
 * assignment. In migration 158's vocabulary since it shipped, so S7 widens no
 * CHECK. Each is decided on /approvals and applied on the direct act's executor.
 */
export const S7_TARGET_TYPES: readonly ChangeTargetType[] = [
  'group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status', 'profile.assignment',
];

/**
 * The plugin target slice S8 of train T3 builds (section 3 row plugin.capability;
 * section 11, T3 S8; card 066b896c): a non-view capability for one Account, in
 * migration 158's vocabulary since it shipped, so S8 widens no CHECK. Its shape,
 * stale check and apply live in PluginChangeTargets.ts.
 */
export const PLUGIN_CAPABILITY_TARGET = 'plugin.capability' as const;

export function isGroupPlaneTarget(targetType: string | null | undefined): boolean {
  return typeof targetType === 'string' && (S7_TARGET_TYPES as readonly string[]).includes(targetType);
}

/**
 * The S7 targets that add or remove ONE row (section 7.4 row "standing with
 * expiry"): an added row carries an expiry; a removal is `keep` only.
 */
export const GROUP_ROW_TARGETS: readonly ChangeTargetType[] = ['group.member', 'group.steward', 'profile.assignment'];

/** Whether this spec removes its row rather than adding one (section 7.4: a revert ends an addition only). */
export function changeRemovesRow(targetType: string | null | undefined, spec: { action?: unknown; operation?: unknown } | null | undefined): boolean {
  if (targetType === 'knowledge.shared_writer') {
    return spec?.action === 'remove' || spec?.operation === 'remove';
  }
  if (targetType === 'plugin.capability') {
    return spec?.operation === 'policy' || spec?.operation === 'settings' || spec?.operation === 'cleanup';
  }
  return typeof targetType === 'string' && (GROUP_ROW_TARGETS as readonly string[]).includes(targetType)
    && (spec?.action === 'remove' || spec?.action === 'unassign');
}

/** Every target type a filing may name today: the slices that have shipped. */
export const BUILT_TARGET_TYPES: readonly ChangeTargetType[] = [
  ...S1_TARGET_TYPES, ...S4_TARGET_TYPES, ...S5_TARGET_TYPES, ...S7_TARGET_TYPES, ...KNOWLEDGE_SOURCE_TARGET_TYPES,
  ...KNOWLEDGE_REPOSITORY_TARGET_TYPES,
  KNOWLEDGE_CONFIGURATION_TARGET,
  PLUGIN_CAPABILITY_TARGET,
  ...S1_TRANCHE1_TARGET_TYPES,
  ...T2A_TASK_TARGET_TYPES,
  ...T2B_REGISTRY_TARGET_TYPES,
  ...T3A_IDENTITY_TARGET_TYPES,
  ...T3B_CONFIG_TARGET_TYPES,
  ...T3C_REST_TARGET_TYPES,
  ...T3D_E716_TARGET_TYPES,
  ...KNOWLEDGE_NOTE_ERASE_TARGET_TYPES,
  ...KNOWLEDGE_DOCUMENT_ERASE_TARGET_TYPES,
  ...D1_OPTION_A2_TARGET_TYPES,
  ...SD_C1_CONNECTOR_SELECTABILITY_TARGET_TYPES,
  ...EXECUTION_OPTIONS_X5_TARGET_TYPES,
  ...F7_QUOTA_TARGET_TYPES,
  ...RUNNER_IDENTITY_S1_TARGET_TYPES,
];

/** The object type each S5 target is about (its targetId names one row of it). */
export const S5_OBJECT_TYPE: Readonly<Record<string, 'project' | 'phase' | 'task' | 'report'>> = {
  'project.owner': 'project', 'project.default_verifier': 'project', 'charter.revision': 'project',
  'phase.default_verifier': 'phase', 'phase.goal': 'phase', 'phase.access': 'phase',
  'task.account_owner': 'task', 'task.roles': 'task', 'task.access': 'task',
  'report.account_owner': 'report', 'report.visibility': 'report',
};

/**
 * THE DECIDER'S OWN REACH on the object (section 5.1 (5)): the action the
 * DIRECT door of each S5 target asks of its caller on the object, which the
 * decider's live authority must hold at apply time (authorizedIds), so an
 * approval never applies what its decider could not do itself. project.owner
 * and task.account_owner carry no entry: their executors run their own
 * direct predicate on the decider's session (the person owner on a stored
 * session, else an object administrator), which IS that test.
 */
export const S5_DECIDER_ACTION: Readonly<Record<string, 'write' | 'admin' | 'shepherd'>> = {
  'report.account_owner': 'write',
  'project.default_verifier': 'write',
  'phase.default_verifier': 'write',
  'charter.revision': 'write',
  'phase.goal': 'write',
  'task.roles': 'shepherd',
  'task.access': 'admin',
  'phase.access': 'admin',
  'report.visibility': 'write',
};

/** The S4 targets on a principal, named by targetId and never by a grantee (section 5.5 (c)). */
export const PRINCIPAL_TARGETS: readonly ChangeTargetType[] = ['identity.role', 'identity.status'];

/** The four warrant targets (section 3): filed by any principal within its standing, decided by root or an administrator. */
export const WARRANT_TARGETS: readonly ChangeTargetType[] = ['warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume'];

/** Where each IN type not yet built ships (section 11): none since T3 S8. */
export const CHANGE_TARGET_SLICE: Readonly<Record<string, string>> = {
  'task.connector_selection': 'SD-C2',
  'service.selectability_share': 'SD-C2',
};

/**
 * The OUT target types and the declared rule for each (sections 3 and 13). A
 * filing naming one is refused TARGET_NOT_REQUESTABLE with the reason: "OUT"
 * never means "later".
 */
export const OUT_TARGET_TYPES: Readonly<Record<string, string>> = {
  'credential.transport': 'a transport pin is never loosened through a request (AZ-A13 clause 9d): root or an administrator loosens it with step-up',
  'credential.expiry': 'a credential expiry has no writer: issue a new credential',
  'credential.rotate': 'rotation is a human act: the new secret must reach the presenting session',
  'credential.reveal': 'reveal is a human act: the secret must reach the presenting session',
  'project.is_hidden': 'is_hidden confers nothing: it is a content switch',
  'project.visibility': 'the column has no writer',
  'task.visibility': 'the column has no writer',
  'resource.agent_visibility': 'agentVisibility is a Resource field, a content write',
  'knowledge.personal_consent': 'a personal compartment is readable by nobody else (E260(1))',
  'knowledge.shared_read': 'nothing to request: the door is the read grant on the knowledge Service (grant.rows)',
  // KA-3: a knowledge Service's owner-plane configuration is the IN target
  // knowledge.source_configuration; every other Service's stays OUT (declared R5).
  'service.owner_plane': 'deployment configuration, not authority over a principal',
  'credential.extend': 'an agent-plane system act',
  'agent.mint': 'requested with relayhall_agent_mint (kind agent-mint, kept byte-for-byte)',
};

/** The targets that cover several objects at once (section 2.1, F2). */
export const MULTI_OBJECT_TARGETS: readonly ChangeTargetType[] = ['grant.rows', 'knowledge.compartment'];

/**
 * The targets a ROOT login session alone decides (section 5.1(4); section 12
 * Q3, no DD-12 exception): the root-ceiling executors. A request a non-root
 * administrator session filed on one lands with a root session.
 */
export const ROOT_SESSION_ONLY_TARGETS: readonly ChangeTargetType[] = [
  'grant.edit', 'grant.revoke', 'group.member', 'group.lifecycle', 'group.ownership_status',
  'profile.assignment', 'identity.create', 'identity.status',
  // The E597 amendment B1 and K-C6 (owner ruling E612): the direct owner-plane
  // act is the root sentinel's, so only a root session decides its request.
  KNOWLEDGE_CONFIGURATION_TARGET,
  // F2-MAIN T3c (owner ruling E721, section 7): direct stream redaction is the root sentinel (ROOT_REQUIRED).
  'task.stream_redact',
];

/** The two-step targets: approve records, the target's own credential collects (section 7.2(a)). */
export const TWO_STEP_TARGETS: readonly ChangeTargetType[] = ['credential.issue'];

export function isChangeTargetType(value: unknown): value is ChangeTargetType {
  return typeof value === 'string'
    && ((CHANGE_TARGET_TYPES as readonly string[]).includes(value) || Boolean(getChangeTargetDefinition(value)));
}

/**
 * identity.terminate (section 8.3): an approval never terminates the deciding
 * Account itself (its subtree holds the decider) nor the last active root
 * Account, so a decision can never leave the board without a root.
 */
export const TERMINATE_HOLDS_DECIDER = 'TERMINATE_HOLDS_DECIDER' as const;
export const TERMINATE_HOLDS_DECIDER_MESSAGE =
  'this termination would terminate the deciding Account or a principal under it: another person decides it';
export const TERMINATE_LAST_ROOT = 'TERMINATE_LAST_ROOT' as const;
export const TERMINATE_LAST_ROOT_MESSAGE =
  'this termination would leave no active root Account: promote another Account to a root role first';

/** Whether a decider standing may decide a change of this target type. */
export function changeTargetNeedsRootSession(targetType: string | null | undefined): boolean {
  const def = getChangeTargetDefinition(targetType);
  if (def) return def.decider.tier === 'root';
  return typeof targetType === 'string' && (ROOT_SESSION_ONLY_TARGETS as readonly string[]).includes(targetType);
}

export function changeTargetNeedsStoredSession(targetType: string | null | undefined): boolean {
  const def = getChangeTargetDefinition(targetType);
  if (def) return Boolean(def.storedSession);
  return typeof targetType === 'string' && (STORED_SESSION_TARGETS as readonly string[]).includes(targetType);
}

/**
 * The targets the OWNER TIER reaches (section 4.1 row 3 for filing, section
 * 5.2 for deciding): a Project person owner, a Report's account owner or
 * author, or a Group owner (or, for grant.rows alone, a Group manager) whose
 * object every one of the target's objects is. Everything else is root's or an
 * administrator's.
 */
export const OWNER_TIER_TARGETS: readonly ChangeTargetType[] = [
  'grant.rows', 'knowledge.compartment', 'project.default_verifier', 'phase.default_verifier',
  'charter.revision', 'phase.goal', 'task.roles', 'task.access', 'phase.access',
  'report.visibility', 'report.account_owner', 'group.steward', 'project.owner',
  TASK_EXECUTION_SETTINGS_TARGET,
];

/** The one target a Group MANAGER row decides: grant.rows with verbs in the write set (section 5.2). */
export const MANAGER_TIER_TARGETS: readonly ChangeTargetType[] = ['grant.rows'];

/**
 * The owner-tier targets a PERSON owner alone decides: no Group tier reaches
 * them (section 5.2; DV:57 for the default Verifier; R12:150, the `admin` arm
 * admits no Group tier, for restricted access; R12:205-211 for a Project's
 * owner, moved by its person owner to another person, and into, out of or
 * between Groups by root or an administrator alone).
 */
export const PERSON_OWNER_ONLY_TARGETS: readonly ChangeTargetType[] = [
  'project.default_verifier', 'phase.default_verifier', 'task.access', 'phase.access', 'project.owner',
];

/** The targets whose executor requires a STORED login session: the break-glass JWT is refused DECIDER_SESSION_KIND (section 5.1 (1)). */
export const STORED_SESSION_TARGETS: readonly ChangeTargetType[] = [
  'task.account_owner',
  // E597 amendment K-C7 (owner ruling E612): a trust mutation is decided on a stored session only.
  'knowledge.source_register', 'knowledge.source_certificate', KNOWLEDGE_CONFIGURATION_TARGET,
  // F2-MAIN S1 tranche 1 (owner rulings E699, E700, E701, E711): decided on a stored login session.
  'service.lifecycle', 'knowledge.source_retire', 'knowledge.repository_register', 'blueprint.lifecycle',
  // F2-MAIN T2a (owner ruling E721, section 7 row T2a): decided on a stored login session with step-up.
  'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
  // F2-MAIN T2b (owner ruling E721, section 7 row T2b): decided on a stored login session with step-up.
  'skill.owner', 'knowledge.forge_declaration',
  // F2-MAIN T3a (owner ruling E721, section 7 row T3a): decided on a stored login session with step-up.
  'identity.home_group', 'identity.main_appointment', 'connector.register',
  'connector.hold_enrolment', 'connector.hold',
  // F2-MAIN T3b (owner ruling E721, section 7 row T3b): decided on a stored login session with step-up.
  PLUGIN_CAPABILITY_TARGET,
  'appearance.change', 'webhook.change', 'litellm.change',
  'notification.endpoint', 'directory_group.reference', 'profile.definition',
  // F2-MAIN T3c (owner ruling E721, section 7 row T3c): decided on a stored login session with step-up.
  'task.stream_redact', 'task.native_quarantine',
  'project.create_group_owned', 'group.home_pointer',
  // F2-MAIN T3d (owner rulings E716, E721, section 7 row T3d): decided on a stored login session with step-up.
  'identity.terminate', 'skill.lifecycle',
  'personality.rows', 'identity_provider.policy',
  // Note erase design v1.4 (E785 Q1 = B): the owner Account decides on its own stored login session.
  KNOWLEDGE_NOTE_ERASE_TARGET,
  // DD-7: so does the document's owner Account.
  KNOWLEDGE_DOCUMENT_ERASE_TARGET,
  // D1 Option A2 (E945): the owning human Account decides Connector object caps on a stored session.
  CONNECTOR_OBJECT_CAP_TARGET,
  // Execution Options v3.8 Slice X5 (E1368): decided on a stored dashboard login session with step-up.
  TASK_EXECUTION_SETTINGS_TARGET,
  // F7-QUOTA S2 (design v1.1 section 4, C1): an administrator decides on a stored login session with step-up.
  'principal.quota',
  // Runner identity S1 (design v0.2 A-7, B2): an administrator decides on a stored login session with step-up.
  INVOKER_DISCLOSURE_TARGET,
];

export function changeTargetAdmitsOwnerTier(targetType: string | null | undefined): boolean {
  const def = getChangeTargetDefinition(targetType);
  if (def) return Boolean(def.decider.admitsOwnerTier);
  return typeof targetType === 'string' && (OWNER_TIER_TARGETS as readonly string[]).includes(targetType);
}

/**
 * WHO DECIDES ONE CHANGE ITEM, as the page says it (section 5.6: decidersRule
 * per item). It names the standings, never a person.
 */
export function changeDecidersRule(targetType: string | null | undefined): string {
  const def = getChangeTargetDefinition(targetType);
  if (def) return deciderRuleFromSpec(def.type, def.decider);
  if (targetType === 'knowledge.repository_attach') {
    return "Root, an administrator signed in to the dashboard, the repository's registrant or the owner of the Group or Project: whoever holds the authority the requester lacks, inside the credential ceiling, with step-up.";
  }
  if (targetType === 'knowledge.repository_unregister') {
    return "Root, an administrator signed in to the dashboard, or the repository's registrant, with step-up.";
  }
  if (targetType === 'group.steward') {
    return 'An owner row: a root session, with step-up. A manager row: root, an administrator signed in to the dashboard, or a live owner of the Group, with step-up.';
  }
  if (changeTargetNeedsRootSession(targetType)) {
    return 'A root session, with step-up. No administrator or owner decides this change.';
  }
  if (typeof targetType === 'string' && (MANAGER_TIER_TARGETS as readonly string[]).includes(targetType)) {
    return 'Root, an administrator signed in to the dashboard, or the owner of every object it names (a person, or a Group owner or manager), with step-up.';
  }
  if (typeof targetType === 'string' && (PERSON_OWNER_ONLY_TARGETS as readonly string[]).includes(targetType)) {
    return 'Root, an administrator signed in to the dashboard, or the person who owns every object it names, with step-up.';
  }
  if (changeTargetAdmitsOwnerTier(targetType)) {
    return 'Root, an administrator signed in to the dashboard, or the owner of every object it names (a person, or a Group owner), with step-up.';
  }
  return 'Root, or an administrator signed in to the dashboard, with step-up.';
}
