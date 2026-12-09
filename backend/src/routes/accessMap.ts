import { Router, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { identifyCaughtFailure } from '../utils/failureClassification';
import { RequestFaultError } from '../utils/httpErrors';
import { explorerViewer, type ExplorerViewer } from '../services/AccessExplorerService';
import {
  accessMapService,
  ACCESS_MAP_TIMEOUT_CODE,
  ACCESS_MAP_TIMEOUT_MESSAGE,
  type MapViewerContext,
} from '../services/AccessMapService';
import { issuerAuthority, toApiPrincipal } from './principals';
import { computeAccessMapEtag, etagMatchesIfNoneMatch } from '../services/AccessMapCache';

function sendAdmittedWithEtag(req: AuthRequest, res: Response, body: Record<string, unknown>): void {
  const etag = computeAccessMapEtag(body);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');
  if (etagMatchesIfNoneMatch(req.headers['if-none-match'], etag)) {
    res.status(304).end();
    return;
  }
  res.json(body);
}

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

/**
 * E1233: a PostgreSQL statement timeout (SQLSTATE 57014, classified DB_STATEMENT_TIMEOUT) is a
 * timeout, 504 ACCESS_MAP_TIMEOUT, not an evaluation failure; everything else still fails closed
 * with 503 ACCESS_MAP_FAILED. Both carry the errorId of the secret-safe log line. Only the
 * classification and the opaque id reach this sender, never the caught value.
 */
function sendAccessMapFailure(res: Response, statementTimeout: boolean, errorId: string): void {
  if (statementTimeout) {
    sendApiError(res, 504, ACCESS_MAP_TIMEOUT_CODE, ACCESS_MAP_TIMEOUT_MESSAGE, undefined, { errorId });
    return;
  }
  sendApiError(res, 503, 'ACCESS_MAP_FAILED', FAILED_MESSAGE, undefined, { errorId });
}

/** GET /access-map/categories — SQL-admitted per-category counts for one node. */
router.get('/categories', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.categories(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] categories failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/neighbours — bounded 1-hop active-only permission map expansion. */
router.get('/neighbours', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.neighbours(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] neighbours failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/search — seed search by friendly name; every result passes map admission. */
router.get('/search', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.search(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] search failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/why — live evaluator explanation clipped to visible map edges. */
router.get('/why', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.why(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] why failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/path — bounded complete-or-nothing path between two admitted elements (AM2-6, §A.2). */
router.get('/path', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.path(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] path failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/person-card — read-only person card sharing only viewer-common Groups (AM2-4, §5 / E1266). */
router.get('/person-card', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.personCard(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] person-card failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/simulate — root login session only, READ ONLY advisory-locked simulation. */
router.get('/simulate', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.simulate(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] simulate failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/simulate/summary — generalized simulation summary across all 5 change kinds (AM2-7). */
router.get('/simulate/summary', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.simulateSummary(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] simulate summary failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/simulate/items — login-session-only paged simulation items after hiding (AM2-7, E1300). */
router.get('/simulate/items', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.simulateItems(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] simulate items failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

/** GET /access-map/requirements — AM2-9 "What would it take for P to <action> X?" */
router.get('/requirements', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await accessMapService.requirements(contextOf(req), req.query as Record<string, unknown>);
    sendAdmittedWithEtag(req, res, { success: true, ...result });
  } catch (e) {
    if (e instanceof RequestFaultError) {
      sendApiError(res, e.status, e.code, e.message);
      return;
    }
    const failure = identifyCaughtFailure(e);
    const errorId = logCaughtFailure('[Access Map] requirements failed:', e);
    sendAccessMapFailure(res, failure.code === 'DB_STATEMENT_TIMEOUT', errorId);
  }
});

export default router;
