/**
 * /stats routes (Stats & Analytics v2, card 529a9c61, owner request E1415;
 * design v0.2 §§2.3, 3, 5 and 7). Mounted through routeRegistry.ts at `/stats`,
 * with EXACT scope-map entries whose ceiling is `services:read` on every plane:
 *
 *   - GET /stats/subjects (S1): readable Accounts and Groups
 *   - GET /stats/work (S4): W1-W12 work metrics over time + tool/project tables
 *   - GET /stats/compare (S4): 2-6 subjects side-by-side (AI usage + W1-W12, estate only)
 *
 * The audience is decided by `statsAudienceFor` from the authentication, never
 * from a parameter. Group-owner tier (S7) remains fenced off.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { pollReadCache } from '../middleware/pollCache';
import { filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import {
  listStatsSubjects,
  STATS_ESTATE_REQUIRED,
  statsAudienceFor,
  statsAudienceLabel,
  statsRefusal,
  type StatsRefusal,
} from '../services/StatsAudience';
import {
  TelemetryInvalidSeriesParameterError,
  TelemetryRollupsNotReadyError,
  telemetryProjectionService,
} from '../services/TelemetryProjectionService';
import {
  parseCompareParams,
  parseWorkParams,
  resolveCompareSubjects,
  resolveWorkFilters,
  WORK_ROLLUPS_NOT_READY,
  WORK_STATS_ESTATE_BY,
  WorkInvalidParameterError,
  WorkRollupsNotReadyError,
  WorkStatsRowBoundExceededError,
  workStatsService,
} from '../services/WorkStatsService';
import { pool as mainPool, telemetryReadPool } from '../db/connection';

export const statsRouter = Router();

function sendNoScope(res: Response): void {
  res.status(403).json({
    success: false,
    code: 'TELEMETRY_READ_SCOPE_REQUIRED',
    error: 'Stats are read within the caller Account; this credential resolves to no Account.',
  });
}

function sendRefusal(res: Response, refusal: StatsRefusal): void {
  res.status(refusal.status).json({ success: false, code: refusal.code, error: refusal.error });
}

async function handleStatsRouteError(res: Response, context: string, err: unknown): Promise<void> {
  if (err instanceof WorkInvalidParameterError || err instanceof TelemetryInvalidSeriesParameterError) {
    res.status(400).json({ success: false, code: 'INVALID_STATS_PARAMETER', error: 'Invalid stats parameter' });
    return;
  }
  if (err instanceof WorkRollupsNotReadyError) {
    res.status(503).json({
      success: false,
      code: WORK_ROLLUPS_NOT_READY,
      recordedFrom: err.recordedFrom,
      frozenThrough: err.frozenThrough,
      backfilledThrough: err.backfilledThrough,
      error: 'Work metric history for ranges of 30 days or longer is unavailable until rollups are initialized by freeze or backfill',
    });
    return;
  }
  if (err instanceof TelemetryRollupsNotReadyError) {
    const state = await telemetryProjectionService.rollupState();
    res.status(503).json({
      success: false,
      code: 'TELEMETRY_ROLLUPS_NOT_READY',
      mode: state.mode,
      backfillStatus: state.backfillStatus,
      error: 'Telemetry series charts are unavailable until rollups are enabled and backfilled',
    });
    return;
  }
  if (err instanceof WorkStatsRowBoundExceededError) {
    const errorId = logCaughtFailure(`[Stats] ${context} row bound exceeded:`, err);
    res.status(500).json({
      success: false,
      code: 'SERIES_ROW_BOUND_EXCEEDED',
      error: 'Work stats exceeded its server-side bucket row bound',
      errorId,
    });
    return;
  }
  const errorId = logCaughtFailure(`[Stats] ${context} read failed:`, err);
  sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read stats', undefined, { errorId });
}

statsRouter.get('/subjects', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const scopes = await statsAudienceFor(req);
    if (!scopes) { sendNoScope(res); return; }
    const subjects = await listStatsSubjects(scopes.statsScope, telemetryReadPool ?? mainPool);
    res.json({ success: true, ...subjects });
  } catch (e) {
    await handleStatsRouteError(res, 'stats subjects', e);
  }
});

statsRouter.get('/work', pollReadCache('stats-work', { groups: ['board', 'telemetry'] }), async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const scopes = await statsAudienceFor(req);
    if (!scopes) { sendNoScope(res); return; }

    const parsed = parseWorkParams(req.query as Record<string, unknown>);
    if (!parsed.ok) { sendRefusal(res, parsed); return; }

    const { range, by, filters: filterReq } = parsed.value;
    if (scopes.statsScope.kind !== 'estate' && WORK_STATS_ESTATE_BY.includes(by)) {
      sendRefusal(res, statsRefusal(403, STATS_ESTATE_REQUIRED,
        `by=${by} is an administrator read: sign in as an administrator, or present an administrator Account's own `
        + "credential, its Main Connector's or a Connector holding services:admin."));
      return;
    }

    const store = telemetryReadPool ?? mainPool;
    const resolved = await resolveWorkFilters(scopes.statsScope, filterReq, store);
    if (!resolved.ok) { sendRefusal(res, resolved); return; }

    const data = await workStatsService.work(scopes.statsScope, {
      range,
      by,
      filters: resolved.value,
      readableProjectIds: scopes.statsScope.kind === 'estate'
        ? undefined
        : async (ids) => new Set(await filterAuthorizedResources(req, 'read', ids, (id) => ({ type: 'project', id }))),
    });

    res.json({
      success: true,
      audience: statsAudienceLabel(scopes.statsScope),
      filters: {
        accounts: [...filterReq.accountIds],
        groups: [...filterReq.groupIds],
        connector: filterReq.connectorId,
        project: filterReq.projectId,
        action: filterReq.action,
      },
      ...data,
    });
  } catch (e) {
    await handleStatsRouteError(res, 'work stats', e);
  }
});

statsRouter.get('/compare', pollReadCache('stats-compare', { groups: ['board', 'telemetry'] }), async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const scopes = await statsAudienceFor(req);
    if (!scopes) { sendNoScope(res); return; }

    const parsed = parseCompareParams(req.query as Record<string, unknown>);
    if (!parsed.ok) { sendRefusal(res, parsed); return; }

    const store = telemetryReadPool ?? mainPool;
    const resolved = await resolveCompareSubjects(scopes.statsScope, parsed.value.subjects, store);
    if (!resolved.ok) { sendRefusal(res, resolved); return; }

    const data = await workStatsService.compare(scopes.statsScope, resolved.value, { range: parsed.value.range });
    res.json({
      success: true,
      audience: statsAudienceLabel(scopes.statsScope),
      ...data,
    });
  } catch (e) {
    await handleStatsRouteError(res, 'compare stats', e);
  }
});
