import { taskAccountOwnershipService } from '../services/TaskAccountOwnershipService';
import { groupTransferStandingOf, sendGroupTransferRefusal } from '../services/GroupOwnershipTransfer';
import { recordStewardTransferRefusal } from '../services/GroupOwnerStewardTransfer';
import { ResourceContractError } from '../services/ProjectResourceService';
import { taskAccountControl } from '../services/AccountControlService';
import { objectRoleService } from '../services/ObjectRoleService';
import { GrantError } from '../services/GrantService';
import { taskLifecycleAccess } from '../services/TaskLifecycleAccess';
import { auditChainFor } from '../utils/auditChain';
import { randomUUID } from 'node:crypto';
import { idempotent, resumedAnswer } from '../middleware/idempotency';
import { runWithBulkBatch } from '../utils/bulkBatchContext';
import { auditService } from '../services/AuditService';
import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';
import { RequestFaultError, NotFoundFault, ForbiddenFault, ConflictFault, InvalidRequestFault, ProjectTargetNotFoundFault, ParentTargetNotFoundFault } from '../utils/httpErrors';
import { executionDriftService } from '../services/ExecutionDriftService';
import { actorCanInvokeConnectorService, taskRoleProfileService, type DefaultRoleProfileUnitWarning } from '../services/TaskRoleProfileService';
import { rolePermissionService, type WarrantCallerContext } from '../services/RolePermissionService';
import {
  taskContentConsentService,
  SERVER_WRITTEN_CONSENT_KEYS,
  CONSENT_ROLES,
  ConsentFingerprintsRequiredError,
  ContentChangedSinceViewError,
  TaskTextLockedWhileClaimedError,
  SEALED_FIELD_KEYS,
  type ConsentCaller,
  type ConsentRole,
  type SealedFieldKey,
} from '../services/TaskContentConsentService';
import {
  canReadConnectorServiceIfEnforced,
  connectorSelectabilityService,
  isPlatformAdminSession,
  resolvePrincipalRoot,
  serviceIdForPrincipal,
  type NamingRole,
} from '../services/ConnectorSelectabilityService';
import { connectorSelectabilitySettingsService } from '../services/ConnectorSelectabilitySettingsService';
import { stepUpService, stepUpRequiredError, StepUpError } from '../services/StepUpService';
import { emitWakeTrigger } from '../utils/wakeTriggerBus';
import { serviceRegistry } from '../services/ServiceRegistry';
import { isLoginSessionKind } from '../utils/administratorSession';
// tasks.ts - API endpoints for task management
import { Router, Request, Response } from 'express';
import { pollReadCache } from '../middleware/pollCache';
import { invokerAssertionService, sendInvokerAssertionError } from '../services/InvokerAssertionService';
import { knowledgeAssertionIssuer } from '../services/KnowledgeChannelContext';
import { taskManagerDB as taskManager, SubtaskStatus, DependencyValidationError, TaskNotFoundError, TaskNotArchivedError, archiveWarningForStatus, ArchiveDisposition, dependencyBlocks, CLAIM_REFUSAL_REASONS } from '../services/TaskManagerDB';
import { taskAnalyzer } from '../services/taskAnalyzer';
import {
  generateTaskPromptWithSkills,
  renderAgentsMdShape,
  ReportReferenceLookupError,
  DependencyContextLookupError,
  parseBriefInlineOptions,
} from '../utils/promptTemplate';
import { CharterLookupError } from '../services/CharterService';
import { taskReviewerService } from '../services/TaskReviewerService';
import { taskReviewControlService, type ReviewControlActor } from '../services/TaskReviewControlService';
import { taskShepherdRecoveryService, type RecoveryActor } from '../services/TaskShepherdRecoveryService';
import { taskVerifyDispatchService, type VerifyDispatchActor } from '../services/TaskVerifyDispatchService';
import { taskOrchestrationService, OrchestrationConflictError } from '../services/TaskOrchestrationService';
import { discordThreadService } from '../services/DiscordThreadService';
import { unifiedTaskTimeline, decodeCursor, type TimelineFilter } from '../services/UnifiedTaskTimeline';
import { taskHistoryService } from '../services/TaskHistoryService';
import { telemetryService, TELEMETRY_STALE_MS } from '../services/TelemetryService';
import { taskAgentWritesService, TASK_AGENT_WRITES_MAX_IDS } from '../services/TaskAgentWritesService';
import { taskSessionActivityService } from '../services/TaskSessionActivityService';
import {
  TASK_SESSION_ACTIVITY_MAX_IDS, TASK_SESSIONS_DEFAULT_LIMIT, TASK_SESSIONS_MAX_LIMIT,
} from '../services/SessionTaskLinkService';
import { telemetryReadScopeFor } from '../services/TelemetryReadScope';
import { taskSessionEvidenceService } from '../services/TaskSessionEvidenceService';
import { pool } from '../db/connection';
import { verifierStanding, VerificationModeError } from '../services/VerificationModes';
import { TELEMETRY_REASONING_EFFORTS } from '../types/TelemetryEnvelope';
import { administratorSessionOf } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';

import { feedEventService } from '../services/FeedEventService';
import { isValidTaskId, rejectInvalidTaskIdParam, isValidSubtaskId, SUBTASK_ID_ERROR, taskIdParam } from '../utils/taskIds';
import { pathUuidParam, UUID_RE } from '../middleware/validate';
import { createHash } from 'crypto';
import { resolveTaskLifecycleRole, type TaskAutomationRole } from '../utils/taskAutomationRole';
import { resolveCreateAutoStart, dodWarningForStatusChange } from '../utils/taskLifecycle';
import { isStringTooLongError, sendStringTooLongError, sendApiError } from '../utils/apiErrors';
import { isPhaseBindingViolation, PhaseLookupError } from '../services/PhaseService';
import {
  TASK_NOTE_MAX_LENGTH,
  formatAttributedTaskNoteEntry,
  normalizeTaskDueAtWrite,
  normalizeTaskFeedbackWrite,
  normalizeTaskNotesWrite,
  normalizeTaskParentIdWrite,
  sendTaskFieldRefusal,
  type DueAtResolution,
} from '../utils/taskWriteFields';
import { publicTaskBody, SERVER_WRITTEN_TASK_COLUMN_KEYS } from '../utils/taskColumnContract';
import { taskSuccessCriteriaService } from '../services/TaskSuccessCriteriaService';
import { createPgDueAtResolver } from '../utils/dueAtResolver';
import {
  assigningActExpiry, carryAssigningActExpiry, normalizeRoleGrantExpiresAtWrite, ROLE_GRANT_EXPIRY_FIELD,
  ROLE_GRANT_EXPIRY_UNLIMITED, type RoleGrantExpiryRequest,
} from '../utils/roleGrantExpiry';
import { buildBoardOwnershipFilters, parseBoardSortParams } from '../utils/boardFilters';
import {
  sendVerifierProfileMismatch, verifierChangeActorOf,
  type DefaultVerifierProfileWarning, type VerifierProfileFollowRequest,
} from '../services/VerifierProfileConnector';
import { verifierUsability, verifierUsabilityOf, verifierNotUsableWarning, type VerifierWarning, type VerifierUsability, type DefaultVerifierWarning } from '../services/VerifierUsability';
import type { CreateTaskReceipt, TaskExecutionWriteReceipt } from '../services/TaskManagerDB';
import type { CreationTransaction } from '../db/creationTransaction';
import type { ExecutionOptionWarning } from '../utils/executionOptionsPolicy';
import { readExecutionChoicesEnforced } from '../utils/executionOptionsPolicy';
import { requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import {
  isLegacyExecutionProfile,
  recordExecutionProfilePresence,
  validateConnectorProfile,
  ProfileValidationError,
} from '../utils/executionProfile';
import type { AuthRequest } from '../middleware/auth';
import type { TaskActor } from '../services/TaskHistoryService';
import { taskNotificationService, type TaskNotificationKind } from '../services/TaskNotificationService';
import { canonicalRuntimeSignalService } from '../services/CanonicalRuntimeSignalService';
import { actorFromRequest, authorizedListScope, authorizedParentTaskTarget, authorizedProjectTarget, displayActDecision, filterAuthorizedResources } from '../middleware/sharedAuthorization';
// Card 1528ae7b (V-78 B1): every whole-Task answer passes through this serialiser.
import { narrowReportAnswer, narrowTaskAnswer, narrowTaskAnswers, narrowTaskColumns, readableTaskIds } from '../middleware/taskAnswer';
import type { DisplayActDecision } from '../middleware/sharedAuthorization';
import { filterReadablePhases } from './phases';
import { authorizationService } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { AssignmentAccessError, accessVehicleService } from '../services/AccessVehicleService';
import { credentialLifecycleService } from '../services/CredentialLifecycleService';
import { principalService } from '../services/PrincipalService';
import {
  taskElementService,
  TaskElementError,
  TASK_ELEMENT_INPUT_SCHEMA,
  TASK_READ_LOCK_TIMEOUT_MS,
  TASK_READ_BUSY_MESSAGE,
  compileTaskOperatingContract,
} from '../services/TaskElementService';
import { auditActorFromRequest } from '../utils/auditActor';
import { crossRoleProfileEdit, crossRoleProfileCreate } from '../utils/roleProfileEditGuard';
import { isGuidanceStreamBody } from '../utils/taskRoleActShapes';
import { currentIngressTransport } from '../utils/auditTransportContext';
import { agentLifecycleService } from '../services/AgentLifecycleService';
import { taskAccessService } from '../services/TaskAccessService';
import { lifecyclePolicyDenialEnvelope } from '../services/LifecyclePolicyService';
import { compileTaskReportContext, parseReportContextRequest, readTaskProgressReport, ReportContextRequestError } from '../services/TaskReportContext';
import { taskReportLinkService, reviewBusyCode } from '../services/TaskReportLinkService';
import { TaskReportLinkRouteRequiredError } from '../utils/taskReportLinks';
import { sendShepherdAcknowledgeError } from '../services/ShepherdAcknowledgeService';
import { gatewayClearanceRefusedBody } from '../services/gateway/GatewaySecurity';

// Card 7d38a6e0. A Task deadline reaches this API either as an ISO-8601
// instant or as `{ local, zone }` - a wall clock exactly as a person wrote
// it plus the IANA zone to read it in. Nothing in this process converts
// either one: PostgreSQL does, against the tz database the column itself is
// stored with, and every conversion is proved by rendering the instant back
// into the frame the caller named. See utils/dueAtResolver.ts for why.
const dueAtResolver = createPgDueAtResolver(pool);

const router = Router();

// Card bc847bd0. Every `:id` on this router is a Task id, and so is
// `:depTaskId`; the authorization stage resolves a Task id PREFIX, so a prefix
// reached the handlers that read it as a uuid (500/503, and one request that
// never answered). Both are refused by name before any handler runs, as are a
// malformed `:leaseId` (task_execution_leases.id is a uuid). The route ceiling
// and the point stage run first, so their refusals are unchanged. The one
// parameter on this router that is NOT a Task id is the notification item key,
// which is why that route names it `:itemKey`.
router.param('id', taskIdParam);
router.param('depTaskId', taskIdParam);
router.param('leaseId', pathUuidParam('INVALID_LEASE_ID', 'lease'));

router.get('/:id/account-owner', async (req: Request, res: Response): Promise<void> => {
  try { res.json({ success: true, ownership: await taskAccountOwnershipService.read(req.params.id) }); }
  catch (error) {
    if (error instanceof ResourceContractError) { sendApiError(res, error.status, error.code, error.message); return; }
    const errorId = logCaughtFailure('[Tasks API] Account owner read unavailable', error);
    sendApiError(res, 503, 'ACCOUNT_OWNER_UNAVAILABLE', 'Task account owner unavailable', undefined, { errorId });
  }
});
router.put('/:id/account-owner', async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body;
    const keys = ['accountOwnerPrincipalId', 'expectedAccountOwnerPrincipalId', 'expectedUpdatedAt', 'reason'];
    // AZ-A12 clause 9(e) (R85): one optional key more, `stepUpToken`, read only
    // when the source or the target is a Group. A declared route-contract change.
    const stepUpToken = body && typeof body === 'object' && !Array.isArray(body) ? body.stepUpToken : undefined;
    const counted = keys.length + (stepUpToken === undefined ? 0 : 1);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== counted
      || keys.some(key => !Object.prototype.hasOwnProperty.call(body, key))
      || (stepUpToken !== undefined && typeof stepUpToken !== 'string')) {
      sendApiError(res, 422, 'INVALID_ACCOUNT_OWNER_CHANGE', 'Expected target account owner, previous owner, updatedAt and reason'); return;
    }
    const change = { accountOwnerPrincipalId: body.accountOwnerPrincipalId,
      expectedAccountOwnerPrincipalId: body.expectedAccountOwnerPrincipalId,
      expectedUpdatedAt: body.expectedUpdatedAt, reason: body.reason };
    res.json({ success: true, ownership: await taskAccountOwnershipService.change(req.params.id, change, requestActor(req),
      groupTransferStandingOf(req as AuthRequest, stepUpToken)) });
  } catch (error) {
    if (sendGroupTransferRefusal(res, error)) return;
    if (error instanceof ResourceContractError) { sendApiError(res, error.status, error.code, error.message); return; }
    const errorId = logCaughtFailure('[Tasks API] Account owner change unavailable', error);
    sendApiError(res, 503, 'ACCOUNT_OWNER_CHANGE_UNAVAILABLE', 'Task account owner could not be changed', undefined, { errorId });
  }
});
/**
 * PUT /api/tasks/:id/account-owner/steward — LENSES-c gate (ii) and DD-5
 * (c1-B, card b5c83682; design delta C.6). Body: the account-owner change
 * fields plus `stepUpToken`. An owner-role holder of the owning Group moves a
 * Group-owned Task to an active member (gate (ii)); the effective person owner
 * moves their Task into a Group in which they hold the owner role (DD-5).
 * Ceiling `tasks:write`, listed before the /tasks family rules (CC-8); the gate
 * in the service is the decider, never `mayTransfer()` or the Main arm. No MCP
 * tool reaches it. Every refusal is audited as a denied task.account_owner.change
 * row (C.6): the body refusal here, through the one writer, and the act's own
 * in the service.
 */
router.put('/:id/account-owner/steward', async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body;
    const keys = ['accountOwnerPrincipalId', 'expectedAccountOwnerPrincipalId', 'expectedUpdatedAt', 'reason', 'stepUpToken'];
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !keys.includes(key))
      || keys.slice(0, 4).some(key => !Object.prototype.hasOwnProperty.call(body, key))
      || (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string')) {
      const target = body && typeof body === 'object' ? (body as { accountOwnerPrincipalId?: unknown }).accountOwnerPrincipalId : undefined;
      await recordStewardTransferRefusal({
        objectType: 'task', objectId: String(req.params.id).toLowerCase(), currentOwnerId: null,
        targetOwnerId: typeof target === 'string' ? target.toLowerCase() : null,
        audit: { actor: auditActorFromRequest(req as AuthRequest), action: 'task.account_owner.change' },
      }, 'INVALID_ACCOUNT_OWNER_CHANGE');
      sendApiError(res, 422, 'INVALID_ACCOUNT_OWNER_CHANGE', 'Expected target account owner, previous owner, updatedAt, reason and stepUpToken'); return;
    }
    const authReq = req as AuthRequest;
    const change = { accountOwnerPrincipalId: body.accountOwnerPrincipalId,
      expectedAccountOwnerPrincipalId: body.expectedAccountOwnerPrincipalId,
      expectedUpdatedAt: body.expectedUpdatedAt, reason: body.reason };
    res.json({ success: true, ownership: await taskAccountOwnershipService.changeAsGroupOwner(req.params.id, change, requestActor(req), {
      authMethod: authReq.authMethod ?? 'unknown', principalId: authReq.principal?.id ?? null,
      chainLength: authReq.delegationLinks?.length ?? 0, scopes: authReq.scopes ?? null,
    }, typeof body.stepUpToken === 'string' ? body.stepUpToken : '') });
  } catch (error) {
    if (sendGroupTransferRefusal(res, error)) return;
    if (error instanceof ResourceContractError) { sendApiError(res, error.status, error.code, error.message); return; }
    const errorId = logCaughtFailure('[Tasks API] Steward account owner change unavailable', error);
    sendApiError(res, 503, 'ACCOUNT_OWNER_CHANGE_UNAVAILABLE', 'Task account owner could not be changed', undefined, { errorId });
  }
});


// Valid subtask statuses for validation (6-state lifecycle)
const VALID_SUBTASK_STATUSES: SubtaskStatus[] = ['empty', 'in-progress', 'review', 'stuck', 'skipped', 'completed'];
// Statuses agents can set (subtask-level)
// Task-level statuses agents can set (orchestrator controls completed/todo/ideas/archived)

// Sponsor provenance is creation-time server evidence, never caller authority.
const SERVER_WRITTEN_TASK_ROLE_FIELDS = new Set([
  'sponsorPrincipalId',
  'sponsor_principal_id',
  'ownerPrincipalId',
  'claimantPrincipalId',
  'shepherdPrincipalId',
  'verifierPrincipalId',
  'owner_principal_id',
  'claimant_principal_id',
  'shepherd_principal_id',
  'verifier_principal_id',
]);
// Card 7c77fcf3: the INTERNAL keys of the execution assignment. The assignment
// field of record and its descriptor pin are written on a request path by ONE
// function, resolveExecutionProfileWrite, which derives both from an
// executionProfile it validated against the Connector's pinned descriptor
// after the services:invoke gate. A body carrying either key would reach the
// Task write without that gate, without descriptor validation and without the
// Warrant rules, so neither is ever a request field: a Task READ reports them,
// and the executionProfile is how a caller sets them.
const SERVER_WRITTEN_TASK_EXECUTION_FIELDS = new Set([
  'executionServiceId',
  'executionDescriptorVersion',
]);
const PRINCIPAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** RH-P3.AZ-S7: any UUID version — warrants.id is gen_random_uuid (v4),
 * but the id is opaque to this surface and the DB is the authority. */
const WARRANT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One refusal for every server-written Task field a generic create or edit
// body may not carry: the role identifiers, the internal execution keys and,
// since card c3880767, every key that names a server-written column of
// `tasks` (utils/taskColumnContract.ts classifies every column).
//
// Card 41e24358 (owner answer Q2 (b), check F6): the CREATE alone may carry
// `verifierPrincipalId`, and only that spelling of it; TaskManagerDB.createTask
// admits it only when it equals a Project or Phase default of the target
// Project and passes the usable predicate (422 VERIFIER_NOT_ALLOWED otherwise).
// Every other role field stays refused on create, and the generic PATCH keeps
// refusing `verifierPrincipalId` too.
// Section 6.8 (E462 S4b): `verificationNone` is create-only too; an existing
// Task sets or clears it on PATCH /tasks/:id/roles.
const CREATE_ONLY_TASK_ROLE_FIELDS: ReadonlySet<string> = new Set(['verifierPrincipalId', 'verificationNone', 'shepherdPrincipalId', 'accountOwnerPrincipalId', 'intendedAssigneePrincipalId', 'maxRunRetries']);
function rejectCallerWrittenTaskRoles(req: Request, res: Response, options: { create?: boolean } = {}): boolean {
  const supplied = Object.keys((req.body ?? {}) as Record<string, unknown>)
    .filter((field) => !(options.create && CREATE_ONLY_TASK_ROLE_FIELDS.has(field)))
    .find((field) => SERVER_WRITTEN_TASK_ROLE_FIELDS.has(field) || SERVER_WRITTEN_TASK_EXECUTION_FIELDS.has(field)
      || SERVER_WRITTEN_TASK_COLUMN_KEYS.has(field) || SERVER_WRITTEN_CONSENT_KEYS.has(field));
  if (!supplied) return false;
  sendApiError(
    res,
    400,
    'SERVER_WRITTEN_FIELD',
    `Field '${supplied}' is server-written and cannot be supplied by a caller`,
    undefined,
    { field: supplied },
  );
  return true;
}

/**
 * Card 41e24358 (design ba22fd01 Part 5; E284): a card that reaches Review
 * without a usable Verifier is WARNED about, never refused. Evaluated after
 * the move committed; any failure of the evaluation itself yields no warning
 * rather than an error, so the move's answer can never depend on it. Each
 * warning is audited `task.review.verifier_warning` with the failed arm.
 */
async function reviewVerifierWarnings(req: Request, taskId: string): Promise<VerifierWarning[]> {
  try {
    const result = await verifierUsability(pool, taskId);
    if (!result || result.usable) return [];
    const warning = verifierNotUsableWarning(result);
    await auditService.record({
      action: 'task.review.verifier_warning', actor: auditActorFromRequest(req as AuthRequest),
      resourceType: 'task', resourceId: taskId,
      metadata: { code: warning.code, failedArm: warning.failedArm, verifierPrincipalId: warning.verifierPrincipalId },
    }).catch(() => undefined);
    return [warning];
  } catch (error) {
    logCaughtWarning('[Tasks API] Verifier usability could not be evaluated for a Review warning', error);
    return [];
  }
}

/** The predicate for the Task read (the dashboard's Review banner); null when it cannot be read. */
async function readVerifierUsability(taskId: string): Promise<VerifierUsability | null> {
  try {
    return await verifierUsability(pool, taskId);
  } catch (error) {
    logCaughtWarning('[Tasks API] Verifier usability could not be evaluated for a Task read', error);
    return null;
  }
}

function getRequestAutomationRole(req: Request): TaskAutomationRole {
  const authReq = req as AuthRequest;
  if (authReq.authMethod === 'gateway_obo') return 'agent';
  return resolveTaskLifecycleRole({
    handle: authReq.userId || '',
    principalRole: authReq.principal?.role ?? null,
    sessionRole: authReq.sessionRole ?? null,
    mainAccountRole: authReq.mainAccountRole ?? null,
  }) as TaskAutomationRole;
}

/** Request actor for history/timeline attribution (spec b48bb799 §2.5). */
function sendContentConsentFault(res: Response, err: unknown): boolean {
  if (err instanceof ContentChangedSinceViewError) {
    res.status(err.status).json({
      success: false,
      error: 'Conflict',
      code: err.code,
      message: err.message,
      changedFields: err.changedFields,
      currentFields: err.currentFields,
      currentDigest: err.currentDigest,
      details: {
        changedFields: err.changedFields,
        currentFields: err.currentFields,
        currentDigest: err.currentDigest,
      },
    });
    return true;
  }
  if (err instanceof ConsentFingerprintsRequiredError) {
    sendApiError(res, err.status, err.code, err.message);
    return true;
  }
  if (err instanceof TaskTextLockedWhileClaimedError) {
    res.status(err.status).json(requestFaultBody(err));
    return true;
  }
  return false;
}

export function consentCallerOf(req: Request): ConsentCaller {
  const authReq = req as AuthRequest;
  return {
    principalId: authReq.principal?.id ?? null,
    handle: authReq.userId ?? null,
    authMethod: authReq.authMethod ?? 'unknown',
    principalRole: authReq.principal?.role ?? null,
    sessionRole: authReq.sessionRole ?? null,
    principalKind: authReq.principal?.kind ?? null,
    principalStatus: authReq.principal?.status ?? null,
    parentPrincipalId: authReq.principal?.parentPrincipalId ?? null,
    legacyIdentity: authReq.principal?.legacyIdentity === true,
    scopes: authReq.scopes ?? null,
    delegationLinks: authReq.delegationLinks ?? null,
    authorization: actorFromRequest(authReq),
  };
}

export function requestActor(req: Request): TaskActor {
  const authReq = req as AuthRequest;
  return {
    principalId: authReq.principal?.id ?? null,
    handle: authReq.userId || 'user',
    role: getRequestAutomationRole(req),
    authMethod: authReq.authMethod,
    credentialId: authReq.credentialId ?? null,
    sessionId: authReq.sessionId ?? null,
    // RH-P3.AZ-S7: the ASSIGNER's authorization identity, so the coupling
    // at the TaskManagerDB choke point can cap every materialization ⊆ the
    // assigner's own effective authority (ruling 7440b579 R3).
    authorization: actorFromRequest(authReq),
    isAutomationConnector: authReq.isAutomationConnector === true,
    acknowledgeShepherd: authReq.acknowledgeShepherd === true,
    consentCaller: consentCallerOf(req),
  };
}

async function ensureCallerAutomationMark(req: AuthRequest): Promise<boolean> {
  if (req.isAutomationConnector !== undefined) return req.isAutomationConnector;
  if (req.principal?.kind === 'service' && !req.principal.legacyIdentity && req.principal.id) {
    req.isAutomationConnector = await serviceRegistry.isPrincipalAutomationMarked(req.principal.id, pool);
  } else {
    req.isAutomationConnector = false;
  }
  return req.isAutomationConnector;
}

/**
 * Card a5ff4546 (owner ruling E766): the caller-scoped display decision for the
 * two Dependency writes on this Task, read by the dashboard's Relations panel.
 * `add` is POST /tasks/{id}/dependencies (the point stage asks Task `write`);
 * `remove` is DELETE /tasks/{id}/dependencies/{dependsOnTaskId} (the point
 * stage asks Task `admin`, which the account-control arm also admits). Both
 * stages read the SOURCE Task only, so the removal is asked with the nil UUID
 * standing in for the dependency id. Never a grant: each write repeats every
 * check, plus the handler's own (a readable target, cycle, self, duplicate).
 */
export const DEPENDENCY_ACCESS_PROBE_ID = '00000000-0000-0000-0000-000000000000';
export async function taskDependencyAccess(req: AuthRequest, taskId: string): Promise<{ add: DisplayActDecision; remove: DisplayActDecision }> {
  const base = `/tasks/${encodeURIComponent(taskId)}/dependencies`;
  const [add, remove] = await Promise.all([
    displayActDecision(req, 'POST', base, { dependsOn: DEPENDENCY_ACCESS_PROBE_ID }),
    displayActDecision(req, 'DELETE', `${base}/${DEPENDENCY_ACCESS_PROBE_ID}`),
  ]);
  return { add, remove };
}

/**
 * Card f3322b25 (E767, design section 2.7): the `reportLinkAccess` display
 * hint must equal what the door then does. The door's routes first pass the
 * shared middleware stages (scope ceiling, the AZ-A10 11c verifier-Agent act
 * cap, the point stage; Connector holds are intentionally not read on GET per
 * displayActDecision's contract and are still enforced at write time with 423
 * USAGE_HOLD), so the hint asks the same stages for both door routes before
 * the handler's own standing; a request those stages refuse is shown no control.
 */
async function reportLinkAccessHint(req: AuthRequest, taskId: string): Promise<{ link: boolean; unlink: Record<string, boolean> }> {
  const base = `/tasks/${encodeURIComponent(taskId)}/report-links`;
  const [linkStage, unlinkStage, access] = await Promise.all([
    displayActDecision(req, 'POST', base, { reportId: DEPENDENCY_ACCESS_PROBE_ID }),
    displayActDecision(req, 'POST', `${base}/${DEPENDENCY_ACCESS_PROBE_ID}/unlink`, { reason: 'display hint' }),
    taskReportLinkService.access(taskId, taskElementActor(req)),
  ]);
  return {
    link: linkStage.allowed && access.link,
    unlink: Object.fromEntries(Object.entries(access.unlink).map(([reportId, allowed]) => [reportId, unlinkStage.allowed && allowed])),
  };
}

/**
 * Card b3d8b1d5 (RELAYHAL-13): may THIS caller change the Task's Shepherd,
 * or set its Verifier, on PATCH /tasks/{id}/roles? The dashboard read this
 * from a client-side guess (creator, assignee, operator role) that admitted
 * people the door refuses. The hint asks the door's own checks, in its order:
 * the shared stages through displayActDecision (scope ceiling, the point
 * stage's `shepherd` action, the Shepherd-only Verifier rule), then the
 * handler's standing checks: an Automation Connector never changes either
 * role, and a Shepherd change (or a Verifier clear) also needs Account Owner,
 * Project Owner or administrator standing (hasTaskOwnerOrAdminStanding).
 * `shepherd` therefore also answers whether the Verifier may be CLEARED.
 * Not a grant: the write repeats every check, plus the checks on the named
 * Principal (active, not an Agent or Group, Connector selectability) and, over
 * MCP, the Project/Phase default Verifier rule. Any failure denies.
 */
const ROLE_EDIT_SHEPHERD_DESCRIPTION = 'Changing Task Shepherd or clearing Verifier';
export async function taskRoleEditAccess(req: AuthRequest, taskId: string): Promise<{
  implementer: DisplayActDecision;
  shepherd: DisplayActDecision;
  verifier: DisplayActDecision;
}> {
  const deny = (reason: string): DisplayActDecision => ({ allowed: false, reason });
  const path = `/tasks/${encodeURIComponent(taskId)}/roles`;
  try {
    const [implementerStage, shepherdStage, verifierStage, automation] = await Promise.all([
      displayActDecision(req, 'PATCH', path, { implementerPrincipalId: DEPENDENCY_ACCESS_PROBE_ID }),
      displayActDecision(req, 'PATCH', path, { shepherdPrincipalId: DEPENDENCY_ACCESS_PROBE_ID }),
      displayActDecision(req, 'PATCH', path, { verifierPrincipalId: DEPENDENCY_ACCESS_PROBE_ID }),
      ensureCallerAutomationMark(req),
    ]);
    let implementer = implementerStage;
    if (implementer.allowed) {
      const stateRes = await pool.query(
        `SELECT t.status, t.owner_principal_id::text AS owner_principal_id,
                EXISTS (SELECT 1 FROM task_execution_leases l WHERE l.task_id = t.id AND l.status = 'active') AS has_active_lease
           FROM tasks t WHERE t.id = $1::uuid`,
        [taskId],
      );
      const state = stateRes.rows[0];
      if (state) {
        if (['completed', 'archived'].includes(String(state.status))) {
          implementer = deny('TASK_TERMINAL');
        } else if (state.owner_principal_id) {
          implementer = deny('ACTIVE_CLAIM_CONFLICT');
        } else if (state.has_active_lease) {
          implementer = deny('ACTIVE_LEASE_CONFLICT');
        }
      }
    }
    if (automation) {
      return {
        implementer,
        shepherd: deny('OWNER_OR_ADMIN_REQUIRED'),
        verifier: deny('OWNER_OR_ADMIN_REQUIRED'),
      };
    }
    const shepherd = !shepherdStage.allowed ? shepherdStage
      : await hasTaskOwnerOrAdminStanding(req, taskId, ROLE_EDIT_SHEPHERD_DESCRIPTION) ? shepherdStage
        : deny('OWNER_OR_ADMIN_REQUIRED');
    return { implementer, shepherd, verifier: verifierStage };
  } catch {
    return {
      implementer: deny('AUTHORIZATION_UNAVAILABLE'),
      shepherd: deny('AUTHORIZATION_UNAVAILABLE'),
      verifier: deny('AUTHORIZATION_UNAVAILABLE'),
    };
  }
}

function taskElementActor(req: Request) {
  const authReq = req as AuthRequest;
  if (!authReq.principal) {
    throw new TaskElementError(400, 'PRINCIPAL_REQUIRED', 'This Task operation requires a resolved principal identity');
  }
  return {
    credentialId: (req as AuthRequest).credentialId ?? null,
    principalId: authReq.principal.id,
    sessionId: authReq.sessionId,
    requestAuthMethod: authReq.authMethod,
    handle: authReq.principal.handle,
    root: scopesSatisfy(authReq.scopes ?? null, 'root'),
    // RH-P3.AZ-S7 (review bedc25f3 B2): a link edit on an assigned Task
    // recomputes its access, and R3/R8 cap that at the LINKER's own
    // authority. Without this the recompute ran uncapped.
    authorization: actorFromRequest(authReq),
    acknowledgeShepherd: authReq.acknowledgeShepherd === true,
  };
}

function sendReviewEvidenceBusy(res: Response, error: unknown): boolean {
  if (error instanceof AssignmentAccessError && error.code === 'ASSIGNMENT_REFERENCE_BUSY') {
    sendApiError(res, error.status, error.code, error.message); return true;
  }
  if (error && typeof error === 'object' && 'code' in error && error.code === 'PZ001') {
    sendApiError(res, 409, 'TASK_REVIEW_EVIDENCE_BUSY', 'Task review evidence is busy; retry the write');
    return true;
  }
  return false;
}

function sendTaskElementError(res: Response, error: unknown): void {
  if (typeof sendShepherdAcknowledgeError === 'function' && sendShepherdAcknowledgeError(res, error)) return;
  if (sendReviewEvidenceBusy(res, error)) return;
  if (error && typeof error === 'object' && 'code' in error && error.code === 'PZ001') {
    sendApiError(res, 409, 'FLAT_REVIEW_EVIDENCE_BUSY', 'A flat Task review is using this Report; retry the Task element write');
    return;
  }
  if (error instanceof TaskElementError) {
    sendApiError(res, error.status, error.code, error.message, undefined, error.field ? { field: error.field } : undefined);
    return;
  }
  if (error instanceof AssignmentAccessError) {
    sendApiError(res, error.status, error.code, error.message, undefined, error.field ? { field: error.field } : undefined);
    return;
  }
  const errorId = logCaughtFailure('[Tasks API] Task element operation failed:', error);
  sendApiError(res, 500, 'TASK_ELEMENT_FAILURE', 'Task element operation failed', undefined, { errorId });
}

/**
 * Card f3322b25 (E767, design section 2.7): the Report link door's answers.
 * Both review-time locks raise PZ001; their message says which one, so each
 * busy code is named (135 on task_references, 134 on reports.task_ids).
 */
function sendReportLinkError(res: Response, error: unknown): void {
  const busy = reviewBusyCode(error);
  if (busy === 'FLAT_REVIEW_EVIDENCE_BUSY') {
    sendApiError(res, 409, busy, 'A flat Task review is using this Report; retry the link write'); return;
  }
  if (busy === 'TASK_REVIEW_EVIDENCE_BUSY') {
    sendApiError(res, 409, busy, 'Task review evidence is busy; retry the link write'); return;
  }
  sendTaskElementError(res, error);
}

/** A report entry added to or removed from the legacy `links` field (design section 2.6, W3/W5). */
function sendTaskReportLinkRouteRequired(res: Response, error: unknown): boolean {
  if (!(error instanceof TaskReportLinkRouteRequiredError)) return false;
  sendApiError(res, error.status, error.code, error.message, undefined, { field: 'links' });
  return true;
}

function sendLifecyclePolicyError(res: Response, error: unknown): boolean {
  const policy = lifecyclePolicyDenialEnvelope(error);
  if (!policy) return false;
  sendApiError(res, policy.status, policy.code, policy.message, undefined, policy.details);
  return true;
}

function markLegacySubtaskIndexRoute(res: Response): void {
  res.setHeader('Deprecation', 'true');
  res.setHeader('Warning', '299 RelayHall "Positional Subtask addressing is deprecated; use the stable-id route"');
}

const SUBTASK_VERDICT_PARENT_STATUSES = new Set(['review', 'in-progress']);

function optionalSubtaskSkipNote(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  const raw = typeof record.note === 'string'
    ? record.note
    : (typeof record.reason === 'string' ? record.reason : undefined);
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

async function rejectNonReviewerAction(req: Request, res: Response, action: string): Promise<boolean> {
  const actor = actorFromRequest(req as AuthRequest);
  const task = await taskManager.getTask(req.params.id);
  const role = getRequestAutomationRole(req);
  // Section 6.8 (E462 S4b): the exact Verifier or a `verifier-agent` of it;
  // the `verify` predicate below applies the chain guard to both. A `none`
  // Task is never judged by the legacy unassigned arm (VM-N4).
  const assignedVerifier = Boolean(task && await verifierStanding(pool, { id: task.id, verifier_principal_id: task.verifierPrincipalId ?? null }, actor.principalId));
  const legacyUnassignedVerifier = !task?.verifierPrincipalId && task?.verificationNone !== true && (role === 'qa' || role === 'reviewer');
  // E1113 Cond 4: any actor (human or non-human) who moved the Task into 'review' for the current round is blocked from judging it.
  const currentRoundMover = task && actor.principalId ? await pool.query(
    `SELECT 1 FROM tasks t_cur WHERE t_cur.id = $1::uuid AND t_cur.status = 'review' AND (
       EXISTS (
         SELECT 1 FROM (
           SELECT e.author_principal_id FROM task_stream_entries e
            WHERE e.task_id = t_cur.id AND e.event_type = 'task.transitioned'
              AND e.provenance = 'system' AND e.server_written = TRUE AND e.metadata->>'to' = 'review'
            ORDER BY e.stream_offset DESC LIMIT 1
         ) mv WHERE mv.author_principal_id = $2::uuid
       ) OR EXISTS (
         SELECT 1 FROM (
           SELECT fe.actor_principal_id FROM feed_events fe
            WHERE fe.object_type = 'task' AND fe.object_id = t_cur.id
              AND fe.name IN ('task.created', 'task.updated') AND fe.payload->>'status' = 'review'
            ORDER BY fe.cursor DESC LIMIT 1
         ) fev WHERE fev.actor_principal_id = $2::uuid
       )
     ) LIMIT 1`,
    [task.id, actor.principalId],
  ) : { rows: [] };
  // E1469 (D-73): when judging a slice subtask (including on an in-progress epic),
  // also block the actor who submitted that subtask into review for the current round.
  const idxParam = req.params.index !== undefined ? parseInt(req.params.index, 10) : NaN;
  const targetSubtaskId = typeof req.params.subtaskId === 'string' && isValidSubtaskId(req.params.subtaskId)
    ? req.params.subtaskId
    : (Number.isInteger(idxParam) && idxParam >= 0 && task?.subtasks?.[idxParam]?.id ? String(task.subtasks[idxParam].id) : undefined);
  const subtaskRoundMover = task && actor.principalId && targetSubtaskId ? await pool.query(
    `SELECT 1 FROM (
       SELECT fe.actor_principal_id
         FROM feed_events fe
        WHERE fe.object_type = 'task' AND fe.object_id = $1::uuid
          AND fe.name = 'subtask.review_requested' AND fe.payload->>'subtaskId' = $3
        ORDER BY fe.cursor DESC LIMIT 1
     ) srm WHERE srm.actor_principal_id = $2::uuid`,
    [task.id, actor.principalId, targetSubtaskId],
  ) : { rows: [] };
  const isMover = currentRoundMover.rows.length > 0 || subtaskRoundMover.rows.length > 0;
  // A generic admin/Grant verify allowance does not make its holder an
  // independent Verifier. Keep identity separation as well as the predicate.
  if (task && actor.principalId && task.ownerPrincipalId !== actor.principalId && !isMover
    && (assignedVerifier || legacyUnassignedVerifier)
    && (await authorizationRepository.authorizePoint(actor, 'task', task.id, 'verify')).allowed) return false;
  res.status(403).json({ success: false, error: `Only an independent Verifier identity can ${action}.` });
  return true;
}

async function rejectNonSkipActor(req: Request, res: Response): Promise<boolean> {
  const role = getRequestAutomationRole(req);
  if (role !== 'agent') return false;
  const actor = actorFromRequest(req as AuthRequest);
  const task = await taskManager.getTask(req.params.id);
  const assignedVerifier = Boolean(task && await verifierStanding(pool, { id: task.id, verifier_principal_id: task.verifierPrincipalId ?? null }, actor.principalId));
  if (task && actor.principalId && task.ownerPrincipalId !== actor.principalId && assignedVerifier
    && (await authorizationRepository.authorizePoint(actor, 'task', task.id, 'verify')).allowed) {
    return false;
  }
  res.status(403).json({
    success: false,
    error: 'Implementation agents cannot skip subtasks. Hand off to an independent Verifier worker or orchestrator.',
  });
  return true;
}

function rejectImplementationAgentOrchestratorAction(req: Request, res: Response, action: string): boolean {
  const role = getRequestAutomationRole(req);
  if (role === 'agent') {
    res.status(403).json({
      success: false,
      error: `Implementation agents cannot ${action}. Hand off to an independent Verifier worker or orchestrator.`
    });
    return true;
  }
  return false;
}

/**
 * Phase membership on a Task write (RH-P2.4). The value is a Phase UUID or
 * null (unphase); anything else is refused here rather than reaching the
 * database as a cast error.
 *
 * Whether the Phase belongs to the Task's Project is NOT decided here — that
 * is a database fact (the composite FK tasks_phase_project_fk plus the
 * tasks_phase_requires_project CHECK). The write is refused and translated
 * by `sendPhaseBindingRefusal` below; it is never silently repaired, because
 * quietly unphasing or re-projecting someone's Task is a data change nobody
 * asked for.
 */
export class PhaseFieldError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'PhaseFieldError';
  }
}

const PHASE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizePhaseIdWrite(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !PHASE_UUID_PATTERN.test(value)) {
    throw new PhaseFieldError(
      'INVALID_PHASE_ID',
      'phaseId must be a Phase UUID, or null to leave the task unphased (the project backlog)',
    );
  }
  return value;
}

/** Translate the two Phase-binding constraint violations into typed 4xx. */
export function sendPhaseBindingRefusal(res: Response, e: unknown): boolean {
  if (e instanceof PhaseFieldError) {
    sendApiError(res, 400, e.code, e.message, undefined, { field: 'phaseId' });
    return true;
  }
  if (isPhaseBindingViolation(e)) {
    sendApiError(
      res,
      409,
      'PHASE_PROJECT_MISMATCH',
      "the phase does not belong to this task's project — set both together, or clear the phase in the same request",
      undefined,
      { field: 'phaseId' },
    );
    return true;
  }
  return false;
}

/**
 * Connector-first execution profiles (RH-P2.2; vocabulary D-15, strategy
 * §2.1, RH-DESIGN.5 R5, design 2e51b732). The legacy
 * mode/harness/accessProfile/requiredCapabilities/allowOverrideAtSpawn
 * shape RETIRED with D-15: the write path refuses it by name; STORED legacy
 * blobs are held, reported and never dropped (they surface as
 * legacyExecutionProfile on reads, and the orchestration-lease harness
 * binding keeps reading them until the RH-P3.1 pickup protocol).
 *
 * §2.1 authority: setting or changing a profile that TARGETS a service
 * requires `services:invoke` (or root) on top of the route's tasks:write —
 * choosing a connector workflow IS choosing what executes, so bare
 * task-write must never be enough. Every identity path carries explicit
 * scopes; a missing set fails closed. "Assignment authority over S" gains storage with the RH-P2.3
 * grants schema and widens this check through the RH-P2.5 predicate.
 */
function redactConcealedRoleProfileWarrants<T extends { roleProfiles?: Record<string, any>; rolePermissions?: Record<string, any> }>(
  task: T,
): T {
  const rp = task.roleProfiles;
  const perms = task.rolePermissions;
  if (!rp || typeof rp !== 'object') return task;
  let changed = false;
  const nextRp: Record<string, any> = { ...rp };
  for (const r of ['implementer', 'shepherd', 'verifier'] as const) {
    const entry = nextRp[r];
    if (entry && typeof entry === 'object' && entry.warrantId) {
      const visible = Boolean(perms?.[r]?.warrant?.id);
      if (!visible) {
        nextRp[r] = { ...entry, warrantId: null };
        changed = true;
      }
    }
  }
  return changed ? { ...task, roleProfiles: nextRp } : task;
}

async function hasTaskOwnerOrAdminStanding(req: AuthRequest, taskId: string, description: string): Promise<boolean> {
  const actor = requestActor(req);
  const isAccCtrl = await (async () => {
    const c = await pool.connect();
    try { return await taskAccountControl(c, taskId, actor); }
    finally { c.release(); }
  })();
  const isRootOrAdmin = Boolean(req.scopes?.includes('root')) || administratorSessionOf({
    authMethod: req.authMethod,
    handle: req.userId,
    principalRole: req.principal?.role ?? null,
    sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, {
    description,
    requiresSession: 'OWNER_OR_ADMIN_REQUIRED',
    requiresAdministrator: 'OWNER_OR_ADMIN_REQUIRED',
  }).ok;
  if (isAccCtrl || isRootOrAdmin) return true;
  if (req.principal?.id) {
    const proj = await pool.query(
      `SELECT p.id::text AS project_id, p.owner_principal_id::text AS project_owner_id
         FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
      [taskId],
    );
    const projectId = proj.rows[0]?.project_id ? String(proj.rows[0].project_id) : null;
    if (proj.rows[0]?.project_owner_id && String(proj.rows[0].project_owner_id) === req.principal.id) {
      return true;
    }
    if (projectId) {
      const c = await pool.connect();
      try {
        return await objectRoleService.hasDelegatedAdminInTx(c, {
          principalId: req.principal.id,
          authMethod: req.authMethod,
          sessionId: req.sessionId ?? null,
          sessionRole: req.sessionRole ?? null,
          scopes: req.scopes ?? null,
          handle: req.userId ?? req.principal.handle ?? 'unknown',
        }, 'project', projectId);
      } finally {
        c.release();
      }
    }
  }
  return false;
}

function warrantCallerFromRequest(req: AuthRequest): WarrantCallerContext {
  return {
    principalId: req.principal?.id ?? null,
    principalKind: req.principal?.kind ?? null,
    legacyIdentity: Boolean(req.principal?.legacyIdentity),
    authMethod: req.authMethod ?? null,
    isRoot: Boolean(req.scopes?.includes('root')),
  };
}

async function attachTaskSelectability<T extends { id?: string; ownerPrincipalId?: string | null; accountOwnerPrincipalId?: string | null; roleProfiles?: Record<string, any> }>(
  req: AuthRequest,
  task: T | null | undefined,
): Promise<T | null | undefined> {
  if (!task || !task.id) return task;
  const actor = req.authorizationActor ?? actorFromRequest(req);
  const callerRoot = actor.principalId ? await resolvePrincipalRoot(pool, actor.principalId) : null;
  const effOwnerId = task.accountOwnerPrincipalId ?? task.ownerPrincipalId ?? null;
  const isOwner = Boolean(callerRoot && effOwnerId && callerRoot.rootId === String(effOwnerId).toLowerCase());
  const isAdmin = isPlatformAdminSession({
    actor,
    authMethod: req.authMethod,
    scopes: req.scopes,
    sessionRole: req.sessionRole,
  });
  const consentCaller = consentCallerOf(req);
  const warrantCaller = warrantCallerFromRequest(req);
  const [sel, textLock, contentHold, effectiveRoles, rolePermissions, drift] = await Promise.all([
    connectorSelectabilityService.readTaskRoleNamings(pool, task.id, actor, isOwner || isAdmin),
    taskContentConsentService.readTaskTextLockForViewer(pool, task.id, consentCaller),
    taskContentConsentService.readTaskContentHoldForViewer(pool, task.id, consentCaller),
    taskRoleProfileService.computeTaskEffectiveRoles(task.id, pool),
    rolePermissionService.resolveForTask(pool, task.id, warrantCaller),
    // Card e8abb985 OL-2 (design §4.2): per role, concealed per reader (C2).
    executionDriftService.readTaskNeedsAdjustment(pool, task.id, actor),
  ]);
  return redactConcealedRoleProfileWarrants({
    ...task,
    roleNamings: sel.roleNamings,
    rolePermissions,
    pendingApprovals: sel.pendingApprovals,
    invalidRoles: sel.invalidRoles,
    selectionInvalid: sel.invalidRoles.length > 0,
    ...(sel.wouldBeRefusedHints.length > 0 ? { wouldBeRefusedHints: sel.wouldBeRefusedHints } : {}),
    textLock,
    contentHold,
    effectiveRoles,
    executionNeedsAdjustment: drift.executionNeedsAdjustment,
    ...(Object.keys(drift.roles).length > 0 ? { needsAdjustment: drift.roles } : {}),
  });
}

function sealedFieldsForUpdates(updates: Record<string, unknown>): SealedFieldKey[] {
  const fields: SealedFieldKey[] = [];
  if (updates.title !== undefined) fields.push('title');
  if (updates.description !== undefined) fields.push('description');
  if (updates.notes !== undefined || updates.feedback !== undefined || updates.archiveReason !== undefined) fields.push('notes');
  if (updates.subtasks !== undefined) fields.push('subtasks');
  if (updates.definitionOfDone !== undefined) fields.push('definitionOfDone');
  if (updates.constraints !== undefined) fields.push('constraints');
  if (updates.links !== undefined) fields.push('links');
  if (updates.tags !== undefined) fields.push('tags');
  const rp = updates.roleProfiles && typeof updates.roleProfiles === 'object' && !Array.isArray(updates.roleProfiles)
    ? (updates.roleProfiles as Record<string, any>)
    : null;
  if (updates.personalityId !== undefined || (rp?.implementer && rp.implementer.personalityId !== undefined && rp.implementer.personalityId !== null)) {
    fields.push('personality');
  }
  if (updates.project !== undefined) fields.push('projectId');
  if (updates.phaseId !== undefined) fields.push('phaseId');
  return fields;
}

function requestFaultDetails(err: RequestFaultError): Record<string, unknown> | undefined {
  if (!('details' in err)) return undefined;
  const details = (err as RequestFaultError & { details?: unknown }).details;
  return details && typeof details === 'object' ? (details as Record<string, unknown>) : undefined;
}

function requestFaultBody(err: RequestFaultError): Record<string, unknown> {
  const details = requestFaultDetails(err);
  return {
    success: false,
    code: err.code,
    error: err.message,
    ...(details !== undefined ? { details } : {}),
  };
}

async function fileTaskConnectorProposal(
  req: AuthRequest,
  input: {
    targetId: string;
    role: NamingRole;
    serviceId: string;
    beforeServiceId?: string | null;
    profileTarget?: boolean;
    profile?: Record<string, unknown> | null;
    requestingCredentialId: string | null;
  },
): Promise<string> {
  if (!req.principal?.id) {
    throw new RequestFaultError(403, 'PRINCIPAL_REQUIRED', 'Proposing an on_approval Connector requires an authenticated principal');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const approvalId = await connectorSelectabilityService.fileSelectionProposalInTx(client, {
      targetType: 'task',
      targetId: input.targetId,
      role: input.role,
      serviceId: input.serviceId,
      beforeServiceId: input.beforeServiceId ?? null,
      profileTarget: input.profileTarget,
      profile: input.profile ?? null,
      requesterPrincipalId: req.principal.id,
      requestingCredentialId: input.requestingCredentialId,
      authMethod: req.authMethod ?? null,
      sessionId: req.sessionId ?? null,
      actor: auditActorFromRequest(req),
    });
    await client.query('COMMIT');
    return approvalId;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function resolveExecutionProfileWrite(payload: any, req: Request): Promise<any> {
  if (payload.executionMode !== undefined) {
    throw new ProfileValidationError(
      400,
      'FIELD_RETIRED',
      "executionMode retired with the connector-first execution profile (vocabulary D-15): send executionProfile { serviceId, descriptorVersion, options } or omit it for a basic (model/thinking) task",
      'executionMode',
    );
  }
  mapImplementerRoleProfile(payload);
  // RH-P3.AZ-S7 (ruling 7440b579 R2(a)): the Warrant a caller chooses as
  // the assignment's access vehicle. Warrants are the DEFAULT vehicle;
  // omitting it takes the R2(b) auto-grant fallback, never zero access.
  // The word is ratified vocabulary (A17.5) and this is the existing
  // assignment write, so no noun and no scope string is minted.
  if (payload.executionWarrantId !== undefined && payload.executionWarrantId !== null) {
    if (typeof payload.executionWarrantId !== 'string' || !WARRANT_UUID.test(payload.executionWarrantId)) {
      throw new ProfileValidationError(422, 'INVALID_WARRANT_ID',
        'executionWarrantId must be a Warrant UUID, or null to take the auto-grant fallback',
        'executionWarrantId');
    }
    if (payload.executionProfile === undefined || payload.executionProfile === null) {
      throw new ProfileValidationError(422, 'WARRANT_WITHOUT_ASSIGNMENT',
        'executionWarrantId names the Warrant carrying the access for an execution assignment — send it with the executionProfile that makes the assignment',
        'executionWarrantId');
    }
  }
  // AZ-A10 clause 6 (RATIFIED 2026-10-10; E43 Q4; E62): the assigning act may
  // date the grant rows it writes — any earlier or later date, or
  // 'unlimited'. It is a property OF the assigning act, so it travels with
  // the executionProfile that performs one, exactly as executionWarrantId
  // does; on its own it would be a re-dating surface no ratified text names.
  // The normalized value is attached below, after the act's own gate
  // (services:invoke) has run, under a key no request body can carry
  // (carryAssigningActExpiry): nothing downstream reads a body field as the
  // date, whatever it is called.
  const roleGrantExpiresAt = payload[ROLE_GRANT_EXPIRY_FIELD];
  delete payload[ROLE_GRANT_EXPIRY_FIELD];
  if (roleGrantExpiresAt !== undefined) {
    if (payload.executionProfile === undefined || payload.executionProfile === null) {
      throw new ProfileValidationError(422, 'ROLE_GRANT_EXPIRY_WITHOUT_ASSIGNMENT',
        'roleGrantExpiresAt dates the grant rows an execution assignment writes (AZ-A10 clause 6) — send it with the executionProfile that makes the assignment',
        ROLE_GRANT_EXPIRY_FIELD);
    }
    if (payload.executionWarrantId !== undefined && payload.executionWarrantId !== null) {
      throw new ProfileValidationError(422, 'ROLE_GRANT_EXPIRY_WITH_WARRANT',
        'roleGrantExpiresAt dates the grant rows an assignment writes (AZ-A10 clause 6); an assignment carried by a Warrant writes none and follows the Warrant\'s own expiry. Send one or the other',
        ROLE_GRANT_EXPIRY_FIELD);
    }
  }

  const input = payload.executionProfile;
  if (input === undefined) return payload;
  if (input === null) {
    payload.executionProfile = null;
    payload.executionServiceId = null;
    payload.executionDescriptorVersion = null;
    // Unassigning drops the vehicle with it — a warrant pointer may never
    // outlive its assignment (migration 100 CHECK).
    payload.executionWarrantId = null;
    return payload;
  }
  if (isLegacyExecutionProfile(input)) {
    throw new ProfileValidationError(
      400,
      'FIELD_RETIRED',
      "the mode/harness/accessProfile execution-profile shape retired with vocabulary D-15: send { serviceId, descriptorVersion, options } validated against the Connector's pinned capability descriptor",
      'executionProfile',
    );
  }
  // AUTHORITY BEFORE LOOKUP (review 66c78a1d F1): the invoke check runs
  // BEFORE any Service-registry read, so a bare task-writer learns nothing —
  // not service existence, not descriptor vocabulary — and receives one
  // generic refusal regardless of what it guessed.
  const scopes = (req as AuthRequest).scopes;
  if (!scopesSatisfy(scopes, 'services:invoke')) {
    throw new ProfileValidationError(
      403,
      'PROFILE_INVOKE_REQUIRED',
      'setting a profile that targets a service requires services:invoke (or root) — filling arguments is choosing what executes (§2.1)',
      'executionProfile',
    );
  }
  const profile = await validateConnectorProfile(
    input,
    (req as AuthRequest).authorizationActor ?? actorFromRequest(req as AuthRequest),
    await readExecutionChoicesEnforced(pool),
  );
  recordExecutionProfilePresence(profile, input);
  const callerIsAgent = (req as AuthRequest).delegationLinks?.[0]?.kind === 'agent';
  const callerIsMarkedConnector = await ensureCallerAutomationMark(req as AuthRequest);
  const setsUnitOrInputs = Boolean(profile.unitRef || (profile.unitInputs && Object.keys(profile.unitInputs).length > 0));
  const selEnforcedForInputs = setsUnitOrInputs ? await connectorSelectabilitySettingsService.isEnforced(pool) : false;
  if (callerIsAgent || callerIsMarkedConnector || selEnforcedForInputs) {
    const invokeActor = (req as AuthRequest).authorizationActor ?? actorFromRequest(req as AuthRequest);
    const allowedInvoke = await actorCanInvokeConnectorService(pool, invokeActor, profile.serviceId);
    if (!allowedInvoke) {
      throw new ProfileValidationError(
        403,
        'SERVICE_INVOKE_REQUIRED',
        `Using connector '${profile.serviceId}' requires invoke authority on that Connector (§5.6)`,
        'executionProfile.serviceId',
      );
    }
  }
  payload.executionProfile = profile;
  payload.executionServiceId = profile.serviceId;
  payload.executionDescriptorVersion = profile.descriptorVersion;
  if (roleGrantExpiresAt !== undefined) {
    // Shape only: the future-instant test needs the database clock and runs
    // in the assignment's own transaction (AccessVehicleService).
    carryAssigningActExpiry(payload, await normalizeRoleGrantExpiresAtWrite(roleGrantExpiresAt, dueAtResolver));
  }
  return payload;
}

const TASK_PROFILE_ROLE_KEYS: ReadonlySet<string> = new Set(['implementer', 'shepherd', 'verifier']);

/**
 * Card 2686b928 round 2 (B1), TRM v1.4 section 3.1: "writing role implementer
 * projects service_id and descriptor_version onto the Task's execution
 * assignment". That projection is an execution ASSIGNMENT, so it takes the one
 * checked assignment path: an implementer profile naming a Connector becomes
 * the executionProfile of this same write, and resolveExecutionProfileWrite
 * plus the Task writer's access swap apply the services:invoke gate, the
 * descriptor pin, the live-chain checks and the access links exactly as they
 * do for executionProfile. REST, MCP and the CLI all reach it here.
 *
 * An implementer profile with no serviceId is profile-only: it never clears
 * the assignment (executionProfile: null is the one unassign). Naming the
 * Connector in both places in one write is refused rather than guessed.
 * The map itself must be an object keyed by the three roles; any other key is
 * refused by name instead of being ignored with a success answer.
 */
export function mapImplementerRoleProfile(payload: any): void {
  if (payload.roleProfiles === undefined) return;
  const map = payload.roleProfiles;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new ProfileValidationError(422, 'INVALID_ROLE_PROFILE',
      'roleProfiles must be an object keyed by implementer, shepherd or verifier', 'roleProfiles');
  }
  for (const key of Object.keys(map)) {
    if (!TASK_PROFILE_ROLE_KEYS.has(key)) {
      throw new ProfileValidationError(400, 'UNKNOWN_FIELD',
        `Unknown role '${key}' in roleProfiles; the roles are implementer, shepherd and verifier`, `roleProfiles.${key}`);
    }
  }
  const implementer = map.implementer;
  if (!implementer || typeof implementer !== 'object' || Array.isArray(implementer)) return;
  if (implementer.model !== undefined && implementer.model !== null && implementer.model !== '' && payload.model === undefined) {
    payload.model = implementer.model;
  }
  if (implementer.effort !== undefined && implementer.effort !== null && implementer.effort !== ''
    && payload.thinking === undefined && payload.effort === undefined) {
    payload.thinking = implementer.effort;
  }
  if (implementer.warrantId !== undefined) {
    if (implementer.warrantId === null) {
      if (payload.executionWarrantId !== undefined && payload.executionWarrantId !== null) {
        throw new ProfileValidationError(422, 'ROLE_PROFILE_ASSIGNMENT_CONFLICT',
          'name the implementer Warrant once: in roleProfiles.implementer.warrantId or in executionWarrantId, not both',
          'roleProfiles.implementer.warrantId');
      }
      if (payload.executionWarrantId === undefined) payload.executionWarrantId = null;
    } else if (implementer.serviceId !== undefined && implementer.serviceId !== null && implementer.serviceId !== '') {
      if (payload.executionWarrantId !== undefined && String(payload.executionWarrantId ?? '').toLowerCase() !== String(implementer.warrantId).toLowerCase()) {
        throw new ProfileValidationError(422, 'ROLE_PROFILE_ASSIGNMENT_CONFLICT',
          'name the implementer Warrant once: in roleProfiles.implementer.warrantId or in executionWarrantId, not both',
          'roleProfiles.implementer.warrantId');
      }
      payload.executionWarrantId = implementer.warrantId;
    } else if (payload.executionWarrantId !== undefined && payload.executionWarrantId !== null
      && String(payload.executionWarrantId).toLowerCase() !== String(implementer.warrantId).toLowerCase()) {
      // Card ad038133 round 2 (B2): two different implementer Warrants in one
      // write are refused, never stored side by side.
      throw new ProfileValidationError(422, 'ROLE_PROFILE_ASSIGNMENT_CONFLICT',
        'name the implementer Warrant once: in roleProfiles.implementer.warrantId or in executionWarrantId, not both',
        'roleProfiles.implementer.warrantId');
    }
  }
  const serviceId = implementer.serviceId;
  if (serviceId === undefined || serviceId === null || serviceId === '') return;
  if (payload.executionProfile !== undefined) {
    throw new ProfileValidationError(422, 'ROLE_PROFILE_ASSIGNMENT_CONFLICT',
      'name the implementer Connector once: in roleProfiles.implementer.serviceId or in executionProfile, not both',
      'roleProfiles.implementer.serviceId');
  }
  payload.executionProfile = {
    serviceId,
    ...(implementer.descriptorVersion !== undefined && implementer.descriptorVersion !== null ? { descriptorVersion: implementer.descriptorVersion } : {}),
    ...(implementer.unitRef !== undefined && implementer.unitRef !== null && implementer.unitRef !== '' ? { unitRef: implementer.unitRef } : {}),
    ...(implementer.unitInputs !== undefined && implementer.unitInputs !== null ? { unitInputs: implementer.unitInputs } : {}),
    options: implementer.options ?? {},
    ...(implementer.parameters !== undefined && implementer.parameters !== null ? { parameters: implementer.parameters } : {}),
  };
}

/**
 * Card 754c6f9f (E1190 S5; owner ruling E1212 item 4; follow-up da785162):
 * POST /tasks and PATCH /tasks/:id by a role-bound Agent may set or edit only
 * its own role's execution profile, and a shepherd Agent only the implementer's
 * model and effort (see utils/roleProfileEditGuard). 403 ROLE_PROFILE_OTHER_ROLE
 * naming the field, with a denied audit row; nothing is written. REST, the
 * in-process MCP ingress and the CLI all reach this handler.
 */
async function connectorRoleOnTask(taskId: string, principalId: string): Promise<'implementer' | 'shepherd' | 'verifier' | null> {
  const pid = principalId.toLowerCase();
  const res = await pool.query(
    `SELECT t.shepherd_principal_id::text AS shepherd_id,
            t.verifier_principal_id::text AS verifier_id,
            t.owner_principal_id::text AS claimant_id,
            s_exec.principal_id::text AS exec_principal_id,
            s_trp.principal_id::text AS trp_principal_id
       FROM tasks t
       LEFT JOIN services s_exec ON s_exec.id = t.execution_service_id AND s_exec.kind IN ('connector', 'gateway')
       LEFT JOIN task_role_profiles trp ON trp.task_id = t.id AND trp.role = 'implementer'
       LEFT JOIN services s_trp ON s_trp.id = trp.service_id AND s_trp.kind IN ('connector', 'gateway')
      WHERE t.id = $1::uuid`,
    [taskId],
  );
  const row = res.rows[0];
  if (!row) return null;
  if (row.verifier_id && String(row.verifier_id).toLowerCase() === pid) return 'verifier';
  if (row.shepherd_id && String(row.shepherd_id).toLowerCase() === pid) return 'shepherd';
  if (
    (row.exec_principal_id && String(row.exec_principal_id).toLowerCase() === pid)
    || (row.trp_principal_id && String(row.trp_principal_id).toLowerCase() === pid)
    || (row.claimant_id && String(row.claimant_id).toLowerCase() === pid)
  ) {
    return 'implementer';
  }
  return null;
}

export async function refuseCrossRoleProfileEdit(
  req: Request,
  options?: { create?: boolean },
): Promise<void> {
  const authReq = req as AuthRequest;
  const acting = authReq.delegationLinks?.[0];
  const isCreate = Boolean(options?.create);
  let subjectLink = acting;
  let subjectLabel: 'Agent' | 'Automation Connector' = 'Agent';
  if (acting?.kind !== 'agent') {
    const marked = await ensureCallerAutomationMark(authReq);
    if (!marked || !authReq.principal?.id) return;
    if (!crossRoleProfileCreate({ kind: 'agent', boundTaskId: null, boundTaskRole: null }, req.body)) {
      return;
    }
    subjectLabel = 'Automation Connector';
    const taskId = String(req.params.id ?? '');
    const boundRole = isCreate ? null : await connectorRoleOnTask(taskId, authReq.principal.id);
    subjectLink = {
      kind: 'agent',
      boundTaskId: isCreate ? null : taskId,
      boundTaskRole: boundRole,
    } as typeof acting;
  }
  const refusal = isCreate
    ? crossRoleProfileCreate(subjectLink, req.body)
    : crossRoleProfileEdit(subjectLink, String(req.params.id ?? ''), req.body);
  if (!refusal) return;
  await auditService.record({
    action: 'task.role_profile.edit', actor: auditActorFromRequest(authReq), outcome: 'denied',
    resourceType: 'task', resourceId: isCreate ? null : String(req.params.id ?? ''),
    metadata: { refusal: 'ROLE_PROFILE_OTHER_ROLE', field: refusal.field, profileRole: refusal.profileRole, agentRole: refusal.agentRole, ...(subjectLabel === 'Automation Connector' ? { automationConnector: true } : {}) },
  }).catch(() => undefined);
  throw new ProfileValidationError(
    403,
    'ROLE_PROFILE_OTHER_ROLE',
    refusal.agentRole
      ? `a ${refusal.agentRole} ${subjectLabel} may not ${isCreate ? 'set' : 'edit'} the ${refusal.profileRole} execution profile (${refusal.field})`
      : (isCreate
        ? `an ${subjectLabel} without a bound role may not set a Task execution profile (${refusal.field})`
        : `an ${subjectLabel} without a role on this Task may not edit its ${refusal.profileRole} execution profile (${refusal.field})`),
    refusal.field,
  );
}

/**
 * Card 69943b61 (owner ruling E100, option (a)): dropping a Warrant needs
 * services:invoke.
 *
 * `executionWarrantId: null` with no executionProfile beside it passes the
 * pipeline above untouched: its Warrant checks and its invoke gate run only
 * for a non-null value or beside a profile. On a Task whose execution
 * assignment a Warrant carries, TaskManagerDB.updateTask then swaps the
 * vehicle. The Warrant is detached and the same assignee is re-carried on an
 * auto-grant under the EDITOR's authority. Re-carrying an assignment is an
 * execution reassignment, so it takes the gate every reassignment takes.
 *
 * Refused HERE, in the handler, before any write: 403
 * WARRANT_DROP_INVOKE_REQUIRED naming executionWarrantId, with a denied audit
 * row. A holder of services:invoke (or root) keeps the swap. On a Task no
 * Warrant carries, the null changes nothing, as before; for a caller without
 * services:invoke the key is also taken out of the write, so a Warrant
 * attached between this read and the write is never dropped by a null that
 * was checked against the state before it. `executionProfile: null`
 * (unassign) is not this path and needs only tasks:write.
 *
 * It edits `updates` in place and never rebuilds it, because the pipeline
 * attaches the assigning act's date under a Symbol key on that object.
 */
export async function refuseWarrantDropWithoutInvoke(updates: any, req: Request): Promise<void> {
  if (!('executionWarrantId' in updates) || updates.executionWarrantId !== null) return;
  if (updates.executionProfile !== undefined) return;
  if (scopesSatisfy((req as AuthRequest).scopes, 'services:invoke')) return;
  const taskId = req.params.id;
  // A malformed or unknown id is left to the write, which answers it as before.
  if (typeof taskId !== 'string' || !isValidTaskId(taskId)) return;
  const stored = await pool.query('SELECT id, execution_warrant_id FROM tasks WHERE id = $1', [taskId]);
  if (stored.rows.length === 0) return;
  const carriedWarrant = stored.rows[0].execution_warrant_id;
  if (!carriedWarrant) {
    delete updates.executionWarrantId;
    return;
  }
  await auditService.record({
    action: 'task.execution_assign', actor: auditActorFromRequest(req as AuthRequest), outcome: 'denied',
    resourceType: 'task', resourceId: String(stored.rows[0].id),
    metadata: { refusal: 'WARRANT_DROP_INVOKE_REQUIRED', field: 'executionWarrantId', warrantId: String(carriedWarrant) },
  }).catch(() => undefined);
  throw new ProfileValidationError(
    403,
    'WARRANT_DROP_INVOKE_REQUIRED',
    'a Warrant carries this Task\'s execution assignment: dropping it (executionWarrantId: null) re-carries the assignment on an auto-grant, which is an execution reassignment and requires services:invoke (or root), as setting a profile does (§2.1)',
    'executionWarrantId',
  );
}

/**
 * AZ-A10 clauses 6 and 8: the date an assignment's grant rows now carry, for
 * the response of the act that assigned. Read from the stored links after the
 * write, in the request field's own name and domain (an instant, or
 * 'unlimited'), with the timezone receipt when the caller sent
 * `{ local, zone }`. Empty when the act made no grant-carried assignment.
 *
 * The write has already committed when this runs, so a failed read must not
 * turn it into a 500 a caller would retry: the receipt is omitted instead,
 * and GET /tasks/{id}/assignment-access remains the authoritative read.
 */
async function roleGrantExpiryReceipt(
  taskId: string,
  assigned: boolean,
  requested: RoleGrantExpiryRequest | undefined,
): Promise<Record<string, unknown>> {
  if (!assigned) return {};
  let carried: string | null | undefined;
  try {
    carried = await accessVehicleService.assignmentExpiry(taskId);
  } catch (err) {
    logCaughtWarning('[Tasks API] the assignment grant expiry receipt could not be read after the write', err);
    return {};
  }
  if (carried === undefined) return {};
  return {
    [ROLE_GRANT_EXPIRY_FIELD]: carried === null ? ROLE_GRANT_EXPIRY_UNLIMITED : carried,
    ...(requested?.kind === 'instant' && requested.resolution
      ? { roleGrantExpiryResolution: requested.resolution } : {}),
  };
}

/**
 * GET /tasks/:id/assignment-access — RH-P3.AZ-S7 (ruling 7440b579 R5): the
 * "task -> its vehicle" half of the two-way linkage. Renders WHAT carries
 * this assignment: the Warrant if one does, and the grant /
 * profile-assignment rows the vehicle depends on, each showing whether the
 * vehicle created it (owner default D4 — a row it did not create is one it
 * will never delete).
 *
 * The path spells the ratified words: an assignment, and the access it
 * carries. "Vehicle" is descriptive prose in the ruling and stays internal
 * (review bedc25f3 B1) - no surface introduces it as a noun.
 *
 * Read-only, and the shared point predicate has already authorized `read`
 * on the Task before this handler runs. No new scope string: it is a GET
 * under /tasks.
 */
router.get('/:id/assignment-access', async (req: Request, res: Response): Promise<void> => {
  try {
    const task = await taskManager.getTask(req.params.id);
    if (!task) {
      sendApiError(res, 404, 'TASK_NOT_FOUND', 'Task not found');
      return;
    }
    const row = await pool.query(
      `SELECT t.execution_service_id, t.execution_warrant_id, s.slug AS service_slug, s.name AS service_name,
              w.name AS warrant_name, w.status AS warrant_status, w.expires_at AS warrant_expires_at,
              w.holder_principal_id AS warrant_holder_principal_id
         FROM tasks t
         LEFT JOIN services s ON s.id = t.execution_service_id
         LEFT JOIN warrants w ON w.id = t.execution_warrant_id
        WHERE t.id = $1`,
      [task.id],
    );
    const record = row.rows[0] ?? {};
    const caller = warrantCallerFromRequest(req as AuthRequest);
    const warrantVisibility = new Map<string, Promise<boolean>>();
    const canSeeWarrant = (holderPrincipalId: string | null): Promise<boolean> => {
      if (!holderPrincipalId) return Promise.resolve(false);
      let pending = warrantVisibility.get(holderPrincipalId);
      if (!pending) {
        pending = credentialLifecycleService.warrantVisibleToCaller(caller, holderPrincipalId);
        warrantVisibility.set(holderPrincipalId, pending);
      }
      return pending;
    };
    const showWarrant = record.execution_warrant_id
      ? await canSeeWarrant(record.warrant_holder_principal_id ? String(record.warrant_holder_principal_id) : null)
      : false;
    res.json({
      success: true,
      assignment: {
        taskId: task.id,
        executionServiceId: record.execution_service_id ?? null,
        executionServiceSlug: record.service_slug ?? null,
        executionServiceName: record.service_name ?? null,
        // See AccessVehicleService.linksForTask: wire names are
        // compositional over ratified words (review 1f60bf8f B1).
        carriedBy: record.execution_service_id
          ? (record.execution_warrant_id ? 'warrant' : 'grant')
          : null,
        warrantId: showWarrant ? (record.execution_warrant_id ?? null) : null,
        warrantName: showWarrant ? (record.warrant_name ?? null) : null,
        warrantStatus: showWarrant ? (record.warrant_status ?? null) : null,
        warrantExpiresAt: showWarrant && record.warrant_expires_at ? new Date(record.warrant_expires_at).toISOString() : null,
      },
      links: await accessVehicleService.linksForTask(task.id, canSeeWarrant),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] assignment-access read failed:', err);
    res.status(503).json({ success: false, code: 'ASSIGNMENT_ACCESS_UNAVAILABLE', error: 'The assignment access could not be read', errorId });
  }
});

/**
 * GET /tasks/:id/role-warrants — RB3 (§8.3): role-specific eligible active
 * Warrants per role (`implementer`, `shepherd`, `verifier`), enforcing strict
 * holder + scope-ceiling filters and §18 row 17 / v2.2 §R.5 concealment.
 */
router.get('/:id/role-warrants', async (req: Request, res: Response): Promise<void> => {
  try {
    const task = await taskManager.getTask(req.params.id);
    if (!task) {
      sendApiError(res, 404, 'TASK_NOT_FOUND', 'Task not found');
      return;
    }
    const warrants = await rolePermissionService.listEligibleRoleWarrants(
      pool,
      task.id,
      warrantCallerFromRequest(req as AuthRequest),
    );
    res.json({ success: true, taskId: task.id, warrants });
  } catch (err) {
    const errorId = logCaughtFailure('[Tasks API] role-warrants read failed:', err);
    res.status(503).json({ success: false, code: 'ROLE_WARRANTS_UNAVAILABLE', error: 'Role warrants could not be read', errorId });
  }
});

/**
 * GET /tasks
 * List all active tasks with optional filters
 */
router.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const filters: any = {};
    const getList = (value: unknown): string[] | undefined => {
      if (Array.isArray(value)) return value.flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
      if (typeof value === 'string') return value.split(',').map(v => v.trim()).filter(Boolean);
      return undefined;
    };
    
    if (req.query.status) filters.status = req.query.status as string;
    const statuses = getList(req.query.statuses);
    if (statuses?.length) filters.statuses = statuses;
    if (req.query.project) filters.project = req.query.project as string;
    const projects = getList(req.query.projects);
    if (projects?.length) filters.projects = projects;
    if (req.query.priority) filters.priority = req.query.priority as string;
    const priorities = getList(req.query.priorities);
    if (priorities?.length) filters.priorities = priorities;
    if (req.query.tag) filters.tag = req.query.tag as string;
    const tags = getList(req.query.tags);
    if (tags?.length) filters.tags = tags;
    if (req.query.q) filters.q = req.query.q as string;
    if (req.query.excludeTaskId) filters.excludeTaskId = req.query.excludeTaskId as string;
    if (req.query.includeArchived !== undefined) {
      filters.includeArchived = String(req.query.includeArchived) === 'true';
    }
    if (req.query.limit) {
      const parsedLimit = Number(req.query.limit);
      if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
        filters.limit = parsedLimit;
      }
    }
    if (req.query.offset) {
      const parsedOffset = Number(req.query.offset);
      if (Number.isFinite(parsedOffset) && parsedOffset >= 0) {
        filters.offset = parsedOffset;
      }
    }
    if (req.query.parentId !== undefined) {
      // Card 55646349 (V-92 C2): the SHAPE is checked first, for every caller
      // alike: `null`, or one full Task UUID (either case). Anything else -
      // empty, braced, padded, a prefix, a repeated parameter - answers one
      // 400 INVALID_PARENT_ID, never a role-dependent 500 or list.
      const rawParentId = req.query.parentId;
      if (typeof rawParentId !== 'string' || (rawParentId !== 'null' && !UUID_RE.test(rawParentId))) {
        sendApiError(res, 400, 'INVALID_PARENT_ID', 'parentId must be a full Task UUID or "null"', undefined, { field: 'parentId' });
        return;
      }
      filters.parentId = rawParentId === 'null' ? null : rawParentId.toLowerCase();
    }
    // Card 55646349 (F2): `?parentId=<id>` answers about the PARENT too - its
    // child list is a membership record of that Task. A parent this caller may
    // not read answers exactly as a parent that does not exist: no children
    // (the bytes a nonexistent id already produced). The decision is the one
    // every Task answer's relations get (`readableTaskIds`: the shared Task
    // point predicate, and the row must still exist - V-92 C1).
    if (typeof filters.parentId === 'string') {
      const parentReadable = await readableTaskIds(req as AuthRequest, [filters.parentId]);
      if (!parentReadable.has(filters.parentId)) {
        res.json({ success: true, tasks: await narrowTaskAnswers(req as AuthRequest, []) });
        return;
      }
    }
    // Phase membership (RH-P2.4). 'null' selects the unphased backlog — the
    // spelling parentId already uses, so callers learn one convention. The
    // single-value form is the CLI/agent contract; the board uses the list.
    if (req.query.phaseId !== undefined) {
      filters.phaseIds = [req.query.phaseId === 'null' ? null : String(req.query.phaseId)];
    }

    // Assignee & role filters (Phase 1 + Q14 A)
    if (req.query.owner) filters.ownerHandle = String(req.query.owner);
    if (req.query.assignee) filters.assigneeHandle = String(req.query.assignee);
    if (req.query.assigneePrincipalId) filters.assigneePrincipalId = String(req.query.assigneePrincipalId);
    if (req.query.shepherdPrincipalId) filters.shepherdPrincipalId = String(req.query.shepherdPrincipalId);
    if (req.query.verifierPrincipalId) filters.verifierPrincipalId = String(req.query.verifierPrincipalId);
    if (String(req.query.unassigned) === 'true') filters.unassigned = true;
    // Card 41e24358: cards without a usable Verifier (the morning census is
    // this filter over To-Do and Review).
    if (String(req.query.verifierUnusable) === 'true') filters.verifierUnusable = true;
    if (String(req.query.mine) === 'true') {
      const callerPrincipal = (req as AuthRequest).principal;
      if (!callerPrincipal) {
        // Legacy identities without a principal row hold no assignments yet; an empty
        // board beats an error until the substrate migrates everywhere.
        res.json({ success: true, tasks: [] });
        return;
      }
      filters.minePrincipalId = callerPrincipal.id;
    }

    // Admitted BEFORE the window (card fc7ebe9f): the read predicate is in
    // the query, so `limit`, `offset` and the relevance order are taken over
    // rows this caller may read. A page cut first and narrowed afterwards
    // came back short or empty when hidden Tasks matched `q` and ranked
    // first, which told the caller they exist. The row-form narrowing below
    // makes the same decision again and is kept as a second, defensive
    // check; it can only ever remove a row the query form admitted.
    const queriedTasks = await taskManager.queryReadableTasks(
      filters,
      authorizedListScope(req as AuthRequest, 'task', 'read'),
    );
    const tasks = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      queriedTasks,
      (task) => ({ type: 'task', id: task.id }),
    );
    
    // Computed dependency fields, for the WHOLE result set (590e88cc).
    //
    // This loop used to run three point reads per Task — getBlockingTasks,
    // getDependentTasks and isTaskBlocked — inside a `Promise.all` over the
    // UNPAGINATED estate, and each of those re-read Tasks through `getTask`.
    // Measured on the 5,200-Task fixture: ONE request, no concurrency, offered
    // the pool 9,186 connection acquisitions against `max: 20` with
    // `connectionTimeoutMillis: 2000`, so the request itself took 5.5s and
    // every OTHER caller sharing those twenty connections — the board, the
    // graph, filter-options, /dashboard/active and the AutoArchive job —
    // started failing with an untyped connection-acquisition error. The
    // reported "intermittent 500s across five paths" were four victims of one
    // producer.
    //
    // Two statements now serve every row, and the narrowing runs ONCE over the
    // union of related ids rather than twice per row. The decisions are the
    // same ones, from the same shared predicate, on the same actor:
    //   - `blocked` is derived from the UNFILTERED edge set, exactly as
    //     `isTaskBlocked` derived it — whether a Task is blocked is a property
    //     of the Task, not of who is asking, and narrowing it would tell a
    //     caller that an unreadable blocker does not exist;
    //   - `blockingTasks` and `dependentTasks` are narrowed, exactly as the
    //     per-row `filterAuthorizedResources` calls narrowed them.
    const edges = await taskManager.getDependencyEdgesForTasks(tasks.map((task: any) => task.id));
    const blockingFor = (taskId: string) =>
      (edges.blocking.get(taskId) ?? []).filter((edge) => dependencyBlocks(edge.status, edge.archiveDisposition));
    const relatedIds = [...new Set([
      ...tasks.flatMap((task: any) => blockingFor(task.id).map((edge) => edge.id)),
      ...tasks.flatMap((task: any) => (edges.dependents.get(task.id) ?? []).map((edge) => edge.id)),
    ])];
    const readableRelated = new Set((await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      relatedIds,
      (id) => ({ type: 'task', id }),
    )));
    const summarize = (list: { id: string; title: string }[]) =>
      list.filter((edge) => readableRelated.has(edge.id)).map((edge) => ({ id: edge.id, title: edge.title }));
    const tasksWithDeps = tasks.map((task: any) => {
      const blocking = blockingFor(task.id);
      return {
        ...task,
        blocked: blocking.length > 0,
        blockingTasks: summarize(blocking),
        dependentTasks: summarize(edges.dependents.get(task.id) ?? []),
      };
    });

    // Card 41e24358: the census read says WHY each card is listed - the
    // failed arm, from the same predicate - so the CLI and the dashboard can
    // print it without a point read per card.
    if (filters.verifierUnusable) {
      for (const task of tasksWithDeps) {
        task.verifierUsability = await verifierUsabilityOf(pool, {
          verifierPrincipalId: task.verifierPrincipalId, ownerPrincipalId: task.ownerPrincipalId,
        });
      }
    }
    
    const rolePermsByTask = await rolePermissionService.resolveForTasks(
      pool,
      tasksWithDeps.map((t: any) => t.id),
      warrantCallerFromRequest(req as AuthRequest),
    );
    for (let i = 0; i < tasksWithDeps.length; i += 1) {
      tasksWithDeps[i].rolePermissions = rolePermsByTask.get(String(tasksWithDeps[i].id).toLowerCase()) ?? {};
      tasksWithDeps[i] = redactConcealedRoleProfileWarrants(tasksWithDeps[i]);
    }

    // Card e8abb985 OL-2c (design §4.4, C2): the list flag says only that a
    // role's drift holds automatic runs, the point read's Task-level boolean;
    // no role, class or descriptor detail. Over admitted rows only.
    const driftFlags = await executionDriftService.executionNeedsAdjustmentForTasks(
      pool,
      tasksWithDeps.map((t: any) => String(t.id)),
    );
    for (const t of tasksWithDeps) t.executionNeedsAdjustment = driftFlags.has(String(t.id).toLowerCase());

    res.json({ success: true, tasks: await narrowTaskAnswers(req as AuthRequest, tasksWithDeps) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if ((err as { code?: string })?.code === 'OWNER_FILTER_UNAVAILABLE') {
      res.status(503).json({ success: false, error: 'Task Assignee filters are unavailable until the identity substrate is migrated' });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error listing tasks:', err);
    res.status(500).json({ success: false, error: 'Tasks could not be listed', code: 'TASK_LIST_FAILED', errorId });
  }
});

/**
 * GET /tasks/filter-options
 * Return available filter values from the DB-backed task set
 */
router.get('/filter-options', async (req: Request, res: Response): Promise<void> => {
  try {
    const includeArchived = req.query.includeArchived === undefined
      ? true
      : String(req.query.includeArchived) === 'true';

    // 6a351638 (R19): this route hydrated EVERY task in the estate — four
    // child queries per row, ~20,000 queries and 2.8s at the 5,200-task
    // fixture — to emit two lists of distinct strings, and the contention
    // queued the whole board startup behind it. An actor whose task-read is
    // id-INDEPENDENT (root/administrator — the probe carries no principal
    // fields, so no id-specific basis can fire) sees exactly the same options
    // from the two DISTINCT aggregates. Scoped actors keep the row-filtered
    // path unchanged: the options list must never leak a tag or project name
    // that is visible only through tasks they cannot read.
    const blanketRead = authorizationService.authorizeResource(
      actorFromRequest(req as AuthRequest),
      'read',
      { type: 'task', id: '00000000-0000-4000-8000-000000000000' },
      [],
    ).allowed;
    if (blanketRead) {
      const options = await taskManager.getTaskFilterOptions(includeArchived);
      res.json({
        success: true,
        // Same comparator as the filtered path below — SQL collation and
        // localeCompare do not always agree, and the two paths must be
        // indistinguishable to a blanket-read client.
        tags: [...options.tags].sort((a, b) => a.localeCompare(b)),
        projects: [...options.projects].sort((a, b) => a.localeCompare(b)),
      });
      return;
    }

    const listedTasks = await taskManager.queryTasks({ includeArchived });
    const tasks = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      listedTasks,
      (task: any) => ({ type: 'task', id: task.id }),
    );
    const options = {
      tags: [...new Set(tasks.flatMap((task: any) => Array.isArray(task.tags) ? task.tags : []))]
        .map(String)
        .sort((a, b) => a.localeCompare(b)),
      projects: [...new Set(tasks.map((task: any) => task.project).filter(Boolean))]
        .map(String)
        .sort((a, b) => a.localeCompare(b)),
    };
    res.json({ success: true, ...options });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error loading filter options:', err);
    res.status(500).json({ success: false, error: 'Task filter options could not be read', code: 'FILTER_OPTIONS_FAILED', errorId });
  }
});

/**
 * GET /tasks/board
 * Per-column paginated task board, server-side filtered
 */
router.get('/board', async (req: Request, res: Response): Promise<void> => {
  try {
    const parseList = (value: unknown, fallback: string[] = []): string[] => {
      if (Array.isArray(value)) return value.flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
      if (typeof value === 'string') return value.split(',').map(v => v.trim()).filter(Boolean);
      return fallback;
    };

    const statuses = parseList(req.query.statuses, ['ideas', 'todo', 'in-progress', 'stuck', 'completed', 'archived']);
    const perColumnRaw = Number(req.query.perColumn);
    // Column page default raised to 50 (design 986be411 §5, E4; candidate
    // A3), cap unchanged at 100. PAGINATION DECISION (documented per the A3
    // contract): OFFSET is RETAINED over keyset for column pages. The
    // production column order is the TOTAL order
    // `created_at DESC, id DESC` (the id tie-break lands with this
    // candidate — without it, equal timestamps left page composition
    // unspecified). Column membership is still mutable: a Task entering or
    // leaving the scope between fetches shifts offsets, so a later page can
    // repeat or skip a row relative to an earlier fetch. The coping
    // contract: totals are recomputed server-side on EVERY fetch (a
    // windowed column never lies about its size); the client accumulates
    // pages by id (the shift duplicate collapses); and the debounced
    // reconcile refetch (candidate A4 wires that client) converges the
    // accumulated set to live membership, recovering any skipped row.
    // Keyset was evaluated and declined for v1: a (created_at, id) cursor
    // would need the RH-UI.7 exact-encoding treatment while membership
    // churn — the actual drift source — still forces the same reconcile,
    // so the cursor buys nothing the reconcile does not already provide.
    const perColumn = Number.isFinite(perColumnRaw) && perColumnRaw > 0 ? Math.min(perColumnRaw, 100) : 50;
    const includeArchivedParam = req.query.includeArchived === undefined
      ? undefined
      : String(req.query.includeArchived) === 'true';
    const includeArchived = includeArchivedParam ?? false;

    const offsets: Record<string, number> = {};
    for (const status of statuses) {
      const value = req.query[`offset_${status}` as keyof typeof req.query];
      const parsed = Number(Array.isArray(value) ? value[0] : value);
      if (Number.isFinite(parsed) && parsed >= 0) offsets[status] = parsed;
    }

    // Assignee filters (epic 60558599). The board is what the UI actually
    // renders, and buildTaskWhere already understands these predicates — the
    // list endpoint simply got them first. Filtering here rather than in the
    // client keeps the per-column totals honest, since the client only ever
    // holds one page per column.
    const ownership = buildBoardOwnershipFilters(
      req.query as Record<string, unknown>,
      (req as AuthRequest).principal?.id ?? null
    );
    if (ownership.__empty) {
      // An empty board beats an error while the substrate is still rolling out.
      res.json({ success: true, columns: {}, meta: { statuses, perColumn, includeArchived } });
      return;
    }
    const { __empty, ...ownershipFilters } = ownership;
    const sortParams = parseBoardSortParams(req.query as Record<string, unknown>);

    // The narrowing is IN the query (TaskManagerDB.queryBoardColumns): the
    // board reports a per-column total, and a total computed over rows the
    // caller may not read is a disclosure even when the rows themselves are
    // withheld. What stood here instead was a post-read filter loop, and it
    // never executed: it iterated `Object.values(board)` - whose single value
    // is the `columns` MAP, not a column - and looked for `column.tasks`, a
    // field the column rows spell `items`. Both mistakes were invisible to the
    // compiler behind an `as any[]`, and to the source census that asserts this
    // file merely CONTAINS the word `filterAuthorizedResources`. Card 08f42f36.
    const board = await taskManager.queryBoardColumns(
      statuses,
      {
        q: req.query.q as string | undefined,
        projects: parseList(req.query.projects),
        // Phase membership on the board (RH-P2.4): the same shared WHERE
        // builder the list route uses, so board totals and the list agree.
        // 'null' inside the list is the unphased backlog.
        phaseIds: parseList(req.query.phaseIds).map((value) => (value === 'null' ? null : value)),
        priorities: parseList(req.query.priorities),
        tags: parseList(req.query.tags),
        includeArchived: includeArchivedParam,
        ...ownershipFilters,
        ...sortParams,
      },
      perColumn,
      offsets,
      authorizedListScope(req as AuthRequest, 'task', 'read'),
    );

    // Card ccd3939c: every item EMBEDS other Tasks (dependsOn, blockingTasks,
    // dependentTasks, parentId). They pass the one Task answer serialiser, so
    // an item never names a Task this caller cannot read; `blocked` is left
    // as it is. taskAnswerCensus covers this answer (a map of Tasks).
    // Card e8abb985 OL-2c: the board badge (design §4.4), the same flag as
    // the list's, over the items this caller may already read.
    const boardItems = Object.values(board.columns as Record<string, { items: any[] }>).flatMap((column) => column.items);
    const boardDrift = await executionDriftService.executionNeedsAdjustmentForTasks(
      pool,
      boardItems.map((item: any) => String(item.id)),
    );
    for (const item of boardItems) item.executionNeedsAdjustment = boardDrift.has(String(item.id).toLowerCase());

    res.json({
      success: true,
      columns: await narrowTaskColumns(req as AuthRequest, board.columns),
      meta: { statuses, perColumn, includeArchived },
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if ((err as { code?: string })?.code === 'OWNER_FILTER_UNAVAILABLE') {
      res.status(503).json({ success: false, error: 'Task Assignee filters are unavailable until the identity substrate is migrated' });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error loading board:', err);
    res.status(500).json({ success: false, error: 'The Task board could not be read', code: 'BOARD_FAILED', errorId });
  }
});

/**
 * GET /tasks/ids — IDs-only scope read (design 986be411 §4, candidate A2).
 * Same filter vocabulary as GET /tasks/board (statuses, q, projects,
 * phaseIds, priorities, tags, includeArchived, Assignee filters); returns
 * the matching Task ids and total, nothing else. The bulk archive-completed
 * confirm reads its EXPLICIT id set here — never the loaded column window.
 * NOTE: Must be BEFORE /:id route to avoid being caught by wildcard.
 */
// Bounded coarse activity for visible board rows or one open detail. This
// collection must precede /:id and use the shared batched read predicate.
router.get('/activity', pollReadCache('task-activity'), async (req: Request, res: Response): Promise<void> => {
  const raw = req.query.ids;
  if (typeof raw !== 'string' || Object.keys(req.query).some(key => key !== 'ids')) {
    res.status(400).json({ success: false, code: 'INVALID_ACTIVITY_IDS', error: 'ids must be a comma-separated list of up to 100 Task UUIDs' });
    return;
  }
  const values = raw.split(',').map(value => value.trim());
  if (values.length > 100 || values.some(value => !isValidTaskId(value))) {
    res.status(400).json({ success: false, code: 'INVALID_ACTIVITY_IDS', error: 'ids must be a comma-separated list of up to 100 Task UUIDs' });
    return;
  }
  try {
    const ids = [...new Set(values.map(value => value.toLowerCase()))];
    const allowed = await filterAuthorizedResources(req as AuthRequest, 'read', ids,
      id => ({ type: 'task', id }));
    const activity = await telemetryService.activityForTasks(allowed);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, observedAt: new Date().toISOString(), staleAfterMs: TELEMETRY_STALE_MS, activity });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Task activity read failed:', err);
    res.status(503).json({ success: false, code: 'TASK_ACTIVITY_UNAVAILABLE', error: 'Task activity could not be read', errorId });
  }
});

// Task-activity contract v2 (card 62fc7bef, docs/contracts/task-activity-v2.md):
// when an agent last WROTE to each Task over MCP, beside the unchanged v1
// route. The same frame as v1: at most 100 ids, the shared batched read
// predicate (an unreadable id is omitted), no-store, one query, a fixed 503.
// Who wrote is named only to a viewer who could read that row on the Sessions
// page: the telemetry read ceiling, then the row's Account (root reads all).
// This collection must precede /:id.
router.get('/agent-writes', pollReadCache('task-agent-writes'), async (req: Request, res: Response): Promise<void> => {
  const raw = req.query.ids;
  if (typeof raw !== 'string' || Object.keys(req.query).some(key => key !== 'ids')) {
    res.status(400).json({ success: false, code: 'INVALID_ACTIVITY_IDS', error: 'ids must be a comma-separated list of up to 100 Task UUIDs' });
    return;
  }
  const values = raw.split(',').map(value => value.trim());
  if (values.length > TASK_AGENT_WRITES_MAX_IDS || values.some(value => !isValidTaskId(value))) {
    res.status(400).json({ success: false, code: 'INVALID_ACTIVITY_IDS', error: 'ids must be a comma-separated list of up to 100 Task UUIDs' });
    return;
  }
  try {
    const authReq = req as AuthRequest;
    const ids = [...new Set(values.map(value => value.toLowerCase()))];
    const allowed = await filterAuthorizedResources(authReq, 'read', ids,
      id => ({ type: 'task', id }));
    const labelScope = scopesSatisfy(authReq.scopes, requiredScopeFor('GET', '/telemetry/sessions'))
      ? telemetryReadScopeFor(authReq.authorizationActor ?? actorFromRequest(authReq))
      : null;
    const observedAt = new Date();
    const writes = await taskAgentWritesService.writesForTasks(allowed, labelScope, observedAt);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, observedAt: observedAt.toISOString(), staleAfterMs: TELEMETRY_STALE_MS, writes });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Task agent-writes read failed:', err);
    res.status(503).json({ success: false, code: 'TASK_AGENT_WRITES_UNAVAILABLE', error: 'Task agent writes could not be read', errorId });
  }
});

// Telemetry design v3 section 4.3 (E961, TQ5 A): which agent SESSIONS are on
// each Task — active, idle, stale or finished — and, for a viewer holding
// services:read, who, which models and how much spend. Two gates: the shared
// batched Task read predicate (an unreadable id is omitted), then the viewer's
// telemetry narrowing, applied to every link whether or not services:read is
// held, so another Account's sessions on a shared Task are omitted entirely.
// At most 100 ids, no-store, a fixed 503. This collection must precede /:id.
router.get('/session-activity', pollReadCache('task-session-activity'), async (req: Request, res: Response): Promise<void> => {
  const raw = req.query.ids;
  if (typeof raw !== 'string' || Object.keys(req.query).some(key => key !== 'ids')) {
    res.status(400).json({ success: false, code: 'INVALID_ACTIVITY_IDS', error: 'ids must be a comma-separated list of up to 100 Task UUIDs' });
    return;
  }
  const values = raw.split(',').map(value => value.trim());
  if (values.length > TASK_SESSION_ACTIVITY_MAX_IDS || values.some(value => !isValidTaskId(value))) {
    res.status(400).json({ success: false, code: 'INVALID_ACTIVITY_IDS', error: 'ids must be a comma-separated list of up to 100 Task UUIDs' });
    return;
  }
  try {
    const taskIds = [...new Set(values.map((value) => value.toLowerCase()))];
    const authReq = req as AuthRequest;
    const allowed = await filterAuthorizedResources(authReq, 'read', taskIds, id => ({ type: 'task', id }));
    const viewerScope = telemetryReadScopeFor(authReq.authorizationActor ?? actorFromRequest(authReq));
    const detail = scopesSatisfy(authReq.scopes, requiredScopeFor('GET', '/telemetry/sessions'));
    const observedAt = new Date();
    const activity = await taskSessionActivityService.activityForTasks(viewerScope, allowed, detail, observedAt);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, observedAt: observedAt.toISOString(), staleAfterMs: TELEMETRY_STALE_MS, activity });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Task session activity read failed:', err);
    res.status(503).json({ success: false, code: 'TASK_SESSION_ACTIVITY_UNAVAILABLE', error: 'Task session activity could not be read', errorId });
  }
});

router.get('/ids', async (req: Request, res: Response): Promise<void> => {
  try {
    const parseList = (value: unknown, fallback: string[] = []): string[] => {
      if (Array.isArray(value)) return value.flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
      if (typeof value === 'string') return value.split(',').map(v => v.trim()).filter(Boolean);
      return fallback;
    };
    // Enumerated states only — an unknown status is a 400, never a silent
    // empty result that would read as "nothing to archive".
    const KNOWN_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];
    const statuses = parseList(req.query.statuses, ['completed']);
    const unknown = statuses.filter(status => !KNOWN_STATUSES.includes(status));
    if (statuses.length === 0 || unknown.length > 0) {
      res.status(400).json({
        success: false,
        error: `statuses must name known states only (unknown: ${unknown.join(', ') || 'none given'})`,
      });
      return;
    }
    const includeArchived = req.query.includeArchived === undefined
      ? statuses.includes('archived')
      : String(req.query.includeArchived) === 'true';
    const ownership = buildBoardOwnershipFilters(
      req.query as Record<string, unknown>,
      (req as AuthRequest).principal?.id ?? null
    );
    if (ownership.__empty) {
      res.json({ success: true, ids: [], total: 0 });
      return;
    }
    const { __empty, ...ownershipFilters } = ownership;
    const ids = await taskManager.queryTaskIds(statuses, {
      q: req.query.q as string | undefined,
      projects: parseList(req.query.projects),
      phaseIds: parseList(req.query.phaseIds).map((value) => (value === 'null' ? null : value)),
      priorities: parseList(req.query.priorities),
      tags: parseList(req.query.tags),
      includeArchived,
      ...ownershipFilters,
    });
    // The id scope narrows through the SAME point evaluator the board rows
    // use (review d2ed1775 B2): an out-of-grant Task id must never leave the
    // route — an id IS a disclosure.
    const authorizedIds = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      ids,
      (id: string) => ({ type: 'task', id }),
    );
    res.json({ success: true, ids: authorizedIds, total: authorizedIds.length });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    // Safety floor (review f98d127b B1): an unexpected exception is logged
    // secret-safe and serialized as a FIXED envelope — a driver/adapter
    // message can carry row values or connection details.
    const errorId = logCaughtFailure('[Tasks API] Error reading task id scope:', err);
    res.status(500).json({ success: false, error: 'The Task id scope could not be read', code: 'IDS_SCOPE_FAILED', errorId });
  }
});

/**
 * GET /tasks/aggregates — one cheap grouped read for the filtered scope
 * (design 986be411 §5, candidate A3): per-status totals always; per-project
 * counts/progress with groupBy=project (map far-zoom hubs, archive badge,
 * column headers all read the same numbers). Counts are computed over the
 * GRANT-NARROWED id set — a count is a disclosure too.
 * NOTE: Must be BEFORE /:id route to avoid being caught by wildcard.
 */
router.get('/aggregates', async (req: Request, res: Response): Promise<void> => {
  try {
    const parseList = (value: unknown, fallback: string[] = []): string[] => {
      if (Array.isArray(value)) return value.flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
      if (typeof value === 'string') return value.split(',').map(v => v.trim()).filter(Boolean);
      return fallback;
    };
    const KNOWN_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];
    const statuses = parseList(req.query.statuses, KNOWN_STATUSES);
    const unknown = statuses.filter(status => !KNOWN_STATUSES.includes(status));
    if (statuses.length === 0 || unknown.length > 0) {
      res.status(400).json({ success: false, error: `statuses must name known states only (unknown: ${unknown.join(', ') || 'none given'})` });
      return;
    }
    const groupBy = req.query.groupBy === undefined ? 'status' : String(req.query.groupBy);
    if (groupBy !== 'status' && groupBy !== 'project') {
      res.status(400).json({ success: false, error: 'groupBy must be status or project' });
      return;
    }
    const includeArchived = req.query.includeArchived === undefined
      ? statuses.includes('archived')
      : String(req.query.includeArchived) === 'true';
    const ownership = buildBoardOwnershipFilters(
      req.query as Record<string, unknown>,
      (req as AuthRequest).principal?.id ?? null
    );
    if (ownership.__empty) {
      res.json({ success: true, statuses: {}, ...(groupBy === 'project' ? { projects: [] } : {}), total: 0 });
      return;
    }
    const { __empty, ...ownershipFilters } = ownership;
    const rows = await taskManager.queryScopeRows(statuses, {
      q: req.query.q as string | undefined,
      projects: parseList(req.query.projects),
      phaseIds: parseList(req.query.phaseIds).map((value) => (value === 'null' ? null : value)),
      priorities: parseList(req.query.priorities),
      tags: parseList(req.query.tags),
      includeArchived,
      ...ownershipFilters,
    });
    const authorizedRows = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      rows,
      (row: { id: string }) => ({ type: 'task', id: row.id }),
    );
    const statusCounts: Record<string, number> = {};
    for (const row of authorizedRows) statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
    const payload: Record<string, unknown> = { success: true, statuses: statusCounts, total: authorizedRows.length };
    if (groupBy === 'project') {
      const byProject = new Map<string, { project: string | null; total: number; byStatus: Record<string, number> }>();
      for (const row of authorizedRows) {
        const key = row.project ?? '';
        const bucket = byProject.get(key) ?? { project: row.project, total: 0, byStatus: {} };
        bucket.total += 1;
        bucket.byStatus[row.status] = (bucket.byStatus[row.status] ?? 0) + 1;
        byProject.set(key, bucket);
      }
      payload.projects = [...byProject.values()]
        .map(bucket => ({
          ...bucket,
          // Progress over the non-archived population: archived rows are an
          // attic, not remaining work.
          progress: (() => {
            const active = bucket.total - (bucket.byStatus['archived'] ?? 0);
            return active > 0 ? Number((((bucket.byStatus['completed'] ?? 0) / active)).toFixed(4)) : 0;
          })(),
        }))
        .sort((a, b) => b.total - a.total);
    }
    res.json(payload);
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error reading task aggregates:', err);
    res.status(500).json({ success: false, error: 'The Task aggregates could not be read', code: 'AGGREGATES_FAILED', errorId });
  }
});

/**
 * A Task's Subtask progress as the graph read sends it: done of total and,
 * when the read counted them, the Subtasks in each state (E795: the map card
 * draws Task detail's segmented bar). Null when the Task has no Subtasks.
 */
function graphProgress(
  bar: { done: number; total: number; byStatus?: Record<string, number> } | undefined,
): { done: number; total: number; byStatus?: Record<string, number> } | null {
  if (!bar || bar.total <= 0) return null;
  return { done: bar.done, total: bar.total, ...(bar.byStatus ? { byStatus: bar.byStatus } : {}) };
}

/** The per-state counts in a stable order, for the graph ETag. */
function progressStatusSignature(byStatus: Record<string, number> | undefined): string {
  if (!byStatus) return '';
  return Object.keys(byStatus).sort().map(status => `${status}=${byStatus[status]}`).join(';');
}

/**
 * GET /tasks/graph — the Map's bulk read (design 986be411 §5, candidate A3;
 * seed 0ddaaf74): compact nodes + edges for the filtered scope in a FIXED
 * number of queries (one scope read, one dependency-edge read, one
 * knowledge-edge read — no N+1). LOD is enumerated: 'task' returns tiles and
 * both edge families (dependencies solid, knowledge dashed — edges only
 * BETWEEN authorized in-scope nodes); 'project' returns aggregate hubs.
 * Caching: a strong ETag over the authorized scope (If-None-Match → 304) and
 * an optional updatedSince delta (strict ISO 8601, the same encoding
 * generatedAt emits). A delta carries fullCount so a client can detect
 * deletions and fall back to a full refetch — v1 emits no tombstones.
 * NOTE: Must be BEFORE /:id route to avoid being caught by wildcard.
 */
router.get('/graph', async (req: Request, res: Response): Promise<void> => {
  try {
    const parseList = (value: unknown, fallback: string[] = []): string[] => {
      if (Array.isArray(value)) return value.flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
      if (typeof value === 'string') return value.split(',').map(v => v.trim()).filter(Boolean);
      return fallback;
    };
    const KNOWN_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];
    const rawIncludeArchived = req.query.includeArchived === undefined
      ? undefined
      : String(req.query.includeArchived) === 'true';
    const defaultStatuses = rawIncludeArchived
      ? KNOWN_STATUSES
      : ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed'];
    const statuses = parseList(req.query.statuses, defaultStatuses);
    const unknown = statuses.filter(status => !KNOWN_STATUSES.includes(status));
    if (statuses.length === 0 || unknown.length > 0) {
      res.status(400).json({ success: false, error: `statuses must name known states only (unknown: ${unknown.join(', ') || 'none given'})` });
      return;
    }
    const LOD_LEVELS = ['task', 'project'];
    const lod = req.query.lod === undefined ? 'task' : String(req.query.lod);
    if (!LOD_LEVELS.includes(lod)) {
      res.status(400).json({ success: false, error: `lod must be one of: ${LOD_LEVELS.join(', ')}` });
      return;
    }
    let updatedSince: Date | null = null;
    if (req.query.updatedSince !== undefined) {
      const raw = String(req.query.updatedSince);
      // Strict: exactly the encoding generatedAt emits (ISO 8601 UTC with
      // milliseconds) — enumerated acceptance, never a lenient Date parse.
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw) || Number.isNaN(Date.parse(raw))) {
        res.status(400).json({ success: false, error: 'updatedSince must be an ISO 8601 UTC timestamp with milliseconds (as generatedAt emits)' });
        return;
      }
      updatedSince = new Date(raw);
    }
    const includeArchived = rawIncludeArchived ?? statuses.includes('archived');
    const ownership = buildBoardOwnershipFilters(
      req.query as Record<string, unknown>,
      (req as AuthRequest).principal?.id ?? null
    );
    if (ownership.__empty) {
      res.json({ success: true, lod, nodes: [], edges: [], generatedAt: new Date().toISOString(), fullCount: 0 });
      return;
    }
    const { __empty, ...ownershipFilters } = ownership;
    const hasExplicitStatuses = req.query.statuses !== undefined;
    const projectFilters = parseList(req.query.projects);
    const hasExplicitProjectFilter = projectFilters.length > 0;
    const scopeFilters = {
      q: req.query.q as string | undefined,
      projects: projectFilters,
      phaseIds: parseList(req.query.phaseIds).map((value) => (value === 'null' ? null : value)),
      priorities: parseList(req.query.priorities),
      tags: parseList(req.query.tags),
      includeArchived,
      ...ownershipFilters,
    };
    const wantsArchivedFinished = !includeArchived
      && !statuses.includes('archived')
      && (!hasExplicitStatuses || statuses.includes('completed'))
      && typeof taskManager.queryArchivedFinishedScopeRows === 'function';
    const [rows, archivedCandidateRows] = await Promise.all([
      taskManager.queryScopeRows(statuses, scopeFilters),
      wantsArchivedFinished
        ? taskManager.queryArchivedFinishedScopeRows({
            ...scopeFilters,
            includeArchived: false,
            excludeArchivedProjects: !hasExplicitProjectFilter,
          })
        : Promise.resolve([]),
    ]);
    const [authorizedRows, authorizedArchivedRows] = await Promise.all([
      filterAuthorizedResources(
        req as AuthRequest,
        'read',
        rows,
        (row: { id: string }) => ({ type: 'task', id: row.id }),
      ),
      archivedCandidateRows.length > 0
        ? filterAuthorizedResources(
            req as AuthRequest,
            'read',
            archivedCandidateRows,
            (row: { id: string }) => ({ type: 'task', id: row.id }),
          )
        : Promise.resolve([]),
    ]);
    const fullCount = authorizedRows.length;
    // Edge families are read BEFORE the conditional return: a knowledge edge
    // can be added by the production reference path without rotating either
    // Task's updated_at, so a validator built from node state alone would
    // serve a stale 304 (review 3475a71e B1). The ETag covers node
    // membership, the newest update AND both sorted edge sets.
    const authorizedIds = authorizedRows.map(row => row.id);
    let dependencyEdges: Array<{ from: string; to: string }> = [];
    let knowledgeEdges: Array<{ from: string; to: string }> = [];
    // Phase identity for the Map's band chips (card 8645e81c, design
    // 77950a97 §3): read with the edge families, BEFORE the conditional
    // 304 return, so the validator below covers it too — a phase rename or
    // goal edit must not be served from a stale cached graph.
    let phases: Array<{ id: string; name: string; goal: string | null; projectId: string; position: number }> = [];
    // §3 taxonomy data: progress for the tile bar, linked reports for the
    // report pills. Read with the edge families, BEFORE the 304 return, so
    // the validator covers them too.
    let progress: Array<{ taskId: string; done: number; total: number; byStatus?: Record<string, number> }> = [];
    let reports: Array<{ id: string; taskId: string; title: string }> = [];
    if (lod === 'task') {
      const referencedPhaseIds = [...new Set(
        authorizedRows.map(row => row.phaseId).filter((id): id is string => Boolean(id))
      )];
      const [dependency, knowledge, phaseRows, progressRows, reportRows] = await Promise.all([
        taskManager.queryDependencyEdges(authorizedIds),
        taskManager.queryKnowledgeEdges(authorizedIds),
        taskManager.queryPhaseSummaries(referencedPhaseIds),
        taskManager.queryTaskProgress(authorizedIds),
        taskManager.queryLinkedReports(authorizedIds),
      ]);
      dependencyEdges = dependency;
      knowledgeEdges = knowledge;
      progress = progressRows;
      // A Report carries its own grants: authorize every row rather than
      // inheriting visibility from the Task that cites it.
      reports = await filterAuthorizedResources(
        req as AuthRequest,
        'read',
        reportRows,
        (report: { id: string }) => ({ type: 'report', id: report.id }),
      );
      // Phases carry an explicit restricted-access policy (owner ruling
      // 44ee41f2), so each one goes through the SAME authorization
      // predicate as the nodes — never inferred from a visible Task. It is
      // the one Phase read decision every Phase list asks (card bdf7b876).
      phases = await filterReadablePhases(req as AuthRequest, phaseRows);
    }
    let newestUpdate = '';
    for (const row of authorizedRows) if (row.updated > newestUpdate) newestUpdate = row.updated;
    const edgeSignature = [
      dependencyEdges.map(edge => `d:${edge.from}>${edge.to}`).sort().join(','),
      knowledgeEdges.map(edge => `k:${edge.from}>${edge.to}`).sort().join(','),
    ].join('|');
    // Phase name/goal/position are rendered state that no Task's updated_at
    // rotates, so they join the validator exactly like the edge sets did
    // (the review 3475a71e B1 lesson).
    const phaseSignature = phases
      .map(phase => `p:${phase.id}:${phase.name}:${phase.goal ?? ''}:${phase.position}`)
      .sort().join(',');
    // Progress, liveness and report membership are rendered state that no
    // task's updated_at necessarily rotates — a subtask ticking over or an
    // agent picking a task up must not be served from a stale cache.
    const taxonomySignature = [
      // E795: the per-state counts are drawn too, so a Subtask moving from in
      // progress to review (done unchanged) must rotate the validator as well.
      progress.map(row => `g:${row.taskId}:${row.done}/${row.total}:${progressStatusSignature(row.byStatus)}`).sort().join(','),
      // The title is rendered (pill tooltip + accessible name), so a
      // title-only edit MUST rotate the validator. Length-prefixed because
      // free text may contain the ':' and ',' that delimit these fields.
      reports.map(row => {
        const title = row.title ?? '';
        return `r:${row.taskId}:${row.id}:${title.length}:${title}`;
      }).sort().join(','),
      authorizedRows.map(row => `a:${row.id}:${row.agent ?? ''}`).sort().join(','),
    ].join('|');
    const archivedFinishedSignature = authorizedArchivedRows
      .map(row => `af:${row.id}:${row.project ?? ''}:${row.phaseId ?? ''}:${row.updated}`)
      .sort()
      .join(',');
    const etagSource = `${lod}:${fullCount}:${newestUpdate}:${authorizedIds.slice().sort().join(',')}:${edgeSignature}:${phaseSignature}:${taxonomySignature}:${archivedFinishedSignature}`;
    const etag = `"g-${createHash('sha256').update(etagSource).digest('hex').slice(0, 32)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.setHeader('ETag', etag);
    const generatedAt = new Date().toISOString();
    if (lod === 'project') {
      const byProject = new Map<string, {
        project: string | null;
        total: number;
        byStatus: Record<string, number>;
        archivedFinished: number;
        archivedAbandoned: number;
      }>();
      for (const row of authorizedRows) {
        const key = row.project ?? '';
        const bucket = byProject.get(key) ?? {
          project: row.project, total: 0, byStatus: {}, archivedFinished: 0, archivedAbandoned: 0,
        };
        bucket.total += 1;
        bucket.byStatus[row.status] = (bucket.byStatus[row.status] ?? 0) + 1;
        if (row.status === 'archived') {
          if (row.archiveDisposition === 'abandoned') bucket.archivedAbandoned += 1;
          else bucket.archivedFinished += 1;
        }
        byProject.set(key, bucket);
      }
      for (const row of authorizedArchivedRows) {
        const key = row.project ?? '';
        const bucket = byProject.get(key) ?? {
          project: row.project, total: 0, byStatus: {}, archivedFinished: 0, archivedAbandoned: 0,
        };
        bucket.total += 1;
        bucket.archivedFinished += 1;
        bucket.byStatus['archived'] = (bucket.byStatus['archived'] ?? 0) + 1;
        byProject.set(key, bucket);
      }
      const nodes = [...byProject.values()].map(bucket => ({
        kind: 'project' as const,
        project: bucket.project,
        total: bucket.total,
        byStatus: bucket.byStatus,
        progress: (() => {
          const done = (bucket.byStatus['completed'] ?? 0) + bucket.archivedFinished;
          const denom = bucket.total - bucket.archivedAbandoned;
          return denom > 0 ? Number((done / denom).toFixed(4)) : 0;
        })(),
      })).sort((a, b) => b.total - a.total);
      res.json({ success: true, lod, nodes, edges: [], generatedAt, fullCount });
      return;
    }
    const archivedFinishedByScope = new Map<string, { project: string | null; phaseId: string | null; count: number }>();
    for (const row of authorizedArchivedRows) {
      const key = `${row.project ?? ''}\u0000${row.phaseId ?? ''}`;
      const existing = archivedFinishedByScope.get(key);
      if (existing) existing.count += 1;
      else archivedFinishedByScope.set(key, { project: row.project, phaseId: row.phaseId, count: 1 });
    }
    const archivedFinished = [...archivedFinishedByScope.values()].sort((a, b) =>
      (a.project ?? '').localeCompare(b.project ?? '') || (a.phaseId ?? '').localeCompare(b.phaseId ?? ''));
    const deltaRows = updatedSince
      ? authorizedRows.filter(row => new Date(row.updated).getTime() > updatedSince!.getTime())
      : authorizedRows;
    // Tasks whose PROGRESS moved without their row moving. Only asked for on a
    // delta read, and only over ids already authorized above.
    const progressChangedIds = updatedSince
      ? await taskManager.queryProgressChangedSince(authorizedIds, updatedSince)
      : [];
    res.json({
      success: true,
      lod,
      nodes: deltaRows.map(row => {
        const bar = progress.find(entry => entry.taskId === row.id);
        return {
          id: row.id, title: row.title, status: row.status, priority: row.priority,
          project: row.project, phaseId: row.phaseId, updated: row.updated,
          // Coarse liveness only: the agent's NAME answers "who is working
          // on this now" without disclosing session internals.
          agent: row.agent ?? null,
          progress: graphProgress(bar),
          ...(row.status === 'archived' && row.archiveDisposition ? { archiveDisposition: row.archiveDisposition } : {}),
        };
      }),
      edges: [
        ...dependencyEdges.map(edge => ({ ...edge, kind: 'dependency' as const })),
        ...knowledgeEdges.map(edge => ({ ...edge, kind: 'knowledge' as const })),
      ],
      // Keyed identity rather than a field repeated on every node: one row
      // per phase keeps the delta payload small at estate scale.
      phases,
      reports,
      ...(archivedFinished.length > 0 || (updatedSince && wantsArchivedFinished) ? { archivedFinished } : {}),
      generatedAt,
      fullCount,
      // PROGRESS is the one fact a delta keyed on tasks.updated_at cannot
      // carry: subtasks is a separate table with its own updated_at and no
      // trigger writing back to tasks. Optional actor badges remain empty
      // until a lawful current identity source is available.
      //
      // Scoped to the tasks whose subtasks actually moved. Walking the whole
      // scope would make a delta nearly the size of a full read, on the one
      // surface whose design exists for estate scale.
      ...(updatedSince && progressChangedIds.length ? {
        taxonomy: progressChangedIds.map((id: string) => {
          const bar = progress.find(entry => entry.taskId === id);
          return {
            id,
            progress: graphProgress(bar),
          };
        }),
      } : {}),
      ...(updatedSince ? { deltaOf: updatedSince.toISOString() } : {}),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error reading task graph:', err);
    res.status(500).json({ success: false, error: 'The Task graph could not be read', code: 'GRAPH_FAILED', errorId });
  }
});

/**
 * GET /tasks/current
 * Most recently updated in-progress task from the authoritative board.
 * NOTE: Must be BEFORE /:id route to avoid being caught by wildcard
 */
router.get('/current', async (req: Request, res: Response): Promise<void> => {
  try {
    const candidates = await taskManager.queryTasks({ status: 'in-progress' });
    const visible = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      candidates,
      (candidate: any) => ({ type: 'task', id: candidate.id }),
    );
    const task = visible[0] ?? null;
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, task),
      taskId: task?.id ?? null,
      hasCurrentTask: Boolean(task),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error loading current task:', err);
    res.status(500).json({ success: false, error: 'The current task could not be read', code: 'CURRENT_TASK_READ_FAILED', errorId });
  }
});

/**
 * POST /tasks/orchestration/:id/claim
 * Compare-and-set claim with dependency and active resource lease checks.
 */
router.post('/orchestration/:id/claim', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectImplementationAgentOrchestratorAction(req, res, 'claim scheduler work')) return;
    const { snapshotUpdatedAt, harness, resourceKey, sessionKey, ttlSeconds, metadata } = req.body || {};
    if (!snapshotUpdatedAt || !['hermes', 'openclaw'].includes(harness) || !resourceKey) {
      res.status(400).json({ success: false, error: 'snapshotUpdatedAt, harness, and resourceKey are required' });
      return;
    }
    const claim = await taskOrchestrationService.claimReadyTask({
      taskId: req.params.id,
      snapshotUpdatedAt,
      harness,
      resourceKey,
      sessionKey,
      ttlSeconds,
      metadata,
      // RH-P3.C3: the acting identity, so the service can apply the ratified
      // claimant-is-not-verifier refusal (§2.6.4). Every authenticated route
      // has one by the time it reaches here; the service treats a missing
      // one as "no identity to compare", never as an exemption.
      claimantPrincipalId: (req as AuthRequest).principal?.id ?? null,
      actor: requestActor(req),
    });
    res.status(claim.acquired ? 201 : 200).json({ success: true, ...claim });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof OrchestrationConflictError) {
      res.status(err.code === 'TASK_NOT_FOUND' ? 404 : 409).json({ success: false, code: err.code, error: err.message });
      return;
    }
    if (err instanceof RequestFaultError) {
      res.status(err.status).json(requestFaultBody(err));
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error claiming orchestration task:', err);
    res.status(500).json({ success: false, error: 'The orchestration claim failed', code: 'ORCHESTRATION_CLAIM_FAILED', errorId });
  }
});

router.post('/orchestration/:id/lease/:leaseId/heartbeat', async (req: Request, res: Response): Promise<void> => {
  try {
    const lease = await taskOrchestrationService.heartbeatLease(
      req.params.id,
      req.params.leaseId,
      req.body?.sessionKey,
      req.body?.ttlSeconds,
      (req as AuthRequest).authorizationActor ?? actorFromRequest(req as AuthRequest),
    );
    // AZ-29 (RH-P3.AZ-S5, design §8.4): the EXPLICIT lease renewal is the
    // one act that extends a bound Agent's credential expiry (re-up to
    // NOW + mint-time max-age). Blocked extensions (revoked warrant,
    // terminal task) never fail the heartbeat — the credential runway just
    // stops growing, durably audited.
    let credentialExtension: { extended: boolean; blockedReason: string | null } | undefined;
    const acting = (req as AuthRequest).principal;
    if (acting?.kind === 'agent') {
      credentialExtension = await agentLifecycleService.extendOnLeaseRenewal(
        acting.id, req.params.id, auditActorFromRequest(req as AuthRequest));
    }
    res.json({ success: true, lease, ...(credentialExtension ? { credentialExtension } : {}) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof OrchestrationConflictError) {
      res.status(409).json({ success: false, code: err.code, error: err.message });
      return;
    }
    if (err instanceof RequestFaultError) {
      res.status(err.status).json(requestFaultBody(err));
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error heartbeating the lease:', err);
    res.status(500).json({ success: false, code: 'LEASE_HEARTBEAT_FAILED', error: 'The lease heartbeat failed', errorId });
  }
});

router.post('/orchestration/:id/lease/:leaseId/release', async (req: Request, res: Response): Promise<void> => {
  try {
    const status = req.body?.status === 'failed' ? 'failed' : 'released';
    const lease = await taskOrchestrationService.releaseLease(
      req.params.id,
      req.params.leaseId,
      status,
      req.body?.failureReason,
    );
    res.json({ success: true, lease });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof OrchestrationConflictError) {
      res.status(409).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error releasing the lease:', err);
    res.status(500).json({ success: false, code: 'LEASE_RELEASE_FAILED', error: 'The lease could not be released', errorId });
  }
});

/**
 * POST /tasks/reviewer/:id/run
 * Run the structured Verifier. Dry-run is guaranteed to skip task/history and
 * notification mutations inside TaskReviewerService.
 */
router.post('/reviewer/:id/run', async (req: Request, res: Response): Promise<void> => {
  try {
    if (await rejectNonReviewerAction(req, res, 'run the independent Verifier')) return;
    const outcome = await taskReviewerService.runReview(req.params.id, {
      dryRun: req.body?.dryRun === true,
      triggeredBy: req.body?.triggeredBy || 'user',
      actor: reportContextActor(req),
    });
    res.json({ success: true, dryRun: req.body?.dryRun === true, outcome });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error running the Verifier:', err);
    res.status(500).json({ success: false, code: 'VERIFIER_RUN_FAILED', error: 'The Verifier could not be run', errorId });
  }
});

/**
 * POST /tasks/reviewer/:id/reject
 * Record a structured independent rejection and bounded retry/escalation.
 */
router.post('/reviewer/:id/escalate', async (req: Request, res: Response): Promise<void> => {
  try {
    if (await rejectNonReviewerAction(req, res, 'escalate tasks')) return;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) {
      res.status(400).json({ success: false, error: 'Escalation reason is required' });
      return;
    }
    const task = await taskReviewerService.escalateTask(req.params.id, reason, {
      feedActor: requestActor(req),
    });
    await auditService.record({
      action: 'task.review.escalate',
      actor: auditActorFromRequest(req as AuthRequest),
      resourceType: 'task',
      resourceId: req.params.id,
      metadata: { reason, previousStatus: 'review', status: 'stuck' },
    }).catch(() => undefined);
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, task), decision: 'escalate' });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error escalating task:', err);
    res.status(500).json({ success: false, code: 'VERIFIER_ESCALATE_FAILED', error: 'The Task could not be escalated', errorId });
  }
});

router.post('/reviewer/:id/reject', async (req: Request, res: Response): Promise<void> => {
  try {
    if (await rejectNonReviewerAction(req, res, 'reject tasks')) return;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) {
      res.status(400).json({ success: false, error: 'Reject reason is required' });
      return;
    }
    const outcome = await taskReviewerService.rejectTask(req.params.id, reason, {
      triggeredBy: req.body?.triggeredBy || 'user',
      // Card 5854f0d6, round 2: the Verifier's manual rejection is theirs in the feed.
      feedActor: requestActor(req),
    });
    res.json({ success: true, outcome });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error rejecting the Verifier task:', err);
    res.status(500).json({ success: false, code: 'VERIFIER_REJECT_FAILED', error: 'The Verifier rejection could not be applied', errorId });
  }
});

/**
 * POST /tasks/:id/notifications/deliver
 * Reserve and deliver an operator notification through the durable receipt
 * ledger. Scheduler callers must not complete dedup before this returns a
 * transport receipt.
 */
router.post('/:id/notifications/deliver', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectImplementationAgentOrchestratorAction(req, res, 'deliver operator notifications')) return;
    const allowedKinds: TaskNotificationKind[] = ['review-escalation', 'blocked-human', 'stale', 'review'];
    const kind = req.body?.kind as TaskNotificationKind;
    const stateVersion = typeof req.body?.stateVersion === 'string' ? req.body.stateVersion.trim() : '';
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!allowedKinds.includes(kind) || !stateVersion || !message) {
      res.status(400).json({ success: false, error: 'kind, stateVersion, and message are required' });
      return;
    }
    const task = await taskManager.getTask(req.params.id);
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    const destination = task.discordThreadId || discordThreadService.getSystemNotificationChannelId();
    if (!destination) {
      res.status(409).json({ success: false, error: 'No configured task-thread or system notification destination' });
      return;
    }
    const result = await taskNotificationService.deliver({
      taskId: task.id,
      kind,
      stateVersion,
      destination,
      message,
    });
    res.status(result.status === 'failed' ? 503 : 200).json({
      success: result.status !== 'failed',
      ...result,
    });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    const errorId = logCaughtFailure('[Tasks API] Durable notification delivery failed:', error);
    res.status(500).json({ success: false, error: 'Durable notification delivery failed', code: 'NOTIFICATION_DELIVERY_FAILED', errorId });
  }
});

/**
 * GET /tasks/next
 * Next auto-start task in the todo queue (todo + autoStart + not blocked).
 *
 * ROUTE ORDER MATTERS: 'next' and 'current' are reserved
 * static path segments. Express matches routes in registration order, so
 * every literal route MUST be registered BEFORE the '/:id' wildcard below —
 * otherwise '/:id' swallows the request and rejectInvalidTaskIdParam()
 * returns 400 INVALID_TASK_ID (this is exactly what broke `relayhall next`).
 * Covered by the route-registration-order test in taskLifecycleGates.test.ts.
 */
router.get('/next', async (req: Request, res: Response): Promise<void> => {
  try {
    const queue = await taskManager.getAutoStartQueue();
    const visibleQueue = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      queue,
      (task: any) => ({ type: 'task', id: task.id }),
    );
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, visibleQueue[0] || null),
      queueLength: visibleQueue.length,
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error getting next task:', err);
    res.status(500).json({
      success: false,
      error: 'The next task could not be read',
      code: 'NEXT_TASK_READ_FAILED',
      errorId
    });
  }
});

/**
 * GET /tasks/:id/timeline
 * Returns durable task/session timeline entries, including legacy fallbacks.
 */
router.get('/operating-contract', (_req: Request, res: Response): void => {
  res.json({
    success: true,
    schema: TASK_ELEMENT_INPUT_SCHEMA,
    compiled: compileTaskOperatingContract(),
  });
});

router.get('/:id/content-consent', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const result = await taskContentConsentService.getReadableContentConsentRecords(
      consentCallerOf(req),
      req.params.id,
    );
    if (!result) {
      sendApiError(res, 404, 'TASK_CONTENT_CONSENT_NOT_FOUND', 'Task content consent record not found');
      return;
    }
    res.json({ success: true, ...result });
  } catch (err) {
    const errorId = logCaughtFailure('[Tasks API] Error reading task content consent:', err);
    sendApiError(res, 500, 'CONTENT_CONSENT_READ_FAILED', 'Could not read task content consent record', undefined, { errorId });
  }
});

router.post('/:id/content-consent/discard', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const allowed = new Set(['role', 'field']);
    const unknown = Object.keys(body).find((k) => !allowed.has(k));
    if (unknown) {
      const code = SERVER_WRITTEN_CONSENT_KEYS.has(unknown) ? 'SERVER_WRITTEN_FIELD' : 'UNKNOWN_FIELD';
      sendApiError(res, 400, code, `Unsupported field '${unknown}'`, undefined, { field: unknown });
      return;
    }
    let role: ConsentRole | undefined;
    if (body.role !== undefined && body.role !== null) {
      if (typeof body.role !== 'string' || !CONSENT_ROLES.includes(body.role as ConsentRole)) {
        sendApiError(res, 422, 'INVALID_CONSENT_ROLE', 'role must be implementer, shepherd, or verifier', undefined, { field: 'role' });
        return;
      }
      role = body.role as ConsentRole;
    }
    let field: SealedFieldKey | undefined;
    if (body.field !== undefined && body.field !== null) {
      if (typeof body.field !== 'string' || !SEALED_FIELD_KEYS.includes(body.field as SealedFieldKey)) {
        sendApiError(res, 422, 'INVALID_SEALED_FIELD', 'Unknown sealed field name', undefined, { field: 'field' });
        return;
      }
      field = body.field as SealedFieldKey;
    }
    const result = await taskContentConsentService.discardOldKeptText(
      consentCallerOf(req),
      req.params.id,
      { role, field },
      auditActorFromRequest(req as AuthRequest),
    );
    res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error discarding kept consent text:', err);
    sendApiError(res, 500, 'CONTENT_CONSENT_DISCARD_FAILED', 'Could not discard kept consent text', undefined, { errorId });
  }
});

router.post('/:id/content-confirm', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const allowed = new Set(['consentDigests', 'role', 'fields']);
    const unknown = Object.keys(body).find((k) => !allowed.has(k));
    if (unknown) {
      const code = SERVER_WRITTEN_CONSENT_KEYS.has(unknown) ? 'SERVER_WRITTEN_FIELD' : 'UNKNOWN_FIELD';
      sendApiError(res, 400, code, `Unsupported field '${unknown}'`, undefined, { field: unknown });
      return;
    }
    let role: ConsentRole | undefined;
    if (body.role !== undefined && body.role !== null) {
      if (typeof body.role !== 'string' || !CONSENT_ROLES.includes(body.role as ConsentRole)) {
        sendApiError(res, 422, 'INVALID_CONSENT_ROLE', 'role must be implementer, shepherd, or verifier', undefined, { field: 'role' });
        return;
      }
      role = body.role as ConsentRole;
    }
    let fields: SealedFieldKey[] | undefined;
    if (body.fields !== undefined && body.fields !== null) {
      if (!Array.isArray(body.fields) || body.fields.length === 0) {
        sendApiError(res, 422, 'INVALID_SEALED_FIELD', 'fields must be a non-empty array of sealed field names', undefined, { field: 'fields' });
        return;
      }
      for (const f of body.fields) {
        if (typeof f !== 'string' || !SEALED_FIELD_KEYS.includes(f as SealedFieldKey)) {
          sendApiError(res, 422, 'INVALID_SEALED_FIELD', 'Unknown sealed field name', undefined, { field: 'fields' });
          return;
        }
      }
      fields = body.fields as SealedFieldKey[];
    }
    const result = await taskContentConsentService.confirmContentChanges(
      consentCallerOf(req),
      req.params.id,
      { consentDigests: body.consentDigests, role, fields },
      auditActorFromRequest(req as AuthRequest),
    );
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendContentConsentFault(res, err)) return;
    if (err instanceof RequestFaultError) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error confirming content consent:', err);
    sendApiError(res, 500, 'CONTENT_CONSENT_CONFIRM_FAILED', 'Could not confirm task content consent', undefined, { errorId });
  }
});

router.get('/:id/stream', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const entries = await taskElementService.listStream(req.params.id, taskElementActor(req));
    res.json({ success: true, taskId: req.params.id, entries });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

// Telemetry design v3 section 4.3 item 4: one Task's linked agent sessions, a
// page at a time (limit 1-200, default 50; offset; includeFinished, default
// true), with totals over every session considered. The Task is read-gated
// (an unreadable Task is the same 404 as a missing one) and every link is
// narrowed to the viewer's telemetry scope, exactly as session-activity.
router.get('/:id/sessions', pollReadCache('task-sessions'), async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidTaskIdParam(req.params.id, res)) return;
  const allowedKeys = new Set(['includeFinished', 'limit', 'offset']);
  const query = req.query as Record<string, unknown>;
  const single = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
  const limitRaw = single(query.limit);
  const offsetRaw = single(query.offset);
  const finishedRaw = single(query.includeFinished);
  const limit = limitRaw === undefined ? TASK_SESSIONS_DEFAULT_LIMIT : Number(limitRaw);
  const offset = offsetRaw === undefined ? 0 : Number(offsetRaw);
  if (Object.keys(query).some(key => !allowedKeys.has(key))
    || !Number.isInteger(limit) || limit < 1 || limit > TASK_SESSIONS_MAX_LIMIT
    || !Number.isInteger(offset) || offset < 0
    || (finishedRaw !== undefined && finishedRaw !== 'true' && finishedRaw !== 'false')) {
    res.status(400).json({
      success: false, code: 'INVALID_TASK_SESSIONS_QUERY',
      error: `limit must be 1-${TASK_SESSIONS_MAX_LIMIT}, offset a whole number, includeFinished true or false`,
    });
    return;
  }
  try {
    const authReq = req as AuthRequest;
    const taskId = req.params.id.toLowerCase();
    const allowed = await filterAuthorizedResources(authReq, 'read', [taskId], id => ({ type: 'task', id }));
    if (allowed.length === 0) {
      res.status(404).json({ success: false, code: 'TASK_NOT_FOUND', error: 'Task not found' });
      return;
    }
    const viewerScope = telemetryReadScopeFor(authReq.authorizationActor ?? actorFromRequest(authReq));
    const detail = scopesSatisfy(authReq.scopes, requiredScopeFor('GET', '/telemetry/sessions'));
    const observedAt = new Date();
    const list = await taskSessionActivityService.sessionsForTask(viewerScope, taskId, {
      detail, now: observedAt, includeFinished: finishedRaw !== 'false', limit, offset,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, observedAt: observedAt.toISOString(), staleAfterMs: TELEMETRY_STALE_MS, ...list });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Task sessions read failed:', err);
    res.status(503).json({ success: false, code: 'TASK_SESSION_ACTIVITY_UNAVAILABLE', error: 'Task sessions could not be read', errorId });
  }
});

router.get('/:id/references', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    // Card 1528ae7b: a report Reference is listed only when the caller may read its Report.
    const references = await taskElementService.listReferences(
      req.params.id, (req as AuthRequest).principal ? taskElementActor(req) : null, req as AuthRequest);
    res.json({ success: true, taskId: req.params.id, references });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

router.get('/:id/timeline', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) {
      return;
    }

    const task = await taskManager.getTask(req.params.id);
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }

    // C1 (RH-UI.7, design 3cdf6e65 §4.1): merged four-source timeline with
    // filter + keyset pagination. Additive over the legacy shape — events[]
    // keeps the fields the live modal reads; new fields ride alongside.
    const filterParam = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    if (filterParam !== 'all' && filterParam !== 'handover' && filterParam !== 'system') {
      sendApiError(res, 400, 'INVALID_FILTER', "filter must be 'all', 'handover' or 'system'");
      return;
    }
    const limitRaw = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : NaN;
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
    const before = typeof req.query.before === 'string' && req.query.before ? req.query.before : null;
    if (before && !decodeCursor(before)) {
      sendApiError(res, 400, 'INVALID_CURSOR', 'before must be a cursor previously returned as nextCursor');
      return;
    }

    // Per-source degradation (§4.1): a failed source is reported in
    // sourcesUnavailable while the merged remainder returns.
    let streamRows: any[] | Error;
    let streamSourceErrorId: string | null = null;
    try {
      streamRows = await taskElementService.listStream(task.id, taskElementActor(req));
    } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
      streamSourceErrorId = logCaughtFailure('[Tasks API] timeline stream source failed:', err);
      streamRows = err instanceof Error ? err : new Error('stream source failed');
    }
    let historyRows: any[] | Error;
    let historySourceErrorId: string | null = null;
    try {
      historyRows = await unifiedTaskTimeline.listHistoryNotInStream(task.id);
    } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
      historySourceErrorId = logCaughtFailure('[Tasks API] timeline history source failed:', err);
      historyRows = err instanceof Error ? err : new Error('history source failed');
    }

    const result = unifiedTaskTimeline.merge(task as any, streamRows, historyRows, {
      filter: filterParam as TimelineFilter,
      before,
      limit,
    });
    res.json({
      success: true,
      taskId: task.id,
      filter: filterParam,
      events: result.events,
      sourcesUnavailable: result.sourcesUnavailable,
      nextCursor: result.nextCursor,
      ...(streamSourceErrorId || historySourceErrorId ? {
        sourceErrorIds: {
          ...(streamSourceErrorId ? { stream: streamSourceErrorId } : {}),
          ...(historySourceErrorId ? { history: historySourceErrorId } : {}),
        },
      } : {}),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error getting task timeline:', err);
    res.status(500).json({
      success: false,
      error: 'The task timeline could not be read',
      code: 'TASK_TIMELINE_READ_FAILED',
      errorId,
    });
  }
});

async function reviewControlActorOf(req: AuthRequest, taskId: string): Promise<ReviewControlActor> {
  const authActor = req.authorizationActor ?? actorFromRequest(req);
  const links = req.delegationLinks ?? [];
  const first = links[0] ?? null;
  const mainConnector = Boolean(req.credentialAuthority?.ownerControl);
  const accountPrincipalId = req.credentialAuthority?.accountPrincipalId ?? null;
  let accountHandle: string | null = null;
  if (mainConnector && accountPrincipalId) {
    const row = (await pool.query('SELECT handle FROM principals WHERE id = $1', [accountPrincipalId])).rows[0];
    accountHandle = row?.handle ? String(row.handle) : null;
  }
  const [ownerOrAdmin, readRes, writeRes, taskRow] = await Promise.all([
    hasTaskOwnerOrAdminStanding(req, taskId, 'Task review control'),
    authorizationRepository.authorizePoint(authActor, 'task', taskId, 'read'),
    authorizationRepository.authorizePoint(authActor, 'task', taskId, 'write'),
    pool.query('SELECT verifier_principal_id FROM tasks WHERE id = $1', [taskId]),
  ]);
  const tRow = taskRow.rows[0];
  let canEditCriteria = false;
  if (tRow && authActor.principalId) {
    const verifyRes = await authorizationRepository.authorizePoint(authActor, 'task', taskId, 'verify');
    const isVerifier = Boolean(await verifierStanding(
      pool,
      { id: taskId, verifier_principal_id: tRow.verifier_principal_id ? String(tRow.verifier_principal_id) : null },
      authActor.principalId,
    ));
    canEditCriteria = ownerOrAdmin || (verifyRes.allowed && isVerifier);
  }
  return {
    principalId: authActor.principalId ?? req.principal?.id ?? null,
    handle: req.userId ?? req.principal?.handle ?? authActor.handle ?? 'user',
    kind: first?.kind ?? req.principal?.kind ?? null,
    boundTaskId: first?.boundTaskId ?? null,
    boundTaskRole: first?.boundTaskRole ?? null,
    mainConnector,
    accountPrincipalId,
    accountHandle,
    ownerOrAdmin,
    canRead: readRes.allowed,
    canWrite: writeRes.allowed,
    canEditCriteria,
    auditActor: auditActorFromRequest(req) as unknown as Record<string, unknown>,
    authorization: authActor,
  };
}

async function verifyDispatchActorOf(req: AuthRequest, taskId: string): Promise<VerifyDispatchActor> {
  const rec = await recoveryActorOf(req, taskId);
  return {
    principalId: rec.principalId,
    handle: rec.handle,
    isHuman: rec.isHuman,
    isOwnerOrAdmin: rec.isAccountOwner || rec.isAdmin,
    scopes: rec.scopes,
    authorization: req.authorizationActor ?? actorFromRequest(req),
    auditActor: rec.auditActor,
  };
}

async function recoveryActorOf(req: AuthRequest, taskId: string): Promise<RecoveryActor> {
  const actor = await reviewControlActorOf(req, taskId);
  return {
    principalId: actor.principalId,
    handle: actor.handle,
    isHuman: actor.kind === 'human',
    mainConnector: actor.mainConnector,
    accountPrincipalId: actor.accountPrincipalId,
    accountHandle: actor.accountHandle,
    isAccountOwner: actor.ownerOrAdmin,
    isAdmin: actor.ownerOrAdmin,
    scopes: Array.isArray(req.scopes) ? req.scopes : [],
    auditActor: actor.auditActor ?? undefined,
  };
}

/**
 * GET /tasks/:id/review-controls
 * Card 1f225c9f: explain Stuck origin, blockers, review attempts vs run retries,
 * missing criteria, escalation/extension history, and permitted actions.
 */
router.get('/:id/review-controls', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await reviewControlActorOf(req as AuthRequest, req.params.id);
    const controls = await taskReviewControlService.explain(req.params.id, actor);
    res.json({ success: true, controls });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Review controls could not be read:', err);
    sendApiError(res, 500, 'REVIEW_CONTROLS_READ_FAILED', 'Review controls could not be read', undefined, { errorId });
  }
});

/**
 * GET /tasks/:id/shepherd-recovery
 * Task 1083e8af: read preflight classification, authority, 0..3 attempt counter,
 * remaining blocker, next eligible action, and attempt history. Polling does not count.
 */
router.get('/:id/shepherd-recovery', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await recoveryActorOf(req as AuthRequest, req.params.id);
    const recovery = await taskShepherdRecoveryService.inspect(req.params.id, actor);
    res.json({ success: true, recovery });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error reading Shepherd recovery state:', err);
    sendApiError(res, 500, 'SHEPHERD_RECOVERY_READ_FAILED', 'The Shepherd recovery state could not be read', undefined, { errorId });
  }
});

/**
 * GET /tasks/:id/verify-dispatch
 * Task 89b72105: inspect verification scope (task or single subtask), evidence revision,
 * Codex CLI eligibility checks, interaction with Service Verifier / Native Review, and history.
 */
router.get('/:id/verify-dispatch', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await verifyDispatchActorOf(req as AuthRequest, req.params.id);
    const scopeKind = req.query.scopeKind === 'subtask' ? 'subtask' : 'task';
    const subtaskId = req.query.subtaskId !== undefined ? Number(req.query.subtaskId) : undefined;
    const serviceId = typeof req.query.serviceId === 'string' && req.query.serviceId.trim() ? req.query.serviceId.trim() : undefined;
    const humanApprovalReason = typeof req.query.humanApprovalReason === 'string' ? req.query.humanApprovalReason : undefined;
    const inspected = await taskVerifyDispatchService.inspectTarget(req.params.id, actor, {
      scopeKind,
      subtaskId,
      serviceId,
      humanApprovalReason,
    });
    res.json({ success: true, ...inspected });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error reading verify dispatch state:', err);
    sendApiError(res, 500, 'VERIFY_DISPATCH_READ_FAILED', 'Verify dispatch state could not be read', undefined, { errorId });
  }
});

/**
 * GET /tasks/:id
 * Get a single task by ID
 * NOTE: This wildcard must be AFTER specific routes like /current and /next
 */
router.get('/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) {
      return;
    }

    const task = await taskManager.getTask(req.params.id);
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    
    // Add computed dependency fields (same as list endpoint)
    const blockingTasks = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      await taskManager.getBlockingTasks(task.id),
      (related) => ({ type: 'task', id: related.id }),
    );
    const dependentTasks = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      await taskManager.getDependentTasks(task.id),
      (related) => ({ type: 'task', id: related.id }),
    );
    const blocked = await taskManager.isTaskBlocked(task.id);
    // Display hint only; each disposition repeats current authority under lock.
    const accountClient = await pool.connect();
    let ownerControl = false;
    try { ownerControl = !!await taskAccountControl(accountClient, task.id, requestActor(req)); }
    finally { accountClient.release(); }
    const taskWithDeps = {
      ownerControl,
      ...task,
      successCriteriaAccess: { allowed: await taskSuccessCriteriaService.access(task.id, requestActor(req)) },
      lifecycleAccess: await taskLifecycleAccess(actorFromRequest(req as AuthRequest), {
        ...task,
        projectArchived: task.project
          ? Boolean((await pool.query(
            `SELECT 1 FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1 AND p.status = 'archived'`,
            [task.id],
          )).rows[0])
          : false,
      }, blocked),
      reportMaintenanceAccess: (req as AuthRequest).principal
        ? await taskElementService.taskReportMaintenanceAccess(task.id, taskElementActor(req))
        : {allowed:false,reason:'TASK_REPORT_AUTHORITY_REVOKED'},
      // Review fix RF-2 (E762): may THIS caller record a review-evidence
      // supersession link? Display hint only; the write repeats the check.
      supersessionLinkAccess: (req as AuthRequest).principal
        ? await taskElementService.supersessionLinkAccess(task.id, taskElementActor(req))
        : { allowed: false },
      // Card a5ff4546 (owner ruling E766): may THIS caller add or remove a
      // Dependency of this Task? Display hint only, asked of the same shared
      // stages the two routes pass; each write repeats every check.
      dependencyAccess: await taskDependencyAccess(req as AuthRequest, task.id),
      // Card f3322b25 (E767, design section 2.7): may THIS caller link a
      // Report, and unlink each live one? Display hint only, following
      // supersessionLinkAccess; each write repeats every check.
      reportLinkAccess: (req as AuthRequest).principal
        ? await reportLinkAccessHint(req as AuthRequest, task.id)
        : { link: false, unlink: {} },
      // Card b3d8b1d5 (RELAYHAL-13): may THIS caller change the Shepherd or
      // set the Verifier? Display hint only, asked of the roles door's own
      // checks; the write repeats every one.
      roleEditAccess: await taskRoleEditAccess(req as AuthRequest, task.id),
      // Card 50b5e9c4 slice 3: the Task carries its bounded Report context —
      // the five newest authorized Report summaries, separate pinned
      // evidence, the authorized total and the cursor for the rest. Never
      // bodies, and never a Report this caller cannot read.
      reportContext: await compileTaskReportContext(task.id, reportContextActor(req)),
      // Card 41e24358: the usable-Verifier predicate, read live for the
      // dashboard's Review banner (so it also shows on cards already there).
      verifierUsability: await readVerifierUsability(task.id),
      blocked,
      blockingTasks: blockingTasks.map(t => ({ id: t.id, title: t.title })),
      dependentTasks: dependentTasks.map(t => ({ id: t.id, title: t.title })),
    };
    
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, await attachTaskSelectability(req as AuthRequest, taskWithDeps)) });
  } catch (err) {
    // Card e5240c73: the bounded Task-lock wait expired; nothing was changed.
    // The answer is built from constants, never from the caught value.
    if (err instanceof TaskElementError && err.code === 'TASK_READ_BUSY') {
      res.setHeader('Retry-After', '1');
      sendApiError(res, 409, 'TASK_READ_BUSY', TASK_READ_BUSY_MESSAGE, 'Retry the read in a moment; nothing was changed.',
        { lockTimeoutMs: TASK_READ_LOCK_TIMEOUT_MS });
      return;
    }
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error getting task:', err);
    res.status(500).json({ 
      success: false, 
      error: 'The task could not be read',
      code: 'TASK_READ_FAILED',
      errorId
    });
  }
});

/**
 * POST /tasks
 * Create a new task
 */
router.post('/', idempotent('task.create'), async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (rejectCallerWrittenTaskRoles(req, res, { create: true })) return;
    // Card da785162 (E1190 S5 follow-up): a role-bound Agent creating a new Task
    // may set only its own role's execution profile; refused before any write.
    await refuseCrossRoleProfileEdit(req, { create: true });
    const { 
      title, description, status, priority, project, tags, 
      // Phase 4 fields. Card c3880767: the server-written columns this list
      // once forwarded (reviewHistory and maxRetries) are refused by name
      // above. Retired fields have no read or write contract.
      subtasks, links, autoStart, blockedBy, blockedReason,
      // Task dependencies
      dependsOn,
      // AI execution/Verifier fields
      model, executionMode, executionProfile,
      definitionOfDone, constraints,
      // Thinking / Effort level (Q4 A) & run retry budget (Q5 A)
      thinking,
      effort,
      maxRunRetries,
      // Personality
      personalityId,
      // Phase membership (RH-P2.4)
      phaseId,
      // RH-P3.AZ-S7: the chosen access vehicle for this assignment.
      executionWarrantId,
      // AZ-A10 clause 6: the assigning act's date for the rows it writes.
      roleGrantExpiresAt,
      // When this Task is due (card 7d38a6e0). Absent is the ordinary state.
      dueAt,
      // Card 41e24358 (Q2 (b)): a Project or Phase default, named explicitly.
      verifierPrincipalId,
      verifierWarrantId,
      // Section 6.8 (E462 S4b): no verification; finish completes the Task.
      verificationNone,
      // TRM v1.4 creation-only roles & per-role profiles
      shepherdPrincipalId,
      shepherdWarrantId,
      accountOwnerPrincipalId,
      intendedAssigneePrincipalId,
      implementerPrincipalId,
      roleProfiles,
      // CC-2: optional naming consent digests on creation
      consentDigests,
      // Legacy fields
      parentId, notes
    } = req.body;

    if (!title) {
      res.status(400).json({ success: false, error: 'Title is required' });
      return;
    }
    if (verificationNone !== undefined && typeof verificationNone !== 'boolean') {
      sendApiError(res, 422, 'INVALID_VERIFICATION_NONE', 'verificationNone must be a boolean', undefined, { field: 'verificationNone' });
      return;
    }
    if (
      implementerPrincipalId !== undefined
      && implementerPrincipalId !== null
      && (typeof implementerPrincipalId !== 'string' || !PRINCIPAL_UUID.test(implementerPrincipalId))
    ) {
      sendApiError(res, 422, 'INVALID_TASK_ROLE', 'implementerPrincipalId must be a Principal UUID or null', undefined, { field: 'implementerPrincipalId' });
      return;
    }
    let resolvedCreateExecutionProfile = executionProfile;
    let resolvedCreateIntendedAssignee = intendedAssigneePrincipalId;
    let suppressInheritedWorker = (
      implementerPrincipalId === null
      || intendedAssigneePrincipalId === null
      || executionProfile === null
    );
    if (typeof implementerPrincipalId === 'string') {
      const implP = await principalService.getPrincipalById(implementerPrincipalId);
      if (implP?.kind === 'agent') {
        sendApiError(res, 422, 'AGENT_ROLE_NOT_ALLOWED', 'An Agent cannot be named in a Task role; roles name a Person, Group, or Connector', undefined, { field: 'implementerPrincipalId' });
        return;
      }
      if (!implP || implP.status !== 'active' || implP.legacyIdentity) {
        sendApiError(res, 422, 'INVALID_INTENDED_ASSIGNEE', 'implementerPrincipalId must resolve to an active person Account, active Group, or Connector', undefined, { field: 'implementerPrincipalId' });
        return;
      }
      if (implP.kind === 'service') {
        const implSvcId = await serviceIdForPrincipal(pool, implP.id);
        if (!implSvcId) {
          sendApiError(res, 422, 'TASK_ROLE_PRINCIPAL_UNAVAILABLE', 'implementerPrincipalId Connector is unavailable', undefined, { field: 'implementerPrincipalId' });
          return;
        }
        if (resolvedCreateIntendedAssignee !== undefined && resolvedCreateIntendedAssignee !== null) {
          sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', 'implementerPrincipalId Connector cannot be combined with intendedAssigneePrincipalId');
          return;
        }
        const rpImplSvc = (roleProfiles && typeof roleProfiles === 'object' && !Array.isArray(roleProfiles)
          && (roleProfiles as any).implementer && typeof (roleProfiles as any).implementer === 'object')
          ? (roleProfiles as any).implementer.serviceId
          : undefined;
        if (resolvedCreateExecutionProfile && typeof resolvedCreateExecutionProfile === 'object' && (resolvedCreateExecutionProfile as any).serviceId) {
          const epSvc = String((resolvedCreateExecutionProfile as any).serviceId);
          if (epSvc !== implSvcId) {
            const matched = await pool.query(
              `SELECT 1 FROM services WHERE (id::text = $1 OR slug = $1) AND id = $2::uuid`,
              [epSvc, implSvcId],
            );
            if (matched.rows.length === 0) {
              sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', 'implementerPrincipalId and executionProfile.serviceId must refer to the same Connector');
              return;
            }
          }
        } else if (rpImplSvc !== undefined && rpImplSvc !== null && rpImplSvc !== '') {
          const rpSvcStr = String(rpImplSvc);
          if (rpSvcStr !== implSvcId) {
            const matched = await pool.query(
              `SELECT 1 FROM services WHERE (id::text = $1 OR slug = $1) AND id = $2::uuid`,
              [rpSvcStr, implSvcId],
            );
            if (matched.rows.length === 0) {
              sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', 'implementerPrincipalId and roleProfiles.implementer.serviceId must refer to the same Connector');
              return;
            }
          }
        } else if (resolvedCreateExecutionProfile === undefined) {
          resolvedCreateExecutionProfile = { serviceId: implSvcId };
        }
      } else if (implP.kind === 'human' || implP.kind === 'group') {
        if (implP.kind === 'human' && implP.parentPrincipalId) {
          sendApiError(res, 422, 'INVALID_INTENDED_ASSIGNEE', 'implementerPrincipalId must resolve to an active parentless human Account, active Group, or Connector', undefined, { field: 'implementerPrincipalId' });
          return;
        }
        const rpImplSvc = (roleProfiles && typeof roleProfiles === 'object' && !Array.isArray(roleProfiles)
          && (roleProfiles as any).implementer && typeof (roleProfiles as any).implementer === 'object')
          ? (roleProfiles as any).implementer.serviceId
          : undefined;
        if ((resolvedCreateExecutionProfile !== undefined && resolvedCreateExecutionProfile !== null)
          || (rpImplSvc !== undefined && rpImplSvc !== null && rpImplSvc !== '')) {
          sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', 'Human or Group implementerPrincipalId cannot be combined with a Connector execution profile');
          return;
        }
        if (resolvedCreateIntendedAssignee !== undefined && resolvedCreateIntendedAssignee !== null && String(resolvedCreateIntendedAssignee).toLowerCase() !== implP.id.toLowerCase()) {
          sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', 'implementerPrincipalId and intendedAssigneePrincipalId must match when both are supplied');
          return;
        }
        resolvedCreateIntendedAssignee = implP.id;
      }
    }

    // Wave 8A wire parity: accept top-level shepherdWarrantId / verifierWarrantId
    // alongside roleProfiles (folding into roleProfiles.{shepherd,verifier}.warrantId).
    let resolvedCreateRoleProfiles = roleProfiles;
    if (shepherdWarrantId !== undefined || verifierWarrantId !== undefined) {
      const warrantEntries = [
        {
          role: 'shepherd' as const,
          warrant: shepherdWarrantId,
          warrantField: 'shepherdWarrantId',
          holder: shepherdPrincipalId,
          roleLabel: 'Shepherd',
        },
        {
          role: 'verifier' as const,
          warrant: verifierWarrantId,
          warrantField: 'verifierWarrantId',
          holder: verificationNone === true ? null : verifierPrincipalId,
          roleLabel: 'Verifier',
        },
      ];
      for (const entry of warrantEntries) {
        if (entry.warrant === undefined) continue;
        if (entry.warrant !== null && (typeof entry.warrant !== 'string' || !WARRANT_UUID.test(entry.warrant))) {
          sendApiError(res, 422, 'INVALID_WARRANT_ID', `${entry.warrantField} must be a Warrant UUID or null`, undefined, { field: entry.warrantField });
          return;
        }
      }
      if (roleProfiles === undefined || (roleProfiles && typeof roleProfiles === 'object' && !Array.isArray(roleProfiles))) {
        const nextProfiles: Record<string, any> = roleProfiles ? { ...(roleProfiles as Record<string, any>) } : {};
        for (const entry of warrantEntries) {
          if (entry.warrant === undefined) continue;
          const topWid = entry.warrant === null ? null : String(entry.warrant).toLowerCase();
          const curRp = nextProfiles[entry.role];
          if (curRp === null) {
            if (topWid !== null) {
              sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', `${entry.warrantField} conflicts with null roleProfiles.${entry.role}`, undefined, { field: `roleProfiles.${entry.role}.warrantId` });
              return;
            }
            continue;
          }
          const holderSvcId = typeof entry.holder === 'string'
            ? await serviceIdForPrincipal(pool, entry.holder)
            : null;
          if (curRp !== undefined && curRp && typeof curRp === 'object' && !Array.isArray(curRp)) {
            if (curRp.warrantId !== undefined) {
              const rpWid = curRp.warrantId === null ? null : String(curRp.warrantId).toLowerCase();
              if (rpWid !== topWid) {
                sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', `${entry.warrantField} and roleProfiles.${entry.role}.warrantId must match when both are supplied`, undefined, { field: `roleProfiles.${entry.role}.warrantId` });
                return;
              }
            }
            const rpSvcId = curRp.serviceId !== undefined && curRp.serviceId !== null && curRp.serviceId !== ''
              ? curRp.serviceId
              : holderSvcId;
            if (topWid !== null && !rpSvcId) {
              sendApiError(res, 422, 'WARRANT_WITHOUT_ASSIGNMENT', `${entry.warrantField} requires an assigned ${entry.roleLabel} Connector`, undefined, { field: entry.warrantField });
              return;
            }
            nextProfiles[entry.role] = {
              ...curRp,
              ...(rpSvcId ? { serviceId: rpSvcId } : {}),
              warrantId: topWid,
            };
          } else if (curRp === undefined) {
            if (topWid !== null && !holderSvcId) {
              sendApiError(res, 422, 'WARRANT_WITHOUT_ASSIGNMENT', `${entry.warrantField} requires an assigned ${entry.roleLabel} Connector`, undefined, { field: entry.warrantField });
              return;
            }
            if (holderSvcId) {
              nextProfiles[entry.role] = { serviceId: holderSvcId, warrantId: topWid };
            }
          }
        }
        resolvedCreateRoleProfiles = nextProfiles;
      }
    }

    // Validate effort/thinking level (Q4 A: full 7-value list)
    const validThinkingLevels: readonly string[] = TELEMETRY_REASONING_EFFORTS;
    const chosenThinking = thinking ?? effort;
    if (chosenThinking && !validThinkingLevels.includes(chosenThinking)) {
      res.status(400).json({ success: false, error: `Invalid thinking level: "${chosenThinking}". Must be one of: ${validThinkingLevels.join(', ')}` });
      return;
    }
    if (maxRunRetries !== undefined && (!Number.isInteger(maxRunRetries) || maxRunRetries < 0 || maxRunRetries > 20)) {
      sendApiError(res, 422, 'INVALID_MAX_RUN_RETRIES', 'maxRunRetries must be an integer between 0 and 20', undefined, { field: 'maxRunRetries' });
      return;
    }

    // Card 7d38a6e0. Resolved before the payload is built, because a deadline
    // this server cannot convert into the instant the caller named is a refusal
    // rather than a Task with a surprising date on it. The resolution is echoed
    // below: a wall clock at an autumn fall-back names TWO instants, and the
    // server saying which one it took is the difference between a choice and a
    // substitution.
    const normalizedDueAt = await normalizeTaskDueAtWrite(dueAt, dueAtResolver);
    const createPayload = await resolveExecutionProfileWrite({
      title,
      description,
      status,
      priority,
      project,
      tags,
      // Phase 4 fields
      subtasks,
      links,
      // Lifecycle gate: autoStart is opt-in. Missing/false-y -> FALSE so new
      // tasks are never silently eligible for orchestrator auto-pickup.
      autoStart: resolveCreateAutoStart(autoStart),
      blockedBy,
      blockedReason,
      // Task dependencies
      dependsOn,
      // AI execution fields
      model,
      executionMode,
      executionProfile: resolvedCreateExecutionProfile,
      executionWarrantId,
      roleGrantExpiresAt,
      definitionOfDone,
      constraints,
      // Thinking level
      thinking: chosenThinking,
      ...(maxRunRetries !== undefined ? { maxRunRetries } : {}),
      // Personality
      personalityId,
      // Phase membership (RH-P2.4). ABSENT stays absent (card b13e5ac9): the
      // create decides the Project's inbox-phase default from absence, so it
      // must not be flattened into an explicit `null`, which is a choice - the
      // unphased project backlog - and wins like any explicit phaseId.
      phaseId: phaseId === undefined ? undefined : normalizePhaseIdWrite(phaseId),
      // Card 7d38a6e0: normalized by the same function the update route calls.
      dueAt: normalizedDueAt.value,
      // Legacy REST parent link (card 1aeae416, V-92): validated identically
      // to PATCH /tasks/:id; non-null UUID checked in the write transaction.
      parentId: normalizeTaskParentIdWrite(parentId),
      // Card 9c3a1aa4: `notes` was destructured, forwarded, and then dropped on
      // the floor by an INSERT that never named the column. It is now the same
      // field the update route accepts, normalized by the same function.
      notes: normalizeTaskNotesWrite(notes),
      ...(verifierPrincipalId !== undefined ? { verifierPrincipalId } : {}),
      ...(verificationNone === true ? { verificationNone: true } : {}),
      ...(shepherdPrincipalId !== undefined ? { shepherdPrincipalId } : {}),
      ...(accountOwnerPrincipalId !== undefined ? { accountOwnerPrincipalId } : {}),
      ...(resolvedCreateIntendedAssignee !== undefined ? { intendedAssigneePrincipalId: resolvedCreateIntendedAssignee } : {}),
      ...(resolvedCreateRoleProfiles !== undefined ? { roleProfiles: resolvedCreateRoleProfiles } : {}),
      ...(consentDigests !== undefined ? { consentDigests } : {}),
      creatorSource: currentIngressTransport() === 'mcp' ? 'mcp' : 'rest',
    }, req);

    // Card 9c177e6a: the TARGET Project decision travels INTO the create as a
    // required parameter, so it is made on the create's own transaction and
    // before its INSERT. The route is the only place that can build it,
    // because only the route holds the request the actor comes from.
    const authReq = req as AuthRequest;
    const reqAuthActor = authReq.authorizationActor ?? actorFromRequest(authReq);
    const reqAuditActor = auditActorFromRequest(authReq);
    const pendingToQueue: Array<{
      role: NamingRole;
      serviceId: string;
      profileTarget?: boolean;
      profile?: Record<string, unknown> | null;
    }> = [];
    const internalCreateFlags: { suppressInheritedShepherd?: true; suppressInheritedVerifier?: true; suppressInheritedWorker?: true } = {
      ...(suppressInheritedWorker ? { suppressInheritedWorker: true } : {}),
    };
    const createCallerIsAgent = authReq.delegationLinks?.[0]?.kind === 'agent';
    const createCallerIsMarked = await ensureCallerAutomationMark(authReq);
    const evalCreateRole = async (
      role: NamingRole,
      serviceId: string,
      source: 'role_field' | 'role_profile',
      profile?: Record<string, unknown> | null,
      forceProfileTarget?: boolean,
    ): Promise<'allow' | 'on_approval'> => {
      const hasUnitOrInputs = Boolean(
        profile && (
          (typeof profile.unitRef === 'string' && profile.unitRef.length > 0)
          || (profile.unitInputs && typeof profile.unitInputs === 'object' && Object.keys(profile.unitInputs as object).length > 0)
        ),
      );
      const ev = await connectorSelectabilityService.evaluateNaming(pool, {
        targetType: 'task',
        targetId: null,
        role,
        serviceId,
        actor: reqAuthActor,
        authMethod: authReq.authMethod,
        scopes: authReq.scopes ?? null,
        sessionRole: authReq.sessionRole ?? null,
        auditActor: reqAuditActor,
        profileTarget: Boolean(forceProfileTarget) || source === 'role_profile',
        skipWouldRefuseAudit: true,
        hasUnitOrInputs,
        callerIsAutomation: createCallerIsAgent || createCallerIsMarked,
      });
      if (!ev.isConnector) return 'allow';
      if (ev.outcome === 'conceal_nonexistent') {
        if (source === 'role_field') {
          if (role === 'shepherd') {
            throw new RequestFaultError(422, 'INVALID_TASK_ROLE', 'shepherdPrincipalId must name an active person Account or Service/Connector principal');
          }
          if (role === 'verifier') {
            throw new RequestFaultError(422, 'VERIFIER_NOT_ALLOWED',
              'verifierPrincipalId is accepted only when it equals the Project default Verifier or the default of a non-archived Phase of the same Project, and that principal can judge the card (not a default of this Project)');
          }
        }
        const field = role === 'implementer' ? 'executionProfile.serviceId' : `roleProfiles.${role}.serviceId`;
        throw new ProfileValidationError(422, 'PROFILE_SERVICE_NOT_FOUND', 'executionProfile.serviceId names no registered Service', field);
      }
      if (ev.outcome === 'needs_approval') {
        const useProfileTarget = Boolean(forceProfileTarget) || (source === 'role_profile' && role !== 'implementer');
        pendingToQueue.push({
          role,
          serviceId: ev.service.id,
          ...(useProfileTarget ? { profileTarget: true } : {}),
          ...(profile ? { profile } : {}),
        });
        return 'on_approval';
      }
      return 'allow';
    };
    if (createPayload.executionServiceId) {
      const ep = createPayload.executionProfile as Record<string, any> | undefined;
      const implProfileSpec = ep
        ? {
            descriptorVersion: ep.descriptorVersion ?? null,
            unitRef: ep.unitRef ?? null,
            unitInputs: ep.unitInputs ?? {},
            options: ep.options ?? {},
            parameters: ep.parameters ?? null,
          }
        : null;
      const implHasUnitOrInputs = Boolean(ep?.unitRef || (ep?.unitInputs && Object.keys(ep.unitInputs).length > 0));
      if ((await evalCreateRole('implementer', String(createPayload.executionServiceId), 'role_profile', implProfileSpec, implHasUnitOrInputs)) === 'on_approval') {
        createPayload.executionProfile = undefined;
        createPayload.executionServiceId = undefined;
        createPayload.executionDescriptorVersion = undefined;
        createPayload.executionWarrantId = undefined;
        if (createPayload.roleProfiles && typeof createPayload.roleProfiles === 'object' && createPayload.roleProfiles.implementer) {
          createPayload.roleProfiles = {
            ...createPayload.roleProfiles,
            // Card ad038133 round 2 (B2/B4): the Warrant goes with the assignment that waits for approval.
            implementer: { ...createPayload.roleProfiles.implementer, serviceId: null, descriptorVersion: null, unitRef: null, unitInputs: {}, options: {}, parameters: null, warrantId: null },
          };
        }
      }
    }
    if (typeof createPayload.shepherdPrincipalId === 'string') {
      const sSvcId = await serviceIdForPrincipal(pool, createPayload.shepherdPrincipalId);
      if (sSvcId) {
        if (!(await canReadConnectorServiceIfEnforced(pool, reqAuthActor, sSvcId))) {
          throw new RequestFaultError(422, 'INVALID_TASK_ROLE', 'shepherdPrincipalId must name an active person Account or Service/Connector principal');
        }
        if ((await evalCreateRole('shepherd', sSvcId, 'role_field')) === 'on_approval') {
          delete createPayload.shepherdPrincipalId;
          internalCreateFlags.suppressInheritedShepherd = true;
        }
      }
    }
    if (typeof createPayload.verifierPrincipalId === 'string') {
      const vSvcId = await serviceIdForPrincipal(pool, createPayload.verifierPrincipalId);
      if (vSvcId) {
        if (!(await canReadConnectorServiceIfEnforced(pool, reqAuthActor, vSvcId))) {
          throw new RequestFaultError(422, 'VERIFIER_NOT_ALLOWED',
            'verifierPrincipalId is accepted only when it equals the Project default Verifier or the default of a non-archived Phase of the same Project, and that principal can judge the card (not a default of this Project)');
        }
        if ((await evalCreateRole('verifier', vSvcId, 'role_field')) === 'on_approval') {
          delete createPayload.verifierPrincipalId;
          internalCreateFlags.suppressInheritedVerifier = true;
        }
      }
    }
    if (createPayload.roleProfiles && typeof createPayload.roleProfiles === 'object') {
      for (const r of ['shepherd', 'verifier'] as const) {
        const rp = createPayload.roleProfiles[r];
        if (rp?.serviceId && !pendingToQueue.some((p) => p.role === r)) {
          const rpSpec = {
            descriptorVersion: rp.descriptorVersion ?? null,
            unitRef: rp.unitRef ?? null,
            unitInputs: rp.unitInputs ?? {},
            options: rp.options ?? {},
            parameters: rp.parameters ?? null,
            model: rp.model ?? null,
            effort: rp.effort ?? null,
            personalityId: rp.personalityId ?? null,
          };
          if ((await evalCreateRole(r, String(rp.serviceId), 'role_profile', rpSpec)) === 'on_approval') {
            createPayload.roleProfiles = {
              ...createPayload.roleProfiles,
              [r]: { ...rp, serviceId: null, descriptorVersion: null, unitRef: null, unitInputs: {}, options: {}, parameters: null, warrantId: null },
            };
          }
        }
      }
    }

    const receipt: CreateTaskReceipt = { warnings: [] };
    const task = await taskManager.createTask(
      createPayload as any,
      requestActor(req),
      authorizedProjectTarget(req as AuthRequest),
      undefined,
      receipt,
      Object.keys(internalCreateFlags).length > 0 ? internalCreateFlags : undefined,
      authorizedParentTaskTarget(req as AuthRequest),
    );
    const createdPendingApprovals: Array<{ role: NamingRole; approvalId: string }> = [];
    for (const p of pendingToQueue) {
      const approvalId = await fileTaskConnectorProposal(authReq, {
        targetId: task.id,
        role: p.role,
        serviceId: p.serviceId,
        profileTarget: p.profileTarget,
        profile: p.profile ?? null,
        requestingCredentialId: req.credentialId ?? null,
      });
      createdPendingApprovals.push({ role: p.role, approvalId });
    }
    // Card 41e24358: an inherited default that could not be set, and a card
    // created directly in Review without a usable Verifier, are WARNINGS.
    const createWarnings: Array<VerifierWarning | DefaultVerifierWarning | DefaultVerifierProfileWarning | DefaultRoleProfileUnitWarning | ExecutionOptionWarning> = [
      ...receipt.warnings,
      ...(task.status === 'review' ? await reviewVerifierWarnings(req, task.id) : []),
    ];

    // Add computed dependency fields
    const taskWithDeps = {
      ...task,
      blocked: await taskManager.isTaskBlocked(task.id),
      blockingTasks: (await taskManager.getBlockingTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
      dependentTasks: (await taskManager.getDependentTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
    };

    res.status(201).json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, await attachTaskSelectability(req as AuthRequest, taskWithDeps)),
      ...(createdPendingApprovals.length > 0 ? { pendingApprovals: createdPendingApprovals } : {}),
      ...(normalizedDueAt.resolution ? { dueAtResolution: normalizedDueAt.resolution } : {}),
      ...(await roleGrantExpiryReceipt(task.id, Boolean(createPayload.executionServiceId), assigningActExpiry(createPayload))),
      ...(createWarnings.length > 0 ? { warnings: createWarnings } : {}),
      ...(receipt.cleared && receipt.cleared.length > 0 ? { cleared: receipt.cleared } : {}),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendContentConsentFault(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (sendTaskReportLinkRouteRequired(res, err)) return;
    if (sendLifecyclePolicyError(res, err)) return;
    if (err instanceof GrantError) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    if (sendVerifierProfileMismatch(res, err)) return;
    if (err instanceof ProfileValidationError) {
      // Fixed-text diagnostics only — the profile pipeline's messages are
      // board-authored and the raw object never reaches the log sink.
      const errorId = logCaughtFailure('[Tasks API] execution-profile write refused', err);
      res.status(err.status).json({ success: false, error: err.message, code: err.code, errorId, ...(err.field ? { field: err.field } : {}) });
      return;
    }
    // RH-P3.AZ-S7: the coupling's refusals are contract answers, not
    // failures — a caller must learn that its assignment had no viable
    // access vehicle, and with which code (ruling 7440b579 R1).
    if (err instanceof AssignmentAccessError) {
      const errorId = logCaughtFailure('[Tasks API] assignment-access coupling refused the write', err);
      res.status(err.status).json({ success: false, error: err.message, code: err.code, errorId, ...(err.field ? { field: err.field } : {}) });
      return;
    }
    if (sendPhaseBindingRefusal(res, err)) return;
    // Card 9c177e6a. The target-Project refusal is a CONTRACT answer and it is
    // dispatched by CLASS, never by message (review 14c7f96d B1): a caller who
    // named a Project that does not exist, and a caller who named one it may
    // not read, both learn the same 404 PROJECT_NOT_FOUND. Without this branch
    // the fall-through below would answer 500 for one of them and the
    // difference in status alone would restore the disclosure.
    if (err instanceof ProjectTargetNotFoundFault || err instanceof ParentTargetNotFoundFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    if (sendTaskFieldRefusal(res, err)) return;
    if (isStringTooLongError(err)) { sendStringTooLongError(res, 'task', err); return; }
    if (err instanceof DependencyValidationError) {
      res.status(400).json({ success: false, error: err.message, code: err.code, offendingIds: err.offendingIds });
      return;
    }
    // Trusted service preconditions are actionable request outcomes, not
    // server failures. Foreign errors still take the fixed, redacted 500.
    if (err instanceof RequestFaultError) {
      sendApiError(res, err.status, err.code, err.message, undefined, requestFaultDetails(err));
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error creating task:', err);
    res.status(500).json({ success: false, code: 'TASK_CREATE_FAILED', error: 'The task could not be created', errorId });
  }
});

/**
 * Card 3402be18 (owner rulings E1254, E1255): the roles route's follow request.
 * Who is acting is read from the same acting link the S5 guard reads
 * (refuseCrossRoleProfileEdit): an Agent is refused as before; everyone else
 * (a person, an Account credential, a Connector with no Agent) is a person.
 */
function verifierProfileFollowOf(req: Request): VerifierProfileFollowRequest {
  return { actor: verifierChangeActorOf((req as AuthRequest).delegationLinks?.[0]) };
}

/** One audited Verifier criteria writer; generic POST/PATCH refuse its keys. */
router.patch('/:id/success-criteria', async (req: Request, res: Response): Promise<void> => {
  try {
    await taskSuccessCriteriaService.change(req.params.id, req.body, requestActor(req));
    res.json({ success: true, taskId: req.params.id });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (error instanceof ResourceContractError) { sendApiError(res, error.status, error.code, error.message); return; }
    const errorId = logCaughtFailure('[Tasks API] success criteria change unavailable', error);
    sendApiError(res, 503, 'SUCCESS_CRITERIA_CHANGE_UNAVAILABLE', 'Success criteria could not be changed', undefined, { errorId });
  }
});

/** PATCH /tasks/:id/roles — the dedicated server-owned role assignment
 * surface. Generic PATCH rejects these fields. The shared predicate admits
 * only the Task's Shepherd or an administrator-class actor before this
 * handler runs. */
// POST /tasks/:id/namings/:role/revoke — admin revokes an admin-basis Connector naming (§3(c))
router.post('/:id/namings/:role/revoke', async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidTaskIdParam(req.params.id, res)) return;
  const authReq = req as AuthRequest;
  if (!isLoginSessionKind(authReq.authMethod)) {
    sendApiError(res, 403, 'SESSION_ONLY', 'Revoking an admin Connector naming requires a signed-in login session');
    return;
  }
  if (!authReq.principal?.id) {
    sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
    return;
  }
  const role = String(req.params.role ?? '') as NamingRole;
  if (!['implementer', 'shepherd', 'verifier'].includes(role)) {
    sendApiError(res, 422, 'INVALID_TASK_ROLE', 'role must be implementer, shepherd, or verifier');
    return;
  }
  const actor = authReq.authorizationActor ?? actorFromRequest(authReq);
  if (!isPlatformAdminSession({ actor, authMethod: authReq.authMethod, scopes: authReq.scopes, sessionRole: authReq.sessionRole })) {
    sendApiError(res, 403, 'ADMIN_REQUIRED', 'Revoking an admin Connector naming requires administrator authority');
    return;
  }
  const stepUpToken = typeof req.body?.stepUpToken === 'string' ? req.body.stepUpToken : '';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!stepUpToken) {
      throw stepUpRequiredError(
        authReq.principal.id,
        'task.connector_selection.revoke',
        req.params.id.toLowerCase(),
        'Revoking an admin Connector naming requires a single-use step-up token bound to (task.connector_selection.revoke, taskId)',
      );
    }
    await stepUpService.consume(client, {
      token: stepUpToken,
      principalId: authReq.principal.id,
      action: 'task.connector_selection.revoke',
      targetId: req.params.id.toLowerCase(),
      authMethod: authReq.authMethod ?? undefined,
    });
    const revoked = await connectorSelectabilityService.revokeAdminNaming(client, {
      targetType: 'task',
      targetId: req.params.id,
      role,
      actor: auditActorFromRequest(authReq),
    });
    if (!revoked) {
      await client.query('ROLLBACK');
      sendApiError(res, 404, 'ADMIN_NAMING_NOT_FOUND', 'No admin-basis Connector naming exists for this role');
      return;
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (e instanceof StepUpError) {
      res.status(e.status).json({ success: false, code: e.code, error: e.message, ...(e.challenge ? { stepUp: e.challenge } : {}) });
      return;
    }
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] admin naming revoke failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to revoke admin naming', undefined, { errorId });
  } finally {
    client.release();
  }
});

router.patch('/:id/roles', async (req: AuthRequest, res: Response): Promise<void> => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const allowed = [
    'implementerPrincipalId',
    'intendedAssigneePrincipalId',
    'shepherdPrincipalId',
    'verifierPrincipalId',
    'implementerWarrantId',
    'shepherdWarrantId',
    'verifierWarrantId',
    'roleProfiles',
    'roleGrantExpiresAt',
    'verificationNone',
    'consentDigests',
  ];
  const unknown = Object.keys(body).find((field) => !allowed.includes(field));
  if (unknown) {
    const code = SERVER_WRITTEN_CONSENT_KEYS.has(unknown) ? 'SERVER_WRITTEN_FIELD' : 'UNKNOWN_FIELD';
    const msg = code === 'SERVER_WRITTEN_FIELD'
      ? `Field '${unknown}' is server-written and cannot be supplied by a caller`
      : `Unknown field '${unknown}'`;
    sendApiError(res, 400, code, msg, undefined, { field: unknown });
    return;
  }
  // Section 6.8 (E462 S4b): `verificationNone` is its own act on this route.
  // The shared predicate admitted the Shepherd or an administrator-class
  // actor; the service adds the Account-control path, refuses an Agent and a
  // principal in G(Task), and allows the set only before the Task started.
  if (body.verificationNone !== undefined) {
    if (typeof body.verificationNone !== 'boolean') {
      sendApiError(res, 422, 'INVALID_VERIFICATION_NONE', 'verificationNone must be a boolean', undefined, { field: 'verificationNone' });
      return;
    }
    if (Object.keys(body).length !== 1) {
      sendApiError(res, 422, 'VERIFICATION_NONE_EXCLUSIVE', 'verificationNone is set or cleared on its own, without other role fields');
      return;
    }
    try {
      const verifierProfileFollow = verifierProfileFollowOf(req);
      await taskManager.setTaskVerificationNone(req.params.id, body.verificationNone, requestActor(req), verifierProfileFollow);
      res.json({
        success: true, task: await narrowTaskAnswer(req as AuthRequest, await taskManager.getTask(req.params.id)),
        ...(verifierProfileFollow.result ? { warnings: [verifierProfileFollow.result] } : {}),
      });
    } catch (error) {
      // E1190 S3 (K2): the verificationNone refusal names details.field 'verificationNone'.
      if (sendVerifierProfileMismatch(res, error)) return;
      if (error instanceof RequestFaultError) {
        if (error instanceof VerificationModeError && error.status === 403) {
          await auditService.record({
            action: 'task.verification_none.set', actor: auditActorFromRequest(req as AuthRequest), outcome: 'denied',
            resourceType: 'task', resourceId: req.params.id, metadata: { refusal: error.code },
          }).catch(() => undefined);
        }
        sendApiError(res, error.status, error.code, error.message);
        return;
      }
      const errorId = logCaughtFailure('[Tasks API] verification none change unavailable', error);
      sendApiError(res, 503, 'TASK_ROLE_ASSIGNMENT_UNAVAILABLE', 'Task role assignment is unavailable', undefined, { errorId });
    }
    return;
  }
  if (Object.keys(body).length === 0) {
    sendApiError(res, 422, 'INVALID_TASK_ROLE', 'At least one Task role assignment is required');
    return;
  }
  if (
    body.roleGrantExpiresAt !== undefined
    && body.shepherdPrincipalId === undefined
    && body.verifierPrincipalId === undefined
    && body.implementerPrincipalId === undefined
    && body.intendedAssigneePrincipalId === undefined
    && body.roleProfiles === undefined
  ) {
    sendApiError(res, 422, 'ROLE_GRANT_EXPIRY_WITHOUT_ASSIGNMENT',
      'roleGrantExpiresAt belongs beside a Task role assigning act');
    return;
  }
  for (const [pField, pVal] of [
    ['implementerPrincipalId', body.implementerPrincipalId],
    ['intendedAssigneePrincipalId', body.intendedAssigneePrincipalId],
    ['shepherdPrincipalId', body.shepherdPrincipalId],
    ['verifierPrincipalId', body.verifierPrincipalId],
  ] as const) {
    if (pVal !== undefined && pVal !== null && (typeof pVal !== 'string' || !PRINCIPAL_UUID.test(pVal))) {
      sendApiError(res, 422, 'INVALID_TASK_ROLE', `${pField} must be a Principal UUID or null`, undefined, { field: pField });
      return;
    }
  }
  for (const [wField, wVal] of [
    ['implementerWarrantId', body.implementerWarrantId],
    ['shepherdWarrantId', body.shepherdWarrantId],
    ['verifierWarrantId', body.verifierWarrantId],
  ] as const) {
    if (wVal !== undefined && wVal !== null && (typeof wVal !== 'string' || !WARRANT_UUID.test(wVal))) {
      sendApiError(res, 422, 'INVALID_WARRANT_ID', `${wField} must be a Warrant UUID or null`, undefined, { field: wField });
      return;
    }
  }
  let roleProfilesMap: Partial<Record<'implementer' | 'shepherd' | 'verifier', Record<string, unknown> | null>> | undefined;
  if (body.roleProfiles !== undefined) {
    if (!body.roleProfiles || typeof body.roleProfiles !== 'object' || Array.isArray(body.roleProfiles)) {
      sendApiError(res, 422, 'INVALID_ROLE_PROFILE', 'roleProfiles must be an object keyed by implementer, shepherd, or verifier', undefined, { field: 'roleProfiles' });
      return;
    }
    const rawRp = body.roleProfiles as Record<string, unknown>;
    const rpKeys = Object.keys(rawRp);
    if (rpKeys.length === 0) {
      sendApiError(res, 422, 'INVALID_ROLE_PROFILE', 'roleProfiles must name at least one role', undefined, { field: 'roleProfiles' });
      return;
    }
    for (const k of rpKeys) {
      if (!['implementer', 'shepherd', 'verifier'].includes(k)) {
        sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown role '${k}' in roleProfiles; the roles are implementer, shepherd and verifier`, undefined, { field: `roleProfiles.${k}` });
        return;
      }
      if (rawRp[k] !== null && (!rawRp[k] || typeof rawRp[k] !== 'object' || Array.isArray(rawRp[k]))) {
        sendApiError(res, 422, 'INVALID_ROLE_PROFILE', `roleProfiles.${k} must be an object or null`, undefined, { field: `roleProfiles.${k}` });
        return;
      }
    }
    roleProfilesMap = rawRp as Partial<Record<'implementer' | 'shepherd' | 'verifier', Record<string, unknown> | null>>;
  }
  if (
    body.implementerPrincipalId !== undefined
    && body.intendedAssigneePrincipalId !== undefined
    && (body.implementerPrincipalId ? String(body.implementerPrincipalId).toLowerCase() : null)
      !== (body.intendedAssigneePrincipalId ? String(body.intendedAssigneePrincipalId).toLowerCase() : null)
  ) {
    sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', 'implementerPrincipalId and intendedAssigneePrincipalId must match when both are supplied');
    return;
  }

  try {
    let effImplPid: string | null | undefined = body.implementerPrincipalId !== undefined
      ? (body.implementerPrincipalId === null ? null : String(body.implementerPrincipalId))
      : (body.intendedAssigneePrincipalId !== undefined
        ? (body.intendedAssigneePrincipalId === null ? null : String(body.intendedAssigneePrincipalId))
        : undefined);
    let effShepPid: string | null | undefined = body.shepherdPrincipalId as string | null | undefined;
    let effVerPid: string | null | undefined = body.verifierPrincipalId as string | null | undefined;

    if (roleProfilesMap) {
      const rpTargets: Array<{
        role: 'implementer' | 'shepherd' | 'verifier';
        pid: string | null | undefined;
        setPid: (v: string | null) => void;
        warrantField: string;
        topWarrant: unknown;
      }> = [
        { role: 'implementer', pid: effImplPid, setPid: (v) => { effImplPid = v; }, warrantField: 'implementerWarrantId', topWarrant: body.implementerWarrantId },
        { role: 'shepherd', pid: effShepPid, setPid: (v) => { effShepPid = v; }, warrantField: 'shepherdWarrantId', topWarrant: body.shepherdWarrantId },
        { role: 'verifier', pid: effVerPid, setPid: (v) => { effVerPid = v; }, warrantField: 'verifierWarrantId', topWarrant: body.verifierWarrantId },
      ];
      for (const item of rpTargets) {
        const rp = roleProfilesMap[item.role];
        if (!rp) continue;
        if (rp.warrantId !== undefined && item.topWarrant !== undefined) {
          const rpWid = rp.warrantId ? String(rp.warrantId).toLowerCase() : null;
          const topWid = item.topWarrant ? String(item.topWarrant).toLowerCase() : null;
          if (rpWid !== topWid) {
            sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', `${item.warrantField} and roleProfiles.${item.role}.warrantId must match when both are supplied`, undefined, { field: `roleProfiles.${item.role}.warrantId` });
            return;
          }
        }
        if (rp.serviceId !== undefined) {
          if (rp.serviceId === null || rp.serviceId === '') {
            if (typeof item.pid === 'string') {
              const svcForTop = await serviceIdForPrincipal(pool, item.pid);
              if (svcForTop) {
                sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', `${item.role}PrincipalId names a Connector while roleProfiles.${item.role}.serviceId is null`, undefined, { field: `roleProfiles.${item.role}.serviceId` });
                return;
              }
            }
          } else {
            if (typeof rp.serviceId !== 'string') {
              sendApiError(res, 422, 'PROFILE_INVALID', `roleProfiles.${item.role}.serviceId must be a registered Service identifier`, undefined, { field: `roleProfiles.${item.role}.serviceId` });
              return;
            }
            const svcLookup = await pool.query(
              `SELECT id::text AS id, principal_id::text AS principal_id
                 FROM services
                WHERE (id::text = $1 OR slug = $1) AND kind IN ('connector', 'gateway')
                LIMIT 1`,
              [rp.serviceId],
            );
            const svcRow = svcLookup.rows[0];
            if (!svcRow?.principal_id) {
              sendApiError(res, 422, 'PROFILE_SERVICE_NOT_FOUND', 'executionProfile.serviceId names no registered Service', undefined, { field: `roleProfiles.${item.role}.serviceId` });
              return;
            }
            const svcPid = String(svcRow.principal_id).toLowerCase();
            if (item.pid === null) {
              sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', `Unassigned ${item.role} cannot specify roleProfiles.${item.role}.serviceId`, undefined, { field: `roleProfiles.${item.role}.serviceId` });
              return;
            }
            if (typeof item.pid === 'string' && item.pid.toLowerCase() !== svcPid) {
              sendApiError(res, 422, 'ROLE_PROFILE_MISMATCH', `${item.role}PrincipalId and roleProfiles.${item.role}.serviceId must refer to the same Connector`, undefined, { field: `roleProfiles.${item.role}.serviceId` });
              return;
            }
            if (item.pid === undefined) item.setPid(svcPid);
          }
        }
      }
    }

    // Execution Options v3.8 §5.3 (deploy-immediate): never admit an Agent in verifierPrincipalId across any plane.
    if (typeof effVerPid === 'string') {
      const verifierPrincipal = await principalService.getPrincipalById(effVerPid);
      if (verifierPrincipal?.kind === 'agent') {
        await auditService.record({
          action: 'task.role_assign', actor: auditActorFromRequest(req as AuthRequest), outcome: 'denied',
          resourceType: 'task', resourceId: req.params.id,
          metadata: { refusal: 'AGENT_ROLE_NOT_ALLOWED', agentPrincipalId: verifierPrincipal.id },
        }).catch(() => undefined);
        sendApiError(res, 422, 'AGENT_ROLE_NOT_ALLOWED',
          'An Agent cannot be named in a Task role; roles name a Person or a Connector');
        return;
      }
    }
    if ((await ensureCallerAutomationMark(req as AuthRequest)) && (effShepPid !== undefined || effVerPid !== undefined)) {
      await auditService.record({
        action: 'task.role_assign',
        actor: auditActorFromRequest(req as AuthRequest),
        outcome: 'denied',
        resourceType: 'task',
        resourceId: req.params.id,
        metadata: { refusal: 'OWNER_OR_ADMIN_REQUIRED', automationConnector: true },
      }).catch(() => undefined);
      sendApiError(res, 403, 'OWNER_OR_ADMIN_REQUIRED',
        'An Automation Connector cannot change a Task Shepherd or Verifier directly (§2 / §5.5)');
      return;
    }
    // Q3 B & E1113 Cond 5: over MCP a Verifier still only equals a Project or non-archived Phase default.
    if (currentIngressTransport() === 'mcp' && typeof effVerPid === 'string') {
      const targetVerifier = effVerPid.toLowerCase();
      const allowedDefault = await pool.query(
        `SELECT 1 FROM tasks t JOIN projects p ON p.id = t.project_id
          WHERE t.id = $1 AND p.default_verifier_principal_id = $2
         UNION ALL
         SELECT 1 FROM tasks t JOIN phases ph ON ph.project_id = t.project_id
          WHERE t.id = $1 AND ph.status <> 'archived' AND ph.default_verifier_principal_id = $2
         LIMIT 1`,
        [req.params.id, targetVerifier],
      );
      if (allowedDefault.rows.length === 0) {
        sendApiError(res, 422, 'VERIFIER_NOT_ALLOWED',
          'Over MCP, verifierPrincipalId may only be set to the Project or a non-archived Phase default Verifier');
        return;
      }
    }
    const requiresOwnerOrAdmin = effShepPid !== undefined
      || body.shepherdWarrantId !== undefined
      || (roleProfilesMap?.shepherd !== undefined && (roleProfilesMap.shepherd === null || roleProfilesMap.shepherd.serviceId !== undefined || roleProfilesMap.shepherd.warrantId !== undefined))
      || effVerPid === null;
    if (requiresOwnerOrAdmin) {
      if (!(await hasTaskOwnerOrAdminStanding(req as AuthRequest, req.params.id, ROLE_EDIT_SHEPHERD_DESCRIPTION))) {
        sendApiError(res, 403, 'OWNER_OR_ADMIN_REQUIRED',
          'Reassigning shepherdPrincipalId, picking shepherdWarrantId, or clearing verifierPrincipalId requires Account Owner, Project Owner, or Administrator authority');
        return;
      }
    }
    const roleGrantExpiry = body.roleGrantExpiresAt === undefined ? undefined
      : await normalizeRoleGrantExpiresAtWrite(body.roleGrantExpiresAt, dueAtResolver);
    const shepVerIds = [effShepPid, effVerPid].filter((value): value is string => typeof value === 'string');
    const allRoleIds = [effImplPid, effShepPid, effVerPid].filter((value): value is string => typeof value === 'string');
    const allPrincipals = await Promise.all(allRoleIds.map((id) => principalService.getPrincipalById(id)));
    const principalById = new Map(allRoleIds.map((id, i) => [id, allPrincipals[i]]));
    const shepVerPrincipals = shepVerIds.map((id) => principalById.get(id));

    // AZ-A12 clause 3(c): a Group principal never acts, so it is never a
    // Shepherd or Verifier. Refused by name BEFORE the write; migration 146's
    // backstop would otherwise surface as an opaque error. (Worker admits active Group.)
    const groupRole = shepVerPrincipals.find((principal) => principal?.kind === 'group');
    if (groupRole) {
      await auditService.record({
        action: 'task.role_assign', actor: auditActorFromRequest(req as AuthRequest), outcome: 'denied',
        resourceType: 'task', resourceId: req.params.id,
        metadata: { refusal: 'TASK_ROLE_GROUP_PRINCIPAL', groupPrincipalId: groupRole.id },
      }).catch(() => undefined);
      sendApiError(res, 422, 'TASK_ROLE_GROUP_PRINCIPAL',
        'A Group principal never acts (AZ-A12 clause 3c): it cannot be a Task Shepherd or Verifier. Name a person or a Connector.');
      return;
    }
    if (allPrincipals.some((principal) => !principal || principal.status !== 'active')) {
      sendApiError(res, 422, 'TASK_ROLE_PRINCIPAL_UNAVAILABLE', 'Every assigned Task role must resolve to an active Principal');
      return;
    }
    const rolesReqActor = (req as AuthRequest).authorizationActor ?? actorFromRequest(req as AuthRequest);
    const rolesAuditActor = auditActorFromRequest(req as AuthRequest);
    const pendingRoles: Array<{ role: NamingRole; serviceId: string; beforeServiceId: string | null }> = [];
    for (const checkRole of [
      { role: 'implementer' as const, principalId: effImplPid },
      { role: 'shepherd' as const, principalId: effShepPid },
      { role: 'verifier' as const, principalId: effVerPid },
    ]) {
      if (typeof checkRole.principalId !== 'string') continue;
      const svcId = await serviceIdForPrincipal(pool, checkRole.principalId);
      if (!svcId) continue;
      if (!(await canReadConnectorServiceIfEnforced(pool, rolesReqActor, svcId))) {
        sendApiError(res, 422, 'TASK_ROLE_PRINCIPAL_UNAVAILABLE', 'Every assigned Task role must resolve to an active Principal');
        return;
      }
      const ev = await connectorSelectabilityService.evaluateNaming(pool, {
        targetType: 'task',
        targetId: req.params.id,
        role: checkRole.role,
        serviceId: svcId,
        actor: rolesReqActor,
        authMethod: (req as AuthRequest).authMethod,
        scopes: (req as AuthRequest).scopes ?? null,
        sessionRole: (req as AuthRequest).sessionRole ?? null,
        auditActor: rolesAuditActor,
        skipWouldRefuseAudit: true,
      });
      if (ev.isConnector) {
        if (ev.outcome === 'conceal_nonexistent') {
          sendApiError(res, 422, 'TASK_ROLE_PRINCIPAL_UNAVAILABLE', 'Every assigned Task role must resolve to an active Principal');
          return;
        }
        if (ev.outcome === 'needs_approval') {
          pendingRoles.push({ role: checkRole.role, serviceId: ev.service.id, beforeServiceId: ev.beforeServiceId });
        }
      }
    }
    if (pendingRoles.length > 0) {
      const first = pendingRoles[0];
      const approvalId = await fileTaskConnectorProposal(req as AuthRequest, {
        targetId: req.params.id,
        role: first.role,
        serviceId: first.serviceId,
        beforeServiceId: first.beforeServiceId,
        requestingCredentialId: req.credentialId ?? null,
      });
      res.status(202).json({ success: true, pendingApproval: { role: first.role, approvalId } });
      return;
    }
    // TRM Shepherd execution delta v2 section 3.1: a new Connector Shepherd
    // must agree with the Task's `shepherd` role profile Connector (unless updated together below).
    if (typeof effShepPid === 'string' && roleProfilesMap?.shepherd === undefined) {
      try {
        await taskRoleProfileService.assertShepherdProfileConnectorMatch(pool, req.params.id, effShepPid);
      } catch (mismatch) {
        if (mismatch instanceof RequestFaultError) {
          sendApiError(res, mismatch.status, mismatch.code, mismatch.message);
          return;
        }
        throw mismatch;
      }
    }
    // §8.2/T36 (AZ-S3, review 731415a7 B3): a role mutation that would
    // record a CROSS-BOUND Agent role refuses BEFORE the write — an Agent
    // bound to Task A is never Shepherd/Verifier/Worker of Task B. The refusal is
    // audited with the affected chain.
    const crossBound = allPrincipals.find((principal) =>
      principal && principal.kind === 'agent' && !principal.legacyIdentity
      && principal.boundTaskId && principal.boundTaskId !== req.params.id);
    if (crossBound) {
      await auditService.record({
        action: 'task.role_assign', actor: auditActorFromRequest(req as AuthRequest), outcome: 'denied',
        resourceType: 'task', resourceId: req.params.id,
        metadata: {
          refusal: 'CROSS_BOUND_ROLE',
          agentPrincipalId: crossBound.id,
          boundTaskId: crossBound.boundTaskId,
          chain: await auditChainFor(pool, crossBound.id),
        },
      }).catch(() => undefined);
      sendApiError(res, 422, 'CROSS_BOUND_ROLE',
        'An Agent identity is task-bounded (design 4d961e37 §8.2/T36): it can hold roles only on its bound Task');
      return;
    }
    // §5.3 (active from deploy): refuse any NEW naming of an Agent in a role across all planes.
    const agentRole = allPrincipals.find((principal) => principal && principal.kind === 'agent');
    if (agentRole) {
      await auditService.record({
        action: 'task.role_assign', actor: auditActorFromRequest(req as AuthRequest), outcome: 'denied',
        resourceType: 'task', resourceId: req.params.id,
        metadata: {
          refusal: 'AGENT_ROLE_NOT_ALLOWED',
          agentPrincipalId: agentRole.id,
        },
      }).catch(() => undefined);
      sendApiError(res, 422, 'AGENT_ROLE_NOT_ALLOWED',
        'An Agent cannot be named in a Task role; roles name a Person or a Connector');
      return;
    }

    const shepherd = typeof effShepPid === 'string' ? principalById.get(effShepPid) : undefined;
    const implementer = typeof effImplPid === 'string' ? principalById.get(effImplPid) : undefined;
    const scopes = (req as AuthRequest).scopes;
    if (shepherd?.kind === 'service' && !scopesSatisfy(scopes, 'services:invoke')) {
      sendApiError(
        res,
        403,
        'SERVICE_INVOKE_REQUIRED',
        'Assigning a Service Principal as Shepherd requires services:invoke or root',
      );
      return;
    }
    if (implementer?.kind === 'service' && !scopesSatisfy(scopes, 'services:invoke')) {
      sendApiError(
        res,
        403,
        'SERVICE_INVOKE_REQUIRED',
        'Assigning a Service Principal as Worker requires services:invoke or root',
      );
      return;
    }

    // Card 3402be18 (E1255): a person's Verifier change lets a stored
    // Connector verifier profile follow; an Agent is refused as before.
    const verifierProfileFollow = verifierProfileFollowOf(req);
    const roleWriteReceipt: TaskExecutionWriteReceipt = { warnings: [], cleared: [] };
    const outcome = await taskManager.assignTaskRoles(req.params.id, {
      ...(body.implementerPrincipalId !== undefined ? { implementerPrincipalId: body.implementerPrincipalId as string | null } : {}),
      ...(body.intendedAssigneePrincipalId !== undefined ? { intendedAssigneePrincipalId: body.intendedAssigneePrincipalId as string | null } : {}),
      ...(effImplPid !== undefined && body.implementerPrincipalId === undefined && body.intendedAssigneePrincipalId === undefined ? { implementerPrincipalId: effImplPid } : {}),
      ...(body.shepherdPrincipalId !== undefined ? { shepherdPrincipalId: body.shepherdPrincipalId as string | null } : (effShepPid !== undefined ? { shepherdPrincipalId: effShepPid } : {})),
      ...(body.verifierPrincipalId !== undefined ? { verifierPrincipalId: body.verifierPrincipalId as string | null } : (effVerPid !== undefined ? { verifierPrincipalId: effVerPid } : {})),
      ...(body.implementerWarrantId !== undefined ? { implementerWarrantId: body.implementerWarrantId as string | null } : {}),
      ...(body.shepherdWarrantId !== undefined ? { shepherdWarrantId: body.shepherdWarrantId as string | null } : {}),
      ...(body.verifierWarrantId !== undefined ? { verifierWarrantId: body.verifierWarrantId as string | null } : {}),
      ...(roleProfilesMap !== undefined ? { roleProfiles: roleProfilesMap as any } : {}),
      warrantCaller: warrantCallerFromRequest(req as AuthRequest),
      roleGrantExpiry,
      consentDigests: body.consentDigests,
    }, auditActorFromRequest(req as AuthRequest), undefined, actorFromRequest(req as AuthRequest),
    undefined, undefined, undefined, verifierProfileFollow, requiresOwnerOrAdmin ? undefined : requestActor(req),
    undefined, roleWriteReceipt);
    if (outcome === 'not_found') {
      sendApiError(res, 404, 'TASK_NOT_FOUND', 'Task not found');
      return;
    }
    if (outcome === 'self_review') {
      sendApiError(res, 409, 'CLAIMANT_VERIFIER_CONFLICT', 'The Assignee and Verifier must be different Principals');
      return;
    }
    if (outcome === 'unavailable') {
      sendApiError(res, 503, 'TASK_ROLE_ASSIGNMENT_UNAVAILABLE', 'Task role assignment is unavailable');
      return;
    }
    const task = await taskManager.getTask(req.params.id);
    const roleWarnings = [
      ...(verifierProfileFollow.result ? [verifierProfileFollow.result] : []),
      ...roleWriteReceipt.warnings,
    ];
    emitWakeTrigger();
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, await attachTaskSelectability(req as AuthRequest, task)),
      ...(roleWarnings.length > 0 ? { warnings: roleWarnings } : {}),
      ...(roleWriteReceipt.cleared.length > 0 ? { cleared: roleWriteReceipt.cleared } : {}),
    });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendContentConsentFault(res, error)) return;
    // E1190 S3 (delta v2 B2): 422 with details.field, never 503.
    if (sendVerifierProfileMismatch(res, error)) return;
    if (error instanceof ProfileValidationError) {
      res.status(error.status).json({
        success: false,
        error: error.message,
        code: error.code,
        message: error.message,
        ...(error.field ? { field: error.field } : {}),
      });
      return;
    }
    if (error instanceof AssignmentAccessError) {
      res.status(error.status).json({
        success: false,
        error: error.message,
        code: error.code,
        message: error.message,
        ...(error.field ? { field: error.field } : {}),
      });
      return;
    }
    if (error instanceof ForbiddenFault) {
      sendApiError(res, error.status, error.code, error.message);
      return;
    }
    if (error instanceof RequestFaultError) {
      sendApiError(res, error.status, error.code, error.message);
      return;
    }
    sendApiError(res, 503, 'TASK_ROLE_ASSIGNMENT_UNAVAILABLE', 'Task role assignment is unavailable');
  }
});

/**
 * PATCH /tasks/:id
 * Update an existing task
 */
/**
 * Card e8abb985 slice OL-4 (design v0.2 section 6.1, Amendment 1 A4): ONE item
 * of a bulk remap, written through the same Task writer a single
 * `PATCH /tasks/:id` of the role's execution settings uses: the payload goes
 * through `resolveExecutionProfileWrite` (the implementer's executionProfile,
 * the services:invoke gate, the descriptor pin), the Connector naming check of
 * this route (a naming that needs approval is not filed from a bulk act: the
 * item is refused with CONNECTOR_NEEDS_APPROVAL and nothing is written), then
 * `updateTask` inside the CALLER's transaction - so keep-or-clear, `cleared[]`,
 * the timeline entry and the owner notice happen exactly as for one edit.
 * The caller (ConnectorDriftRemapService) has already decided the point
 * authority (Task write) the route's guard chain decides for a PATCH.
 */
export async function applyTaskRoleRemapWrite(
  req: AuthRequest,
  taskId: string,
  body: Record<string, unknown>,
  transaction: CreationTransaction,
  receipt: TaskExecutionWriteReceipt,
): Promise<void> {
  const updates = await resolveExecutionProfileWrite(publicTaskBody(body), req);
  const authActor = req.authorizationActor ?? actorFromRequest(req);
  const checks: Array<{ role: NamingRole; serviceId: string; profileTarget: boolean; hasUnitOrInputs: boolean }> = [];
  if (typeof (updates as any).executionServiceId === 'string') {
    const ep = (updates as any).executionProfile as Record<string, any> | undefined;
    const has = Boolean(ep?.unitRef || (ep?.unitInputs && Object.keys(ep.unitInputs).length > 0));
    checks.push({ role: 'implementer', serviceId: String((updates as any).executionServiceId), profileTarget: has, hasUnitOrInputs: has });
  }
  const rps = (updates as any).roleProfiles;
  for (const r of ['shepherd', 'verifier'] as const) {
    const rp = rps && typeof rps === 'object' ? rps[r] : undefined;
    if (!rp || typeof rp !== 'object' || !rp.serviceId) continue;
    const has = Boolean(rp.unitRef) || Boolean(rp.unitInputs && typeof rp.unitInputs === 'object' && Object.keys(rp.unitInputs).length > 0);
    checks.push({ role: r, serviceId: String(rp.serviceId), profileTarget: true, hasUnitOrInputs: has });
  }
  for (const c of checks) {
    const ev = await connectorSelectabilityService.evaluateNaming(transaction.client, {
      targetType: 'task',
      targetId: taskId,
      role: c.role,
      serviceId: c.serviceId,
      actor: authActor,
      authMethod: req.authMethod,
      scopes: req.scopes ?? null,
      sessionRole: req.sessionRole ?? null,
      auditActor: auditActorFromRequest(req),
      profileTarget: c.profileTarget,
      skipWouldRefuseAudit: true,
      hasUnitOrInputs: c.hasUnitOrInputs,
      callerIsAutomation: false,
    });
    if (ev.isConnector && ev.outcome === 'conceal_nonexistent') {
      throw new ProfileValidationError(422, 'PROFILE_SERVICE_NOT_FOUND', 'executionProfile.serviceId names no registered Service', `roleProfiles.${c.role}.serviceId`);
    }
    if (ev.isConnector && ev.outcome === 'needs_approval') {
      throw new RequestFaultError(409, 'CONNECTOR_NEEDS_APPROVAL', 'Naming this Connector for the role needs an approval; edit the role singly to file it');
    }
  }
  await taskManager.updateTask(
    taskId, updates, transaction.actor, undefined, transaction, body,
    undefined, undefined, undefined, undefined, undefined, receipt,
  );
}

router.patch('/:id', idempotent('task.patch'), async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (rejectCallerWrittenTaskRoles(req, res)) return;
    // Card 754c6f9f (E1190 S5, E1212): a role-bound Agent edits only its own
    // role's execution profile; refused here, before any write.
    await refuseCrossRoleProfileEdit(req);
    // Card c3880767: the write sees the caller's PUBLIC keys only. They are
    // picked BEFORE the pipeline, because the pipeline attaches the assigning
    // act's date to its payload under a Symbol key. Server-written keys were
    // refused by name above; any other key is dropped, as it always was.
    const updates = await resolveExecutionProfileWrite(publicTaskBody(req.body), req);
    // Card 69943b61: a Warrant is dropped only by a caller holding services:invoke.
    await refuseWarrantDropWithoutInvoke(updates, req);
    // RB3 (§8.3): picking a role Warrant enforces who may set that role on the Task.
    const patchRp = (updates as any).roleProfiles;
    if (patchRp && typeof patchRp === 'object' && !Array.isArray(patchRp)) {
      if (patchRp.implementer && typeof patchRp.implementer === 'object'
        && patchRp.implementer.warrantId !== undefined && patchRp.implementer.warrantId !== null
        && (updates as any).executionProfile === undefined) {
        if (!scopesSatisfy((req as AuthRequest).scopes, 'services:invoke')) {
          throw new ProfileValidationError(
            403,
            'PROFILE_INVOKE_REQUIRED',
            'picking an implementer Warrant requires services:invoke (or root)',
            'roleProfiles.implementer.warrantId',
          );
        }
      }
      if (patchRp.shepherd && typeof patchRp.shepherd === 'object' && patchRp.shepherd.warrantId !== undefined) {
        if (!(await hasTaskOwnerOrAdminStanding(req as AuthRequest, req.params.id, 'Picking Shepherd Warrant'))) {
          sendApiError(res, 403, 'OWNER_OR_ADMIN_REQUIRED',
            'Picking or clearing roleProfiles.shepherd.warrantId requires Account Owner, Project Owner, or Administrator authority');
          return;
        }
      }
      if (patchRp.verifier && typeof patchRp.verifier === 'object' && patchRp.verifier.warrantId !== undefined) {
        if ((req as AuthRequest).principal?.kind === 'agent') {
          sendApiError(res, 403, 'AGENT_NOT_ALLOWED',
            'An Agent cannot pick or clear roleProfiles.verifier.warrantId (§8.3)');
          return;
        }
      }
    }
    if (updates.phaseId !== undefined) updates.phaseId = normalizePhaseIdWrite(updates.phaseId);
    // The same function the create route calls, so the two surfaces cannot
    // drift about what `notes` means. `in` rather than `!== undefined`: an
    // explicit `notes: undefined` is absence, and both are left absent.
    if ('notes' in updates) updates.notes = normalizeTaskNotesWrite(updates.notes);
    if ('feedback' in updates) {
      if ('notes' in updates) {
        sendApiError(res, 400, 'FEEDBACK_CONFLICTS_WITH_NOTES', 'Send either notes or feedback, not both');
        return;
      }
      (updates as any).feedback = normalizeTaskFeedbackWrite(
        (updates as any).feedback,
        updates.status !== undefined,
      );
      if ((updates as any).feedback === undefined) {
        sendApiError(res, 400, 'INVALID_TASK_FEEDBACK', 'feedback must be a non-empty string of at most 20000 characters', undefined, { field: 'feedback' });
        return;
      }
    }
    if ('parentId' in updates) updates.parentId = normalizeTaskParentIdWrite(updates.parentId);
    let dueAtResolution: DueAtResolution | undefined;
    if ('dueAt' in updates) {
      const normalized = await normalizeTaskDueAtWrite(updates.dueAt, dueAtResolver);
      updates.dueAt = normalized.value;
      dueAtResolution = normalized.resolution;
    }

    // Validate thinking/effort level if provided (Q4 A)
    const validThinkingLevels: readonly string[] = TELEMETRY_REASONING_EFFORTS;
    if (updates.thinking && !validThinkingLevels.includes(updates.thinking)) {
      res.status(400).json({ success: false, error: `Invalid thinking level: "${updates.thinking}". Must be one of: ${validThinkingLevels.join(', ')}` });
      return;
    }

    // Agent role enforcement for task status moves
    let dodWarning: string | undefined;
    let priorStatus: string | undefined;
    if (updates.status) {

      // Lifecycle gate (non-blocking): warn on ideas -> todo without a
      // definitionOfDone. The move still succeeds; the response carries a
      // 'warning' field callers may surface (CLI prints it).
      const existing = await taskManager.getTask(req.params.id);
      if (existing) {
        priorStatus = existing.status;
        const effectiveDod = updates.definitionOfDone !== undefined
          ? updates.definitionOfDone
          : (existing as any).definitionOfDone;
        dodWarning = dodWarningForStatusChange(existing.status, updates.status, effectiveDod);
      }
    }

    const patchAuthReq = req as AuthRequest;
    const patchCallerIsAgent = patchAuthReq.delegationLinks?.[0]?.kind === 'agent';
    const patchCallerIsMarked = await ensureCallerAutomationMark(patchAuthReq);
    const patchAuthActor = patchAuthReq.authorizationActor ?? actorFromRequest(patchAuthReq);
    const patchAuditActor = auditActorFromRequest(patchAuthReq);
    const patchChecks: Array<{
      role: NamingRole;
      serviceId: string;
      profileTarget: boolean;
      hasUnitOrInputs: boolean;
      profile?: Record<string, unknown> | null;
    }> = [];
    if (typeof (updates as any).executionServiceId === 'string') {
      const ep = (updates as any).executionProfile as Record<string, any> | undefined;
      const implHasUnitOrInputs = Boolean(ep?.unitRef || (ep?.unitInputs && Object.keys(ep.unitInputs).length > 0));
      patchChecks.push({
        role: 'implementer',
        serviceId: String((updates as any).executionServiceId),
        profileTarget: implHasUnitOrInputs,
        hasUnitOrInputs: implHasUnitOrInputs,
        ...(ep ? {
          profile: {
            descriptorVersion: ep.descriptorVersion ?? null,
            unitRef: ep.unitRef ?? null,
            unitInputs: ep.unitInputs ?? {},
            options: ep.options ?? {},
            parameters: ep.parameters ?? null,
          },
        } : {}),
      });
    }
    if ((updates as any).roleProfiles && typeof (updates as any).roleProfiles === 'object') {
      for (const r of ['shepherd', 'verifier'] as const) {
        const rp = (updates as any).roleProfiles[r];
        if (!rp || typeof rp !== 'object') continue;
        const rpHasUnitOrInputs = (rp.unitRef !== undefined && rp.unitRef !== null && rp.unitRef !== '')
          || (rp.unitInputs !== undefined && rp.unitInputs !== null && typeof rp.unitInputs === 'object' && Object.keys(rp.unitInputs).length > 0);
        let checkSvcId = rp.serviceId ? String(rp.serviceId) : null;
        if (!checkSvcId && rpHasUnitOrInputs) {
          const curSvcRes = await pool.query(
            `SELECT COALESCE(trp.service_id, s_role.id)::text AS sid
               FROM tasks t
               LEFT JOIN task_role_profiles trp ON trp.task_id = t.id AND trp.role = $2
               LEFT JOIN services s_role ON s_role.principal_id = ${r === 'shepherd' ? 't.shepherd_principal_id' : 't.verifier_principal_id'}
                                        AND s_role.kind IN ('connector', 'gateway')
              WHERE t.id = $1::uuid`,
            [req.params.id, r],
          );
          checkSvcId = curSvcRes.rows[0]?.sid ? String(curSvcRes.rows[0].sid) : null;
        }
        if (checkSvcId) {
          patchChecks.push({
            role: r,
            serviceId: checkSvcId,
            profileTarget: true,
            hasUnitOrInputs: rpHasUnitOrInputs,
            profile: {
              ...(rp.descriptorVersion !== undefined ? { descriptorVersion: rp.descriptorVersion } : {}),
              ...(rp.unitRef !== undefined ? { unitRef: rp.unitRef } : {}),
              ...(rp.unitInputs !== undefined ? { unitInputs: rp.unitInputs } : {}),
              ...(rp.options !== undefined ? { options: rp.options } : {}),
              ...(rp.parameters !== undefined ? { parameters: rp.parameters } : {}),
              ...(rp.model !== undefined ? { model: rp.model } : {}),
              ...(rp.effort !== undefined ? { effort: rp.effort } : {}),
              ...(rp.personalityId !== undefined ? { personalityId: rp.personalityId } : {}),
            },
          });
        }
      }
    }
    const patchPending: Array<{
      role: NamingRole;
      serviceId: string;
      beforeServiceId: string | null;
      profileTarget: boolean;
      profile?: Record<string, unknown> | null;
    }> = [];
    for (const c of patchChecks) {
      const ev = await connectorSelectabilityService.evaluateNaming(pool, {
        targetType: 'task',
        targetId: req.params.id,
        role: c.role,
        serviceId: c.serviceId,
        actor: patchAuthActor,
        authMethod: patchAuthReq.authMethod,
        scopes: patchAuthReq.scopes ?? null,
        sessionRole: patchAuthReq.sessionRole ?? null,
        auditActor: patchAuditActor,
        profileTarget: c.profileTarget,
        skipWouldRefuseAudit: true,
        hasUnitOrInputs: c.hasUnitOrInputs,
        callerIsAutomation: patchCallerIsAgent || patchCallerIsMarked,
      });
      if (ev.isConnector) {
        if (ev.outcome === 'conceal_nonexistent') {
          const field = c.profileTarget ? `roleProfiles.${c.role}.serviceId` : 'executionProfile.serviceId';
          throw new ProfileValidationError(422, 'PROFILE_SERVICE_NOT_FOUND', 'executionProfile.serviceId names no registered Service', field);
        }
        if (ev.outcome === 'needs_approval') {
          patchPending.push({
            role: c.role,
            serviceId: ev.service.id,
            beforeServiceId: ev.beforeServiceId,
            profileTarget: c.profileTarget,
            profile: c.profile ?? null,
          });
        }
      }
    }
    if (patchPending.length > 0) {
      const first = patchPending[0];
      const approvalId = await fileTaskConnectorProposal(patchAuthReq, {
        targetId: req.params.id,
        role: first.role,
        serviceId: first.serviceId,
        beforeServiceId: first.beforeServiceId,
        profileTarget: first.profileTarget,
        profile: first.profile ?? null,
        requestingCredentialId: req.credentialId ?? null,
      });
      res.status(202).json({ success: true, pendingApproval: { role: first.role, approvalId } });
      return;
    }

    const updateWriteReceipt: TaskExecutionWriteReceipt = { warnings: [], cleared: [] };
    const task = await taskManager.updateTask(
      req.params.id,
      updates,
      requestActor(req),
      // Card 9c177e6a: `updates.project` rewrites `project_id`, so the generic
      // PATCH is a MOVE surface and carries the same target decision the
      // create does. The catch below already relays a RequestFaultError by
      // class, so the refusal arrives as 404 PROJECT_NOT_FOUND.
      authorizedProjectTarget(req as AuthRequest),
      undefined,
      // Shape evidence only: DB checks the original payload together with
      // actual updates and the locked source state before choosing authority.
      req.body,
      undefined,
      undefined,
      undefined,
      authorizedParentTaskTarget(req as AuthRequest),
      undefined,
      updateWriteReceipt,
    );

    // Unified archive policy (task 7d2a60a6): PATCH status->archived carries
    // the same warning as POST /tasks/:id/archive when the task was not
    // completed at archive time. The optional body field `archiveReason`
    // flowed through updates into updateTask, which appended it to task notes.
    let archiveWarning: string | undefined;
    if (updates.status === 'archived' && priorStatus && priorStatus !== 'archived') {
      archiveWarning = archiveWarningForStatus(
        priorStatus,
        (task.archiveDisposition ?? 'abandoned') as ArchiveDisposition
      );
    }

    // Add computed dependency fields (same as GET endpoints)
    const taskWithDeps = {
      ...task,
      blocked: await taskManager.isTaskBlocked(task.id),
      blockingTasks: (await taskManager.getBlockingTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
      dependentTasks: (await taskManager.getDependentTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
    };

    // Card 41e24358 (E284): a move INTO Review without a usable Verifier
    // carries VERIFIER_NOT_USABLE. Never a refusal: the move has committed.
    const verifierWarnings = updates.status === 'review' && priorStatus !== 'review'
      ? await reviewVerifierWarnings(req, task.id) : [];
    const sealedTouched = sealedFieldsForUpdates(updates as Record<string, unknown>);
    const consentWarnings = sealedTouched.length > 0
      ? await taskContentConsentService.warningsForSealedEdit(pool, { taskId: task.id, fields: sealedTouched })
      : [];
    const allWarnings = [...verifierWarnings, ...consentWarnings, ...updateWriteReceipt.warnings];

    // dodWarning (ideas->todo) and archiveWarning (->archived) are mutually
    // exclusive transitions, but join defensively if both ever appear. The
    // Verifier warning is folded into the same string (check F1), because the
    // MCP move and the CLI print only `warning`.
    const warning = [dodWarning, archiveWarning, ...allWarnings.map((entry) => entry.message)]
      .filter(Boolean).join('; ') || undefined;
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, await attachTaskSelectability(req as AuthRequest, taskWithDeps)),
      ...(warning ? { warning } : {}),
      ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
      ...(updateWriteReceipt.cleared.length > 0 ? { cleared: updateWriteReceipt.cleared } : {}),
      ...(dueAtResolution ? { dueAtResolution } : {}),
      ...(await roleGrantExpiryReceipt(task.id, Boolean(updates.executionServiceId), assigningActExpiry(updates))),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendContentConsentFault(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (sendTaskReportLinkRouteRequired(res, err)) return;
    if (sendLifecyclePolicyError(res, err)) return;
    if (sendVerifierProfileMismatch(res, err)) return;
    if (err instanceof ProfileValidationError) {
      // Fixed-text diagnostics only — the profile pipeline's messages are
      // board-authored and the raw object never reaches the log sink.
      const errorId = logCaughtFailure('[Tasks API] execution-profile write refused', err);
      res.status(err.status).json({ success: false, error: err.message, code: err.code, errorId, ...(err.field ? { field: err.field } : {}) });
      return;
    }
    // RH-P3.AZ-S7: the coupling's refusals are contract answers, not
    // failures — a caller must learn that its assignment had no viable
    // access vehicle, and with which code (ruling 7440b579 R1).
    if (err instanceof AssignmentAccessError) {
      const errorId = logCaughtFailure('[Tasks API] assignment-access coupling refused the write', err);
      res.status(err.status).json({ success: false, error: err.message, code: err.code, errorId, ...(err.field ? { field: err.field } : {}) });
      return;
    }
    if (sendPhaseBindingRefusal(res, err)) return;
    if (sendTaskFieldRefusal(res, err)) return;
    if (isStringTooLongError(err)) { sendStringTooLongError(res, 'task', err); return; }
    if (err instanceof DependencyValidationError) {
      res.status(400).json({ success: false, error: err.message, code: err.code, offendingIds: err.offendingIds });
      return;
    }
    if (err instanceof RequestFaultError) {
      res.status(err.status).json(requestFaultBody(err));
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error updating task:', err);
    res.status(500).json({ success: false, code: 'TASK_UPDATE_FAILED', error: 'The task could not be updated', errorId });
  }
});

/**
 * PATCH /tasks/{id}/access — the exceptional Task confidentiality mode.
 *
 * Privileged, explicit and audited, exactly as `PATCH /phases/{id}/access` is
 * (owner ruling 44ee41f2; migration 117). It is a SEPARATE route from the
 * ordinary content PATCH on purpose: no content edit can reach the column, so
 * inheritance semantics can never change as a side effect of an edit or of
 * adding a grant. It rides `tasks:admin` in `scopeMap` and the shared
 * point-authorization gate classifies an `/access` tail as the `admin` action.
 *
 * There is no `revision` key here because `tasks` carries no revision column;
 * the service takes a row lock and refuses a no-op flip with 409 instead.
 */
router.patch('/:id/access', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const unknownKeys = Object.keys(body).filter((key) => key !== 'restricted' && key !== 'reason');
    if (unknownKeys.length > 0) {
      res.status(400).json({
        success: false, code: 'UNKNOWN_BODY_KEY',
        error: 'Only restricted and reason may be sent to the Task access policy',
      });
      return;
    }
    const actorPrincipalId = (req as AuthRequest).principal?.id;
    if (!actorPrincipalId) {
      res.status(403).json({
        success: false, code: 'PRINCIPAL_REQUIRED',
        error: 'A resolved Principal is required for Task access-policy changes',
      });
      return;
    }
    const policyGate = await objectRoleService.requireAccessPolicyStanding(req as AuthRequest, 'task', req.params.id);
    if (!policyGate.allowed) {
      res.status(policyGate.status).json({ success: false, code: policyGate.code, error: policyGate.message });
      return;
    }
    const authReq = req as AuthRequest;
    const actorHandle = authReq.principal?.handle ?? authReq.userId ?? null;
    const policy = await taskAccessService.setRestrictedAccess(req.params.id, {
      restricted: body.restricted,
      reason: body.reason,
      actorPrincipalId,
      ...(actorHandle ? { actorHandle } : {}),
      ...(authReq.authMethod ? { audit: auditActorFromRequest(authReq) } : {}),
    });
    res.json({ success: true, task: { id: policy.taskId, restrictedAccess: policy.restrictedAccess } });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error changing the Task access policy:', err);
    res.status(500).json({
      success: false, code: 'TASK_ACCESS_FAILED',
      error: 'The Task access policy could not be changed', errorId,
    });
  }
});

/**
 * DELETE /tasks/:id
 * Delete a task (and its subtasks)
 */
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    await taskManager.deleteTask(req.params.id, requestActor(req));
    res.json({ success: true });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (sendTaskReportLinkRouteRequired(res, err)) return;
    if (sendLifecyclePolicyError(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
    } else {
      const errorId = logCaughtFailure('[Tasks API] Error deleting task:', err);
      res.status(500).json({ 
        success: false, 
        error: 'The task could not be deleted',
        code: 'TASK_DELETE_FAILED',
        errorId
      });
    }
  }
});

/**
 * POST /tasks/:id/notes  { text }
 *
 * Server-side append with a timestamped attribution line. Notes live in a
 * single TEXT column (migration 041), so every client that appends by reading,
 * concatenating and PATCHing races every other one — the last writer silently
 * discards whatever landed in between. Appending in one statement inside the
 * database removes the race entirely, which matters most for the MCP notes
 * tool and for concurrent agents writing progress to the same task.
 */
router.post('/:id/notes', idempotent('task.note.append'), async (req: Request, res: Response): Promise<void> => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) {
      res.status(400).json({ success: false, error: 'text is required' });
      return;
    }
    if (text.length > TASK_NOTE_MAX_LENGTH) {
      res.status(400).json({ success: false, error: `text must be ${TASK_NOTE_MAX_LENGTH} characters or fewer` });
      return;
    }

    const actor = requestActor(req);
    const entry = formatAttributedTaskNoteEntry(text, actor.handle);

    // COALESCE so the first note on a task with NULL notes still lands.
    // RH-P3.C1 (round 3 review): the note append is a Task write every feed
    // consumer can observe, and this route bypasses TaskManagerDB — so the
    // append and its task.updated emission commit or vanish together here.
    const client = await pool.connect();
    let updated;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [req.params.id]);
      await taskContentConsentService.assertTaskTextUnlockedForEditWithin(client, {
        taskId: req.params.id,
        caller: consentCallerOf(req),
        fields: ['notes'],
      });
      let beforeConsentSnapshot = null;
      if (actor.principalId) {
        beforeConsentSnapshot = await taskContentConsentService.readSealedTaskSnapshot(client, req.params.id);
      }
      updated = await client.query(
        `UPDATE tasks SET notes = COALESCE(notes, '') || $2, updated_at = NOW()
          WHERE id = $1
          RETURNING id, title, notes, project_id, owner_principal_id`,
        [req.params.id, entry]
      );
      if (updated.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ success: false, error: 'Task not found' });
        return;
      }
      if (beforeConsentSnapshot) {
        await taskContentConsentService.confirmEditedFieldsByChainWithin(client, {
          taskId: req.params.id,
          fields: ['notes'],
          beforeSnapshot: beforeConsentSnapshot,
          actorPrincipalId: actor.principalId ?? null,
        });
      }
      await feedEventService.emit(client, {
        name: 'task.updated',
        objectType: 'task',
        objectId: updated.rows[0].id,
        actorPrincipalId: actor.principalId ?? null,
        actorHandle: actor.handle ?? null,
        projectId: updated.rows[0].project_id ?? null,
        ownerPrincipalId: updated.rows[0].owner_principal_id ?? null,
        payload: { fields: ['notes'] },
      });
      await client.query('COMMIT');
    } catch (txnError) {
      await client.query('ROLLBACK');
      throw txnError;
    } finally {
      client.release();
    }

    // This endpoint writes notes by direct SQL rather than through
    // TaskManagerDB.updateTask, so it does NOT inherit that path's history
    // recording — the attribution row has to be written here explicitly. It
    // was missing, which made "no notes mutation is invisible" false on the
    // one endpoint built for writing notes.
    taskHistoryService.recordChange(
      updated.rows[0].id, updated.rows[0].title, 'notes', null, null,
      actor.handle, actor.principalId
    );

    const noteWarnings = await taskContentConsentService.warningsForSealedEdit(pool, {
      taskId: updated.rows[0].id,
      fields: ['notes'],
    });
    res.json({
      success: true,
      taskId: updated.rows[0].id,
      appended: entry.trim(),
      ...(noteWarnings.length > 0 ? { warning: noteWarnings.map((w) => w.message).join('; '), warnings: noteWarnings } : {}),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendContentConsentFault(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (isStringTooLongError(err)) {
      sendStringTooLongError(res, 'task note', err);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error appending note:', err);
    res.status(500).json({ success: false, error: 'The note could not be appended', code: 'NOTE_APPEND_FAILED', errorId });
  }
});

/**
 * POST /tasks/:id/archive
 * Archive a task from ANY status (unified archive policy, task 7d2a60a6).
 * Body (optional): { reason?: string } — appended to task notes as
 * "Archived (<disposition>): <reason>". `archiveReason` is accepted as an
 * alias to mirror the PATCH body field.
 * Response: { success, archived, disposition, warning?, task } — `warning`
 * ("archiving non-completed task (disposition: ...)") is present when the
 * task was not completed at archive time.
 */
/**
 * POST /tasks/bulk-archive — bulk archive of COMPLETED Tasks by explicit id
 * list (design 986be411 §4, E3). Body: { taskIds: string[], reason? }.
 * Server cap 200 ids per request (client batches above it). Per-Task
 * results are reported honestly — partial failure is data, never a silent
 * skip. Each archived Task carries the same audit trail as a single archive.
 *
 * Keyed retry (card 2bc7b303, subtask 2085113; E960 item 3): an optional
 * Idempotency-Key mounts `task.bulk.archive`. A same-key retry of a stored
 * answer that still holds a Task not archived RESUMES (middleware
 * RESUMABLE_OPERATIONS): every Task is checked again under current authority,
 * a Task the stored answer reports archived is carried (`carried: true`)
 * without a second act, and only the rest reach the archive. A Task the caller
 * can no longer write answers NOT_FOUND, carried or not. `readBack` compares
 * expected against actual for every Task the caller may write.
 */
const BULK_ARCHIVE_CAP = 200;

/** The archived rows of a stored bulk answer, by id; anything else is ignored. */
function carriedBulkArchive(stored: string | undefined): Map<string, 'ARCHIVED' | 'ALREADY_ARCHIVED'> {
  const out = new Map<string, 'ARCHIVED' | 'ALREADY_ARCHIVED'>();
  if (stored === undefined) return out;
  try {
    const answer = JSON.parse(stored) as { results?: unknown };
    if (!Array.isArray(answer.results)) return out;
    for (const row of answer.results as Array<{ id?: unknown; archived?: unknown; code?: unknown }>) {
      if (row && typeof row.id === 'string' && row.archived === true) {
        out.set(row.id, row.code === 'ALREADY_ARCHIVED' ? 'ALREADY_ARCHIVED' : 'ARCHIVED');
      }
    }
  } catch { /* An unreadable stored answer carries nothing: every Task is checked afresh. */ }
  return out;
}

function carriedBatchId(stored: string | undefined): string | null {
  if (stored === undefined) return null;
  try {
    const answer = JSON.parse(stored) as { batchId?: unknown };
    return typeof answer.batchId === 'string' && isValidTaskId(answer.batchId) ? answer.batchId : null;
  } catch {
    return null;
  }
}

function carriedBulkUnarchive(
  stored: string | undefined,
): Map<string, { code: string; restoredTo?: string; derivedFrom?: 'history' | 'fallback' }> {
  const out = new Map<string, { code: string; restoredTo?: string; derivedFrom?: 'history' | 'fallback' }>();
  if (stored === undefined) return out;
  try {
    const answer = JSON.parse(stored) as { results?: unknown };
    if (!Array.isArray(answer.results)) return out;
    for (const row of answer.results as Array<{ id?: unknown; restored?: unknown; code?: unknown; restoredTo?: unknown; derivedFrom?: unknown }>) {
      if (row && typeof row.id === 'string' && row.restored === true) {
        out.set(row.id, {
          code: typeof row.code === 'string' ? row.code : 'UNARCHIVED',
          ...(typeof row.restoredTo === 'string' ? { restoredTo: row.restoredTo } : {}),
          ...(row.derivedFrom === 'history' || row.derivedFrom === 'fallback' ? { derivedFrom: row.derivedFrom } : {}),
        });
      }
    }
  } catch { /* Unreadable stored answer carries nothing. */ }
  return out;
}

router.post('/bulk-archive', idempotent('task.bulk.archive'), async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body || {};
    const taskIds = body.taskIds;
    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      res.status(400).json({ success: false, error: 'taskIds must be a non-empty array of Task ids' });
      return;
    }
    if (taskIds.length > BULK_ARCHIVE_CAP) {
      res.status(400).json({
        success: false,
        error: `taskIds exceeds the server cap of ${BULK_ARCHIVE_CAP}; batch the request`,
        code: 'BULK_CAP_EXCEEDED',
        cap: BULK_ARCHIVE_CAP,
      });
      return;
    }
    const invalid = taskIds.filter((id: unknown) => typeof id !== 'string' || !isValidTaskId(id as string));
    if (invalid.length > 0) {
      res.status(400).json({ success: false, error: `taskIds must be full Task UUIDs (${invalid.length} invalid)` });
      return;
    }
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason : undefined;
    // Per-Task WRITE authority before any mutation (review d2ed1775 B2). An
    // out-of-grant Task reports NOT_FOUND — concealment: the caller learns
    // nothing an unauthorized point read would not already refuse.
    const writableIds = new Set(await filterAuthorizedResources(
      req as AuthRequest,
      'write',
      taskIds as string[],
      (id: string) => ({ type: 'task', id }),
    ));
    const resumed = resumedAnswer(req);
    const carried = carriedBulkArchive(resumed);
    const writable = (taskIds as string[]).filter(id => writableIds.has(id));
    const before = await taskManager.bulkArchiveSnapshot(writable);
    const batchId = carriedBatchId(resumed) ?? randomUUID();
    const startedAt = new Date();
    const outcome = await runWithBulkBatch(
      batchId,
      () => taskManager.bulkArchiveCompleted(
        writable.filter(id => !carried.has(id)),
        { reason },
        requestActor(req)
      ),
      ['task.archived'],
    );
    const byId = new Map(outcome.results.map(result => [result.id, result]));
    const results: Array<{ id: string; archived: boolean; code: string; error?: string; carried?: boolean }> =
      (taskIds as string[]).map(id => {
        const notFound = { id, archived: false, code: 'NOT_FOUND', error: 'Task not found' };
        if (!writableIds.has(id)) return notFound;
        const fresh = byId.get(id);
        if (fresh) return fresh;
        const prior = carried.get(id);
        return prior ? { id, archived: true, code: prior, carried: true } : notFound;
      });
    const archivedCount = results.filter(r => r.archived).length;
    // The act has happened: a read-back that cannot run is reported, never a
    // 500 that would discard the per-Task results this call produced.
    let readBack: Record<string, unknown>;
    try {
      readBack = { ...(await taskManager.bulkArchiveReadBack(results, before, startedAt)) };
    } catch (readBackError) {
      const errorId = logCaughtFailure('[Tasks API] bulk archive read-back failed:', readBackError);
      readBack = { checked: 0, clean: false, drift: [], unavailable: true, errorId };
    }
    res.json({
      success: true, batchId, results, archivedCount, failedCount: results.length - archivedCount, readBack,
      ...(resumed !== undefined ? { retry: { resumed: true, carried: results.filter(r => r.carried).length } } : {}),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    // Safety floor (review f98d127b B1): fixed envelope, never the exception.
    const errorId = logCaughtFailure('[Tasks API] Error bulk-archiving tasks:', err);
    res.status(500).json({ success: false, error: 'The bulk archive could not be executed', code: 'BULK_ARCHIVE_FAILED', errorId });
  }
});

/**
 * POST /tasks/:id/unarchive — unarchive to the PRIOR state (design 986be411
 * §4, owner ruling E5; resolves 7092b73d): history-derived target with
 * fallback Completed. 409 when the Task is not archived.
 * Response: { success, task, restoredTo, derivedFrom: 'history' | 'fallback' }.
 */
/**
 * POST /tasks/bulk-unarchive — restore up to BULK_ARCHIVE_CAP archived Tasks
 * in one grouped Timeline batch (5.4 / E1489). Human-only restore rules apply
 * per Task; unauthorized or missing Tasks report NOT_FOUND for concealment.
 */
router.post('/bulk-unarchive', idempotent('task.bulk.unarchive'), async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body || {};
    const taskIds = body.taskIds;
    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      res.status(400).json({ success: false, error: 'taskIds must be a non-empty array of Task ids' });
      return;
    }
    if (taskIds.length > BULK_ARCHIVE_CAP) {
      res.status(400).json({
        success: false,
        error: `taskIds exceeds the server cap of ${BULK_ARCHIVE_CAP}; batch the request`,
        code: 'BULK_CAP_EXCEEDED',
        cap: BULK_ARCHIVE_CAP,
      });
      return;
    }
    const invalid = taskIds.filter((id: unknown) => typeof id !== 'string' || !isValidTaskId(id as string));
    if (invalid.length > 0) {
      res.status(400).json({ success: false, error: `taskIds must be full Task UUIDs (${invalid.length} invalid)` });
      return;
    }
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason : undefined;
    const writableIds = new Set(await filterAuthorizedResources(
      req as AuthRequest,
      'write',
      taskIds as string[],
      (id: string) => ({ type: 'task', id }),
    ));
    const resumed = resumedAnswer(req);
    const carried = carriedBulkUnarchive(resumed);
    const batchId = carriedBatchId(resumed) ?? randomUUID();
    const writable = (taskIds as string[]).filter(id => writableIds.has(id));
    const before = await taskManager.bulkArchiveSnapshot(writable);
    const startedAt = new Date();
    const outcome = await runWithBulkBatch(
      batchId,
      () => taskManager.bulkUnarchiveTasks(
        writable.filter(id => !carried.has(id)),
        { reason },
        requestActor(req),
      ),
      ['task.unarchived'],
    );
    const byId = new Map(outcome.results.map(result => [result.id, result]));
    const results: Array<{
      id: string;
      restored: boolean;
      restoredTo?: string;
      derivedFrom?: 'history' | 'fallback';
      code: string;
      error?: string;
      carried?: boolean;
    }> = (taskIds as string[]).map(id => {
      const notFound = { id, restored: false, code: 'NOT_FOUND', error: 'Task not found' };
      if (!writableIds.has(id)) return notFound;
      const fresh = byId.get(id);
      if (fresh) return fresh;
      const prior = carried.get(id);
      return prior ? { id, restored: true, ...prior, carried: true } : notFound;
    });
    const restoredCount = results.filter(r => r.restored).length;
    let readBack: Record<string, unknown>;
    try {
      readBack = { ...(await taskManager.bulkUnarchiveReadBack(results, before, startedAt)) };
    } catch (readBackError) {
      const errorId = logCaughtFailure('[Tasks API] bulk unarchive read-back failed:', readBackError);
      readBack = { checked: 0, clean: false, drift: [], unavailable: true, errorId };
    }
    res.json({
      success: true,
      batchId,
      results,
      restoredCount,
      failedCount: results.length - restoredCount,
      readBack,
      ...(resumed !== undefined ? { retry: { resumed: true, carried: results.filter(r => r.carried).length } } : {}),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error bulk-unarchiving tasks:', err);
    res.status(500).json({ success: false, error: 'The bulk unarchive could not be executed', code: 'BULK_UNARCHIVE_FAILED', errorId });
  }
});

router.post('/:id/unarchive', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const result = await taskManager.unarchiveTask(req.params.id, requestActor(req));
    const { task: answeredTask, ...answer } = result;
    res.json({ ...answer, task: await narrowTaskAnswer(req as AuthRequest, answeredTask) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (sendTaskReportLinkRouteRequired(res, err)) return;
    if (sendLifecyclePolicyError(res, err)) return;
    // Known domain outcomes are identified by CLASS, never message substring,
    // and their response text is constructed from fixed wording + the
    // VALIDATED request id (reviews f98d127b B1, 14c7f96d B1). Anything
    // unexpected serializes as the FIXED 500 envelope.
    if (err instanceof TaskNotFoundError) {
      res.status(404).json({ success: false, error: `Task not found: ${req.params.id}` });
    } else if (err instanceof TaskNotArchivedError) {
      res.status(409).json({ success: false, error: `Task is not archived: ${req.params.id}`, code: 'NOT_ARCHIVED' });
    } else {
      if (err instanceof RequestFaultError) {
        res.status(err.status).json({ success: false, code: err.code, error: err.message });
        return;
      }
      const errorId = logCaughtFailure('[Tasks API] Error unarchiving task:', err);
      res.status(500).json({ success: false, error: 'The Task could not be unarchived', code: 'UNARCHIVE_FAILED', errorId });
    }
  }
});

router.post('/:id/stream', idempotent('task.stream.append'), async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    if (req.body?.provenance === 'reported' && !scopesSatisfy((req as AuthRequest).scopes, 'services:write')) {
      sendApiError(res, 403, 'OUTPOST_AUTHORITY_REQUIRED', 'Reported entries require Service write authority');
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    // Card 0e8d333e (V-74a): one guidance shape, shared with the route-stage
    // role-scope rule: every marker present says guidance, and at least one does.
    const isGuidance = isGuidanceStreamBody(body);
    const authReq = req as AuthRequest;
    if (!isGuidance && !scopesSatisfy(authReq.scopes, 'tasks:write')) {
      sendApiError(res, 403, 'SCOPE_CEILING', 'Writing non-guidance stream entries requires tasks:write');
      return;
    }
    const result = await taskElementService.append(req.params.id, {
      ...(body as any),
      ...(isGuidance && !body.eventType ? { eventType: 'guidance' } : {}),
    }, taskElementActor(req));
    if (isGuidance && !body.dryRun) {
      const metaRow = (await pool.query('SELECT project_id, owner_principal_id FROM tasks WHERE id = $1', [req.params.id])).rows[0];
      if (metaRow) {
        const client = await pool.connect();
        try {
          await feedEventService.emit(client, {
            name: 'task.guidance',
            objectType: 'task',
            objectId: req.params.id,
            actorPrincipalId: authReq.principal?.id ?? null,
            actorHandle: authReq.principal?.handle ?? authReq.userId ?? null,
            projectId: metaRow.project_id ?? null,
            ownerPrincipalId: metaRow.owner_principal_id ?? null,
            payload: { entryId: result.entry?.id ?? null },
          });
        } finally { client.release(); }
        emitWakeTrigger();
      }
    }
    res.status(body.dryRun ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

/** The actor a Report context is evaluated for: the one the shared
 * authorization middleware resolved, so a context counts exactly the Reports
 * a point read by this caller would serve. */
function reportContextActor(req: Request) {
  return (req as AuthRequest).authorizationActor ?? actorFromRequest(req as AuthRequest);
}

/**
 * GET /tasks/:id/reports — the bounded Report context of one Task (card
 * 50b5e9c4 slice 3). Summaries only, never bodies: the five newest authorized
 * Reports by default, separate bounded pinned evidence, the authorized total,
 * hasMore and a keyset `nextCursor`. Query: scope (linked | progress; default
 * linked), limit (1-50, default 5), cursor or offset, pinned=true. A Report
 * the caller cannot read is neither listed nor counted. Bodies come from
 * GET /reports/:id (reports:read), or, for this Task's own progress Reports,
 * GET /tasks/:id/reports/:reportId below (tasks:read).
 */
router.get('/:id/reports', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    // A resolved principal is required, exactly as before (PRINCIPAL_REQUIRED).
    taskElementActor(req);
    const query = req.query as Record<string, unknown>;
    const request = parseReportContextRequest({
      scope: query.scope, limit: query.limit, cursor: query.cursor, offset: query.offset, pinned: query.pinned,
    });
    const context = await compileTaskReportContext(req.params.id, reportContextActor(req), request);
    res.json({ success: true, ...context });
  } catch (error) {
    if (error instanceof RequestFaultError) {
      sendApiError(res, error.status, error.code, error.message, undefined,
        error instanceof ReportContextRequestError ? { field: error.field } : undefined);
      return;
    }
    sendTaskElementError(res, error);
  }
});

const TASK_REPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /tasks/:id/reports/:reportId — one of this Task's progress Reports in
 * full: body and content_hash, the row shape the save answers with (card
 * 50b5e9c4 round-1 B1). The list above answers summaries only; this is the
 * Task-authority read a claimant continues its own progress Report from (an
 * edit needs the current content_hash as expectedContentHash), and like the
 * full-row list it replaces it needs only tasks:read. It serves only the
 * `progress` scope's Reports, through the same READ predicate and promotion
 * narrowings the context lists and counts with; any other Report's body is
 * GET /reports/:id (reports:read). Not one of them, or not readable: one 404.
 */
router.get('/:id/reports/:reportId', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    // A resolved principal is required, exactly as for the list.
    taskElementActor(req);
    if (!TASK_REPORT_ID.test(req.params.reportId)) {
      sendApiError(res, 400, 'INVALID_REPORT_ID', 'reportId must be a full Report UUID', undefined, { field: 'reportId' });
      return;
    }
    const report = await readTaskProgressReport(req.params.id, req.params.reportId.toLowerCase(), reportContextActor(req));
    if (!report) {
      sendApiError(res, 404, 'TASK_REPORT_NOT_FOUND',
        'No progress Report of this Task with that id is readable to you; read other Reports with GET /reports/{id}');
      return;
    }
    // Card 1528ae7b (V-78 B2): the Report's task_ids name only Tasks this caller may read.
    res.json({ success: true, taskId: req.params.id, report: await narrowReportAnswer(req as AuthRequest, report) });
  } catch (error) { sendTaskElementError(res, error); }
});

router.get('/:id/report-operations/:key', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id,res)) return;
    if (!/^[a-f0-9]{64}$/.test(String(req.query.requestHash||''))) {sendApiError(res,400,'INVALID_OPERATION_HASH','Provide the exact logical request hash');return;}
    const replay = await taskElementService.readTaskReportOperation(req.params.id,req.params.key,taskElementActor(req),String(req.query.requestHash));
    res.json({ success: replay.success, taskId: replay.taskId, report: await narrowReportAnswer(req as AuthRequest, replay.report), operation: replay.operation });
  } catch(error) { if (sendReviewEvidenceBusy(res,error)) return; sendTaskElementError(res,error); }
});

router.post('/:id/reports', idempotent('task.report.save'), async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const key=req.get('Idempotency-Key');
    if (!key) { sendApiError(res,400,'IDEMPOTENCY_KEY_REQUIRED','Task Report saves require a logical operation key'); return; }
    const result = await taskElementService.saveTaskReport(req.params.id, req.body, taskElementActor(req),key);
    res.status(req.body?.reportId ? 200 : 201).json({
      success: result.success, taskId: result.taskId,
      report: await narrowReportAnswer(req as AuthRequest, result.report), operation: result.operation,
    });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

router.post('/:id/arm', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const task = await taskManager.updateTask(req.params.id, { autoStart: true }, requestActor(req));
    emitWakeTrigger();
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, task) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError) { res.status(err.status).json(requestFaultBody(err)); return; }
    const errorId = logCaughtFailure('[Tasks API] Error arming task:', err);
    res.status(500).json({ success: false, code: 'TASK_ARM_FAILED', error: 'The task could not be armed', errorId });
  }
});

router.post('/:id/park', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const task = await taskManager.updateTask(req.params.id, { autoStart: false }, requestActor(req));
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, task) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError) { res.status(err.status).json(requestFaultBody(err)); return; }
    const errorId = logCaughtFailure('[Tasks API] Error parking task:', err);
    res.status(500).json({ success: false, code: 'TASK_PARK_FAILED', error: 'The task could not be parked', errorId });
  }
});

router.post('/:id/rearm', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const task = await taskManager.rearmTask(req.params.id, requestActor(req));
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, task) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError) { res.status(err.status).json(requestFaultBody(err)); return; }
    const errorId = logCaughtFailure('[Tasks API] Error rearming task:', err);
    res.status(500).json({ success: false, code: 'TASK_REARM_FAILED', error: 'The task could not be re-armed', errorId });
  }
});

/**
 * POST /tasks/:id/invoker-assertion — Runner identity A-3 pull statement.
 * Caller: execution Connector principal or Agent in its subtree (`tasks:read`).
 */
router.post('/:id/invoker-assertion', async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthRequest;
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const rawBody = req.body ?? {};
    if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'Request body must be a JSON object');
      return;
    }
    const allowedKeys = new Set(['runId', 'ttlSeconds']);
    if (Object.keys(rawBody).some((k) => !allowedKeys.has(k))) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'Unknown field in invoker assertion request');
      return;
    }
    let runId: string | undefined;
    if ((rawBody as any).runId !== undefined && (rawBody as any).runId !== null) {
      if (typeof (rawBody as any).runId !== 'string' || !(rawBody as any).runId.trim() || (rawBody as any).runId.trim().length > 128) {
        sendApiError(res, 400, 'INVALID_REQUEST', 'runId must be a non-empty string up to 128 characters', undefined, { field: 'runId' });
        return;
      }
      runId = (rawBody as any).runId.trim();
    }
    let ttlSeconds: number | undefined;
    if ((rawBody as any).ttlSeconds !== undefined && (rawBody as any).ttlSeconds !== null) {
      if (typeof (rawBody as any).ttlSeconds !== 'number' || !Number.isInteger((rawBody as any).ttlSeconds)) {
        sendApiError(res, 400, 'INVALID_INVOKER_TTL', 'ttlSeconds must be an integer between 1 and 300', undefined, { field: 'ttlSeconds' });
        return;
      }
      ttlSeconds = (rawBody as any).ttlSeconds;
    }
    const headerReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;
    const out = await invokerAssertionService.pullInvokerAssertion({
      taskId: req.params.id,
      callerPrincipalId: authReq.principal?.id ?? '',
      issuer: knowledgeAssertionIssuer(authReq),
      requestId: headerReqId,
      runId,
      ttlSeconds,
      auditActor: auditActorFromRequest(authReq),
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.json({ success: true, ...out });
  } catch (err) {
    if (sendInvokerAssertionError(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error issuing invoker assertion:', err);
    res.status(500).json({ success: false, code: 'INVOKER_ASSERTION_FAILED', error: 'The invoker assertion could not be issued', errorId });
  }
});

router.post('/:id/guide', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : (typeof req.body?.message === 'string' ? req.body.message.trim() : '');
    if (!content) {
      sendApiError(res, 400, 'INVALID_STREAM_CONTENT', 'content must be a non-empty string', undefined, { field: 'content' });
      return;
    }
    const result = await taskElementService.append(req.params.id, {
      content,
      provenance: 'authored',
      eventType: 'guidance',
      metadata: { kind: 'guidance' },
    }, taskElementActor(req));
    const authReq = req as AuthRequest;
    const metaRow = (await pool.query('SELECT project_id, owner_principal_id FROM tasks WHERE id = $1', [req.params.id])).rows[0];
    if (metaRow) {
      const client = await pool.connect();
      try {
        await feedEventService.emit(client, {
          name: 'task.guidance',
          objectType: 'task',
          objectId: req.params.id,
          actorPrincipalId: authReq.principal?.id ?? null,
          actorHandle: authReq.principal?.handle ?? authReq.userId ?? null,
          projectId: metaRow.project_id ?? null,
          ownerPrincipalId: metaRow.owner_principal_id ?? null,
          payload: { entryId: result.entry?.id ?? null },
        });
      } finally { client.release(); }
    }
    res.status(201).json({ success: true, ...result });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

/**
 * POST /tasks/:id/stuck-escalations
 * Card 1f225c9f: assignee/implementer marks a genuine blocker before submission
 * without consuming review attempts or run retries.
 */
router.post('/:id/stuck-escalations', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await reviewControlActorOf(req as AuthRequest, req.params.id);
    const result = await taskReviewControlService.raiseStuck(req.params.id, actor, {
      reason: req.body?.reason,
      question: req.body?.question,
      evidence: req.body?.evidence,
      safeNextStep: req.body?.safeNextStep,
      blockerCategory: req.body?.blockerCategory,
      requiredAuthorityHint: req.body?.requiredAuthorityHint,
      targetServiceId: req.body?.targetServiceId,
      requestKey: req.body?.requestKey,
    });
    const controls = await taskReviewControlService.explain(req.params.id, actor);
    res.status(result.replayed ? 200 : 201).json({ success: true, ...result, controls });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not raise Stuck escalation:', err);
    sendApiError(res, 500, 'STUCK_RAISE_FAILED', 'Could not raise Stuck escalation', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/stuck-escalations/:escalationId/response
 * Card 1f225c9f: authorized human answers an open assignee blocker question.
 */
router.post('/:id/stuck-escalations/:escalationId/response', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    if (!UUID_RE.test(String(req.params.escalationId ?? ''))) {
      sendApiError(res, 400, 'INVALID_ESCALATION_ID', 'escalationId must be a UUID', undefined, { field: 'escalationId' });
      return;
    }
    const actor = await reviewControlActorOf(req as AuthRequest, req.params.id);
    const result = await taskReviewControlService.respond(req.params.id, req.params.escalationId, actor, {
      response: req.body?.response,
      supportGuidance: req.body?.supportGuidance,
      grantReference: req.body?.grantReference,
      requestKey: req.body?.requestKey,
    });
    const controls = await taskReviewControlService.explain(req.params.id, actor);
    res.json({ success: true, ...result, controls });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not record Stuck response:', err);
    sendApiError(res, 500, 'STUCK_RESPONSE_FAILED', 'Could not record Stuck response', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/review-limit/extensions
 * Card 1f225c9f: authorized human adds bounded review attempts (panel or Main connector).
 */
router.post('/:id/review-limit/extensions', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await reviewControlActorOf(req as AuthRequest, req.params.id);
    const result = await taskReviewControlService.extendReviewLimit(req.params.id, actor, {
      additionalAttempts: req.body?.additionalAttempts,
      reason: req.body?.reason,
      guidance: req.body?.guidance,
      channel: req.body?.channel,
      instruction: req.body?.instruction,
      expectedLimit: req.body?.expectedLimit,
      requestKey: req.body?.requestKey,
    });
    const controls = await taskReviewControlService.explain(req.params.id, actor);
    res.status(result.replayed ? 200 : 201).json({ success: true, ...result, controls });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not extend review attempt limit:', err);
    sendApiError(res, 500, 'REVIEW_EXTENSION_FAILED', 'Could not extend review attempt limit', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/resume
 * Card 1f225c9f: authorized human resumes a Stuck Task back to To Do after
 * reassessing blockers and confirming available review attempts.
 */
router.post('/:id/resume', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await reviewControlActorOf(req as AuthRequest, req.params.id);
    const result = await taskReviewControlService.resume(req.params.id, actor, {
      guidance: req.body?.guidance,
      response: req.body?.response,
      grantReference: req.body?.grantReference,
      confirmAvailability: req.body?.confirmAvailability,
      requestKey: req.body?.requestKey,
    });
    const [task, controls] = await Promise.all([
      taskManager.getTask(req.params.id),
      taskReviewControlService.explain(req.params.id, actor),
    ]);
    res.json({
      success: true,
      ...result,
      task: task ? await narrowTaskAnswer(req as AuthRequest, task) : null,
      controls,
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not resume Stuck Task:', err);
    sendApiError(res, 500, 'TASK_RESUME_FAILED', 'Could not resume Stuck Task', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/shepherd-recovery/ack
 * Task 1083e8af: non-counting Shepherd poll/acknowledgement (never increments 0..3 counter).
 */
router.post('/:id/shepherd-recovery/ack', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await recoveryActorOf(req as AuthRequest, req.params.id);
    const result = await taskShepherdRecoveryService.acknowledge(req.params.id, actor, req.body?.note);
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not acknowledge Shepherd recovery:', err);
    sendApiError(res, 500, 'SHEPHERD_RECOVERY_ACK_FAILED', 'Could not acknowledge Shepherd recovery', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/shepherd-recovery/attempts
 * Task 1083e8af: execute up to 3 bounded, authorized Claude Code Shepherd recovery attempts
 * before automatic human queue escalation.
 */
router.post('/:id/shepherd-recovery/attempts', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await recoveryActorOf(req as AuthRequest, req.params.id);
    const result = await taskShepherdRecoveryService.recordAttempt(req.params.id, actor, {
      actionKind: req.body?.actionKind,
      outcome: req.body?.outcome,
      summary: req.body?.summary,
      question: req.body?.question,
      remainingBlocker: req.body?.remainingBlocker,
      nextEligibleAction: req.body?.nextEligibleAction,
      blockerCategory: req.body?.blockerCategory,
      requiredAuthorityHint: req.body?.requiredAuthorityHint,
      targetServiceId: req.body?.targetServiceId,
      evidenceRefs: req.body?.evidenceRefs,
      escalateNow: req.body?.escalateNow,
      cooldownSeconds: req.body?.cooldownSeconds,
      requestKey: req.body?.requestKey,
      notificationKey: req.body?.notificationKey,
    });
    const reviewActor = await reviewControlActorOf(req as AuthRequest, req.params.id);
    const controls = await taskReviewControlService.explain(req.params.id, reviewActor);
    res.status(result.replayed ? 200 : 201).json({ success: true, ...result, controls });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not record Shepherd recovery attempt:', err);
    sendApiError(res, 500, 'SHEPHERD_RECOVERY_ATTEMPT_FAILED', 'Could not record Shepherd recovery attempt', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/shepherd-recovery/progress
 * Task 1083e8af: verify real progress and close the active recovery episode so a
 * subsequent episode resets to 0/3.
 */
router.post('/:id/shepherd-recovery/progress', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await recoveryActorOf(req as AuthRequest, req.params.id);
    const result = await taskShepherdRecoveryService.markVerifiedProgress(req.params.id, actor, {
      progressKind: req.body?.progressKind,
      progressRef: req.body?.progressRef,
      note: req.body?.note,
      requestKey: req.body?.requestKey,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not record verified recovery progress:', err);
    sendApiError(res, 500, 'SHEPHERD_RECOVERY_PROGRESS_FAILED', 'Could not record verified recovery progress', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/verify-dispatch
 * Task 89b72105: dispatch independent Codex CLI verification on Task or single Subtask,
 * or escalate owner-only/security/deployment items to human_required without agent execution.
 */
router.post('/:id/verify-dispatch', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const actor = await verifyDispatchActorOf(req as AuthRequest, req.params.id);
    const result = await taskVerifyDispatchService.dispatch(req.params.id, actor, {
      scopeKind: req.body?.scopeKind === 'subtask' ? 'subtask' : 'task',
      subtaskId: req.body?.subtaskId !== undefined ? Number(req.body.subtaskId) : undefined,
      serviceId: req.body?.serviceId,
      occurrenceKey: req.body?.occurrenceKey,
      requestKey: req.body?.requestKey,
      expectedEvidenceDigest: req.body?.expectedEvidenceDigest,
      workerPrincipalId: req.body?.workerPrincipalId,
      requiresOwnerOrSecurityApproval: req.body?.requiresOwnerOrSecurityApproval,
      humanApprovalReason: req.body?.humanApprovalReason,
      queueHumanRequiredOnIneligible: req.body?.queueHumanRequiredOnIneligible,
    });
    res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not dispatch verification:', err);
    sendApiError(res, 500, 'VERIFY_DISPATCH_FAILED', 'Could not dispatch verification', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/verify-dispatch/:dispatchId/ack
 * Task 89b72105: acknowledge once per occurrence; duplicates replay cleanly without double-running.
 */
router.post('/:id/verify-dispatch/:dispatchId/ack', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    if (!UUID_RE.test(String(req.params.dispatchId ?? ''))) {
      sendApiError(res, 400, 'INVALID_DISPATCH_ID', 'dispatchId must be a UUID', undefined, { field: 'dispatchId' });
      return;
    }
    const actor = await verifyDispatchActorOf(req as AuthRequest, req.params.id);
    const result = await taskVerifyDispatchService.acknowledge(req.params.id, req.params.dispatchId, actor, {
      occurrenceKey: req.body?.occurrenceKey,
      startRun: req.body?.startRun === true,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not acknowledge verify dispatch:', err);
    sendApiError(res, 500, 'VERIFY_DISPATCH_ACK_FAILED', 'Could not acknowledge verify dispatch', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/verify-dispatch/:dispatchId/reconcile
 * Task 89b72105: reconcile reconnect, role change, owner intervention, stale evidence,
 * revoked access, and refuse green_build_only shortcuts.
 */
router.post('/:id/verify-dispatch/:dispatchId/reconcile', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    if (!UUID_RE.test(String(req.params.dispatchId ?? ''))) {
      sendApiError(res, 400, 'INVALID_DISPATCH_ID', 'dispatchId must be a UUID', undefined, { field: 'dispatchId' });
      return;
    }
    const actor = await verifyDispatchActorOf(req as AuthRequest, req.params.id);
    const result = await taskVerifyDispatchService.reconcile(req.params.id, req.params.dispatchId, actor, {
      reason: req.body?.reason,
      note: req.body?.note,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not reconcile verify dispatch:', err);
    sendApiError(res, 500, 'VERIFY_DISPATCH_RECONCILE_FAILED', 'Could not reconcile verify dispatch', undefined, { errorId });
  }
});

/**
 * POST /tasks/:id/verify-dispatch/:dispatchId/verdict
 * Task 89b72105: record independent Verifier verdict with verified evidence; isolates Subtask verdicts.
 */
router.post('/:id/verify-dispatch/:dispatchId/verdict', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    if (!UUID_RE.test(String(req.params.dispatchId ?? ''))) {
      sendApiError(res, 400, 'INVALID_DISPATCH_ID', 'dispatchId must be a UUID', undefined, { field: 'dispatchId' });
      return;
    }
    const actor = await verifyDispatchActorOf(req as AuthRequest, req.params.id);
    const result = await taskVerifyDispatchService.recordVerdict(req.params.id, req.params.dispatchId, actor, {
      decision: req.body?.decision,
      summary: req.body?.summary,
      reworkFeedback: req.body?.reworkFeedback,
      expectedEvidenceDigest: req.body?.expectedEvidenceDigest,
      evidenceRefs: req.body?.evidenceRefs,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError || err instanceof NotFoundFault || err instanceof ForbiddenFault
      || err instanceof ConflictFault || err instanceof InvalidRequestFault) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Could not record verify dispatch verdict:', err);
    sendApiError(res, 500, 'VERIFY_DISPATCH_VERDICT_FAILED', 'Could not record verify dispatch verdict', undefined, { errorId });
  }
});

router.post('/:id/finish', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const result = await taskElementService.finish(req.params.id, req.body || {}, taskElementActor(req));
    // Card 41e24358 (design Part 5): finish is the atomic handback into
    // Review, so it carries the same warning. A dry run moved nothing.
    const verifierWarnings = result?.status === 'review' && !result?.dryRun
      ? await reviewVerifierWarnings(req, req.params.id) : [];
    res.json(verifierWarnings.length > 0
      ? { ...result, warning: verifierWarnings.map((entry) => entry.message).join('; '), warnings: verifierWarnings }
      : result);
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

router.post('/:id/references', idempotent('task.reference.create'), async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const reference = await taskElementService.createReference(req.params.id, req.body || {}, taskElementActor(req), undefined, req as AuthRequest);
    res.status(req.body?.dryRun ? 200 : 201).json({ success: true, reference });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

/**
 * Card f3322b25 (owner ruling E767, design E830 section 2.7): the Report link
 * door. The point stage asks Task `read` (an unreadable Task is concealed);
 * the handler decides Report read, link and unlink standing, the state rules
 * and the evidence-of-record protection, in the design's check order.
 */
router.get('/:id/report-links', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const include = req.query.include;
    if (include !== undefined && include !== 'unlinked') {
      sendApiError(res, 400, 'INVALID_INCLUDE', "include must be 'unlinked' when present"); return;
    }
    const listed = await taskReportLinkService.list(req.params.id, taskElementActor(req), include === 'unlinked');
    res.json({ success: true, ...listed });
  } catch (error) {
    sendReportLinkError(res, error);
  }
});

router.post('/:id/report-links', idempotent('task.report.link'), async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'reportId')) {
      sendApiError(res, 400, 'INVALID_REPORT_LINK', 'The body is { reportId }', undefined, { field: 'reportId' }); return;
    }
    const result = await taskReportLinkService.link(req.params.id, body.reportId, taskElementActor(req));
    res.status(result.alreadyLinked ? 200 : 201).json({
      success: true, taskId: req.params.id, reportId: String(body.reportId).toLowerCase(), ...result,
    });
  } catch (error) {
    sendReportLinkError(res, error);
  }
});

router.post('/:id/report-links/:reportId/unlink', idempotent('task.report.unlink'), async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'reason')) {
      sendApiError(res, 400, 'INVALID_REPORT_UNLINK', 'The body is { reason }', undefined, { field: 'reason' }); return;
    }
    const result = await taskReportLinkService.unlink(req.params.id, req.params.reportId, body.reason, taskElementActor(req));
    res.json({ success: true, taskId: req.params.id, reportId: req.params.reportId.toLowerCase(), ...result });
  } catch (error) {
    sendReportLinkError(res, error);
  }
});

router.post('/:id/stream/:entryId/redact', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const entry = await taskElementService.redact(
      req.params.id,
      req.params.entryId,
      req.body || {},
      taskElementActor(req),
    );
    res.json({ success: true, entry });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    sendTaskElementError(res, error);
  }
});

router.post('/:id/archive', async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body || {};
    const reason = typeof body.reason === 'string' && body.reason.trim()
      ? body.reason
      : (typeof body.archiveReason === 'string' ? body.archiveReason : undefined);
    const result = await taskManager.archiveTask(req.params.id, { reason }, requestActor(req));
    const { task: answeredTask, ...answer } = result;
    res.json({ ...answer, task: await narrowTaskAnswer(req as AuthRequest, answeredTask) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (sendTaskReportLinkRouteRequired(res, err)) return;
    if (sendLifecyclePolicyError(res, err)) return;
    if (err instanceof RequestFaultError) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
    } else {
      const errorId = logCaughtFailure('[Tasks API] Error archiving task:', err);
      res.status(400).json({ 
        success: false, 
        error: 'The task could not be archived',
        code: 'TASK_ARCHIVE_FAILED',
        errorId
      });
    }
  }
});

/**
 * POST /tasks/:id/brief — the TASK ALTITUDE of the Brief family.
 *
 * Compile and return the full agent Brief for this task — generation only, no
 * execution and no side effects (strategy §2.3).
 * Returns { brief, model, thinking, taskId }.
 *
 * RH-P3.C4 integration (ii), owner decision D4: this is the contracted
 * Phase-3 removal of the pre-A7 spelling. `/tasks/:id/prompt` and the `prompt`
 * response key are GONE — not aliased. Vocabulary `b94dd86e` §7 retires
 * `prompt`, `spawn-prompt`, `generate-brief`, "compiler" and "bootstrap
 * payload" with the words "nothing in this column survives as an alias", and
 * §3 ratifies one verb and one noun across four altitudes: task, phase,
 * project and session. All four are now spelled the same way.
 *
 * The `/tasks/:id/spawn-prompt` alias went in RH-P3.C5 (the A12-contracted
 * removal); this completes the family.
 */
async function handleCompiledBrief(req: Request, res: Response): Promise<void> {
  // RH-P3.C5 compile options, validated before any lookup: opt-in Report
  // inlining (the C4 default is IDs + summaries), a caller-declared token
  // budget, and the optional AGENTS.md shape.
  const body = req.body ?? {};
  const parsed = parseBriefInlineOptions(body);
  if (!parsed.ok) {
    res.status(400).json({ success: false, code: parsed.code, error: parsed.error });
    return;
  }
  const { inlineReports, tokenBudget } = parsed;
  const format = body.format === undefined ? 'markdown' : body.format;
  if (format !== 'markdown' && format !== 'agentsmd') {
    res.status(400).json({ success: false, code: 'INVALID_COMPILE_OPTION', error: "format must be 'markdown' or 'agentsmd'" });
    return;
  }

  const task = await taskManager.getTask(req.params.id);
  if (!task) {
    res.status(404).json({ success: false, error: 'Task not found' });
    return;
  }
  const briefGate = await taskContentConsentService.resolveBriefContentGate(consentCallerOf(req), task.id);
  const briefEffectiveRoles = await taskRoleProfileService.computeTaskEffectiveRoles(task.id, pool);
  // Card e8abb985 OL-2 (design §4.2): the Brief carries the same block, per reader (C2).
  const briefDrift = await executionDriftService.readTaskNeedsAdjustment(pool, task.id, actorFromRequest(req as AuthRequest));
  const briefDriftFields = {
    executionNeedsAdjustment: briefDrift.executionNeedsAdjustment,
    ...(Object.keys(briefDrift.roles).length > 0 ? { needsAdjustment: briefDrift.roles } : {}),
  };
  if (briefGate.hold) {
    // §4.1 & §4.2: a Brief returns effective values only and never fills in defaults.
    const model = req.body?.model ?? briefEffectiveRoles.implementer.model ?? null;
    const thinking = req.body?.thinking ?? briefEffectiveRoles.implementer.effort ?? null;
    res.json({
      success: true,
      brief: briefGate.briefNotice,
      model,
      thinking,
      taskId: task.id,
      format,
      effectiveRoles: briefEffectiveRoles,
      ...briefDriftFields,
      tokenEstimate: Math.ceil(briefGate.briefNotice.length / 4),
    });
    return;
  }
  let brief: string;
  try {
    // The compiler evaluates the CALLING principal's grants for referenced
    // Reports (strategy 2.3): the compile is a disclosure act by the caller.
    if (briefDrift.executionNeedsAdjustment || Object.keys(briefDrift.roles).length > 0) {
      (task as any).executionNeedsAdjustmentBlock = briefDriftFields;
    }
    brief = await generateTaskPromptWithSkills(task, {
      actor: actorFromRequest(req as AuthRequest),
      inlineReports,
      tokenBudget,
      knowledgeRequest: req as AuthRequest,
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    // Review 6fa91e28 F1: when Charter existence cannot be established the
    // Brief fails closed — a success response without the authority index
    // would hand an agent a seemingly complete Brief missing the project's
    // governing agreements.
    if (err instanceof DependencyContextLookupError) {
      res.status(503).json({ success: false, code: 'DEPENDENCY_CONTEXT_LOOKUP_FAILED', error: 'The Brief could not establish dependency context' });
      return;
    }
    if (err instanceof PhaseLookupError) {
      // Same fail-closed contract as the Charter (review 1a786ae4 F2): a
      // bound Phase whose lookup failed is not confirmed absence, and a Brief
      // missing the goal E-12 requires must not be returned as a success.
      // PhaseLookupError deliberately carries no adapter detail, so its
      // message is only the surface and the board-native task id.
      const errorId = logCaughtFailure('[Tasks API] Phase lookup failed while compiling a Brief:', err);
      res.status(503).json({
        success: false,
        errorId,
        error: 'The Brief could not establish this task\'s phase goal',
        code: 'PHASE_LOOKUP_FAILED',
        message: 'The Brief could not establish this task\'s phase goal; refusing to compile without it',
      });
      return;
    }
    if (err instanceof ReportReferenceLookupError) {
      // Same fail-closed contract as the Charter and the Phase goal: a Brief
      // silently missing references the caller is entitled to must not
      // compile as a success.
      const errorId = logCaughtFailure('[Tasks API] Referenced-report lookup failed while compiling a Brief:', err);
      res.status(503).json({
        success: false,
        errorId,
        error: 'The Brief could not establish this task\'s referenced reports',
        code: 'REPORT_REFERENCE_LOOKUP_FAILED',
        message: 'The Brief could not establish this task\'s referenced reports; refusing to compile without them',
      });
      return;
    }
    if (err instanceof CharterLookupError) {
      // Reviews a2b2f742 F1 + b45fb44e F1: the envelope is FIXED text, and
      // the log line is too — CharterLookupError deliberately carries no
      // adapter detail (the safety floor covers logs as well as responses),
      // so err.message is only the surface + board-native project id.
      const errorId = logCaughtFailure('[Tasks API] Charter lookup failed while compiling a Brief:', err);
      res.status(503).json({
        success: false,
        errorId,
        error: 'The Brief compiler could not establish whether this project has a Charter',
        code: 'CHARTER_LOOKUP_FAILED',
        message: 'The Brief compiler could not establish whether this project has a Charter; refusing to compile without the authority index',
      });
      return;
    }
    throw err;
  }
  if (format === 'agentsmd') {
    brief = renderAgentsMdShape(brief, task);
  }
  // §4.1 & §4.2: a Brief returns effective values only and never fills in defaults.
  const model = req.body?.model ?? briefEffectiveRoles.implementer.model ?? null;
  const thinking = req.body?.thinking ?? briefEffectiveRoles.implementer.effort ?? null;
  res.json({
    success: true,
    brief,
    model,
    thinking,
    taskId: task.id,
    format,
    effectiveRoles: briefEffectiveRoles,
    ...briefDriftFields,
    tokenEstimate: Math.ceil(brief.length / 4),
  });
}

router.post('/:id/brief', async (req: Request, res: Response): Promise<void> => {
  await handleCompiledBrief(req, res);
});

// POST /tasks/:id/spawn-prompt went in RH-P3.C5 and POST /tasks/:id/prompt
// goes here (D4). Neither is aliased: vocabulary §7 says nothing in the
// retired column survives as an alias, and an alias is how a retired word
// stays alive in every client that never had to change.

/**
 * POST /tasks/:id/claim — become the task's Assignee (Phase 1, spec §3.3).
 * Idempotent for the current Assignee; someone-else-is-Assignee → 409.
 *
 * Card 3fc32dd1: a 200 always means the caller IS the Assignee, and says
 * which way (`claim.outcome`: `claimed`, or `already_assignee` for the
 * accepted retry). A refusal is never a 200: it keeps its established status
 * and code and names, in `details.reason`, the reason the lifecycle
 * projection (`lifecycleAccess.claim.reason`) shows for it.
 */
router.post('/:id/claim', async (req: Request, res: Response): Promise<void> => {
  try {
    const callerPrincipal = (req as AuthRequest).principal;
    if (!callerPrincipal) {
      res.status(400).json({ success: false, error: 'Claiming requires a resolved principal identity' });
      return;
    }
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'expectedAssignmentEpoch')
      || (body.expectedAssignmentEpoch !== undefined && (typeof body.expectedAssignmentEpoch !== 'string'
        || !/^[1-9][0-9]{0,18}$/.test(body.expectedAssignmentEpoch)))) {
      sendApiError(res, 400, 'CLAIM_INPUT_INVALID', 'expectedAssignmentEpoch must be a positive decimal string'); return;
    }
    const outcome = await taskManager.claimTask(req.params.id, callerPrincipal.id, requestActor(req), body.expectedAssignmentEpoch);
    const refusal = { reason: CLAIM_REFUSAL_REASONS[outcome] };
    if (outcome === 'authority_changed') {
      sendApiError(res, 403, 'TASK_CLAIM_AUTHORITY_CHANGED', 'Claim authority must still hold after the Task lock', undefined, refusal); return;
    }
    if (outcome === 'epoch_mismatch') {
      sendApiError(res, 409, 'TASK_ASSIGNMENT_EPOCH_MISMATCH', 'Read the current assignment before claiming', undefined, refusal); return;
    }
    if (outcome === 'not_found') {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    if (outcome === 'conflict') {
      sendApiError(res, 409, 'TASK_ALREADY_ASSIGNED', 'Another principal is already the Assignee of this task', undefined, refusal);
      return;
    }
    if (outcome === 'self_review') {
      sendApiError(
        res,
        409,
        'CLAIMANT_VERIFIER_CONFLICT',
        'The assigned Verifier cannot become the Assignee of the same task',
        undefined,
        refusal,
      );
      return;
    }
    if (outcome === 'unarmed') {
      sendApiError(res, 409, 'TASK_NOT_ARMED', 'This Task is parked. Arm it explicitly before claiming it.', undefined, refusal);
      return;
    }
    if (outcome === 'project_archived') {
      sendApiError(res, 409, 'PROJECT_ARCHIVED', 'Project is archived; restore it before claiming this Task.', undefined, refusal);
      return;
    }
    if (outcome === 'dependency_blocked') {
      sendApiError(res, 409, 'TASK_DEPENDENCY_BLOCKED', 'This Task cannot be claimed until every dependency is semantically completed.', undefined, refusal);
      return;
    }
    if (outcome === 'unavailable') {
      res.status(503).json({ success: false, error: 'Task assignment is unavailable until the identity substrate is migrated' });
      return;
    }
    const task = await taskManager.getTask(req.params.id);
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, task), claim: { outcome } });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError) {
      res.status(err.status).json(requestFaultBody(err));
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error claiming task:', err);
    res.status(500).json({ success: false, error: 'The task could not be claimed', code: 'TASK_CLAIM_FAILED', errorId });
  }
});

/**
 * POST /tasks/:id/recover — RH-P3.C3: the shepherd's ONE-CLICK MELTDOWN
 * RECOVERY (strategy 4e40f06f §2.6.4, RATIFIED 2026-08-02 — C4).
 *
 * Force-release + reassign, seeded from the last good report, as ONE call.
 * The shared point predicate has already authorized `shepherd` on this Task
 * before the handler runs (sharedAuthorization classifies the `recover`
 * tail), so this handler adds exactly one thing on top: the reassignment
 * target goes through the SAME `resolveExecutionProfileWrite` pipeline every
 * other assignment write uses. That is not decoration —
 * vocabulary b94dd86e §5.3 requires it: "Shepherd reassignment to a Service
 * additionally requires `invoke` on that Service or assignment authority
 * over it — a role change must not become a covert execution grant."
 * Reusing the pipeline means the `services:invoke` check and the descriptor
 * validation are the identical ones, and a recovery can never become a door
 * around them.
 *
 * Body: { executionProfile: { serviceId, descriptorVersion, options },
 *         executionWarrantId?, roleGrantExpiresAt?, reason? }
 */
router.post('/:id/recover', async (req: Request, res: Response): Promise<void> => {
  try {
    if (rejectInvalidTaskIdParam(req.params.id, res)) return;
    const callerPrincipal = (req as AuthRequest).principal;
    if (!callerPrincipal) {
      sendApiError(res, 400, 'PRINCIPAL_REQUIRED', 'Meltdown recovery requires a resolved principal identity');
      return;
    }
    const body = req.body || {};
    // The reassignment is REQUIRED. Force-release on its own is already a
    // route (POST /tasks/:id/release under orchestrator authority); what
    // §2.6.4 ratified here is the combined act, and a recovery that put the
    // work back with no assignee would fire no `task.ready` and rescue
    // nothing.
    if (body.executionProfile === undefined || body.executionProfile === null) {
      sendApiError(
        res,
        400,
        'REASSIGNMENT_REQUIRED',
        'Meltdown recovery is force-release AND reassign: send the executionProfile naming the Connector the work restarts on',
        undefined,
        { field: 'executionProfile' },
      );
      return;
    }
    const resolved = await resolveExecutionProfileWrite(
      {
        executionProfile: body.executionProfile,
        executionWarrantId: body.executionWarrantId,
        // AZ-A10 clause 6 / E62: recovery reassigns, so the recovering
        // shepherd may date the reassignment's rows like any assigner.
        [ROLE_GRANT_EXPIRY_FIELD]: body[ROLE_GRANT_EXPIRY_FIELD],
      },
      req,
    );
    const outcome = await taskManager.recoverTask(
      req.params.id,
      {
        executionServiceId: resolved.executionServiceId,
        executionProfile: resolved.executionProfile,
        executionDescriptorVersion: resolved.executionDescriptorVersion ?? null,
        executionWarrantId: resolved.executionWarrantId ?? null,
        roleGrantExpiry: assigningActExpiry(resolved),
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      },
      requestActor(req),
    );
    if (outcome.outcome === 'not_found') {
      sendApiError(res, 404, 'TASK_NOT_FOUND', 'Task not found');
      return;
    }
    if (outcome.outcome === 'task_terminal') {
      sendApiError(
        res,
        409,
        'TASK_TERMINAL',
        `A ${outcome.previousStatus} Task has no meltdown to recover from`,
      );
      return;
    }
    if (outcome.outcome === 'unavailable') {
      sendApiError(res, 503, 'RECOVERY_UNAVAILABLE', 'Meltdown recovery is unavailable until the identity substrate is migrated');
      return;
    }
    const task = await taskManager.getTask(req.params.id);
    res.json({
      success: true, recovery: outcome, task: await narrowTaskAnswer(req as AuthRequest, task),
      ...(await roleGrantExpiryReceipt(req.params.id, true, assigningActExpiry(resolved))),
      ...(outcome.warnings?.length ? { warnings: outcome.warnings } : {}),
      ...(outcome.cleared?.length ? { cleared: outcome.cleared } : {}),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof ProfileValidationError) {
      const errorId = logCaughtFailure('[Tasks API] meltdown-recovery reassignment refused', err);
      res.status(err.status).json({ success: false, error: err.message, code: err.code, errorId, ...(err.field ? { field: err.field } : {}) });
      return;
    }
    // AZ-A10 clause 6: a malformed roleGrantExpiresAt is the same 400 shape
    // the create and update routes answer.
    if (sendTaskFieldRefusal(res, err)) return;
    // RH-P3.AZ-S7 (ruling 7440b579 R1): the coupling's refusal is a contract
    // answer. The recovery rolled back with it, so the Task keeps the
    // claimant and the assignment it had — a refused reassignment must never
    // leave the work force-released into nobody's hands.
    if (err instanceof AssignmentAccessError) {
      const errorId = logCaughtFailure('[Tasks API] assignment-access coupling refused the recovery', err);
      res.status(err.status).json({ success: false, error: err.message, code: err.code, errorId, ...(err.field ? { field: err.field } : {}) });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error recovering task:', err);
    res.status(500).json({ success: false, code: 'TASK_RECOVERY_FAILED', error: 'The task could not be recovered', errorId });
  }
});

/**
 * POST /tasks/:id/release — clear the Assignee. The current Assignee may always
 * release; orchestrator authority may release any task.
 */
router.post('/:id/release', async (req: Request, res: Response): Promise<void> => {
  try {
    const callerPrincipal = (req as AuthRequest).principal;
    if (!callerPrincipal) {
      res.status(400).json({ success: false, error: 'Releasing requires a resolved principal identity' });
      return;
    }
    const actor = actorFromRequest(req as AuthRequest);
    const releaseTarget = await taskManager.getTask(req.params.id);
    const assignedShepherd = releaseTarget?.shepherdPrincipalId === actor.principalId;
    const force = getRequestAutomationRole(req) === 'orchestrator' || Boolean(releaseTarget && assignedShepherd
      && (await authorizationRepository.authorizePoint(actor, 'task', releaseTarget.id, 'shepherd')).allowed);
    const outcome = await taskManager.releaseTask(
      req.params.id,
      callerPrincipal.id,
      force,
      auditActorFromRequest(req as AuthRequest),
      requestActor(req),
    );
    if (outcome === 'not_found') {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    if (outcome === 'conflict') {
      res.status(409).json({ success: false, error: 'Another principal is the Assignee of this task' });
      return;
    }
    if (outcome === 'unavailable') {
      res.status(503).json({ success: false, error: 'Task assignment is unavailable until the identity substrate is migrated' });
      return;
    }
    const task = await taskManager.getTask(req.params.id);
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, task) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error releasing task:', err);
    res.status(500).json({ success: false, error: 'The task could not be released', code: 'TASK_RELEASE_FAILED', errorId });
  }
});

/**
 * GET /tasks/:id/session-status
 * Pull-side session evidence for a task. Live-runtime inspection was removed
 * with the execution runtime (P1.2 wave 2, strategy §2.8); this now serves
 * only the canonical task-attempt evidence contract plus the task's own
 * linkage fields.
 */
router.get('/:id/session-status', async (req: Request, res: Response): Promise<void> => {
  try {
    const task = await taskManager.getTask(req.params.id);
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }

    const sessions = await taskSessionEvidenceService.listForTasks([task.id]);
    const sessionKey = sessions[0]?.attemptId;
    // Legacy-read path (RH-P2.2): harness/mode live only in held legacy
    // blobs now — the pickup contract itself is RH-P3.1 scope.
    const harness = task.legacyExecutionProfile?.harness
      || sessions[0]?.harness || null;
    const interactive = (task.executionMode || task.legacyExecutionProfile?.mode) === 'interactive';

    let canonicalRuntimeSignals: Awaited<ReturnType<typeof canonicalRuntimeSignalService.listTaskSignals>> = [];
    let canonicalRuntimeError: string | null = null;
    try {
      canonicalRuntimeSignals = await canonicalRuntimeSignalService.listTaskSignals(task.id);
    } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
      canonicalRuntimeError = 'canonical runtime lookup failed';
      logCaughtWarning('[Tasks API] Canonical runtime lookup failed', error);
    }

    // RH-P3.C7: pushed telemetry frames are the primary liveness signal —
    // a fresh frame IS the state the chip shows, an old frame derives
    // 'stale' on the board clock, and with no frames at all the canonical
    // runtime signal keeps answering exactly as before. Lookup failure
    // degrades to the canonical path (telemetry is display, never
    // authority — its absence must not break the surface).
    let telemetryLiveness = null;
    try {
      telemetryLiveness = await telemetryService.livenessForTask(task.id);
    } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
      logCaughtWarning('[Tasks API] Telemetry liveness lookup failed', error);
    }

    res.json({
      success: true,
      data: {
        taskId: task.id,
        sessionKey: sessionKey || null,
        executionMode: task.executionMode || task.legacyExecutionProfile?.mode || null,
        executionProfile: task.executionProfile || null,
        legacyExecutionProfile: task.legacyExecutionProfile || null,
        startedAt: task.startedAt || null,
        state: telemetryLiveness?.state || canonicalRuntimeSignals[0]?.state || 'none',
        telemetry: telemetryLiveness,
        label: sessionKey ? `Task: ${task.title}` : null,
        model: task.model || null,
        interactive,
        discordThreadId: task.discordThreadId || null,
        harness,
        canonicalRuntime: canonicalRuntimeSignals[0] || null,
        runtimeContract: {
          version: 'canonical-session-events-v1',
          available: canonicalRuntimeError === null,
          attemptCount: canonicalRuntimeSignals.length,
          ...(canonicalRuntimeError ? { reason: canonicalRuntimeError } : {}),
        },
      },
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error getting session status:', err);
    res.status(500).json({
      success: false,
      error: 'The session status could not be read',
      code: 'SESSION_STATUS_READ_FAILED',
      errorId,
    });
  }
});

/**
 * POST /tasks/:id/breakdown
 * Generate subtasks for a task using TaskAnalyzer
 */
router.post('/:id/breakdown', async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await taskAnalyzer.breakdownTask(req.params.id, requestActor(req));
    if (!result) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    res.json({ 
      success: true, 
      subtasks: result.subtasks,
      confidence: result.confidence,
      method: result.method
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error breaking down task:', err);
    res.status(500).json({ 
      success: false, 
      error: 'The task could not be broken down',
      code: 'TASK_BREAKDOWN_FAILED',
      errorId
    });
  }
});

/**
 * POST /tasks/auto-archive
 * Manually trigger auto-archiving of old completed tasks
 */
router.post('/auto-archive', async (_req: Request, res: Response): Promise<void> => {
  try {
    const count = await taskManager.autoArchiveOldTasks();
    res.json({ success: true, archivedCount: count });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error auto-archiving:', err);
    res.status(500).json({ 
      success: false, 
      error: 'Auto-archiving could not be run',
      code: 'AUTO_ARCHIVE_FAILED',
      errorId
    });
  }
});

// ============================================================
// Task Dependency Management APIs
// ============================================================

/**
 * GET /tasks/:id/dependencies
 * Get full dependency info for a task (both directions)
 * Returns { dependsOn: Task[], blockedBy: Task[] }
 */
router.get('/:id/dependencies', async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const deps = await taskManager.getTaskDependencies(id);
    const blocked = await taskManager.isTaskBlocked(id);

    const dependsOn = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      deps.dependsOn,
      (task) => ({ type: 'task', id: task.id }),
    );
    const blockedBy = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      deps.blockedBy,
      (task) => ({ type: 'task', id: task.id }),
    );
    res.json({
      success: true,
      taskId: id,
      blocked,
      dependsOn: dependsOn.map(t => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
        project: t.project,
      })),
      blockedBy: blockedBy.map(t => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
        project: t.project,
      })),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error getting dependencies:', err);
    res.status(500).json({ success: false, code: 'DEPENDENCIES_READ_FAILED', error: 'Task dependencies could not be read', errorId });
  }
});

/**
 * POST /tasks/:id/dependencies
 * Add a dependency (this task depends on another)
 * Body: { dependsOn: "task-uuid" }
 */
router.post('/:id/dependencies', async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { dependsOn } = req.body;

    if (!dependsOn) {
      res.status(400).json({ success: false, error: 'dependsOn task ID is required' });
      return;
    }

    const dependencyTask = await taskManager.getTask(dependsOn);
    const visibleDependency = dependencyTask
      ? await filterAuthorizedResources(
        req as AuthRequest,
        'read',
        [dependencyTask],
        (task) => ({ type: 'task', id: task.id }),
      )
      : [];
    if (visibleDependency.length === 0) {
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }

    await taskManager.addDependency(id, dependsOn, requestActor(req));

    // Return updated dependency info
    const deps = await taskManager.getTaskDependencies(id);
    const visibleDependsOn = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      deps.dependsOn,
      (task) => ({ type: 'task', id: task.id }),
    );
    const blocked = await taskManager.isTaskBlocked(id);

    res.status(201).json({
      success: true,
      taskId: id,
      blocked,
      dependsOn: visibleDependsOn.map(t => ({
        id: t.id,
        title: t.title,
        status: t.status,
      })),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof DependencyValidationError) {
      res.status(400).json({ success: false, error: err.message, code: err.code, offendingIds: err.offendingIds });
      return;
    }
    if (err instanceof NotFoundFault || err instanceof InvalidRequestFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error adding dependency:', err);
    res.status(500).json({ success: false, code: 'DEPENDENCY_ADD_FAILED', error: 'The dependency could not be added', errorId });
  }
});

/**
 * DELETE /tasks/:id/dependencies/:depTaskId
 * Remove a dependency
 */
router.delete('/:id/dependencies/:depTaskId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, depTaskId } = req.params;

    await taskManager.removeDependency(id, depTaskId, requestActor(req));

    res.json({ success: true, taskId: id, removed: depTaskId });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error removing dependency:', err);
    res.status(500).json({ success: false, code: 'DEPENDENCY_REMOVE_FAILED', error: 'The dependency could not be removed', errorId });
  }
});

// ============================================================
// Phase 1 Hub Redesign: Subtask Status Management APIs
// ============================================================

// Card 2bc7b303 (owner ruling E374): the Subtask structure verbs. They join
// the stable-id family with the status verb's authorization: tasks:write at
// the route ceiling, Task `write` at the point stage (no route-level role gate
// beyond it), and the manager's account-control and transition rules under
// the parent Task lock. Each is keyed on the shared retry middleware.
const SUBTASK_TEXT_MAX = 1000;

function subtaskTextOf(value: unknown, res: Response): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > SUBTASK_TEXT_MAX) {
    sendApiError(res, 400, 'INVALID_SUBTASK_TEXT', `text must be a non-empty string of at most ${SUBTASK_TEXT_MAX} characters`, undefined, { field: 'text' });
    return null;
  }
  return text;
}

/** POST /tasks/:id/subtasks — add one Subtask. Body { text, position?
 *  (1-based; default append), status? (default empty) }. Answers 201 with the
 *  Task and the new Subtask's stable id. */
router.post('/:id/subtasks', idempotent('task.subtask.create'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    const unknownFields = Object.keys(body).filter((key) => !['text', 'position', 'status'].includes(key));
    if (unknownFields.length > 0) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown Subtask fields: ${unknownFields.sort().join(', ')}`, undefined, { fields: unknownFields.sort() });
      return;
    }
    const text = subtaskTextOf(body.text, res);
    if (text === null) return;
    if (body.position !== undefined && (typeof body.position !== 'number' || !Number.isInteger(body.position) || body.position < 1)) {
      sendApiError(res, 400, 'INVALID_SUBTASK_POSITION', 'position must be a positive integer (1-based)', undefined, { field: 'position' });
      return;
    }
    if (body.status !== undefined && !VALID_SUBTASK_STATUSES.includes(body.status as SubtaskStatus)) {
      sendApiError(res, 400, 'INVALID_SUBTASK_STATUS', `status must be one of: ${VALID_SUBTASK_STATUSES.join(', ')}`, undefined, { field: 'status' });
      return;
    }
    const created = await taskManager.createSubtask(
      id,
      { text, position: body.position as number | undefined, status: body.status as SubtaskStatus | undefined },
      getRequestAutomationRole(req),
      requestActor(req),
    );
    const consentWarnings = await taskContentConsentService.warningsForSealedEdit(pool, { taskId: id, fields: ['subtasks'] });
    res.status(201).json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, created.task),
      subtaskId: created.subtaskId,
      position: created.position,
      subtask: created.task.subtasks.find((subtask) => subtask.id === created.subtaskId) ?? null,
      ...(consentWarnings.length > 0 ? { warning: consentWarnings.map((w) => w.message).join('; '), warnings: consentWarnings } : {}),
    });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendContentConsentFault(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    if (error instanceof NotFoundFault || error instanceof ForbiddenFault || error instanceof ConflictFault || error instanceof InvalidRequestFault) {
      res.status(error.status).json({ success: false, code: error.code, error: error.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error creating subtask:', error);
    res.status(500).json({ success: false, code: 'SUBTASK_CREATE_FAILED', error: 'The subtask could not be created', errorId });
  }
});

/** POST /tasks/:id/subtasks/reorder — body { order: [every current Subtask id
 *  exactly once] }. Ids, states and text are unchanged. */
router.post('/:id/subtasks/reorder', idempotent('task.subtask.reorder'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const order = req.body?.order;
    if (!Array.isArray(order) || order.length === 0
      || order.some((subtaskId: unknown) => typeof subtaskId !== 'string' || !isValidSubtaskId(subtaskId))) {
      sendApiError(res, 400, 'INVALID_SUBTASK_ORDER', `order must be a non-empty array of Subtask ids (${SUBTASK_ID_ERROR})`, undefined, { field: 'order' });
      return;
    }
    if (new Set(order).size !== order.length) {
      sendApiError(res, 400, 'INVALID_SUBTASK_ORDER', 'order names a Subtask id more than once', undefined, { field: 'order' });
      return;
    }
    const unknownFields = Object.keys(req.body).filter((key) => key !== 'order');
    if (unknownFields.length > 0) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown fields: ${unknownFields.sort().join(', ')}`, undefined, { fields: unknownFields.sort() });
      return;
    }
    const task = await taskManager.reorderSubtasks(id, order as string[], requestActor(req));
    const consentWarnings = await taskContentConsentService.warningsForSealedEdit(pool, { taskId: id, fields: ['subtasks'] });
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, task),
      order: task.subtasks.map((subtask) => subtask.id),
      ...(consentWarnings.length > 0 ? { warning: consentWarnings.map((w) => w.message).join('; '), warnings: consentWarnings } : {}),
    });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendContentConsentFault(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    if (error instanceof NotFoundFault || error instanceof ForbiddenFault || error instanceof ConflictFault || error instanceof InvalidRequestFault) {
      res.status(error.status).json({ success: false, code: error.code, error: error.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error reordering subtasks:', error);
    res.status(500).json({ success: false, code: 'SUBTASK_REORDER_FAILED', error: 'The subtasks could not be reordered', errorId });
  }
});

/** PATCH /tasks/:id/subtasks/by-id/:subtaskId/text — body { text }. The
 *  Subtask's id, position and state are unchanged. */
router.patch('/:id/subtasks/by-id/:subtaskId/text', idempotent('task.subtask.text'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, subtaskId } = req.params;
    if (invalidSubtaskIdParam(subtaskId, res)) return;
    const unknownFields = Object.keys(req.body ?? {}).filter((key) => key !== 'text');
    if (unknownFields.length > 0) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown fields: ${unknownFields.sort().join(', ')}`, undefined, { fields: unknownFields.sort() });
      return;
    }
    const text = subtaskTextOf(req.body?.text, res);
    if (text === null) return;
    const task = await taskManager.updateSubtaskText(id, subtaskId, text, requestActor(req));
    const consentWarnings = await taskContentConsentService.warningsForSealedEdit(pool, { taskId: id, fields: ['subtasks'] });
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskId,
      ...(consentWarnings.length > 0 ? { warning: consentWarnings.map((w) => w.message).join('; '), warnings: consentWarnings } : {}),
    });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendContentConsentFault(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    if (error instanceof NotFoundFault || error instanceof ForbiddenFault || error instanceof ConflictFault || error instanceof InvalidRequestFault) {
      res.status(error.status).json({ success: false, code: error.code, error: error.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error editing subtask text:', error);
    res.status(500).json({ success: false, code: 'SUBTASK_TEXT_UPDATE_FAILED', error: 'The subtask text could not be changed', errorId });
  }
});

/** PATCH /tasks/:id/subtasks/by-id/:subtaskId/status — preferred stable address. */
router.patch('/:id/subtasks/by-id/:subtaskId/status', async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, subtaskId } = req.params;
    const { status, reviewNote, blockedReason, completionMode } = req.body || {};
    if (completionMode !== undefined && (completionMode !== 'owner' || status !== 'completed')) {
      sendApiError(res, 400, 'INVALID_COMPLETION_MODE', 'completionMode must be owner and status completed when supplied');
      return;
    }
    if (completionMode === 'owner' && [reviewNote, blockedReason].some(value => value !== undefined && typeof value !== 'string')) {
      sendApiError(res, 400, 'INVALID_SUBTASK_EVIDENCE', 'reviewNote and blockedReason must be strings when supplied');
      return;
    }
    if (!isValidSubtaskId(subtaskId)) {
      sendApiError(res, 400, 'INVALID_SUBTASK_ID', SUBTASK_ID_ERROR);
      return;
    }
    if (!status || !VALID_SUBTASK_STATUSES.includes(status)) {
      sendApiError(res, 400, 'INVALID_SUBTASK_STATUS', `status must be one of: ${VALID_SUBTASK_STATUSES.join(', ')}`);
      return;
    }
    const actorRole = getRequestAutomationRole(req);
    if ((req as AuthRequest).authMethod === 'gateway_obo'
      && (completionMode === 'owner' || !['in-progress', 'review', 'stuck'].includes(String(status)))) {
      res.status(403).json(gatewayClearanceRefusedBody());
      return;
    }
    const task = await taskManager.updateSubtaskStatusById(
      id, subtaskId, status, actorRole, reviewNote, blockedReason, requestActor(req), completionMode === 'owner',
    );
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskId,
      subtaskSummary: await (taskManager as any).getSubtaskSummaryAsync(id),
      hasBlocked: await (taskManager as any).hasBlockedSubtasks(id),
    });
  } catch (error) {
    if (sendShepherdAcknowledgeError(res, error)) return;
    if (sendReviewEvidenceBusy(res, error)) return;
    if (error instanceof NotFoundFault || error instanceof ForbiddenFault || error instanceof ConflictFault) {
      res.status(error.status).json({ success: false, code: error.code, error: error.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error updating subtask by stable id:', error);
    res.status(500).json({ success: false, code: 'SUBTASK_UPDATE_FAILED', error: 'The subtask could not be updated', errorId });
  }
});

/** Shared validation for the stable-id Subtask verb family (task 228441cf). */
function invalidSubtaskIdParam(subtaskId: string, res: Response): boolean {
  if (!isValidSubtaskId(subtaskId)) {
    sendApiError(res, 400, 'INVALID_SUBTASK_ID', SUBTASK_ID_ERROR);
    return true;
  }
  return false;
}

/** POST /tasks/:id/subtasks/by-id/:subtaskId/approve — stable-id alias of the
 *  positional approve. Identical authorization (independent Verifier gate) and
 *  semantics: the id resolves inside the manager's row-locked transaction, so
 *  a concurrent reorder can never redirect the verb to a different Subtask.
 *  Optional body { reviewNote?, blockedReason? } (strings) is written in that
 *  same transaction; a malformed value is refused before any write. */
router.post('/:id/subtasks/by-id/:subtaskId/escalate', async (req: Request, res: Response): Promise<void> => {
  try {
    if (await rejectNonReviewerAction(req, res, 'escalate subtasks')) return;
    const { id, subtaskId } = req.params;
    if (invalidSubtaskIdParam(subtaskId, res)) return;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) {
      res.status(400).json({ success: false, error: 'Escalation reason is required' });
      return;
    }
    const parent = await taskManager.getTask(id);
    if (!parent) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
    if (parent.status !== 'review') {
      res.status(409).json({ success: false, code: 'SUBTASK_REVIEW_REQUIRES_TASK_REVIEW', error: 'Subtask verdicts wait until the parent Task enters review' });
      return;
    }
    await taskManager.updateSubtaskStatusById(id, subtaskId, 'stuck', 'reviewer', reason, reason, requestActor(req));
    const task = await taskReviewerService.escalateTask(id, reason, { feedActor: requestActor(req) });
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, task), subtaskId, subtaskSummary: await (taskManager as any).getSubtaskSummaryAsync(id) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof RequestFaultError) { res.status(err.status).json({ success: false, code: err.code, error: err.message }); return; }
    const errorId = logCaughtFailure('[Tasks API] Error escalating subtask:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_ESCALATE_FAILED', error: 'The subtask could not be escalated', errorId });
  }
});

router.post('/:id/subtasks/by-id/:subtaskId/approve', async (req: Request, res: Response): Promise<void> => {
  try {
    if (await rejectNonReviewerAction(req, res, 'approve subtasks')) return;
    const { id, subtaskId } = req.params;
    if (invalidSubtaskIdParam(subtaskId, res)) return;
    const parentCheck = await taskManager.getTask(id);
    if (!parentCheck) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
    if (!SUBTASK_VERDICT_PARENT_STATUSES.has(parentCheck.status)) {
      res.status(409).json({ success: false, code: 'SUBTASK_REVIEW_REQUIRES_TASK_REVIEW', error: 'Subtask verdicts require the parent Task to be in progress or in review' });
      return;
    }
    const { reviewNote, blockedReason } = req.body || {};
    for (const [field, value] of [['reviewNote', reviewNote], ['blockedReason', blockedReason]] as const) {
      if (value !== undefined && typeof value !== 'string') {
        sendApiError(res, 400, 'INVALID_SUBTASK_EVIDENCE', `${field} must be a string when supplied`, undefined, { field });
        return;
      }
    }
    const task = reviewNote === undefined && blockedReason === undefined
      ? await taskManager.updateSubtaskStatusById(id, subtaskId, 'completed', 'reviewer',
        undefined, undefined, undefined, false, requestActor(req))
      : await taskManager.updateSubtaskStatusById(id, subtaskId, 'completed', 'reviewer', reviewNote, blockedReason,
        undefined, false, requestActor(req));
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskId,
      subtaskSummary: await (taskManager as any).getSubtaskSummaryAsync(id),
      allCompleted: await (taskManager as any).allSubtasksCompletedAsync(id),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error approving subtask by id:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_APPROVE_FAILED', error: 'The subtask could not be approved', errorId });
  }
});

/** POST /tasks/:id/subtasks/by-id/:subtaskId/reject — stable-id alias. */
router.post('/:id/subtasks/by-id/:subtaskId/reject', async (req: Request, res: Response): Promise<void> => {
  try {
    if (await rejectNonReviewerAction(req, res, 'reject subtasks')) return;
    const { id, subtaskId } = req.params;
    if (invalidSubtaskIdParam(subtaskId, res)) return;
    const parentCheck = await taskManager.getTask(id);
    if (!parentCheck) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
    if (!SUBTASK_VERDICT_PARENT_STATUSES.has(parentCheck.status)) {
      res.status(409).json({ success: false, code: 'SUBTASK_REVIEW_REQUIRES_TASK_REVIEW', error: 'Subtask verdicts require the parent Task to be in progress or in review' });
      return;
    }
    const { note } = req.body || {};
    const task = await taskManager.updateSubtaskStatusById(
      id, subtaskId, 'empty', 'orchestrator', note ? `REJECTED: ${note}` : undefined,
      undefined, undefined, false, requestActor(req),
    );
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskId,
      subtaskSummary: await (taskManager as any).getSubtaskSummaryAsync(id),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error rejecting subtask by id:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_REJECT_FAILED', error: 'The subtask could not be rejected', errorId });
  }
});

/** POST /tasks/:id/subtasks/by-id/:subtaskId/skip — stable-id alias. */
router.post('/:id/subtasks/by-id/:subtaskId/skip', async (req: Request, res: Response): Promise<void> => {
  try {
    if (await rejectNonSkipActor(req, res)) return;
    const { id, subtaskId } = req.params;
    if (invalidSubtaskIdParam(subtaskId, res)) return;
    const skipNote = optionalSubtaskSkipNote(req.body);
    const task = await taskManager.updateSubtaskStatusById(id, subtaskId, 'skipped', 'orchestrator',
      skipNote, undefined, undefined, false, requestActor(req));
    res.json({
      success: true,
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskId,
      subtaskSummary: await (taskManager as any).getSubtaskSummaryAsync(id),
      allCompleted: await (taskManager as any).allSubtasksCompletedAsync(id),
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error skipping subtask by id:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_SKIP_FAILED', error: 'The subtask could not be skipped', errorId });
  }
});

/** PUT /tasks/:id/subtasks/by-id/:subtaskId — stable-id alias of the
 *  positional edit. Same identity-derived authority rules; supports the same
 *  legacy {completed} and {status} bodies. Registered in the by-id family so
 *  the positional matcher never sees 'by-id' as an index. */
router.put('/:id/subtasks/by-id/:subtaskId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, subtaskId } = req.params;
    if (invalidSubtaskIdParam(subtaskId, res)) return;
    const { completed, status, reviewNote, blockedReason } = req.body || {};

    let newStatus: SubtaskStatus;
    if (status !== undefined) newStatus = status;
    else if (completed !== undefined) newStatus = completed ? 'completed' : 'empty';
    else {
      res.status(400).json({ success: false, error: 'Either "status" or "completed" must be provided' });
      return;
    }

    // Authority comes from the authenticated identity only (same rule as the
    // positional route): no body or header escape hatch.
    const actorRole = getRequestAutomationRole(req);
    const task = await taskManager.updateSubtaskStatusById(id, subtaskId, newStatus, actorRole, reviewNote, blockedReason, requestActor(req));
    const taskWithDeps = {
      ...task,
      blocked: await taskManager.isTaskBlocked(task.id),
      blockingTasks: (await taskManager.getBlockingTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
      dependentTasks: (await taskManager.getDependentTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
    };
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, taskWithDeps), subtaskId });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error updating subtask by id:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_UPDATE_FAILED', error: 'The subtask could not be updated', errorId });
  }
});

/**
 * PATCH /tasks/:id/subtasks/:index/status
 * Update subtask status with role-based permissions
 * 
 * Body: { 
 *   status: 'empty' | 'in-progress' | 'review' | 'stuck' | 'skipped' | 'completed',
 *   role?: 'agent' | 'orchestrator', 
 *   reviewNote?: string,
 *   blockedReason?: string 
 * }
 * 
 * Role permissions:
 * - agent: can only set 'in-progress', 'review' or 'stuck'
 * - orchestrator (default): can set any status
 */
router.patch('/:id/subtasks/:index/status', async (req: Request, res: Response): Promise<void> => {
  try {
    markLegacySubtaskIndexRoute(res);
    const { id } = req.params;
    const index = parseInt(req.params.index, 10);
    const { status, reviewNote, blockedReason } = req.body;

    // Validate index
    if (isNaN(index) || index < 0) {
      res.status(400).json({ success: false, error: 'Invalid subtask index' });
      return;
    }

    // Validate status
    if (!status || !VALID_SUBTASK_STATUSES.includes(status)) {
      res.status(400).json({ 
        success: false, 
        error: `Invalid status. Must be one of: ${VALID_SUBTASK_STATUSES.join(', ')}` 
      });
      return;
    }

    // Validate role if provided
    const actorRole = getRequestAutomationRole(req);
    const task = await taskManager.updateSubtaskStatus(id, index, status, actorRole, reviewNote, blockedReason, requestActor(req));
    
    // Get subtask summary (always use async version for DB)
    const subtaskSummary = await (taskManager as any).getSubtaskSummaryAsync(id);
    const hasBlocked = await (taskManager as any).hasBlockedSubtasks(id);
    
    res.json({ 
      success: true, 
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskSummary,
      hasBlocked
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error updating subtask status:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_STATUS_UPDATE_FAILED', error: 'The subtask status could not be updated', errorId });
  }
});

/**
 * PUT /tasks/:id/subtasks/:index
 * Legacy endpoint for subtask updates (backward compatible)
 * Supports both old {completed: boolean} and new {status: SubtaskStatus} format
 * 
 * SECURITY: restricted statuses (completed, skipped) require an
 * authenticated identity that resolves to a non-agent automation role. There is
 * no header or body escape hatch — see utils/taskAutomationRole.
 */
router.put('/:id/subtasks/:index', async (req: Request, res: Response): Promise<void> => {
  try {
    markLegacySubtaskIndexRoute(res);
    const { id } = req.params;
    const index = parseInt(req.params.index, 10);
    const { completed, status, reviewNote, blockedReason } = req.body;

    if (isNaN(index) || index < 0) {
      res.status(400).json({ success: false, error: 'Invalid subtask index' });
      return;
    }

    // Determine new status from request
    let newStatus: SubtaskStatus;
    if (status !== undefined) {
      newStatus = status;
    } else if (completed !== undefined) {
      // Legacy format: map boolean to status
      newStatus = completed ? 'completed' : 'empty';
    } else {
      res.status(400).json({ success: false, error: 'Either "status" or "completed" must be provided' });
      return;
    }

    // Authority comes from the authenticated identity only. A request body flag
    // or a client-supplied header is not an authority source.
    const actorRole = getRequestAutomationRole(req);
    const task = await taskManager.updateSubtaskStatus(id, index, newStatus, actorRole, reviewNote, blockedReason, requestActor(req));
    
    // Add computed dependency fields
    const taskWithDeps = {
      ...task,
      blocked: await taskManager.isTaskBlocked(task.id),
      blockingTasks: (await taskManager.getBlockingTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
      dependentTasks: (await taskManager.getDependentTasks(task.id)).map(t => ({ id: t.id, title: t.title })),
    };
    
    res.json({ success: true, task: await narrowTaskAnswer(req as AuthRequest, taskWithDeps) });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error updating subtask:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_UPDATE_FAILED', error: 'The subtask could not be updated', errorId });
  }
});

/**
 * POST /tasks/:id/subtasks/:index/approve
 * Approve a subtask (orchestrator marks as completed)
 */
router.post('/:id/subtasks/:index/approve', async (req: Request, res: Response): Promise<void> => {
  try {
    markLegacySubtaskIndexRoute(res);
    if (await rejectNonReviewerAction(req, res, 'approve subtasks')) return;
    const { id } = req.params;
    const index = parseInt(req.params.index, 10);

    if (isNaN(index) || index < 0) {
      res.status(400).json({ success: false, error: 'Invalid subtask index' });
      return;
    }

    const parentCheck = await taskManager.getTask(id);
    if (!parentCheck) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
    if (!SUBTASK_VERDICT_PARENT_STATUSES.has(parentCheck.status)) {
      res.status(409).json({ success: false, code: 'SUBTASK_REVIEW_REQUIRES_TASK_REVIEW', error: 'Subtask verdicts require the parent Task to be in progress or in review' });
      return;
    }

    const task = await taskManager.approveSubtask(id, index, requestActor(req));
    
    // Get subtask summary (always use async version for DB)
    const subtaskSummary = await (taskManager as any).getSubtaskSummaryAsync(id);
    const allCompleted = await (taskManager as any).allSubtasksCompletedAsync(id);
    
    res.json({ 
      success: true, 
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskSummary,
      allCompleted
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error approving subtask:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_APPROVE_FAILED', error: 'The subtask could not be approved', errorId });
  }
});

/**
 * POST /tasks/:id/subtasks/:index/reject
 * Reject a subtask (orchestrator marks as empty with optional note)
 */
router.post('/:id/subtasks/:index/reject', async (req: Request, res: Response): Promise<void> => {
  try {
    markLegacySubtaskIndexRoute(res);
    if (await rejectNonReviewerAction(req, res, 'reject subtasks')) return;
    const { id } = req.params;
    const index = parseInt(req.params.index, 10);
    const { note } = req.body;

    if (isNaN(index) || index < 0) {
      res.status(400).json({ success: false, error: 'Invalid subtask index' });
      return;
    }

    const parentCheck = await taskManager.getTask(id);
    if (!parentCheck) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
    if (!SUBTASK_VERDICT_PARENT_STATUSES.has(parentCheck.status)) {
      res.status(409).json({ success: false, code: 'SUBTASK_REVIEW_REQUIRES_TASK_REVIEW', error: 'Subtask verdicts require the parent Task to be in progress or in review' });
      return;
    }

    const task = await taskManager.rejectSubtask(id, index, note, requestActor(req));
    
    // Get subtask summary (always use async version for DB)
    const subtaskSummary = await (taskManager as any).getSubtaskSummaryAsync(id);
    
    res.json({ 
      success: true, 
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskSummary
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error rejecting subtask:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_REJECT_FAILED', error: 'The subtask could not be rejected', errorId });
  }
});

/**
 * POST /tasks/:id/subtasks/:index/skip
 * Skip a subtask (orchestrator only, counts as "done")
 */
router.post('/:id/subtasks/:index/skip', async (req: Request, res: Response): Promise<void> => {
  try {
    markLegacySubtaskIndexRoute(res);
    if (await rejectNonSkipActor(req, res)) return;
    const { id } = req.params;
    const index = parseInt(req.params.index, 10);

    if (isNaN(index) || index < 0) {
      res.status(400).json({ success: false, error: 'Invalid subtask index' });
      return;
    }

    const skipNote = optionalSubtaskSkipNote(req.body);
    const task = await taskManager.skipSubtask(id, index, requestActor(req), requestActor(req), skipNote);
    
    const subtaskSummary = await (taskManager as any).getSubtaskSummaryAsync(id);
    const allCompleted = await (taskManager as any).allSubtasksCompletedAsync(id);
    
    res.json({ 
      success: true, 
      task: await narrowTaskAnswer(req as AuthRequest, task),
      subtaskSummary,
      allCompleted
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    if (err instanceof NotFoundFault || err instanceof ForbiddenFault || err instanceof ConflictFault) {
      res.status(err.status).json({ success: false, code: err.code, error: err.message });
      return;
    }
    const errorId = logCaughtFailure('[Tasks API] Error skipping subtask:', err);
    res.status(500).json({ success: false, code: 'SUBTASK_SKIP_FAILED', error: 'The subtask could not be skipped', errorId });
  }
});

/**
 * GET /tasks/:id/subtasks/summary
 * Get subtask completion summary for a task
 * Returns counts for all 6 statuses: empty, in-progress, review, stuck, skipped, completed
 */
router.get('/:id/subtasks/summary', async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const task = await taskManager.getTask(id);
    
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }

    // Get subtask summary (always use async version for DB)
    const summary = await (taskManager as any).getSubtaskSummaryAsync(id);
    const allCompleted = await (taskManager as any).allSubtasksCompletedAsync(id);
    const hasBlocked = await (taskManager as any).hasBlockedSubtasks(id);
    
    res.json({ 
      success: true, 
      taskId: id,
      summary,
      allCompleted,
      hasBlocked
    });
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    if (sendReviewEvidenceBusy(res, err)) return;
    const errorId = logCaughtFailure('[Tasks API] Error getting subtask summary:', err);
    res.status(500).json({ 
      success: false, 
      error: 'The subtask summary could not be read',
      code: 'SUBTASK_SUMMARY_READ_FAILED',
      errorId
    });
  }
});

export default router;
