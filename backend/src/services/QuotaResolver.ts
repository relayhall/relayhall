/**
 * QuotaResolver.ts — the ONE place the core decides a principal's limit
 * (F7-QUOTA design v1.1 sections 1.2, 2.3 and 3; slice S2; card 5908f92c;
 * owner ruling E179(2)).
 *
 * PRECEDENCE (design 1.2). The effective limit of principal P for quota k is
 * the first of:
 *   1. P's own override for k (`principal_quota_overrides`), when not expired;
 *   2. for an Agent: its Warrant's `agent_quota[k]` (read live: a Warrant edit
 *      takes effect at once);
 *   3. the deployment default (the environment constants that held before).
 * There is no inheritance from a Connector to its Agents: the counters are per
 * principal. An expired override falls back to the next rung; nothing deletes
 * it. With no override row and no Warrant value every limit is the default,
 * so behaviour is byte-identical to the time before this file.
 *
 * THE REQUEST QUOTA (design 3.1). The three filing doors — the mint request
 * (`ApprovalService.request`), the access request (`ApprovalService`'s
 * `assertRequestQuota`) and the session door (`ChangeRequestService`'s
 * `assertQuota`) — and the approval view's counters call
 * `requestQuotaStanding` below, the one copy of the count. The count's SQL
 * keeps the one-act exclusion of AZ-A13 N14 (E179(1)) byte for byte. It counts
 * and then inserts without a lock, as before: the accepted overshoot is at
 * most the number of concurrent filings by the same principal, less one
 * (design 3.5; an anti-flood limit, not a security ceiling).
 *
 * BOUNDS (design 2.3). Read once at module load. An override above its bound
 * is refused 422 QUOTA_OVERRIDE_OUT_OF_BOUNDS. A value above the DEFAULT is a
 * raise, which only an administrator makes (design 4, C1); the authority rule
 * lives in QuotaOverrideService, not here.
 *
 * ENFORCED. The request quota (`request_pending`, `request_daily`) from slice
 * S2; `run_daily` from slice S3 (counted at the Warrant mint door under the
 * minting Connector's row lock, `runDailyStanding` below). The two knowledge
 * ceilings are enforced from slice S4; until then the resolver reports them
 * (unlimited by default) and the override door refuses to store a value that
 * would not bite (QUOTA_NOT_ENFORCED).
 */
import { pool } from '../db/connection';

export const QUOTA_KEYS = [
  'request_pending', 'request_daily', 'run_daily', 'knowledge_proposals_daily', 'knowledge_commits_daily',
] as const;
export type QuotaKey = (typeof QUOTA_KEYS)[number];

/** The quotas the core counts and refuses on (S2: the request quota; S3: the run rate). */
export const ENFORCED_QUOTA_KEYS: readonly QuotaKey[] = ['request_pending', 'request_daily', 'run_daily'];

export function isQuotaKey(value: unknown): value is QuotaKey {
  return typeof value === 'string' && (QUOTA_KEYS as readonly string[]).includes(value);
}

/** The window each quota counts over (design 1.1 and 9 Q6). */
export const QUOTA_WINDOWS: Readonly<Record<QuotaKey, string>> = Object.freeze({
  request_pending: 'open now',
  request_daily: 'rolling 24 hours',
  run_daily: 'rolling 24 hours',
  knowledge_proposals_daily: 'UTC day',
  knowledge_commits_daily: 'UTC day',
});

export interface QuotaConfig {
  /** The deployment default; null = unlimited. */
  readonly defaults: Readonly<Record<QuotaKey, number | null>>;
  /** The highest value an override (or a Warrant value) may carry. */
  readonly max: Readonly<Record<QuotaKey, number>>;
}

function intFrom(raw: string | undefined, fallback: number | null, min: number, max: number): number | null {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/**
 * The deployment's quota configuration (design 2.3). The two request defaults
 * keep the environment variables they always had, with the same fallback
 * (`Number(env || 5)` and `Number(env || 20)`).
 */
export function quotaConfig(env: NodeJS.ProcessEnv = process.env): QuotaConfig {
  const maxPending = intFrom(env.RELAYHALL_QUOTA_OVERRIDE_MAX_PENDING, 50, 0, 1000) as number;
  const maxDaily = intFrom(env.RELAYHALL_QUOTA_OVERRIDE_MAX_DAILY, 500, 0, 100000) as number;
  return Object.freeze({
    defaults: Object.freeze({
      request_pending: Number(env.RELAYHALL_APPROVAL_QUOTA_PENDING || 5),
      request_daily: Number(env.RELAYHALL_APPROVAL_QUOTA_DAILY || 20),
      run_daily: intFrom(env.RELAYHALL_QUOTA_RUN_DAILY_DEFAULT, null, 0, 100000),
      knowledge_proposals_daily: intFrom(env.RELAYHALL_QUOTA_KNOWLEDGE_PROPOSALS_DAILY_DEFAULT, null, 0, 100000),
      knowledge_commits_daily: intFrom(env.RELAYHALL_QUOTA_KNOWLEDGE_COMMITS_DAILY_DEFAULT, null, 0, 400),
    }),
    max: Object.freeze({
      request_pending: maxPending,
      request_daily: maxDaily,
      run_daily: maxDaily,
      knowledge_proposals_daily: maxDaily,
      knowledge_commits_daily: 400,
    }),
  });
}

/** Read once at boot (design 2.3). */
export const QUOTA_CONFIG: QuotaConfig = quotaConfig();

export type LimitSource = 'override' | 'warrant' | 'default';

export interface OverrideRow {
  quota: QuotaKey;
  limitValue: number;
  source: 'manual' | 'warrant' | 'blueprint';
  sourceRef: string | null;
  reason: string;
  setBy: string | null;
  setAt: string;
  expiresAt: string | null;
  revision: string;
  live: boolean;
}

export interface EffectiveLimit {
  quota: QuotaKey;
  /** The limit in force; null = unlimited. */
  limit: number | null;
  source: LimitSource;
  /** When the rung in force stops applying (an override's expiry), or null. */
  expiresAt: string | null;
  window: string;
  enforced: boolean;
  default: number | null;
  max: number;
  /** The override row, live or expired, when one is stored. */
  override: OverrideRow | null;
}

/** A Warrant's `agent_quota` value for one key, or undefined when it names none (a malformed value is ignored). */
export function warrantValue(agentQuota: unknown, key: QuotaKey): number | undefined {
  if (!agentQuota || typeof agentQuota !== 'object' || Array.isArray(agentQuota)) return undefined;
  const value = (agentQuota as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * THE precedence (design 1.2), pure. `override` is the stored row (it applies
 * only while live), `agentQuota` the Warrant's object (null for a principal
 * that is not an Agent minted under a Warrant).
 */
export function resolveLimit(
  key: QuotaKey, override: OverrideRow | null, agentQuota: unknown, config: QuotaConfig = QUOTA_CONFIG,
): EffectiveLimit {
  const base = {
    quota: key, window: QUOTA_WINDOWS[key], enforced: ENFORCED_QUOTA_KEYS.includes(key),
    default: config.defaults[key], max: config.max[key], override,
  };
  if (override && override.live) {
    return { ...base, limit: override.limitValue, source: 'override', expiresAt: override.expiresAt };
  }
  const fromWarrant = agentQuota === null ? undefined : warrantValue(agentQuota, key);
  if (fromWarrant !== undefined) {
    return { ...base, limit: fromWarrant, source: 'warrant', expiresAt: null };
  }
  return { ...base, limit: config.defaults[key], source: 'default', expiresAt: null };
}

interface Queryable { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> }

const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(value as string).toISOString());

/** The stored override rows of one principal (live and expired), keyed by quota. */
export async function overrideRowsOf(q: Queryable, principalId: string): Promise<Map<QuotaKey, OverrideRow>> {
  const rows = (await q.query(
    `SELECT quota, limit_value, source, source_ref::text AS source_ref, reason, set_by::text AS set_by, set_at, expires_at,
            revision::text AS revision, (expires_at IS NULL OR expires_at > now()) AS live
       FROM principal_quota_overrides WHERE principal_id = $1::uuid`, [principalId])).rows;
  const out = new Map<QuotaKey, OverrideRow>();
  for (const row of rows) {
    if (!isQuotaKey(row.quota)) continue;
    out.set(row.quota, {
      quota: row.quota, limitValue: Number(row.limit_value), source: row.source, sourceRef: row.source_ref ?? null,
      reason: String(row.reason), setBy: row.set_by ?? null, setAt: iso(row.set_at) as string, expiresAt: iso(row.expires_at),
      revision: String(row.revision), live: Boolean(row.live),
    });
  }
  return out;
}

/** The Warrant rung's object for an Agent minted under a Warrant, else null (no rung). */
async function agentQuotaOf(q: Queryable, principalId: string): Promise<unknown> {
  const row = (await q.query(
    `SELECT w.agent_quota FROM principals p JOIN warrants w ON w.id = p.minted_under_warrant_id
      WHERE p.id = $1::uuid AND p.kind = 'agent'`, [principalId])).rows[0];
  return row ? row.agent_quota : null;
}

export class QuotaResolver {
  constructor(private readonly config: QuotaConfig = QUOTA_CONFIG) {}

  get configuration(): QuotaConfig { return this.config; }

  /** Every quota's effective limit for one principal (design 1.2). */
  async limits(principalId: string, q: Queryable = pool): Promise<Record<QuotaKey, EffectiveLimit>> {
    const [overrides, agentQuota] = await Promise.all([overrideRowsOf(q, principalId), agentQuotaOf(q, principalId)]);
    const out = {} as Record<QuotaKey, EffectiveLimit>;
    for (const key of QUOTA_KEYS) out[key] = resolveLimit(key, overrides.get(key) ?? null, agentQuota, this.config);
    return out;
  }

  async limit(principalId: string, key: QuotaKey, q: Queryable = pool): Promise<EffectiveLimit> {
    return (await this.limits(principalId, q))[key];
  }
}

export const quotaResolver = new QuotaResolver();

// ── The request quota: one count, one decision, for all three doors ─────────

/**
 * The per-requester count, every kind together, with the AZ-A13 N14 one-act
 * exclusion. The SQL text is the one the three doors each carried before
 * (folded here so the repair is the class, not the coordinate).
 */
export const REQUEST_QUOTA_COUNT_SQL = `SELECT
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE requested_at > NOW() - INTERVAL '24 hours')::int AS daily
       FROM approvals WHERE requester_principal_id = $1
         AND NOT (kind = 'authority-edit' AND COALESCE(session_evidence->>'door', '') = 'one-act')`;

export interface RequestQuotaStanding {
  pending: number;
  daily: number;
  limits: { request_pending: EffectiveLimit; request_daily: EffectiveLimit };
  /** The first quota reached (pending before daily), or null. */
  exceeded: 'request_pending' | 'request_daily' | null;
}

const reached = (used: number, limit: number | null): boolean => limit !== null && used >= limit;

export async function requestQuotaStanding(requesterId: string, q: Queryable = pool, resolver: QuotaResolver = quotaResolver): Promise<RequestQuotaStanding> {
  const counts = (await q.query(REQUEST_QUOTA_COUNT_SQL, [requesterId])).rows[0] ?? {};
  const pending = Number(counts.pending ?? 0);
  const daily = Number(counts.daily ?? 0);
  const all = await resolver.limits(requesterId, q);
  const limits = { request_pending: all.request_pending, request_daily: all.request_daily };
  const exceeded = reached(pending, limits.request_pending.limit) ? 'request_pending'
    : reached(daily, limits.request_daily.limit) ? 'request_daily' : null;
  return { pending, daily, limits, exceeded };
}

/**
 * What a request-quota refusal body carries (design 1.3 "Record"): the
 * caller's own counts and limits only, and why the limit is what it is. The
 * pre-S2 fields (`pending`, `daily`, `quotaPending`, `quotaDaily`) keep their
 * names and now carry the effective limits.
 */
export function requestQuotaRefusalDetail(standing: RequestQuotaStanding): Record<string, unknown> {
  const quota = standing.exceeded ?? 'request_pending';
  const limit = standing.limits[quota];
  return {
    pending: standing.pending, daily: standing.daily,
    quotaPending: standing.limits.request_pending.limit, quotaDaily: standing.limits.request_daily.limit,
    quota, limit: limit.limit, used: quota === 'request_pending' ? standing.pending : standing.daily,
    window: limit.window, source: limit.source,
  };
}

// ── The run rate (design 3.2, slice S3) ──────────────────────────────────────

/**
 * The Agents one minting principal (a Connector) brought into being in the
 * last 24 hours, whatever the door: every Agent's parent is the acting
 * credential's principal (AZ-RT5), and an Agent is never deleted, so the
 * principals rows are the mint rows.
 */
export const RUN_DAILY_COUNT_SQL = `SELECT COUNT(*)::int AS used FROM principals
        WHERE parent_principal_id = $1::uuid AND kind = 'agent' AND created_at > NOW() - INTERVAL '24 hours'`;

export interface RunDailyStanding {
  used: number;
  limit: EffectiveLimit;
  exceeded: boolean;
}

/**
 * The minting principal's run rate. The caller holds the minting Connector's
 * row lock (design 3.2, C2) before it calls this, so two mints under two
 * Warrants of one Connector cannot both pass the count.
 */
export async function runDailyStanding(minterId: string, q: Queryable = pool, resolver: QuotaResolver = quotaResolver): Promise<RunDailyStanding> {
  const limit = await resolver.limit(minterId, 'run_daily', q);
  const used = Number((await q.query(RUN_DAILY_COUNT_SQL, [minterId])).rows[0]?.used ?? 0);
  return { used, limit, exceeded: reached(used, limit.limit) };
}

/** What a run-rate refusal body carries: the caller's own count and limit, and why. */
export function runDailyRefusalDetail(standing: RunDailyStanding): Record<string, unknown> {
  return {
    quota: 'run_daily', limit: standing.limit.limit, used: standing.used, window: standing.limit.window, source: standing.limit.source,
  };
}

// ── Metrics (design 1.3 "Signal"): totals by quota and code, never a principal ──

const REFUSALS = new Map<string, number>();

/** Count one quota refusal. Labels are the fixed quota and code vocabularies only. */
export function recordQuotaRefusal(quota: QuotaKey, code: string): void {
  if (!/^[A-Z][A-Z_]{1,63}$/.test(code)) return;
  const key = `${quota}\u0000${code}`;
  REFUSALS.set(key, (REFUSALS.get(key) ?? 0) + 1);
}

export function quotaRefusalCounts(): Array<{ quota: QuotaKey; code: string; value: number }> {
  return [...REFUSALS.entries()].map(([key, value]) => {
    const [quota, code] = key.split('\u0000');
    return { quota: quota as QuotaKey, code, value };
  }).sort((a, b) => (a.quota + a.code).localeCompare(b.quota + b.code));
}

export function resetQuotaRefusalCountsForTests(): void { REFUSALS.clear(); }
