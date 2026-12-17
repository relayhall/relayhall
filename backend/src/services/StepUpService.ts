// StepUpService.ts — single-use elevation tokens (RH-P3.AZ-S3; AUTHZ
// design 4d961e37 §7.6, AZ-23, T16).
//
// A step-up token is SHORT-LIVED (5 minutes), SINGLE-USE, and bound to ONE
// named action + target object id. It is minted only after the caller has
// proven itself again — password re-entry (`method = 'password'`), or, for an
// Account whose proof is its Identity provider, a fresh re-authentication
// there bound to the same Account, action and target (`method = 'oidc'`,
// card a3e76724; `POST /auth/step-up` then `/auth/step-up/collect`) — and
// burned by the consuming endpoint in the same transaction as the elevated
// act. The consumer neither knows nor cares which proof minted it; it records
// the method in its own audit evidence.
// Step-up authorizes the ACT — it never widens any ceiling (§5.2 rule 1).
import crypto from 'crypto';
import { pool } from '../db/connection';
import { logCaughtFailure } from '../utils/secretSafeLog';
import type { StepUpMethod } from './stepUpMethods';
import { currentCliHandoff } from '../utils/cliHandoffContext';
import { STEP_UP_GRACE_SECONDS } from '../utils/stepUpGrace';
import { currentGatewayOboContext } from '../utils/gatewayOboContext';

const STEP_UP_TTL_MS = 5 * 60 * 1000;

/**
 * W95 (card 0ea090b2; design v1.4 sections 3.4, 8.1; owner ruling E988): what
 * a consumed token proved. An interactive token answers `{ tokenId, method }`
 * exactly as before; a derived (`grace` or `batch`) token adds its provenance,
 * its anchor and its sign-in instant, so no derived decision ever reads as a
 * bare password or oidc proof.
 */
export interface StepUpEvidence {
  tokenId: string;
  method: string;
  provenance?: 'grace' | 'batch';
  sourceTokenId?: string | null;
  authenticatedAt?: string;
  /**
   * E1425 (design v0.2 Change 2, D3; migration 233): a batch token's manifest
   * hash, read from its own row, so each decision's audit row names the batch
   * it came from. Present on batch evidence only (null for a batch row minted
   * before migration 233).
   */
  manifestHash?: string | null;
}

/** The binding facts of a derived token the consumer re-checks on its own row (never recorded as evidence). */
export interface DerivedStepUpBinding {
  provenance: 'grace' | 'batch';
  shownDigest: string;
  sessionId: string | null;
  /** The device key of the sign-in the token was derived from (round-1 N1: re-checked at the spend). */
  deviceKey: string | null;
  /** `authenticated_at` as PostgreSQL wrote it, for comparisons made in SQL. */
  authenticatedAt: string;
}

const DERIVED_BINDINGS = new WeakMap<StepUpEvidence, DerivedStepUpBinding>();

/** The derived binding of evidence `consume` returned, or null for an interactive token. */
export function derivedBindingOf(evidence: unknown): DerivedStepUpBinding | null {
  return evidence && typeof evidence === 'object' ? DERIVED_BINDINGS.get(evidence as StepUpEvidence) ?? null : null;
}

/** The newest interactive `approval.decide` sign-in of an Account in one session (design G2-G4). */
export interface GraceAnchor {
  id: string;
  method: string;
  authenticatedAt: string;
  deviceKey: string | null;
  /** `now() < authenticated_at + 120 s` on the database clock. */
  live: boolean;
  expiresAt: string;
}

/** 120 s from the sign-in itself (design G4); the SQL below uses it through a bind parameter. */
const GRACE_WINDOW_SECONDS = STEP_UP_GRACE_SECONDS;

/**
 * Card 7a99d63e (SU-13, SU-14): what a refused consumer tells the caller to
 * step up FOR, in the vocabulary of the OAuth 2.0 Step-Up Authentication
 * Challenge (RFC 9470: `insufficient_user_authentication`, `max_age`).
 *
 * RelayHall borrows the vocabulary, not the protocol: its step-up consumers
 * are session-authenticated owner-plane routes, so the challenge rides the
 * JSON body of the existing `403 STEP_UP_REQUIRED` (never a 401, which the
 * dashboard reads as a dead session) and no `WWW-Authenticate` header is
 * sent. It carries no capability: `action` and `targetId` are the binding the
 * caller's own act just tried, and `max_age` is the freshness RelayHall
 * enforces on every step-up (always 0: `auth_time` no earlier than the
 * request).
 *
 * Card 72b8fb97 (SU-14's `methods` member): `methods` is which proofs the
 * CALLER's own Account can give, the same set `GET /auth/step-up/methods`
 * answers (`stepUpMethodsFor`, one decision). It describes the caller only,
 * and is absent only when that lookup itself failed: the refusal is the
 * same `403 STEP_UP_REQUIRED` either way, and the dashboard still asks the
 * methods route. `acr_values` joins when the strength slice ships.
 */
export interface StepUpChallenge {
  error: 'insufficient_user_authentication';
  action: string;
  targetId: string;
  max_age: 0;
  methods?: StepUpMethod[];
}

export class StepUpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly challenge: StepUpChallenge | null = null,
  ) {
    super(message);
    this.name = 'StepUpError';
  }
}

/**
 * The `stepUp` member a route sender spreads into a `STEP_UP_REQUIRED` body,
 * or nothing. Read only from a typed `StepUpError`, never from a caught
 * value's text.
 */
export function stepUpChallengeBody(e: unknown): { stepUp?: StepUpChallenge } {
  return e instanceof StepUpError && e.challenge ? { stepUp: e.challenge } : {};
}

/**
 * The SU-14 challenge for `principalId`'s act on (`action`, `targetId`).
 * Never throws: a failed methods lookup is logged and leaves `methods` out,
 * so a refusal can never become a different answer because of it.
 */
export async function stepUpChallengeFor(
  principalId: string, action: string, targetId: string, queryable?: StepUpQueryable,
): Promise<StepUpChallenge> {
  const challenge: StepUpChallenge = { error: 'insufficient_user_authentication', action, targetId, max_age: 0 };
  try {
    // Required lazily: the methods decision reaches the Identity-provider
    // services, which this low-level store must not load at import time.
    const { stepUpMethodsFor } = require('./stepUpMethods') as typeof import('./stepUpMethods');
    const { methods } = await stepUpMethodsFor({
      principalId,
      localAdministratorPasswordConfigured: Boolean(process.env.DASHBOARD_PASSWORD_HASH),
      // Review r1 (card 72b8fb97): on the consumer's held client, so the
      // challenge never waits for a second pool connection while the act
      // holds its own and its row locks. Plain reads; the act is refused
      // and rolled back by its owner either way.
      ...(queryable ? { queryable } : {}),
    });
    challenge.methods = methods;
  } catch (e) {
    logCaughtFailure('[StepUp] challenge methods lookup failed:', e);
  }
  return challenge;
}

/** A `403 STEP_UP_REQUIRED` carrying the SU-14 challenge, for a consumer that
 * refuses before it reaches `consume` (no token was presented at all). */
export async function stepUpRequiredError(
  principalId: string, action: string, targetId: string, message: string, queryable?: StepUpQueryable,
): Promise<StepUpError> {
  return new StepUpError(403, 'STEP_UP_REQUIRED', message, await stepUpChallengeFor(principalId, action, targetId, queryable));
}

/** The client a step-up consumer holds (its transaction's, or the pool). */
export type StepUpQueryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * SHA-256 lookup digest for 256-bit CSPRNG `rhsu_...` step-up tokens.
 * Never used for human passwords (login/step-up password checks use bcrypt).
 */
function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class StepUpService {
  /** Mint after the CALLER has re-proven the password (the route verifies
   * it before calling). Returns the one-time token value. */
  async mint(principalId: string, action: string, targetId: string, method: 'password' | 'oidc'): Promise<{ token: string; tokenId: string; expiresAt: string }> {
    const token = `rhsu_${crypto.randomBytes(32).toString('base64url')}`;
    const expiresAt = new Date(Date.now() + STEP_UP_TTL_MS);
    const result = await pool.query(
      `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [hashToken(token), principalId, action, targetId, method, expiresAt.toISOString()],
    );
    return { token, tokenId: String(result.rows[0].id), expiresAt: expiresAt.toISOString() };
  }

  /**
   * W95 G2-G4 (design section 3.3 item 1): mark an interactive approval.decide
   * token as a grace anchor, with the stored session, the device key and the
   * sign-in instant. `authenticatedAt` is `'now'` for a password (the database
   * clock of this statement) or the SQL text of the SSO sign-in instant. Only
   * an interactive row with no hand-off can be marked.
   */
  async markAnchor(tokenId: string, input: { sessionId: string; deviceKey: string; authenticatedAt: 'now' | string }): Promise<void> {
    await pool.query(
      `UPDATE step_up_tokens
          SET session_id = $2::uuid, device_key = $3,
              authenticated_at = CASE WHEN $4::text = 'now' THEN now() ELSE $4::timestamptz END
        WHERE id = $1::uuid AND provenance = 'interactive' AND handoff_id IS NULL AND action = 'approval.decide'`,
      [tokenId, input.sessionId, input.deviceKey, input.authenticatedAt],
    );
  }

  /**
   * W95 G2-G4: the newest eligible anchor for (Account, session): interactive,
   * bound to no hand-off, carrying its sign-in instant, for `approval.decide`.
   * Grace and batch rows are never anchors, so grace never chains.
   */
  async findGraceAnchor(principalId: string, sessionId: string): Promise<GraceAnchor | null> {
    const result = await pool.query(
      `SELECT id::text AS id, method, authenticated_at::text AS authenticated_at, device_key,
              now() < authenticated_at + make_interval(secs => $3) AS live,
              (authenticated_at + make_interval(secs => $3)) AS grace_expires_at
         FROM step_up_tokens
        WHERE principal_id = $1::uuid AND session_id = $2::uuid
          AND provenance = 'interactive' AND handoff_id IS NULL
          AND authenticated_at IS NOT NULL AND action = 'approval.decide'
        ORDER BY authenticated_at DESC
        LIMIT 1`,
      [principalId, sessionId, GRACE_WINDOW_SECONDS],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: String(row.id), method: String(row.method), authenticatedAt: String(row.authenticated_at),
      deviceKey: row.device_key ? String(row.device_key) : null, live: row.live === true,
      expiresAt: new Date(row.grace_expires_at).toISOString(),
    };
  }

  /**
   * W95 G4: mint ONE grace token from an anchor, in one SQL statement. The
   * anchor predicate is re-checked here, and `expires_at` is
   * `least(now() + 5 min, authenticated_at + 120 s)`: the database clock, never
   * the process clock. Null when the anchor no longer qualifies.
   */
  async mintDerived(input: {
    anchorId: string; principalId: string; sessionId: string; targetId: string; deviceKey: string; shownDigest: string;
  }): Promise<{ token: string; tokenId: string; expiresAt: string; authenticatedAt: string; method: string } | null> {
    const token = `rhsu_${crypto.randomBytes(32).toString('base64url')}`;
    const result = await pool.query(
      `INSERT INTO step_up_tokens
         (token_hash, principal_id, action, target_id, method, expires_at,
          provenance, authenticated_at, source_token_id, session_id, device_key, shown_digest)
       SELECT $1, a.principal_id, 'approval.decide', $4, a.method,
              least(now() + interval '5 minutes', a.authenticated_at + make_interval(secs => $8)),
              'grace', a.authenticated_at, a.id, a.session_id, $6, $7
         FROM step_up_tokens a
        WHERE a.id = $2::uuid AND a.principal_id = $3::uuid AND a.session_id = $5::uuid
          AND a.provenance = 'interactive' AND a.handoff_id IS NULL
          AND a.authenticated_at IS NOT NULL AND a.action = 'approval.decide'
          AND now() < a.authenticated_at + make_interval(secs => $8)
       RETURNING id::text AS id, expires_at, authenticated_at::text AS authenticated_at, method`,
      [hashToken(token), input.anchorId, input.principalId, input.targetId, input.sessionId, input.deviceKey,
        input.shownDigest, GRACE_WINDOW_SECONDS],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      token, tokenId: String(row.id), expiresAt: new Date(row.expires_at).toISOString(),
      authenticatedAt: String(row.authenticated_at), method: String(row.method),
    };
  }

  /**
   * W95 section 4.4 item 2: one batch token per manifest item, each bound to
   * (`approval.decide`, approvalId) with the item's shown digest, the session
   * and the sign-in instant; 5-minute TTL on the database clock. One statement,
   * so the batch is minted whole or not at all. E1425 (D3, migration 233):
   * every token of the sign-in also carries the manifest hash it was bound to.
   */
  async mintBatch(input: {
    principalId: string; sessionId: string; method: 'password' | 'oidc'; authenticatedAt: 'now' | string;
    deviceKey: string; manifestHash: string;
    items: ReadonlyArray<{ approvalId: string; shownDigest: string }>;
  }): Promise<Array<{ approvalId: string; token: string; tokenId: string; expiresAt: string }>> {
    const tokens = input.items.map(() => `rhsu_${crypto.randomBytes(32).toString('base64url')}`);
    const result = await pool.query(
      `INSERT INTO step_up_tokens
         (token_hash, principal_id, action, target_id, method, expires_at,
          provenance, authenticated_at, session_id, shown_digest, device_key, manifest_hash)
       SELECT h.token_hash, $1::uuid, 'approval.decide', h.target_id, $3, now() + interval '5 minutes',
              'batch', CASE WHEN $4::text = 'now' THEN now() ELSE $4::timestamptz END, $2::uuid, h.shown_digest, $8, $9
         FROM unnest($5::text[], $6::text[], $7::text[]) AS h(token_hash, target_id, shown_digest)
       RETURNING id::text AS id, target_id, expires_at`,
      [input.principalId, input.sessionId, input.method, input.authenticatedAt,
        tokens.map(hashToken), input.items.map((i) => i.approvalId), input.items.map((i) => i.shownDigest), input.deviceKey,
        input.manifestHash],
    );
    const byTarget = new Map(result.rows.map((r) => [String(r.target_id), r]));
    return input.items.map((item, index) => {
      const row = byTarget.get(item.approvalId);
      if (!row) throw new Error('batch step-up mint lost an item');
      return { approvalId: item.approvalId, token: tokens[index], tokenId: String(row.id), expiresAt: new Date(row.expires_at).toISOString() };
    });
  }

  /**
   * Consume: burns the token if — and only if — it is live, unconsumed,
   * belongs to the calling principal and is bound to EXACTLY this
   * action + target (T16: a plain session, a foreign token, a replay or a
   * re-targeted token all refuse). Returns the audit evidence.
   */
  async consume(
    queryable: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
    input: { token: string; principalId: string; action: string; targetId: string; authMethod?: string },
  ): Promise<StepUpEvidence> {
    if (currentGatewayOboContext() !== null || input.authMethod === 'gateway_obo') {
      throw new StepUpError(403, 'GATEWAY_STEPUP_FORBIDDEN', 'Gateway OBO actors may never consume step-up tokens');
    }
    // CLI step-up §4.4 item 5 (CS-2): the hand-off binding. Inside a CLI act
    // session only that hand-off's own step-up is spendable; everywhere else
    // only a step-up bound to no hand-off is. `IS NOT DISTINCT FROM`, never
    // `=`, so the NULL side compares as a value rather than passing.
    const handoffId = currentCliHandoff()?.handoffId ?? null;
    const result = await queryable.query(
      `UPDATE step_up_tokens
          SET consumed_at = NOW()
        WHERE token_hash = $1
          AND principal_id = $2
          AND action = $3
          AND target_id = $4
          AND consumed_at IS NULL
          AND expires_at > NOW()
          AND handoff_id IS NOT DISTINCT FROM $5::uuid
        RETURNING id, method, provenance, shown_digest, source_token_id, session_id, device_key,
                  authenticated_at::text AS authenticated_at, manifest_hash`,
      [hashToken(input.token), input.principalId, input.action, input.targetId, handoffId],
    );
    if (result.rows.length === 0) {
      throw await stepUpRequiredError(input.principalId, input.action, input.targetId,
        'This act requires a live single-use step-up token bound to exactly this action and target (§7.6)', queryable);
    }
    const row = result.rows[0];
    const evidence: StepUpEvidence = { tokenId: String(row.id), method: String(row.method) };
    // W95: a derived token says so in its evidence; an interactive one (or a
    // row from before migration 204) answers exactly as it always did.
    if (row.provenance === 'grace' || row.provenance === 'batch') {
      evidence.provenance = row.provenance;
      if (row.provenance === 'grace') evidence.sourceTokenId = row.source_token_id ? String(row.source_token_id) : null;
      // E1425 (D3): the batch this token was minted for, from its own row.
      if (row.provenance === 'batch') evidence.manifestHash = row.manifest_hash ? String(row.manifest_hash) : null;
      evidence.authenticatedAt = new Date(row.authenticated_at).toISOString();
      DERIVED_BINDINGS.set(evidence, {
        provenance: row.provenance,
        shownDigest: String(row.shown_digest ?? ''),
        sessionId: row.session_id ? String(row.session_id) : null,
        deviceKey: row.device_key ? String(row.device_key) : null,
        authenticatedAt: String(row.authenticated_at),
      });
    }
    return evidence;
  }
}

export const stepUpService = new StepUpService();
