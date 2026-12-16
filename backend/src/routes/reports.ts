import { ForbiddenFault, ProjectTargetNotFoundFault } from '../utils/httpErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { idempotent, lockReportCreateReceipt, prepareReportCreateResponse } from '../middleware/idempotency';
import { actorFromRequest, authorizedReportProjectTarget, displayActDecision } from '../middleware/sharedAuthorization';
// Card 1528ae7b: a Report answer's task_ids name only Tasks the caller may read.
import { narrowReportAnswer, narrowReportAnswers, readableLinkedTaskIds } from '../middleware/taskAnswer';
import { ADMINISTRATOR_ROLES, isReportsProjectAccessEnabled } from '../services/AuthorizationService';
import { reportsAccessDryRunService } from '../services/ReportsAccessDryRunService';
import { auditActorFromRequest } from '../utils/auditActor';
import { runCreationTransaction } from '../db/creationTransaction';
import { pool } from '../db/connection';
import { grantService, GrantError } from '../services/GrantService';
// reports.ts - API endpoints for reports/notes management
import { Router, Request, Response } from 'express';
import { filterVisiblePromotions, filterVisibleReports, reportListVisibility } from '../services/ReportVisibility';
import type { AuthRequest } from '../middleware/auth';
import { reportManager, REPORT_TEXT_LIMITS } from '../services/ReportManager';
import { rejectInvalidReportIdParam } from '../utils/reportIds';
import type { FeedActorRef } from '../services/FeedEventService';
import { validateBody, BodySchema } from '../middleware/validate';
import { isStringTooLongError, sendStringTooLongError, sendApiError } from '../utils/apiErrors';
import { scopesSatisfy } from '../utils/scopeMap';
import { currentGatewayOboContext } from '../utils/gatewayOboContext';
import { gatewayClearanceRefusedBody } from '../services/gateway/GatewaySecurity';
import { AssignmentAccessError } from '../services/AccessVehicleService';
import { TaskElementError, type TaskElementActor } from '../services/TaskElementService';
import { taskReportLinkService, LINK_ROUTE_REQUIRED_MESSAGE, UNLINK_ROUTE_REQUIRED_MESSAGE } from '../services/TaskReportLinkService';
import {
  normalizeReportHandover,
  ReportHandover,
  ReportHandoverValidationError,
} from '../types/ReportHandover';

interface AuthedRequest extends AuthRequest {
  userId?: string;
}

/** The acting principal a report write's feed row records (card 5854f0d6). */
function reportActor(req: Request): FeedActorRef {
  const auth = req as AuthRequest;
  return { principalId: auth.principal?.id ?? null, handle: auth.principal?.handle ?? auth.userId ?? null };
}

const router = Router();

/**
 * Card f3322b25 (E767, design sections 2.1 W1/W4 and Q8): the acting identity
 * the Task Report link door judges, built exactly as the Task routes build it.
 * Null without a resolved principal: such a caller has no link standing.
 */
function linkDoorActor(req: Request): TaskElementActor | null {
  const auth = req as AuthRequest;
  if (!auth.principal) return null;
  return {
    principalId: auth.principal.id,
    credentialId: auth.credentialId ?? null,
    sessionId: auth.sessionId,
    requestAuthMethod: auth.authMethod,
    handle: auth.principal.handle,
    root: scopesSatisfy(auth.scopes ?? null, 'root'),
    authorization: auth.authorizationActor ?? actorFromRequest(auth),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A `task_ids` body value: an array of Task UUIDs, de-duplicated and lower-cased, or null when malformed. */
function parseTaskIds(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) return null;
  return [...new Set(value.map((id: string) => id.toLowerCase()))];
}

function sendLinkDoorRefusal(res: Response, error: unknown): boolean {
  if (error instanceof TaskElementError || error instanceof AssignmentAccessError) {
    sendApiError(res, error.status, error.code, error.message, undefined, error.field ? { field: error.field } : undefined);
    return true;
  }
  return false;
}

function sendFlatReviewContention(res: Response, error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'PZ001') return false;
  res.status(409).json({ success: false, code: 'FLAT_REVIEW_EVIDENCE_BUSY',
    error: 'A flat Task review is using this Report; retry the Report write after the review transaction' });
  return true;
}

// The three narrowings that decide which Reports a caller may see moved into
// `services/ReportVisibility` (card 72258a60), because the dashboard's
// `reportCount` needs the SAME answer and a second copy of a rule is the way
// two surfaces come to disagree about a row.

/**
 * Length limits mirror the varchar widths in the reports table, so an
 * over-long field fails validation naming the field instead of reaching
 * Postgres and surfacing as a bare 500.
 * allowUnknown is kept on so this stays a length guard, not a field allowlist.
 */
const reportBodySchema: BodySchema = {
  title: { type: 'string', maxLen: REPORT_TEXT_LIMITS.title },
  summary: { type: 'string', maxLen: REPORT_TEXT_LIMITS.summary },
  author: { type: 'string', maxLen: REPORT_TEXT_LIMITS.author },
};
const validateReportBody = validateBody(reportBodySchema, { allowUnknown: true });

/**
 * author_actor_id is verified provenance (recorded from the authenticated
 * identity) — a client-supplied value is always an impersonation attempt.
 * Returns true (and responds 400) when the body tries to set it.
 */
const ORIGIN_RE = /^[a-z0-9_-]{1,32}$/;
const VISIBILITY_RE = /^[a-z0-9_-]{1,32}$/;

type ParsedHandover =
  | { ok: true; present: false }
  | { ok: true; present: true; value: ReportHandover | null }
  | { ok: false };

function parseHandoverBody(req: Request, res: Response): ParsedHandover {
  if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, 'handover')) {
    return { ok: true, present: false };
  }
  try {
    return { ok: true, present: true, value: normalizeReportHandover(req.body.handover) };
  } catch (error) {
    if (error instanceof ReportHandoverValidationError) {
      res.status(400).json({ success: false, error: error.message, code: error.code });
      return { ok: false };
    }
    throw error;
  }
}

/**
 * Validate an optional visibility body value (migration 061 — plumbing only,
 * no enforcement here). Returns true (and responds 400) when malformed.
 */
function rejectBadVisibility(req: Request, res: Response): boolean {
  const value = req.body?.visibility;
  if (value === undefined) return false;
  if (typeof value !== 'string' || !VISIBILITY_RE.test(value)) {
    res.status(400).json({
      success: false,
      error: 'visibility must match [a-z0-9_-]{1,32} (e.g. default, private, team)',
      code: 'INVALID_VISIBILITY',
    });
    return true;
  }
  return false;
}

/**
 * Resolve the creating surface from the optional X-RelayHall-Origin header
 * ('api' | 'cli' | 'dashboard' | ...). Returns null (after responding 400)
 * on a malformed value; defaults to 'api' when the header is absent.
 */
function resolveOrigin(req: Request, res: Response): string | null {
  if (currentGatewayOboContext()) return 'gateway';
  const header = req.headers['x-relayhall-origin'];
  if (header === undefined) return 'api';
  const value = String(Array.isArray(header) ? header[0] : header).trim().toLowerCase();
  if (!ORIGIN_RE.test(value)) {
    res.status(400).json({
      success: false,
      error: 'X-RelayHall-Origin must match [a-z0-9_-]{1,32} (e.g. api, cli, dashboard)',
      code: 'INVALID_ORIGIN',
    });
    return null;
  }
  return value;
}

function rejectBodyActorId(req: Request, res: Response): boolean {
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'author_actor_id')) {
    res.status(400).json({
      success: false,
      error: 'author_actor_id is set from the authenticated identity and cannot be supplied in the body (use author for a display label)',
      code: 'AUTHOR_ACTOR_ID_FORBIDDEN',
    });
    return true;
  }
  return false;
}

/**
 * GET /reports
 * List reports with pagination, filtering, and search
 * Query params: q, tags (comma-separated), project_id, pinned, limit, offset,
 *               updated_since (ISO8601, inclusive), sort (updated_at|created_at), order (asc|desc)
 */
router.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const q = req.query.q as string | undefined;
    const tagsParam = req.query.tags as string | undefined;
    const tags = tagsParam ? tagsParam.split(',').map(t => t.trim()).filter(Boolean) : undefined;
    const project_id = req.query.project_id as string | undefined;
    const pinnedParam = req.query.pinned as string | undefined;
    const pinned = pinnedParam !== undefined ? pinnedParam === 'true' : undefined;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const offset = parseInt(req.query.offset as string, 10) || 0;

    const updated_since = req.query.updated_since as string | undefined;
    if (updated_since !== undefined && Number.isNaN(Date.parse(updated_since))) {
      res.status(400).json({
        success: false,
        error: 'updated_since must be an ISO8601 timestamp (e.g. 2026-07-21T00:00:00Z)',
        code: 'INVALID_UPDATED_SINCE',
      });
      return;
    }

    const sort = req.query.sort as string | undefined;
    if (sort !== undefined && sort !== 'updated_at' && sort !== 'created_at') {
      res.status(400).json({
        success: false,
        error: "sort must be 'updated_at' or 'created_at'",
        code: 'INVALID_SORT',
      });
      return;
    }

    const order = req.query.order as string | undefined;
    if (order !== undefined && order !== 'asc' && order !== 'desc') {
      res.status(400).json({
        success: false,
        error: "order must be 'asc' or 'desc'",
        code: 'INVALID_ORDER',
      });
      return;
    }

    const include_deleted = req.query.include_deleted === 'true';

    const status = req.query.status as string | undefined;
    if (status !== undefined && status !== 'active' && status !== 'archived') {
      res.status(400).json({
        success: false,
        error: "status must be 'active' or 'archived'",
        code: 'INVALID_STATUS',
      });
      return;
    }
    const include_archived = req.query.include_archived === 'true';

    // E1191 (S-PERF-REPORTS): `fields=summary` lists every item without its
    // body; any other value is refused rather than silently ignored.
    const fields = req.query.fields as string | undefined;
    if (fields !== undefined && fields !== 'summary') {
      res.status(400).json({
        success: false,
        error: "fields must be 'summary'",
        code: 'INVALID_FIELDS',
      });
      return;
    }

    const taskId = req.query.taskId as string | undefined;
    if (taskId !== undefined && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(taskId)) {
      res.status(400).json({
        success: false,
        error: 'taskId must be a full task UUID',
        code: 'INVALID_TASK_ID',
      });
      return;
    }

    const result = await reportManager.list({
      q, tags, project_id, pinned, limit, offset, taskId,
      updated_since,
      sort: sort as 'updated_at' | 'created_at' | undefined,
      order: order as 'asc' | 'desc' | undefined,
      include_deleted,
      status: status as 'active' | 'archived' | undefined,
      include_archived,
      fields: fields as 'summary' | undefined,
    // E1191 (S-PERF-REPORTS): visibility is a conjunct of the COUNT and of the
    // page (the shared report list scope and the promotion narrowings, the same
    // rule as filterVisibleReports; parity: reportsListInQueryLive), instead of
    // authorizing every matching Report in Node on every page.
    }, reportListVisibility(req as AuthRequest));

    // Recheck fetched content: visibility may change after the count/page decision.
    // Card 1528ae7b: each Report's task_ids name only Tasks this caller may read.
    const reports = await filterVisibleReports(req as AuthRequest, result.reports)
      .then((visible) => narrowReportAnswers(req as AuthRequest, visible));
    res.json({
      success: true,
      reports,
      total: result.total,
      hasMore: result.hasMore,
    });
  } catch (err) {
    const errorId = logCaughtFailure('[Reports API] Error listing reports:', err);
    res.status(500).json({
      success: false,
      error: 'Reports could not be read',
      code: 'REPORTS_READ_FAILED',
      errorId,
    });
  }
});

function canReadReportsAccessDryRun(req: AuthRequest): boolean {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  if (req.authMethod === 'gateway_obo' || actor.suppressAdministratorArm) return false;
  if (!actor.authenticated) return false;
  const links = actor.delegation?.links;
  const actingLink = links?.[0];
  if (actingLink?.boundTaskId) return false;
  if (actor.scopes?.includes('root')) return true;
  if (ADMINISTRATOR_ROLES.has(String(actor.role || '').toLowerCase()) && !actingLink?.parentPrincipalId) {
    return true;
  }
  if (links && links.length > 1) {
    const rootLink = links[links.length - 1];
    if (
      !actingLink?.boundTaskId &&
      !rootLink.parentPrincipalId &&
      ADMINISTRATOR_ROLES.has(String(rootLink.role || '').toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

/**
 * GET /reports/access-dry-run (and /reports/access-preview)
 * Admin-only PAK-R1 dry-run showing reports_reader impact, per-Project /
 * per-Report impact, Account & Connector impact, and N5 wildcard report
 * grant & access profile holders.
 */
router.get(['/access-dry-run', '/access-preview'], async (req: Request, res: Response): Promise<void> => {
  try {
    if (!canReadReportsAccessDryRun(req as AuthRequest)) {
      sendApiError(
        res,
        403,
        'FORBIDDEN',
        'Reports access dry-run requires administrator authority',
      );
      return;
    }
    const dryRun = await reportsAccessDryRunService.runDryRun();
    res.json({
      success: true,
      ...dryRun,
    });
  } catch (err) {
    const errorId = logCaughtFailure('[Reports API] Error running reports access dry-run:', err);
    res.status(500).json({
      success: false,
      error: 'Reports access dry-run could not be computed',
      code: 'REPORTS_DRY_RUN_FAILED',
      errorId,
    });
  }
});

/**
 * GET /reports/:id
 * Get a single report by ID
 */
router.get('/:id', async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidReportIdParam(req.params.id, res)) return;
  try {
    const report = await reportManager.getById(req.params.id, {
      includeDeleted: req.query.include_deleted === 'true',
    });
    if (!report) {
      res.status(404).json({ success: false, error: 'Report not found' });
      return;
    }
    // Point authorization has already been decided by the shared middleware;
    // what remains is the promotion pair.
    const visible = await filterVisiblePromotions(req as AuthRequest, [report]);
    if (visible.length === 0) {
      res.status(404).json({ success: false, error: 'Report not found' });
      return;
    }
    const authReq = req as AuthRequest;
    const narrowed = await narrowReportAnswer(authReq, visible[0]);
    const deleteDecision = !visible[0].deleted_at
      ? await displayActDecision(authReq, 'DELETE', `/reports/${visible[0].id}`)
      : { allowed: false, reason: null };
    res.json({ success: true, report: { ...narrowed, canDelete: deleteDecision.allowed } });
  } catch (err) {
    const errorId = logCaughtFailure('[Reports API] Error getting report:', err);
    res.status(500).json({
      success: false,
      error: 'The report could not be read',
      code: 'REPORT_READ_FAILED',
      errorId,
    });
  }
});

/**
 * POST /reports
 * Create a new report
 * Body: { title, content, summary?, tags?, project_id?, task_ids?, author?, handover?, pinned? }
 * author is a free-form display label (recorded unverified); author_actor_id is
 * always taken from the authenticated identity and rejected if supplied.
 */
router.post('/', idempotent('report.create'), validateReportBody, async (req: Request, res: Response): Promise<void> => {
  if (rejectBodyActorId(req, res)) return;
  if (rejectBadVisibility(req, res)) return;
  const parsedHandover = parseHandoverBody(req, res);
  if (!parsedHandover.ok) return;
  const origin = resolveOrigin(req, res);
  if (origin === null) return;
  try {
    const { title, content, summary, tags, project_id, task_ids, author, visibility, pinned } = req.body;
    const rawProjectId =
      project_id !== undefined
        ? project_id
        : req.body.projectId !== undefined
          ? req.body.projectId
          : req.body.project;
    const normalizedProjectId =
      rawProjectId !== undefined && rawProjectId !== null && String(rawProjectId).trim() !== ''
        ? String(rawProjectId).trim()
        : null;

    if (!title || !content) {
      res.status(400).json({ success: false, error: 'Title and content are required' });
      return;
    }

    if (origin === 'task-report') {
      res.status(400).json({ success: false, code: 'TASK_REPORT_ROUTE_REQUIRED', error: 'Create task-bound Reports through the Task workflow' });
      return;
    }
    const postGatewayCtx = currentGatewayOboContext();
    if (postGatewayCtx && Array.isArray(postGatewayCtx.projectFilterIds)) {
      const allowed = new Set(postGatewayCtx.projectFilterIds.map((id) => id.toLowerCase()));
      if (!normalizedProjectId || !allowed.has(normalizedProjectId.toLowerCase())) {
        res.status(403).json(gatewayClearanceRefusedBody());
        return;
      }
    }
    // Card f3322b25 (E767, design section 2.1 W4): every Task named in
    // task_ids needs the link door's standing, or the whole create is refused
    // with ONE body whether the Task is absent, unreadable or unlinkable.
    const linkTaskIds = parseTaskIds(task_ids);
    if (linkTaskIds === null) {
      sendApiError(res, 400, 'INVALID_TASK_IDS', 'task_ids must be an array of Task UUIDs', undefined, { field: 'task_ids' });
      return;
    }
    const linkActor = linkDoorActor(req);
    if (linkTaskIds.length > 0 && !linkActor) {
      sendApiError(res, 409, 'TASK_REPORT_LINK_ROUTE_REQUIRED', LINK_ROUTE_REQUIRED_MESSAGE, undefined, { field: 'task_ids' });
      return;
    }
    const data = {
      title,
      content,
      summary,
      tags,
      project_id: normalizedProjectId,
      task_ids: linkTaskIds,
      author,
      author_actor_id: (req as AuthedRequest).userId ?? null,
      author_principal_id: (req as AuthedRequest).principal?.id ?? null,
      origin,
      visibility,
      handover: parsedHandover.present ? parsedHandover.value : undefined,
      pinned,
    };
    const auth = req as AuthRequest;
    // Keep legacy identity compatibility; the canonical policy never guesses
    // a principal from a display handle or a caller-supplied author field.
    if (!auth.principal) {
      if (isReportsProjectAccessEnabled('reportFiling') && data.project_id) {
        const resolvedProjectId = await authorizedReportProjectTarget(auth)(String(data.project_id), pool);
        if (!resolvedProjectId) throw new ProjectTargetNotFoundFault();
        data.project_id = resolvedProjectId;
      }
      const report = await reportManager.create(data, reportActor(req));
      res.status(201).json({ success: true, report: await narrowReportAnswer(req as AuthRequest, report) });
      return;
    }
    if (['task-stream', 'native-execution', 'native-review'].includes(origin) || (origin === 'gateway' && !currentGatewayOboContext())) {
      res.status(400).json({ success: false, code: 'REPORT_ORIGIN_ROUTE_REQUIRED', error: 'Create execution evidence through its dedicated workflow' });
      return;
    }
    const authorization = auth.authorizationActor ?? actorFromRequest(auth);
    const audit = auditActorFromRequest(auth);
    const publish = await runCreationTransaction(pool, {
      principalId: authorization.principalId ?? null,
      handle: audit.handle, authorization,
      authMethod: audit.authMethod, credentialId: audit.credentialId,
    }, async transaction => {
      await lockReportCreateReceipt(req, res, transaction.client);
      if (isReportsProjectAccessEnabled('reportFiling') && data.project_id) {
        const resolvedProjectId = await authorizedReportProjectTarget(auth)(String(data.project_id), transaction.client);
        if (!resolvedProjectId) throw new ProjectTargetNotFoundFault();
        data.project_id = resolvedProjectId;
      }
      const linkTasks = await taskReportLinkService.assertDoorStanding(transaction.client, linkTaskIds, linkActor!);
      const report = await reportManager.create(data, transaction);
      await grantService.createForReportCreator(transaction.client, report.id, authorization, audit);
      // The references are written in the same creation transaction (I2).
      for (const task of linkTasks) await taskReportLinkService.writeLink(transaction.client, task, report.id, linkActor!, 'report-create');
      return prepareReportCreateResponse(res, transaction.client, { success: true, report: await narrowReportAnswer(req as AuthRequest, report) });
    }, 'ordinary', { isolation: 'read-committed' });
    publish();
  } catch (err) {
    if (err instanceof ProjectTargetNotFoundFault) { sendApiError(res, err.status, err.code, err.message); return; }
    if (sendLinkDoorRefusal(res, err)) return;
    if (err instanceof GrantError) { res.status(err.status).json({ success: false, code: err.code, error: err.message }); return; }
    if (isStringTooLongError(err)) { sendStringTooLongError(res, 'report', err); return; }
    if (sendFlatReviewContention(res, err)) return;
    const errorId = logCaughtFailure('[Reports API] Error creating report:', err);
    res.status(500).json({
      success: false,
      error: 'The report could not be created',
      code: 'REPORT_CREATE_FAILED',
      errorId,
    });
  }
});

/**
 * PATCH /reports/:id
 * Partial update of a report
 */
router.patch('/:id', validateReportBody, async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidReportIdParam(req.params.id, res)) return;
  if (rejectBodyActorId(req, res)) return;
  if (rejectBadVisibility(req, res)) return;
  const parsedHandover = parseHandoverBody(req, res);
  if (!parsedHandover.ok) return;
  try {
    const updates = { ...req.body };
    delete updates.id;
    delete updates.created_at;
    delete updates.author_unverified; // response-only alias of author
    if (updates.project_id === undefined && updates.projectId !== undefined) {
      updates.project_id = updates.projectId;
    }
    delete updates.projectId;
    if (updates.project_id !== undefined) {
      updates.project_id =
        updates.project_id !== null && String(updates.project_id).trim() !== ''
          ? String(updates.project_id).trim()
          : null;
    }
    const patchGatewayCtx = currentGatewayOboContext();
    if (patchGatewayCtx && Array.isArray(patchGatewayCtx.projectFilterIds) && updates.project_id !== undefined) {
      const allowed = new Set(patchGatewayCtx.projectFilterIds.map((id) => id.toLowerCase()));
      if (!updates.project_id || !allowed.has(String(updates.project_id).toLowerCase())) {
        res.status(403).json(gatewayClearanceRefusedBody());
        return;
      }
    }
    const resolveReportProject = authorizedReportProjectTarget(req as AuthRequest);
    if (parsedHandover.present) updates.handover = parsedHandover.value;

    // Card f3322b25 (E767, design section 2.1 W1): task_ids is no longer a
    // whole-list replace. A removal is refused (unlink has its own door, with
    // a reason); an addition goes through the link door's standing and writes
    // both carriers in the same transaction as the rest of the edit.
    if (Object.prototype.hasOwnProperty.call(updates, 'task_ids')) {
      const wanted = parseTaskIds(updates.task_ids);
      if (wanted === null) {
        sendApiError(res, 400, 'INVALID_TASK_IDS', 'task_ids must be an array of Task UUIDs', undefined, { field: 'task_ids' });
        return;
      }
      delete updates.task_ids;
      const existing = await reportManager.getById(req.params.id);
      if (!existing) { res.status(404).json({ success: false, error: 'Report not found' }); return; }
      // Card 1528ae7b: the caller reads only the Tasks it may read in task_ids,
      // so a removal is judged against exactly those. A hidden linked Task is
      // neither required in the body nor counted as removed (its link stays).
      const visibleCurrent = await readableLinkedTaskIds(req as AuthRequest, [existing]);
      // Already in task_ids, visible or not (V-78 C3). Every id outside the
      // visible set still meets the link door below, so an unreadable Task is
      // refused alike whether it is linked or not; one the door admits that is
      // already linked (Task write standing without tasks:read) is a no-op:
      // a second live Reference row is never written for it.
      const alreadyLinked = new Set((existing.task_ids || []).map((id) => String(id).toLowerCase()));
      if ([...visibleCurrent].some((id) => !wanted.includes(id.toLowerCase()))) {
        sendApiError(res, 409, 'TASK_REPORT_UNLINK_ROUTE_REQUIRED', UNLINK_ROUTE_REQUIRED_MESSAGE, undefined, { field: 'task_ids' });
        return;
      }
      // Judged against the visible set too, so a hidden linked Task named in the
      // body meets the link door exactly as any Task the caller cannot read does.
      const added = wanted.filter((id) => !visibleCurrent.has(id));
      if (added.length > 0) {
        const linkActor = linkDoorActor(req);
        if (!linkActor) {
          sendApiError(res, 409, 'TASK_REPORT_LINK_ROUTE_REQUIRED', LINK_ROUTE_REQUIRED_MESSAGE, undefined, { field: 'task_ids' });
          return;
        }
        const client = await pool.connect();
        let linked;
        try {
          await client.query('BEGIN');
          const tasks = await taskReportLinkService.assertDoorStanding(client, added, linkActor);
          if (!(await taskReportLinkService.reportReadable(linkActor, req.params.id, client))) {
            throw new TaskElementError(404, 'REPORT_NOT_FOUND', 'Report not found');
          }
          linked = updates.project_id !== undefined && isReportsProjectAccessEnabled('reportFiling')
            ? await reportManager.update(req.params.id, updates, reportActor(req), client, resolveReportProject)
            : await reportManager.update(req.params.id, updates, reportActor(req), client);
          if (linked) {
            for (const task of tasks) {
              if (alreadyLinked.has(String(task.id).toLowerCase())) continue;
              await taskReportLinkService.writeLink(client, task, req.params.id, linkActor, 'report-update');
            }
          }
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
        if (!linked) { res.status(404).json({ success: false, error: 'Report not found' }); return; }
        res.json({ success: true, report: await narrowReportAnswer(req as AuthRequest, await reportManager.getById(req.params.id)) });
        return;
      }
    }

    const report = updates.project_id !== undefined && isReportsProjectAccessEnabled('reportFiling')
      ? await reportManager.update(req.params.id, updates, reportActor(req), undefined, resolveReportProject)
      : await reportManager.update(req.params.id, updates, reportActor(req));
    if (!report) {
      res.status(404).json({ success: false, error: 'Report not found' });
      return;
    }

    res.json({ success: true, report: await narrowReportAnswer(req as AuthRequest, report) });
  } catch (err) {
    if (err instanceof Error && err.message === 'TASK_REPORT_ROUTE_REQUIRED') {
      res.status(409).json({ success: false, code: 'TASK_REPORT_ROUTE_REQUIRED', error: 'Maintain this Report through its Task; handed-over Reports are read-only' });
      return;
    }
    if (err instanceof Error && err.message === 'REPORT_ARCHIVED') {
      res.status(409).json({
        success: false,
        error: 'Report is archived and read-only; unarchive it first',
        code: 'REPORT_ARCHIVED',
      });
      return;
    }
    if (err instanceof ProjectTargetNotFoundFault) { sendApiError(res, err.status, err.code, err.message); return; }
    if (sendLinkDoorRefusal(res, err)) return;
    if (isStringTooLongError(err)) { sendStringTooLongError(res, 'report', err); return; }
    if (sendFlatReviewContention(res, err)) return;
    const errorId = logCaughtFailure('[Reports API] Error updating report:', err);
    res.status(500).json({
      success: false,
      error: 'The report could not be updated',
      code: 'REPORT_UPDATE_FAILED',
      errorId,
    });
  }
});

/**
 * POST /reports/:id/archive
 * Archive: finished and filed (§4.4). Read-only while archived, excluded
 * from default lists, still readable and linkable. Reversible.
 */
router.post('/:id/archive', async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidReportIdParam(req.params.id, res)) return;
  try {
    const report = await reportManager.archive(req.params.id, reportActor(req));
    if (!report) {
      res.status(404).json({ success: false, error: 'Report not found or not active' });
      return;
    }
    res.json({ success: true, report: await narrowReportAnswer(req as AuthRequest, report) });
  } catch (err) {
    if (sendFlatReviewContention(res, err)) return;
    const errorId = logCaughtFailure('[Reports API] Error archiving report:', err);
    res.status(500).json({
      success: false,
      error: 'The report could not be archived',
      code: 'REPORT_ARCHIVE_FAILED',
      errorId,
    });
  }
});

/**
 * POST /reports/:id/unarchive
 * Return an archived report to active.
 */
router.post('/:id/unarchive', async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidReportIdParam(req.params.id, res)) return;
  try {
    const report = await reportManager.unarchive(req.params.id, reportActor(req));
    if (!report) {
      res.status(404).json({ success: false, error: 'Report not found or not archived' });
      return;
    }
    res.json({ success: true, report: await narrowReportAnswer(req as AuthRequest, report) });
  } catch (err) {
    if (sendFlatReviewContention(res, err)) return;
    const errorId = logCaughtFailure('[Reports API] Error unarchiving report:', err);
    res.status(500).json({
      success: false,
      error: 'The report could not be restored',
      code: 'REPORT_RESTORE_FAILED',
      errorId,
    });
  }
});

/**
 * POST /reports/:id/restore
 * Owner ruling E1375 ("Owner and admins"): restore a soft-deleted report and
 * return the list of principals who can read it afterwards.
 */
router.post('/:id/restore', async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidReportIdParam(req.params.id, res)) return;
  try {
    const auth = req as AuthRequest;
    const auditActor = auditActorFromRequest(auth);
    const result = await reportManager.restore(req.params.id, {
      ...auditActor,
      sessionId: auth.sessionId,
      authorization: auth.authorizationActor ?? (auth.principal?.id ? actorFromRequest(auth) : undefined),
      legacyDashboard: !auth.principal?.id && auth.userId === 'dashboard_user',
    });
    if (result.status === 'not-found' || result.status === 'concealed') {
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }
    if (result.status === 'forbidden') {
      sendApiError(res, 403, 'REPORT_RESTORE_FORBIDDEN', 'Only the Report owner or an administrator may restore a deleted Report');
      return;
    }
    if (result.status === 'not-deleted') {
      sendApiError(res, 409, 'REPORT_NOT_DELETED', 'Report is not deleted');
      return;
    }
    if (result.status !== 'restored') return;
    res.json({
      success: true,
      report: await narrowReportAnswer(auth, result.report),
      readers: result.readers,
      readAccess: result.readAccess,
    });
  } catch (err) {
    if (sendFlatReviewContention(res, err)) return;
    const errorId = logCaughtFailure('[Reports API] Error restoring report:', err);
    res.status(500).json({
      success: false,
      error: 'The report could not be restored',
      code: 'REPORT_RESTORE_FAILED',
      errorId,
    });
  }
});

/**
 * DELETE /reports/:id
 * Soft delete (tombstone) by default. ?hard=true destroys the row and is
 * restricted to verified account control or the legacy dashboard identity.
 */
router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  if (rejectInvalidReportIdParam(req.params.id, res)) return;
  try {
    const hard = req.query.hard === 'true';
    const auth = req as AuthRequest;
    if (hard && !auth.principal?.id && auth.userId !== 'dashboard_user') {
      res.status(403).json({ success: false, code: 'HARD_DELETE_FORBIDDEN',
        error: 'Hard delete requires account owner or authorized Main control' }); return;
    }
    // Card f3322b25 (E767, Q8): a Report live-linked to any Task is deleted
    // only by a caller with unlink standing on EVERY such Task (an
    // implementation seat never has it). Decided inside the delete's own
    // transaction; archiving stays allowed, since an archived Report stays
    // evidence.
    const linkActor = linkDoorActor(req);
    const evidenceGuard = (client: import('pg').PoolClient) => taskReportLinkService.assertDeletable(client, req.params.id, linkActor);
    const deleted = hard
      ? await reportManager.hardDelete(req.params.id, auth.principal?.id ? {
          principalId: auth.principal.id, handle: auth.userId ?? '',
          authMethod: auth.authMethod, credentialId: auth.credentialId, sessionId: auth.sessionId,
          authorization: actorFromRequest(auth),
        } : undefined, evidenceGuard)
      : ((auth.principal?.id || auth.authMethod)
          ? await reportManager.softDelete(req.params.id, auditActorFromRequest(auth), evidenceGuard)
          : await reportManager.softDelete(req.params.id, undefined, evidenceGuard));
    if (!deleted) {
      res.status(404).json({ success: false, error: 'Report not found' });
      return;
    }
    res.json({ success: true, mode: hard ? 'hard' : 'soft' });
  } catch (err) {
    if (err instanceof ForbiddenFault) { res.status(err.status).json({ success: false, code: err.code, error: err.message }); return; }
    if (sendLinkDoorRefusal(res, err)) return;
    if (sendFlatReviewContention(res, err)) return;
    const errorId = logCaughtFailure('[Reports API] Error deleting report:', err);
    res.status(500).json({
      success: false,
      error: 'The report could not be deleted',
      code: 'REPORT_DELETE_FAILED',
      errorId,
    });
  }
});

export default router;
