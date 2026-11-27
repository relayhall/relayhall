import { Router, Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { ObjectRoleError, objectRoleService } from '../services/ObjectRoleService';
import { StepUpError, stepUpChallengeBody } from '../services/StepUpService';

const router = Router();

function checkQueryKeys(req: Request, res: Response, allowed: string[]): boolean {
  for (const key of Object.keys(req.query)) {
    if (!allowed.includes(key)) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown query parameter '${key}'`, key);
      return false;
    }
    if (Array.isArray(req.query[key])) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', `Duplicate query parameter '${key}'`, key);
      return false;
    }
  }
  return true;
}

function sendObjectRoleError(res: Response, error: unknown): boolean {
  if (error instanceof StepUpError) {
    res.status(error.status).json({
      success: false,
      code: error.code,
      error: error.message,
      ...stepUpChallengeBody(error),
    });
    return true;
  }
  if (error instanceof ObjectRoleError) {
    res.status(error.status).json({
      success: false,
      code: error.code,
      error: error.message,
      ...(error.field ? { field: error.field } : {}),
      ...(error.details ? { details: error.details } : {}),
    });
    return true;
  }
  return false;
}

router.get('/shareable-targets', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['q', 'limit'])) return;
    res.json(await objectRoleService.listShareableTargets(req as AuthRequest, req.query.q, req.query.limit));
  } catch (error) {
    if (sendObjectRoleError(res, error)) return;
    const errorId = logCaughtFailure('[ObjectAccess API] list shareable targets failed:', error);
    sendApiError(res, 500, 'OBJECT_ACCESS_ERROR', 'Failed to list shareable targets', undefined, { errorId });
  }
});

router.get('/:objectType/:objectId', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json(await objectRoleService.getObjectAccess(req as AuthRequest, req.params.objectType, req.params.objectId));
  } catch (error) {
    if (sendObjectRoleError(res, error)) return;
    const errorId = logCaughtFailure('[ObjectAccess API] read object access failed:', error);
    sendApiError(res, 500, 'OBJECT_ACCESS_ERROR', 'Failed to read object access', undefined, { errorId });
  }
});

router.post('/:objectType/:objectId/preview', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json(await objectRoleService.previewChanges(req as AuthRequest, req.params.objectType, req.params.objectId, req.body));
  } catch (error) {
    if (sendObjectRoleError(res, error)) return;
    const errorId = logCaughtFailure('[ObjectAccess API] preview object access changes failed:', error);
    sendApiError(res, 500, 'OBJECT_ACCESS_ERROR', 'Failed to preview object access changes', undefined, { errorId });
  }
});

router.post('/:objectType/:objectId/grants', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json(await objectRoleService.applyBatchGrants(req as AuthRequest, req.params.objectType, req.params.objectId, req.body));
  } catch (error) {
    if (sendObjectRoleError(res, error)) return;
    const errorId = logCaughtFailure('[ObjectAccess API] apply object share grants failed:', error);
    sendApiError(res, 500, 'OBJECT_ACCESS_ERROR', 'Failed to apply object share grants', undefined, { errorId });
  }
});

router.patch('/:objectType/:objectId/grants/:grantId', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json(await objectRoleService.patchGrant(req as AuthRequest, req.params.objectType, req.params.objectId, req.params.grantId, req.body));
  } catch (error) {
    if (sendObjectRoleError(res, error)) return;
    const errorId = logCaughtFailure('[ObjectAccess API] update object share grant failed:', error);
    sendApiError(res, 500, 'OBJECT_ACCESS_ERROR', 'Failed to update object share grant', undefined, { errorId });
  }
});

router.delete('/:objectType/:objectId/grants/:grantId', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json(await objectRoleService.deleteGrant(req as AuthRequest, req.params.objectType, req.params.objectId, req.params.grantId, req.body));
  } catch (error) {
    if (sendObjectRoleError(res, error)) return;
    const errorId = logCaughtFailure('[ObjectAccess API] revoke object share grant failed:', error);
    sendApiError(res, 500, 'OBJECT_ACCESS_ERROR', 'Failed to revoke object share grant', undefined, { errorId });
  }
});

export default router;
