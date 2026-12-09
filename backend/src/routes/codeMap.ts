/**
 * The CodeMap reads on REST (CodeMap design v2, sections 4.3 and 5.6; slice
 * RM-1b, owner ruling E961(b)). Mounted at `/code-map` through
 * routeRegistry.ts.
 *
 *   GET /code-map/repos/:id/status
 *   GET /code-map/repos/:id/search?q=&branch=&kind=&cursor=&limit=
 *   GET /code-map/repos/:id/nodes/:nodeId/neighborhood?branch=&hops=&cursor=&limit=
 *   GET /code-map/repos/:id/path?src=&dst=&branch=&maxHops=
 *   GET /code-map/repos/:id/file?path=&branch=
 *
 * THE CORE IS THE PROXY, never the store (section 2.1, B7): a read is
 * answered only for a repository whose map the caller reads through an
 * attachment (section 4.2, I-6: record authority and a record's own
 * project_id grant no map read; a refusal answers exactly as an unknown id,
 * 404 REPOSITORY_NOT_FOUND), and is then carried to the
 * repository's knowledge Service, whose Guardian checks the core's signed
 * assertion and asks the CodeMap extension with a short-lived scope token.
 * That Guardian channel is slice RM-5's; until it exists every read of a
 * readable record answers 503 CODEMAP_EXTENSION_NOT_ENABLED (section 2.1:
 * "/code-map/* returns 503 CODEMAP_EXTENSION_NOT_ENABLED"). Nothing is read
 * from any store here, and no query text leaves the core.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { KnowledgeRepositoryError } from '../services/KnowledgeRepositoryService';
import {
  CODEMAP_LOCATOR_BANNER,
  CODEMAP_TRUTH_BASIS,
  codeMapRelayService,
  type CodeMapAction,
} from '../services/CodeMapRelayService';
import { repositoryActorOf } from './knowledgeRepositories';

export const codeMapRouter = Router();

export { CODEMAP_LOCATOR_BANNER, CODEMAP_TRUTH_BASIS };

/** The five reads of section 5.6, each a path under `/repos/:id`. */
export const CODEMAP_READ_ROUTES = [
  '/repos/:id/status',
  '/repos/:id/search',
  '/repos/:id/nodes/:nodeId/neighborhood',
  '/repos/:id/path',
  '/repos/:id/file',
] as const;

function makeCodeMapHandler(action: CodeMapAction) {
  return async (req: AuthRequest, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const actor = repositoryActorOf(req);
      if (!actor) {
        res.status(403).json({ success: false, error: 'Refused', code: 'PRINCIPAL_REQUIRED', message: 'This route needs a principal acting for an active Account' });
        return;
      }
      const data = await codeMapRelayService.read(
        req,
        actor,
        req.params.id,
        action,
        (req.query ?? {}) as Record<string, unknown>,
        { nodeId: req.params.nodeId },
      );
      res.status(200).json({ success: true, ...data });
    } catch (e) {
      if (e instanceof KnowledgeRepositoryError) {
        const body: Record<string, unknown> = { success: false, error: e.status === 503 ? 'Unavailable' : 'Refused', code: e.code, message: e.message };
        if (e.code === 'CODEMAP_EXTENSION_NOT_ENABLED') {
          body.truth_basis = CODEMAP_TRUTH_BASIS;
        }
        res.status(e.status).json(body);
        return;
      }
      const errorId = logCaughtFailure('[CodeMap] read failed:', e);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to process the CodeMap request', undefined, { errorId });
    }
  };
}

codeMapRouter.get('/repos/:id/status', makeCodeMapHandler('status'));
codeMapRouter.get('/repos/:id/search', makeCodeMapHandler('search'));
codeMapRouter.get('/repos/:id/nodes/:nodeId/neighborhood', makeCodeMapHandler('neighborhood'));
codeMapRouter.get('/repos/:id/path', makeCodeMapHandler('path'));
codeMapRouter.get('/repos/:id/file', makeCodeMapHandler('file'));

export default codeMapRouter;
