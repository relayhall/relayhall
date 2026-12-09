export type BlueprintParameterType = 'string' | 'text' | 'integer' | 'boolean' | 'enum' | 'date' | 'principal-ref' | 'project-ref' | 'phase-ref' | 'skill-ref' | 'personality-ref' | 'service-ref';
export type BlueprintValue = string | number | boolean | null;
export interface BlueprintParameter {
  key: string; label: string; promptText: string; help?: string; type: BlueprintParameterType;
  required?: boolean; default?: BlueprintValue; order?: number;
  constraints?: { min?: number | null; max?: number | null; minLength?: number | null; maxLength?: number | null; enum?: string[] | null; pattern?: string | null };
}
export interface BlueprintDocument {
  schemaVersion: string;
  blueprint: { key: string; version: number; name: string; summary?: string; tags?: string[]; [key: string]: unknown };
  target: { mode: 'new-project' | 'existing-project'; project: string | Record<string, unknown>; [key: string]: unknown };
  parameters: BlueprintParameter[]; references: Record<string, unknown>[]; phases: Record<string, unknown>[];
  tasks: Record<string, unknown>[]; humanGates: Record<string, unknown>[]; reports: Record<string, unknown>[];
  dependencies: { task: string; dependsOn: string }[];
}
export type BlueprintDeleteBlockedReason = 'published' | 'instantiated' | null;
export interface BlueprintSummary {
  id: string; key: string; version: number; name: string; summary?: string; tags: string[];
  status?: 'draft' | 'review' | 'published' | 'retired'; authorPrincipalId?: string; ownerPrincipalId?: string | null; ownerKind?: 'human' | 'group' | null; ownerDisplayName?: string | null;
  instantiationCount?: number; hasPublishedVersion?: boolean; canDelete?: boolean; deleteBlockedReason?: BlueprintDeleteBlockedReason;
  parameters: BlueprintParameter[]; references: Record<string, unknown>[]; target: BlueprintDocument['target'];
  counts: Record<string, number>; document: BlueprintDocument; projection: 'read' | 'use';
}
export interface BlueprintDetail extends BlueprintSummary {
  status: 'draft' | 'review' | 'published' | 'retired'; contentSha256: string; identitySha256: string;
  availableActions: string[]; statusNote?: string | null; authorPrincipalId?: string;
  /** Card e8abb985 OL-2c: a draft/review version's role entries not in their Connector's current version. */
  needsAdjustment?: BlueprintDraftNeedsAdjustment[];
  needsAdjustmentTruncated?: boolean;
  needsAdjustmentRefCap?: number;
  needsAdjustmentWarning?: string;
}
/** One judged role entry of a Blueprint draft (design v0.2 §2.3; C2 decided by the server; no held value, C3). */
export interface BlueprintDraftNeedsAdjustment {
  taskKey: string;
  role: 'implementer' | 'shepherd' | 'verifier';
  /** The builder field of the entry's Connector. */
  field: string;
  checkedAtSetup: boolean;
  classes: import('./task').ExecutionDriftClass[];
  blocksAutoRun: boolean;
  serviceId?: string;
  connectorName?: string;
  currentVersion?: number;
  items?: Array<{ class: import('./task').ExecutionDriftClass; address: string; legacyLabel: string; retiredInVersion?: number; retiredAt?: string | null; field: string }>;
}
export interface BlueprintReference {
  kind: string; name: string; outcome: 'resolved' | 'missing-required' | 'missing-optional';
  requiredAccess?: string; reason?: string;
  resolved: { kind: string; name: string; id: string; version?: number | string; handle?: string; projectId?: string } | null;
}
export interface BlueprintOmittedUnitInput {
  taskKey: string;
  role: 'implementer' | 'shepherd' | 'verifier';
  unitRef: string;
  key: string;
  type: string;
  label?: string;
}
export interface BlueprintUnitMisfit {
  code: string;
  kind:
    | 'connector_unavailable'
    | 'descriptor_changed'
    | 'unit_missing'
    | 'unit_role_not_marked'
    | 'unit_disabled'
    | 'input_missing'
    | 'input_type_changed'
    | 'input_choice_not_offered'
    | 'input_unavailable'
    | 'required_input_missing'
    | 'parameter_not_text';
  role: 'implementer' | 'shepherd' | 'verifier';
  unitRef?: string;
  key?: string;
  field: string;
  message: string;
}
export interface BlueprintSetupTaskMisfit {
  taskId: string;
  localKey?: string;
  title: string;
  misfits: BlueprintUnitMisfit[];
}
export interface BlueprintPlanData {
  target: { mode: string; projectId?: string }; project: Record<string, unknown> | null;
  phases: Record<string, unknown>[];
  tasks: (Record<string, unknown> & { key: string; title: string; autoStart: false; unitMisfits?: BlueprintUnitMisfit[] })[];
  reports: Record<string, unknown>[]; dependencies: { task: string; dependsOn: string }[];
  references: BlueprintReference[];
  authority: { operation: string; scope: string; allowed: boolean; localKey?: string; resourceId?: string; principalIds?: string[] }[];
  humanGates: (Record<string, unknown> & { key: string; disposition: string; allParked: boolean })[];
  refusals: { code: string; error: string; field: string }[];
  unitMisfits?: Array<BlueprintUnitMisfit & { taskKey: string }>;
  /** Owner ruling E462 S4b: present when no Task in the chain is verified. */
  warnings?: { code: string; message: string }[];
  counts: Record<string, number>; parameterValues: Record<string, BlueprintValue>;
}
export interface BlueprintRequest {
  target: { mode: 'new-project' | 'existing-project'; project?: string };
  parameterValues: Record<string, BlueprintValue>;
}
export interface BlueprintPreview {
  blueprint: { id: string; key: string; version: number }; plan: BlueprintPlanData; targetArchived: boolean;
}
export interface BlueprintResult {
  executionSetup?: { required: boolean; taskCount: number };
  instantiationId: string; projectId: string; phases: Record<string, string>; tasks: Record<string, string>;
  reports: Record<string, string>; blueprint: { key: string; version: number }; warnings: BlueprintReference[];
}
export interface BlueprintVersion {
  version: number; status: string; status_note?: string | null; status_changed_at?: string;
  author_principal_id?: string; content_sha256?: string; identity_sha256?: string;
}
export interface BlueprintLedgerRow {
  id: string; blueprint_key: string; blueprint_version: number; root_project_id: string;
  actor_principal_id: string; created_at: string; parameter_projection: Record<string, unknown>;
  execution_defaults?: unknown[] | null;
  parameter_values?: Record<string, unknown> | null; reference_outcomes: BlueprintReference[]; response_snapshot: BlueprintResult;
}

/** The limits an Agent minted under a Warrant takes when it has no override of its own (F7-QUOTA). */
export type BlueprintAgentQuota = Partial<Record<'request_pending' | 'request_daily' | 'run_daily', number>>;
export interface BlueprintSetupPlan {
  instantiationId: string; projectId: string; warrantId?: string;
  createWarrant?: {holderPrincipalId:string;ceilingProfileId:string;expiresAt:string;
    maxConcurrent?: number | null; maxTotal?: number | null; agentQuota?: BlueprintAgentQuota};
  /** F7-QUOTA C4: the rh.blueprint/1.3 role-profile quota suggestion (per quota, the lowest); a pre-fill only. */
  quotaSuggestion?: BlueprintAgentQuota;
  grants?: Record<string,unknown>[]; requiresStepUp?: boolean;
  tasks: {
    id: string; revision: string; title: string; phaseId: string | null; executionProfile: Record<string, unknown>;
    requiresApprovalInputs?: boolean; fixedApprovedInputs?: boolean;
  }[];
  allParked: true; assignmentOnly: boolean; confirmationHash: string;
}
export interface BlueprintSetupResult {
  instantiationId: string; taskIds: string[]; warrantId: string; assigned: true; armed: false;
}
