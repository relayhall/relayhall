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
import { bumpPollCacheGenerations, pollReadCache } from '../middleware/pollCache';
import { filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { isFullUuid } from '../middleware/validate';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { scopesSatisfy } from '../utils/scopeMap';
import { resolveIssuerAuthority } from '../utils/credentialAuthority';
import { resolveActorRole } from '../utils/taskAutomationRole';
import type { AuditActor, AuditAuthMethod } from '../services/AuditService';
import {
  listStatsSubjects,
  parseStatsFilters,
  resolveStatsFilters,
  STATS_ESTATE_REQUIRED,
  statsAudienceFor,
  statsAudienceLabel,
  statsRefusal,
  SUBJECT_NOT_FOUND,
  type StatsRefusal,
} from '../services/StatsAudience';
import {
  modelPricingService,
  ModelPricingError,
} from '../services/ModelPricingService';
import {
  usageCostAnalyticsService,
  type UsageCostGrain,
} from '../services/UsageCostAnalyticsService';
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
  if (err instanceof ModelPricingError) {
    res.status(err.statusCode).json({
      success: false,
      code: err.code,
      error: err.message,
    });
    return;
  }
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

// ───────────────────── Model Usage, Inference Time & Historical Cost ─────────────────────

function isPricingAdmin(req: AuthRequest): boolean {
  if (req.principal?.kind === 'agent') return false;
  if (!scopesSatisfy(req.scopes, 'services:admin')) return false;
  const authority = resolveIssuerAuthority({
    scopes: req.scopes,
    role: resolveActorRole({
      handle: req.userId || '',
      principalRole: req.principal?.role ?? null,
      sessionRole: req.sessionRole ?? null,
    }),
  });
  return authority.canManage;
}

function requirePricingAdmin(req: AuthRequest, res: Response): boolean {
  if (!isPricingAdmin(req)) {
    res.status(403).json({
      success: false,
      code: 'FORBIDDEN',
      error: 'Administrator authority with services:admin is required to modify pricing rules or recalculate history.',
    });
    return false;
  }
  return true;
}

function pricingAuditActor(req: AuthRequest): AuditActor {
  const rawMethod = req.authMethod ?? 'session';
  const allowed: AuditAuthMethod[] = [
    'local_admin', 'dashboard_jwt', 'principal_api_key',
    'legacy_api_key', 'reports_read_key', 'session', 'system',
    'unknown', 'cli_session', 'gateway_obo',
  ];
  const authMethod = allowed.includes(rawMethod as AuditAuthMethod)
    ? (rawMethod as AuditAuthMethod)
    : 'session';
  return {
    principalId: req.principal?.id ?? null,
    handle: req.principal?.handle ?? req.userId ?? 'admin',
    authMethod,
    credentialId: req.credentialId ?? null,
  };
}

statsRouter.get('/usage-cost', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const scopes = await statsAudienceFor(req);
    if (!scopes) { sendNoScope(res); return; }

    const q = req.query as Record<string, unknown>;
    const parseBoolFlag = (raw: unknown, name: string): { ok: true; value: boolean } | StatsRefusal => {
      if (raw === undefined || raw === null || raw === '') return { ok: true, value: false };
      if (typeof raw !== 'string') return statsRefusal(400, 'INVALID_STATS_PARAMETER', `Invalid stats parameter: ${name} must be true or false`);
      const norm = raw.trim().toLowerCase();
      if (norm === 'true' || norm === '1') return { ok: true, value: true };
      if (norm === 'false' || norm === '0') return { ok: true, value: false };
      return statsRefusal(400, 'INVALID_STATS_PARAMETER', `Invalid stats parameter: ${name} must be true or false`);
    };
    const isUnattributedSentinel = (raw: unknown): boolean =>
      typeof raw === 'string' && raw.trim().toLowerCase() === '__unattributed__';

    const unattrAccountFlag = parseBoolFlag(q.unattributedAccount, 'unattributedAccount');
    if (!unattrAccountFlag.ok) { sendRefusal(res, unattrAccountFlag); return; }
    const unattrGroupFlag = parseBoolFlag(q.unattributedGroup, 'unattributedGroup');
    if (!unattrGroupFlag.ok) { sendRefusal(res, unattrGroupFlag); return; }
    const unattrConnectorFlag = parseBoolFlag(q.unattributedConnector, 'unattributedConnector');
    if (!unattrConnectorFlag.ok) { sendRefusal(res, unattrConnectorFlag); return; }
    const unattrProjectFlag = parseBoolFlag(q.unattributedProject, 'unattributedProject');
    if (!unattrProjectFlag.ok) { sendRefusal(res, unattrProjectFlag); return; }

    const accountSentinel = isUnattributedSentinel(q.account);
    const groupSentinel = isUnattributedSentinel(q.group);
    const connectorSentinel = isUnattributedSentinel(q.connector);
    const projectSentinel = isUnattributedSentinel(q.project);

    const unattributedAccount = unattrAccountFlag.value || accountSentinel;
    const unattributedGroup = unattrGroupFlag.value || groupSentinel;
    const unattributedConnector = unattrConnectorFlag.value || connectorSentinel;
    const unattributedProject = unattrProjectFlag.value || projectSentinel;

    const baseParsed = parseStatsFilters({
      account: accountSentinel ? undefined : q.account,
      group: groupSentinel ? undefined : q.group,
      connector: connectorSentinel ? undefined : q.connector,
      model: q.model,
      harness: q.harness,
    });
    if (!baseParsed.ok) { sendRefusal(res, baseParsed); return; }

    if (
      (unattributedAccount && baseParsed.value.accountIds.length > 0)
      || (unattributedGroup && baseParsed.value.groupIds.length > 0)
      || (unattributedConnector && baseParsed.value.connectorId !== null)
    ) {
      sendRefusal(res, statsRefusal(400, 'INVALID_STATS_PARAMETER', 'Cannot combine an explicit entity ID with its unattributed filter'));
      return;
    }

    if (scopes.statsScope.kind !== 'estate' && unattributedAccount) {
      sendRefusal(res, SUBJECT_NOT_FOUND);
      return;
    }

    const store = telemetryReadPool ?? mainPool;
    const resolvedFilters = await resolveStatsFilters(scopes.statsScope, baseParsed.value, store);
    if (!resolvedFilters.ok) { sendRefusal(res, resolvedFilters); return; }

    const projectRaw = !projectSentinel && typeof q.project === 'string' && q.project.trim()
      ? q.project.trim().toLowerCase()
      : null;
    if (projectRaw && !isFullUuid(projectRaw)) {
      sendRefusal(res, statsRefusal(400, 'INVALID_STATS_PARAMETER', 'Invalid stats parameter: project must be a UUID'));
      return;
    }
    if (unattributedProject && projectRaw !== null) {
      sendRefusal(res, statsRefusal(400, 'INVALID_STATS_PARAMETER', 'Cannot combine project UUID with unattributedProject'));
      return;
    }

    const readableChecker = scopes.statsScope.kind === 'estate'
      ? undefined
      : async (ids: string[]) => new Set(await filterAuthorizedResources(req, 'read', ids, (id) => ({ type: 'project', id })));

    if (projectRaw && readableChecker) {
      const allowed = await readableChecker([projectRaw]);
      if (!allowed.has(projectRaw)) {
        sendRefusal(res, SUBJECT_NOT_FOUND);
        return;
      }
    }

    const grainRaw = typeof q.grain === 'string' ? q.grain.trim().toLowerCase() : 'day';
    const validGrains: readonly UsageCostGrain[] = ['hour', 'day', 'week', 'month'];
    if (!validGrains.includes(grainRaw as UsageCostGrain)) {
      sendRefusal(res, statsRefusal(400, 'INVALID_STATS_PARAMETER', 'grain must be hour, day, week, or month'));
      return;
    }

    const rangeRaw = typeof q.range === 'string' && q.range.trim() ? q.range.trim() : null;
    const validRanges = ['24h', '7d', '30d', '90d', '365d', 'all'] as const;
    if (rangeRaw && !(validRanges as readonly string[]).includes(rangeRaw)) {
      sendRefusal(res, statsRefusal(400, 'INVALID_STATS_PARAMETER', 'Invalid range'));
      return;
    }

    const page = q.page !== undefined ? Number(q.page) : 1;
    const pageSize = q.pageSize !== undefined ? Number(q.pageSize) : 50;
    if (!Number.isFinite(page) || page < 1 || !Number.isFinite(pageSize) || pageSize < 1) {
      sendRefusal(res, statsRefusal(400, 'INVALID_STATS_PARAMETER', 'page and pageSize must be positive numbers'));
      return;
    }

    const fxRaw = typeof q.currencyConversion === 'string' ? q.currencyConversion.trim() : null;
    if (fxRaw && fxRaw !== 'separate' && fxRaw !== 'explicit_dated_fx') {
      sendRefusal(res, statsRefusal(400, 'INVALID_STATS_PARAMETER', 'currencyConversion must be separate or explicit_dated_fx'));
      return;
    }

    const analytics = await usageCostAnalyticsService.getUsageCostAnalytics(scopes.statsScope, {
      from: typeof q.from === 'string' ? q.from : null,
      to: typeof q.to === 'string' ? q.to : null,
      range: (rangeRaw as '24h' | '7d' | '30d' | '90d' | '365d' | 'all' | null) ?? '30d',
      grain: grainRaw as UsageCostGrain,
      timezone: typeof q.timezone === 'string' ? q.timezone : null,
      provider: typeof q.provider === 'string' && q.provider.trim() ? q.provider.trim() : null,
      api: typeof q.api === 'string' && q.api.trim() ? q.api.trim() : null,
      model: resolvedFilters.value.model,
      projectId: projectRaw,
      groupId: resolvedFilters.value.groupIds[0] ?? null,
      accountIds: resolvedFilters.value.accountIds,
      connectorId: resolvedFilters.value.connectorId,
      unattributedProject,
      unattributedGroup,
      unattributedAccount,
      unattributedConnector,
      currencyConversion: (fxRaw as 'separate' | 'explicit_dated_fx' | null) ?? null,
      targetCurrency: typeof q.targetCurrency === 'string' ? q.targetCurrency : null,
      page,
      pageSize,
      readableProjectIds: readableChecker,
    });

    res.json({
      success: true,
      ...analytics,
    });
  } catch (e) {
    await handleStatsRouteError(res, 'usage-cost stats', e);
  }
});

statsRouter.get('/pricing/catalogue', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const scopes = await statsAudienceFor(req);
    if (!scopes) { sendNoScope(res); return; }

    let visibleGroupIds: string[] | null = null;
    if (scopes.statsScope.kind !== 'estate') {
      const grpRes = await (telemetryReadPool ?? mainPool).query(
        `SELECT group_id::text AS group_id FROM group_members WHERE account_principal_id = $1::uuid`,
        [scopes.statsScope.accountId.toLowerCase()],
      );
      visibleGroupIds = grpRes.rows.map((r) => String(r.group_id));
    }

    const catalogue = await modelPricingService.listCatalogue({
      includeArchived: req.query.includeArchived === 'true',
      visibleGroupIds,
    });
    res.json({
      success: true,
      audience: statsAudienceLabel(scopes.statsScope),
      canManagePricing: isPricingAdmin(req),
      ...catalogue,
    });
  } catch (e) {
    await handleStatsRouteError(res, 'read pricing catalogue', e);
  }
});

statsRouter.get('/pricing/recalculations', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (!requirePricingAdmin(req, res)) return;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : 50;
    const offset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
    const runs = await modelPricingService.listRecalculationRuns(
      Number.isFinite(limit) ? limit : 50,
      Number.isFinite(offset) ? offset : 0,
    );
    res.json({ success: true, runs });
  } catch (e) {
    await handleStatsRouteError(res, 'list recalculation runs', e);
  }
});

statsRouter.get('/pricing/events/:eventId/history', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const scopes = await statsAudienceFor(req);
    if (!scopes) { sendNoScope(res); return; }
    const { eventId } = req.params;
    if (!isFullUuid(eventId)) {
      res.status(400).json({ success: false, code: 'INVALID_EVENT_ID', error: 'eventId must be a UUID' });
      return;
    }
    const store = telemetryReadPool ?? mainPool;
    const evRes = await store.query(
      `SELECT account_id::text AS account_id, project_id::text AS project_id
         FROM telemetry_usage_attributions
        WHERE event_id = $1::uuid
        LIMIT 1`,
      [eventId],
    );
    if (evRes.rows.length === 0) {
      res.status(404).json({ success: false, code: 'EVENT_NOT_FOUND', error: 'Usage event not found' });
      return;
    }
    if (scopes.statsScope.kind !== 'estate') {
      const evRow = evRes.rows[0];
      if (!evRow.account_id || String(evRow.account_id).toLowerCase() !== scopes.statsScope.accountId.toLowerCase()) {
        res.status(404).json({ success: false, code: 'EVENT_NOT_FOUND', error: 'Usage event not found' });
        return;
      }
      if (evRow.project_id) {
        const readable = await filterAuthorizedResources(req, 'read', [String(evRow.project_id)], (id) => ({ type: 'project', id }));
        if (readable.length === 0) {
          res.status(404).json({ success: false, code: 'EVENT_NOT_FOUND', error: 'Usage event not found' });
          return;
        }
      }
    }

    const history = await modelPricingService.getEventEstimateHistory(eventId);
    res.json({ success: true, eventId, history });
  } catch (e) {
    await handleStatsRouteError(res, 'read event estimate history', e);
  }
});

statsRouter.post('/pricing/entries', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!requirePricingAdmin(req, res)) return;
    const created = await modelPricingService.createEntryAndInitialVersion(req.body ?? {}, pricingAuditActor(req));
    bumpPollCacheGenerations(['telemetry']);
    res.status(201).json({ success: true, ...created });
  } catch (e) {
    await handleStatsRouteError(res, 'create pricing entry', e);
  }
});

statsRouter.post('/pricing/entries/:entryId/versions', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!requirePricingAdmin(req, res)) return;
    const version = await modelPricingService.addPriceVersion(
      req.params.entryId,
      req.body ?? {},
      pricingAuditActor(req),
    );
    bumpPollCacheGenerations(['telemetry']);
    res.status(201).json({ success: true, version });
  } catch (e) {
    await handleStatsRouteError(res, 'add price version', e);
  }
});

statsRouter.patch('/pricing/settings', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!requirePricingAdmin(req, res)) return;
    const settings = await modelPricingService.updateBillingSettings(req.body ?? {}, pricingAuditActor(req));
    bumpPollCacheGenerations(['telemetry']);
    res.json({ success: true, settings });
  } catch (e) {
    await handleStatsRouteError(res, 'update billing settings', e);
  }
});

statsRouter.post('/pricing/fx', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!requirePricingAdmin(req, res)) return;
    const fxRate = await modelPricingService.addFxRate(req.body ?? {}, pricingAuditActor(req));
    bumpPollCacheGenerations(['telemetry']);
    res.status(201).json({ success: true, fxRate });
  } catch (e) {
    await handleStatsRouteError(res, 'create FX rate', e);
  }
});

statsRouter.post('/pricing/preview', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!requirePricingAdmin(req, res)) return;
    const preview = await modelPricingService.previewPriceChange(req.body ?? {});
    res.json({ success: true, preview });
  } catch (e) {
    await handleStatsRouteError(res, 'preview price change', e);
  }
});

statsRouter.post('/pricing/recalculate', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!requirePricingAdmin(req, res)) return;
    const run = await modelPricingService.recalculateHistoricalEstimates(
      req.body ?? {},
      pricingAuditActor(req),
    );
    bumpPollCacheGenerations(['telemetry']);
    res.json({ success: true, run });
  } catch (e) {
    await handleStatsRouteError(res, 'recalculate historical pricing', e);
  }
});
