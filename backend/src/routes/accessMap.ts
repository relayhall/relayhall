import { Router, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { RequestFaultError } from '../utils/httpErrors';
import { explorerViewer, type ExplorerViewer } from '../services/AccessExplorerService';
import { accessMapService, type MapViewerContext } from '../services/AccessMapService';
import { issuerAuthority, toApiPrincipal } from './principals';

const router = Router();

function contextOf(req: AuthRequest): MapViewerContext {
  const baseViewer: ExplorerViewer = {
    ...explorerViewer(req),
    manage: issuerAuthority(req).canManage === true,
  };
  return {
    viewer: baseViewer,
    req,
    directoryRecord: toApiPrincipal,
  };
}

const FAILED_MESSAGE = 'The access map could not evaluate this read; it fails closed';

/** GET /access-map/neighbours — bounded 1-hop active-only permission map expansion. */
router.get('/neighbours', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.neighbours(contextOf(req), req.query as Record<string, unknown>);
    res.json({ success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const errorId = logCaughtFailure('[Access Map] neighbours failed:', e);
    sendApiError(res, 503, 'ACCESS_MAP_FAILED', FAILED_MESSAGE, undefined, { errorId });
  }
});

/** GET /access-map/why — live evaluator explanation clipped to visible map edges. */
router.get('/why', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.why(contextOf(req), req.query as Record<string, unknown>);
    res.json({ success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const errorId = logCaughtFailure('[Access Map] why failed:', e);
    sendApiError(res, 503, 'ACCESS_MAP_FAILED', FAILED_MESSAGE, undefined, { errorId });
  }
});

/** GET /access-map/simulate — root login session only, READ ONLY advisory-locked simulation. */
router.get('/simulate', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.simulate(contextOf(req), req.query as Record<string, unknown>);
    res.json({ success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const errorId = logCaughtFailure('[Access Map] simulate failed:', e);
    sendApiError(res, 503, 'ACCESS_MAP_FAILED', FAILED_MESSAGE, undefined, { errorId });
  }
});

export default router;
