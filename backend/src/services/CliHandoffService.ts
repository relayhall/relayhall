/**
 * CliHandoffService — the CLI step-up hand-off store (CLI step-up design
 * §4, §6.5, §7.1, §7.3, §9.1; slice CS-2). The routes are
 * `routes/cliHandoffs.ts`; the act-session authentication is the `rhca_`
 * branch of `middleware/auth.ts`, which calls `authenticateActSession` here.
 *
 * Every secret is a hash at rest (sha256 hex): the approval code, the act
 * session token, the pairing phrase. Every comparison of a presented secret
 * against a stored hash is constant-time (`crypto.timingSafeEqual`), after a
 * lookup by the hand-off id or the hash's own unique index. Every expiry is a
 * TIMESTAMPTZ set and compared with the DATABASE clock (`NOW()`, N10).
 *
 * The lifecycle (migration 174's CHECKs make a broken one unrepresentable):
 *
 *   pending  --approve (her fresh step-up)-->  approved  --exchange (code + PKCE + same requester)-->  exchanged
 *   pending  --deny / target not found / expiry-->  closed
 *   approved --code unexchanged 60 s-->  closed
 *   exchanged --the one bound request-->  used        (act; a read hand-off stays exchanged until it expires)
 *   exchanged --120 s (act) / 5 min (read)-->  closed
 *
 * One decision per hand-off: every transition is ONE conditional UPDATE on
 * the expected state, so a race has exactly one winner.
 */
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { canonicalSha256 } from '../utils/jcs';
import { handoffOriginUrl } from '../utils/handoffOrigin';
import { auditService, type AuditActor } from './AuditService';

export const HANDOFF_PENDING_TTL_SECONDS = 5 * 60;
export const HANDOFF_CODE_TTL_SECONDS = 60;
export const HANDOFF_ACT_TTL_SECONDS = 120;
export const HANDOFF_READ_TTL_SECONDS = 5 * 60;
export const HANDOFF_STATUS_WINDOW_SECONDS = 10 * 60;
export const HANDOFF_MAX_PENDING_PER_ACCOUNT = 5;
export const HANDOFF_MAX_PENDING_GLOBAL = 200;
/** Closed rows are swept after 24 h; a body is purged 10 minutes after close (§7.1). */
export const HANDOFF_SWEEP_AFTER_SECONDS = 24 * 60 * 60;
export const HANDOFF_BODY_PURGE_AFTER_SECONDS = 10 * 60;

/** `rhca_` + 32 random bytes, base64url (43 characters). */
export const ACT_TOKEN_PATTERN = /^rhca_[A-Za-z0-9_-]{43}$/;
/** Crockford base32 without I, L, O, U (§4.1 typed-back code). */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TYPED_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{8}$/;
const LOOPBACK_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

export class CliHandoffError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CliHandoffError';
  }
}

export const sha256Hex = (value: string): string => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

/** Constant-time equality of two hex digests of the same length; false for anything else. */
export function equalHex(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** PKCE S256 (RFC 7636 §4.6): BASE64URL(SHA256(verifier)) equals the stored challenge, compared in constant time. */
export function pkceS256Matches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !VERIFIER_PATTERN.test(verifier)) return false;
  const derived = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const left = Buffer.from(derived, 'utf8');
  const right = Buffer.from(challenge, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// ── The pairing phrase (§4.2): three words, 33 bits ─────────────────────────
// 2048 pronounceable four-letter words: 16 x 4 x 8 x 4 = 2^11, so a word is
// exactly 11 bits and three are 33. The phrase is DERIVED from the server's
// random hand-off id and the requester's PKCE challenge, so the page and the
// program compute the same three words without the phrase being stored; the
// row keeps its sha256 and the page refuses to show a phrase that does not
// match it.
const C1 = 'bdfghjklmnprstvz';
const V = 'aeio';
const C2 = 'bdklmnrs';
function word(index: number): string {
  return C1[(index >> 7) & 15] + V[(index >> 5) & 3] + C2[(index >> 2) & 7] + V[index & 3];
}
export function pairingPhraseFor(handoffId: string, codeChallenge: string): string {
  const digest = crypto.createHash('sha256').update(`relayhall-cli-handoff-pairing-v1\n${handoffId.toLowerCase()}\n${codeChallenge}`, 'utf8').digest();
  const bits = digest.readUInt32BE(0) * 2 + (digest[4] >> 7); // the first 33 bits
  return [word(Math.floor(bits / 2 ** 22) & 2047), word(Math.floor(bits / 2 ** 11) & 2047), word(bits & 2047)].join('-');
}

function typedCode(): string {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (const byte of bytes) out += CROCKFORD[byte & 31];
  return out;
}
const loopbackCode = (): string => crypto.randomBytes(32).toString('base64url');
const actToken = (): string => `rhca_${crypto.randomBytes(32).toString('base64url')}`;
const stepUpTokenValue = (): string => `rhsu_${crypto.randomBytes(32).toString('base64url')}`;

export interface HandoffRow {
  id: string;
  kind: 'act' | 'read';
  registry_act: string;
  method: string;
  route: string;
  body: Record<string, unknown> | null;
  body_sha256: string | null;
  action: string | null;
  target_id: string | null;
  code_challenge: string;
  redirect_uri: string | null;
  pairing_phrase_sha256: string;
  requested_by_principal_id: string;
  requested_by_credential_id: string;
  requester_account_id: string;
  ip: string | null;
  user_agent: string | null;
  client_label: string | null;
  client_version: string | null;
  state: 'pending' | 'approved' | 'closed' | 'exchanged' | 'used';
  approver_principal_id: string | null;
  approver_session_id: string | null;
  code_hash: string | null;
  act_token_hash: string | null;
  created_at: string;
  expires_at: string;
  approved_at: string | null;
  code_expires_at: string | null;
  closed_at: string | null;
  exchanged_at: string | null;
  act_expires_at: string | null;
  used_at: string | null;
  outcome_status: number | null;
  outcome_audit_id: string | null;
  /** Computed on read with the database clock. */
  live: boolean;
}

/** Every read computes liveness on the DB clock, never in the process. */
const SELECT_ROW = `SELECT h.*, (CASE h.state
    WHEN 'pending' THEN h.expires_at > NOW()
    WHEN 'approved' THEN h.code_expires_at > NOW()
    WHEN 'exchanged' THEN h.act_expires_at > NOW()
    ELSE FALSE END) AS live
  FROM cli_handoffs h`;

function mapRow(row: any): HandoffRow {
  return { ...row, id: String(row.id), live: Boolean(row.live) } as HandoffRow;
}

/** Audit columns a lifecycle row carries (§8): the hand-off and its requester, transport api. */
function lifecycleAudit(row: Pick<HandoffRow, 'id' | 'requested_by_principal_id'>) {
  return { handoffId: row.id, requestedByPrincipalId: row.requested_by_principal_id, transport: 'api' as const };
}

export interface StartInput {
  kind: 'act' | 'read';
  registryAct: string;
  method: string;
  route: string;
  body: Record<string, unknown> | null;
  action: string | null;
  targetId: string | null;
  codeChallenge: string;
  redirectUri: string | null;
  requester: { principalId: string; credentialId: string; accountId: string; handle: string };
  ip: string | null;
  userAgent: string | null;
  clientLabel: string | null;
  clientVersion: string | null;
}

export class CliHandoffService {
  /**
   * Store one pending hand-off. Reads NO target object (B2): the answer is
   * the same shape for every request that passes shape, registry and
   * requester checks. Capacity is checked in the same transaction under an
   * advisory lock, so the caps hold under concurrency.
   */
  async start(input: StartInput): Promise<{ id: string; url: string; pairingPhrase: string; expiresAt: string }> {
    const configuredUrl = handoffOriginUrl('/dashboard/cli-handoff/x');
    if (!configuredUrl) {
      throw new CliHandoffError(503, 'HANDOFF_ORIGIN_UNCONFIGURED',
        'CLI hand-offs are unavailable until RELAYHALL_PUBLIC_APP_URL (or one exact CORS_ORIGIN) is configured');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('cli_handoffs.capacity'))");
      const counts = (await client.query(
        `SELECT COUNT(*) FILTER (WHERE requester_account_id = $1)::int AS mine, COUNT(*)::int AS total
           FROM cli_handoffs WHERE state = 'pending' AND expires_at > NOW()`, [input.requester.accountId])).rows[0];
      if (counts.total >= HANDOFF_MAX_PENDING_GLOBAL) {
        throw new CliHandoffError(503, 'HANDOFF_CAPACITY', 'Too many CLI hand-offs are pending on this deployment; try again shortly');
      }
      if (counts.mine >= HANDOFF_MAX_PENDING_PER_ACCOUNT) {
        throw new CliHandoffError(429, 'HANDOFF_CAPACITY', `At most ${HANDOFF_MAX_PENDING_PER_ACCOUNT} CLI hand-offs may be pending for one Account`);
      }
      const id = crypto.randomUUID();
      const pairingPhrase = pairingPhraseFor(id, input.codeChallenge);
      const inserted = await client.query(
        `INSERT INTO cli_handoffs
           (id, kind, registry_act, method, route, body, body_sha256, action, target_id, code_challenge, redirect_uri,
            pairing_phrase_sha256, requested_by_principal_id, requested_by_credential_id, requester_account_id,
            ip, user_agent, client_label, client_version, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::inet, $17, $18, $19,
                 NOW() + make_interval(secs => $20))
         RETURNING expires_at`,
        [id, input.kind, input.registryAct, input.method, input.route,
          input.body === null ? null : JSON.stringify(input.body),
          input.body === null ? null : canonicalSha256(input.body),
          input.action, input.targetId, input.codeChallenge, input.redirectUri, sha256Hex(pairingPhrase),
          input.requester.principalId, input.requester.credentialId, input.requester.accountId,
          input.ip, input.userAgent, input.clientLabel, input.clientVersion, HANDOFF_PENDING_TTL_SECONDS]);
      await auditService.record({
        action: 'auth.cli_handoff.start',
        actor: { principalId: input.requester.principalId, handle: input.requester.handle, authMethod: 'principal_api_key', credentialId: input.requester.credentialId },
        resourceType: 'cli_handoff', resourceId: id,
        handoff: { handoffId: id, requestedByPrincipalId: input.requester.principalId, transport: 'api' },
        metadata: {
          registry_act: input.registryAct, kind: input.kind, ip: input.ip, user_agent: input.userAgent,
          client_label: input.clientLabel, client_version: input.clientVersion,
          body_sha256: input.body === null ? null : canonicalSha256(input.body),
          typed_back: input.redirectUri === null,
        },
      }, client);
      await client.query('COMMIT');
      const url = handoffOriginUrl(`/dashboard/cli-handoff/${id}`)!;
      return { id, url, pairingPhrase, expiresAt: new Date(inserted.rows[0].expires_at).toISOString() };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async get(id: string, queryable: { query: PoolClient['query'] } | typeof pool = pool): Promise<HandoffRow | null> {
    const result = await (queryable as typeof pool).query(`${SELECT_ROW} WHERE h.id = $1`, [id]);
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  /** The pairing phrase of a row, recomputed and checked against its stored digest (fails closed). */
  pairingPhraseOf(row: HandoffRow): string {
    const phrase = pairingPhraseFor(row.id, row.code_challenge);
    if (!equalHex(sha256Hex(phrase), row.pairing_phrase_sha256)) {
      throw new CliHandoffError(500, 'HANDOFF_PAIRING_MISMATCH', 'The hand-off pairing phrase does not match its record');
    }
    return phrase;
  }

  /** Close a pending hand-off (deny, or a target not found at approve). One decision per hand-off. */
  async close(row: HandoffRow, approver: { principalId: string; handle: string; sessionId: string },
    reason: 'denied' | 'target_not_found' | 'kind_not_renderable'): Promise<boolean> {
    const closed = await pool.query(
      `UPDATE cli_handoffs SET state = 'closed', closed_at = NOW()
        WHERE id = $1 AND state = 'pending' AND expires_at > NOW() RETURNING id`, [row.id]);
    if (closed.rows.length === 0) return false;
    await auditService.record({
      action: reason === 'denied' ? 'auth.cli_handoff.deny' : 'auth.cli_handoff.close',
      actor: { principalId: approver.principalId, handle: approver.handle, authMethod: 'session' },
      resourceType: 'cli_handoff', resourceId: row.id, handoff: lifecycleAudit(row),
      metadata: { reason, session_id: approver.sessionId, registry_act: row.registry_act },
    });
    return true;
  }

  /**
   * Approve, in ONE transaction: consume or mint the hand-off-bound step-up,
   * write the browser's amendments into the stored body (the final stored
   * body, B4) and re-hash it, and issue the one-time code. Any refusal rolls
   * the whole thing back, so a refused approval spends nothing.
   */
  async approve(input: {
    row: HandoffRow;
    approver: { principalId: string; handle: string; sessionId: string };
    finalBody: Record<string, unknown> | null;
    /** The SSO arm: the browser's `rhsu_` token minted by /auth/step-up/collect. */
    stepUpToken: string | null;
    /** The password arm: the password was verified by the route; mint the bound row here. */
    passwordVerified: boolean;
  }): Promise<{ code: string; codeExpiresAt: string; redirectUri: string | null; stepUp: { tokenId: string; method: string } | null }> {
    const { row, approver } = input;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let stepUp: { tokenId: string; method: string } | null = null;
      if (row.kind === 'act') {
        if (input.stepUpToken) {
          // C16: the SSO arm. Consumed here and bound to this hand-off: only an
          // ordinary (unbound) live token of the approver for exactly
          // (action, targetId), and only an `oidc` one. W95 G10: and only an
          // interactive one, never a grace or batch token derived without a
          // fresh sign-in.
          const consumed = await client.query(
            `UPDATE step_up_tokens SET consumed_at = NOW(), handoff_id = $5
              WHERE token_hash = $1 AND principal_id = $2 AND action = $3 AND target_id = $4
                AND consumed_at IS NULL AND expires_at > NOW() AND handoff_id IS NULL
                AND provenance = 'interactive'
              RETURNING id, method`,
            [sha256Hex(input.stepUpToken), approver.principalId, row.action, row.target_id, row.id]);
          if (consumed.rows.length === 0) {
            throw new CliHandoffError(403, 'STEP_UP_REQUIRED',
              'Approving needs a live single-use step-up bound to exactly this act and target', { stepUp: { action: row.action, targetId: row.target_id } });
          }
          if (consumed.rows[0].method !== 'oidc') {
            throw new CliHandoffError(403, 'HANDOFF_STEP_UP_ARM',
              'This Account steps up through its Identity provider: a password step-up cannot approve a CLI hand-off');
          }
          stepUp = { tokenId: String(consumed.rows[0].id), method: 'oidc' };
        } else if (input.passwordVerified) {
          // C16 / R2-B1: the password arm, minted HERE and bound to this
          // hand-off, consumed at once as the approval's evidence.
          const minted = await client.query(
            `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, consumed_at, handoff_id)
             VALUES ($1, $2, $3, $4, 'password', NOW() + INTERVAL '5 minutes', NOW(), $5) RETURNING id`,
            [sha256Hex(stepUpTokenValue()), approver.principalId, row.action, row.target_id, row.id]);
          stepUp = { tokenId: String(minted.rows[0].id), method: 'password' };
          await auditService.record({
            action: 'auth.step_up.mint',
            actor: { principalId: approver.principalId, handle: approver.handle, authMethod: 'session' },
            resourceType: 'principal', resourceId: approver.principalId, handoff: lifecycleAudit(row),
            metadata: { method: 'password', action: row.action, target_id: row.target_id, token_id: stepUp.tokenId, handoff: true },
          }, client);
        } else {
          throw new CliHandoffError(403, 'STEP_UP_REQUIRED', 'Approving needs a fresh step-up for exactly this act and target');
        }
      }
      const code = row.redirect_uri ? loopbackCode() : typedCode();
      const approved = await client.query(
        `UPDATE cli_handoffs
            SET state = 'approved', approver_principal_id = $2, approver_session_id = $3, approved_at = NOW(),
                code_hash = $4, code_expires_at = NOW() + make_interval(secs => $5),
                body = $6::jsonb, body_sha256 = $7
          WHERE id = $1 AND state = 'pending' AND expires_at > NOW()
          RETURNING code_expires_at`,
        [row.id, approver.principalId, approver.sessionId, sha256Hex(code), HANDOFF_CODE_TTL_SECONDS,
          input.finalBody === null ? null : JSON.stringify(input.finalBody),
          input.finalBody === null ? null : canonicalSha256(input.finalBody)]);
      if (approved.rows.length === 0) {
        throw new CliHandoffError(409, 'HANDOFF_NOT_PENDING', 'This hand-off is no longer waiting for a decision');
      }
      await auditService.record({
        action: 'auth.cli_handoff.approve',
        actor: { principalId: approver.principalId, handle: approver.handle, authMethod: 'session' },
        resourceType: 'cli_handoff', resourceId: row.id, handoff: lifecycleAudit(row),
        metadata: {
          session_id: approver.sessionId, registry_act: row.registry_act,
          step_up_token_id: stepUp?.tokenId ?? null, step_up_method: stepUp?.method ?? null,
          body_sha256: input.finalBody === null ? null : canonicalSha256(input.finalBody),
        },
      }, client);
      await client.query('COMMIT');
      return { code, codeExpiresAt: new Date(approved.rows[0].code_expires_at).toISOString(), redirectUri: row.redirect_uri, stepUp };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Exchange code + PKCE verifier, presented with the SAME requester
   * credential as at start, for the act session (§4.3, §4.4 item 6). Every
   * refusal is the same answer and never kills the hand-off (N9): knowing an
   * id lets nobody end it. The step-up the act's handler consumes is minted
   * here, bound to the hand-off, expiring with the act session.
   */
  async exchange(input: { id: string; code: unknown; codeVerifier: unknown; credentialId: string; requester: { principalId: string; handle: string } }): Promise<{
    actToken: string; stepUpToken: string | null; finalBody: Record<string, unknown> | null; expiresAt: string; method: string; route: string; kind: 'act' | 'read';
  }> {
    const refused = (): CliHandoffError => new CliHandoffError(400, 'HANDOFF_EXCHANGE_REFUSED', 'The code, the verifier or the hand-off does not match');
    const row = await this.get(input.id);
    if (!row || row.state !== 'approved' || !row.live) throw refused();
    const codeOk = typeof input.code === 'string'
      && (row.redirect_uri ? LOOPBACK_CODE_PATTERN.test(input.code) : TYPED_CODE_PATTERN.test(input.code.toUpperCase()))
      && equalHex(sha256Hex(row.redirect_uri ? input.code : input.code.toUpperCase()), row.code_hash);
    const pkceOk = pkceS256Matches(input.codeVerifier, row.code_challenge);
    if (!codeOk || !pkceOk) throw refused();
    // Only a caller holding the code AND the verifier learns that the
    // credential is the wrong one: anyone else gets the one uniform refusal
    // above, so an id is no oracle (a real approved hand-off and a random id
    // answer alike).
    if (row.requested_by_credential_id !== input.credentialId) {
      throw new CliHandoffError(403, 'HANDOFF_REQUESTER_MISMATCH', 'Exchange with the credential that started the hand-off');
    }

    const token = actToken();
    const ttl = row.kind === 'act' ? HANDOFF_ACT_TTL_SECONDS : HANDOFF_READ_TTL_SECONDS;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const exchanged = await client.query(
        `UPDATE cli_handoffs SET state = 'exchanged', exchanged_at = NOW(), act_token_hash = $3,
                act_expires_at = NOW() + make_interval(secs => $4)
          WHERE id = $1 AND state = 'approved' AND code_hash = $2 AND code_expires_at > NOW()
          RETURNING act_expires_at`,
        [row.id, row.code_hash, sha256Hex(token), ttl]);
      if (exchanged.rows.length === 0) throw refused();
      let stepUpToken: string | null = null;
      let stepUpTokenId: string | null = null;
      if (row.kind === 'act') {
        // The approval's own evidence row names the method this step-up carries.
        const evidence = await client.query(
          `SELECT method FROM step_up_tokens WHERE handoff_id = $1 AND consumed_at IS NOT NULL ORDER BY created_at LIMIT 1`, [row.id]);
        if (evidence.rows.length !== 1) throw refused();
        stepUpToken = stepUpTokenValue();
        const minted = await client.query(
          `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, handoff_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [sha256Hex(stepUpToken), row.approver_principal_id, row.action, row.target_id, evidence.rows[0].method,
            exchanged.rows[0].act_expires_at, row.id]);
        stepUpTokenId = String(minted.rows[0].id);
      }
      await auditService.record({
        action: 'auth.cli_handoff.exchange',
        actor: { principalId: input.requester.principalId, handle: input.requester.handle, authMethod: 'principal_api_key', credentialId: input.credentialId },
        resourceType: 'cli_handoff', resourceId: row.id, handoff: lifecycleAudit(row),
        metadata: { registry_act: row.registry_act, step_up_token_id: stepUpTokenId },
      }, client);
      await client.query('COMMIT');
      return {
        actToken: token, stepUpToken, finalBody: row.kind === 'act' ? row.body : null,
        expiresAt: new Date(exchanged.rows[0].act_expires_at).toISOString(), method: row.method, route: row.route, kind: row.kind,
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * §6.5: what the requester may learn. `closed` covers denied, expired and
   * refused-as-not-found alike; `used` carries the act's HTTP status. Readable
   * for 10 minutes from start, with the same credential and the verifier.
   */
  async status(input: { id: string; codeVerifier: unknown; credentialId: string }): Promise<{ state: 'pending' | 'approved' | 'closed' | 'used'; outcomeStatus?: number | null }> {
    const refused = (): CliHandoffError => new CliHandoffError(400, 'HANDOFF_STATUS_REFUSED', 'The verifier or the hand-off does not match');
    const result = await pool.query(
      `${SELECT_ROW} WHERE h.id = $1 AND h.created_at > NOW() - make_interval(secs => $2)`, [input.id, HANDOFF_STATUS_WINDOW_SECONDS]);
    const row = result.rows[0] ? mapRow(result.rows[0]) : null;
    if (!row || !pkceS256Matches(input.codeVerifier, row.code_challenge)) throw refused();
    if (row.requested_by_credential_id !== input.credentialId) {
      throw new CliHandoffError(403, 'HANDOFF_REQUESTER_MISMATCH', 'Read the status with the credential that started the hand-off');
    }
    if (row.state === 'used') return { state: 'used', outcomeStatus: row.outcome_status };
    if (!row.live || row.state === 'closed') return { state: 'closed' };
    return { state: row.state === 'pending' ? 'pending' : 'approved' };
  }

  /**
   * The act session (§7.3): find the live exchanged hand-off for a presented
   * `rhca_` token. The lookup is by the token hash's unique index, then
   * re-compared in constant time. Returns null for anything not live.
   */
  async findActSession(token: string): Promise<HandoffRow | null> {
    if (!ACT_TOKEN_PATTERN.test(token)) return null;
    const hash = sha256Hex(token);
    const result = await pool.query(`${SELECT_ROW} WHERE h.act_token_hash = $1 AND h.state = 'exchanged'`, [hash]);
    const row = result.rows[0] ? mapRow(result.rows[0]) : null;
    if (!row || !row.live || !equalHex(hash, row.act_token_hash)) return null;
    return row;
  }

  /** Mark an act session used: ONE conditional UPDATE, so it authenticates exactly once. */
  async markUsed(id: string): Promise<boolean> {
    const used = await pool.query(
      `UPDATE cli_handoffs SET state = 'used', used_at = NOW()
        WHERE id = $1 AND kind = 'act' AND state = 'exchanged' AND act_expires_at > NOW() RETURNING id`, [id]);
    return used.rows.length === 1;
  }

  /** Record the act's HTTP status and audit row on the hand-off (§6.5). */
  async recordOutcome(id: string, status: number, auditId: string | null): Promise<void> {
    await pool.query(
      `UPDATE cli_handoffs SET outcome_status = $2, outcome_audit_id = $3::uuid WHERE id = $1 AND state = 'used'`,
      [id, Math.min(Math.max(status, 100), 599), auditId]);
  }

  async recordUse(row: HandoffRow, actor: AuditActor): Promise<void> {
    await auditService.record({
      action: 'auth.cli_handoff.use', actor, resourceType: 'cli_handoff', resourceId: row.id,
      metadata: { registry_act: row.registry_act, method: row.method, route: row.kind === 'act' ? row.route : null },
    });
  }

  /**
   * The sweeper (§7.1). In order, each statement bounded:
   *   1. close every hand-off whose current state has expired (DB clock);
   *   2. purge the body of every row closed or used more than 10 minutes ago;
   *   3. delete the step-up rows of the hand-offs about to go — spent or
   *      expired rows only — BEFORE the hand-offs, because the foreign key
   *      takes no ON DELETE action;
   *   4. delete hand-offs closed or used more than 24 h ago that hold no
   *      step-up row any more. A live step-up is never unbound: its hand-off
   *      simply waits for the next tick.
   */
  async sweep(limit = 500): Promise<{ closed: number; purged: number; stepUpsDeleted: number; deleted: number }> {
    const closed = await pool.query(
      `UPDATE cli_handoffs SET state = 'closed', closed_at = NOW()
        WHERE id IN (SELECT id FROM cli_handoffs
                      WHERE (state = 'pending' AND expires_at <= NOW())
                         OR (state = 'approved' AND code_expires_at <= NOW())
                         OR (state = 'exchanged' AND act_expires_at <= NOW())
                      LIMIT $1)`, [limit]);
    const purged = await pool.query(
      `UPDATE cli_handoffs SET body = NULL
        WHERE id IN (SELECT id FROM cli_handoffs
                      WHERE body IS NOT NULL AND state IN ('closed', 'used')
                        AND COALESCE(closed_at, used_at) <= NOW() - make_interval(secs => $2)
                      LIMIT $1)`, [limit, HANDOFF_BODY_PURGE_AFTER_SECONDS]);
    const client = await pool.connect();
    let stepUpsDeleted = 0;
    let deleted = 0;
    try {
      await client.query('BEGIN');
      const doomed = (await client.query(
        `SELECT id FROM cli_handoffs
          WHERE state IN ('closed', 'used') AND COALESCE(closed_at, used_at) <= NOW() - make_interval(secs => $2)
          ORDER BY COALESCE(closed_at, used_at) LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit, HANDOFF_SWEEP_AFTER_SECONDS])).rows.map((r) => String(r.id));
      if (doomed.length > 0) {
        stepUpsDeleted = (await client.query(
          `DELETE FROM step_up_tokens
            WHERE handoff_id = ANY($1::uuid[]) AND (consumed_at IS NOT NULL OR expires_at <= NOW())`, [doomed])).rowCount ?? 0;
        deleted = (await client.query(
          `DELETE FROM cli_handoffs h
            WHERE h.id = ANY($1::uuid[])
              AND NOT EXISTS (SELECT 1 FROM step_up_tokens t WHERE t.handoff_id = h.id)`, [doomed])).rowCount ?? 0;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    return { closed: closed.rowCount ?? 0, purged: purged.rowCount ?? 0, stepUpsDeleted, deleted };
  }
}

export const cliHandoffService = new CliHandoffService();
