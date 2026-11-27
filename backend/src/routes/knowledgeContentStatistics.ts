/**
 * GET /knowledge-source-content-statistics/:id — Second Brain content &
 * digestion statistics (KV-S8).
 *
 * Mounted through `routeRegistry.ts` at `/knowledge-source-content-statistics`
 * with an EXACT scope-map entry (`services:read`) on every plane (dashboard,
 * REST, CLI `knowledge-content-statistics`, MCP
 * `relayhall_knowledge_content_statistics_get`).
 *
 * Audience (`statisticsAudience` from `routes/knowledgeStatistics.ts`) is
 * decided solely by the server from authentication:
 *   - `estate`: root, administrator login session, or administrator bearer;
 *     addresses any source in `knowledgeSourceService.listKnowledgeCapableSources()`.
 *   - `own`: every other login session or `rh_` bearer; requires
 *     `mayListOwnSources(req)` (`knowledge-contents:read`) and `:id` in
 *     `listQueryableSources(req)`, concealing every absent or unauthorized id
 *     behind 404 KNOWLEDGE_SOURCE_NOT_FOUND.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import {
  CONTENT_STATISTICS_SCHEMA,
  readKnowledgeContentStatistics,
} from '../services/KnowledgeContentStatistics';
import { mayListOwnSources, statisticsAudience } from './knowledgeStatistics';
import { callerGroupIds, knowledgeAssertionIssuer, listQueryableSources } from './knowledge';

export const knowledgeContentStatisticsRouter = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = { code: 'KNOWLEDGE_SOURCE_NOT_FOUND', message: 'No such knowledge source' } as const;

knowledgeContentStatisticsRouter.get('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const decided = await statisticsAudience(req);
    if (!decided.ok) {
      res.status(decided.status).json({
        success: false,
        error: 'Refused',
        code: decided.code,
        message: decided.message,
      });
      return;
    }

    const id = String(req.params.id ?? '');
    const audienceKind = decided.audience.kind === 'estate' ? 'estate' : 'own';
    const addressable = UUID.test(id)
      ? (audienceKind === 'estate'
        ? await knowledgeSourceService.listKnowledgeCapableSources()
        : (mayListOwnSources(req) ? await listQueryableSources(req) : []))
      : [];
    const source = addressable.find((candidate) => candidate.id.toLowerCase() === id.toLowerCase());
    if (!source) {
      sendApiError(res, 404, NOT_FOUND.code, NOT_FOUND.message);
      return;
    }

    if (source.inProcess === true) {
      res.json({
        success: true,
        schemaVersion: CONTENT_STATISTICS_SCHEMA,
        sourceId: source.id,
        sourceName: source.name,
        audience: audienceKind,
        supported: false,
      });
      return;
    }

    const groups = audienceKind === 'own' ? await callerGroupIds(req) : [];
    const outcome = await readKnowledgeContentStatistics(
      req,
      { sourceId: source.id, audience: audienceKind },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: groups },
    );

    if (!outcome.ok) {
      if (outcome.kind === 'not_found') {
        sendApiError(res, 404, NOT_FOUND.code, NOT_FOUND.message);
        return;
      }
      if (outcome.kind === 'refused') {
        sendApiError(res, 403, 'SOURCE_REFUSED', outcome.message);
        return;
      }
      if (outcome.kind === 'protocol_error') {
        sendApiError(res, 502, 'SOURCE_PROTOCOL_ERROR', outcome.message);
        return;
      }
      sendApiError(res, 503, 'SOURCE_UNAVAILABLE', outcome.message);
      return;
    }

    res.json({ success: true, ...outcome.envelope });
  } catch (e) {
    const errorId = logCaughtFailure('[Knowledge content statistics] read failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the knowledge source content statistics', undefined, { errorId });
  }
});
