// Phase 4: Enhanced Task System with Work Orchestration
export type TaskStatus = 'ideas' | 'todo' | 'in-progress' | 'stuck' | 'review' | 'completed' | 'archived';
export type TaskPriority = 'urgent' | 'high' | 'normal' | 'low' | 'someday';
export type TaskLinkType = 'project' | 'tool' | 'git' | 'doc' | 'memory' | 'session' | 'report';

// Phase 4: 6-state subtask lifecycle
// empty       - Not started
// in-progress - Agent working on it
// review      - To be reviewed by an independent Verifier
// stuck       - Cannot proceed; needs human/data intervention
// skipped     - Intentionally skipped (counts as "done")
// completed   - Approved by an independent Verifier
export type SubtaskStatus = 'empty' | 'in-progress' | 'review' | 'stuck' | 'skipped' | 'completed';

export interface Subtask {
  id: string;
  text: string;
  // Phase 4: 6-state status
  status: SubtaskStatus;
  // Legacy support - will be migrated to status
  completed?: boolean;
  completedAt?: string;
  reviewNote?: string;  // Agent's note when marking for review
  blockedReason?: string;  // Why is this subtask blocked?
  sessionRef?: string;  // Which session completed it
}

export interface SubtaskTransitionDetails {
  reviewNote?: string;
  blockedReason?: string;
}

export type SubtaskTransitionHandler = (
  taskId: string,
  subtaskIndex: number,
  currentStatus: SubtaskStatus,
  nextStatus: SubtaskStatus,
  details?: SubtaskTransitionDetails,
) => Promise<void>;

// Task-specific resources (Phase 3)
export interface TaskResources {
  links?: Array<{
    type: 'git' | 'url' | 'file' | 'reference';
    title: string;
    url: string;
  }>;
  files?: string[];
  relatedTasks?: string[];
}

export type TaskCapability = 'browser' | 'host-browser' | 'elevated' | 'network' | 'discord-thread' | 'long-running';

export const TASK_CAPABILITY_TAGS: TaskCapability[] = ['browser', 'host-browser', 'elevated', 'network', 'discord-thread', 'long-running'];

// Legacy read-only vocabulary (RH-P2.2, D-15): these survive ONLY to render
// held pre-D-15 blobs; nothing writes them anymore.
export type TaskExecutionMode = 'main' | 'subagent' | 'interactive';
export type TaskExecutionHarness = 'openclaw' | 'hermes';
export type TaskAccessProfile = 'safe' | 'dev' | 'network' | 'browser' | 'elevated';

/**
 * Connector-first execution profile (RH-P2.2, vocabulary D-15): names a
 * Connector and carries ONLY options the pinned immutable capability-
 * descriptor version declares. Setting one requires services:invoke.
 */
export interface TaskExecutionProfile {
  serviceId: string;
  descriptorVersion?: number;
  unitRef?: string | null;
  options: Record<string, string | number | boolean>;
  parameters?: Record<string, Record<string, string | number | boolean>>;
  unitInputs?: Record<string, string | number | boolean>;
}

/** The RETIRED pre-D-15 shape — held stored bytes, surfaced read-only. */
export interface LegacyTaskExecutionProfile {
  mode?: TaskExecutionMode;
  harness?: TaskExecutionHarness;
  accessProfile?: TaskAccessProfile;
  requiredCapabilities?: TaskCapability[];
  allowOverrideAtSpawn?: boolean;
  notes?: string;
}

export interface TaskLink {
  type: TaskLinkType;
  url: string;
  title: string;
  icon?: string;
}

export type ReviewDecision = 'running' | 'pass' | 'reject' | 'escalate';

export interface ReviewFinding {
  severity: 'info' | 'warning' | 'error';
  message: string;
  evidence?: string[];
}

export interface ReviewWorkspaceEvidence {
  workingDirectory?: string;
  gitBranch?: string;
  changedFiles?: string[];
  diffStat?: string;
  commandEvidence?: string[];
}

export type ReviewEvidenceDisposition =
  | 'current_pass'
  | 'current_failure'
  | 'resolved_historical'
  | 'conflicting'
  | 'inaccessible'
  | 'informational';

export interface ReviewEvidenceReportSummary {
  id: string;
  title: string;
  summary?: string | null;
  disposition?: ReviewEvidenceDisposition;
  dispositionReason?: string;
}

export interface ReviewHistoryEntry {
  id: string;
  decision: ReviewDecision;
  summary: string;
  triggeredBy: 'user' | 'agent' | 'system';
  createdAt: string;
  completedAt?: string;
  statusBefore?: TaskStatus;
  statusAfter?: TaskStatus;
  findings: ReviewFinding[];
  evidence: {
    successCriteria: string[];
    reports: ReviewEvidenceReportSummary[];
    sessionRefs: string[];
    completedBy?: { name?: string; sessionKey?: string; harness?: TaskExecutionHarness } | null;
    workspace?: ReviewWorkspaceEvidence;
    testSignals?: string[];
    resolvedTestSignals?: string[];
  };
}

export interface TaskTimelineEvent {
  id: string;
  taskId: string;
  eventType: string;
  title: string;
  description?: string | null;
  createdAt: string;
  sessionKey?: string | null;
  actor?: string | null;
  /** Authoritative actor (card 60558599); `actor` remains display text. */
  actorPrincipalId?: string | null;
  harness?: TaskExecutionHarness | string | null;
  source: 'timeline' | 'agent-history' | 'review-history' | 'legacy';
  metadata?: Record<string, any>;
}

/**
 * Identity anchor (card 60558599). Humans, agents and services are one kind of
 * row so attribution is uniform across the board.
 *
 * Every principal reference is nullable BY DESIGN: rows created before the
 * substrate landed have no principal and are never back-attributed, so each
 * surface degrades to its pre-identity display rather than inventing one.
 */
export type PrincipalKind = 'human' | 'agent' | 'service';
export type PrincipalStatus = 'active' | 'disabled';

/** Card 41e24358: where a Task's Verifier came from (tasks.verifier_source). */
export type VerifierSource = 'explicit' | 'inherited-phase' | 'inherited-project' | 'assigned';

/** Card 41e24358: the arm of the usable-Verifier predicate that failed. */
export type VerifierFailedArm = 'none' | 'principal' | 'chain' | 'scope' | 'independence';

/** Card 41e24358: the server's live usable-Verifier predicate (GET /tasks/{id}). */
export interface VerifierUsability {
  usable: boolean;
  failedArm?: VerifierFailedArm;
  principalId: string | null;
}

export interface Principal {
  id: string;
  kind: PrincipalKind;
  handle: string;
  displayName?: string | null;
  status: PrincipalStatus;
  role?: string | null;
  harness?: TaskExecutionHarness | string | null;
  personalityId?: string | null;
  parentPrincipalId?: string | null;
  lastSeenAt?: string | null;
  provenance?: 'bootstrap' | 'environment' | 'managed';
}

export interface Task {
  /** Current server hint; owner disposition remains checked on each write. */
  ownerControl?: boolean;
  /** GET Task only: point-in-time locked Report WRITE policy; absent/error denies. */
  reportMaintenanceAccess?: { allowed: boolean; reason: string | null };
  /** Review fix RF-2 (E762): may this caller record a review-evidence supersession link? Display hint only. */
  supersessionLinkAccess?: { allowed: boolean };
  /** Card a5ff4546 (E766): may this caller add or remove a Dependency? Display hint only; absent hides the controls. */
  dependencyAccess?: { add: { allowed: boolean; reason: string | null }; remove: { allowed: boolean; reason: string | null } };
  /** Card b3d8b1d5 (RELAYHAL-13): may this caller change the Shepherd (and clear the Verifier), or set the Verifier, on PATCH /tasks/{id}/roles? Display hint only; absent disables the controls. */
  roleEditAccess?: {
    implementer?: { allowed: boolean; reason: string | null };
    shepherd: { allowed: boolean; reason: string | null };
    verifier: { allowed: boolean; reason: string | null };
  };
  /** Card f3322b25 (E767): may this caller link a Report, and unlink each live one (by Report id)? Display hint only; absent hides the controls. */
  reportLinkAccess?: { link: boolean; unlink: Record<string, boolean> };
  /** Caller-scoped, current server decision; absent/error must fail closed. */
  lifecycleAccess?: {
    arm: { allowed: boolean; reason: string | null };
    park: { allowed: boolean; reason: string | null };
    claim: { allowed: boolean; reason: string | null; expectedAssignmentEpoch?: string };
  };

  // Core fields
  id: string;
  title: string;
  description: string;  // Rich text (Markdown)
  
  // Status
  status: TaskStatus;
  priority: TaskPriority;
  
  // Subtasks with explicit lifecycle states
  subtasks: Subtask[];
  
  // Rich context
  links: TaskLink[];
  
  // Audit trail
  
  // Work tracking
  autoStart: boolean;     // Can bot auto-pick this up?
  startedAt?: string;
  completedAt?: string;
  archivedAt?: string;
  
  // Blocking
  blockedBy: string[];    // Task IDs
  blockedReason?: string; // Why stuck?
  
  // Task Dependencies (for task chains / phases)
  dependsOn?: string[];   // Array of task IDs this task depends on
  
  // Computed dependency fields (from API)
  blocked?: boolean;      // True if task has unmet dependencies
  blockingTasks?: Array<{ id: string; title: string }>;  // Tasks blocking this one
  dependentTasks?: Array<{ id: string; title: string }>; // Tasks that depend on this
  
  // Metadata
  project?: string;
  tags: string[];
  created: string;
  updated: string;
  
  // Phase 3: Multi-phase tracking
  trackerUrl?: string;    // Path to shared tracker doc
  phaseTag?: string;      // Tag linking related tasks
  
  // Phase 3: Task-specific resources
  taskResources?: TaskResources;
  
  // Personality association
  personalityId?: string;
  personality?: string;
  
  // AI execution
  model?: string;
  executionMode?: TaskExecutionMode;
  executionProfile?: TaskExecutionProfile;
  executionServiceId?: string;
  executionDescriptorVersion?: number;
  invokerStale?: boolean;
  legacyExecutionProfile?: LegacyTaskExecutionProfile;
  successCriteria?: string | string[];
  successCriteriaAccess?: { allowed: boolean };
  reviewHistory?: ReviewHistoryEntry[];
  maxRetries?: number;
  definitionOfDone?: string | string[];
  constraints?: string | string[];
  discordThreadId?: string | null;
  discordThreadUrl?: string | null;
  /** tasks.owner_principal_id (migration 063); null on historical rows with no Assignee. */
  ownerPrincipalId?: string | null;
  assigneePrincipalId?: string | null;
  accountOwner?: {
    id?: string | null;
    principalId?: string | null;
    kind?: 'human' | 'group' | 'none' | null;
    handle?: string;
    displayName?: string | null;
    source?: string;
  } | null;
  accountOwnerPrincipalId?: string | null;
  intendedAssigneePrincipalId?: string | null;
  shepherdSource?: 'explicit' | 'inherited-phase' | 'inherited-project' | null;
  creatorSource?: string;
  effort?: string;
  runAttemptCount?: number;
  maxRunRetries?: number;
  possiblyStalledAt?: string | null;
  possiblyStalledReason?: 'lease_expired' | 'activity_stale' | null;
  roleProfiles?: Record<string, unknown>;
  /** v3.8 §8.3 / RB2: pre-run Auto permission resolution per Connector-backed role. */
  rolePermissions?: Partial<Record<'implementer' | 'shepherd' | 'verifier', {
    mode: 'auto' | 'warrant';
    state?: string;
    warrant?: { id: string; name?: string | null; status?: string; expiresAt?: string | null; autoManaged?: boolean } | null;
    warrants?: Array<{ id: string; name?: string | null; status?: string; expiresAt?: string | null }>;
    candidateCount?: number;
  }>>;
  /** tasks.creator_principal_id (migration 063); null on rows created before it. */
  creatorPrincipalId?: string | null;
  /** Server-written Shepherd Task role; every migrated Task names one. */
  shepherdPrincipalId?: string | null;
  /** Server-written Verifier Task role; always different from the Assignee. */
  verifierPrincipalId?: string | null;
  /** Card 41e24358: server-written source of the Verifier; null when unknown or none. */
  verifierSource?: VerifierSource | null;
  /** Owner ruling E462 S4b (design section 6.8): no verification; finish completes the Task. */
  verificationNone?: boolean;
  /** `none` (stored), else `human`/`service` derived from the Verifier, else `unassigned`. */
  verificationMode?: 'human' | 'service' | 'none' | 'unassigned';
  /** Card 41e24358: the live predicate, on the single-Task read only. */
  verifierUsability?: VerifierUsability | null;
  /** CC-4: viewer-scoped lock projection when an active personal/on_approval Connector claim seals Task text. */
  textLock?: {
    locked: boolean;
    reason?: string;
    serviceId?: string;
    ownerPrincipalId?: string;
  };
  /** CC-5 (5ef69aae §3.7): non-disclosing or owner-detailed content-hold state on single-Task read. */
  contentHold?: TaskContentHold;
  /** SD-C2 (E1292): active or most-recent Connector naming record per role, on single-Task read. */
  roleNamings?: Partial<Record<'implementer' | 'shepherd' | 'verifier', {
    role: string;
    serviceId: string | null;
    serviceName: string | null;
    automationMarked?: boolean;
    automationLabel?: string | null;
    basis: string;
    namedByPrincipalId: string | null;
    namedByHandle: string | null;
    inheritedFrom: string | null;
    revertedAt: string | null;
  }>>;
  pendingApprovals?: Array<{
    role: string;
    approvalId: string;
    serviceId: string | null;
    serviceName: string | null;
  }>;
  invalidRoles?: string[];
  selectionInvalid?: boolean;
  wouldBeRefusedHints?: Array<{
    role: string;
    serviceId: string;
    serviceName: string | null;
    code: string;
    reason: string;
    amendment1Note: string;
  }>;
  /** Card e8abb985 OL-2 (design v0.2 §4.2): true when a role's drift holds automatic runs. */
  executionNeedsAdjustment?: boolean;
  /** Card e8abb985 OL-2: drifted roles only, projected per reader by the server (C2). */
  needsAdjustment?: Partial<Record<'implementer' | 'shepherd' | 'verifier', RoleNeedsAdjustment>>;
  needsReview?: boolean;  // Set when agent completes task
  
  // Thinking level (Phase 2)
  thinking?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  thinkingAutoEstimated?: boolean;
  attemptCount?: number;
  
  /** Phase membership (RH-P2.4). Absent/null = unphased, which is the project
   *  backlog — a normal state, not a missing value. The phase must belong to
   *  the task's own project; the server refuses a mismatch outright. */
  phaseId?: string | null;

  /** When this Task is due (card 7d38a6e0, migration 124), an ISO-8601
   *  instant. null is NO DEADLINE — the ordinary state of most Tasks, not a
   *  missing value. A past instant is legitimate: the board records
   *  deadlines, including ones already missed. */
  dueAt?: string | null;

  // Legacy fields (for migration)
  parentId?: string | null;
  notes?: string;
  completed?: string | null;
}

/**
 * What a caller may SEND for `dueAt` (card 7d38a6e0).
 *
 * A read always answers with a canonical UTC instant. A write may name that
 * instant in either of two ways, and the second is why this type exists:
 *
 *   - a STRING — a full ISO-8601 instant, which is what the CLI and every API
 *     caller send and what the interface echoes back unchanged when a deadline
 *     was displayed but not edited;
 *   - `{ local, zone }` — a local WALL CLOCK exactly as a person wrote it,
 *     plus the IANA zone name to read it in. The browser does not convert it:
 *     a wall clock names no instant inside a spring-forward gap and two inside
 *     an autumn fold, and deciding that needs the timezone database the server
 *     stores the column with. The server resolves it, refuses one that names
 *     no instant with a 400 that says which zone made it impossible, and
 *     reports its policy and offset as `dueAtResolution` on every zoned write;
 *   - `null` — no deadline.
 */
/** The drift classes of the Connector option lifecycle (design v0.2 §2.3). */
export type ExecutionDriftClass =
  | 'VERSION_RETIRED'
  | 'UNIT_WITHDRAWN'
  | 'CHOICE_WITHDRAWN'
  | 'CHOICE_UNAVAILABLE'
  | 'REQUIRED_MISSING'
  | 'NEVER_OFFERED'
  | 'ESTIMATE_WITHDRAWN'
  | 'PIN_BEHIND';

/** One drifted choice; sent only to a reader who can read the Connector (C2). */
export interface RoleNeedsAdjustmentItem {
  class: ExecutionDriftClass;
  address: string;
  legacyLabel: string;
  /** Present only when the held value is a choice the descriptor declares (C3). */
  heldValue?: string;
  retiredInVersion?: number;
  retiredAt?: string | null;
  effective?: string;
}

/**
 * The Task read's per-role drift block. A reader who cannot read the
 * Connector gets `blocksAutoRun` and `classes` only (C2).
 */
export interface RoleNeedsAdjustment {
  blocksAutoRun: boolean;
  classes: ExecutionDriftClass[];
  serviceId?: string;
  currentVersion?: number;
  pinnedVersion?: number | null;
  items?: RoleNeedsAdjustmentItem[];
}

export type TaskDueAtWrite =string | { local: string; zone: string } | null;

/** A Task write body. Identical to `Partial<Task>` except that `dueAt` may
 *  also be the `{ local, zone }` form above, which no read ever returns. */
export interface ContentHoldWarning {
  code: string;
  message: string;
}

export interface TaskContentHoldFieldChange {
  field: string;
  since: string | null;
  changedByPrincipalId: string | null;
  changedByHandle: string | null;
  keptTextCleared?: boolean;
}

export interface TaskContentHoldRoleDetail {
  role: 'implementer' | 'shepherd' | 'verifier';
  serviceId: string;
  serviceName: string | null;
  differingFields: string[];
  since: string | null;
  changes: TaskContentHoldFieldChange[];
}

export interface TaskContentHold {
  held: boolean;
  wouldHold?: boolean;
  enforced?: boolean;
  message?: string;
  roles?: TaskContentHoldRoleDetail[];
}

export interface ReadableConsentFieldView {
  consentedValue: unknown | null;
  consentedSha256: string | null;
  consentedByPrincipalId: string | null;
  consentedAt: string | null;
  keptTextCleared: boolean;
  keptTextClearedAt: string | null;
  keptTextClearedReason: 'discard' | 'erasure' | 'redaction' | null;
  currentValue: unknown;
  currentSha256: string;
  differs: boolean;
  since?: string | null;
  changedByPrincipalId?: string | null;
  changedByHandle?: string | null;
}

export interface ReadableConsentRecordView {
  role: 'implementer' | 'shepherd' | 'verifier';
  serviceId: string;
  serviceName: string | null;
  selectability: 'personal' | 'on_approval';
  basis: string;
  namedByPrincipalId: string | null;
  namedAt: string;
  consentedByPrincipalId: string | null;
  consentedAt: string | null;
  since: string | null;
  differingFields: string[];
  changes: TaskContentHoldFieldChange[];
  fields: Record<string, ReadableConsentFieldView>;
}

export interface TaskContentConsentResponse {
  success: boolean;
  taskId: string;
  enforced: boolean;
  currentDigest: string;
  records: ReadableConsentRecordView[];
}

export type TaskWritePayload = Partial<Omit<Task, 'dueAt'>> & { dueAt?: TaskDueAtWrite; feedback?: string };

/** What the server did with a `{ local, zone }` deadline, echoed on the write
 *  response so an ambiguous wall clock is never resolved in silence. */
export interface DueAtResolution {
  /** The zone as the server's timezone database spells it. */
  zone: string;
  /** The wall clock that was resolved, at the column's precision. */
  local: string;
  /** The instant that was stored. */
  instant: string;
  /** The offset that was used — `+02:00`, or `+05:21:10` in a historical zone
   *  whose offset carries seconds. */
  offset: string;
  offsetSeconds: number;
  /** PostgreSQL AT TIME ZONE: the post-transition offset for a fold. */
  chosen: 'postgresql';
}
