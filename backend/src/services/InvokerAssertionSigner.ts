/**
 * InvokerAssertionSigner.ts — Runner Connector and invoker identity design v0.2
 * (sections A-2, A-4, A-5, A-9; slice S2; cards 94da35d1 and 7ad3f3f0).
 *
 * Signs short-lived Ed25519 JWS invoker statements (`typ: rh-invoker-assertion+jwt`)
 * on the shared assertion keyset (`KnowledgeAssertionSigner`) and records emitted
 * `jti` values in `knowledge_assertion_jti` (no new migration required).
 *
 * Fail-closed pairwise subject rule (Verifier V-157 / Report 000e2b11):
 *   Pairwise `sub` calls `deriveOpaqueSubjectRef(serviceId, invokerPrincipalId)`
 *   from `GatewaySecurity`. When the isolation secret is missing in production,
 *   it throws a named 503 configuration error (`GATEWAY_ISOLATION_SECRET_UNCONFIGURED`)
 *   and NEVER falls back to the raw Account principal id.
 */
import crypto from 'crypto';
import {
  assertionKeyset,
  base64url,
  KnowledgeAssertionError,
  recordEmittedJti,
} from './KnowledgeAssertionSigner';
import { deriveOpaqueSubjectRef, GatewayError } from './gateway/GatewaySecurity';
import type { ArmedSnapshot, InvokerBasis, Queryable } from './InvokerProvenance';

export const INVOKER_ASSERTION_TYP = 'rh-invoker-assertion+jwt';
export const INVOKER_ASSERTION_DEFAULT_TTL_SECONDS = 60;
export const INVOKER_ASSERTION_MAX_TTL_SECONDS = 300;
export const INVOKER_ASSERTION_SKEW_SECONDS = 10;

export type InvokerGroupSource = 'local' | 'directory';

export interface InvokerAssertionClaims {
  iss: string;
  act: 'relayhall-core';
  aud: string;
  sub: string;
  hdl?: string;
  grp: string[];
  gsrc: Record<string, InvokerGroupSource>;
  dstale: boolean;
  bas: InvokerBasis;
  ivt: number;
  rty: number;
  bli?: string;
  tsk: string;
  run?: string;
  unit: {
    ref: string | null;
    dv: number | null;
  };
  inh: string;
  nce: string;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
}

export interface InvokerAssertionHeader {
  alg: 'EdDSA';
  typ: typeof INVOKER_ASSERTION_TYP;
  kid: string;
}

export interface SignInvokerAssertionInput {
  issuer: string;
  serviceId: string;
  invokerPrincipalId: string;
  invokerHandle?: string | null;
  subjectMode: 'pairwise' | 'direct';
  handleDisclosed: boolean;
  groupIds: readonly string[];
  groupSources: Record<string, InvokerGroupSource>;
  directoryStale: boolean;
  basis: InvokerBasis;
  invokedAt: Date;
  retryCount: number;
  blueprintInstanceId?: string | null;
  taskId: string;
  runId?: string | null;
  snapshot: ArmedSnapshot;
  nonce: string;
  ttlSeconds?: number;
  queryable?: Queryable;
}

export interface SignedInvokerAssertion {
  token: string;
  jti: string;
  header: InvokerAssertionHeader;
  claims: InvokerAssertionClaims;
}

export class InvokerAssertionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'InvokerAssertionError';
  }
}

/**
 * Verifies that pairwise subject derivation can execute without falling back.
 * Throws GatewayError (503 GATEWAY_ISOLATION_SECRET_UNCONFIGURED) in production
 * if no isolation secret or credential/JWT key is configured.
 */
export function assertInvokerPairwiseSecretConfigured(): void {
  deriveOpaqueSubjectRef('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000');
}

export function deriveInvokerPairwiseSubject(serviceId: string, invokerPrincipalId: string): string {
  try {
    return deriveOpaqueSubjectRef(serviceId, invokerPrincipalId);
  } catch (err) {
    if (err instanceof GatewayError) {
      throw new InvokerAssertionError(err.status, err.code, err.message);
    }
    throw new InvokerAssertionError(
      503,
      'GATEWAY_ISOLATION_SECRET_UNCONFIGURED',
      'Invoker pairwise subject derivation requires a configured gateway isolation secret',
    );
  }
}

export function clampInvokerPullTtl(requested?: number): number {
  if (requested === undefined) return INVOKER_ASSERTION_DEFAULT_TTL_SECONDS;
  if (!Number.isFinite(requested) || requested < 1) {
    throw new InvokerAssertionError(400, 'INVALID_INVOKER_TTL', 'ttlSeconds must be an integer between 1 and 300');
  }
  return Math.min(Math.floor(requested), INVOKER_ASSERTION_MAX_TTL_SECONDS);
}

/** Sign a short-lived pull statement (A-2) and record its jti in knowledge_assertion_jti. */
export async function signInvokerAssertion(input: SignInvokerAssertionInput): Promise<SignedInvokerAssertion> {
  const ttl = clampInvokerPullTtl(input.ttlSeconds);
  let ks;
  try {
    ks = assertionKeyset();
  } catch (err) {
    if (err instanceof KnowledgeAssertionError) {
      throw new InvokerAssertionError(503, err.code, err.message);
    }
    throw err;
  }

  const serviceId = input.serviceId.toLowerCase();
  const invokerId = input.invokerPrincipalId.toLowerCase();
  const sub = input.subjectMode === 'direct'
    ? invokerId
    : deriveInvokerPairwiseSubject(serviceId, invokerId);

  const now = Math.floor(Date.now() / 1000);
  const ivt = Math.floor(input.invokedAt.getTime() / 1000);
  const sortedGroups = [...new Set(input.groupIds.map((id) => id.toLowerCase()))].sort();
  const gsrc: Record<string, InvokerGroupSource> = {};
  for (const gid of sortedGroups) {
    gsrc[gid] = input.groupSources[gid] === 'directory' ? 'directory' : 'local';
  }

  const claims: InvokerAssertionClaims = {
    iss: input.issuer,
    act: 'relayhall-core',
    aud: serviceId,
    sub,
    ...(input.handleDisclosed && input.invokerHandle ? { hdl: input.invokerHandle } : {}),
    grp: sortedGroups,
    gsrc,
    dstale: Boolean(input.directoryStale),
    bas: input.basis,
    ivt,
    rty: Math.max(0, Math.floor(input.retryCount)),
    ...(input.basis === 'blueprint' && input.blueprintInstanceId
      ? { bli: input.blueprintInstanceId.toLowerCase() }
      : {}),
    tsk: input.taskId.toLowerCase(),
    ...(input.runId ? { run: input.runId } : {}),
    unit: {
      ref: input.snapshot.unitRef,
      dv: input.snapshot.descriptorVersion,
    },
    inh: input.snapshot.inputsHash,
    nce: input.nonce,
    iat: now,
    nbf: now - INVOKER_ASSERTION_SKEW_SECONDS,
    exp: now + ttl,
    jti: crypto.randomBytes(18).toString('base64url'),
  };

  const header: InvokerAssertionHeader = {
    alg: 'EdDSA',
    typ: INVOKER_ASSERTION_TYP,
    kid: ks.activeKeyId,
  };

  const recorded = await recordEmittedJti(claims.jti, new Date(claims.exp * 1000), serviceId, input.queryable);
  if (!recorded) {
    throw new InvokerAssertionError(
      409,
      'ASSERTION_JTI_COLLISION',
      'refusing to emit a colliding invoker assertion jti (Runner identity A-5)',
    );
  }

  const key = ks.keys.get(ks.activeKeyId) as crypto.KeyObject;
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = crypto.sign(null, Buffer.from(signingInput, 'utf8'), key);
  return {
    token: `${signingInput}.${signature.toString('base64url')}`,
    jti: claims.jti,
    header,
    claims,
  };
}

/** Verify compact JWS signature, alg=EdDSA, and typ=rh-invoker-assertion+jwt (including retired keys in keyset). */
export function verifyInvokerAssertionSignature(token: string): {
  header: InvokerAssertionHeader;
  claims: InvokerAssertionClaims;
} | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [rawHeader, rawPayload, rawSig] = parts;
  if (!rawHeader || !rawPayload || !rawSig) return null;

  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (header.alg !== 'EdDSA' || header.typ !== INVOKER_ASSERTION_TYP || typeof header.kid !== 'string') {
    return null;
  }

  let ks;
  try {
    ks = assertionKeyset();
  } catch {
    return null;
  }
  const privKey = ks.keys.get(header.kid);
  if (!privKey) return null;

  try {
    const pubKey = crypto.createPublicKey(privKey);
    const sig = Buffer.from(rawSig, 'base64url');
    const ok = crypto.verify(null, Buffer.from(`${rawHeader}.${rawPayload}`, 'utf8'), pubKey, sig);
    if (!ok) return null;
  } catch {
    return null;
  }

  if (
    typeof claims.aud !== 'string'
    || typeof claims.tsk !== 'string'
    || typeof claims.jti !== 'string'
    || typeof claims.exp !== 'number'
    || typeof claims.inh !== 'string'
    || !Array.isArray(claims.grp)
  ) {
    return null;
  }

  return {
    header: header as unknown as InvokerAssertionHeader,
    claims: claims as unknown as InvokerAssertionClaims,
  };
}
