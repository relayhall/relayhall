/**
 * QuotaOverrideService.ts — reading a principal's limits and setting or
 * clearing an override (F7-QUOTA design v1.1 sections 2, 4 and 5; slice S2;
 * card 5908f92c).
 *
 * WHO READS (design 4 and 5). Any credential reads its OWN principal. A login
 * session of an Account reads every principal in its own subtree (its
 * Connectors and their Agents); an administrator login session reads any
 * principal. Every other read answers EXACTLY like an unknown id: the same
 * 404 PRINCIPAL_NOT_FOUND body, so a denied read is concealed as not-found.
 *
 * WHO WRITES (design 4, C1). Writes are human-plane only: a login session with
 * no delegation link; every bearer is refused SESSION_ONLY (an agent can never
 * lift its own limit, and there is no override write on MCP: variance V-F7Q-1).
 *   - A RAISE (a value above the deployment default) is an administrator's act:
 *     an administrator login session (or root) with a single-use step-up bound
 *     to (`quota.override.set`, `<principal>:<quota>`). Anyone else is refused
 *     403 QUOTA_RAISE_NEEDS_ADMINISTRATOR — the owning Account included.
 *   - A LOWER, a 0 (a deliberate stop) or a CLEAR is the owning Account's (the
 *     chain-root Account of the principal) or an administrator's, with no
 *     step-up: it narrows.
 * The approved `principal.quota` change request applies through `applyOverride`
 * below, the same write, so a decided request and the direct act cannot drift.
 *
 * HISTORY (design 2.2). Every set and clear writes an audit row with the
 * before and after values; there is no history table.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { stepUpRequiredError, stepUpService, type StepUpEvidence } from './StepUpService';
import {
  ENFORCED_QUOTA_KEYS, QUOTA_KEYS, RUN_DAILY_COUNT_SQL, quotaResolver, isQuotaKey, requestQuotaStanding,
  type EffectiveLimit, type QuotaKey, type QuotaResolver,
} from './QuotaResolver';

export const QUOTA_OVERRIDE_STEP_UP_ACTION = 'quota.override.set';
export const QUOTA_SCHEMA = 'rh.principal-quotas/1';
export const QUOTA_AUDIT_RESOURCE_TYPE = 'principal';
export const QUOTA_REASON_MAX = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class QuotaOverrideError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'QuotaOverrideError';
  }
}

/** The ONE not-found: an unknown id and a principal the caller may not read answer with these same bytes. */
export function principalNotFound(): QuotaOverrideError {
  return new QuotaOverrideError(404, 'PRINCIPAL_NOT_FOUND', 'No principal with that id is available to you');
}

/** Who is asking, decided from the authentication itself, never from a request parameter. */
export interface QuotaViewer {
  principalId: string;
  /** A login session with no delegation link, acting as a parentless Account. */
  humanSession: boolean;
  /** An administrator login session (root included). */
  administrator: boolean;
}

interface Queryable { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> }

/** The principal's own row and its chain-root Account (null for an unknown id or a Group). */
async function principalFacts(q: Queryable, principalId: string): Promise<{ id: string; kind: string; handle: string; accountId: string } | null> {
  if (!UUID.test(principalId)) return null;
  const row = (await q.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_principal_id, 0 AS depth FROM principals WHERE id = $1::uuid
       UNION ALL
       SELECT p.id, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent_principal_id WHERE up.depth < 8
     )
     SELECT t.id::text AS id, t.kind, t.handle,
            (SELECT up.id::text FROM up WHERE up.parent_principal_id IS NULL ORDER BY up.depth DESC LIMIT 1) AS account_id
       FROM principals t WHERE t.id = $1::uuid`, [principalId])).rows[0];
  if (!row || row.kind === 'group' || !row.account_id) return null;
  return { id: String(row.id), kind: String(row.kind), handle: String(row.handle), accountId: String(row.account_id) };
}

/** May this viewer read this principal's limits? (design 4 and 5) */
async function mayRead(viewer: QuotaViewer, facts: { id: string; accountId: string }): Promise<boolean> {
  if (facts.id.toLowerCase() === viewer.principalId.toLowerCase()) return true;
  if (!viewer.humanSession) return false;
  if (viewer.administrator) return true;
  return facts.accountId.toLowerCase() === viewer.principalId.toLowerCase();
}

export interface QuotaRow extends EffectiveLimit {
  /** What the core counts now, where it counts (null where the quota is not enforced yet). */
  used: number | null;
  /** limit - used, at least 0; null when unlimited or not counted. */
  headroom: number | null;
}

function overrideView(limit: EffectiveLimit): Record<string, unknown> | null {
  const o = limit.override;
  if (!o) return null;
  return {
    limit: o.limitValue, source: o.source, sourceRef: o.sourceRef, reason: o.reason, setBy: o.setBy, setAt: o.setAt,
    expiresAt: o.expiresAt, revision: o.revision, live: o.live,
  };
}

export function quotaRowView(row: QuotaRow): Record<string, unknown> {
  return {
    quota: row.quota, limit: row.limit, source: row.source, expiresAt: row.expiresAt, window: row.window,
    enforced: row.enforced, default: row.default, max: row.max, used: row.used, headroom: row.headroom,
    override: overrideView(row),
  };
}

export class QuotaOverrideService {
  constructor(private readonly resolver: QuotaResolver = quotaResolver) {}

  /** GET /principals/:id/quotas and /principals/me/quotas. */
  async read(viewer: QuotaViewer, principalId: string): Promise<Record<string, unknown>> {
    const facts = await principalFacts(pool, principalId);
    if (!facts || !(await mayRead(viewer, facts))) throw principalNotFound();
    const [limits, standing, runs] = await Promise.all([
      this.resolver.limits(facts.id), requestQuotaStanding(facts.id, pool, this.resolver),
      pool.query(RUN_DAILY_COUNT_SQL, [facts.id]),
    ]);
    const used: Partial<Record<QuotaKey, number>> = {
      request_pending: standing.pending, request_daily: standing.daily, run_daily: Number(runs.rows[0]?.used ?? 0),
    };
    const quotas = QUOTA_KEYS.map((key) => {
      const limit = limits[key];
      const counted = used[key] ?? null;
      const headroom = counted === null || limit.limit === null ? null : Math.max(0, limit.limit - counted);
      return quotaRowView({ ...limit, used: counted, headroom });
    });
    return { schemaVersion: QUOTA_SCHEMA, principalId: facts.id, kind: facts.kind, quotas };
  }

  /**
   * PUT /principals/:id/quotas/:quota. The route has already established the
   * viewer from the authentication. Validation, then the standing, then the
   * write (with the step-up burned in the same transaction for a raise).
   */
  async set(input: {
    viewer: QuotaViewer; principalId: string; quota: string; body: Record<string, unknown>; actor: AuditActor;
  }): Promise<Record<string, unknown>> {
    const { viewer } = input;
    if (!viewer.humanSession) throw sessionOnly('Setting a limit');
    const facts = await principalFacts(pool, input.principalId);
    if (!facts || !(await mayRead(viewer, facts))) throw principalNotFound();
    const quota = admissibleQuota(input.quota);
    const body = input.body ?? {};
    const extra = Object.keys(body).find((key) => !['limit', 'reason', 'expiresAt', 'stepUpToken'].includes(key));
    if (extra) throw new QuotaOverrideError(422, 'UNKNOWN_FIELD', `Unknown field: ${extra}`, { field: extra });
    const limit = admissibleLimit(quota, body.limit, this.resolver);
    const reason = admissibleReason(body.reason);
    const expiresAt = admissibleExpiry(body.expiresAt);
    const raise = isRaise(quota, limit, this.resolver);
    const ownAccount = facts.accountId.toLowerCase() === viewer.principalId.toLowerCase();
    if (raise && !viewer.administrator) {
      throw new QuotaOverrideError(403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR',
        `Raising ${quota} above the deployment default (${String(this.resolver.configuration.defaults[quota])}) is an administrator's act: ask an administrator, or file a principal.quota request`,
        { quota, default: this.resolver.configuration.defaults[quota] });
    }
    if (!raise && !viewer.administrator && !ownAccount) throw principalNotFound();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM principals WHERE id = $1::uuid FOR UPDATE', [facts.id]);
      let stepUp: StepUpEvidence | null = null;
      if (raise) {
        const targetId = `${facts.id}:${quota}`;
        if (typeof body.stepUpToken !== 'string' || body.stepUpToken.length === 0) {
          throw await stepUpRequiredError(viewer.principalId, QUOTA_OVERRIDE_STEP_UP_ACTION, targetId,
            `Raising a limit needs a single-use step-up bound to (${QUOTA_OVERRIDE_STEP_UP_ACTION}, ${targetId})`, client);
        }
        stepUp = await stepUpService.consume(client, {
          token: body.stepUpToken, principalId: viewer.principalId, action: QUOTA_OVERRIDE_STEP_UP_ACTION, targetId,
        });
      }
      const outcome = await applyOverride(client, {
        principalId: facts.id, quota, limit, reason, expiresAt, setBy: viewer.principalId, source: 'manual', sourceRef: null,
        actor: input.actor, evidence: { raise, standing: viewer.administrator ? 'administrator' : 'owner',
          ...(stepUp ? { stepUpTokenId: stepUp.tokenId, stepUpMethod: stepUp.method } : {}) },
      }, this.resolver);
      await client.query('COMMIT');
      return { success: true, principalId: facts.id, ...outcome };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** DELETE /principals/:id/quotas/:quota: back to the next rung. The owning Account or an administrator; no step-up. */
  async clear(input: { viewer: QuotaViewer; principalId: string; quota: string; actor: AuditActor }): Promise<Record<string, unknown>> {
    const { viewer } = input;
    if (!viewer.humanSession) throw sessionOnly('Clearing a limit');
    const facts = await principalFacts(pool, input.principalId);
    if (!facts || !(await mayRead(viewer, facts))) throw principalNotFound();
    const quota = admissibleQuota(input.quota);
    const ownAccount = facts.accountId.toLowerCase() === viewer.principalId.toLowerCase();
    if (!viewer.administrator && !ownAccount) throw principalNotFound();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const before = (await this.resolver.limits(facts.id, client))[quota];
      const deleted = await client.query(
        'DELETE FROM principal_quota_overrides WHERE principal_id = $1::uuid AND quota = $2 RETURNING limit_value', [facts.id, quota]);
      const after = (await this.resolver.limits(facts.id, client))[quota];
      if (deleted.rows.length > 0) {
        await auditService.record({
          action: 'quota.override.clear', actor: input.actor, resourceType: QUOTA_AUDIT_RESOURCE_TYPE, resourceId: facts.id,
          metadata: { quota, before: limitSnapshot(before), after: limitSnapshot(after), standing: viewer.administrator ? 'administrator' : 'owner' },
        }, client);
      }
      await client.query('COMMIT');
      return { success: true, principalId: facts.id, quota, cleared: deleted.rows.length > 0, limit: limitSnapshot(after) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

function sessionOnly(what: string): QuotaOverrideError {
  return new QuotaOverrideError(403, 'SESSION_ONLY',
    `${what} is a login-session act: sign in at the dashboard or run \`relayhall login\`; bearer credentials never perform it (an agent asks with a principal.quota request)`);
}

export function admissibleQuota(raw: unknown): QuotaKey {
  if (!isQuotaKey(raw)) {
    throw new QuotaOverrideError(422, 'QUOTA_UNKNOWN', `quota must be one of ${QUOTA_KEYS.join(', ')}`, { quotas: [...QUOTA_KEYS] });
  }
  if (!ENFORCED_QUOTA_KEYS.includes(raw)) {
    throw new QuotaOverrideError(422, 'QUOTA_NOT_ENFORCED',
      `${raw} is not counted by the core yet (it is enforced from a later F7-QUOTA slice); an override for it is refused so a stored limit never misleads`,
      { quota: raw, enforced: [...ENFORCED_QUOTA_KEYS] });
  }
  return raw;
}

export function admissibleLimit(quota: QuotaKey, raw: unknown, resolver: QuotaResolver = quotaResolver): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new QuotaOverrideError(422, 'QUOTA_OVERRIDE_INVALID', 'limit must be a whole number, 0 or more (0 refuses every new act)');
  }
  const max = resolver.configuration.max[quota];
  if (raw > max) {
    throw new QuotaOverrideError(422, 'QUOTA_OVERRIDE_OUT_OF_BOUNDS', `${quota} may be set to at most ${max} on this deployment`, { quota, max });
  }
  return raw;
}

export function admissibleReason(raw: unknown): string {
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (reason.length < 1 || reason.length > QUOTA_REASON_MAX) {
    throw new QuotaOverrideError(422, 'QUOTA_OVERRIDE_INVALID', `reason is required, 1 to ${QUOTA_REASON_MAX} characters`);
  }
  return reason;
}

export function admissibleExpiry(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const at = typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (!Number.isFinite(at) || at <= Date.now()) {
    throw new QuotaOverrideError(422, 'QUOTA_OVERRIDE_INVALID', 'expiresAt must be an ISO 8601 time in the future');
  }
  return new Date(at).toISOString();
}

/** A raise is a value above the deployment default (design 4, C1); an unlimited default is never raised. */
export function isRaise(quota: QuotaKey, limit: number, resolver: QuotaResolver = quotaResolver): boolean {
  const fallback = resolver.configuration.defaults[quota];
  return fallback !== null && limit > fallback;
}

// ── A Warrant's agentQuota (design 2.3 and 4, C1; slice S3) ──────────────────

export type AgentQuota = Partial<Record<QuotaKey, number>>;

/**
 * Validate a Warrant's `agentQuota` (set on creation, by the AZ-A13 in-place
 * edit, or through Blueprint setup): an object whose keys are the quotas the
 * core counts and whose values pass the same bounds as an override. An unknown
 * key is refused 422 UNKNOWN_FIELD, a value out of bounds 422
 * QUOTA_OVERRIDE_OUT_OF_BOUNDS, and a quota the core does not count yet 422
 * QUOTA_NOT_ENFORCED (a stored value never misleads). `null` means no values.
 * The answer is canonical: keys in QUOTA_KEYS order.
 */
export function admissibleAgentQuota(raw: unknown, resolver: QuotaResolver = quotaResolver): AgentQuota {
  if (raw === null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new QuotaOverrideError(422, 'QUOTA_OVERRIDE_INVALID', 'agentQuota must be an object of quota: limit pairs');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  const unknown = entries.map(([key]) => key).filter((key) => !isQuotaKey(key)).sort();
  if (unknown.length > 0) {
    throw new QuotaOverrideError(422, 'UNKNOWN_FIELD', `Unknown field: agentQuota.${unknown[0]}`, { field: `agentQuota.${unknown[0]}` });
  }
  const out: AgentQuota = {};
  for (const key of QUOTA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    admissibleQuota(key);
    out[key] = admissibleLimit(key, (raw as Record<string, unknown>)[key], resolver);
  }
  return out;
}

/** A stored `agent_quota` read back as the canonical object (a malformed value reads as no values). */
export function storedAgentQuota(raw: unknown): AgentQuota {
  const value = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
  const out: AgentQuota = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const key of QUOTA_KEYS) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[key] = v;
  }
  return out;
}

/**
 * The keys an agentQuota change RAISES (design 4, C1): a value above the
 * deployment default that is new or higher than the value before. Lowering a
 * value that stays above the default is not a raise (the owning Account may
 * always lower). An unlimited default is never raised.
 */
export function agentQuotaRaises(before: AgentQuota, after: AgentQuota, resolver: QuotaResolver = quotaResolver): QuotaKey[] {
  return QUOTA_KEYS.filter((key) => {
    const fallback = resolver.configuration.defaults[key];
    const next = after[key];
    if (fallback === null || next === undefined || next <= fallback) return false;
    const prior = before[key];
    return prior === undefined || next > prior;
  });
}

/** The ONE refusal of a raise by someone who is not an administrator (design 4, C1). */
export function quotaRaiseNeedsAdministrator(keys: QuotaKey[], resolver: QuotaResolver = quotaResolver): QuotaOverrideError {
  const named = keys.map((key) => `${key} (default ${String(resolver.configuration.defaults[key])})`).join(', ');
  return new QuotaOverrideError(403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR',
    `Raising ${named} above the deployment default is an administrator's act: ask an administrator, or file a principal.quota request`,
    { quotas: keys });
}

export function limitSnapshot(limit: EffectiveLimit): Record<string, unknown> {
  return { limit: limit.limit, source: limit.source, expiresAt: limit.expiresAt };
}

/**
 * THE write (design 2.2): upsert the one row, a fresh revision, and the audit
 * row with before and after. Used by the direct act and by the approved
 * principal.quota change request, inside the caller's transaction.
 */
export async function applyOverride(client: PoolClient, input: {
  principalId: string; quota: QuotaKey; limit: number; reason: string; expiresAt: string | null; setBy: string;
  source: 'manual' | 'warrant' | 'blueprint'; sourceRef: string | null; actor: AuditActor; evidence: Record<string, unknown>;
}, resolver: QuotaResolver = quotaResolver): Promise<Record<string, unknown>> {
  const before = (await resolver.limits(input.principalId, client))[input.quota];
  const written = (await client.query(
    `INSERT INTO principal_quota_overrides (principal_id, quota, limit_value, source, source_ref, reason, set_by, set_at, expires_at, revision)
     VALUES ($1::uuid, $2, $3, $4, $5::uuid, $6, $7::uuid, now(), $8::timestamptz, gen_random_uuid())
     ON CONFLICT (principal_id, quota) DO UPDATE SET
       limit_value = EXCLUDED.limit_value, source = EXCLUDED.source, source_ref = EXCLUDED.source_ref, reason = EXCLUDED.reason,
       set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at, expires_at = EXCLUDED.expires_at, revision = EXCLUDED.revision
     RETURNING revision::text AS revision`,
    [input.principalId, input.quota, input.limit, input.source, input.sourceRef, input.reason.slice(0, QUOTA_REASON_MAX),
      input.setBy, input.expiresAt])).rows[0];
  const after = (await resolver.limits(input.principalId, client))[input.quota];
  await auditService.record({
    action: 'quota.override.set', actor: input.actor, resourceType: QUOTA_AUDIT_RESOURCE_TYPE, resourceId: input.principalId,
    metadata: {
      quota: input.quota, before: limitSnapshot(before), after: limitSnapshot(after), source: input.source,
      sourceRef: input.sourceRef, expiresAt: input.expiresAt, revision: written.revision, ...input.evidence,
    },
  }, client);
  return { quota: input.quota, limit: limitSnapshot(after), revision: String(written.revision), before: limitSnapshot(before) };
}

export const quotaOverrideService = new QuotaOverrideService();
