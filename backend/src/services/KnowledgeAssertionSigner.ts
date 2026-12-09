// KnowledgeAssertionSigner.ts — RH-KW1 candidate B (card `0b4b779b`).
//
// §5.2's caller-context assertion: ONE component, called only by the fan-out
// executor and the get executor, refusing any call not carrying an
// executor-issued arm-evaluation result. There is no mint endpoint.
//
// ── WHAT AN ASSERTION IS, AND IS NOT (§5.4, §5.6) ──
//
// It authenticates nothing and no one. The CHANNEL authenticates core to the
// source (§4.2); the assertion is attested context riding on that channel,
// like a signed request header. A third party who captures one cannot use it:
// it fails at channel authentication before it is ever read. So the evidence
// may claim exchange-never-passthrough at exactly that strength and no more.
//
// ── THE jti BOUND, STATED HONESTLY (review R1-7) ──
//
// Core keeps a TTL-bounded seen-set of EMITTED jti values and never emits a
// collision. That is a guarantee about EMISSION. Replay at a relying source
// is bounded by TTL + channel authentication, NOT by `jti`. Nothing here
// detects replay, and mandatory source-side replay detection is deferred
// hardening in the `d77d1f53` class.
import crypto from 'crypto';
import { pool } from '../db/connection';
import {
  isKnowledgeArmEvaluation,
  isKnowledgeWriteArmEvaluation,
  ARM_EVALUATION_MAX_AGE_SECONDS,
  type KnowledgeArmEvaluation,
  type KnowledgeWriteArmEvaluation,
  type KnowledgeWriteKind,
  type KnowledgeWriteOp,
  type KnowledgeWriteVia,
} from './KnowledgeArmEvaluator';
import {
  isKnowledgeErasureApplyContext, spendKnowledgeErasureApplyContext, type KnowledgeErasureApplyContext,
} from './KnowledgeErasureApplyContext';

/** The one target type whose apply context the erasure-order signer admits. */
const KNOWLEDGE_NOTE_ERASE_ORDER_TARGET = 'knowledge.note_erase';
/** DD-7 (document door section 10): the document erase target signs the same order token. */
const KNOWLEDGE_DOCUMENT_ERASE_ORDER_TARGET = 'knowledge.document_erase';
/** RM-4 (Q4=A): the repository erase target signs the same 0014 order token (rsh = sha256('repo:' || repositoryId)). */
const KNOWLEDGE_REPOSITORY_ERASE_ORDER_TARGET = 'knowledge.repository_erase';
const KNOWLEDGE_ERASURE_ORDER_TARGETS: readonly string[] = [
  KNOWLEDGE_NOTE_ERASE_ORDER_TARGET,
  KNOWLEDGE_DOCUMENT_ERASE_ORDER_TARGET,
  KNOWLEDGE_REPOSITORY_ERASE_ORDER_TARGET,
];

/** §5.2: TTL default 30s, max 60s, skew budget ±10s. */
export const ASSERTION_DEFAULT_TTL_SECONDS = 30;
export const ASSERTION_MAX_TTL_SECONDS = 60;
export const ASSERTION_SKEW_SECONDS = 10;
export const ASSERTION_TYP = 'rh-knowledge-assertion+jwt';

export class KnowledgeAssertionError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'KnowledgeAssertionError';
  }
}

interface AssertionKeyset {
  keys: Map<string, crypto.KeyObject>;
  retired: Set<string>;
  activeKeyId: string;
}

let cached: AssertionKeyset | null = null;

export function resetKnowledgeAssertionKeysetCache(): void {
  cached = null;
}

export function knowledgeAssertionKeysetConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS && env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY);
}

/**
 * Ed25519 private keys, base64 PKCS#8, from the environment and never the
 * board — the `utils/credentialCrypto.ts` pattern (AZ-S3 §7.2). Node's
 * built-in `crypto` supplies Ed25519 sign/verify and JWK export, so owner
 * decision D4(a) — zero new packages — holds.
 */
export function loadKnowledgeAssertionKeyset(env: NodeJS.ProcessEnv = process.env): AssertionKeyset {
  const raw = env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS;
  const activeKeyId = env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY || '';
  if (!raw || !activeKeyId) {
    throw new KnowledgeAssertionError(
      'KNOWLEDGE_ASSERTION_KEYSET_MISSING',
      'RELAYHALL_KNOWLEDGE_ASSERTION_KEYS and RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY must be set (design 94747de9 §5.2)',
    );
  }
  let parsed: Record<string, string>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeAssertionError('KNOWLEDGE_ASSERTION_KEYSET_INVALID', 'RELAYHALL_KNOWLEDGE_ASSERTION_KEYS is not valid JSON');
  }
  const keys = new Map<string, crypto.KeyObject>();
  for (const [keyId, value] of Object.entries(parsed)) {
    let key: crypto.KeyObject;
    try {
      key = crypto.createPrivateKey({
        key: Buffer.from(String(value), 'base64'),
        format: 'der',
        type: 'pkcs8',
      });
    } catch {
      throw new KnowledgeAssertionError('KNOWLEDGE_ASSERTION_KEYSET_INVALID', `keyset entry '${keyId}' is not a PKCS#8 key`);
    }
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new KnowledgeAssertionError('KNOWLEDGE_ASSERTION_KEYSET_INVALID', `keyset entry '${keyId}' is not Ed25519`);
    }
    keys.set(keyId, key);
  }
  const retired = new Set(
    (env.RELAYHALL_KNOWLEDGE_ASSERTION_RETIRED_KEYS || '')
      .split(',').map((e) => e.trim()).filter((e) => e.length > 0),
  );
  if (!keys.has(activeKeyId)) {
    throw new KnowledgeAssertionError('KNOWLEDGE_ASSERTION_KEYSET_INVALID', 'RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY names no keyset entry');
  }
  if (retired.has(activeKeyId)) {
    throw new KnowledgeAssertionError('KNOWLEDGE_ASSERTION_KEYSET_INVALID', 'the active assertion key may not also be retired');
  }
  return { keys, retired, activeKeyId };
}

function keyset(): AssertionKeyset {
  if (!cached) cached = loadKnowledgeAssertionKeyset();
  return cached;
}

export function assertionKeyset(): AssertionKeyset {
  return keyset();
}

/**
 * The PUBLIC half of every non-retired key, as a JWK set.
 *
 * Rotation is publish-new / retire-old WITH OVERLAP, so a retired key stays
 * verifiable at the source until its last assertion has expired — but it is
 * dropped from the published set, because publishing it would invite new
 * verifications against a key core will not sign with again.
 */
export function knowledgeAssertionJwks(): { keys: Array<Record<string, string>> } {
  const { keys, retired } = keyset();
  const out: Array<Record<string, string>> = [];
  for (const [kid, key] of keys) {
    if (retired.has(kid)) continue;
    const jwk = crypto.createPublicKey(key).export({ format: 'jwk' }) as Record<string, string>;
    // PUBLIC HALF ONLY. `d` is the private scalar; a JWK set that carried it
    // would hand every reader the signing key. The delete is belt-and-braces
    // — `createPublicKey` already drops it — and the JWKS drill asserts the
    // served bytes, not this line.
    delete jwk.d;
    out.push({ ...jwk, kid, use: 'sig', alg: 'EdDSA' });
  }
  return { keys: out };
}

export interface KnowledgeAssertionClaims {
  iss: string;
  act: 'relayhall-core';
  sub: string;
  grp: string[];
  aud: string;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
  adm?: boolean;
}

export const base64url = (value: Buffer | string): string =>
  (Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')).toString('base64url');

/**
 * §5.2's pairwise pseudonym: a per-source stable identifier core derives from
 * `(accountId, sourceId)`. It removes the cross-source join at zero stateful
 * cost — two sources cannot tell they are talking about the same Account —
 * and it is the DEFAULT; `direct` is an owner-plane opt-out per source.
 *
 * HMAC keyed with the ACTIVE assertion key's raw bytes, so the pseudonym is
 * unguessable without the deployment's own key material.
 */
export function pairwiseSubject(accountPrincipalId: string, sourceId: string): string {
  const { keys, activeKeyId } = keyset();
  const seed = (keys.get(activeKeyId) as crypto.KeyObject).export({ format: 'der', type: 'pkcs8' });
  return crypto.createHmac('sha256', seed).update(`${accountPrincipalId}|${sourceId}`).digest('base64url');
}

/**
 * Record an EMITTED `jti`. Returns false when the row already exists, which
 * is the collision case: the caller refuses rather than emitting a duplicate.
 * The uniqueness is the PRIMARY KEY, not a read-then-write.
 */
export async function recordEmittedJti(
  jti: string,
  expiresAt: Date,
  sourceId: string,
  q: { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> } = pool,
): Promise<boolean> {
  const result = await q.query(
    `INSERT INTO knowledge_assertion_jti (jti, expires_at, source_id)
     VALUES ($1, $2, $3) ON CONFLICT (jti) DO NOTHING RETURNING jti`,
    [jti, expiresAt.toISOString(), sourceId],
  );
  return result.rows.length === 1;
}

/** Sweep expired rows. Bounded by construction; safe to call at any time. */
export async function sweepExpiredAssertionJti(): Promise<number> {
  const result = await pool.query('DELETE FROM knowledge_assertion_jti WHERE expires_at < NOW() RETURNING jti');
  return result.rows.length;
}

export interface SignAssertionInput {
  /** The ONLY way in: an evaluation this deployment's arm evaluator minted. */
  armEvaluation: KnowledgeArmEvaluation;
  /** The deployment identity that issues assertions. */
  issuer: string;
  /** The caller's groups, before §5.3 minimization. */
  callerGroupIds: readonly string[];
  ttlSeconds?: number;
  /** DD-5 (§9.3): set true on document status reads when the caller is an administrator. */
  adm?: boolean;
}

/**
 * Sign one caller-context assertion.
 *
 * THE ISSUANCE PREDICATE IS THE FIRST STATEMENT, deliberately: everything
 * else in this function is unreachable without an evaluation this deployment
 * minted. That is what makes the property a producer set rather than a call
 * count — a caller with every field right but a hand-built token is refused.
 */
export async function signKnowledgeAssertion(input: SignAssertionInput): Promise<string> {
  if (!isKnowledgeArmEvaluation(input.armEvaluation)) {
    throw new KnowledgeAssertionError(
      'ASSERTION_WITHOUT_ARM_EVALUATION',
      'the signer refuses any call not carrying an executor-issued arm-evaluation result (design 94747de9 §5.2)',
    );
  }
  const arms = input.armEvaluation;
  if (arms.claimsMode !== 'asserted') {
    // §8.2: a `none`-mode source receives NO assertion. Signing one anyway
    // would be a disclosure the owner turned off.
    throw new KnowledgeAssertionError(
      'ASSERTION_NOT_FOR_CLAIMS_MODE',
      "a source in claims mode 'none' receives no assertion (design 94747de9 §8.2)",
    );
  }
  const now = Math.floor(Date.now() / 1000);
  if (now - arms.at > ARM_EVALUATION_MAX_AGE_SECONDS) {
    // The arm set is evaluated BEFORE every signing (§5.2). A stale
    // evaluation would sign authority nobody re-checked.
    throw new KnowledgeAssertionError('ASSERTION_ARM_EVALUATION_STALE', 'the arm evaluation is too old to sign against');
  }

  const ttl = Math.min(input.ttlSeconds ?? ASSERTION_DEFAULT_TTL_SECONDS, ASSERTION_MAX_TTL_SECONDS);
  const { keys, activeKeyId } = keyset();
  const key = keys.get(activeKeyId) as crypto.KeyObject;

  // §5.3 minimization: the source receives ONLY the groups its owner declared
  // relevant. An empty list is the empty array, which §7.2 obliges the source
  // to read as "no releasable group context", never as its uniform ceiling.
  const relevant = new Set(arms.relevantGroups);
  const grp = input.callerGroupIds.filter((id) => relevant.has(id));

  const claims: KnowledgeAssertionClaims = {
    iss: input.issuer,
    act: 'relayhall-core',
    sub: arms.subjectMode === 'direct'
      ? arms.accountPrincipalId
      : pairwiseSubject(arms.accountPrincipalId, arms.sourceId),
    grp,
    aud: arms.sourceId,
    iat: now,
    nbf: now - ASSERTION_SKEW_SECONDS,
    exp: now + ttl,
    jti: crypto.randomBytes(18).toString('base64url'),
    ...(input.adm === true ? { adm: true } : {}),
  };

  // `agt` is DROPPED (round 2): it had no source-side consumer and disclosed
  // fleet structure.
  const header = { alg: 'EdDSA', typ: ASSERTION_TYP, kid: activeKeyId };

  if (!await recordEmittedJti(claims.jti, new Date(claims.exp * 1000), arms.sourceId)) {
    throw new KnowledgeAssertionError(
      'ASSERTION_JTI_COLLISION',
      'refusing to emit a colliding jti (design 94747de9 §5.2)',
    );
  }

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = crypto.sign(null, Buffer.from(signingInput, 'utf8'), key);
  return `${signingInput}.${signature.toString('base64url')}`;
}

// ═══════════════ RB-11 Governor v0 — the WRITE assertion ═══════════════
//
// Card `b796067e`, ratified design C.3 (ruling E97), declared change D-8.
//
// A SEPARATE assertion type: header `typ` = `rh-knowledge-write-assertion+jwt`.
// A read assertion can never authorise a write and a write assertion can never
// authorise a read, because a relying source pins the `typ` per endpoint. The
// key, `kid`, issuer, audience, pairwise subject, group minimisation, lifetime
// and skew are the read assertion's own (B.1), so the source verifies both
// against one published keyset.
//
// Claims: the read claim set, plus `op` (the verb this assertion authorises)
// and `tsk` + `prj` — the core-attested task context, both present or both
// absent, never taken from a request body.
//
// THE jti, ONCE MORE. Core emits a fresh `jti` per act and records it in the
// same emitted-jti set as reads, so it never emits a collision. For WRITES the
// relying source also keeps a jti seen-set and refuses a replayed write
// assertion (C.3, `write_jti`); writes do not inherit the read path's
// deferral of source-side replay detection (`d77d1f53`). That replay set lives
// at the SOURCE, not here.

export const WRITE_ASSERTION_TYP = 'rh-knowledge-write-assertion+jwt';

export interface KnowledgeWriteAssertionClaims extends KnowledgeAssertionClaims {
  op: KnowledgeWriteOp;
  /** NM D-2 §4.4: present towards a source that declares the D-2 door, and on every document act (DD-5 §3.3). */
  via?: KnowledgeWriteVia;
  knd?: KnowledgeWriteKind;
  dsh?: string;
  dln?: number;
  rel?: boolean;
  tsk?: string;
  prj?: string;
}

export interface SignWriteAssertionInput {
  /** The ONLY way in: an evaluation this deployment's WRITE arm evaluator minted. */
  armEvaluation: KnowledgeWriteArmEvaluation;
  issuer: string;
  callerGroupIds: readonly string[];
  ttlSeconds?: number;
  /** DD-5 (§3.3): 'note' | 'document' (defaults to arms.kind when set). */
  knd?: KnowledgeWriteKind;
  /** DD-5 (§3.3): declared 64-hex sha256 on streaming document propose. */
  dsh?: string;
  /** DD-5 (§3.3): declared positive integer byte length on streaming document propose. */
  dln?: number;
  /** DD-5 (§7.5): true for owner account in a login session with fresh step-up on review-release. */
  rel?: boolean;
}

export interface SignedKnowledgeWriteAssertion {
  token: string;
  /** The emitted jti — the core audit row's join key to the source's write event. */
  jti: string;
  claims: KnowledgeWriteAssertionClaims;
}

const SHA256_HEX_CLAIM = /^[0-9a-f]{64}$/;

/**
 * Sign one WRITE assertion.
 *
 * THE ISSUANCE PREDICATE IS THE FIRST STATEMENT, as for reads: everything
 * below is unreachable without an evaluation the WRITE evaluator minted. A
 * READ evaluation is refused here, and a write evaluation is refused by
 * `signKnowledgeAssertion` — the two producer sets are disjoint.
 */
export async function signKnowledgeWriteAssertion(input: SignWriteAssertionInput): Promise<SignedKnowledgeWriteAssertion> {
  if (!isKnowledgeWriteArmEvaluation(input.armEvaluation)) {
    throw new KnowledgeAssertionError(
      'WRITE_ASSERTION_WITHOUT_WRITE_ARM_EVALUATION',
      'the write signer refuses any call not carrying an evaluation the write arm evaluator minted (RB-11 Governor v0, C.3)',
    );
  }
  const arms = input.armEvaluation;
  if (arms.claimsMode !== 'asserted') {
    throw new KnowledgeAssertionError('ASSERTION_NOT_FOR_CLAIMS_MODE', 'a write source is always in claims mode asserted (RB-11 Governor v0, C.4)');
  }
  const now = Math.floor(Date.now() / 1000);
  if (now - arms.at > ARM_EVALUATION_MAX_AGE_SECONDS) {
    throw new KnowledgeAssertionError('ASSERTION_ARM_EVALUATION_STALE', 'the write arm evaluation is too old to sign against');
  }

  const effectiveKind = input.knd ?? arms.kind;
  if (effectiveKind !== undefined && effectiveKind !== 'note' && effectiveKind !== 'document') {
    throw new KnowledgeAssertionError('ASSERTION_INVALID_KIND', 'write assertion knd must be note or document');
  }
  if (input.dsh !== undefined && !SHA256_HEX_CLAIM.test(input.dsh)) {
    throw new KnowledgeAssertionError('ASSERTION_INVALID_DSH', 'write assertion dsh must be 64 lowercase hex characters');
  }
  if (input.dln !== undefined && (!Number.isInteger(input.dln) || input.dln < 1 || input.dln > 16_777_216)) {
    throw new KnowledgeAssertionError('ASSERTION_INVALID_DLN', 'write assertion dln must be an integer in 1..16777216');
  }
  if (input.rel === true && arms.via !== 'session') {
    throw new KnowledgeAssertionError('ASSERTION_REL_REQUIRES_SESSION', 'write assertion rel=true requires via=session (DD-5 §7.5)');
  }

  const ttl = Math.min(input.ttlSeconds ?? ASSERTION_DEFAULT_TTL_SECONDS, ASSERTION_MAX_TTL_SECONDS);
  const { keys, activeKeyId } = keyset();
  const key = keys.get(activeKeyId) as crypto.KeyObject;

  const relevant = new Set(arms.relevantGroups);
  const grp = input.callerGroupIds.filter((id) => relevant.has(id));

  const claims: KnowledgeWriteAssertionClaims = {
    iss: input.issuer,
    act: 'relayhall-core',
    sub: arms.subjectMode === 'direct'
      ? arms.accountPrincipalId
      : pairwiseSubject(arms.accountPrincipalId, arms.sourceId),
    grp,
    aud: arms.sourceId,
    iat: now,
    nbf: now - ASSERTION_SKEW_SECONDS,
    exp: now + ttl,
    jti: crypto.randomBytes(18).toString('base64url'),
    op: arms.op,
    // A source without the D-2 door gets the pre-D-2 claim set for notes: no
    // `via`. A document act always carries it (DD-5 §3.3: the document door
    // is the RB-11 claim set plus `knd`, and `rel` is bound to `via = session`).
    ...(arms.d2Door || effectiveKind === 'document' ? { via: arms.via } : {}),
    ...(effectiveKind !== undefined ? { knd: effectiveKind } : {}),
    ...(input.dsh !== undefined ? { dsh: input.dsh } : {}),
    ...(input.dln !== undefined ? { dln: input.dln } : {}),
    ...(input.rel === true ? { rel: true } : {}),
    // C.3: both or neither — the evaluation carries one object or null.
    ...(arms.taskContext ? { tsk: arms.taskContext.taskId, prj: arms.taskContext.projectId } : {}),
  };
  const header = { alg: 'EdDSA', typ: WRITE_ASSERTION_TYP, kid: activeKeyId };

  if (!await recordEmittedJti(claims.jti, new Date(claims.exp * 1000), arms.sourceId)) {
    throw new KnowledgeAssertionError('ASSERTION_JTI_COLLISION', 'refusing to emit a colliding jti (RB-11 Governor v0, C.3)');
  }

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = crypto.sign(null, Buffer.from(signingInput, 'utf8'), key);
  return { token: `${signingInput}.${signature.toString('base64url')}`, jti: claims.jti, claims };
}

// ═══════════════ Note erase design v1.4 — the signed ERASURE ORDER ═══════════════
//
// Owner rulings E785 Q2 = B (orders are signed now) and E794 (an order lives 7
// days). A THIRD token type on the same knowledge assertion keyset: header
// `typ` = `rh-knowledge-erasure-order+jwt`. A relying verifier pins the `typ`
// per use, so a read or write assertion never passes as an order and an order
// never passes as an assertion. The key, `kid` and issuer are the assertions'
// own, so the source verifies all three against one pinned set.
//
// ONE PRODUCER. The first statement refuses any call that does not carry the
// decide-issued apply context of a `knowledge.note_erase` approval (the
// issuance-predicate pattern of the two signers above). There is no mint
// endpoint. The emitted `jti` is recorded in the same emitted-jti set, ON THE
// DECIDE TRANSACTION'S CLIENT (never through the pool), so a rolled-back
// decide leaves no row; a collision is refused; the row expires with the order.
//
// The claims are exactly these, and no other: no subject, no owner identity,
// no title, no reason, no raw ref. `rid` (the approval id) binds the decision,
// which the decide writes in the same transaction.

export const ERASURE_ORDER_TYP = 'rh-knowledge-erasure-order+jwt';
/** E794 (new Question 1 = A): a signed order is valid for 7 days after it is signed. */
export const ERASURE_ORDER_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
/** The order's claim set, in the order the token carries it. */
export const ERASURE_ORDER_CLAIMS = ['iss', 'act', 'aud', 'rid', 'src', 'rsh', 'iat', 'nbf', 'exp', 'jti'] as const;

export interface KnowledgeErasureOrderClaims {
  iss: string;
  act: 'relayhall-core';
  aud: string;
  rid: string;
  src: string;
  rsh: string;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
}

export interface SignedKnowledgeErasureOrder {
  token: string;
  kid: string;
  jti: string;
  claims: KnowledgeErasureOrderClaims;
}

export interface SignErasureOrderInput {
  /** The ONLY way in: the apply context the decide path issued for this approval. */
  applyContext: KnowledgeErasureApplyContext;
  /** The deployment identity that issues assertions (the same `iss` the assertions carry). */
  issuer: string;
  /** The knowledge source (Service) id: the order's audience and `src`. */
  sourceId: string;
  /** The note ref's sha256, 64 lower-case hex. */
  refSha256: string;
}

const ORDER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORDER_SHA256 = /^[0-9a-f]{64}$/;
/** The key id an order header carries: what a relying verifier can pin as a file name and compare as text. */
export const ERASURE_ORDER_KID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Sign one erasure order, inside the decide transaction.
 *
 * THE ISSUANCE PREDICATE IS THE FIRST STATEMENT: everything below is
 * unreachable without an apply context the decide path minted for a
 * `knowledge.note_erase` approval. The context is spent here, so one decision
 * signs at most one order.
 */
export async function signKnowledgeErasureOrder(input: SignErasureOrderInput): Promise<SignedKnowledgeErasureOrder> {
  if (!isKnowledgeErasureApplyContext(input.applyContext) || !KNOWLEDGE_ERASURE_ORDER_TARGETS.includes(input.applyContext.targetType)) {
    throw new KnowledgeAssertionError(
      'ERASURE_ORDER_WITHOUT_APPLY_CONTEXT',
      'the erasure-order signer refuses any call not carrying the decide-issued apply context of a knowledge.note_erase or knowledge.document_erase approval',
    );
  }
  const context = input.applyContext;
  spendKnowledgeErasureApplyContext(context);
  const sourceId = String(input.sourceId ?? '').toLowerCase();
  const refSha256 = String(input.refSha256 ?? '');
  if (typeof input.issuer !== 'string' || input.issuer.length === 0 || !ORDER_UUID.test(sourceId)
    || !ORDER_SHA256.test(refSha256) || !ORDER_UUID.test(context.approvalId)) {
    throw new KnowledgeAssertionError('ERASURE_ORDER_INVALID', 'an erasure order names an issuer, a source id, a ref sha256 and its approval id');
  }
  // The keyset first: with it unset the decide is refused before anything is written.
  const { keys, activeKeyId } = keyset();
  if (!ERASURE_ORDER_KID.test(activeKeyId)) {
    throw new KnowledgeAssertionError('ERASURE_ORDER_KID_INVALID',
      'the active knowledge assertion key id is not 1-64 characters of A-Z, a-z, 0-9, dot, underscore or hyphen; no erasure order is signed');
  }
  const key = keys.get(activeKeyId) as crypto.KeyObject;
  const now = Math.floor(Date.now() / 1000);
  const claims: KnowledgeErasureOrderClaims = {
    iss: input.issuer,
    act: 'relayhall-core',
    aud: sourceId,
    rid: context.approvalId,
    src: sourceId,
    rsh: refSha256,
    iat: now,
    nbf: now - ASSERTION_SKEW_SECONDS,
    exp: now + ERASURE_ORDER_LIFETIME_SECONDS,
    jti: crypto.randomBytes(18).toString('base64url'),
  };
  const header = { alg: 'EdDSA', typ: ERASURE_ORDER_TYP, kid: activeKeyId };
  const recorded = await context.client.query(
    `INSERT INTO knowledge_assertion_jti (jti, expires_at, source_id)
     VALUES ($1, $2, $3) ON CONFLICT (jti) DO NOTHING RETURNING jti`,
    [claims.jti, new Date(claims.exp * 1000).toISOString(), sourceId],
  );
  if (recorded.rows.length !== 1) {
    throw new KnowledgeAssertionError('ASSERTION_JTI_COLLISION', 'refusing to emit a colliding erasure-order jti');
  }
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = crypto.sign(null, Buffer.from(signingInput, 'utf8'), key);
  return { token: `${signingInput}.${signature.toString('base64url')}`, kid: activeKeyId, jti: claims.jti, claims };
}
