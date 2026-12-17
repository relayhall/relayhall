// humanActs.ts — the standard bearer refusal catalogue and helper (owner
// rulings E700, E715, E716, E720, E721; MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5
// sections 4.2, 6.2, 8.1-8.5; REFUSAL-CENSUS-E700-CHECKED-2026-11-04).
//
// Every human-only or role-token gate that refuses a bearer credential is
// catalogued here with its act ID, route, existing code, path ('file', 'later',
// 'own_queue', 'not_by_nature', 'not_proposed', 'role_gate'), targetType or
// notFileable reason, and Ruling E720 OUT_TARGET_TYPES mapping.

import type { Request, Response } from 'express';
import {
  BUILT_TARGET_TYPES,
  OUT_TARGET_TYPES,
  getChangeTargetDefinition,
} from './changeTargets';
import { isLoginSessionKind } from './administratorSession';
import { stripTrailingSlashes } from './pathNormalization';

export const BEARER_ACT_REQUIRES_SESSION = 'BEARER_ACT_REQUIRES_SESSION' as const;

export type HumanActPath =
  | 'file'
  | 'later'
  | 'own_queue'
  | 'not_by_nature'
  | 'not_proposed'
  | 'role_gate';

export interface HumanActFileBlock {
  door: 'POST /delegation/access-requests';
  mcp: 'relayhall_access_request';
  cli: 'relayhall access-request file';
  kind: 'change';
  targetType: string;
  targetId?: string;
  change?: Record<string, unknown>;
  fields: string[];
  hint: string;
}

export interface HumanActNotFileableBlock {
  reason: string;
  targetType?: string;
  plannedTargetType?: string;
  slice?: string;
}

export interface HumanActStandardRefusal {
  suggestion: string;
  standard: typeof BEARER_ACT_REQUIRES_SESSION;
  actId: string;
  file?: HumanActFileBlock;
  notFileable?: HumanActNotFileableBlock;
}

export interface HumanActEntry {
  readonly actId: string;
  readonly aliasIds?: readonly string[];
  readonly act: string;
  readonly method: string;
  readonly route: string;
  readonly code: string;
  readonly status: number;
  readonly path: HumanActPath;
  readonly targetType?: string;
  readonly outTargetType?: string;
  readonly slice?: 'T1' | 'T2' | 'T3' | 'T3 S8';
  readonly defaultChange?: Readonly<Record<string, unknown>>;
  readonly fields?: readonly string[];
  readonly notFileableReason?: string;
  readonly omitOnWire?: boolean;
  readonly conditional?: 'code_only' | 'body_or_code' | 'message_or_code' | 'per_id_result';
  readonly matchCodes?: readonly string[];
  readonly matchMessagePattern?: RegExp;
  /**
   * Card RF-5: two acts can share one route and one code (the generic edit
   * archives with `status: 'archived'` and restores with any other status).
   * The requested status names the act: 'archived' matches only a body whose
   * `status` is archived, 'not_archived' only a body carrying another status.
   */
  readonly matchRequestStatus?: 'archived' | 'not_archived';
  readonly auditInS0?: boolean;
  readonly readExemptFromAudit?: boolean;
  /**
   * The step-up action the act's own handler consumes when the person does
   * the act in a login session (DD-5 KD1). Absent for acts without one.
   */
  readonly stepUpAction?: string;
}

/**
 * Ruling E720 (OP-5) + E716: the 12 OUT_TARGET_TYPES that stay permanently OUT
 * (plus `credential.rotate` kept OUT by E716), each with its specific reason
 * surfaced in `notFileable.reason`.
 */
export const E720_OUT_TARGET_REASONS: Readonly<Record<string, string>> = {
  'credential.transport': OUT_TARGET_TYPES['credential.transport'],
  'credential.expiry': OUT_TARGET_TYPES['credential.expiry'],
  'credential.rotate': OUT_TARGET_TYPES['credential.rotate'],
  'credential.reveal': OUT_TARGET_TYPES['credential.reveal'],
  'project.is_hidden': OUT_TARGET_TYPES['project.is_hidden'],
  'project.visibility': OUT_TARGET_TYPES['project.visibility'],
  'task.visibility': OUT_TARGET_TYPES['task.visibility'],
  'resource.agent_visibility': OUT_TARGET_TYPES['resource.agent_visibility'],
  'knowledge.personal_consent': OUT_TARGET_TYPES['knowledge.personal_consent'],
  'knowledge.shared_read': OUT_TARGET_TYPES['knowledge.shared_read'],
  'service.owner_plane': OUT_TARGET_TYPES['service.owner_plane'],
  'credential.extend': OUT_TARGET_TYPES['credential.extend'],
  'agent.mint': OUT_TARGET_TYPES['agent.mint'],
};

/**
 * The 4 OUT_TARGET_TYPES overridden by Ruling E716 to become fileable in T3d.
 */
export const E716_OVERRIDDEN_OUT_TARGETS: readonly string[] = [
  'identity.terminate',
  'identity_provider.policy',
  'skill.lifecycle',
  'personality.rows',
];

export const ROLE_TOKEN_GATE_REASON =
  'needs the orchestrator or Verifier role; a Main of an administrator with tasks:admin holds it';

export const LATER_TARGET_REASON =
  'not yet fileable; a person does this directly';

export const API_KEY_NOT_FILEABLE_REASON =
  'the legacy API key cannot file access requests (POST /delegation/access-requests requires a principal credential)';

/**
 * Section 8.4 per-act catalogue (142 rows: W1..RR3) plus the 15 role-token
 * gates (Z1..Z15).
 */
export const HUMAN_ACT_CATALOGUE: readonly HumanActEntry[] = [
  // ── Warrants (W1-W4) ──
  {
    actId: 'W1',
    aliasIds: ['A-4'],
    act: 'Create a Warrant',
    method: 'POST',
    route: '/warrants',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'warrant.create',
  },
  {
    actId: 'W2',
    act: 'Edit a Warrant',
    method: 'PATCH',
    route: '/warrants/:id',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'warrant.edit',
  },
  {
    actId: 'W3',
    act: 'Revoke a Warrant',
    method: 'POST',
    route: '/warrants/:id/revoke',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'warrant.revoke',
  },
  {
    actId: 'W4',
    act: 'Resume a Warrant',
    method: 'POST',
    route: '/warrants/:id/resume',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'warrant.resume',
  },

  // ── Approvals decide (P1-P2) ──
  {
    actId: 'P1',
    aliasIds: ['A-1'],
    act: 'Approve an Approval (decide)',
    method: 'POST',
    route: '/approvals/:id/approve',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Deciding is the human act; a request to decide would be circular',
  },
  {
    actId: 'P2',
    act: 'Deny an Approval (decide)',
    method: 'POST',
    route: '/approvals/:id/deny',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Deciding is the human act; a request to decide would be circular',
  },
  {
    // Note erase design v1.4 section 1.5 point 3: recording the receipt is part of
    // carrying out the order, which is the operator's; it has no request target.
    // DD-7: the same route records a document erasure order's receipt.
    actId: 'NE2',
    act: "Record an erasure order's receipt or refusal code (a note or a document)",
    method: 'POST',
    route: '/approvals/:id/erasure-receipt',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Recording the receipt is part of carrying out an approved erasure order, which the operator does; it is not a change a person approves',
  },

  // ── Principals (PR1-PR9) ──
  {
    actId: 'PR1',
    aliasIds: ['A-16'],
    act: 'Create an Account',
    method: 'POST',
    route: '/principals',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'identity.create',
  },
  {
    actId: 'PR2',
    act: 'Change an Account status / display name',
    method: 'PATCH',
    route: '/principals/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'identity.status',
  },
  {
    actId: 'PR3',
    act: "Change an Account's role",
    method: 'POST',
    route: '/principals/:id/role',
    code: 'ROLE_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'identity.role',
  },
  {
    actId: 'PR4',
    aliasIds: ['A-17'],
    act: 'Issue a credential onto a principal',
    method: 'POST',
    route: '/principals/:id/credentials',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'credential.issue',
  },
  {
    actId: 'PR5',
    aliasIds: ['A-14'],
    act: "Set another Account's / own password",
    method: 'PUT',
    route: '/principals/:id/password',
    code: 'PASSWORD_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: "A password is the person's own secret (AccountPasswordService.ts:123)",
  },
  {
    actId: 'PR6',
    act: 'Clear a password',
    method: 'DELETE',
    route: '/principals/:id/password',
    code: 'PASSWORD_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_proposed',
    notFileableReason: "A password is the person's own secret; clearing proves the person",
  },
  {
    actId: 'PR7',
    act: 'Terminate a principal (irreversible cascade)',
    method: 'POST',
    route: '/principals/:id/terminate',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity.terminate',
    defaultChange: {},
  },
  {
    actId: 'PR8',
    act: "Set another Account's home group",
    method: 'PUT',
    route: '/principals/:id/home-group',
    code: 'REQUIRES_LOGIN_SESSION',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity.home_group',
  },
  {
    actId: 'PR9',
    act: 'Appoint / withdraw Main connector (owner control)',
    method: 'POST',
    route: '/principals/:id/owner-control',
    code: 'OWNER_SESSION_REQUIRED',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity.main_appointment',
    defaultChange: { enabled: true },
  },
  {
    actId: 'CN1',
    act: 'Edit Connector object access (own_expression.objects cap)',
    method: 'PATCH',
    route: '/principals/me/connectors/:id',
    code: 'OWNER_SESSION_REQUIRED',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.object_cap',
    defaultChange: {},
  },

  // ── Credentials (CR1-CR3) & Delegation (D1) ──
  {
    actId: 'CR1',
    aliasIds: ['A-30'],
    act: 'Rotate a credential',
    method: 'POST',
    route: '/credentials/:id/rotate',
    code: 'FORBIDDEN',
    status: 403,
    path: 'not_by_nature',
    outTargetType: 'credential.rotate',
    notFileableReason: E720_OUT_TARGET_REASONS['credential.rotate'],
  },
  {
    actId: 'CR2',
    act: 'Edit a credential in place (scopes, pin)',
    method: 'PATCH',
    route: '/credentials/:id',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'credential.scopes',
  },
  {
    actId: 'CR3',
    act: 'Enable a credential as CLI hand-off requester',
    method: 'POST',
    route: '/credentials/:id/cli-handoff-requester',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'not_proposed',
    notFileableReason: "Lets a key ask for hand-offs; dashboard-only by E560's design (routes/credentials.ts:295)",
  },
  {
    actId: 'D1',
    act: 'Mint an Agent credential (Agent caller)',
    method: 'POST',
    route: '/delegation/agent-mints',
    code: 'AGENT_PLANE_REFUSED',
    status: 422,
    path: 'own_queue',
    outTargetType: 'agent.mint',
    conditional: 'code_only',
    matchCodes: ['AGENT_PLANE_REFUSED'],
    notFileableReason: E720_OUT_TARGET_REASONS['agent.mint'],
  },

  // ── Blueprints (B1-B4) & Skills (S1) ──
  {
    actId: 'B1',
    act: 'Reject a Blueprint version',
    method: 'POST',
    route: '/blueprints/:id/versions/:n/reject',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'blueprint.lifecycle',
    defaultChange: { operation: 'reject' },
  },
  {
    actId: 'B2',
    aliasIds: ['A-26'],
    act: 'Publish a Blueprint version',
    method: 'POST',
    route: '/blueprints/:id/versions/:n/publish',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'blueprint.lifecycle',
    defaultChange: { operation: 'publish' },
  },
  {
    actId: 'B3',
    act: 'Retire a Blueprint version',
    method: 'POST',
    route: '/blueprints/:id/versions/:n/retire',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'blueprint.lifecycle',
    defaultChange: { operation: 'retire' },
  },
  {
    actId: 'B4',
    act: 'Blueprint setup that creates a workflow Warrant',
    method: 'POST',
    route: '/instantiations/:id/setup',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'warrant.create',
    conditional: 'code_only',
    matchCodes: ['SESSION_ONLY'],
  },
  {
    actId: 'S1',
    aliasIds: ['A-29'],
    act: 'Publish a Skill version',
    method: 'POST',
    route: '/skills/:id/versions/:version/publish',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'skill.lifecycle',
    defaultChange: { operation: 'publish' },
  },

  // ── Projects & Phases & Charter (PJ1-PJ6) ──
  {
    actId: 'PJ1',
    aliasIds: ['A-5'],
    act: "Change a Project's owner",
    method: 'PUT',
    route: '/projects/:id/owner',
    code: 'REQUIRES_HUMAN_LOGIN',
    status: 403,
    path: 'file',
    targetType: 'project.owner',
  },
  {
    actId: 'PJ2',
    act: "Transfer a Group-owned Project's owner as steward",
    method: 'PUT',
    route: '/projects/:id/owner/steward',
    code: 'GROUP_OWNER_SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'project.owner',
  },
  {
    actId: 'PJ3',
    aliasIds: ['A-6'],
    act: "Set a Project's default Verifier",
    method: 'PUT',
    route: '/projects/:id/default-verifier',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'project.default_verifier',
  },
  {
    actId: 'PJ4',
    act: "Set a Phase's default Verifier",
    method: 'PUT',
    route: '/phases/:id/default-verifier',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'phase.default_verifier',
  },
  {
    actId: 'PJ5',
    act: 'Approve a Charter revision',
    method: 'POST',
    route: '/projects/:id/charter/approve',
    code: 'CHARTER_APPROVAL_FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'charter.revision',
  },
  {
    actId: 'PJ6',
    act: 'Create a Group-owned Project',
    method: 'POST',
    route: '/projects',
    code: 'GROUP_OWNER_SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'project.create_group_owned',
    conditional: 'code_only',
    matchCodes: ['GROUP_OWNER_SESSION_ONLY'],
  },

  // ── Tasks (T1-T13) ──
  {
    actId: 'T1',
    act: "Change a Task's account owner",
    method: 'PUT',
    route: '/tasks/:id/account-owner',
    code: 'TASK_ACCOUNT_OWNER_AUTHORITY_REQUIRED',
    status: 403,
    path: 'file',
    targetType: 'task.account_owner',
  },
  {
    actId: 'T2',
    act: "Transfer a Task's account owner as steward",
    method: 'PUT',
    route: '/tasks/:id/account-owner/steward',
    code: 'GROUP_OWNER_SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'task.account_owner',
  },
  {
    actId: 'T3',
    aliasIds: ['A-7'],
    act: 'Archive a Task',
    method: 'POST',
    route: '/tasks/:id/archive',
    code: 'TASK_ARCHIVE_FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'archive' },
  },
  {
    actId: 'T4',
    act: 'Restore (unarchive) a Task',
    method: 'POST',
    route: '/tasks/:id/unarchive',
    code: 'TASK_ARCHIVE_FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'restore' },
  },
  {
    actId: 'T5',
    act: 'Bulk-archive Tasks',
    method: 'POST',
    route: '/tasks/bulk-archive',
    code: 'FORBIDDEN',
    status: 200,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'archive' },
    conditional: 'per_id_result',
  },
  {
    actId: 'T6',
    act: 'Set / clear a Task verification of none',
    method: 'PATCH',
    route: '/tasks/:id/roles',
    code: 'VERIFICATION_NONE_AGENT',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.roles',
    defaultChange: { verificationNone: true },
    conditional: 'code_only',
    matchCodes: ['VERIFICATION_NONE_AGENT'],
  },
  {
    actId: 'T7',
    act: 'Redact a Task stream entry',
    method: 'POST',
    route: '/tasks/:id/stream/:entryId/redact',
    code: 'ROOT_REQUIRED',
    status: 403,
    path: 'file',
    targetType: 'task.stream_redact',
  },
  {
    actId: 'T8',
    act: 'Import a native-execution quarantine snapshot',
    method: 'POST',
    route: '/tasks/:id/native-executions/quarantine',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'task.native_quarantine',
    defaultChange: { dryRun: false },
  },
  {
    actId: 'T9',
    act: 'Dry-run the same import',
    method: 'POST',
    route: '/tasks/:id/native-executions/quarantine/dry-run',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'task.native_quarantine',
    defaultChange: { dryRun: true },
  },
  {
    actId: 'T10',
    act: 'Archive a Task through the generic edit',
    method: 'PATCH',
    route: '/tasks/:id',
    code: 'TASK_ARCHIVE_FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'archive' },
    conditional: 'code_only',
    matchCodes: ['TASK_ARCHIVE_FORBIDDEN'],
    matchRequestStatus: 'archived',
  },
  {
    actId: 'T11',
    act: 'Archive Tasks through the batch edit',
    method: 'PATCH',
    route: '/tasks/batch',
    code: 'TASK_UPDATE_FAILED',
    status: 422,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'archive' },
    conditional: 'per_id_result',
  },
  {
    actId: 'T12',
    aliasIds: ['A-11'],
    act: 'Complete a Subtask as owner',
    method: 'PATCH',
    route: '/tasks/:id/subtasks/by-id/:subtaskId/status',
    code: 'ACCOUNT_CONTROL_REQUIRED',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.owner_completion',
    defaultChange: { status: 'completed' },
    conditional: 'code_only',
    matchCodes: ['ACCOUNT_CONTROL_REQUIRED'],
    auditInS0: true,
  },
  {
    actId: 'T13',
    act: 'Create a Task with verification none',
    method: 'POST',
    route: '/tasks',
    code: 'VERIFICATION_NONE_AGENT',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.roles',
    defaultChange: { verificationNone: true },
    conditional: 'code_only',
    matchCodes: ['VERIFICATION_NONE_AGENT'],
  },
  // Card RF-5: restore is one act whatever door sends it. A status move out of
  // Archived through the generic or the batch edit meets the same check as T4.
  // `relayhall_task_move` and the CLI's `move` send the generic edit.
  {
    actId: 'T14',
    act: 'Restore a Task through the generic edit',
    method: 'PATCH',
    route: '/tasks/:id',
    code: 'TASK_ARCHIVE_FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'restore' },
    conditional: 'code_only',
    matchCodes: ['TASK_ARCHIVE_FORBIDDEN'],
    matchRequestStatus: 'not_archived',
  },
  {
    actId: 'T15',
    act: 'Restore Tasks through the batch edit',
    method: 'PATCH',
    route: '/tasks/batch',
    code: 'TASK_UPDATE_FAILED',
    status: 422,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'restore' },
    conditional: 'per_id_result',
  },
  {
    actId: 'T17',
    act: 'Bulk-unarchive Tasks',
    method: 'POST',
    route: '/tasks/bulk-unarchive',
    code: 'TASK_ARCHIVE_FORBIDDEN',
    status: 200,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'restore' },
    conditional: 'per_id_result',
  },
  {
    actId: 'T16',
    act: "Change a Task role's execution settings when agent-refused",
    method: 'PATCH',
    route: '/tasks/:id',
    code: 'SHEPHERD_EFFORT_LOWER_REFUSED',
    status: 403,
    path: 'file',
    targetType: 'task.execution_settings',
    conditional: 'code_only',
    matchCodes: ['SHEPHERD_EFFORT_LOWER_REFUSED', 'SERVICE_INVOKE_REQUIRED'],
  },

  // ── Services / Connectors (SV1-SV2) ──
  {
    actId: 'SV1',
    act: 'Register a Connector with its first credential',
    method: 'POST',
    route: '/services',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.register',
    conditional: 'code_only',
    matchCodes: ['SESSION_ONLY'],
  },
  {
    actId: 'SV2',
    act: 'Register a Connector',
    method: 'POST',
    route: '/services',
    code: 'CONNECTOR_NEEDS_ACCOUNT',
    status: 422,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.register',
    conditional: 'code_only',
    matchCodes: ['CONNECTOR_NEEDS_ACCOUNT', 'OWNER_OUT_OF_SUBTREE'],
  },

  // ── Knowledge shared writers (KS1-KS2), registrations (KR1-KR2), repositories (RP1-RP6) ──
  {
    actId: 'KS1',
    act: 'Add a shared-area writer',
    method: 'POST',
    route: '/knowledge-shared-writers',
    code: 'SHARED_WRITER_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'knowledge.shared_writer',
  },
  {
    actId: 'KS2',
    act: 'Remove a shared-area writer',
    method: 'POST',
    route: '/knowledge-shared-writers/remove',
    code: 'SHARED_WRITER_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'knowledge.shared_writer',
    defaultChange: { action: 'remove' },
  },
  {
    actId: 'KR1',
    act: 'Register a knowledge source from a bundle',
    method: 'POST',
    route: '/knowledge-source-registrations',
    code: 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'knowledge.source_register',
  },
  {
    actId: 'KR2',
    act: "Replace a source's endpoint certificate",
    method: 'POST',
    route: '/knowledge-source-registrations/:id/endpoint-certificate',
    code: 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'knowledge.source_certificate',
  },
  {
    actId: 'KD1',
    act: 'Configure deployment digestion settings',
    method: 'PUT',
    route: '/knowledge-digestion-settings/:id',
    code: 'KNOWLEDGE_DIGESTION_REQUIRES_SESSION',
    status: 403,
    path: 'not_proposed',
    notFileableReason: 'Configuring deployment digestion settings and external providers requires an administrator login session with single-use step-up verification (E1259); bearer credentials and change requests cannot execute it',
  },
  {
    actId: 'RP1',
    aliasIds: ['A-23'],
    act: 'Attach a repository to a Group or Project (direct)',
    method: 'POST',
    route: '/knowledge-repositories/:id/attachments',
    code: 'REPOSITORY_ATTACH_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'knowledge.repository_attach',
  },
  {
    actId: 'RP2',
    act: 'Unregister a knowledge repository (direct)',
    method: 'POST',
    route: '/knowledge-repositories/:id/unregister',
    code: 'REPOSITORY_UNREGISTER_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'knowledge.repository_unregister',
  },
  // CodeMap v2 RM-1b (E961(b), Q2 A): Rebuild now is a login-session act with the
  // `knowledge.repository.rebuild` step-up; a Connector or Agent files the request.
  {
    actId: 'RP7',
    act: "Rebuild a knowledge repository's code map now (direct)",
    method: 'POST',
    route: '/knowledge-repositories/:id/rebuild',
    code: 'REPOSITORY_REBUILD_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'knowledge.repository_rebuild',
  },
  {
    actId: 'RP3',
    act: 'Declare a forge host',
    method: 'POST',
    route: '/knowledge-repositories/forge-hosts',
    code: 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'knowledge.forge_declaration',
    defaultChange: { kind: 'host', operation: 'declare' },
  },
  {
    actId: 'RP4',
    act: 'Change a forge host',
    method: 'PATCH',
    route: '/knowledge-repositories/forge-hosts/:id',
    code: 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'knowledge.forge_declaration',
    defaultChange: { kind: 'host', operation: 'change' },
  },
  {
    actId: 'RP5',
    act: 'Declare a forge credential reference',
    method: 'POST',
    route: '/knowledge-repositories/forge-credentials',
    code: 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'knowledge.forge_declaration',
    defaultChange: { kind: 'credential', operation: 'declare' },
  },
  {
    actId: 'RP6',
    act: 'Change a forge credential reference',
    method: 'PATCH',
    route: '/knowledge-repositories/forge-credentials/:id',
    code: 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'knowledge.forge_declaration',
    defaultChange: { kind: 'credential', operation: 'change' },
  },

  // ── Knowledge documents (KD1): review-release of a paused document (DD-5, §7.5) ──
  // The deployment owner's Account does it in a login session with a fresh
  // step-up; the core signs the `rel` claim only then. The decider would be
  // that same person doing that same act, so a filed request is circular.
  // The route is shared with every note and document proposal, so only the
  // act's own refusal code matches.
  {
    actId: 'KD1',
    act: 'Release a document paused by a secret hit (review-release)',
    method: 'POST',
    route: '/knowledge-writes/propose',
    code: 'not_released_by_owner',
    status: 403,
    path: 'not_by_nature',
    conditional: 'code_only',
    matchCodes: ['not_released_by_owner'],
    stepUpAction: 'knowledge.document.review-release',
    notFileableReason: "Releasing a paused document is the deployment owner's own review, done in a login session with a fresh step-up; a request to release would be circular",
  },

  // ── Connector holds (CH1-CH5) ──
  {
    actId: 'CH1',
    act: 'Enrol in Budgets (connector holds)',
    method: 'POST',
    route: '/connector-holds/enrolment',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.hold_enrolment',
    defaultChange: { operation: 'enrol' },
  },
  {
    actId: 'CH2',
    act: 'Leave Budgets',
    method: 'POST',
    route: '/connector-holds/enrolment/leave',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.hold_enrolment',
    defaultChange: { operation: 'leave' },
  },
  {
    actId: 'CH3',
    act: 'Set connector holds (batch)',
    method: 'POST',
    route: '/connector-holds/batch-set',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.hold',
    defaultChange: { operation: 'set' },
  },
  {
    actId: 'CH4',
    act: 'Clear connector holds (batch)',
    method: 'POST',
    route: '/connector-holds/batch-clear',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.hold',
    defaultChange: { operation: 'clear' },
  },
  {
    actId: 'CH5',
    act: 'Release a connector hold',
    method: 'POST',
    route: '/connector-holds/:id/release',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'connector.hold',
    defaultChange: { operation: 'release' },
  },
  // F7-QUOTA S2 (design v1.1 sections 4 and 9 Q2): a bearer never sets a limit; it asks.
  {
    actId: 'Q1',
    act: "Set or clear a principal's limit (quota override)",
    method: 'PUT',
    route: '/principals/:id/quotas/:quota',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'principal.quota',
  },

  // ── Plugins (PL1-PL5) ──
  {
    actId: 'PL1',
    act: "Set a plugin's policy",
    method: 'PUT',
    route: '/plugin-admin/:name/policy',
    code: 'PLUGIN_ADMIN_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'plugin.capability',
    defaultChange: { operation: 'policy' },
  },
  {
    actId: 'PL2',
    act: "Set a plugin's deployment settings",
    method: 'PUT',
    route: '/plugin-admin/:name/settings',
    code: 'PLUGIN_ADMIN_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'plugin.capability',
    defaultChange: { operation: 'settings' },
  },
  {
    actId: 'PL3',
    act: 'Clean up stale plugin settings',
    method: 'POST',
    route: '/plugin-admin/:name/settings/cleanup',
    code: 'PLUGIN_ADMIN_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'plugin.capability',
    defaultChange: { operation: 'cleanup' },
  },
  {
    actId: 'PL4',
    act: "Turn a plugin on or off for one's own Account",
    method: 'PUT',
    route: '/plugin-host/:name/choice',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'not_proposed',
    notFileableReason: "An Account's own preference: filing would be asking her to change her own setting",
  },
  {
    actId: 'PL5',
    act: "Change one's own plugin settings",
    method: 'PUT',
    route: '/plugin-host/:name/settings/account',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'not_proposed',
    notFileableReason: "An Account's own preference: filing would be asking her to change her own setting",
  },

  // ── Group steward grants & managers (G1-G4) ──
  {
    actId: 'G1',
    aliasIds: ['A-18'],
    act: 'Share a held object with a Group (steward grant)',
    method: 'POST',
    route: '/groups/:id/grants',
    code: 'STEWARD_GRANT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'grant.rows',
  },
  {
    actId: 'G2',
    act: 'Revoke a steward grant',
    method: 'DELETE',
    route: '/groups/:id/grants/:grantId',
    code: 'STEWARD_GRANT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'grant.revoke',
  },
  {
    actId: 'G3',
    aliasIds: ['A-24'],
    act: 'Appoint a Group manager (Group owner)',
    method: 'POST',
    route: '/groups/:id/managers',
    code: 'GROUP_MANAGER_APPOINT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'group.steward',
    defaultChange: { action: 'appoint', role: 'manager' },
  },
  {
    actId: 'G4',
    act: 'Remove a Group manager (Group owner)',
    method: 'DELETE',
    route: '/groups/:id/managers/:principalId',
    code: 'GROUP_MANAGER_REMOVE_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'group.steward',
    defaultChange: { action: 'remove', role: 'manager' },
  },

  // ── CLI hand-offs (H1-H3) ──
  {
    actId: 'H1',
    aliasIds: ['A-13'],
    act: 'Ask for a CLI hand-off (Agent caller)',
    method: 'POST',
    route: '/auth/cli-handoffs',
    code: 'HANDOFF_REQUESTER_AGENT',
    status: 403,
    path: 'not_by_nature',
    conditional: 'code_only',
    matchCodes: ['HANDOFF_REQUESTER_AGENT'],
    notFileableReason: "An Agent asking for a hand-off: it files the underlying act's target instead",
  },
  {
    actId: 'H2',
    act: 'Approve a CLI hand-off',
    method: 'POST',
    route: '/auth/cli-handoffs/:id/approve',
    code: 'HANDOFF_STORED_SESSION_REQUIRED',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Deciding is the human act; a request to decide would be circular',
  },
  {
    actId: 'H3',
    act: 'Deny a CLI hand-off',
    method: 'POST',
    route: '/auth/cli-handoffs/:id/deny',
    code: 'HANDOFF_STORED_SESSION_REQUIRED',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Deciding is the human act; a request to decide would be circular',
  },

  // ── Step-up (A1-A3) & OAuth consent (O1-O2): 401 RFC / step-up shapes (omitOnWire) ──
  {
    actId: 'A1',
    aliasIds: ['A-2'],
    act: 'Step-up (password or provider re-authentication)',
    method: 'POST',
    route: '/auth/step-up',
    code: 'UNAUTHORIZED',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    notFileableReason: 'A step-up proves the person; A2 and O1 are reads kept as steps',
  },
  {
    actId: 'A2',
    aliasIds: ['A-15'],
    act: 'Read step-up methods',
    method: 'GET',
    route: '/auth/step-up/methods',
    code: 'UNAUTHORIZED',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    readExemptFromAudit: true,
    notFileableReason: 'A step-up proves the person; A2 and O1 are reads kept as steps',
  },
  {
    actId: 'A3',
    act: 'Collect a step-up',
    method: 'POST',
    route: '/auth/step-up/collect',
    code: 'UNAUTHORIZED',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    notFileableReason: 'A step-up proves the person; A2 and O1 are reads kept as steps',
  },
  {
    actId: 'O1',
    aliasIds: ['A-3'],
    act: 'Read an OAuth consent request',
    method: 'GET',
    route: '/oauth/authorization-requests/:requestId',
    code: 'invalid_token',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    readExemptFromAudit: true,
    notFileableReason: "OAuth consent is the person's own act, on her own session",
  },
  {
    actId: 'O2',
    act: 'Decide an OAuth consent request',
    method: 'POST',
    route: '/oauth/authorization-requests/:requestId/decision',
    code: 'invalid_token',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    notFileableReason: "OAuth consent is the person's own act, on her own session",
  },

  // ── Personalities (PE1-PE3) ──
  {
    actId: 'PE1',
    aliasIds: ['A-27'],
    act: 'Create a Personality',
    method: 'POST',
    route: '/personalities',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'personality.rows',
    defaultChange: { operation: 'create' },
  },
  {
    actId: 'PE2',
    act: 'Update a Personality',
    method: 'PATCH',
    route: '/personalities/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'personality.rows',
    defaultChange: { operation: 'update' },
  },
  {
    actId: 'PE3',
    act: 'Retire a Personality (was X7)',
    method: 'DELETE',
    route: '/personalities/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'personality.rows',
    defaultChange: { operation: 'retire' },
  },

  // ── Root-sentinel scopeMap routes (R1-R47) ──
  {
    actId: 'R1',
    act: 'PUT /appearance',
    method: 'PUT',
    route: '/appearance',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'appearance.change',
    defaultChange: { operation: 'save' },
  },
  {
    actId: 'R2',
    act: 'POST /appearance/reset',
    method: 'POST',
    route: '/appearance/reset',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'appearance.change',
    defaultChange: { operation: 'reset' },
  },
  {
    actId: 'R3',
    act: 'POST /appearance/versions/:versionNo/revert',
    method: 'POST',
    route: '/appearance/versions/:versionNo/revert',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'appearance.change',
    defaultChange: { operation: 'revert' },
  },
  {
    actId: 'R4',
    act: 'POST /appearance/assets/:kind',
    method: 'POST',
    route: '/appearance/assets/:kind',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'appearance.change',
    defaultChange: { operation: 'asset' },
  },
  {
    actId: 'R5',
    act: 'POST /webhooks',
    method: 'POST',
    route: '/webhooks',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'webhook.change',
    defaultChange: { operation: 'create' },
  },
  {
    actId: 'R6',
    act: 'PATCH /webhooks/:id',
    method: 'PATCH',
    route: '/webhooks/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'webhook.change',
    defaultChange: { operation: 'update' },
  },
  {
    actId: 'R7',
    act: 'DELETE /webhooks/:id',
    method: 'DELETE',
    route: '/webhooks/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'webhook.change',
    defaultChange: { operation: 'delete' },
  },
  {
    actId: 'R8',
    act: 'PUT /projects/:id/charter',
    method: 'PUT',
    route: '/projects/:id/charter',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'charter.revision',
  },
  {
    actId: 'R9',
    aliasIds: ['A-22'],
    act: 'PATCH /services/:id/owner-plane',
    method: 'PATCH',
    route: '/services/:id/owner-plane',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'knowledge.source_configuration',
  },
  {
    actId: 'R10',
    act: 'POST /grants',
    method: 'POST',
    route: '/grants',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'grant.rows',
  },
  {
    actId: 'R11',
    act: 'PATCH /grants/:id',
    method: 'PATCH',
    route: '/grants/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'grant.edit',
  },
  {
    actId: 'R12',
    act: 'POST /grants/bulk-revoke',
    method: 'POST',
    route: '/grants/bulk-revoke',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'grant.revoke',
  },
  {
    actId: 'R13',
    act: 'DELETE /grants/:id',
    method: 'DELETE',
    route: '/grants/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'grant.revoke',
  },
  {
    actId: 'R14',
    act: 'POST /groups',
    method: 'POST',
    route: '/groups',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.lifecycle',
    defaultChange: { action: 'create' },
  },
  {
    actId: 'R15',
    act: 'PATCH /groups/:id',
    method: 'PATCH',
    route: '/groups/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.lifecycle',
    defaultChange: { action: 'rename' },
  },
  {
    actId: 'R16',
    act: 'DELETE /groups/:id',
    method: 'DELETE',
    route: '/groups/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.lifecycle',
    defaultChange: { action: 'delete' },
  },
  {
    actId: 'R17',
    act: 'DELETE /groups/:id/home-pointers',
    method: 'DELETE',
    route: '/groups/:id/home-pointers',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.home_pointer',
    defaultChange: { operation: 'clear' },
  },
  {
    actId: 'R18',
    act: 'PUT /groups/:id/ownership-status',
    method: 'PUT',
    route: '/groups/:id/ownership-status',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.ownership_status',
  },
  {
    actId: 'R19',
    act: 'POST /groups/:id/members',
    method: 'POST',
    route: '/groups/:id/members',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.member',
    defaultChange: { action: 'add' },
  },
  {
    actId: 'R20',
    act: 'DELETE /groups/:id/members/:principalId',
    method: 'DELETE',
    route: '/groups/:id/members/:principalId',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.member',
    defaultChange: { action: 'remove' },
  },
  {
    actId: 'R21',
    act: 'POST /groups/:id/stewards',
    method: 'POST',
    route: '/groups/:id/stewards',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.steward',
    defaultChange: { action: 'appoint' },
  },
  {
    actId: 'R22',
    act: 'DELETE /groups/:id/stewards/:principalId',
    method: 'DELETE',
    route: '/groups/:id/stewards/:principalId',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.steward',
    defaultChange: { action: 'remove' },
  },
  {
    actId: 'R23',
    act: 'POST /directory-group-references/:id/use',
    method: 'POST',
    route: '/directory-group-references/:id/use',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'directory_group.reference',
    defaultChange: { operation: 'use' },
  },
  {
    actId: 'R24',
    act: 'DELETE /directory-group-references/:id',
    method: 'DELETE',
    route: '/directory-group-references/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'directory_group.reference',
    defaultChange: { operation: 'delete' },
  },
  {
    actId: 'R25',
    act: 'POST /access-profiles',
    method: 'POST',
    route: '/access-profiles',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'profile.definition',
    defaultChange: { operation: 'create' },
  },
  {
    actId: 'R26',
    act: 'PATCH /access-profiles/:id',
    method: 'PATCH',
    route: '/access-profiles/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'profile.definition',
    defaultChange: { operation: 'update' },
  },
  {
    actId: 'R27',
    act: 'DELETE /access-profiles/:id',
    method: 'DELETE',
    route: '/access-profiles/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'profile.definition',
    defaultChange: { operation: 'delete' },
  },
  {
    actId: 'R28',
    act: 'POST /access-profiles/:id/versions',
    method: 'POST',
    route: '/access-profiles/:id/versions',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'profile.definition',
    defaultChange: { operation: 'version.create' },
  },
  {
    actId: 'R29',
    act: 'POST /access-profiles/:id/publish',
    method: 'POST',
    route: '/access-profiles/:id/publish',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'profile.definition',
    defaultChange: { operation: 'publish' },
  },
  {
    actId: 'R30',
    aliasIds: ['A-25'],
    act: 'POST /access-profiles/:id/assignments',
    method: 'POST',
    route: '/access-profiles/:id/assignments',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'profile.assignment',
    defaultChange: { action: 'assign' },
  },
  {
    actId: 'R31',
    act: 'DELETE /access-profiles/:id/assignments/:assignmentId',
    method: 'DELETE',
    route: '/access-profiles/:id/assignments/:assignmentId',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'profile.assignment',
    defaultChange: { action: 'unassign' },
  },
  {
    actId: 'R32',
    act: 'POST /litellm/models',
    method: 'POST',
    route: '/litellm/models',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'litellm.change',
    defaultChange: { operation: 'model.create' },
  },
  {
    actId: 'R33',
    act: 'DELETE /litellm/models/:id',
    method: 'DELETE',
    route: '/litellm/models/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'litellm.change',
    defaultChange: { operation: 'model.delete' },
  },
  {
    actId: 'R34',
    act: 'POST /litellm/keys',
    method: 'POST',
    route: '/litellm/keys',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'litellm.change',
    defaultChange: { operation: 'key.generate' },
  },
  {
    actId: 'R35',
    act: 'DELETE /litellm/keys/:id',
    method: 'DELETE',
    route: '/litellm/keys/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'litellm.change',
    defaultChange: { operation: 'key.delete' },
  },
  {
    actId: 'R36',
    act: 'POST /identity-providers',
    method: 'POST',
    route: '/identity-providers',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'create' },
  },
  {
    actId: 'R37',
    act: 'PATCH /identity-providers/:id',
    method: 'PATCH',
    route: '/identity-providers/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'update' },
  },
  {
    actId: 'R38',
    act: 'PUT /identity-providers/:id/scim-client',
    method: 'PUT',
    route: '/identity-providers/:id/scim-client',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'scim_client_set' },
  },
  {
    actId: 'R39',
    act: 'DELETE /identity-providers/:id/scim-client',
    method: 'DELETE',
    route: '/identity-providers/:id/scim-client',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'scim_client_clear' },
  },
  {
    actId: 'R40',
    act: 'DELETE /identity-providers/:id',
    method: 'DELETE',
    route: '/identity-providers/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'delete' },
  },
  {
    actId: 'R41',
    act: 'POST /identity-providers/:id/test-connection',
    method: 'POST',
    route: '/identity-providers/:id/test-connection',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'test_connection' },
  },
  {
    actId: 'R42',
    act: 'POST /identity-providers/:id/invitations',
    method: 'POST',
    route: '/identity-providers/:id/invitations',
    code: 'FORBIDDEN',
    status: 403,
    path: 'not_by_nature',
    notFileableReason:
      'Invitation minting returns a one-time invitation code to the presenting session only (SS-22, Check Note N7); like credential rotation, a secret returned only on the response cannot be carried by a change request',
  },
  {
    actId: 'R43',
    act: 'POST /identity-providers/:id/login-groups',
    method: 'POST',
    route: '/identity-providers/:id/login-groups',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'login_group_add' },
  },
  {
    actId: 'R44',
    act: 'DELETE /identity-providers/:id/login-groups/:groupId',
    method: 'DELETE',
    route: '/identity-providers/:id/login-groups/:groupId',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'login_group_remove' },
  },
  {
    actId: 'R45',
    act: 'DELETE /identity-providers/links/:linkId',
    method: 'DELETE',
    route: '/identity-providers/links/:linkId',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'identity_provider.policy',
    defaultChange: { operation: 'unlink' },
  },
  {
    actId: 'R46',
    act: 'PUT /notification-endpoints',
    method: 'PUT',
    route: '/notification-endpoints',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'notification.endpoint',
    defaultChange: { operation: 'upsert' },
  },
  {
    actId: 'R47',
    act: 'DELETE /notification-endpoints/:id',
    method: 'DELETE',
    route: '/notification-endpoints/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'notification.endpoint',
    defaultChange: { operation: 'delete' },
  },

  // ── *:admin routes (X1-X6, X8-X13) ──
  {
    actId: 'X1',
    aliasIds: ['A-10'],
    act: 'PATCH /tasks/:id/access',
    method: 'PATCH',
    route: '/tasks/:id/access',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'task.access',
    auditInS0: true,
  },
  {
    actId: 'X2',
    aliasIds: ['A-9'],
    act: 'DELETE /tasks/:id',
    method: 'DELETE',
    route: '/tasks/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.delete',
    auditInS0: true,
  },
  {
    actId: 'X3',
    act: 'POST /skills/:id/versions/:version/retire',
    method: 'POST',
    route: '/skills/:id/versions/:version/retire',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'skill.lifecycle',
    defaultChange: { operation: 'retire_version' },
  },
  {
    actId: 'X4',
    act: 'PATCH /skills/:id/audience',
    method: 'PATCH',
    route: '/skills/:id/audience',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'skill.lifecycle',
    defaultChange: { operation: 'audience' },
  },
  {
    actId: 'X5',
    act: 'PUT /skills/:id/owner',
    method: 'PUT',
    route: '/skills/:id/owner',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'skill.owner',
  },
  {
    actId: 'X6',
    act: 'DELETE /skills/:id',
    method: 'DELETE',
    route: '/skills/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'skill.lifecycle',
    defaultChange: { operation: 'delete' },
  },
  {
    actId: 'X8',
    aliasIds: ['A-20'],
    act: 'POST /services/:id/retire',
    method: 'POST',
    route: '/services/:id/retire',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'service.lifecycle',
    defaultChange: { operation: 'retire' },
    auditInS0: true,
  },
  {
    actId: 'X9',
    aliasIds: ['A-21'],
    act: 'POST /services/:id/descriptor/versions/:version/retire',
    method: 'POST',
    route: '/services/:id/descriptor/versions/:version/retire',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'service.lifecycle',
    defaultChange: { operation: 'descriptor_retire' },
    auditInS0: true,
  },
  {
    actId: 'X10',
    aliasIds: ['A-19'],
    act: 'DELETE /services/:id',
    method: 'DELETE',
    route: '/services/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'service.lifecycle',
    defaultChange: { operation: 'delete' },
    auditInS0: true,
  },
  {
    actId: 'X14',
    act: 'PUT /services/:id/descriptor (knowledge source)',
    method: 'PUT',
    route: '/services/:id/descriptor',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_proposed',
    conditional: 'code_only',
    matchCodes: ['BEARER_ACT_REQUIRES_SESSION'],
    notFileableReason: "Publishing a knowledge source's descriptor is a person's act in a signed-in dashboard session; a change request for it is deferred",
  },
  {
    actId: 'X15',
    act: 'PATCH /services/:id (knowledge source)',
    method: 'PATCH',
    route: '/services/:id',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_proposed',
    conditional: 'code_only',
    matchCodes: ['BEARER_ACT_REQUIRES_SESSION'],
    notFileableReason: "Updating a knowledge source's record is a person's act in a signed-in dashboard session; a change request for it is deferred",
  },
  {
    // Runner identity design v0.2 A-7 (board subtask 2087613): the direct door of a
    // Connector's invoker disclosure is a login-session act; a bearer files the request.
    actId: 'X16',
    act: 'PUT /services/:id/invoker-disclosure',
    method: 'PUT',
    route: '/services/:id/invoker-disclosure',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'connector.invoker_disclosure',
    conditional: 'code_only',
    matchCodes: ['BEARER_ACT_REQUIRES_SESSION'],
    stepUpAction: 'service.invoker_disclosure.widen',
  },
  {
    actId: 'X11',
    act: 'PATCH /phases/:id/access',
    method: 'PATCH',
    route: '/phases/:id/access',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'phase.access',
    auditInS0: true,
  },
  {
    actId: 'X12',
    aliasIds: ['A-8'],
    act: 'DELETE /phases/:id',
    method: 'DELETE',
    route: '/phases/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'phase.delete',
    auditInS0: true,
  },
  {
    actId: 'X13',
    aliasIds: ['A-12'],
    act: 'DELETE /reports/:id',
    method: 'DELETE',
    route: '/reports/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'report.delete',
    defaultChange: { mode: 'soft' },
    auditInS0: true,
  },

  // ── E701 repository refusals (RR1-RR3) ──
  {
    actId: 'RR1',
    act: 'POST /knowledge-repositories, bearer (E701)',
    method: 'POST',
    route: '/knowledge-repositories',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'knowledge.repository_register',
    conditional: 'code_only',
    matchCodes: ['BEARER_ACT_REQUIRES_SESSION'],
  },
  {
    actId: 'RR2',
    act: 'PATCH /knowledge-repositories/:id, bearer (E701)',
    method: 'PATCH',
    route: '/knowledge-repositories/:id',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'knowledge.repository_update',
    conditional: 'code_only',
    matchCodes: ['BEARER_ACT_REQUIRES_SESSION'],
  },
  {
    actId: 'RR3',
    act: 'DELETE /knowledge-repositories/:id/attachments/:a, bearer (E701)',
    method: 'DELETE',
    route: '/knowledge-repositories/:id/attachments/:attachmentId',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'knowledge.repository_detach',
    conditional: 'code_only',
    matchCodes: ['BEARER_ACT_REQUIRES_SESSION'],
  },

  // ── A-5 Role-token gates (Z1-Z15) ──
  {
    actId: 'Z1',
    act: 'Claim scheduler work',
    method: 'POST',
    route: '/tasks/orchestration/:id/claim',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z2',
    act: 'Deliver an operator notification',
    method: 'POST',
    route: '/tasks/:id/notifications/deliver',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z3',
    act: 'Reject a Subtask by id',
    method: 'POST',
    route: '/tasks/:id/subtasks/by-id/:subtaskId/reject',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
    auditInS0: true,
  },
  {
    actId: 'Z4',
    act: 'Skip a Subtask by id',
    method: 'POST',
    route: '/tasks/:id/subtasks/by-id/:subtaskId/skip',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
    auditInS0: true,
  },
  {
    actId: 'Z5',
    act: 'Reject a Subtask by index',
    method: 'POST',
    route: '/tasks/:id/subtasks/:index/reject',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
    auditInS0: true,
  },
  {
    actId: 'Z6',
    act: 'Skip a Subtask by index',
    method: 'POST',
    route: '/tasks/:id/subtasks/:index/skip',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
    auditInS0: true,
  },
  {
    actId: 'Z7',
    act: 'Move a Task to ideas or todo',
    method: 'PATCH',
    route: '/tasks/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot|move.*status|ideas|todo/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z8',
    act: 'Move Tasks to ideas or todo in a batch',
    method: 'PATCH',
    route: '/tasks/batch',
    code: 'TASK_UPDATE_FAILED',
    status: 422,
    path: 'role_gate',
    conditional: 'per_id_result',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z9',
    act: 'Set a Subtask status outside in-progress, review, stuck, by id',
    method: 'PATCH',
    route: '/tasks/:id/subtasks/by-id/:subtaskId/status',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot|subtask status/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z10',
    act: 'Set a Subtask status outside in-progress, review, stuck, by index',
    method: 'PATCH',
    route: '/tasks/:id/subtasks/:index/status',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot|subtask status/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z11',
    act: 'Set a Subtask status through the Subtask edit, by id',
    method: 'PUT',
    route: '/tasks/:id/subtasks/by-id/:subtaskId',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot|subtask status/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z12',
    act: 'Set a Subtask status through the Subtask edit, by index',
    method: 'PUT',
    route: '/tasks/:id/subtasks/:index',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot|subtask status/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z13',
    act: 'Set a Subtask status through the whole Subtask array',
    method: 'PATCH',
    route: '/tasks/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot.*subtask/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z14',
    act: 'Create a Task with Subtask statuses, or as completed',
    method: 'POST',
    route: '/tasks',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  {
    actId: 'Z15',
    act: 'Create a Subtask with a status',
    method: 'POST',
    route: '/tasks/:id/subtasks',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    conditional: 'message_or_code',
    matchMessagePattern: /Implementation agents cannot|subtask status/i,
    notFileableReason: ROLE_TOKEN_GATE_REASON,
  },
  // ── Messaging Gateway Border (F8 GW1-GW6, GW5b, migration 200 / E752 / E944) ──
  {
    actId: 'GW1',
    act: 'Bind a messaging gateway installation',
    method: 'POST',
    route: '/gateway/installations',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.installation_bind',
    stepUpAction: 'gateway.installation.bind',
  },
  {
    actId: 'GW2',
    act: 'Revoke a messaging gateway installation',
    method: 'DELETE',
    route: '/gateway/installations/:id',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.installation_bind',
    stepUpAction: 'gateway.installation.revoke',
  },
  {
    actId: 'GW3',
    act: 'Bind a messaging room disclosure clearance',
    method: 'POST',
    route: '/gateway/venues',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.venue_override',
    stepUpAction: 'gateway.venue.override',
  },
  {
    actId: 'GW4',
    act: 'Raise or widen a messaging room disclosure clearance',
    method: 'POST',
    route: '/gateway/venues/:id/clearance',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.venue_override',
    stepUpAction: 'gateway.venue.override',
  },
  {
    actId: 'GW5',
    act: 'Protective narrow a messaging room clearance',
    method: 'POST',
    route: '/gateway/venues/:id/narrow',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.venue_bind',
    stepUpAction: 'gateway.venue.bind',
  },
  {
    actId: 'GW5b',
    act: 'Revoke a messaging room clearance',
    method: 'DELETE',
    route: '/gateway/venues/:id',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.venue_bind',
    stepUpAction: 'gateway.venue.bind',
  },
  {
    actId: 'GW6',
    act: 'Revoke a linked external messaging identity',
    method: 'DELETE',
    route: '/identity-links/platform/:id',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'identity.platform_link_revoke',
    stepUpAction: 'identity.platform_link.revoke',
  },
  // ── F9 Tool Registry v1.5 (TL1-TL4, migration 207 / E1053) ──
  {
    actId: 'TL1',
    act: 'Enable unit dispatch for a Connector tool',
    method: 'POST',
    route: '/tools/connectors/:id/enable',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'tool.connector.enable',
    stepUpAction: 'tool.connector.enable',
  },
  {
    actId: 'TL2',
    act: 'Disable unit dispatch for a Connector tool',
    method: 'POST',
    route: '/tools/connectors/:id/disable',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'tool.connector.disable',
    stepUpAction: 'tool.connector.disable',
  },
  {
    actId: 'TL3',
    act: 'Change accountable owner of a Connector tool',
    method: 'PUT',
    route: '/tools/connectors/:id/owner',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'tool.connector.owner',
    stepUpAction: 'tool.connector.owner',
  },
  {
    actId: 'TL4',
    act: 'Configure local Tool Managers Group',
    method: 'PUT',
    route: '/tools/settings/manager-group',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'tool.manager_group.set',
    stepUpAction: 'tool.manager_group.set',
  },
  // ── Tools Page v1.6 (TL5-TL7, E1131/E1132) ──
  {
    actId: 'TL5',
    act: 'Register a Connector tool through the guided flow',
    method: 'POST',
    route: '/tools/connectors',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Guided Connector registration is performed by an administrator or Tool Manager in a signed-in session with step-up verification',
  },
  {
    actId: 'TL6',
    act: 'Configure installed Connector tool sharing audience',
    method: 'PUT',
    route: '/tools/connectors/:id/shares',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Installed tool sharing is configured directly by the owner, administrator, or Tool Manager in a signed-in session with step-up verification',
  },
  {
    actId: 'TL7',
    act: 'Configure built-in tool area audience',
    method: 'PUT',
    route: '/tools/areas/:area/audience',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Built-in tool area audience restriction is an administrator signed-in session act with step-up verification',
  },
  {
    actId: 'GW7',
    act: 'Bind a gateway broker audience entitlement',
    method: 'POST',
    route: '/gateway/audiences',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.broker_audience',
    stepUpAction: 'gateway.broker_audience.bind',
  },
  {
    actId: 'GW7b',
    act: 'Revoke a gateway broker audience entitlement',
    method: 'DELETE',
    route: '/gateway/audiences/:id',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.broker_audience',
    stepUpAction: 'gateway.broker_audience.revoke',
  },
  {
    actId: 'GW8',
    act: 'Override a muted gateway venue watchdog',
    method: 'POST',
    route: '/gateway/venues/:id/watchdog-override',
    code: 'BEARER_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'gateway.watchdog_override',
    stepUpAction: 'gateway.watchdog.override',
  },
];

/**
 * The 30-act summary catalogue (`A-1` through `A-30`), mapping each of the 30
 * refusal/act families to its canonical metadata and refusal shape.
 */
export const HUMAN_ACT_THIRTY_CATALOGUE: readonly HumanActEntry[] = [
  {
    actId: 'A-1',
    act: 'Decide an Approval (approve or deny)',
    method: 'POST',
    route: '/approvals/:id/approve',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: 'Deciding is the human act; a request to decide would be circular',
  },
  {
    actId: 'A-2',
    act: 'Step-up re-authentication',
    method: 'POST',
    route: '/auth/step-up',
    code: 'UNAUTHORIZED',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    notFileableReason: 'A step-up proves the person; A2 and O1 are reads kept as steps',
  },
  {
    actId: 'A-3',
    act: 'Decide an OAuth consent request',
    method: 'POST',
    route: '/oauth/authorization-requests/:requestId/decision',
    code: 'invalid_token',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    notFileableReason: "OAuth consent is the person's own act, on her own session",
  },
  {
    actId: 'A-4',
    act: 'Create, edit, revoke, or resume a Warrant',
    method: 'POST',
    route: '/warrants',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'warrant.create',
  },
  {
    actId: 'A-5',
    act: "Transfer a Project's owner or a Task's account owner",
    method: 'PUT',
    route: '/projects/:id/owner',
    code: 'REQUIRES_HUMAN_LOGIN',
    status: 403,
    path: 'file',
    targetType: 'project.owner',
  },
  {
    actId: 'A-6',
    act: 'Set a Project or Phase default Verifier or approve a Charter revision',
    method: 'PUT',
    route: '/projects/:id/default-verifier',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'project.default_verifier',
  },
  {
    actId: 'A-7',
    act: 'Archive or restore a Task',
    method: 'POST',
    route: '/tasks/:id/archive',
    code: 'TASK_ARCHIVE_FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.archive',
    defaultChange: { operation: 'archive' },
  },
  {
    actId: 'A-8',
    act: 'Delete a Phase (phaseService.remove)',
    method: 'DELETE',
    route: '/phases/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'phase.delete',
    auditInS0: true,
  },
  {
    actId: 'A-9',
    act: 'Delete a Task (deleteTask)',
    method: 'DELETE',
    route: '/tasks/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'task.delete',
    auditInS0: true,
  },
  {
    actId: 'A-10',
    act: 'Flip restricted access on a Task or Phase',
    method: 'PATCH',
    route: '/tasks/:id/access',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'task.access',
    auditInS0: true,
  },
  {
    actId: 'A-11',
    act: 'Subtask review decision (owner complete, reject, skip)',
    method: 'POST',
    route: '/tasks/:id/subtasks/by-id/:subtaskId/reject',
    code: 'FORBIDDEN',
    status: 403,
    path: 'role_gate',
    notFileableReason: ROLE_TOKEN_GATE_REASON,
    auditInS0: true,
  },
  {
    actId: 'A-12',
    act: 'Soft-delete a Report (softDelete)',
    method: 'DELETE',
    route: '/reports/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T2',
    targetType: 'report.delete',
    defaultChange: { mode: 'soft' },
    auditInS0: true,
  },
  {
    actId: 'A-13',
    act: 'Request, approve, or deny a CLI step-up hand-off',
    method: 'POST',
    route: '/auth/cli-handoffs',
    code: 'HANDOFF_REQUESTER_AGENT',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: "An Agent asking for a hand-off: it files the underlying act's target instead",
  },
  {
    actId: 'A-14',
    act: 'Set or clear an Account password',
    method: 'PUT',
    route: '/principals/:id/password',
    code: 'PASSWORD_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'not_by_nature',
    notFileableReason: "A password is the person's own secret (AccountPasswordService.ts:123)",
  },
  {
    actId: 'A-15',
    act: 'Read step-up methods or OAuth consent request (exempt read)',
    method: 'GET',
    route: '/auth/step-up/methods',
    code: 'UNAUTHORIZED',
    status: 401,
    path: 'not_by_nature',
    omitOnWire: true,
    readExemptFromAudit: true,
    notFileableReason: 'A step-up proves the person; A2 and O1 are reads kept as steps',
  },
  {
    actId: 'A-16',
    act: 'Create an Account or change its status or role',
    method: 'POST',
    route: '/principals/:id/role',
    code: 'ROLE_ACT_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'identity.role',
  },
  {
    actId: 'A-17',
    act: 'Issue a credential or edit its scopes in place',
    method: 'PATCH',
    route: '/credentials/:id',
    code: 'SESSION_ONLY',
    status: 403,
    path: 'file',
    targetType: 'credential.scopes',
  },
  {
    actId: 'A-18',
    act: 'Create, edit, or revoke a Grant',
    method: 'POST',
    route: '/grants',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'grant.rows',
  },
  {
    actId: 'A-19',
    act: 'Delete a Service (serviceRegistry.delete)',
    method: 'DELETE',
    route: '/services/:id',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'service.lifecycle',
    defaultChange: { operation: 'delete' },
    auditInS0: true,
  },
  {
    actId: 'A-20',
    act: 'Retire a Service (retireService)',
    method: 'POST',
    route: '/services/:id/retire',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'service.lifecycle',
    defaultChange: { operation: 'retire' },
    auditInS0: true,
  },
  {
    actId: 'A-21',
    act: 'Retire a Service descriptor version (retireDescriptorVersion)',
    method: 'POST',
    route: '/services/:id/descriptor/versions/:version/retire',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'service.lifecycle',
    defaultChange: { operation: 'descriptor_retire' },
    auditInS0: true,
  },
  {
    actId: 'A-22',
    act: 'Knowledge source registration, certificate, shared writer, or owner-plane configuration flip',
    method: 'PATCH',
    route: '/services/:id/owner-plane',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'knowledge.source_configuration',
    auditInS0: true,
  },
  {
    actId: 'A-23',
    act: 'Attach or unregister a knowledge repository',
    method: 'POST',
    route: '/knowledge-repositories/:id/attachments',
    code: 'REPOSITORY_ATTACH_REQUIRES_SESSION',
    status: 403,
    path: 'file',
    targetType: 'knowledge.repository_attach',
  },
  {
    actId: 'A-24',
    act: 'Create, rename, delete, or manage members/stewards of a Group',
    method: 'POST',
    route: '/groups',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'group.lifecycle',
  },
  {
    actId: 'A-25',
    act: 'Assign or unassign an access profile',
    method: 'POST',
    route: '/access-profiles/:id/assignments',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    targetType: 'profile.assignment',
  },
  {
    actId: 'A-26',
    act: 'Publish, reject, or retire a Blueprint version',
    method: 'POST',
    route: '/blueprints/:id/versions/:n/publish',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T1',
    targetType: 'blueprint.lifecycle',
  },
  {
    actId: 'A-27',
    act: 'Create, update, or retire a Personality',
    method: 'POST',
    route: '/personalities',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'personality.rows',
    defaultChange: { operation: 'create' },
  },
  {
    actId: 'A-28',
    act: 'Admin-scoped directory / compatibility / skill owner=all read (exempt read)',
    method: 'GET',
    route: '/skills',
    code: 'FORBIDDEN',
    status: 403,
    path: 'not_by_nature',
    readExemptFromAudit: true,
    notFileableReason: 'Read-only view; not a mutating human act (section 4.2)',
  },
  {
    actId: 'A-29',
    act: 'Publish, retire, or transfer ownership of a Skill',
    method: 'POST',
    route: '/skills/:id/versions/:version/publish',
    code: 'FORBIDDEN',
    status: 403,
    path: 'file',
    slice: 'T3',
    targetType: 'skill.lifecycle',
    defaultChange: { operation: 'publish' },
  },
  {
    actId: 'A-30',
    act: 'Rotate a credential',
    method: 'POST',
    route: '/credentials/:id/rotate',
    code: 'FORBIDDEN',
    status: 403,
    path: 'not_by_nature',
    outTargetType: 'credential.rotate',
    notFileableReason: E720_OUT_TARGET_REASONS['credential.rotate'],
  },
];

const BY_ACT_ID = new Map<string, HumanActEntry>();
for (const entry of HUMAN_ACT_CATALOGUE) {
  BY_ACT_ID.set(entry.actId, entry);
}
for (const entry of HUMAN_ACT_THIRTY_CATALOGUE) {
  BY_ACT_ID.set(entry.actId, entry);
}

export function getHumanActEntry(actId: string | null | undefined): HumanActEntry | undefined {
  if (typeof actId !== 'string') return undefined;
  return BY_ACT_ID.get(actId);
}

function isTargetBuiltNow(targetType: string | undefined): boolean {
  if (!targetType) return false;
  if ((BUILT_TARGET_TYPES as readonly string[]).includes(targetType)) return true;
  const def = getChangeTargetDefinition(targetType);
  return Boolean(def?.built);
}

export interface BuildHumanActRefusalOptions {
  targetId?: string | null;
  targetType?: string | null;
  change?: Record<string, unknown>;
  authMethod?: string | null;
  outTargetType?: string | null;
}

/**
 * Build the standard refusal block for a catalogue row (section 8.2, E700, E720).
 */
export function buildHumanActRefusal(
  actIdOrEntry: string | HumanActEntry,
  opts: BuildHumanActRefusalOptions = {},
): HumanActStandardRefusal {
  const entry = typeof actIdOrEntry === 'string' ? getHumanActEntry(actIdOrEntry) : actIdOrEntry;
  if (!entry) {
    throw new Error(`Unknown human act '${String(actIdOrEntry)}'`);
  }

  // Legacy API keys cannot file on POST /delegation/access-requests (routes/delegation.ts:484).
  if (opts.authMethod === 'api_key' || opts.authMethod === 'reports_api_key' || opts.authMethod === 'legacy_api_key' || opts.authMethod === 'reports_read_key') {
    return {
      suggestion: `Not fileable with a legacy API key: ${API_KEY_NOT_FILEABLE_REASON}.`,
      standard: BEARER_ACT_REQUIRES_SESSION,
      actId: entry.actId,
      notFileable: {
        reason: API_KEY_NOT_FILEABLE_REASON,
      },
    };
  }

  // Explicit E720 OUT_TARGET_TYPES override (e.g. CR2 transport pin loosening or R9 non-knowledge Service).
  if (opts.outTargetType && E720_OUT_TARGET_REASONS[opts.outTargetType]) {
    const reason = E720_OUT_TARGET_REASONS[opts.outTargetType];
    return {
      suggestion: `Not fileable (${opts.outTargetType}): ${reason}.`,
      standard: BEARER_ACT_REQUIRES_SESSION,
      actId: entry.actId,
      notFileable: {
        reason,
        targetType: opts.outTargetType,
      },
    };
  }

  const effectiveTargetType = opts.targetType ?? entry.targetType;
  const targetBuilt = isTargetBuiltNow(effectiveTargetType);
  if ((entry.path === 'file' || (entry.path === 'later' && targetBuilt)) && effectiveTargetType) {
    const def = getChangeTargetDefinition(effectiveTargetType);
    const fields = [...(def?.fields ?? entry.fields ?? [])];
    const change = opts.change ?? (entry.defaultChange ? { ...entry.defaultChange } : undefined);
    const hint = `File with relayhall_access_request or relayhall access-request file --target-type ${effectiveTargetType}.`;
    return {
      suggestion: `A person decides this: file with relayhall_access_request or relayhall access-request file --target-type ${effectiveTargetType}.`,
      standard: BEARER_ACT_REQUIRES_SESSION,
      actId: entry.actId,
      file: {
        door: 'POST /delegation/access-requests',
        mcp: 'relayhall_access_request',
        cli: 'relayhall access-request file',
        kind: 'change',
        targetType: effectiveTargetType,
        ...(opts.targetId ? { targetId: opts.targetId } : {}),
        ...(change ? { change } : {}),
        fields,
        hint,
      },
    };
  }

  if (entry.path === 'own_queue') {
    const reason = entry.notFileableReason ?? E720_OUT_TARGET_REASONS['agent.mint'];
    return {
      suggestion: `Not fileable as a change target: ${reason}.`,
      standard: BEARER_ACT_REQUIRES_SESSION,
      actId: entry.actId,
      notFileable: {
        reason,
        ...(entry.outTargetType ? { targetType: entry.outTargetType } : {}),
      },
    };
  }

  if (entry.path === 'later') {
    const reason = entry.notFileableReason ?? LATER_TARGET_REASON;
    return {
      suggestion: `Not yet fileable; a person does this directly (${entry.targetType ?? 'planned target'} ships in ${entry.slice ?? 'a later slice'}).`,
      standard: BEARER_ACT_REQUIRES_SESSION,
      actId: entry.actId,
      notFileable: {
        reason,
        ...(entry.targetType ? { plannedTargetType: entry.targetType } : {}),
        ...(entry.slice ? { slice: entry.slice } : {}),
      },
    };
  }

  const reason = entry.notFileableReason
    ?? (entry.outTargetType ? OUT_TARGET_TYPES[entry.outTargetType] : undefined)
    ?? LATER_TARGET_REASON;
  return {
    suggestion: `Not fileable: ${reason}.`,
    standard: BEARER_ACT_REQUIRES_SESSION,
    actId: entry.actId,
    notFileable: {
      reason,
      ...(entry.outTargetType ? { targetType: entry.outTargetType } : {}),
    },
  };
}

/**
 * Build a standard refusal block for any of the 12 E720 OUT_TARGET_TYPES (or
 * `credential.rotate`).
 */
export function buildOutTargetRefusal(targetType: string, actId = 'CR1'): HumanActStandardRefusal {
  const reason = E720_OUT_TARGET_REASONS[targetType] ?? OUT_TARGET_TYPES[targetType];
  if (!reason) {
    throw new Error(`Target '${targetType}' is not in OUT_TARGET_TYPES`);
  }
  return {
    suggestion: `Not fileable (${targetType}): ${reason}.`,
    standard: BEARER_ACT_REQUIRES_SESSION,
    actId,
    notFileable: {
      reason,
      targetType,
    },
  };
}

/**
 * Automated census check (`d20`, section 8.3):
 * - every row has a built target in `BUILT_TARGET_TYPES` or a `notFileable` reason;
 * - a `file` row's target is in `BUILT_TARGET_TYPES`;
 * - an entry cannot name a target not yet shipped unless its path is `'later'`,
 *   in which case the refusal says "not yet fileable; a person does this directly".
 */
export function validateHumanActCatalogue(
  entries: readonly HumanActEntry[] = [...HUMAN_ACT_CATALOGUE, ...HUMAN_ACT_THIRTY_CATALOGUE],
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const row of entries) {
    if (!row.actId) {
      errors.push('Row missing actId');
      continue;
    }
    if (row.path === 'file') {
      if (!row.targetType) {
        errors.push(`${row.actId}: path='file' but targetType is missing`);
        continue;
      }
      if (!isTargetBuiltNow(row.targetType)) {
        errors.push(`${row.actId}: path='file' names unbuilt target '${row.targetType}' without path='later'`);
        continue;
      }
      const refusal = buildHumanActRefusal(row);
      if (!refusal.file || refusal.file.targetType !== row.targetType) {
        errors.push(`${row.actId}: refusal missing file block for '${row.targetType}'`);
      }
    } else if (row.path === 'later') {
      if (!row.targetType) {
        errors.push(`${row.actId}: path='later' missing planned targetType`);
      }
      if (!row.notFileableReason || !row.notFileableReason.trim()) {
        errors.push(`${row.actId}: path='later' missing notFileableReason`);
      }
      if (!isTargetBuiltNow(row.targetType)) {
        const refusal = buildHumanActRefusal(row);
        if (!refusal.notFileable?.reason) {
          errors.push(`${row.actId}: path='later' produced no notFileable.reason`);
        }
      }
    } else {
      if (row.targetType) {
        errors.push(`${row.actId}: path='${row.path}' must not name targetType '${row.targetType}' unless path='file' or 'later'`);
      }
      if (!row.notFileableReason || !row.notFileableReason.trim()) {
        errors.push(`${row.actId}: missing notFileableReason`);
        continue;
      }
      const refusal = buildHumanActRefusal(row);
      if (!refusal.notFileable?.reason) {
        errors.push(`${row.actId}: refusal missing notFileable.reason`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

interface CompiledRouteEntry {
  entry: HumanActEntry;
  regex: RegExp;
  paramNames: string[];
}

function compileRouteTemplate(template: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const pattern = stripTrailingSlashes(template)
    .replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => {
      paramNames.push(name);
      return '([^/]+)';
    });
  return {
    regex: new RegExp(`^${pattern || '/'}/?$`, 'i'),
    paramNames,
  };
}

const COMPILED_ROUTES: CompiledRouteEntry[] = HUMAN_ACT_CATALOGUE.map((entry) => {
  const { regex, paramNames } = compileRouteTemplate(entry.route);
  return { entry, regex, paramNames };
});

function normalizeRequestPath(rawPath: string): string {
  const withoutQuery = rawPath.split('?')[0] || '/';
  const stripped = withoutQuery.replace(/^\/api(?=\/|$)/i, '') || '/';
  return stripped.length > 1 ? stripTrailingSlashes(stripped) : stripped;
}

/**
 * Match a request + refusal payload to its catalogue entry (section 8.2).
 */
export function matchHumanActForRefusal(input: {
  method: string;
  path: string;
  status: number;
  code?: string | null;
  message?: string | null;
  reqBody?: any;
}): { entry: HumanActEntry; targetId?: string } | null {
  const method = String(input.method || '').toUpperCase();
  const normPath = normalizeRequestPath(input.path || '/');
  const code = input.code ? String(input.code) : '';
  const message = input.message ? String(input.message) : '';

  for (const { entry, regex, paramNames } of COMPILED_ROUTES) {
    if (entry.omitOnWire) continue;
    if (entry.method !== method) continue;
    const match = regex.exec(normPath);
    if (!match) continue;

    if (entry.conditional === 'per_id_result') continue;
    if (entry.matchRequestStatus) {
      const requested = input.reqBody && typeof input.reqBody === 'object' ? (input.reqBody as any).status : undefined;
      if (typeof requested !== 'string') continue;
      if ((requested === 'archived') !== (entry.matchRequestStatus === 'archived')) continue;
    }
    if (entry.conditional === 'code_only') {
      if (!entry.matchCodes || !entry.matchCodes.includes(code)) continue;
    } else if (entry.conditional === 'message_or_code') {
      if (entry.matchCodes && entry.matchCodes.includes(code)) {
        // matched by code
      } else if (entry.matchMessagePattern && entry.matchMessagePattern.test(message)) {
        // matched by message
      } else {
        continue;
      }
    } else if (input.status !== 403 && input.status !== entry.status) {
      continue;
    }

    const idIndex = paramNames.indexOf('id');
    const nameIndex = paramNames.indexOf('name');
    const versionNoIndex = paramNames.indexOf('versionNo');
    const kindIndex = paramNames.indexOf('kind');
    const linkIdIndex = paramNames.indexOf('linkId');
    const targetId =
      idIndex >= 0
        ? match[idIndex + 1]
        : nameIndex >= 0
          ? match[nameIndex + 1]
          : versionNoIndex >= 0
            ? match[versionNoIndex + 1]
            : kindIndex >= 0
              ? match[kindIndex + 1]
              : linkIdIndex >= 0
                ? match[linkIdIndex + 1]
                : undefined;
    return { entry, ...(targetId ? { targetId } : {}) };
  }
  return null;
}

function isBearerCaller(req: Request | undefined): boolean {
  if (!req) return false;
  const authMethod = (req as any).authMethod as string | undefined;
  if (!authMethod) return false;
  return !isLoginSessionKind(authMethod);
}

/**
 * Enrich a refusal JSON body in place when the caller is a bearer and the
 * response matches a row in `HUMAN_ACT_CATALOGUE`.
 */
export function enrichBearerRefusalBody(
  req: Request | undefined,
  status: number,
  body: any,
): any {
  if (!req || !body || typeof body !== 'object' || Array.isArray(body)) return body;
  if (!isBearerCaller(req)) return body;

  const authMethod = (req as any).authMethod as string | undefined;
  const fullPath = `${req.baseUrl || ''}${req.path || req.url || ''}`;
  const normPath = normalizeRequestPath(fullPath);
  const method = String(req.method || '').toUpperCase();

  // Per-id batch / bulk-archive results (T5, T11, Z8)
  if (Array.isArray(body.results)) {
    if (method === 'POST' && normPath === '/tasks/bulk-archive') {
      for (const item of body.results) {
        if (item && typeof item === 'object' && item.archived === false && item.code === 'FORBIDDEN' && !item.standard) {
          const block = buildHumanActRefusal('T5', {
            targetId: typeof item.id === 'string' ? item.id : undefined,
            authMethod,
          });
          Object.assign(item, block);
        }
      }
      return body;
    }
    if (method === 'PATCH' && normPath === '/tasks/batch') {
      const requestedStatus = (req as any).body?.updates?.status;
      for (const item of body.results) {
        if (item && typeof item === 'object' && item.success === false) {
          const errObj = typeof item.error === 'object' && item.error !== null ? item.error : null;
          const errMsg = String(errObj ? errObj.message ?? '' : item.message ?? item.error ?? '');
          const alreadyEnriched = Boolean(errObj ? errObj.standard : item.standard);
          // Card RF-5: the row names the archive check's own code, so a
          // restore (any other requested status) is T15, never a role gate.
          const itemCode = errObj && typeof errObj.code === 'string' ? errObj.code : item.code;
          if (!alreadyEnriched && itemCode === 'TASK_ARCHIVE_FORBIDDEN' && typeof requestedStatus === 'string' && requestedStatus !== 'archived') {
            const block = buildHumanActRefusal('T15', {
              targetId: typeof item.id === 'string' ? item.id : undefined,
              authMethod,
            });
            if (errObj) Object.assign(errObj, block);
            Object.assign(item, block);
          } else if (!alreadyEnriched) {
            const isArchive = requestedStatus === 'archived' || /archiv/i.test(errMsg);
            const isRoleGate = /Implementation agents cannot/i.test(errMsg)
              || (!isArchive && (requestedStatus === 'ideas' || requestedStatus === 'todo') && item.error === 'TASK_UPDATE_FAILED');
            if (isArchive || isRoleGate) {
              const actId = isArchive ? 'T11' : 'Z8';
              const block = buildHumanActRefusal(actId, {
                targetId: typeof item.id === 'string' ? item.id : undefined,
                authMethod,
              });
              if (errObj) {
                Object.assign(errObj, block);
              }
              Object.assign(item, block);
            }
          }
        }
      }
      return body;
    }
  }

  if (body.standard === BEARER_ACT_REQUIRES_SESSION && body.actId) {
    return body;
  }

  if (status !== 403 && status !== 422) return body;

  const code = typeof body.code === 'string' ? body.code : null;
  const message = typeof body.message === 'string'
    ? body.message
    : typeof body.error === 'string'
      ? body.error
      : null;

  const matched = matchHumanActForRefusal({
    method,
    path: fullPath,
    status,
    code,
    message,
    reqBody: (req as any).body,
  });
  if (!matched) return body;

  // CR2 pin loosening check: if PATCH /credentials/:id attempts to loosen transport pin, report credential.transport OUT reason.
  let outTargetType: string | undefined;
  if (matched.entry.actId === 'CR2' && (req as any).body?.transport !== undefined && (req as any).body?.scopes === undefined) {
    outTargetType = 'credential.transport';
  }

  let inferredTargetId = (req as any).__humanActTargetId ?? matched.targetId;
  const inferredTargetType = (req as any).__humanActTargetType as string | undefined;
  let inferredChange = (req as any).__humanActChange as Record<string, unknown> | undefined;

  if (!inferredChange) {
    if (matched.entry.actId === 'B1' || matched.entry.actId === 'B2' || matched.entry.actId === 'B3') {
      const vMatch = /\/versions\/(\d+)\/(reject|publish|retire)\/?$/i.exec(normPath);
      if (vMatch) {
        inferredChange = {
          ...(matched.entry.defaultChange ?? {}),
          version: Number(vMatch[1]),
          ...(typeof (req as any).body?.note === 'string' ? { note: (req as any).body.note } : {}),
        };
      }
    } else if (matched.entry.actId === 'X9') {
      const vMatch = /\/descriptor\/versions\/(\d+)\/retire\/?$/i.exec(normPath);
      if (vMatch) {
        inferredChange = {
          ...(matched.entry.defaultChange ?? {}),
          version: Number(vMatch[1]),
        };
      }
    } else if (matched.entry.actId === 'RR1' && (req as any).body && typeof (req as any).body === 'object') {
      if (!inferredTargetId && typeof (req as any).body.serviceId === 'string') {
        inferredTargetId = (req as any).body.serviceId;
      }
      inferredChange = { ...(req as any).body };
    } else if (matched.entry.actId === 'RR2' && (req as any).body && typeof (req as any).body === 'object') {
      inferredChange = { ...(req as any).body };
    } else if (matched.entry.actId === 'RR3') {
      const aMatch = /\/attachments\/([^/]+)\/?$/i.exec(normPath);
      if (aMatch) {
        inferredChange = { attachmentId: decodeURIComponent(aMatch[1]) };
      }
    } else if (['T3', 'T4', 'T10', 'T14'].includes(matched.entry.actId)) {
      const op = matched.entry.defaultChange?.operation === 'restore' ? 'restore' : 'archive';
      const rawReason = (req as any).body?.reason ?? (req as any).body?.archiveReason;
      const reason = typeof rawReason === 'string' && rawReason.trim()
        ? rawReason.trim()
        : undefined;
      inferredChange = { operation: op, ...(reason ? { reason } : {}) };
    } else if (matched.entry.actId === 'X13') {
      const hard =
        String((req as any).query?.hard ?? '') === 'true'
        || String((req as any).query?.permanent ?? '') === 'true'
        || /[?&](?:hard|permanent)=true(?:&|$)/i.test(String(req?.url ?? ''));
      inferredChange = { mode: hard ? 'hard' : 'soft' };
    } else if (matched.entry.actId === 'T6') {
      const bodyObj = (req as any).body;
      const vNone = typeof bodyObj?.verificationNone === 'boolean'
        ? bodyObj.verificationNone
        : bodyObj?.verificationMode === 'none'
          ? true
          : bodyObj?.verificationMode === 'unassigned'
            ? false
            : true;
      inferredChange = { verificationNone: vNone };
    } else if (matched.entry.actId === 'T12') {
      const sMatch = /\/subtasks\/by-id\/([^/]+)\/status\/?$/i.exec(normPath);
      const subtaskId = sMatch ? decodeURIComponent(sMatch[1]) : undefined;
      const reviewNote = typeof (req as any).body?.reviewNote === 'string' ? (req as any).body.reviewNote : undefined;
      inferredChange = {
        ...(subtaskId ? { subtaskId } : {}),
        status: 'completed',
        ...(reviewNote !== undefined ? { reviewNote } : {}),
      };
    } else if (matched.entry.actId === 'KS2') {
      const bodyObj = (req as any).body;
      const src = typeof bodyObj?.source === 'string' && bodyObj.source.trim()
        ? bodyObj.source.trim()
        : typeof bodyObj?.sourceId === 'string' && bodyObj.sourceId.trim()
          ? bodyObj.sourceId.trim()
          : undefined;
      if (!inferredTargetId && src) {
        inferredTargetId = src.includes(':') ? src : `${src}:organisation`;
      }
      inferredChange = {
        action: 'remove',
        ...(src ? { sourceId: src.split(':')[0] } : {}),
        ...(typeof bodyObj?.accountId === 'string' && bodyObj.accountId.trim() ? { accountId: bodyObj.accountId.trim() } : {}),
      };
    } else if (matched.entry.actId === 'X5') {
      const bodyObj = (req as any).body;
      const ownerKey = ['owner', 'PrincipalId'].join('');
      const ownerVal = bodyObj && typeof bodyObj[ownerKey] === 'string' ? bodyObj[ownerKey] : undefined;
      const reasonVal = bodyObj && typeof bodyObj.reason === 'string' ? bodyObj.reason : undefined;
      const rawIfMatch = req?.headers?.['if-match'];
      const ifMatch = typeof rawIfMatch === 'string'
        ? rawIfMatch.replace(/^W\//i, '').replace(/^"|"$/g, '').trim()
        : undefined;
      if (ownerVal || reasonVal || ifMatch) {
        inferredChange = {
          ...(ownerVal ? { [ownerKey]: ownerVal } : {}),
          ...(ifMatch ? { expectedRevision: ifMatch } : {}),
          ...(reasonVal ? { reason: reasonVal } : {}),
        };
      }
    } else if (
      matched.entry.actId === 'RP3' ||
      matched.entry.actId === 'RP4' ||
      matched.entry.actId === 'RP5' ||
      matched.entry.actId === 'RP6'
    ) {
      const rawBody = (req as any).body;
      const bodyCopy = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? { ...rawBody }
        : {};
      delete (bodyCopy as Record<string, unknown>).stepUpToken;
      inferredChange = {
        ...(matched.entry.defaultChange ?? {}),
        ...bodyCopy,
      };
    } else if (matched.entry.actId === 'PR8') {
      const rawBody = (req as any).body;
      const groupIdVal = rawBody && typeof rawBody === 'object' && 'groupId' in rawBody ? rawBody.groupId : undefined;
      if (groupIdVal !== undefined) {
        inferredChange = { groupId: groupIdVal };
      }
    } else if (matched.entry.actId === 'PR9') {
      const rawBody = (req as any).body;
      const reasonVal =
        rawBody && typeof rawBody === 'object' && typeof rawBody.reason === 'string' && rawBody.reason.trim()
          ? rawBody.reason.trim()
          : undefined;
      inferredChange = {
        enabled: true,
        ...(reasonVal ? { reason: reasonVal } : {}),
      };
    } else if (matched.entry.actId === 'CN1') {
      const rawBody = (req as any).body;
      const out: Record<string, unknown> = {};
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        if ('objects' in rawBody && rawBody.objects !== undefined) out.objects = rawBody.objects;
        if (typeof rawBody.reason === 'string' && rawBody.reason.trim()) out.reason = rawBody.reason.trim();
      }
      inferredChange = out;
    } else if (matched.entry.actId === 'SV1' || matched.entry.actId === 'SV2') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {};
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of [
          'slug',
          'name',
          'description',
          'kind',
          'runtimeMode',
          'telemetryTier',
          'ownerAccountId',
          'issueCredential',
          'descriptor',
        ] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      if (!inferredTargetId) {
        if (typeof changeObj.ownerAccountId === 'string' && changeObj.ownerAccountId.trim()) {
          inferredTargetId = changeObj.ownerAccountId.trim();
        } else if (
          typeof (req as any).principal?.parentPrincipalId === 'string' &&
          (req as any).principal.parentPrincipalId.trim()
        ) {
          inferredTargetId = (req as any).principal.parentPrincipalId.trim();
        } else if (typeof changeObj.slug === 'string' && changeObj.slug.trim()) {
          inferredTargetId = changeObj.slug.trim();
        } else if (typeof changeObj.name === 'string' && changeObj.name.trim()) {
          inferredTargetId = changeObj.name.trim();
        }
      }
      if (Object.keys(changeObj).length > 0) {
        inferredChange = changeObj;
      }
    } else if (matched.entry.actId === 'CH1' || matched.entry.actId === 'CH2') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {
        ...(matched.entry.defaultChange ?? {}),
      };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        if (typeof (rawBody as any).accountId === 'string' && (rawBody as any).accountId.trim()) {
          changeObj.accountId = (rawBody as any).accountId.trim();
        }
      }
      if (!inferredTargetId) {
        if (typeof changeObj.accountId === 'string') {
          inferredTargetId = changeObj.accountId;
        } else if (
          typeof (req as any).principal?.parentPrincipalId === 'string' &&
          (req as any).principal.parentPrincipalId.trim()
        ) {
          inferredTargetId = (req as any).principal.parentPrincipalId.trim();
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'CH3' || matched.entry.actId === 'CH4') {
      const rawBody = (req as any).body;
      const allowedKeys =
        matched.entry.actId === 'CH3'
          ? (['connectorIds', 'reasonCode', 'reasonText', 'expiresAt', 'agentsOnly', 'newCrossing'] as const)
          : (['connectorIds', 'reason'] as const);
      const changeObj: Record<string, unknown> = {
        ...(matched.entry.defaultChange ?? {}),
      };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of allowedKeys) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      if (!inferredTargetId) {
        const cIds = Array.isArray(changeObj.connectorIds) ? changeObj.connectorIds : [];
        const firstConnectorId =
          typeof cIds[0] === 'string' && cIds[0].trim() ? cIds[0].trim() : undefined;
        const parentAccountId =
          typeof (req as any).principal?.parentPrincipalId === 'string' &&
          (req as any).principal.parentPrincipalId.trim()
            ? (req as any).principal.parentPrincipalId.trim()
            : undefined;
        inferredTargetId = firstConnectorId ?? parentAccountId;
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'Q1') {
      // F7-QUOTA S2: the quota is the route's last segment; the body's limit and expiry carry over.
      const qMatch = /\/quotas\/([a-z_]+)\/?$/.exec(normPath);
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {};
      if (qMatch) changeObj.quota = qMatch[1];
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['limit', 'expiresAt'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) changeObj[k] = (rawBody as Record<string, unknown>)[k];
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'CH5') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {
        operation: 'release',
      };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['extraShare', 'extraAmount', 'durationHours'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R1') {
      if (!inferredTargetId) inferredTargetId = 'singleton';
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'save' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of [
          'displayName',
          'loginTitle',
          'loginSubtitle',
          'defaultTheme',
          'accentColor',
          'description',
          'links',
          'teamMarkdown',
        ] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R2') {
      if (!inferredTargetId) inferredTargetId = 'singleton';
      inferredChange = { operation: 'reset' };
    } else if (matched.entry.actId === 'R3') {
      const vMatch = /\/versions\/(\d+)\/revert\/?$/i.exec(normPath);
      const versionNo = vMatch
        ? Number(vMatch[1])
        : typeof (req as any).body?.versionNo === 'number'
          ? (req as any).body.versionNo
          : undefined;
      inferredTargetId = 'singleton';
      inferredChange = {
        operation: 'revert',
        ...(versionNo !== undefined ? { versionNo } : {}),
      };
    } else if (matched.entry.actId === 'R4') {
      const kMatch = /\/assets\/([^/]+)\/?$/i.exec(normPath);
      const kind = kMatch ? decodeURIComponent(kMatch[1]) : inferredTargetId;
      if (kind) inferredTargetId = kind;
      const rawBody = (req as any).body;
      let assetBase64: string | undefined;
      if (Buffer.isBuffer(rawBody) && rawBody.length > 0) {
        assetBase64 = rawBody.toString('base64');
      } else if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        if (typeof (rawBody as any).assetBase64 === 'string' && (rawBody as any).assetBase64.trim()) {
          assetBase64 = (rawBody as any).assetBase64.trim();
        } else if (typeof (rawBody as any).bytesBase64 === 'string' && (rawBody as any).bytesBase64.trim()) {
          assetBase64 = (rawBody as any).bytesBase64.trim();
        }
      }
      inferredChange = {
        operation: 'asset',
        ...(kind ? { kind } : {}),
        ...(assetBase64 ? { assetBase64 } : {}),
      };
    } else if (matched.entry.actId === 'R5' || matched.entry.actId === 'R6') {
      const isCreate = matched.entry.actId === 'R5';
      const rawBody = (req as any).body;
      const allowedKeys = isCreate
        ? (['events', 'description', 'active', 'subscriberPrincipalId', 'subscriberCredentialId', 'deliveryCursor'] as const)
        : (['events', 'description', 'active', 'subscriberPrincipalId', 'subscriberCredentialId'] as const);
      const changeObj: Record<string, unknown> = {
        operation: isCreate ? 'create' : 'update',
      };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of allowedKeys) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      if (isCreate && !inferredTargetId) {
        inferredTargetId =
          typeof changeObj.subscriberPrincipalId === 'string' && changeObj.subscriberPrincipalId.trim()
            ? changeObj.subscriberPrincipalId.trim()
            : 'new';
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R7') {
      inferredChange = { operation: 'delete' };
    } else if (matched.entry.actId === 'R23') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'use' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['name', 'description'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R24') {
      inferredChange = { operation: 'delete' };
    } else if (matched.entry.actId === 'R25' || matched.entry.actId === 'R26') {
      const isCreate = matched.entry.actId === 'R25';
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {
        operation: isCreate ? 'create' : 'update',
      };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['name', 'description'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      if (isCreate && !inferredTargetId) {
        inferredTargetId =
          typeof changeObj.name === 'string' && changeObj.name.trim() ? changeObj.name.trim() : 'new';
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R27') {
      inferredChange = { operation: 'delete' };
    } else if (matched.entry.actId === 'R28') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'version.create' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && 'rules' in rawBody) {
        changeObj.rules = (rawBody as any).rules;
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R29') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'publish' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && 'versionId' in rawBody) {
        changeObj.versionId = (rawBody as any).versionId;
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R32') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'model.create' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['modelName', 'providerModel', 'apiBase', 'apiKeyEnv', 'mode'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      if (!inferredTargetId) {
        inferredTargetId =
          typeof changeObj.modelName === 'string' && changeObj.modelName.trim()
            ? changeObj.modelName.trim()
            : 'model';
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R33') {
      inferredChange = {
        operation: 'model.delete',
        ...(inferredTargetId ? { id: inferredTargetId } : {}),
      };
    } else if (matched.entry.actId === 'R34') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'key.generate' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['name', 'agentId', 'projectId', 'models', 'maxBudget', 'budgetDuration', 'duration'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      if (!inferredTargetId) {
        inferredTargetId =
          typeof changeObj.name === 'string' && changeObj.name.trim() ? changeObj.name.trim() : 'key';
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R35') {
      inferredChange = {
        operation: 'key.delete',
        ...(inferredTargetId ? { id: inferredTargetId } : {}),
      };
    } else if (matched.entry.actId === 'R46') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'upsert' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['principalId', 'kind', 'target', 'enabled'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      if (!inferredTargetId) {
        if (typeof changeObj.principalId === 'string' && changeObj.principalId.trim()) {
          inferredTargetId = changeObj.principalId.trim();
        } else if (
          typeof (req as any).principal?.parentPrincipalId === 'string' &&
          (req as any).principal.parentPrincipalId.trim()
        ) {
          inferredTargetId = (req as any).principal.parentPrincipalId.trim();
        } else if (typeof (req as any).principal?.id === 'string' && (req as any).principal.id.trim()) {
          inferredTargetId = (req as any).principal.id.trim();
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R47') {
      inferredChange = { operation: 'delete' };
    } else if (matched.entry.actId === 'PL1') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'policy' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['availability', 'clearChoices'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'PL2') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'settings' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['values', 'lockedKeys'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'PL3') {
      inferredChange = { operation: 'cleanup' };
    } else if (matched.entry.actId === 'PJ6') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {};
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['name', 'description', 'goal', 'status', 'is_hidden', 'ownerPrincipalId', 'projectId'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
        if (typeof (rawBody as Record<string, unknown>).projectId === 'string' && ((rawBody as Record<string, unknown>).projectId as string).trim()) {
          inferredTargetId = ((rawBody as Record<string, unknown>).projectId as string).trim().toLowerCase();
        } else if (typeof (rawBody as Record<string, unknown>).ownerPrincipalId === 'string' && ((rawBody as Record<string, unknown>).ownerPrincipalId as string).trim()) {
          inferredTargetId = ((rawBody as Record<string, unknown>).ownerPrincipalId as string).trim().toLowerCase();
        }
      }
      if (!inferredTargetId) inferredTargetId = 'new';
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'T7') {
      const segs = normPath.split('/').filter(Boolean);
      const entryId =
        typeof (req as any).params?.entryId === 'string' && (req as any).params.entryId
          ? (req as any).params.entryId
          : segs[3];
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {};
      if (entryId) changeObj.entryId = entryId;
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['mode', 'reason', 'target', 'dryRun'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'T8' || matched.entry.actId === 'T9') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {};
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of [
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
        ] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      changeObj.dryRun = matched.entry.actId === 'T9';
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R17') {
      inferredChange = { operation: 'clear' };
    } else if (matched.entry.actId === 'PR7') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = {};
      if (inferredTargetId) {
        changeObj.principalId = inferredTargetId;
      }
      if (rawBody && typeof rawBody === 'object' && typeof rawBody.reason === 'string' && rawBody.reason.trim()) {
        changeObj.reason = rawBody.reason.trim();
      }
      inferredChange = changeObj;
    } else if (
      matched.entry.actId === 'S1' ||
      matched.entry.actId === 'X3' ||
      matched.entry.actId === 'X4' ||
      matched.entry.actId === 'X6'
    ) {
      const rawBody = (req as any).body;
      const rawIfMatch = req?.headers?.['if-match'];
      const ifMatch = typeof rawIfMatch === 'string'
        ? rawIfMatch.replace(/^W\//i, '').replace(/^"|"$/g, '').trim()
        : undefined;
      if (matched.entry.actId === 'S1' || matched.entry.actId === 'X3') {
        const segs = normPath.replace(/^\/+/, '').split('/');
        const rawVer =
          typeof (req as any).params?.version === 'string' && (req as any).params.version
            ? (req as any).params.version
            : segs[3];
        const parsedVer = rawVer !== undefined && /^\d+$/.test(String(rawVer))
          ? Number(rawVer)
          : rawVer;
        const note = rawBody && typeof rawBody === 'object' && typeof rawBody.note === 'string'
          ? rawBody.note
          : undefined;
        inferredChange = {
          operation: matched.entry.actId === 'S1' ? 'publish' : 'retire_version',
          ...(parsedVer !== undefined ? { version: parsedVer } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(ifMatch ? { expectedRevision: ifMatch } : {}),
        };
      } else if (matched.entry.actId === 'X4') {
        const isGlobalVal =
          rawBody && typeof rawBody === 'object'
            ? rawBody.is_global !== undefined
              ? rawBody.is_global
              : rawBody.isGlobal
            : undefined;
        inferredChange = {
          operation: 'audience',
          ...(isGlobalVal !== undefined ? { is_global: isGlobalVal } : {}),
          ...(ifMatch ? { expectedRevision: ifMatch } : {}),
        };
      } else {
        inferredChange = {
          operation: 'delete',
          ...(ifMatch ? { expectedRevision: ifMatch } : {}),
        };
      }
    } else if (matched.entry.actId === 'PE1') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'create' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['slug', 'name', 'description', 'category', 'color', 'content'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
        if (!inferredTargetId) {
          inferredTargetId =
            typeof rawBody.slug === 'string' && rawBody.slug.trim()
              ? rawBody.slug.trim().toLowerCase()
              : 'new';
        }
      } else if (!inferredTargetId) {
        inferredTargetId = 'new';
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'PE2') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'update' };
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of ['name', 'description', 'category', 'color', 'content'] as const) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'PE3') {
      const rawBody = (req as any).body;
      const changeObj: Record<string, unknown> = { operation: 'retire' };
      if (rawBody && typeof rawBody === 'object' && typeof rawBody.reason === 'string' && rawBody.reason.trim()) {
        changeObj.reason = rawBody.reason.trim();
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R36' || matched.entry.actId === 'R37') {
      const rawBody = (req as any).body;
      const op = matched.entry.actId === 'R36' ? 'create' : 'update';
      const changeObj: Record<string, unknown> = { operation: op };
      const allowedKeys = [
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
      ] as const;
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        for (const k of allowedKeys) {
          if ((rawBody as Record<string, unknown>)[k] !== undefined) {
            changeObj[k] = (rawBody as Record<string, unknown>)[k];
          }
        }
        if (op === 'create' && !inferredTargetId) {
          inferredTargetId =
            typeof rawBody.issuer === 'string' && rawBody.issuer.trim()
              ? rawBody.issuer.trim()
              : 'new';
        }
      } else if (op === 'create' && !inferredTargetId) {
        inferredTargetId = 'new';
      }
      inferredChange = changeObj;
    } else if (matched.entry.actId === 'R38') {
      const rawBody = (req as any).body;
      inferredChange = {
        operation: 'scim_client_set',
        ...(rawBody && typeof rawBody === 'object' && rawBody.principalId !== undefined
          ? { principalId: rawBody.principalId }
          : {}),
      };
    } else if (matched.entry.actId === 'R39') {
      inferredChange = { operation: 'scim_client_clear' };
    } else if (matched.entry.actId === 'R40') {
      inferredChange = { operation: 'delete' };
    } else if (matched.entry.actId === 'R41') {
      inferredChange = { operation: 'test_connection' };
    } else if (matched.entry.actId === 'R43') {
      const rawBody = (req as any).body;
      inferredChange = {
        operation: 'login_group_add',
        ...(rawBody && typeof rawBody === 'object' && rawBody.groupId !== undefined
          ? { groupId: rawBody.groupId }
          : {}),
      };
    } else if (matched.entry.actId === 'R44') {
      const segs = normPath.replace(/^\/+/, '').split('/');
      const groupId =
        typeof (req as any).params?.groupId === 'string' && (req as any).params.groupId
          ? (req as any).params.groupId
          : segs[3];
      inferredChange = {
        operation: 'login_group_remove',
        ...(groupId ? { groupId } : {}),
      };
    } else if (matched.entry.actId === 'R45') {
      const segs = normPath.replace(/^\/+/, '').split('/');
      const linkId =
        typeof (req as any).params?.linkId === 'string' && (req as any).params.linkId
          ? (req as any).params.linkId
          : segs[2];
      if (!inferredTargetId && linkId) {
        inferredTargetId = linkId;
      }
      const rawBody = (req as any).body;
      const reason =
        rawBody && typeof rawBody === 'object' && typeof rawBody.reason === 'string' && rawBody.reason.trim()
          ? rawBody.reason.trim()
          : undefined;
      inferredChange = {
        operation: 'unlink',
        ...(linkId ? { linkId } : {}),
        ...(reason ? { reason } : {}),
      };
    }
  }

  const block = buildHumanActRefusal(matched.entry, {
    targetId: inferredTargetId,
    targetType: inferredTargetType,
    change: inferredChange,
    authMethod,
    outTargetType,
  });

  return Object.assign(body, block);
}

/**
 * Helper `refuseHumanAct(req, res, actId, existing)` (section 8.2): sends the
 * existing status/code/message refusal enriched with the standard block when
 * the caller is a bearer.
 */
export function refuseHumanAct(
  req: Request,
  res: Response,
  actId: string,
  existing: {
    status?: number;
    code?: string;
    error: string;
    message?: string;
    details?: Record<string, unknown>;
    targetId?: string;
    targetType?: string;
    change?: Record<string, unknown>;
    outTargetType?: string;
  },
): Response {
  const entry = getHumanActEntry(actId);
  const status = existing.status ?? entry?.status ?? 403;
  const payload: Record<string, unknown> = {
    success: false,
    error: existing.error,
    ...(existing.code ? { code: existing.code } : {}),
    message: existing.message ?? existing.error,
    ...(existing.details ? { details: existing.details } : {}),
  };

  if (isBearerCaller(req) && !entry?.omitOnWire) {
    const block = entry
      ? buildHumanActRefusal(entry, {
          targetId: existing.targetId ?? (typeof req.params?.id === 'string' ? req.params.id : undefined),
          targetType: existing.targetType,
          change: existing.change,
          authMethod: (req as any).authMethod,
          outTargetType: existing.outTargetType,
        })
      : {
          suggestion: 'A person decides this in a login session.',
          standard: BEARER_ACT_REQUIRES_SESSION,
          actId,
        };
    Object.assign(payload, block);
  }

  return res.status(status).json(payload);
}

/**
 * Wrap `res.json` on a request so any refusal sent downstream by a route or
 * service error handler to a bearer caller is automatically enriched with the
 * standard human-act block when it matches `HUMAN_ACT_CATALOGUE`.
 */
export function installHumanActRefusalInterceptor(req: Request, res: Response): void {
  if ((res as any).__humanActInterceptorInstalled) return;
  (res as any).__humanActInterceptorInstalled = true;
  const originalJson = res.json.bind(res);
  res.json = function interceptedJson(body?: any): Response {
    try {
      const status = res.statusCode || 200;
      enrichBearerRefusalBody(req, status, body);
    } catch {
      // Never break response serialization if enrichment encounters an unexpected shape
    }
    return originalJson(body);
  };
}
