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
import { pool } from '../db/connection';
import { KnowledgeRepositoryError, knowledgeRepositoryService } from '../services/KnowledgeRepositoryService';
import { repositoryActorOf } from './knowledgeRepositories';

export const codeMapRouter = Router();

/** Section 5.6: every CodeMap answer carries the locator contract. */
export const CODEMAP_TRUTH_BASIS = 'codemap_locator_only';
export const CODEMAP_LOCATOR_BANNER = 'CodeMap is a structural locator, not source truth; read the exact source file/lines before citing behavior. '
  + 'Files with zero extracted symbols are absent from graph nodes.';

/** The five reads of section 5.6, each a path under `/repos/:id`. */
export const CODEMAP_READ_ROUTES = [
  '/repos/:id/status',
  '/repos/:id/search',
  '/repos/:id/nodes/:nodeId/neighborhood',
  '/repos/:id/path',
  '/repos/:id/file',
] as const;

async function codeMapRead(req: AuthRequest, res: Response): Promise<void> {
  res.set('Cache-Control', 'private, no-store');
  try {
    const actor = repositoryActorOf(req);
    if (!actor) {
      res.status(403).json({ success: false, error: 'Refused', code: 'PRINCIPAL_REQUIRED', message: 'This route needs a principal acting for an active Account' });
      return;
    }
    // The record family's concealment first, then map readership (section 4.2,
    // I-6): record authority alone reads no map; either refusal is an unknown id.
    await knowledgeRepositoryService.mapReadable(pool, actor, req.params.id);
    res.status(503).json({
      success: false, error: 'Unavailable', code: 'CODEMAP_EXTENSION_NOT_ENABLED',
      message: 'The CodeMap extension is not enabled for this repository\'s knowledge Service',
      truth_basis: CODEMAP_TRUTH_BASIS,
    });
  } catch (e) {
    if (e instanceof KnowledgeRepositoryError) {
      res.status(e.status).json({ success: false, error: 'Refused', code: e.code, message: e.message });
      return;
    }
    const errorId = logCaughtFailure('[CodeMap] read failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to process the CodeMap request', undefined, { errorId });
  }
}

codeMapRouter.get('/repos/:id/status', codeMapRead);
codeMapRouter.get('/repos/:id/search', codeMapRead);
codeMapRouter.get('/repos/:id/nodes/:nodeId/neighborhood', codeMapRead);
codeMapRouter.get('/repos/:id/path', codeMapRead);
codeMapRouter.get('/repos/:id/file', codeMapRead);

export default codeMapRouter;
