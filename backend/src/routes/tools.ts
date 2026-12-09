/**
 * routes/tools.ts — F9 Tool Registry Slice 1 (`e624356a`, `E1053`):
 *   - GET  /api/tools
 *   - GET  /api/tools/settings/manager-group
 *   - PUT  /api/tools/settings/manager-group
 *   - POST /api/tools/connectors/:serviceId/enable
 *   - POST /api/tools/connectors/:serviceId/disable
 *   - PUT  /api/tools/connectors/:serviceId/owner
 *   - POST/DELETE /api/tools/connectors/:serviceId/units/:unitRef/skills/:skillId
 *   - POST/DELETE /api/tools/builtins/:builtinName/skills/:skillId
 *   - GET  /api/tools/:idOrSlug
 */
import { Router, type Response } from 'express';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { auditActorFromRequest } from '../utils/auditActor';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { refuseHumanAct } from '../utils/humanActs';
import { ROOT_SCOPE } from '../utils/scopeMap';
import {
  ADMINISTRATOR_ROLES,
  isBearerCredentialKind,
  isStoredLoginSessionKind,
} from '../utils/administratorSession';
import { StepUpError, stepUpChallengeBody, stepUpService } from '../services/StepUpService';
import { toolRegistryService, ToolRegistryError } from '../services/ToolRegistryService';
import { isToolArea, type ToolArea } from '../utils/toolAreas';
import { ServiceRegistryError } from '../services/ServiceRegistry';
import { DescriptorError } from '../utils/serviceDescriptor';
import { CredentialPolicyError } from '../services/PrincipalService';
import { boardEndpointFor } from '../utils/onboardingPack';

const router = Router();

function readStepUpToken(req: AuthRequest): string {
  const fromBody = typeof (req.body as any)?.stepUpToken === 'string' ? String((req.body as any).stepUpToken).trim() : '';
  if (fromBody) return fromBody;
  const fromHdr = typeof req.headers['x-relayhall-step-up'] === 'string' ? String(req.headers['x-relayhall-step-up']).trim() : '';
  return fromHdr;
}

function isAdminSession(req: AuthRequest): boolean {
  if (req.scopes?.includes(ROOT_SCOPE)) return true;
  const role = String(req.sessionRole ?? req.principal?.role ?? '');
  return (ADMINISTRATOR_ROLES as readonly string[]).includes(role);
}

function sendToolError(res: Response, e: unknown): boolean {
  if (e instanceof ToolRegistryError) {
    sendApiError(res, e.status, e.code, e.message, undefined, Object.keys(e.extra).length ? e.extra : undefined);
    return true;
  }
  if (e instanceof ServiceRegistryError) {
    sendApiError(res, e.status, e.code, e.message, e.field);
    return true;
  }
  if (e instanceof DescriptorError) {
    sendApiError(res, 422, e.code, e.message, e.field);
    return true;
  }
  if (e instanceof CredentialPolicyError) {
    sendApiError(res, e.status, e.code, e.message);
    return true;
  }
  if (e instanceof StepUpError) {
    res.status(e.status).json({
      success: false,
      error: e.message,
      code: e.code,
      message: e.message,
      ...stepUpChallengeBody(e),
    });
    return true;
  }
  return false;
}

function checkAllowedBodyKeys(req: AuthRequest, res: Response, allowed: readonly string[]): Record<string, unknown> | null {
  const raw = req.body ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    sendApiError(res, 400, 'INVALID_BODY', 'Request body must be a JSON object');
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field(s): ${unknown.join(', ')}`);
    return null;
  }
  return obj;
}

// GET /api/tools — unified Tool Registry list (builtin_operation + visible connector_unit).
router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const allowedQuery = ['origin', 'area', 'effect', 'service', 'skill', 'enabled', 'q'];
    for (const key of Object.keys(req.query)) {
      if (!allowedQuery.includes(key)) {
        sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown query parameter '${key}'`);
        return;
      }
      if (typeof req.query[key] !== 'string') {
        sendApiError(res, 400, 'INVALID_QUERY_VALUE', `Query parameter '${key}' must be a string`);
        return;
      }
    }
    const originRaw = req.query.origin as string | undefined;
    if (originRaw !== undefined && originRaw !== 'builtin_operation' && originRaw !== 'connector_unit') {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', "origin must be 'builtin_operation' or 'connector_unit'");
      return;
    }
    const areaRaw = req.query.area as string | undefined;
    if (areaRaw !== undefined && !isToolArea(areaRaw)) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'area must be one of the 8 canonical tool areas');
      return;
    }
    const effectRaw = req.query.effect as string | undefined;
    if (effectRaw !== undefined && effectRaw !== 'read' && effectRaw !== 'change' && effectRaw !== 'session') {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', "effect must be 'read', 'change', or 'session'");
      return;
    }
    const enabledRaw = req.query.enabled as string | undefined;
    let enabled: boolean | undefined;
    if (enabledRaw !== undefined) {
      if (enabledRaw !== 'true' && enabledRaw !== 'false') {
        sendApiError(res, 400, 'INVALID_QUERY_VALUE', "enabled must be 'true' or 'false'");
        return;
      }
      enabled = enabledRaw === 'true';
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const result = await toolRegistryService.listTools(actor, {
      origin: originRaw as 'builtin_operation' | 'connector_unit' | undefined,
      area: areaRaw as ToolArea | undefined,
      effect: effectRaw as 'read' | 'change' | 'session' | undefined,
      service: req.query.service as string | undefined,
      skill: req.query.skill as string | undefined,
      enabled,
      q: req.query.q as string | undefined,
    }, pool, { includeAreaMembers: isAdminSession(req), isAdminSession: isAdminSession(req) });
    const viewerCanAddTools = isStoredLoginSessionKind(req.authMethod) && Boolean(result.viewerCanAddTools);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ success: true, ...result, viewerCanAddTools });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] list tools failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list tools', undefined, { errorId });
  }
});

// GET /api/tools/settings/manager-group — root, admin, or active local Tool Managers Group member.
router.get('/settings/manager-group', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.principal?.id) {
      sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication required');
      return;
    }
    const allowed = isAdminSession(req) || (await toolRegistryService.isToolManagerMember(pool, req.principal.id));
    if (!allowed) {
      sendApiError(res, 403, 'FORBIDDEN', 'Root, administrator, or Tool Managers Group membership required');
      return;
    }
    const settings = await toolRegistryService.getManagerGroupSettings();
    res.json({ success: true, settings });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] read manager-group failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read Tool Managers Group settings', undefined, { errorId });
  }
});

// PUT /api/tools/settings/manager-group — session-only + step-up + root/administrator.
router.put('/settings/manager-group', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = checkAllowedBodyKeys(req, res, ['managerGroupPrincipalId', 'reason', 'stepUpToken']);
    if (!body) return;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'TL4', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Configuring the Tool Managers Group requires a human login session or a tool.manager_group.set change request',
        targetId: 'tool-registry-settings',
        targetType: 'tool.manager_group.set',
        change: {
          managerGroupPrincipalId: body.managerGroupPrincipalId ?? null,
          ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}),
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Configuring the Tool Managers Group requires a stored login session');
      return;
    }
    if (!isAdminSession(req)) {
      sendApiError(res, 403, 'ADMINISTRATOR_REQUIRED', 'Root or administrator login session required');
      return;
    }
    const rawGroup = body.managerGroupPrincipalId === undefined ? null : body.managerGroupPrincipalId;
    if (rawGroup !== null && typeof rawGroup !== 'string') {
      sendApiError(res, 422, 'INVALID_MANAGER_GROUP', 'managerGroupPrincipalId must be a Group UUID or null');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'tool.manager_group.set',
        targetId: 'tool-registry-settings',
      });
      const settings = await toolRegistryService.setManagerGroupWithin(
        client,
        rawGroup as string | null,
        auditActorFromRequest(req),
        { seam: 'direct', stepUp },
      );
      await client.query('COMMIT');
      res.json({ success: true, settings });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] update manager-group failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update Tool Managers Group settings', undefined, { errorId });
  }
});

async function handleConnectorSwitch(req: AuthRequest, res: Response, enabled: boolean): Promise<void> {
  const actId = enabled ? 'TL1' : 'TL2';
  const action = enabled ? 'tool.connector.enable' : 'tool.connector.disable';
  const body = checkAllowedBodyKeys(req, res, ['reason', 'stepUpToken']);
  if (!body) return;
  if (isBearerCredentialKind(req.authMethod)) {
    refuseHumanAct(req, res, actId, {
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      error: `${enabled ? 'Enabling' : 'Disabling'} a Connector tool requires a human login session or a ${action} change request`,
      targetId: req.params.serviceId,
      targetType: action,
      change: typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {},
    });
    return;
  }
  if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
    sendApiError(res, 403, 'SESSION_ONLY', 'Toggling Connector tool dispatch requires a stored login session');
    return;
  }
  const canToggle = isAdminSession(req) || (await toolRegistryService.isToolManagerMember(pool, req.principal.id));
  if (!canToggle) {
    sendApiError(res, 403, 'TOOL_MANAGER_REQUIRED', 'Root, administrator, or Tool Managers Group membership required');
    return;
  }
  const svc = await toolRegistryService.resolveConnectorService(req.params.serviceId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const stepUp = await stepUpService.consume(client, {
      token: readStepUpToken(req),
      principalId: req.principal.id,
      action,
      targetId: svc.id.toLowerCase(),
    });
    const connector = await toolRegistryService.setConnectorEnabledWithin(
      client,
      svc.id,
      enabled,
      auditActorFromRequest(req),
      { seam: 'direct', stepUp },
    );
    await client.query('COMMIT');
    res.json({ success: true, connector });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

router.post('/connectors/:serviceId/enable', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await handleConnectorSwitch(req, res, true);
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] enable connector tool failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to enable Connector tool', undefined, { errorId });
  }
});

router.post('/connectors/:serviceId/disable', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await handleConnectorSwitch(req, res, false);
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] disable connector tool failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to disable Connector tool', undefined, { errorId });
  }
});

router.put('/connectors/:serviceId/owner', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = checkAllowedBodyKeys(req, res, ['ownerPrincipalId', 'reason', 'stepUpToken']);
    if (!body) return;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'TL3', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Changing a Connector tool owner requires a human login session or a tool.connector.owner change request',
        targetId: req.params.serviceId,
        targetType: 'tool.connector.owner',
        change: {
          ownerPrincipalId: body.ownerPrincipalId ?? null,
          ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}),
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Changing a Connector tool owner requires a stored login session');
      return;
    }
    if (!isAdminSession(req)) {
      sendApiError(res, 403, 'ADMINISTRATOR_REQUIRED', 'Root or administrator login session required');
      return;
    }
    const rawOwner = body.ownerPrincipalId === undefined ? null : body.ownerPrincipalId;
    if (rawOwner !== null && typeof rawOwner !== 'string') {
      sendApiError(res, 422, 'INVALID_TOOL_OWNER', 'ownerPrincipalId must be a principal UUID or null');
      return;
    }
    const svc = await toolRegistryService.resolveConnectorService(req.params.serviceId);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'tool.connector.owner',
        targetId: svc.id.toLowerCase(),
      });
      const connector = await toolRegistryService.setConnectorOwnerWithin(
        client,
        svc.id,
        rawOwner as string | null,
        auditActorFromRequest(req),
        { seam: 'direct', stepUp },
      );
      await client.query('COMMIT');
      res.json({ success: true, connector });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] update connector owner failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update Connector tool owner', undefined, { errorId });
  }
});

// Skill-to-Tool links (kept OFF MCP per E1053 E537 exemption)
router.post('/connectors/:serviceId/units/:unitRef/skills/:skillId', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = checkAllowedBodyKeys(req, res, ['relationNote']);
    if (!body) return;
    if (body.relationNote !== undefined && body.relationNote !== null && typeof body.relationNote !== 'string') {
      sendApiError(res, 422, 'INVALID_RELATION_NOTE', 'relationNote must be a string or null');
      return;
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const link = await toolRegistryService.linkSkillToConnectorUnit(
      actor,
      auditActorFromRequest(req),
      req.params.serviceId,
      req.params.unitRef,
      req.params.skillId,
      (body.relationNote as string | null | undefined) ?? null,
    );
    res.status(201).json({ success: true, link });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] link skill to connector unit failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to link Skill to Connector unit', undefined, { errorId });
  }
});

router.delete('/connectors/:serviceId/units/:unitRef/skills/:skillId', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    await toolRegistryService.unlinkSkillFromConnectorUnit(
      actor,
      auditActorFromRequest(req),
      req.params.serviceId,
      req.params.unitRef,
      req.params.skillId,
    );
    res.json({ success: true });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] unlink skill from connector unit failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to unlink Skill from Connector unit', undefined, { errorId });
  }
});

router.post('/builtins/:builtinName/skills/:skillId', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = checkAllowedBodyKeys(req, res, ['relationNote']);
    if (!body) return;
    if (body.relationNote !== undefined && body.relationNote !== null && typeof body.relationNote !== 'string') {
      sendApiError(res, 422, 'INVALID_RELATION_NOTE', 'relationNote must be a string or null');
      return;
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const link = await toolRegistryService.linkSkillToBuiltin(
      actor,
      auditActorFromRequest(req),
      req.params.builtinName,
      req.params.skillId,
      (body.relationNote as string | null | undefined) ?? null,
    );
    res.status(201).json({ success: true, link });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] link skill to builtin failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to link Skill to built-in tool', undefined, { errorId });
  }
});

router.delete('/builtins/:builtinName/skills/:skillId', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    await toolRegistryService.unlinkSkillFromBuiltin(
      actor,
      auditActorFromRequest(req),
      req.params.builtinName,
      req.params.skillId,
    );
    res.json({ success: true });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] unlink skill from builtin failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to unlink Skill from built-in tool', undefined, { errorId });
  }
});


// GET /api/tools/areas — canonical 8 areas + audience mode + allowedForMe.
router.get('/areas', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const areas = await toolRegistryService.listAreaAudiences(actor, isAdminSession(req));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ success: true, areas });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] list areas failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list tool areas', undefined, { errorId });
  }
});

// PUT /api/tools/areas/:area/audience — admin session + step-up only (E1131).
router.put('/areas/:area/audience', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = checkAllowedBodyKeys(req, res, ['audienceMode', 'members', 'stepUpToken']);
    if (!body) return;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'TL7', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Changing a built-in tool area audience requires a human login session with step-up verification',
        targetId: req.params.area,
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Changing a built-in tool area audience requires a stored login session');
      return;
    }
    if (!isAdminSession(req)) {
      sendApiError(res, 403, 'ADMINISTRATOR_REQUIRED', 'Root or administrator login session required');
      return;
    }
    if (!isToolArea(req.params.area)) {
      sendApiError(res, 404, 'TOOL_AREA_NOT_FOUND', 'Tool area not found');
      return;
    }
    if (body.audienceMode !== 'everyone' && body.audienceMode !== 'restricted') {
      sendApiError(res, 422, 'INVALID_AUDIENCE_MODE', "audienceMode must be 'everyone' or 'restricted'", 'audienceMode');
      return;
    }
    if (
      body.audienceMode === 'restricted'
      && (body.members === undefined || body.members === null || (Array.isArray(body.members) && body.members.length === 0))
    ) {
      sendApiError(
        res,
        400,
        'EMPTY_AREA_AUDIENCE',
        'At least one active person or Group must be included when restricting a tool area',
        'members',
      );
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'tool.area.audience',
        targetId: req.params.area,
      });
      const areaEntry = await toolRegistryService.setAreaAudienceWithin(
        client,
        req.params.area,
        body.audienceMode,
        body.members,
        auditActorFromRequest(req),
        stepUp,
      );
      await client.query('COMMIT');
      res.json({ success: true, area: areaEntry });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] update area audience failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update tool area audience', undefined, { errorId });
  }
});

// POST /api/tools/connectors — Guided "Add tool" flow (admin or Tool Managers Group, session + step-up, E1132).
router.post('/connectors', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = checkAllowedBodyKeys(req, res, [
      'slug',
      'name',
      'description',
      'kind',
      'bareUrl',
      'area',
      'deliveryMode',
      'endpointUrl',
      'ownerPrincipalId',
      'visibilityTier',
      'units',
      'issueCredential',
      'stepUpToken',
    ]);
    if (!body) return;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'TL5', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Adding a Connector tool requires a human login session with step-up verification',
        targetId: 'connector-create',
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Adding a Connector tool requires a stored login session');
      return;
    }
    const allowed = isAdminSession(req) || (await toolRegistryService.isToolManagerMember(pool, req.principal.id));
    if (!allowed) {
      sendApiError(res, 403, 'TOOL_MANAGER_REQUIRED', 'Administrator or active local Tool Managers Group membership required');
      return;
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'tool.connector.create',
        targetId: 'connector-create',
      });
      const created = await toolRegistryService.createGuidedConnectorToolWithin(
        client,
        actor,
        auditActorFromRequest(req),
        {
          slug: body.slug,
          name: body.name,
          description: body.description,
          kind: body.kind,
          bareUrl: body.bareUrl,
          area: body.area,
          deliveryMode: body.deliveryMode,
          endpointUrl: body.endpointUrl,
          ownerPrincipalId: body.ownerPrincipalId,
          visibilityTier: body.visibilityTier,
          units: body.units,
          issueCredential: body.issueCredential,
        },
        boardEndpointFor(req),
        stepUp,
      );
      await client.query('COMMIT');
      res.status(201).json({ success: true, ...created });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] guided connector create failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to register Connector tool', undefined, { errorId });
  }
});

// GET /api/tools/connectors/:serviceId/shares — owner, admin, or Tool Manager.
router.get('/connectors/:serviceId/shares', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const result = await toolRegistryService.getConnectorShares(actor, req.params.serviceId, isAdminSession(req));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ success: true, ...result });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] get connector shares failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load tool shares', undefined, { errorId });
  }
});

// PUT /api/tools/connectors/:serviceId/shares — owner, admin, or Tool Manager + stored session + step-up (E1131).
router.put('/connectors/:serviceId/shares', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = checkAllowedBodyKeys(req, res, ['audienceMode', 'shares', 'stepUpToken']);
    if (!body) return;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'TL6', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Updating installed tool sharing requires a human login session with step-up verification',
        targetId: req.params.serviceId,
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Updating installed tool sharing requires a stored login session');
      return;
    }
    const svc = await toolRegistryService.resolveConnectorService(req.params.serviceId);
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'tool.connector.share',
        targetId: svc.id.toLowerCase(),
      });
      const result = await toolRegistryService.setConnectorSharesWithin(
        client,
        actor,
        auditActorFromRequest(req),
        svc.id,
        body.audienceMode,
        body.shares,
        isAdminSession(req),
        stepUp,
      );
      await client.query('COMMIT');
      res.json({ success: true, ...result });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] update connector shares failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update tool shares', undefined, { errorId });
  }
});

// POST /api/tools/connectors/:serviceId/refresh — request Connector unit sync (?wake=3 + feed event).
router.post('/connectors/:serviceId/refresh', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const result = await toolRegistryService.refreshConnectorUnits(actor, auditActorFromRequest(req), req.params.serviceId);
    res.json({ success: true, ...result });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] refresh connector failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to refresh Connector units', undefined, { errorId });
  }
});

// GET /api/tools/:idOrSlug — detail view (404 concealed when unreadable).
router.get('/:idOrSlug', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const detail = await toolRegistryService.getTool(actor, req.params.idOrSlug, pool, { isAdminSession: isAdminSession(req) });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ success: true, ...detail });
  } catch (e) {
    if (sendToolError(res, e)) return;
    const errorId = logCaughtFailure('[Tools API] get tool failed', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load tool', undefined, { errorId });
  }
});

export default router;
