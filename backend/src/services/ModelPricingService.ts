/**
 * ModelPricingService — administrator-managed model price catalogue, immutable
 * effective-dated price versions, organization billing timezone settings,
 * dated FX conversions, dry-run change previews, and audited recalculation runs
 * (card de79d9cd, subtasks 2087766–2087770).
 *
 * Financial arithmetic uses exact scaled BigInt decimals (`10^8` storage scale,
 * `NUMERIC(18, 8)` in PostgreSQL) rather than IEEE-754 floating-point numbers so
 * split-month totals and historical snapshots stay deterministic and audit-grade.
 */
import { Pool } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';

const RATE_SCALE = 100_000_000n; // 10^8 fractional units
const INTERMEDIATE_SCALE = 1_000_000_000_000n; // 10^12 before rounding to 10^8
const FACTOR_TO_RATE = INTERMEDIATE_SCALE / RATE_SCALE; // 10^4

export type PriceScopeKind = 'reference' | 'organization' | 'group';
export type FxConversionMode = 'separate' | 'explicit_dated_fx';
export type PricingStatus = 'priced' | 'missing_rate' | 'missing_usage' | 'unapplicable_unit';

export interface PriceTierRule {
  label?: string;
  minInputTokens?: number | null;
  maxInputTokens?: number | null;
  discountPercent?: number | null;
  rateMultiplier?: number | null;
}

export interface OrganizationBillingSettings {
  organizationKey: string;
  billingTimezone: string;
  defaultCurrency: string;
  fxConversionMode: FxConversionMode;
  updatedByPrincipalId: string | null;
  updatedAt: string;
}

export interface ModelPriceVersionRecord {
  id: string;
  entryId: string;
  versionNumber: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  recordedAt: string;
  recordedByPrincipalId: string | null;
  recordedByHandle: string | null;
  currency: string;
  perUnitTokens: number;
  inputRate: string;
  cachedReadRate: string | null;
  cachedWriteRate: string | null;
  outputRate: string;
  reasoningRate: string | null;
  toolRate: string | null;
  cachedReadsIncludedInInput: boolean;
  fixedPerCallRate: string;
  perSecondRate: string;
  discountPercent: string;
  tierRules: PriceTierRule[];
  notes: string;
  supersedesVersionId: string | null;
  isArchived: boolean;
}

export interface ModelPriceEntryRecord {
  id: string;
  scopeKind: PriceScopeKind;
  scopeId: string;
  provider: string;
  api: string;
  modelPattern: string;
  modelVersion: string;
  isCustomOrLocal: boolean;
  displayName: string;
  provenanceSource: string | null;
  provenanceUrl: string | null;
  sourceDate: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  versions: ModelPriceVersionRecord[];
}

export interface ModelFxRateRecord {
  id: string;
  fromCurrency: string;
  toCurrency: string;
  rate: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  source: string;
  recordedByPrincipalId: string | null;
  recordedAt: string;
}

export interface RecalculationRunRecord {
  id: string;
  requestedByPrincipalId: string | null;
  requestedByHandle: string;
  reason: string;
  scopeFilter: Record<string, unknown>;
  eventsEvaluated: number;
  eventsRepriced: number;
  eventsUnpriced: number;
  createdAt: string;
}

export interface UsageAttributionForPricing {
  eventId: string;
  occurredAt: Date;
  groupId: string | null;
  provider: string | null;
  api: string | null;
  modelResolved: string | null;
  modelVersion: string | null;
  calls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  reasoningTokens: number | null;
  toolTokens: number | null;
  durationMs: number | null;
  usagePresent: boolean;
  durationPresent: boolean;
}

export interface CalculatedEventEstimate {
  pricingStatus: PricingStatus;
  priceVersionId: string | null;
  priceEntryId: string | null;
  currency: string | null;
  baseAmount: string | null;
  discountAmount: string | null;
  estimatedAmount: string | null;
  appliedInputs: Record<string, unknown>;
}

export interface CreatePriceEntryInput {
  scopeKind: PriceScopeKind;
  scopeId?: string | null;
  provider: string;
  api?: string | null;
  modelPattern: string;
  modelVersion?: string | null;
  isCustomOrLocal?: boolean;
  displayName?: string | null;
  provenanceSource?: string | null;
  provenanceUrl?: string | null;
  sourceDate?: string | null;
  initialVersion: CreatePriceVersionInput;
}

export interface CreatePriceVersionInput {
  effectiveFrom: string;
  effectiveTo?: string | null;
  currency: string;
  perUnitTokens?: number;
  inputRate: string | number;
  cachedReadRate?: string | number | null;
  cachedWriteRate?: string | number | null;
  outputRate: string | number;
  reasoningRate?: string | number | null;
  toolRate?: string | number | null;
  cachedReadsIncludedInInput?: boolean;
  fixedPerCallRate?: string | number | null;
  perSecondRate?: string | number | null;
  discountPercent?: string | number | null;
  tierRules?: PriceTierRule[];
  notes?: string | null;
  closePriorOpenVersion?: boolean;
}

export interface PreviewPriceChangeInput {
  entryId?: string | null;
  scopeKind?: PriceScopeKind;
  scopeId?: string | null;
  provider?: string | null;
  api?: string | null;
  modelPattern?: string | null;
  modelVersion?: string | null;
  version: CreatePriceVersionInput;
  from?: string | null;
  to?: string | null;
}

export interface RecalculateInput {
  reason: string;
  from?: string | null;
  to?: string | null;
  provider?: string | null;
  api?: string | null;
  model?: string | null;
  projectId?: string | null;
  accountId?: string | null;
  onlyMissingOrVersion?: boolean;
}

export class ModelPricingError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ModelPricingError';
  }
}

interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseDecimalToScaled(raw: string | number | null | undefined, scale: bigint = RATE_SCALE): bigint {
  if (raw === null || raw === undefined) return 0n;
  const text = typeof raw === 'number' ? raw.toString() : String(raw).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) {
    throw new ModelPricingError(400, 'INVALID_DECIMAL', `Invalid decimal value: ${text}`);
  }
  const neg = text.startsWith('-');
  const unsigned = neg ? text.slice(1) : text;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const digits = scale === RATE_SCALE ? 8 : 12;
  const padded = (fracPart + '0'.repeat(digits + 1)).slice(0, digits + 1);
  const mainFrac = padded.slice(0, digits);
  const roundDigit = Number(padded.slice(digits, digits + 1));
  let value = BigInt(intPart) * scale + BigInt(mainFrac || '0');
  if (roundDigit >= 5) value += 1n;
  return neg ? -value : value;
}

export function formatScaledDecimal(value: bigint, decimals = 8): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

export function addDecimalStrings(a: string, b: string): string {
  return formatScaledDecimal(parseDecimalToScaled(a) + parseDecimalToScaled(b), 8);
}

export function subtractDecimalStrings(a: string, b: string): string {
  return formatScaledDecimal(parseDecimalToScaled(a) - parseDecimalToScaled(b), 8);
}

function roundIntermediateToRate(intermediate: bigint): bigint {
  const half = FACTOR_TO_RATE / 2n;
  if (intermediate >= 0n) {
    return (intermediate + half) / FACTOR_TO_RATE;
  }
  return -((-intermediate + half) / FACTOR_TO_RATE);
}

function assertValidTimezone(tz: string): string {
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 80) {
    throw new ModelPricingError(400, 'INVALID_TIMEZONE', 'Billing timezone must be a valid IANA timezone name');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
  } catch {
    throw new ModelPricingError(400, 'INVALID_TIMEZONE', `Unknown IANA billing timezone: ${trimmed}`);
  }
  return trimmed;
}

function parseIsoTimestamp(raw: unknown, field: string): Date {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ModelPricingError(400, 'INVALID_TIMESTAMP', `${field} must be an ISO-8601 timestamp`);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ModelPricingError(400, 'INVALID_TIMESTAMP', `${field} is not a valid timestamp`);
  }
  return parsed;
}

function parseNonNegativeRate(raw: string | number | null | undefined, field: string): string {
  if (raw === null || raw === undefined || raw === '') {
    throw new ModelPricingError(400, 'INVALID_RATE', `${field} is required`);
  }
  const scaled = parseDecimalToScaled(raw);
  if (scaled < 0n) {
    throw new ModelPricingError(400, 'INVALID_RATE', `${field} must be non-negative`);
  }
  return formatScaledDecimal(scaled, 8);
}

function parseOptionalNonNegativeRate(raw: string | number | null | undefined, field: string): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const scaled = parseDecimalToScaled(raw);
  if (scaled < 0n) {
    throw new ModelPricingError(400, 'INVALID_RATE', `${field} must be non-negative`);
  }
  return formatScaledDecimal(scaled, 8);
}

function normalizeTierRules(raw: unknown): PriceTierRule[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ModelPricingError(400, 'INVALID_TIER_RULES', 'tierRules must be an array');
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new ModelPricingError(400, 'INVALID_TIER_RULES', `tierRules[${idx}] must be an object`);
    }
    const r = item as Record<string, unknown>;
    const minInputTokens = r.minInputTokens === undefined || r.minInputTokens === null
      ? null
      : Number(r.minInputTokens);
    const maxInputTokens = r.maxInputTokens === undefined || r.maxInputTokens === null
      ? null
      : Number(r.maxInputTokens);
    const discountPercent = r.discountPercent === undefined || r.discountPercent === null
      ? null
      : Number(r.discountPercent);
    const rateMultiplier = r.rateMultiplier === undefined || r.rateMultiplier === null
      ? null
      : Number(r.rateMultiplier);

    if (minInputTokens !== null && (!Number.isFinite(minInputTokens) || minInputTokens < 0)) {
      throw new ModelPricingError(400, 'INVALID_TIER_RULES', `tierRules[${idx}].minInputTokens must be >= 0`);
    }
    if (maxInputTokens !== null && (!Number.isFinite(maxInputTokens) || maxInputTokens < 0)) {
      throw new ModelPricingError(400, 'INVALID_TIER_RULES', `tierRules[${idx}].maxInputTokens must be >= 0`);
    }
    if (discountPercent !== null && (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100)) {
      throw new ModelPricingError(400, 'INVALID_TIER_RULES', `tierRules[${idx}].discountPercent must be 0..100`);
    }
    if (rateMultiplier !== null && (!Number.isFinite(rateMultiplier) || rateMultiplier < 0 || rateMultiplier > 10)) {
      throw new ModelPricingError(400, 'INVALID_TIER_RULES', `tierRules[${idx}].rateMultiplier must be 0..10`);
    }
    return {
      ...(typeof r.label === 'string' && r.label.trim() ? { label: r.label.trim().slice(0, 80) } : {}),
      minInputTokens,
      maxInputTokens,
      discountPercent,
      rateMultiplier,
    };
  });
}

function mapVersionRow(row: Record<string, unknown>): ModelPriceVersionRecord {
  return {
    id: String(row.id),
    entryId: String(row.entry_id),
    versionNumber: Number(row.version_number),
    effectiveFrom: new Date(String(row.effective_from)).toISOString(),
    effectiveTo: row.effective_to ? new Date(String(row.effective_to)).toISOString() : null,
    recordedAt: new Date(String(row.recorded_at)).toISOString(),
    recordedByPrincipalId: row.recorded_by_principal_id ? String(row.recorded_by_principal_id) : null,
    recordedByHandle: row.recorded_by_handle ? String(row.recorded_by_handle) : null,
    currency: String(row.currency),
    perUnitTokens: Number(row.per_unit_tokens),
    inputRate: formatScaledDecimal(parseDecimalToScaled(row.input_rate as string), 8),
    cachedReadRate: row.cached_read_rate !== null && row.cached_read_rate !== undefined
      ? formatScaledDecimal(parseDecimalToScaled(row.cached_read_rate as string), 8)
      : null,
    cachedWriteRate: row.cached_write_rate !== null && row.cached_write_rate !== undefined
      ? formatScaledDecimal(parseDecimalToScaled(row.cached_write_rate as string), 8)
      : null,
    outputRate: formatScaledDecimal(parseDecimalToScaled(row.output_rate as string), 8),
    reasoningRate: row.reasoning_rate !== null && row.reasoning_rate !== undefined
      ? formatScaledDecimal(parseDecimalToScaled(row.reasoning_rate as string), 8)
      : null,
    toolRate: row.tool_rate !== null && row.tool_rate !== undefined
      ? formatScaledDecimal(parseDecimalToScaled(row.tool_rate as string), 8)
      : null,
    cachedReadsIncludedInInput: Boolean(row.cached_reads_included_in_input),
    fixedPerCallRate: formatScaledDecimal(parseDecimalToScaled((row.fixed_per_call_rate as string) ?? '0'), 8),
    perSecondRate: formatScaledDecimal(parseDecimalToScaled((row.per_second_rate as string) ?? '0'), 8),
    discountPercent: formatScaledDecimal(parseDecimalToScaled((row.discount_percent as string) ?? '0'), 8).replace(/0000$/, ''),
    tierRules: Array.isArray(row.tier_rules) ? (row.tier_rules as PriceTierRule[]) : [],
    notes: String(row.notes ?? ''),
    supersedesVersionId: row.supersedes_version_id ? String(row.supersedes_version_id) : null,
    isArchived: Boolean(row.is_archived),
  };
}

function mapEntryRow(row: Record<string, unknown>, versions: ModelPriceVersionRecord[] = []): ModelPriceEntryRecord {
  return {
    id: String(row.id),
    scopeKind: row.scope_kind as PriceScopeKind,
    scopeId: String(row.scope_id),
    provider: String(row.provider),
    api: String(row.api),
    modelPattern: String(row.model_pattern),
    modelVersion: String(row.model_version ?? ''),
    isCustomOrLocal: Boolean(row.is_custom_or_local),
    displayName: String(row.display_name ?? ''),
    provenanceSource: row.provenance_source ? String(row.provenance_source) : null,
    provenanceUrl: row.provenance_url ? String(row.provenance_url) : null,
    sourceDate: row.source_date ? String(row.source_date).slice(0, 10) : null,
    createdByPrincipalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    versions,
  };
}

function sanitizeProvenanceUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new ModelPricingError(400, 'INVALID_PROVENANCE_URL', 'Provenance URL must start with http:// or https://');
  }
  return trimmed.slice(0, 500);
}

/**
 * Pure price calculation for one attribution snapshot and one resolved price version.
 * Distinguishes unpriced (`missing_rate`, `missing_usage`) from genuinely `$0.00000000` priced usage.
 */
export function evaluateAttributionPrice(
  attribution: UsageAttributionForPricing,
  version: ModelPriceVersionRecord | null,
  billingTimezone = 'UTC',
): CalculatedEventEstimate {
  if (!version) {
    return {
      pricingStatus: 'missing_rate',
      priceVersionId: null,
      priceEntryId: null,
      currency: null,
      baseAmount: null,
      discountAmount: null,
      estimatedAmount: null,
      appliedInputs: {
        provider: attribution.provider,
        api: attribution.api,
        modelResolved: attribution.modelResolved,
        modelVersion: attribution.modelVersion,
        eventOccurredAt: attribution.occurredAt.toISOString(),
        billingTimezone,
        reason: 'no_matching_active_rate_version',
      },
    };
  }

  const fixedRateScaled = parseDecimalToScaled(version.fixedPerCallRate, INTERMEDIATE_SCALE);
  const perSecondRateScaled = parseDecimalToScaled(version.perSecondRate, INTERMEDIATE_SCALE);

  const hasTokenRates =
    parseDecimalToScaled(version.inputRate) > 0n
    || parseDecimalToScaled(version.outputRate) > 0n
    || parseDecimalToScaled(version.cachedReadRate) > 0n
    || parseDecimalToScaled(version.cachedWriteRate) > 0n
    || parseDecimalToScaled(version.reasoningRate) > 0n
    || parseDecimalToScaled(version.toolRate) > 0n;

  if (
    !attribution.usagePresent
    && fixedRateScaled === 0n
    && (perSecondRateScaled === 0n || !attribution.durationPresent)
  ) {
    return {
      pricingStatus: 'missing_usage',
      priceVersionId: version.id,
      priceEntryId: version.entryId,
      currency: null,
      baseAmount: null,
      discountAmount: null,
      estimatedAmount: null,
      appliedInputs: {
        priceVersionId: version.id,
        provider: attribution.provider,
        api: attribution.api,
        modelResolved: attribution.modelResolved,
        eventOccurredAt: attribution.occurredAt.toISOString(),
        billingTimezone,
        reason: hasTokenRates ? 'missing_token_usage' : 'missing_duration_usage',
      },
    };
  }

  const rawInput = BigInt(attribution.inputTokens ?? 0);
  const cachedRead = BigInt(attribution.cachedReadTokens ?? 0);
  const cachedWrite = BigInt(attribution.cachedWriteTokens ?? 0);
  const output = BigInt(attribution.outputTokens ?? 0);
  const reasoning = BigInt(attribution.reasoningTokens ?? 0);
  const tool = BigInt(attribution.toolTokens ?? 0);
  const perUnit = BigInt(version.perUnitTokens);

  const standardInput = version.cachedReadsIncludedInInput
    ? (rawInput > cachedRead ? rawInput - cachedRead : 0n)
    : rawInput;

  // Token costs computed in 10^12 intermediate units
  const inputRate = parseDecimalToScaled(version.inputRate, INTERMEDIATE_SCALE);
  const cachedReadRate = parseDecimalToScaled(version.cachedReadRate ?? version.inputRate, INTERMEDIATE_SCALE);
  const cachedWriteRate = parseDecimalToScaled(version.cachedWriteRate ?? version.inputRate, INTERMEDIATE_SCALE);
  const outputRate = parseDecimalToScaled(version.outputRate, INTERMEDIATE_SCALE);
  const reasoningRate = parseDecimalToScaled(version.reasoningRate ?? version.outputRate, INTERMEDIATE_SCALE);
  const toolRate = parseDecimalToScaled(version.toolRate ?? '0', INTERMEDIATE_SCALE);

  const tokenNumerator =
    standardInput * inputRate
    + cachedRead * cachedReadRate
    + cachedWrite * cachedWriteRate
    + output * outputRate
    + reasoning * reasoningRate
    + tool * toolRate;
  const tokenCostInter = tokenNumerator / perUnit;

  const fixedCostInter = BigInt(attribution.calls) * fixedRateScaled;
  const durationMsBig = BigInt(attribution.durationMs ?? 0);
  const timeCostInter = attribution.durationPresent
    ? (durationMsBig * perSecondRateScaled) / 1000n
    : 0n;

  const baseInter = tokenCostInter + fixedCostInter + timeCostInter;
  const baseScaled = roundIntermediateToRate(baseInter);

  // Separate tier / discount adjustment from contract base rates
  let matchedTier: PriceTierRule | null = null;
  const totalInputForTier = Number(rawInput);
  for (const rule of version.tierRules) {
    const minOk = rule.minInputTokens === null || rule.minInputTokens === undefined || totalInputForTier >= rule.minInputTokens;
    const maxOk = rule.maxInputTokens === null || rule.maxInputTokens === undefined || totalInputForTier < rule.maxInputTokens;
    if (minOk && maxOk) {
      matchedTier = rule;
      break;
    }
  }

  let effectiveScaled = baseScaled;
  if (matchedTier?.rateMultiplier !== null && matchedTier?.rateMultiplier !== undefined) {
    const multScaled = parseDecimalToScaled(matchedTier.rateMultiplier.toFixed(8), RATE_SCALE);
    effectiveScaled = (effectiveScaled * multScaled) / RATE_SCALE;
  }

  const tierDiscountPct = matchedTier?.discountPercent ?? 0;
  const baseDiscountPct = Number(version.discountPercent);
  const combinedDiscountPct = Math.min(
    100,
    Math.max(0, tierDiscountPct > 0 ? tierDiscountPct : baseDiscountPct),
  );
  let finalScaled = effectiveScaled;
  if (combinedDiscountPct > 0) {
    const pctScaled = parseDecimalToScaled(combinedDiscountPct.toFixed(4), RATE_SCALE); // out of 100 * 10^8
    const keepFactor = 100n * RATE_SCALE - pctScaled;
    finalScaled = (effectiveScaled * keepFactor + (50n * RATE_SCALE)) / (100n * RATE_SCALE);
  }
  const discountScaled = baseScaled - finalScaled;

  return {
    pricingStatus: 'priced',
    priceVersionId: version.id,
    priceEntryId: version.entryId,
    currency: version.currency,
    baseAmount: formatScaledDecimal(baseScaled, 8),
    discountAmount: formatScaledDecimal(discountScaled, 8),
    estimatedAmount: formatScaledDecimal(finalScaled, 8),
    appliedInputs: {
      priceVersionId: version.id,
      priceEntryId: version.entryId,
      versionNumber: version.versionNumber,
      currency: version.currency,
      perUnitTokens: version.perUnitTokens,
      cachedReadsIncludedInInput: version.cachedReadsIncludedInInput,
      calls: attribution.calls,
      inputTokens: attribution.inputTokens,
      standardInputTokens: attribution.usagePresent ? Number(standardInput) : null,
      cachedReadTokens: attribution.cachedReadTokens,
      cachedWriteTokens: attribution.cachedWriteTokens,
      outputTokens: attribution.outputTokens,
      reasoningTokens: attribution.reasoningTokens,
      toolTokens: attribution.toolTokens,
      durationMs: attribution.durationMs,
      rates: {
        inputRate: version.inputRate,
        cachedReadRate: version.cachedReadRate,
        cachedWriteRate: version.cachedWriteRate,
        outputRate: version.outputRate,
        reasoningRate: version.reasoningRate,
        toolRate: version.toolRate,
        fixedPerCallRate: version.fixedPerCallRate,
        perSecondRate: version.perSecondRate,
      },
      discountPercent: version.discountPercent,
      matchedTier,
      effectiveFrom: version.effectiveFrom,
      effectiveTo: version.effectiveTo,
      eventOccurredAt: attribution.occurredAt.toISOString(),
      billingTimezone,
    },
  };
}

export interface CatalogueEntryCandidate {
  entry: ModelPriceEntryRecord;
  version: ModelPriceVersionRecord;
}

/** Deterministic in-memory version matcher used for DB resolution & dry-run previews. */
export function selectMatchingPriceVersion(
  candidates: readonly CatalogueEntryCandidate[],
  lookup: {
    occurredAt: Date;
    groupId: string | null;
    provider: string | null;
    api: string | null;
    modelResolved: string | null;
    modelVersion: string | null;
  },
): ModelPriceVersionRecord | null {
  if (!lookup.provider || !lookup.modelResolved) return null;
  const prov = lookup.provider.trim().toLowerCase();
  const model = lookup.modelResolved.trim().toLowerCase();
  const api = (lookup.api ?? '').trim().toLowerCase();
  const ver = (lookup.modelVersion ?? '').trim().toLowerCase();
  const atMs = lookup.occurredAt.getTime();

  const scored: Array<{ score: number; version: ModelPriceVersionRecord }> = [];
  for (const { entry, version } of candidates) {
    if (version.isArchived) continue;
    if (entry.provider.trim().toLowerCase() !== prov) continue;
    if (entry.modelPattern.trim().toLowerCase() !== model) continue;

    // Scope eligibility
    let scopeScore = 0;
    if (entry.scopeKind === 'group') {
      if (!lookup.groupId || entry.scopeId.toLowerCase() !== lookup.groupId.toLowerCase()) continue;
      scopeScore = 300;
    } else if (entry.scopeKind === 'organization') {
      scopeScore = 200;
    } else {
      scopeScore = 100;
    }

    // API match (exact or wildcard '*')
    const entryApi = entry.api.trim().toLowerCase();
    let apiScore = 0;
    if (entryApi === api && api.length > 0) apiScore = 20;
    else if (entryApi === '*') apiScore = 10;
    else continue;

    // Model version specificity
    const entryVer = entry.modelVersion.trim().toLowerCase();
    let verScore = 0;
    if (entryVer && ver && entryVer === ver) verScore = 40;
    else if (entryVer === '') verScore = 10;
    else continue;

    // Exact half-open UTC boundary [effective_from, effective_to)
    const fromMs = Date.parse(version.effectiveFrom);
    const toMs = version.effectiveTo ? Date.parse(version.effectiveTo) : null;
    if (atMs < fromMs) continue;
    if (toMs !== null && atMs >= toMs) continue;

    scored.push({
      score: scopeScore + verScore + apiScore,
      version,
    });
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const effDiff = Date.parse(b.version.effectiveFrom) - Date.parse(a.version.effectiveFrom);
    if (effDiff !== 0) return effDiff;
    return b.version.versionNumber - a.version.versionNumber;
  });
  return scored[0].version;
}

export class ModelPricingService {
  constructor(private readonly pool: Pool = defaultPool) {}

  async getBillingSettings(queryable: Queryable = this.pool): Promise<OrganizationBillingSettings> {
    const res = await queryable.query(
      `SELECT organization_key, billing_timezone, default_currency, fx_conversion_mode,
              updated_by_principal_id, updated_at
         FROM organization_billing_settings
        WHERE organization_key = 'default'
        LIMIT 1`,
    );
    if (res.rows.length === 0) {
      return {
        organizationKey: 'default',
        billingTimezone: 'UTC',
        defaultCurrency: 'USD',
        fxConversionMode: 'separate',
        updatedByPrincipalId: null,
        updatedAt: new Date(0).toISOString(),
      };
    }
    const row = res.rows[0];
    return {
      organizationKey: String(row.organization_key),
      billingTimezone: String(row.billing_timezone),
      defaultCurrency: String(row.default_currency),
      fxConversionMode: row.fx_conversion_mode as FxConversionMode,
      updatedByPrincipalId: row.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async updateBillingSettings(
    input: {
      billingTimezone?: string;
      defaultCurrency?: string;
      fxConversionMode?: FxConversionMode;
    },
    actor: AuditActor,
  ): Promise<OrganizationBillingSettings> {
    const current = await this.getBillingSettings();
    const billingTimezone = input.billingTimezone !== undefined
      ? assertValidTimezone(input.billingTimezone)
      : current.billingTimezone;
    const defaultCurrency = input.defaultCurrency !== undefined
      ? String(input.defaultCurrency).trim().toUpperCase()
      : current.defaultCurrency;
    if (!ISO_CURRENCY_RE.test(defaultCurrency)) {
      throw new ModelPricingError(400, 'INVALID_CURRENCY', 'defaultCurrency must be a 3-letter ISO currency code');
    }
    const fxConversionMode = input.fxConversionMode ?? current.fxConversionMode;
    if (fxConversionMode !== 'separate' && fxConversionMode !== 'explicit_dated_fx') {
      throw new ModelPricingError(400, 'INVALID_FX_MODE', 'fxConversionMode must be separate or explicit_dated_fx');
    }

    const res = await this.pool.query(
      `INSERT INTO organization_billing_settings
         (organization_key, billing_timezone, default_currency, fx_conversion_mode, updated_by_principal_id, updated_at)
       VALUES ('default', $1, $2, $3, $4::uuid, NOW())
       ON CONFLICT (organization_key) DO UPDATE SET
         billing_timezone = EXCLUDED.billing_timezone,
         default_currency = EXCLUDED.default_currency,
         fx_conversion_mode = EXCLUDED.fx_conversion_mode,
         updated_by_principal_id = EXCLUDED.updated_by_principal_id,
         updated_at = NOW()
       RETURNING *`,
      [billingTimezone, defaultCurrency, fxConversionMode, actor.principalId ?? null],
    );
    const updated = res.rows[0];
    await auditService.record({
      action: 'stats.billing_settings.updated',
      actor,
      resourceType: 'organization_billing_settings',
      resourceId: 'default',
      metadata: {
        billingTimezone,
        defaultCurrency,
        fxConversionMode,
        previousTimezone: current.billingTimezone,
      },
    });
    return {
      organizationKey: String(updated.organization_key),
      billingTimezone: String(updated.billing_timezone),
      defaultCurrency: String(updated.default_currency),
      fxConversionMode: updated.fx_conversion_mode as FxConversionMode,
      updatedByPrincipalId: updated.updated_by_principal_id ? String(updated.updated_by_principal_id) : null,
      updatedAt: new Date(String(updated.updated_at)).toISOString(),
    };
  }

  async listCatalogue(options: {
    includeArchived?: boolean;
    visibleGroupIds?: readonly string[] | null;
  } = {}, queryable: Queryable = this.pool): Promise<{
    settings: OrganizationBillingSettings;
    entries: ModelPriceEntryRecord[];
    fxRates: ModelFxRateRecord[];
  }> {
    const settings = await this.getBillingSettings(queryable);
    const entryParams: unknown[] = [];
    let groupFilterSql = '';
    if (options.visibleGroupIds !== undefined && options.visibleGroupIds !== null) {
      entryParams.push(options.visibleGroupIds);
      groupFilterSql = `WHERE (e.scope_kind IN ('reference', 'organization') OR e.scope_id = ANY($1::text[]))`;
    }

    const entryRes = await queryable.query(
      `SELECT * FROM model_price_entries e
        ${groupFilterSql}
        ORDER BY CASE e.scope_kind WHEN 'group' THEN 0 WHEN 'organization' THEN 1 ELSE 2 END,
                 lower(e.provider), lower(e.model_pattern), lower(e.api), lower(e.model_version)`,
      entryParams,
    );
    const entryIds = entryRes.rows.map((r) => String(r.id));
    const versionsByEntry = new Map<string, ModelPriceVersionRecord[]>();
    if (entryIds.length > 0) {
      const verRes = await queryable.query(
        `SELECT * FROM model_price_versions
          WHERE entry_id = ANY($1::uuid[])
            ${options.includeArchived ? '' : 'AND is_archived = FALSE'}
          ORDER BY version_number DESC, effective_from DESC`,
        [entryIds],
      );
      for (const vr of verRes.rows) {
        const eid = String(vr.entry_id);
        const list = versionsByEntry.get(eid) ?? [];
        list.push(mapVersionRow(vr));
        versionsByEntry.set(eid, list);
      }
    }

    const fxRes = await queryable.query(
      `SELECT * FROM model_fx_rates ORDER BY from_currency ASC, to_currency ASC, effective_from DESC`,
    );

    return {
      settings,
      entries: entryRes.rows.map((er) => mapEntryRow(er, versionsByEntry.get(String(er.id)) ?? [])),
      fxRates: fxRes.rows.map((fx) => ({
        id: String(fx.id),
        fromCurrency: String(fx.from_currency),
        toCurrency: String(fx.to_currency),
        rate: formatScaledDecimal(parseDecimalToScaled(fx.rate as string), 8),
        effectiveFrom: new Date(String(fx.effective_from)).toISOString(),
        effectiveTo: fx.effective_to ? new Date(String(fx.effective_to)).toISOString() : null,
        source: String(fx.source),
        recordedByPrincipalId: fx.recorded_by_principal_id ? String(fx.recorded_by_principal_id) : null,
        recordedAt: new Date(String(fx.recorded_at)).toISOString(),
      })),
    };
  }

  private validateVersionInput(input: CreatePriceVersionInput) {
    const effectiveFrom = parseIsoTimestamp(input.effectiveFrom, 'effectiveFrom');
    const effectiveTo = input.effectiveTo ? parseIsoTimestamp(input.effectiveTo, 'effectiveTo') : null;
    if (effectiveTo && effectiveTo.getTime() <= effectiveFrom.getTime()) {
      throw new ModelPricingError(400, 'INVALID_EFFECTIVE_WINDOW', 'effectiveTo must be strictly after effectiveFrom');
    }
    const currency = String(input.currency ?? '').trim().toUpperCase();
    if (!ISO_CURRENCY_RE.test(currency)) {
      throw new ModelPricingError(400, 'INVALID_CURRENCY', 'currency must be a 3-letter ISO code');
    }
    const perUnitTokens = input.perUnitTokens ?? 1_000_000;
    if (!Number.isInteger(perUnitTokens) || perUnitTokens <= 0) {
      throw new ModelPricingError(400, 'INVALID_UNIT_BASIS', 'perUnitTokens must be a positive integer');
    }
    const inputRate = parseNonNegativeRate(input.inputRate, 'inputRate');
    const cachedReadRate = parseOptionalNonNegativeRate(input.cachedReadRate, 'cachedReadRate');
    const cachedWriteRate = parseOptionalNonNegativeRate(input.cachedWriteRate, 'cachedWriteRate');
    const outputRate = parseNonNegativeRate(input.outputRate, 'outputRate');
    const reasoningRate = parseOptionalNonNegativeRate(input.reasoningRate, 'reasoningRate');
    const toolRate = parseOptionalNonNegativeRate(input.toolRate, 'toolRate');
    const fixedPerCallRate = parseNonNegativeRate(input.fixedPerCallRate ?? '0', 'fixedPerCallRate');
    const perSecondRate = parseNonNegativeRate(input.perSecondRate ?? '0', 'perSecondRate');
    const discountScaled = parseDecimalToScaled(input.discountPercent ?? '0');
    if (discountScaled < 0n || discountScaled > 100n * RATE_SCALE) {
      throw new ModelPricingError(400, 'INVALID_DISCOUNT', 'discountPercent must be between 0 and 100');
    }
    const discountPercent = formatScaledDecimal(discountScaled, 8);
    const tierRules = normalizeTierRules(input.tierRules);
    return {
      effectiveFrom,
      effectiveTo,
      currency,
      perUnitTokens,
      inputRate,
      cachedReadRate,
      cachedWriteRate,
      outputRate,
      reasoningRate,
      toolRate,
      cachedReadsIncludedInInput: Boolean(input.cachedReadsIncludedInInput),
      fixedPerCallRate,
      perSecondRate,
      discountPercent,
      tierRules,
      notes: String(input.notes ?? '').trim().slice(0, 1000),
      closePriorOpenVersion: Boolean(input.closePriorOpenVersion),
    };
  }

  async createEntryAndInitialVersion(
    input: CreatePriceEntryInput,
    actor: AuditActor,
  ): Promise<{ entry: ModelPriceEntryRecord; version: ModelPriceVersionRecord }> {
    const scopeKind = input.scopeKind;
    if (scopeKind !== 'reference' && scopeKind !== 'organization' && scopeKind !== 'group') {
      throw new ModelPricingError(400, 'INVALID_SCOPE_KIND', 'scopeKind must be reference, organization, or group');
    }
    const scopeId = scopeKind === 'group' ? String(input.scopeId ?? '').trim().toLowerCase() : 'default';
    if (scopeKind === 'group' && !UUID_RE.test(scopeId)) {
      throw new ModelPricingError(400, 'INVALID_SCOPE_ID', 'scopeId must be a Group UUID when scopeKind is group');
    }
    const provider = String(input.provider ?? '').trim();
    const api = String(input.api ?? '*').trim() || '*';
    const modelPattern = String(input.modelPattern ?? '').trim();
    const modelVersion = String(input.modelVersion ?? '').trim();
    if (!provider || !modelPattern) {
      throw new ModelPricingError(400, 'INVALID_MODEL_ENTRY', 'provider and modelPattern are required');
    }
    const provenanceSource = input.provenanceSource ? String(input.provenanceSource).trim().slice(0, 120) : null;
    const provenanceUrl = sanitizeProvenanceUrl(input.provenanceUrl);
    let sourceDate: string | null = null;
    if (input.sourceDate) {
      if (!ISO_DATE_RE.test(input.sourceDate.trim())) {
        throw new ModelPricingError(400, 'INVALID_SOURCE_DATE', 'sourceDate must be YYYY-MM-DD');
      }
      sourceDate = input.sourceDate.trim();
    }
    const parsedVersion = this.validateVersionInput(input.initialVersion);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (scopeKind === 'group') {
        const grp = await client.query('SELECT id FROM groups WHERE id = $1::uuid', [scopeId]);
        if (grp.rows.length === 0) {
          throw new ModelPricingError(404, 'GROUP_NOT_FOUND', 'Referenced pricing group not found');
        }
      }
      const existing = await client.query(
        `SELECT * FROM model_price_entries
          WHERE scope_kind = $1 AND scope_id = $2
            AND lower(provider) = lower($3)
            AND lower(api) = lower($4)
            AND lower(model_pattern) = lower($5)
            AND lower(model_version) = lower($6)
          LIMIT 1`,
        [scopeKind, scopeId, provider, api, modelPattern, modelVersion],
      );
      if (existing.rows.length > 0) {
        throw new ModelPricingError(409, 'PRICE_ENTRY_EXISTS', 'A price entry with this scope/provider/api/model/version already exists');
      }

      const entryRes = await client.query(
        `INSERT INTO model_price_entries (
           scope_kind, scope_id, provider, api, model_pattern, model_version,
           is_custom_or_local, display_name, provenance_source, provenance_url, source_date,
           created_by_principal_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12::uuid)
         RETURNING *`,
        [
          scopeKind,
          scopeId,
          provider,
          api,
          modelPattern,
          modelVersion,
          Boolean(input.isCustomOrLocal),
          String(input.displayName ?? '').trim().slice(0, 120),
          provenanceSource,
          provenanceUrl,
          sourceDate,
          actor.principalId ?? null,
        ],
      );
      const entryId = String(entryRes.rows[0].id);

      const verRes = await client.query(
        `INSERT INTO model_price_versions (
           entry_id, version_number, effective_from, effective_to,
           recorded_by_principal_id, recorded_by_handle, currency, per_unit_tokens,
           input_rate, cached_read_rate, cached_write_rate, output_rate, reasoning_rate, tool_rate,
           cached_reads_included_in_input, fixed_per_call_rate, per_second_rate,
           discount_percent, tier_rules, notes
         ) VALUES (
           $1::uuid, 1, $2::timestamptz, $3::timestamptz,
           $4::uuid, $5, $6, $7,
           $8::numeric, $9::numeric, $10::numeric, $11::numeric, $12::numeric, $13::numeric,
           $14, $15::numeric, $16::numeric,
           $17::numeric, $18::jsonb, $19
         ) RETURNING *`,
        [
          entryId,
          parsedVersion.effectiveFrom.toISOString(),
          parsedVersion.effectiveTo ? parsedVersion.effectiveTo.toISOString() : null,
          actor.principalId ?? null,
          actor.handle,
          parsedVersion.currency,
          parsedVersion.perUnitTokens,
          parsedVersion.inputRate,
          parsedVersion.cachedReadRate,
          parsedVersion.cachedWriteRate,
          parsedVersion.outputRate,
          parsedVersion.reasoningRate,
          parsedVersion.toolRate,
          parsedVersion.cachedReadsIncludedInInput,
          parsedVersion.fixedPerCallRate,
          parsedVersion.perSecondRate,
          parsedVersion.discountPercent,
          JSON.stringify(parsedVersion.tierRules),
          parsedVersion.notes,
        ],
      );

      const version = mapVersionRow(verRes.rows[0]);
      const entry = mapEntryRow(entryRes.rows[0], [version]);

      await auditService.record({
        action: 'stats.pricing_entry.created',
        actor,
        resourceType: 'model_price_entry',
        resourceId: entryId,
        metadata: {
          scopeKind,
          scopeId,
          provider,
          api,
          modelPattern,
          modelVersion,
          versionId: version.id,
          effectiveFrom: version.effectiveFrom,
          currency: version.currency,
        },
      }, client);

      await client.query('COMMIT');
      return { entry, version };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw mapPgPricingError(err);
    } finally {
      client.release();
    }
  }

  async addPriceVersion(
    entryId: string,
    input: CreatePriceVersionInput,
    actor: AuditActor,
  ): Promise<ModelPriceVersionRecord> {
    if (!UUID_RE.test(entryId)) {
      throw new ModelPricingError(400, 'INVALID_ENTRY_ID', 'entryId must be a UUID');
    }
    const parsed = this.validateVersionInput(input);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const entryRes = await client.query(
        'SELECT * FROM model_price_entries WHERE id = $1::uuid FOR UPDATE',
        [entryId],
      );
      if (entryRes.rows.length === 0) {
        throw new ModelPricingError(404, 'PRICE_ENTRY_NOT_FOUND', 'Model price entry not found');
      }

      let supersedesVersionId: string | null = null;
      if (parsed.closePriorOpenVersion) {
        const openRes = await client.query(
          `SELECT id, effective_from
             FROM model_price_versions
            WHERE entry_id = $1::uuid AND is_archived = FALSE AND effective_to IS NULL
            ORDER BY version_number DESC
            LIMIT 1`,
          [entryId],
        );
        if (openRes.rows.length > 0) {
          const priorFrom = new Date(String(openRes.rows[0].effective_from));
          if (priorFrom.getTime() >= parsed.effectiveFrom.getTime()) {
            throw new ModelPricingError(
              409,
              'PRICE_INTERVAL_OVERLAP',
              'Cannot close open prior version because its effectiveFrom is not earlier than the new version effectiveFrom',
            );
          }
          supersedesVersionId = String(openRes.rows[0].id);
          await client.query(
            `UPDATE model_price_versions
                SET effective_to = $2::timestamptz
              WHERE id = $1::uuid`,
            [supersedesVersionId, parsed.effectiveFrom.toISOString()],
          );
        }
      }

      const maxRes = await client.query(
        'SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM model_price_versions WHERE entry_id = $1::uuid',
        [entryId],
      );
      const nextVer = Number(maxRes.rows[0]?.max_ver ?? 0) + 1;

      const verRes = await client.query(
        `INSERT INTO model_price_versions (
           entry_id, version_number, effective_from, effective_to,
           recorded_by_principal_id, recorded_by_handle, currency, per_unit_tokens,
           input_rate, cached_read_rate, cached_write_rate, output_rate, reasoning_rate, tool_rate,
           cached_reads_included_in_input, fixed_per_call_rate, per_second_rate,
           discount_percent, tier_rules, notes, supersedes_version_id
         ) VALUES (
           $1::uuid, $2, $3::timestamptz, $4::timestamptz,
           $5::uuid, $6, $7, $8,
           $9::numeric, $10::numeric, $11::numeric, $12::numeric, $13::numeric, $14::numeric,
           $15, $16::numeric, $17::numeric,
           $18::numeric, $19::jsonb, $20, $21::uuid
         ) RETURNING *`,
        [
          entryId,
          nextVer,
          parsed.effectiveFrom.toISOString(),
          parsed.effectiveTo ? parsed.effectiveTo.toISOString() : null,
          actor.principalId ?? null,
          actor.handle,
          parsed.currency,
          parsed.perUnitTokens,
          parsed.inputRate,
          parsed.cachedReadRate,
          parsed.cachedWriteRate,
          parsed.outputRate,
          parsed.reasoningRate,
          parsed.toolRate,
          parsed.cachedReadsIncludedInInput,
          parsed.fixedPerCallRate,
          parsed.perSecondRate,
          parsed.discountPercent,
          JSON.stringify(parsed.tierRules),
          parsed.notes,
          supersedesVersionId,
        ],
      );

      const created = mapVersionRow(verRes.rows[0]);
      await auditService.record({
        action: 'stats.pricing_version.created',
        actor,
        resourceType: 'model_price_version',
        resourceId: created.id,
        metadata: {
          entryId,
          versionNumber: created.versionNumber,
          effectiveFrom: created.effectiveFrom,
          effectiveTo: created.effectiveTo,
          currency: created.currency,
          supersedesVersionId,
        },
      }, client);

      await client.query('COMMIT');
      return created;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw mapPgPricingError(err);
    } finally {
      client.release();
    }
  }

  async addFxRate(
    input: {
      fromCurrency: string;
      toCurrency: string;
      rate: string | number;
      effectiveFrom: string;
      effectiveTo?: string | null;
      source?: string | null;
    },
    actor: AuditActor,
  ): Promise<ModelFxRateRecord> {
    const fromCurrency = String(input.fromCurrency ?? '').trim().toUpperCase();
    const toCurrency = String(input.toCurrency ?? '').trim().toUpperCase();
    if (!ISO_CURRENCY_RE.test(fromCurrency) || !ISO_CURRENCY_RE.test(toCurrency)) {
      throw new ModelPricingError(400, 'INVALID_CURRENCY', 'FX currencies must be 3-letter ISO codes');
    }
    if (fromCurrency === toCurrency) {
      throw new ModelPricingError(400, 'INVALID_CURRENCY', 'fromCurrency and toCurrency must differ');
    }
    const rateScaled = parseDecimalToScaled(input.rate);
    if (rateScaled <= 0n) {
      throw new ModelPricingError(400, 'INVALID_RATE', 'FX rate must be greater than zero');
    }
    const rate = formatScaledDecimal(rateScaled, 8);
    const effectiveFrom = parseIsoTimestamp(input.effectiveFrom, 'effectiveFrom');
    const effectiveTo = input.effectiveTo ? parseIsoTimestamp(input.effectiveTo, 'effectiveTo') : null;
    if (effectiveTo && effectiveTo.getTime() <= effectiveFrom.getTime()) {
      throw new ModelPricingError(400, 'INVALID_EFFECTIVE_WINDOW', 'effectiveTo must be after effectiveFrom');
    }

    try {
      const res = await this.pool.query(
        `INSERT INTO model_fx_rates (
           from_currency, to_currency, rate, effective_from, effective_to, source, recorded_by_principal_id
         ) VALUES ($1, $2, $3::numeric, $4::timestamptz, $5::timestamptz, $6, $7::uuid)
         RETURNING *`,
        [
          fromCurrency,
          toCurrency,
          rate,
          effectiveFrom.toISOString(),
          effectiveTo ? effectiveTo.toISOString() : null,
          String(input.source ?? 'manual').trim().slice(0, 80) || 'manual',
          actor.principalId ?? null,
        ],
      );
      const fx = res.rows[0];
      await auditService.record({
        action: 'stats.pricing_fx.created',
        actor,
        resourceType: 'model_fx_rate',
        resourceId: String(fx.id),
        metadata: { fromCurrency, toCurrency, rate, effectiveFrom: effectiveFrom.toISOString() },
      });
      return {
        id: String(fx.id),
        fromCurrency: String(fx.from_currency),
        toCurrency: String(fx.to_currency),
        rate: formatScaledDecimal(parseDecimalToScaled(fx.rate as string), 8),
        effectiveFrom: new Date(String(fx.effective_from)).toISOString(),
        effectiveTo: fx.effective_to ? new Date(String(fx.effective_to)).toISOString() : null,
        source: String(fx.source),
        recordedByPrincipalId: fx.recorded_by_principal_id ? String(fx.recorded_by_principal_id) : null,
        recordedAt: new Date(String(fx.recorded_at)).toISOString(),
      };
    } catch (err) {
      throw mapPgPricingError(err);
    }
  }

  async loadActiveCandidates(queryable: Queryable = this.pool): Promise<CatalogueEntryCandidate[]> {
    const res = await queryable.query(
      `SELECT e.*,
              v.id AS v_id, v.entry_id AS v_entry_id, v.version_number AS v_version_number,
              v.effective_from AS v_effective_from, v.effective_to AS v_effective_to,
              v.recorded_at AS v_recorded_at, v.recorded_by_principal_id AS v_recorded_by_principal_id,
              v.recorded_by_handle AS v_recorded_by_handle, v.currency AS v_currency,
              v.per_unit_tokens AS v_per_unit_tokens, v.input_rate AS v_input_rate,
              v.cached_read_rate AS v_cached_read_rate, v.cached_write_rate AS v_cached_write_rate,
              v.output_rate AS v_output_rate, v.reasoning_rate AS v_reasoning_rate,
              v.tool_rate AS v_tool_rate, v.cached_reads_included_in_input AS v_cached_reads_included_in_input,
              v.fixed_per_call_rate AS v_fixed_per_call_rate, v.per_second_rate AS v_per_second_rate,
              v.discount_percent AS v_discount_percent, v.tier_rules AS v_tier_rules,
              v.notes AS v_notes, v.supersedes_version_id AS v_supersedes_version_id,
              v.is_archived AS v_is_archived
         FROM model_price_entries e
         JOIN model_price_versions v ON v.entry_id = e.id
        WHERE v.is_archived = FALSE`,
    );
    return res.rows.map((row) => {
      const version = mapVersionRow({
        id: row.v_id,
        entry_id: row.v_entry_id,
        version_number: row.v_version_number,
        effective_from: row.v_effective_from,
        effective_to: row.v_effective_to,
        recorded_at: row.v_recorded_at,
        recorded_by_principal_id: row.v_recorded_by_principal_id,
        recorded_by_handle: row.v_recorded_by_handle,
        currency: row.v_currency,
        per_unit_tokens: row.v_per_unit_tokens,
        input_rate: row.v_input_rate,
        cached_read_rate: row.v_cached_read_rate,
        cached_write_rate: row.v_cached_write_rate,
        output_rate: row.v_output_rate,
        reasoning_rate: row.v_reasoning_rate,
        tool_rate: row.v_tool_rate,
        cached_reads_included_in_input: row.v_cached_reads_included_in_input,
        fixed_per_call_rate: row.v_fixed_per_call_rate,
        per_second_rate: row.v_per_second_rate,
        discount_percent: row.v_discount_percent,
        tier_rules: row.v_tier_rules,
        notes: row.v_notes,
        supersedes_version_id: row.v_supersedes_version_id,
        is_archived: row.v_is_archived,
      });
      return { entry: mapEntryRow(row, [version]), version };
    });
  }

  /**
   * Dry-run preview of a candidate rate change over existing attributed events without
   * modifying any price version or calculation estimate.
   */
  async previewPriceChange(input: PreviewPriceChangeInput): Promise<{
    evaluatedEvents: number;
    newlyPricedEvents: number;
    changedEvents: number;
    currentTotalsByCurrency: Record<string, string>;
    proposedTotalsByCurrency: Record<string, string>;
    samples: Array<{
      eventId: string;
      occurredAt: string;
      provider: string | null;
      model: string | null;
      beforeStatus: string;
      beforeCurrency: string | null;
      beforeAmount: string | null;
      afterStatus: string;
      afterCurrency: string | null;
      afterAmount: string | null;
    }>;
  }> {
    const parsedVersion = this.validateVersionInput(input.version);
    const settings = await this.getBillingSettings();
    const existingCandidates = await this.loadActiveCandidates();

    let targetEntry: ModelPriceEntryRecord | null = null;
    if (input.entryId) {
      if (!UUID_RE.test(input.entryId)) {
        throw new ModelPricingError(400, 'INVALID_ENTRY_ID', 'entryId must be a UUID');
      }
      const res = await this.pool.query('SELECT * FROM model_price_entries WHERE id = $1::uuid', [input.entryId]);
      if (res.rows.length === 0) {
        throw new ModelPricingError(404, 'PRICE_ENTRY_NOT_FOUND', 'Model price entry not found');
      }
      targetEntry = mapEntryRow(res.rows[0]);
    } else {
      const provider = String(input.provider ?? '').trim();
      const modelPattern = String(input.modelPattern ?? '').trim();
      if (!provider || !modelPattern) {
        throw new ModelPricingError(400, 'INVALID_PREVIEW_TARGET', 'Specify entryId or provider + modelPattern');
      }
      targetEntry = {
        id: 'preview-entry',
        scopeKind: input.scopeKind ?? 'organization',
        scopeId: input.scopeId ?? 'default',
        provider,
        api: String(input.api ?? '*').trim() || '*',
        modelPattern,
        modelVersion: String(input.modelVersion ?? '').trim(),
        isCustomOrLocal: false,
        displayName: '',
        provenanceSource: null,
        provenanceUrl: null,
        sourceDate: null,
        createdByPrincipalId: null,
        createdAt: new Date().toISOString(),
        versions: [],
      };
    }

    const candidateVersion: ModelPriceVersionRecord = {
      id: 'preview-version',
      entryId: targetEntry.id,
      versionNumber: 999999,
      effectiveFrom: parsedVersion.effectiveFrom.toISOString(),
      effectiveTo: parsedVersion.effectiveTo ? parsedVersion.effectiveTo.toISOString() : null,
      recordedAt: new Date().toISOString(),
      recordedByPrincipalId: null,
      recordedByHandle: null,
      currency: parsedVersion.currency,
      perUnitTokens: parsedVersion.perUnitTokens,
      inputRate: parsedVersion.inputRate,
      cachedReadRate: parsedVersion.cachedReadRate,
      cachedWriteRate: parsedVersion.cachedWriteRate,
      outputRate: parsedVersion.outputRate,
      reasoningRate: parsedVersion.reasoningRate,
      toolRate: parsedVersion.toolRate,
      cachedReadsIncludedInInput: parsedVersion.cachedReadsIncludedInInput,
      fixedPerCallRate: parsedVersion.fixedPerCallRate,
      perSecondRate: parsedVersion.perSecondRate,
      discountPercent: parsedVersion.discountPercent,
      tierRules: parsedVersion.tierRules,
      notes: parsedVersion.notes,
      supersedesVersionId: null,
      isArchived: false,
    };

    // Replace overlapping window on target entry in-memory for preview
    const syntheticFrom = parsedVersion.effectiveFrom.getTime();
    const syntheticTo = parsedVersion.effectiveTo ? parsedVersion.effectiveTo.getTime() : Infinity;
    const mergedCandidates: CatalogueEntryCandidate[] = existingCandidates
      .map((c) => {
        if (c.entry.id !== targetEntry!.id) return c;
        if (!parsedVersion.closePriorOpenVersion) return c;
        const cFrom = Date.parse(c.version.effectiveFrom);
        if (c.version.effectiveTo === null && cFrom < syntheticFrom) {
          return {
            entry: c.entry,
            version: { ...c.version, effectiveTo: parsedVersion.effectiveFrom.toISOString() },
          };
        }
        if (cFrom >= syntheticFrom && cFrom < syntheticTo) {
          return null;
        }
        return c;
      })
      .filter((c): c is CatalogueEntryCandidate => c !== null);
    mergedCandidates.push({ entry: targetEntry, version: candidateVersion });

    const where: string[] = ['lower(a.provider) = lower($1)', 'lower(a.model_resolved) = lower($2)'];
    const params: unknown[] = [targetEntry.provider, targetEntry.modelPattern];
    if (input.from) {
      params.push(parseIsoTimestamp(input.from, 'from').toISOString());
      where.push(`a.occurred_at >= $${params.length}::timestamptz`);
    }
    if (input.to) {
      params.push(parseIsoTimestamp(input.to, 'to').toISOString());
      where.push(`a.occurred_at < $${params.length}::timestamptz`);
    }

    const eventsRes = await this.pool.query(
      `SELECT a.*,
              e.pricing_status AS cur_status,
              e.currency AS cur_currency,
              e.estimated_amount AS cur_amount
         FROM telemetry_usage_attributions a
         LEFT JOIN telemetry_event_price_estimates e
           ON e.event_id = a.event_id AND e.is_current = TRUE
        WHERE ${where.join(' AND ')}
        ORDER BY a.occurred_at DESC
        LIMIT 2000`,
      params,
    );

    const beforeTotals = new Map<string, bigint>();
    const afterTotals = new Map<string, bigint>();
    let newlyPricedEvents = 0;
    let changedEvents = 0;
    const samples: Array<{
      eventId: string;
      occurredAt: string;
      provider: string | null;
      model: string | null;
      beforeStatus: string;
      beforeCurrency: string | null;
      beforeAmount: string | null;
      afterStatus: string;
      afterCurrency: string | null;
      afterAmount: string | null;
    }> = [];

    for (const row of eventsRes.rows) {
      const attr = mapAttributionRow(row);
      const matched = selectMatchingPriceVersion(mergedCandidates, attr);
      const calc = evaluateAttributionPrice(attr, matched, settings.billingTimezone);

      const beforeStatus = String(row.cur_status ?? 'missing_rate');
      const beforeCurrency = row.cur_currency ? String(row.cur_currency) : null;
      const beforeAmount = row.cur_amount !== null && row.cur_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(row.cur_amount as string), 8)
        : null;

      if (beforeCurrency && beforeAmount !== null) {
        beforeTotals.set(beforeCurrency, (beforeTotals.get(beforeCurrency) ?? 0n) + parseDecimalToScaled(beforeAmount));
      }
      if (calc.currency && calc.estimatedAmount !== null) {
        afterTotals.set(calc.currency, (afterTotals.get(calc.currency) ?? 0n) + parseDecimalToScaled(calc.estimatedAmount));
      }
      if (beforeStatus !== 'priced' && calc.pricingStatus === 'priced') {
        newlyPricedEvents += 1;
      }
      if (beforeAmount !== calc.estimatedAmount || beforeStatus !== calc.pricingStatus || beforeCurrency !== calc.currency) {
        changedEvents += 1;
      }
      if (samples.length < 50) {
        samples.push({
          eventId: attr.eventId,
          occurredAt: attr.occurredAt.toISOString(),
          provider: attr.provider,
          model: attr.modelResolved,
          beforeStatus,
          beforeCurrency,
          beforeAmount,
          afterStatus: calc.pricingStatus,
          afterCurrency: calc.currency,
          afterAmount: calc.estimatedAmount,
        });
      }
    }

    const toRecord = (m: Map<string, bigint>): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [cur, val] of [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        out[cur] = formatScaledDecimal(val, 8);
      }
      return out;
    };

    return {
      evaluatedEvents: eventsRes.rows.length,
      newlyPricedEvents,
      changedEvents,
      currentTotalsByCurrency: toRecord(beforeTotals),
      proposedTotalsByCurrency: toRecord(afterTotals),
      samples,
    };
  }

  /**
   * Audited historical recalculation: inserts new immutable calculation snapshots
   * (`estimation_version = prev + 1`) and marks prior current snapshots as superseded,
   * preserving every historical estimate and version reference.
   */
  async recalculateHistoricalEstimates(
    input: RecalculateInput,
    actor: AuditActor,
  ): Promise<RecalculationRunRecord> {
    const reason = String(input.reason ?? '').trim();
    if (!reason) {
      throw new ModelPricingError(400, 'RECALCULATION_REASON_REQUIRED', 'An audit reason is required to recalculate historical estimates');
    }

    const where: string[] = [];
    const params: unknown[] = [];
    if (input.from) {
      params.push(parseIsoTimestamp(input.from, 'from').toISOString());
      where.push(`a.occurred_at >= $${params.length}::timestamptz`);
    }
    if (input.to) {
      params.push(parseIsoTimestamp(input.to, 'to').toISOString());
      where.push(`a.occurred_at < $${params.length}::timestamptz`);
    }
    if (input.provider) {
      params.push(input.provider.trim());
      where.push(`lower(a.provider) = lower($${params.length})`);
    }
    if (input.api) {
      params.push(input.api.trim());
      where.push(`lower(a.api) = lower($${params.length})`);
    }
    if (input.model) {
      params.push(input.model.trim());
      where.push(`lower(a.model_resolved) = lower($${params.length})`);
    }
    if (input.projectId) {
      if (!UUID_RE.test(input.projectId)) throw new ModelPricingError(400, 'INVALID_PROJECT_ID', 'projectId must be a UUID');
      params.push(input.projectId.toLowerCase());
      where.push(`a.project_id = $${params.length}::uuid`);
    }
    if (input.accountId) {
      if (!UUID_RE.test(input.accountId)) throw new ModelPricingError(400, 'INVALID_ACCOUNT_ID', 'accountId must be a UUID');
      params.push(input.accountId.toLowerCase());
      where.push(`a.account_id = $${params.length}::uuid`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const settings = await this.getBillingSettings(client);
      const candidates = await this.loadActiveCandidates(client);

      const runRes = await client.query(
        `INSERT INTO model_price_recalculation_runs (
           requested_by_principal_id, requested_by_handle, reason, scope_filter
         ) VALUES ($1::uuid, $2, $3, $4::jsonb)
         RETURNING *`,
        [
          actor.principalId ?? null,
          actor.handle,
          reason.slice(0, 500),
          JSON.stringify({
            from: input.from ?? null,
            to: input.to ?? null,
            provider: input.provider ?? null,
            api: input.api ?? null,
            model: input.model ?? null,
            projectId: input.projectId ?? null,
            accountId: input.accountId ?? null,
            onlyMissingOrVersion: Boolean(input.onlyMissingOrVersion),
          }),
        ],
      );
      const runId = String(runRes.rows[0].id);

      const rowsRes = await client.query(
        `SELECT a.*,
                COALESCE((SELECT MAX(ep.estimation_version) FROM telemetry_event_price_estimates ep WHERE ep.event_id = a.event_id), 0)::int AS max_ver,
                cur.id AS cur_id,
                cur.price_version_id AS cur_price_version_id,
                cur.pricing_status AS cur_pricing_status,
                cur.estimated_amount AS cur_estimated_amount
           FROM telemetry_usage_attributions a
           LEFT JOIN telemetry_event_price_estimates cur
             ON cur.event_id = a.event_id AND cur.is_current = TRUE
          ${whereSql}
          ORDER BY a.occurred_at ASC, a.event_id ASC`,
        params,
      );

      let evaluated = 0;
      let repriced = 0;
      let unpriced = 0;

      for (const row of rowsRes.rows) {
        evaluated += 1;
        const attr = mapAttributionRow(row);
        const matched = selectMatchingPriceVersion(candidates, attr);
        const calc = evaluateAttributionPrice(attr, matched, settings.billingTimezone);
        if (calc.pricingStatus !== 'priced') unpriced += 1;

        const prevId = row.cur_id ? String(row.cur_id) : null;
        const prevVerId = row.cur_price_version_id ? String(row.cur_price_version_id) : null;
        const prevStatus = row.cur_pricing_status ? String(row.cur_pricing_status) : null;
        const prevAmount = row.cur_estimated_amount !== null && row.cur_estimated_amount !== undefined
          ? formatScaledDecimal(parseDecimalToScaled(row.cur_estimated_amount as string), 8)
          : null;

        if (
          input.onlyMissingOrVersion
          && prevStatus === 'priced'
          && prevVerId === calc.priceVersionId
          && prevAmount === calc.estimatedAmount
        ) {
          continue;
        }
        if (
          prevId !== null
          && prevVerId === calc.priceVersionId
          && prevStatus === calc.pricingStatus
          && prevAmount === calc.estimatedAmount
        ) {
          continue;
        }

        if (prevId) {
          await client.query(
            `UPDATE telemetry_event_price_estimates
                SET is_current = FALSE, superseded_at = NOW()
              WHERE id = $1::uuid`,
            [prevId],
          );
        }

        const nextEstVer = Number(row.max_ver ?? 0) + 1;
        await client.query(
          `INSERT INTO telemetry_event_price_estimates (
             event_id, price_version_id, price_entry_id, recalculation_run_id,
             estimation_version, is_current, pricing_status, currency,
             base_amount, discount_amount, estimated_amount, applied_inputs,
             calculated_by_principal_id
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid,
             $5, TRUE, $6, $7,
             $8::numeric, $9::numeric, $10::numeric, $11::jsonb,
             $12::uuid
           )`,
          [
            attr.eventId,
            calc.priceVersionId,
            calc.priceEntryId,
            runId,
            nextEstVer,
            calc.pricingStatus,
            calc.currency,
            calc.baseAmount,
            calc.discountAmount,
            calc.estimatedAmount,
            JSON.stringify({
              ...calc.appliedInputs,
              recalculationRunId: runId,
              requestedByHandle: actor.handle,
              recalculationReason: reason.slice(0, 500),
              supersedesEstimateId: prevId,
            }),
            actor.principalId ?? null,
          ],
        );
        repriced += 1;
      }

      const finalRunRes = await client.query(
        `UPDATE model_price_recalculation_runs
            SET events_evaluated = $2, events_repriced = $3, events_unpriced = $4
          WHERE id = $1::uuid
          RETURNING *`,
        [runId, evaluated, repriced, unpriced],
      );

      await auditService.record({
        action: 'stats.pricing.recalculated',
        actor,
        resourceType: 'model_price_recalculation_run',
        resourceId: runId,
        metadata: { reason: reason.slice(0, 500), evaluated, repriced, unpriced },
      }, client);

      await client.query('COMMIT');
      return mapRecalcRunRow(finalRunRes.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw mapPgPricingError(err);
    } finally {
      client.release();
    }
  }

  async listRecalculationRuns(limit = 50, offset = 0): Promise<RecalculationRunRecord[]> {
    const safeLimit = Math.min(200, Math.max(1, Math.trunc(limit)));
    const safeOffset = Math.max(0, Math.trunc(offset));
    const res = await this.pool.query(
      `SELECT * FROM model_price_recalculation_runs
        ORDER BY created_at DESC, id DESC
        LIMIT $1 OFFSET $2`,
      [safeLimit, safeOffset],
    );
    return res.rows.map(mapRecalcRunRow);
  }

  async getEventEstimateHistory(eventId: string): Promise<Array<{
    id: string;
    estimationVersion: number;
    isCurrent: boolean;
    priceVersionId: string | null;
    recalculationRunId: string | null;
    pricingStatus: PricingStatus;
    currency: string | null;
    baseAmount: string | null;
    discountAmount: string | null;
    estimatedAmount: string | null;
    appliedInputs: Record<string, unknown>;
    calculatedAt: string;
    supersededAt: string | null;
  }>> {
    if (!UUID_RE.test(eventId)) {
      throw new ModelPricingError(400, 'INVALID_EVENT_ID', 'eventId must be a UUID');
    }
    const res = await this.pool.query(
      `SELECT * FROM telemetry_event_price_estimates
        WHERE event_id = $1::uuid
        ORDER BY estimation_version ASC`,
      [eventId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      estimationVersion: Number(r.estimation_version),
      isCurrent: Boolean(r.is_current),
      priceVersionId: r.price_version_id ? String(r.price_version_id) : null,
      recalculationRunId: r.recalculation_run_id ? String(r.recalculation_run_id) : null,
      pricingStatus: r.pricing_status as PricingStatus,
      currency: r.currency ? String(r.currency) : null,
      baseAmount: r.base_amount !== null && r.base_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(r.base_amount as string), 8)
        : null,
      discountAmount: r.discount_amount !== null && r.discount_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(r.discount_amount as string), 8)
        : null,
      estimatedAmount: r.estimated_amount !== null && r.estimated_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(r.estimated_amount as string), 8)
        : null,
      appliedInputs: (r.applied_inputs as Record<string, unknown>) ?? {},
      calculatedAt: new Date(String(r.calculated_at)).toISOString(),
      supersededAt: r.superseded_at ? new Date(String(r.superseded_at)).toISOString() : null,
    }));
  }
}

function mapAttributionRow(row: Record<string, unknown>): UsageAttributionForPricing {
  return {
    eventId: String(row.event_id),
    occurredAt: new Date(String(row.occurred_at)),
    groupId: row.group_id ? String(row.group_id) : null,
    provider: row.provider ? String(row.provider) : null,
    api: row.api ? String(row.api) : null,
    modelResolved: row.model_resolved ? String(row.model_resolved) : null,
    modelVersion: row.model_version ? String(row.model_version) : null,
    calls: Number(row.calls ?? 1),
    inputTokens: row.input_tokens !== null && row.input_tokens !== undefined ? Number(row.input_tokens) : null,
    outputTokens: row.output_tokens !== null && row.output_tokens !== undefined ? Number(row.output_tokens) : null,
    cachedReadTokens: row.cached_read_tokens !== null && row.cached_read_tokens !== undefined ? Number(row.cached_read_tokens) : null,
    cachedWriteTokens: row.cached_write_tokens !== null && row.cached_write_tokens !== undefined ? Number(row.cached_write_tokens) : null,
    reasoningTokens: row.reasoning_tokens !== null && row.reasoning_tokens !== undefined ? Number(row.reasoning_tokens) : null,
    toolTokens: row.tool_tokens !== null && row.tool_tokens !== undefined ? Number(row.tool_tokens) : null,
    durationMs: row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
    usagePresent: Boolean(row.usage_present),
    durationPresent: Boolean(row.duration_present),
  };
}

function mapRecalcRunRow(row: Record<string, unknown>): RecalculationRunRecord {
  return {
    id: String(row.id),
    requestedByPrincipalId: row.requested_by_principal_id ? String(row.requested_by_principal_id) : null,
    requestedByHandle: String(row.requested_by_handle),
    reason: String(row.reason),
    scopeFilter: (row.scope_filter as Record<string, unknown>) ?? {},
    eventsEvaluated: Number(row.events_evaluated ?? 0),
    eventsRepriced: Number(row.events_repriced ?? 0),
    eventsUnpriced: Number(row.events_unpriced ?? 0),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

function mapPgPricingError(err: unknown): unknown {
  if (err instanceof ModelPricingError) return err;
  const pg = err as { code?: string; message?: string };
  if (pg?.message?.includes('PRICE_INTERVAL_OVERLAP')) {
    return new ModelPricingError(409, 'PRICE_INTERVAL_OVERLAP', 'Effective pricing interval overlaps an existing active version');
  }
  if (pg?.message?.includes('FX_INTERVAL_OVERLAP')) {
    return new ModelPricingError(409, 'FX_INTERVAL_OVERLAP', 'FX rate interval overlaps an existing FX rate');
  }
  if (pg?.message?.includes('IMMUTABLE_PRICE_VERSION')) {
    return new ModelPricingError(409, 'IMMUTABLE_PRICE_VERSION', 'Historical rate versions are immutable');
  }
  if (pg?.code === '23505') {
    return new ModelPricingError(409, 'PRICE_ENTRY_CONFLICT', 'Conflicting price entry or version already exists');
  }
  return err;
}

export const modelPricingService = new ModelPricingService();
