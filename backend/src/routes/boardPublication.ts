/**
 * routes/boardPublication.ts — Task 778bb8e5 (BOARD-ADMISSION-DESIGN-v2.md / Report 21e3ecbe).
 *
 * Pilot v2 Board-to-RelayBrain publication & current-reader release routes.
 * Inactive (`off`) by default on all existing deployments. Never advertises v1.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { knowledgeAssertionIssuer } from '../services/KnowledgeChannelContext';
import { stepUpChallengeBody, StepUpError } from '../services/StepUpService';
import {
  BoardPublicationError,
  boardPublicationService,
} from '../services/BoardPublicationService';
import type { BoardObjectKind } from '../services/BoardPublicationSigner';

export const boardPublicationRouter = Router();

function sendBoardPublicationError(res: Response, error: unknown): boolean {
  if (error instanceof StepUpError) {
    res.status(error.status).json({
      success: false,
      error: error.message,
      code: error.code,
      ...stepUpChallengeBody(error),
    });
    return true;
  }
  if (error instanceof BoardPublicationError) {
    if (error.retryAfterSeconds !== undefined) {
      res.set('Retry-After', String(error.retryAfterSeconds));
    }
    sendApiError(res, error.status, error.code, error.message);
    return true;
  }
  return false;
}

boardPublicationRouter.get('/status', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const status = await boardPublicationService.getAggregateStatus(req);
    res.json({ success: true, ...status });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to read Board publication status:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read Board publication status', undefined, { errorId });
  }
});

boardPublicationRouter.post('/contract', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deploymentId = typeof body.deploymentId === 'string'
      ? body.deploymentId
      : (typeof req.query.deploymentId === 'string' ? req.query.deploymentId : undefined);
    const contract = await boardPublicationService.issueCapabilityContract(req, {
      deploymentId,
      issuer: knowledgeAssertionIssuer(req),
    });
    res.json({ success: true, ...contract });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to read Board publication contract:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read Board publication contract', undefined, { errorId });
  }
});

boardPublicationRouter.post('/decisions/:kind/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const kind = req.params.kind;
    if (kind !== 'task' && kind !== 'report' && kind !== 'project') {
      sendApiError(res, 400, 'INVALID_OBJECT_KIND', 'kind must be task, report, or project');
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deploymentId = typeof body.deploymentId === 'string'
      ? body.deploymentId
      : (typeof req.query.deploymentId === 'string' ? req.query.deploymentId : '');
    const capabilityToken = req.headers['x-board-capability'] ?? body.capabilityToken ?? body.capability ?? req.query.capability;
    const result = await boardPublicationService.getPointDecision(req, {
      deploymentId,
      kind: kind as BoardObjectKind,
      objectId: req.params.id,
      capabilityToken,
      issuer: knowledgeAssertionIssuer(req),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to evaluate Board publication decision:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to evaluate Board publication decision', undefined, { errorId });
  }
});

boardPublicationRouter.post('/reconcile', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const capabilityToken = req.headers['x-board-capability'] ?? body.capabilityToken;
    const result = await boardPublicationService.reconcileDeployment(req, {
      deploymentId: typeof body.deploymentId === 'string' ? body.deploymentId : '',
      capabilityToken,
      afterSeq: typeof body.afterSeq === 'number' ? body.afterSeq : undefined,
      limit: typeof body.limit === 'number' ? body.limit : undefined,
      knownRefs: Array.isArray(body.knownRefs)
        ? body.knownRefs as Array<{ kind: BoardObjectKind; objectId: string }>
        : undefined,
      issuer: knowledgeAssertionIssuer(req),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to reconcile Board publication ledger:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to reconcile Board publication ledger', undefined, { errorId });
  }
});

boardPublicationRouter.post('/acks', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const capabilityToken = req.headers['x-board-capability'] ?? body.capabilityToken;
    const result = await boardPublicationService.ackDecisions(req, {
      deploymentId: typeof body.deploymentId === 'string' ? body.deploymentId : '',
      capabilityToken,
      decisionIds: Array.isArray(body.decisionIds) ? body.decisionIds.map(String) : [],
      issuer: knowledgeAssertionIssuer(req),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to acknowledge Board publication decisions:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to acknowledge Board publication decisions', undefined, { errorId });
  }
});

boardPublicationRouter.post('/broker/get', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = body.kind;
    if (kind !== 'task' && kind !== 'report' && kind !== 'project') {
      sendApiError(res, 400, 'INVALID_OBJECT_KIND', 'kind must be task, report, or project');
      return;
    }
    const outcome = await boardPublicationService.executeBrokerPointGet(req, {
      deploymentId: typeof body.deploymentId === 'string' ? body.deploymentId : '',
      kind: kind as BoardObjectKind,
      objectId: typeof body.objectId === 'string' ? body.objectId : '',
      expectedRevision: typeof body.expectedRevision === 'string' ? body.expectedRevision : undefined,
      issuer: knowledgeAssertionIssuer(req),
    });
    if (!outcome.ok) {
      res.status(outcome.refused === 'unavailable' ? 503 : 403).json({
        success: false,
        refused: outcome.refused,
      });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to release Board broker point item:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to release Board broker point item', undefined, { errorId });
  }
});

boardPublicationRouter.get('/deployments/:deploymentId/processing-items', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const result = await boardPublicationService.getProcessingItems(req, {
      deploymentId: req.params.deploymentId,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to read deployment processing items:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read deployment processing items', undefined, { errorId });
  }
});

boardPublicationRouter.put('/deployments/:deploymentId', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const config = await boardPublicationService.upsertDeployment(req, {
      deploymentId: req.params.deploymentId,
      sourceId: typeof body.sourceId === 'string' ? body.sourceId : '',
      connectorPrincipalId: typeof body.connectorPrincipalId === 'string' ? body.connectorPrincipalId : '',
      brokerServiceId: typeof body.brokerServiceId === 'string' ? body.brokerServiceId : null,
      enabled: body.enabled === true,
      approvedProjectIds: Array.isArray(body.approvedProjectIds) ? body.approvedProjectIds.map(String) : [],
      compartmentMap: body.compartmentMap && typeof body.compartmentMap === 'object' && !Array.isArray(body.compartmentMap)
        ? body.compartmentMap as Record<string, string>
        : {},
      capabilityTtlSeconds: typeof body.capabilityTtlSeconds === 'number' ? body.capabilityTtlSeconds : undefined,
      grantTtlSeconds: typeof body.grantTtlSeconds === 'number' ? body.grantTtlSeconds : undefined,
      stepUpToken: typeof body.stepUpToken === 'string' ? body.stepUpToken : undefined,
    });
    res.json({ success: true, deployment: config });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to configure Board publication deployment:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to configure Board publication deployment', undefined, { errorId });
  }
});

boardPublicationRouter.post('/deployments/:deploymentId/rollback', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const config = await boardPublicationService.rollbackDeployment(req, {
      deploymentId: req.params.deploymentId,
      stepUpToken: typeof body.stepUpToken === 'string' ? body.stepUpToken : undefined,
    });
    res.json({ success: true, deployment: config });
  } catch (err) {
    if (sendBoardPublicationError(res, err)) return;
    const errorId = logCaughtFailure('[BoardPublication] Failed to roll back Board publication deployment:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to roll back Board publication deployment', undefined, { errorId });
  }
});

export default boardPublicationRouter;
