import { Router, Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { statsScopeFromOwn } from '../services/StatsAudience';
import type { LoadedPlugin, PluginLoader } from '../services/PluginLoader';
import { activePluginAccount } from '../services/PluginAccountScope';
import { isPluginV1, pluginAccountCan } from '../services/PluginHostContract';
import { pluginAccessEntriesFor } from '../services/PluginAccessEntries';
import { TELEMETRY_SESSION_STATES, telemetryProjectionService } from '../services/TelemetryProjectionService';
import { telemetryAdapterHealthService } from '../services/TelemetryAdapterHealthService';
import { usageQuotaService } from '../services/UsageQuotaService';
import { pluginHolds } from '../services/ConnectorHoldService';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { appearanceService } from '../services/AppearanceService';
import { DEFAULT_ORB_BRANDING } from '../services/AppearanceEnterprise';
import { pollReadCache } from '../middleware/pollCache';
import { pluginMetricsService } from '../services/PluginMetricsService';
import { accountWideReach, boardMetricsService } from '../services/BoardMetricsService';
import { scopesSatisfy } from '../utils/scopeMap';
import { idempotent } from '../middleware/idempotency';
import { isLoginSessionKind } from '../utils/administratorSession';
import { auditService } from '../services/AuditService';
import { auditActorFromRequest } from '../utils/auditActor';
import { StepUpError } from '../services/StepUpService';
import { verifyIssuedPluginAssertion } from '../services/PluginAssertion';
import { pool } from '../db/connection';
import { bearerLayerFor, ACCOUNT_BEARER_LAYER } from '../utils/bearerLayers';
import { createAccountTtlCache } from '../utils/accountTtlCache';
import { readIfMatchHeader } from '../utils/ifMatchHeader';
import {
  PluginNotFoundError, PluginRevisionError, availabilityUserControlled, pluginSettingsSchemaOf, pluginSettingsService,
  PLUGIN_AUDIT_RESOURCE_TYPE,
} from '../services/PluginSettingsService';
import {
  PluginSettingsError, publicSchema, resolveEffectiveSettings, settingDelivery, staleSettingKeys,
} from '../services/PluginSettingsSchema';
import {
  getUsagePreferences, saveUsagePreferences, validateUsagePreferences, type UsagePreferences,
} from '../services/PluginUsagePreferences';
const router = Router();
let loader: PluginLoader | null = null;
export function setPluginHostLoader(value: PluginLoader) { loader = value; }
/** The loader the plugin host and the plugin administration routes share. */
export function pluginHostLoader(): PluginLoader | null { return loader; }

/** The bridge's byte-identical concealment answer, used by every host route. */
export function sendPluginNotFound(res: Response): void { res.status(404).json({code:'PLUGIN_NOT_FOUND'}); }

/**
 * The If-Match revision of a PUT (card bedf50cc, design section 10): absent is
 * 400 REVISION_REQUIRED; an absent row is revision 0, so the first PUT sends
 * `If-Match: 0`.
 */
export function ifMatchRevision(req: Request): number {
  const value = readIfMatchHeader(req);
  if (!/^(0|[1-9][0-9]{0,9})$/.test(value)) {
    throw new PluginRevisionError(400, 'REVISION_REQUIRED', 'Send If-Match with the revision you last read (0 for a setting never written)');
  }
  return Number(value);
}

/** The refusals the plugin settings routes answer themselves: typed, instanceof-guarded, fixed text. */
export function sendPluginSettingsError(res: Response, err: unknown): boolean {
  if (err instanceof PluginNotFoundError) { sendPluginNotFound(res); return true; }
  if (err instanceof PluginRevisionError) {
    res.status(err.status).json({ success: false, error: 'Refused', code: err.code, message: err.message,
      ...(err.current !== undefined ? { details: { revision: err.current } } : {}) });
    return true;
  }
  if (err instanceof PluginSettingsError) {
    res.status(err.status).json({ success: false, error: 'Refused', code: err.code, message: err.message,
      ...(err.field ? { field: err.field } : {}) });
    return true;
  }
  if (err instanceof StepUpError) {
    res.status(err.status).json({ success: false, error: 'Refused', code: err.code, message: err.message,
      ...(err.challenge ? { stepUp: err.challenge } : {}) });
    return true;
  }
  return false;
}

/** The plugin's label for a person: its first sidebar label, else its name. */
function pluginLabel(plugin: LoadedPlugin): string {
  const label = plugin.manifest?.ui?.sidebar?.[0]?.label;
  return typeof label === 'string' && label.trim() ? label : plugin.name;
}

/**
 * The bridge's predicate (a v1 manifest and the installation file's view
 * grant) ANDed with availability: the plugin is visible to this Account.
 */
async function visiblePlugin(req: Request): Promise<{ plugin: LoadedPlugin; account: string } | null> {
  const plugin = loader?.getPlugin(req.params.name);
  const account = await activePluginAccount(req as AuthRequest);
  if (!plugin?.manifest || !isPluginV1(plugin.manifest) || !pluginAccountCan(plugin.config,account)) return null;
  const availability = await pluginSettingsService.availability(plugin.name, account);
  return availability.enabled ? { plugin, account: account! } : null;
}

/** The bridge's `telemetryStats` member: bounded, versioned on its own, one Account. */
const PLUGIN_TELEMETRY_STATS_WINDOW_DAYS = 7;
const PLUGIN_STATS_MAX_TEXT_LEN = 200;
const PLUGIN_STATS_MAX_COST_INT_DIGITS = 15;
const PLUGIN_STATS_MAX_COST_FRAC_DIGITS = 12;
const PLUGIN_STATS_MAX_ROWS = 1_000;
const PLUGIN_STATS_MAX_EFFORTS = 16;
const PLUGIN_STATS_MAX_REASON_CODES = 64;

/** Return non-empty string truncated to `maxLen`, or `null` when absent/blank. */
function boundedPluginText(value: unknown, maxLen: number = PLUGIN_STATS_MAX_TEXT_LEN): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

/** Return non-empty string truncated to `maxLen`, falling back when blank/absent. */
function requiredPluginText(value: unknown, fallback: string, maxLen: number = PLUGIN_STATS_MAX_TEXT_LEN): string {
  return boundedPluginText(value, maxLen) ?? fallback;
}

/** Clamp numeric telemetry counts to finite non-negative numbers. */
function nonNegativePluginCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Format/round a non-negative decimal amount string to `<= 12` fractional digits
 * and `<= 15` integer digits without scientific notation or trailing fractional zeroes,
 * matching the Usage Limits plugin `validCost` contract (`/^\d{1,15}(\.\d{1,12})?$/`).
 */
export function formatPluginCostAmount(raw: unknown): string {
  let rawStr: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return '0';
    rawStr = raw.toString();
  } else if (typeof raw === 'string') {
    rawStr = raw.trim();
    if (!rawStr) return '0';
  } else {
    return '0';
  }
  const match = /^([+-])?(?:(\d+(?:\.\d*)?)|(\.\d+))(?:[eE]([+-]?\d+))?$/.exec(rawStr);
  if (!match || match[1] === '-') return '0';
  const body = match[2] ?? match[3];
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;
  if (!Number.isFinite(exp)) return '0';
  const [rawInt = '0', rawFrac = ''] = body.split('.');
  const allDigits = rawInt + rawFrac;
  const firstNz = allDigits.search(/[1-9]/);
  if (firstNz === -1) return '0';

  const sigDigits = allDigits.slice(firstNz);
  const intDigitsCount = rawInt.length + exp - firstNz;
  if (intDigitsCount < -PLUGIN_STATS_MAX_COST_FRAC_DIGITS) return '0';
  const maxIntCeiling = '9'.repeat(PLUGIN_STATS_MAX_COST_INT_DIGITS);
  if (intDigitsCount > PLUGIN_STATS_MAX_COST_INT_DIGITS) return maxIntCeiling;

  let intPart: string;
  let fracPart: string;
  if (intDigitsCount <= 0) {
    intPart = '0';
    fracPart = '0'.repeat(-intDigitsCount) + sigDigits;
  } else if (intDigitsCount >= sigDigits.length) {
    intPart = sigDigits + '0'.repeat(intDigitsCount - sigDigits.length);
    fracPart = '';
  } else {
    intPart = sigDigits.slice(0, intDigitsCount);
    fracPart = sigDigits.slice(intDigitsCount);
  }

  const keptFrac = fracPart.slice(0, PLUGIN_STATS_MAX_COST_FRAC_DIGITS).split('');
  const intChars = intPart.split('');
  if (fracPart[PLUGIN_STATS_MAX_COST_FRAC_DIGITS] !== undefined && fracPart[PLUGIN_STATS_MAX_COST_FRAC_DIGITS] >= '5') {
    let carry = 1;
    for (let i = keptFrac.length - 1; i >= 0 && carry; i--) {
      const sum = Number(keptFrac[i]) + carry;
      keptFrac[i] = String(sum % 10);
      carry = Math.floor(sum / 10);
    }
    for (let i = intChars.length - 1; i >= 0 && carry; i--) {
      const sum = Number(intChars[i]) + carry;
      intChars[i] = String(sum % 10);
      carry = Math.floor(sum / 10);
    }
    if (carry) intChars.unshift('1');
  }

  const intOut = intChars.join('');
  if (intOut.length > PLUGIN_STATS_MAX_COST_INT_DIGITS) return maxIntCeiling;
  const fracOut = keptFrac.join('').replace(/0+$/, '');
  return fracOut ? `${intOut}.${fracOut}` : intOut;
}

/**
 * Card 38dc2510 (V-50): `telemetryStats` is a seven-day aggregate polled by
 * every open Usage Limits page and activity orb, so one Account's answer is
 * computed at most once a minute and served only to that same Account (the key
 * is the Account id alone; failures are never stored). Off under NODE_ENV=test
 * unless RELAYHALL_PLUGIN_TELEMETRY_STATS_TTL_MS sets it, so route tests that
 * write PostgreSQL between reads never see a stale answer.
 */
const PLUGIN_TELEMETRY_STATS_TTL_MS = 60_000;
function pluginTelemetryStatsTtlMs(): number {
  const raw = process.env.RELAYHALL_PLUGIN_TELEMETRY_STATS_TTL_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, PLUGIN_TELEMETRY_STATS_TTL_MS) : 0;
  }
  return process.env.NODE_ENV === 'test' ? 0 : PLUGIN_TELEMETRY_STATS_TTL_MS;
}
const pluginTelemetryStatsCache = createAccountTtlCache<Record<string, unknown>>({
  ttlMs: pluginTelemetryStatsTtlMs(), maxEntries: 1_000,
});
function cachedTelemetryStatsForPlugin(accountId: string): Promise<Record<string, unknown>> {
  return pluginTelemetryStatsCache.get(accountId, () => telemetryStatsForPlugin(accountId));
}
export async function telemetryStatsForPlugin(accountId: string): Promise<Record<string, unknown>> {
  const scope = { kind: 'account' as const, accountId };
  const now = new Date();
  // The plugin page reads ONE Account's own figures: its aggregate scope is that Account (card 529a9c61).
  const stats = await telemetryProjectionService.stats(statsScopeFromOwn(scope), scope, { windowDays: PLUGIN_TELEMETRY_STATS_WINDOW_DAYS, now });
  const rollup = await telemetryProjectionService.connectorUsageRollup(scope, {
    from: new Date(now.getTime() - PLUGIN_TELEMETRY_STATS_WINDOW_DAYS * 86_400_000), to: now, limit: 1_000,
  });
  const health = await telemetryAdapterHealthService.healthForConnectors(scope, { now });
  const rawTotals = stats.totals ?? ({} as Record<string, unknown>);
  return {
    schemaVersion: 'rh.plugin.telemetry-stats/1',
    observedAt: now.toISOString(),
    windowDays: PLUGIN_TELEMETRY_STATS_WINDOW_DAYS,
    totals: {
      ...rawTotals,
      events: nonNegativePluginCount(rawTotals.events),
      sessions: nonNegativePluginCount(rawTotals.sessions),
      requests: nonNegativePluginCount(rawTotals.requests),
      inputTokens: nonNegativePluginCount(rawTotals.inputTokens),
      outputTokens: nonNegativePluginCount(rawTotals.outputTokens),
      cachedReadTokens: nonNegativePluginCount(rawTotals.cachedReadTokens),
      reasoningTokens: nonNegativePluginCount(rawTotals.reasoningTokens),
      totalTokens: nonNegativePluginCount(rawTotals.totalTokens),
      allTokens: nonNegativePluginCount(rawTotals.allTokens),
      allTokensUnknownConvention: nonNegativePluginCount(rawTotals.allTokensUnknownConvention),
    },
    modelMix: (stats.modelMix ?? []).slice(0, PLUGIN_STATS_MAX_ROWS).map((row) => ({
      ...row,
      provider: boundedPluginText(row.provider),
      model: boundedPluginText(row.model),
      events: nonNegativePluginCount(row.events),
      allTokens: nonNegativePluginCount(row.allTokens),
    })),
    effortMix: (stats.effortMix ?? []).slice(0, PLUGIN_STATS_MAX_ROWS).map((row) => ({
      ...row,
      effort: boundedPluginText(row.effort),
      sessions: nonNegativePluginCount(row.sessions),
    })),
    cost: (stats.cost ?? []).slice(0, PLUGIN_STATS_MAX_ROWS).map((row) => ({
      currency: boundedPluginText(row.currency),
      basis: requiredPluginText(row.basis, 'unknown'),
      amount: formatPluginCostAmount(row.amount),
      events: nonNegativePluginCount(row.events),
    })),
    byConnectorProductModel: (
      Array.isArray(rollup.byConnectorProductModel)
        ? rollup.byConnectorProductModel as Array<Record<string, unknown>>
        : []
    ).slice(0, PLUGIN_STATS_MAX_ROWS).map((row) => ({
      ...row,
      connectorId: requiredPluginText(row.connectorId, 'unknown'),
      sourceProduct: requiredPluginText(row.sourceProduct, 'unknown'),
      provider: boundedPluginText(row.provider),
      model: boundedPluginText(row.model),
      efforts: (Array.isArray(row.efforts) ? row.efforts : [])
        .map((e: unknown) => boundedPluginText(e))
        .filter((e: string | null): e is string => e !== null)
        .slice(0, PLUGIN_STATS_MAX_EFFORTS),
      sessions: nonNegativePluginCount(row.sessions),
      events: nonNegativePluginCount(row.events),
      allTokens: nonNegativePluginCount(row.allTokens),
      durationMs: nonNegativePluginCount(row.durationMs),
    })),
    byAgent: rollup.byAgent,
    breakdownTruncated: Boolean(rollup.breakdownTruncated),
    adapterHealth: health.slice(0, PLUGIN_STATS_MAX_ROWS).map((h) => ({
      connectorId: requiredPluginText(h.connectorId, 'unknown'),
      status: requiredPluginText(h.status, 'unknown'),
      // Card 802d42a3 (E1216), additive: whether plan quota windows are read for
      // this Connector, so a Usage Limits page can say so beside telemetry usage.
      quotaCollection: h.quotaCollection,
      reasonCodes: [...new Set([
        ...h.adapters.map((a) => a.reasonCode),
        ...h.quotas.map((q) => q.errorCode),
      ].map((code) => boundedPluginText(code)).filter((code): code is string => code !== null))]
        .sort()
        .slice(0, PLUGIN_STATS_MAX_REASON_CODES),
    })),
  };
}

/** The bridge's `agents` member (card 6f981219, Verifier condition K-C). */
export const PLUGIN_AGENTS_SCHEMA = 'rh.plugin.agents/1';
/** The same row bound the `sessions` array has. */
const PLUGIN_AGENTS_LIMIT = 200;

/**
 * `agents`: how many of the caller Account's OWN agent sessions are in each state, counted by the Agent
 * sessions page's own default rule ("My agents", short sessions hidden; beta.228). The `sessions` array keeps
 * every session, short ones included (a contract revision would be needed to change it); a widget that shows
 * "n of your agents working" reads `agents.active`, so its number and the page's Active rows describe the same
 * set. The read is the page's own read (same scope, same window, `includeShort: false`), never a second copy
 * of the short-session rule. `capped` is true when the bound was reached, so a count may be higher.
 */
export async function pluginAgentCounts(accountId: string): Promise<Record<string, unknown>> {
  const opts = {limit:PLUGIN_AGENTS_LIMIT,includeShort:false,includeTotals:false};
  const page = await telemetryProjectionService.sessions({kind:'account',accountId},opts);
  const counts: Record<string, number> = Object.fromEntries(TELEMETRY_SESSION_STATES.map(state =>
    [state, page.sessions.filter(row => row.state === state).length]));
  let capped = false;
  if (page.sessions.length >= PLUGIN_AGENTS_LIMIT) {
    // 2087646: 200+ finished/stale sessions must not push active sessions out of `active` or set `capped: true`.
    const activePage = await telemetryProjectionService.sessions(
      {kind:'account',accountId},{...opts,activeOnly:true});
    counts.active = activePage.sessions.filter(row => row.state === 'active').length;
    capped = activePage.sessions.length >= PLUGIN_AGENTS_LIMIT;
  }
  return {schemaVersion:PLUGIN_AGENTS_SCHEMA,whose:'mine',shortSessions:'excluded',...counts,
    capped,observedAt:new Date().toISOString()};
}

// Item 25: the hottest polled read. A 5 s account/scope-safe single-flight
// cache (middleware/pollCache) answers duplicate polls from one computation.
router.get('/:name/bridge', pollReadCache('plugin-bridge', { ttlMs: 5_000 }), async (req: Request, res: Response) => {
  res.set('Cache-Control','private, no-store');
  try {
    const plugin = loader?.getPlugin(req.params.name);
    const account = await activePluginAccount(req as AuthRequest);
    if (!plugin?.manifest || !isPluginV1(plugin.manifest) || !pluginAccountCan(plugin.config,account)) {
      res.status(404).json({code:'PLUGIN_NOT_FOUND'}); return;
    }
    // Card bedf50cc (E380): availability is ANDed with the file predicate
    // above, never substituted for it. A hidden plugin answers the same 404.
    const availability = await pluginSettingsService.availability(plugin.name, account);
    if (!availability.enabled) { res.status(404).json({code:'PLUGIN_NOT_FOUND'}); return; }
    const capabilities = plugin.manifest.relayhall?.capabilities ?? [];
    const payload: Record<string,unknown> = {schemaVersion:'rh.plugin.bridge/1',observedAt:new Date().toISOString()};
    // Two UNGATED members (C7): no third capability joins the vocabulary.
    // `settings` leaves out every `deliver: backend` key and every secret.
    payload.availability = { state: availability.state, enabled: availability.enabled };
    const effective = resolveEffectiveSettings(pluginSettingsSchemaOf(plugin),
      await pluginSettingsService.layers(plugin.name, account), { includeBackend: false });
    payload.settings = { values: effective.values, sources: effective.sources };
    // ONE reach rule for every Account-wide Task aggregate this route answers (boardMetrics, holds): the route
    // itself needs only services:read, so a caller whose effective scopes lack tasks:read, or whose object
    // reach is narrower than its Account, is answered unknown, never a value.
    const authReq = req as AuthRequest;
    const accountTaskReach = scopesSatisfy(authReq.scopes, 'tasks:read')
      && accountWideReach(account!, authReq.principal?.id, authReq.delegationLinks);
    if (capabilities.includes('telemetry.sessions')) {
      // rh.plugin.bridge/1 carries an ARRAY of every session, short ones
      // included: the Sessions page's default hiding (card 0ac41d40) is a page
      // view, and changing what a plugin receives is a contract revision.
      payload.sessions = (await telemetryProjectionService.sessions(
        {kind:'account',accountId:account!},{limit:200,includeShort:true})).sessions;
      // Card 6f981219 (K-C), ADDITIVE: the per-state counts of the same Account's sessions by the Agent
      // sessions page's rule (short sessions left out), so a count a widget shows matches "My agents".
      payload.agents = await pluginAgentCounts(account!);
      const metrics = await pluginMetricsService.read(account!,plugin.config.metrics_source_product);
      payload.metricsSources = metrics;
      payload.metrics = !metrics.truncated && metrics.sources.length === 1 ? metrics.sources[0] :
        {schemaVersion:'rh.plugin.metrics/1',queue:null,throughput:null};
      // Card e220be94 (E353): an ADDITIVE field. The core's own count of the
      // caller Account's board work (queue = armed todo Tasks it owns,
      // throughput = its handbacks in the rolling hour), versioned on its own
      // and freshness-stamped; metrics and metricsSources above are unchanged.
      // It never throws: what cannot be computed is 'unknown', never 0.
      // The route itself needs only services:read, but these are Task
      // aggregates: a caller whose effective scopes lack tasks:read is
      // answered unknown (caller-reach), never a count.
      payload.boardMetrics = await boardMetricsService.read(account!, accountTaskReach);
      // Telemetry design v3 section 3.4 item 3 (E961): an ADDITIVE, bounded
      // member under the SAME capability — no third capability string (C7).
      // The Account's Stats rollups, the 7-day usage breakdown by Connector,
      // product, model and Agent (All tokens and duration), and an adapter
      // health summary, all under the Account's own telemetry narrowing.
      payload.telemetryStats = await cachedTelemetryStatsForPlugin(account!);
    }
    if (capabilities.includes('usage.quotas')) {
      payload.quotas = await usageQuotaService.read(account!);
      payload.connectors = typeof usageQuotaService.readAuthorizedConnectors === 'function'
        ? await usageQuotaService.readAuthorizedConnectors(account!)
        : [];
      payload.usagePreferences = await getUsagePreferences(plugin.name, account!);
      // Card 6f981219 (design C3, K-B), ADDITIVE under the SAME capability (no third capability, C7): every
      // plugin declaring usage.quotas now receives `holds`.
      payload.holds = await pluginHolds(account!, accountTaskReach);
    }
    try {
      payload.appearance = { orbBranding: await appearanceService.getOrbBranding() };
    } catch {
      payload.appearance = { orbBranding: { ...DEFAULT_ORB_BRANDING } };
    }
    res.json(payload);
  } catch (err) {
    const errorId = logCaughtFailure('[Plugin host] bridge failed',err);
    res.status(503).json({code:'PLUGIN_BRIDGE_UNAVAILABLE',errorId});
  }
});

/**
 * GET /plugin-host/choices — the Account's eligible plugins (design section
 * 10, the B3 repair): those the installation file lets it view, v1, state not
 * `disabled`. A switched-off `default_on` or `available` plugin is listed here
 * (and on the choice route) and nowhere else; nothing about it but its name,
 * label, state and switch is disclosed. `services:read`; the Account is
 * derived, never named.
 */
router.get('/choices', async (req: Request, res: Response) => {
  res.set('Cache-Control','private, no-store');
  try {
    const account = await activePluginAccount(req as AuthRequest);
    const eligible = (loader?.getAllPlugins() ?? []).filter(plugin =>
      plugin.manifest && isPluginV1(plugin.manifest) && pluginAccountCan(plugin.config, account));
    const reads = await pluginSettingsService.availabilityFor(eligible.map(plugin => plugin.name), account);
    const plugins = eligible.flatMap(plugin => {
      const read = reads.get(plugin.name);
      if (!read || read.state === 'disabled') return [];
      return [{ name: plugin.name, label: pluginLabel(plugin), state: read.state, enabled: read.enabled,
        userControlled: availabilityUserControlled(read.state), revision: read.choiceRevision }];
    }).sort((a, b) => a.name.localeCompare(b.name));
    res.json({ schemaVersion: 'rh.plugin.choices/1', plugins });
  } catch (err) {
    const errorId = logCaughtFailure('[Plugin host] choices failed', err);
    res.status(503).json({ code: 'PLUGIN_UNAVAILABLE', errorId });
  }
});

/**
 * The gate on the Account's own writes (design section 7): the /warrants
 * precedent (a LOGIN SESSION with a resolved principal) plus this design's
 * additions, no delegation link and activePluginAccount(req) === the
 * principal. Anything else is 403 SESSION_ONLY, audited as denied. Exported
 * for its unit test: the authentication middleware sets delegation links only
 * on a bearer, so no live fixture can present a login session carrying one.
 */
export async function ownSessionAccount(req: AuthRequest, res: Response, action: string): Promise<string | null> {
  let account: string | null = null;
  if (isLoginSessionKind(req.authMethod) && req.principal?.id && !(req.delegationLinks?.length)) {
    account = await activePluginAccount(req);
    if (account !== req.principal.id) account = null;
  }
  if (account) return account;
  await auditService.record({
    action, actor: auditActorFromRequest(req), outcome: 'denied', resourceType: PLUGIN_AUDIT_RESOURCE_TYPE, resourceId: null,
    metadata: { refusal: 'SESSION_ONLY', authMethod: req.authMethod ?? 'unknown' },
  }).catch(() => undefined);
  res.status(403).json({
    error: 'Forbidden', code: 'SESSION_ONLY',
    message: "Turning a plugin on or off and changing your own plugin settings is an act of your own signed-in session: bearer credentials and delegated callers are refused",
  });
  return null;
}

/** The Account's own plugin, for its choice route: the file predicate and a state other than `disabled`. */
async function choosablePlugin(req: Request, account: string): Promise<LoadedPlugin | null> {
  const plugin = loader?.getPlugin(req.params.name);
  if (!plugin?.manifest || !isPluginV1(plugin.manifest) || !pluginAccountCan(plugin.config, account)) return null;
  const read = await pluginSettingsService.availability(plugin.name, account);
  return read.state === 'disabled' ? null : plugin;
}

/** PUT /plugin-host/:name/choice — the Account's own on/off, `{ enabled }`. */
router.put('/:name/choice', idempotent('plugin.choice.put'), async (req: Request, res: Response) => {
  res.set('Cache-Control','private, no-store');
  try {
    const authReq = req as AuthRequest;
    const account = await ownSessionAccount(authReq, res, 'plugin.choice.set');
    if (!account) return;
    const plugin = await choosablePlugin(req, account);
    if (!plugin) { sendPluginNotFound(res); return; }
    const expected = ifMatchRevision(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.keys(body).some(key => key !== 'enabled')) {
      throw new PluginSettingsError(400, 'PLUGIN_CHOICE_INVALID', 'The only field is enabled');
    }
    const result = await pluginSettingsService.putChoice({ plugin, accountId: account, enabled: body.enabled, expected,
      actor: auditActorFromRequest(authReq) });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendPluginSettingsError(res, err)) return;
    const errorId = logCaughtFailure('[Plugin host] choice failed', err);
    res.status(503).json({ code: 'PLUGIN_UNAVAILABLE', errorId });
  }
});

/**
 * GET /plugin-host/:name/settings — the Account's own effective settings, its
 * choice and the schema for the host-rendered form. Values of `deliver:
 * backend` keys are omitted (the key, its label and its source are shown).
 */
router.get('/:name/settings', async (req: Request, res: Response) => {
  res.set('Cache-Control','private, no-store');
  try {
    const visible = await visiblePlugin(req);
    if (!visible) { sendPluginNotFound(res); return; }
    const { plugin, account } = visible;
    const schema = pluginSettingsSchemaOf(plugin);
    const [availability, layers] = await Promise.all([
      pluginSettingsService.availability(plugin.name, account), pluginSettingsService.layers(plugin.name, account)]);
    const effective = resolveEffectiveSettings(schema, layers, { includeBackend: true });
    const values = Object.fromEntries(Object.entries(effective.values).filter(([key]) =>
      settingDelivery(schema.find(entry => entry.key === key)!) !== 'backend'));
    const hasUsageQuotas = Boolean(plugin.manifest?.relayhall?.capabilities?.includes('usage.quotas'));
    const [authorizedConnectors, quotasRead, usagePreferences] = hasUsageQuotas
      ? await Promise.all([
          typeof usageQuotaService.readAuthorizedConnectors === 'function'
            ? usageQuotaService.readAuthorizedConnectors(account)
            : Promise.resolve([]),
          usageQuotaService.read(account),
          getUsagePreferences(plugin.name, account),
        ])
      : [undefined, undefined, undefined];
    res.json({
      schemaVersion: 'rh.plugin.settings/1', name: plugin.name, label: pluginLabel(plugin),
      revision: layers.account?.revision ?? 0,
      availability: { state: availability.state, enabled: availability.enabled,
        userControlled: availabilityUserControlled(availability.state), revision: availability.choiceRevision },
      schema: publicSchema(schema), values, sources: effective.sources,
      stale: staleSettingKeys(schema, 'account', layers.account?.values ?? {}),
      ...(hasUsageQuotas ? {
        authorizedConnectors,
        availableAccounts: quotasRead?.accounts ?? [],
        usagePreferences,
      } : {}),
    });
  } catch (err) {
    const errorId = logCaughtFailure('[Plugin host] settings read failed', err);
    res.status(503).json({ code: 'PLUGIN_UNAVAILABLE', errorId });
  }
});

/** PUT /plugin-host/:name/settings/account — replace the Account's own values. */
router.put('/:name/settings/account', idempotent('plugin.settings.account.put'), async (req: Request, res: Response) => {
  res.set('Cache-Control','private, no-store');
  try {
    const authReq = req as AuthRequest;
    const account = await ownSessionAccount(authReq, res, 'plugin.settings.account.set');
    if (!account) return;
    const visible = await visiblePlugin(req);
    if (!visible || visible.account !== account) { sendPluginNotFound(res); return; }
    const expected = ifMatchRevision(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const hasUsageQuotas = Boolean(visible.plugin.manifest?.relayhall?.capabilities?.includes('usage.quotas'));
    const hasValues = Object.prototype.hasOwnProperty.call(body, 'values');
    const hasPrefs = Object.prototype.hasOwnProperty.call(body, 'usagePreferences');
    if (Object.keys(body).some(key => key !== 'values' && (!hasUsageQuotas || key !== 'usagePreferences'))) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'The only field is values');
    }
    let validatedPrefs: UsagePreferences | undefined;
    if (hasPrefs) {
      validatedPrefs = validateUsagePreferences(body.usagePreferences);
    }
    let result: { name: string; revision: number; changedKeys: string[] };
    if (hasValues || !validatedPrefs) {
      result = await pluginSettingsService.putAccountValues({ plugin: visible.plugin, accountId: account,
        values: body.values ?? {}, expected, actor: auditActorFromRequest(authReq) });
    } else {
      const currentLayers = await pluginSettingsService.layers(visible.plugin.name, account);
      const currentRevision = currentLayers.account?.revision ?? 0;
      if (expected !== currentRevision) {
        throw new PluginRevisionError(412, 'REVISION_MISMATCH', 'The revision you sent is not the current one', currentRevision);
      }
      result = { name: visible.plugin.name, revision: currentRevision, changedKeys: [] };
    }
    let savedPrefs: UsagePreferences | undefined;
    if (validatedPrefs) {
      savedPrefs = await saveUsagePreferences({
        pluginName: visible.plugin.name,
        accountId: account,
        preferences: validatedPrefs,
        actor: auditActorFromRequest(authReq),
      });
    }
    res.json({ success: true, ...result, ...(savedPrefs ? { usagePreferences: savedPrefs } : {}) });
  } catch (err) {
    if (sendPluginSettingsError(res, err)) return;
    const errorId = logCaughtFailure('[Plugin host] settings write failed', err);
    res.status(503).json({ code: 'PLUGIN_UNAVAILABLE', errorId });
  }
});

export default router;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /plugin-host/:name/settings/effective — the PLUGIN BACKEND's read of one
 * Account's effective settings (card bedf50cc, design section 9, choice C8).
 *
 * It is mounted in server.ts BEFORE the protected funnel, beside the proxy,
 * and is not in routeRegistry: it authenticates by the plugin assertion in
 * `X-RelayHall-Assertion` alone and never reads `Authorization`. It verifies
 * HS256 only (algorithm pinned), issuer `relayhall`, audience = `:name`, an
 * unexpired token signed with that plugin's own key, and a `jti` this core
 * issued for that plugin, that `sub` and that capability. It then re-checks
 * that `sub` is an active Account-layer principal (a fresh read, not the
 * principal cache) and that the plugin is still available to it under the
 * PROXY's composition (N15): the Account still holds the assertion's
 * capability, ANDed with availability. Any failure answers the byte-identical
 * `404 PLUGIN_NOT_FOUND`. The answer is that Account's effective non-secret
 * values, `deliver: backend` keys included.
 */
export const PLUGIN_EFFECTIVE_SETTINGS_ROUTE_PATH = '/plugin-host/:name/settings/effective';

export async function pluginEffectiveSettingsHandler(req: Request, res: Response): Promise<void> {
  res.set('Cache-Control','private, no-store');
  try {
    const plugin = loader?.getPlugin(req.params.name);
    if (!plugin?.manifest || !isPluginV1(plugin.manifest)) { sendPluginNotFound(res); return; }
    // Only X-RelayHall-Assertion is read; Authorization never is.
    const verified = verifyIssuedPluginAssertion(plugin.config, plugin.name, req.headers['x-relayhall-assertion']);
    if (!verified || !UUID.test(verified.sub)) { sendPluginNotFound(res); return; }
    const { sub, capability } = verified;
    const principal = (await pool.query('SELECT status, kind, parent_principal_id FROM principals WHERE id = $1', [sub])).rows[0];
    if (!principal || principal.status !== 'active' || bearerLayerFor(principal.kind, principal.parent_principal_id) !== ACCOUNT_BEARER_LAYER) {
      sendPluginNotFound(res); return;
    }
    if (!pluginAccountCan(plugin.config, sub, capability, await pluginAccessEntriesFor(plugin.config, sub, capability))) { sendPluginNotFound(res); return; }
    if (!(await pluginSettingsService.availability(plugin.name, sub)).enabled) { sendPluginNotFound(res); return; }
    const effective = resolveEffectiveSettings(pluginSettingsSchemaOf(plugin),
      await pluginSettingsService.layers(plugin.name, sub), { includeBackend: true });
    res.json({ schemaVersion: 'rh.plugin.settings.effective/1', plugin: plugin.name, account: sub,
      values: effective.values, sources: effective.sources });
  } catch (err) {
    // Every verification failure answered the 404 above. An internal failure
    // (the store unreachable) is 503 with its correlation id: it can only arise
    // for a request the checks before it did not refuse.
    const errorId = logCaughtFailure('[Plugin host] effective settings read failed', err);
    res.status(503).json({ code: 'PLUGIN_SETTINGS_UNAVAILABLE', errorId });
  }
}
