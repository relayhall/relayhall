/**
 * GET /knowledge-source-content-statistics/all and
 * GET /knowledge-source-content-statistics/:id — Unified Knowledge overview
 * statistics for All sources, RelayHall Board (E1549 Slice 2), and external
 * Second Brain sources (KV-S8).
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
 *     `mayListOwnSources(req)` (`knowledge-contents:read`) and source membership in
 *     `listQueryableSources(req)`, concealing every absent or unauthorized id
 *     behind 404 KNOWLEDGE_SOURCE_NOT_FOUND.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import {
  readAllSourcesContentStatistics,
  readKnowledgeContentStatistics,
  type KnowledgeGrowthFilterQuery,
} from '../services/KnowledgeContentStatistics';
import { mayListOwnSources, statisticsAudience } from './knowledgeStatistics';
import { callerGroupIds, knowledgeAssertionIssuer, listQueryableSources } from './knowledge';

export const knowledgeContentStatisticsRouter = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GROWTH_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GROWTH_AUTHOR_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;

function parseGrowthFilterQuery(
  query: Record<string, unknown>,
  defaultGranularityMode: 'legacy-day' | 'auto-window' = 'legacy-day',
): { ok: true; growth: KnowledgeGrowthFilterQuery } | { ok: false; message: string } {
  const rawWindow = query.windowDays;
  let windowDays: 30 | 90 | 365 = 90;
  if (rawWindow !== undefined && rawWindow !== '') {
    const num = Number(rawWindow);
    if (num !== 30 && num !== 90 && num !== 365) {
      return { ok: false, message: 'windowDays must be 30, 90, or 365' };
    }
    windowDays = num;
  }

  const rawGranularity = query.granularity;
  let granularity: 'day' | 'week' =
    defaultGranularityMode === 'auto-window' ? (windowDays === 30 ? 'day' : 'week') : 'day';
  if (rawGranularity !== undefined && rawGranularity !== '') {
    if (rawGranularity !== 'day' && rawGranularity !== 'week') {
      return { ok: false, message: 'granularity must be "day" or "week"' };
    }
    granularity = rawGranularity;
  }

  const rawComp = query.compartment;
  let compartment: string | undefined;
  if (rawComp !== undefined && rawComp !== '') {
    if (typeof rawComp !== 'string' || (rawComp !== '__unassigned__' && !UUID.test(rawComp))) {
      return { ok: false, message: 'compartment must be a valid UUID' };
    }
    compartment = rawComp === '__unassigned__' ? '__unassigned__' : rawComp.toLowerCase();
  }

  const rawProject = query.project;
  let project: string | undefined;
  if (rawProject !== undefined && rawProject !== '') {
    if (typeof rawProject !== 'string' || (rawProject !== '__unassigned__' && !UUID.test(rawProject))) {
      return { ok: false, message: 'project must be a valid UUID or __unassigned__' };
    }
    project = rawProject === '__unassigned__' ? '__unassigned__' : rawProject.toLowerCase();
  }

  const rawType = query.noteType;
  let noteType: string | undefined;
  if (rawType !== undefined && rawType !== '') {
    if (typeof rawType !== 'string' || !GROWTH_SLUG_RE.test(rawType)) {
      return { ok: false, message: 'noteType must be a valid slug' };
    }
    noteType = rawType;
  }

  const rawKind = query.kind;
  let kind: string | undefined;
  if (rawKind !== undefined && rawKind !== '') {
    if (typeof rawKind !== 'string' || !GROWTH_SLUG_RE.test(rawKind)) {
      return { ok: false, message: 'kind must be a valid slug' };
    }
    kind = rawKind;
  }

  const rawAuthor = query.author;
  let author: string | undefined;
  if (rawAuthor !== undefined && rawAuthor !== '') {
    if (typeof rawAuthor !== 'string' || !GROWTH_AUTHOR_RE.test(rawAuthor)) {
      return { ok: false, message: 'author is invalid' };
    }
    author = rawAuthor;
  }

  return {
    ok: true,
    growth: {
      granularity,
      windowDays,
      ...(compartment ? { compartment } : {}),
      ...(project ? { project } : {}),
      ...(noteType ? { noteType } : {}),
      ...(kind ? { kind } : {}),
      ...(author ? { author } : {}),
    },
  };
}

const NOT_FOUND = { code: 'KNOWLEDGE_SOURCE_NOT_FOUND', message: 'No such knowledge source' } as const;

async function addressableSourcesForAudience(req: AuthRequest, audienceKind: 'estate' | 'own') {
  return audienceKind === 'estate'
    ? await knowledgeSourceService.listKnowledgeCapableSources()
    : (mayListOwnSources(req) ? await listQueryableSources(req) : []);
}

knowledgeContentStatisticsRouter.get('/all', async (req: AuthRequest, res: Response): Promise<void> => {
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

    const parsedGrowth = parseGrowthFilterQuery((req.query ?? {}) as Record<string, unknown>, 'auto-window');
    if (!parsedGrowth.ok) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', parsedGrowth.message);
      return;
    }

    const audienceKind = decided.audience.kind === 'estate' ? 'estate' : 'own';
    const sources = await addressableSourcesForAudience(req, audienceKind);
    const groups = audienceKind === 'own' ? await callerGroupIds(req) : [];
    const envelope = await readAllSourcesContentStatistics(
      req,
      { sources, audience: audienceKind, growth: parsedGrowth.growth },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: groups },
    );

    res.json({ success: true, ...envelope });
  } catch (e) {
    const errorId = logCaughtFailure('[Knowledge content statistics] all-sources read failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read all-sources knowledge statistics', undefined, { errorId });
  }
});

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
    // Non-admins stay strictly locked to `own`. Admins/root default to `estate`,
    // and may request `?audience=own` (evaluated with full §5.2 arms) so the UI
    // can pair reader-scoped counts alongside estate totals without widening access.
    const requestedOwn = req.query?.audience === 'own';
    const audienceKind = decided.audience.kind === 'estate' && !(requestedOwn && mayListOwnSources(req))
      ? 'estate'
      : 'own';
    const addressable = UUID.test(id)
      ? await addressableSourcesForAudience(req, audienceKind)
      : [];
    const source = addressable.find((candidate) => candidate.id.toLowerCase() === id.toLowerCase());
    if (!source) {
      sendApiError(res, 404, NOT_FOUND.code, NOT_FOUND.message);
      return;
    }

    const parsedGrowth = parseGrowthFilterQuery((req.query ?? {}) as Record<string, unknown>, source.inProcess === true ? 'auto-window' : 'legacy-day');
    if (!parsedGrowth.ok) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', parsedGrowth.message);
      return;
    }

    const groups = audienceKind === 'own' ? await callerGroupIds(req) : [];
    const outcome = await readKnowledgeContentStatistics(
      req,
      { sourceId: source.id, audience: audienceKind, growth: parsedGrowth.growth },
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
