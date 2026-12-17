import crypto from 'crypto';

export const BOARD_PUBLICATION_PROTOCOL_VERSION = 2;
export const BOARD_PUBLICATION_AUDIENCE = 'project';
export const BOARD_PUBLICATION_RELEASE_AUTHORIZATION = 'current';
export const BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS = 30;
export const BOARD_BROKER_GRANT_MAX_TTL_SECONDS = 5;
export const BOARD_PUBLICATION_SKEW_SECONDS = 10;

export const BOARD_PUBLICATION_CAPABILITY_TYP = 'rh-board-publication-capability+jwt';
export const BOARD_PUBLICATION_DECISION_TYP = 'rh-board-publication-decision+jwt';
export const BOARD_BROKER_GRANT_TYP = 'rh-board-broker-grant+jwt';

export type BoardObjectKind = 'task' | 'report' | 'project';
export type BoardDecisionKind = 'publish' | 'withdraw';

export class BoardPublicationSignerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BoardPublicationSignerError';
  }
}

interface Ed25519Keyset {
  keys: Map<string, crypto.KeyObject>;
  publicKeys: Map<string, crypto.KeyObject>;
  retired: Set<string>;
  activeKeyId: string;
  fingerprints: Set<string>;
}

const KEYSET_ENV = {
  publication: {
    keysVar: 'RELAYHALL_BOARD_PUBLICATION_KEYS',
    activeVar: 'RELAYHALL_BOARD_PUBLICATION_ACTIVE_KEY',
    retiredVar: 'RELAYHALL_BOARD_PUBLICATION_RETIRED_KEYS',
  },
  broker: {
    keysVar: 'RELAYHALL_BOARD_BROKER_KEYS',
    activeVar: 'RELAYHALL_BOARD_BROKER_ACTIVE_KEY',
    retiredVar: 'RELAYHALL_BOARD_BROKER_RETIRED_KEYS',
  },
} as const;

type AuthorityKind = keyof typeof KEYSET_ENV;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function computeCanonicalRequestDigest(payload: {
  operation: 'get' | 'search';
  ref?: string;
  query?: string;
  deploymentId: string;
  sourceId: string;
  filters?: Record<string, unknown>;
  projection?: readonly string[];
  limit?: number;
}): string {
  return sha256Hex(canonicalJson(payload));
}

function base64url(value: Buffer | string): string {
  return (Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')).toString('base64url');
}

function decodeJwtPart<T>(segment: string, label: string): T {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
  } catch {
    throw new BoardPublicationSignerError('TOKEN_MALFORMED', `invalid JWT ${label}`);
  }
}

export function boardAuthorityConfigured(
  authority: AuthorityKind,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const cfg = KEYSET_ENV[authority];
  return Boolean(env[cfg.keysVar] && env[cfg.activeVar]);
}

export function boardPublicationSigningConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return boardAuthorityConfigured('publication', env) && boardAuthorityConfigured('broker', env);
}

function loadKeyset(authority: AuthorityKind, env: NodeJS.ProcessEnv = process.env): Ed25519Keyset {
  const cfg = KEYSET_ENV[authority];
  const raw = env[cfg.keysVar];
  const activeKeyId = env[cfg.activeVar] || '';
  if (!raw || !activeKeyId) {
    throw new BoardPublicationSignerError(
      'SIGNING_KEYSET_MISSING',
      `${cfg.keysVar} and ${cfg.activeVar} must be set`,
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new BoardPublicationSignerError('SIGNING_KEYSET_INVALID', `${cfg.keysVar} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BoardPublicationSignerError('SIGNING_KEYSET_INVALID', `${cfg.keysVar} must be an object`);
  }
  const keys = new Map<string, crypto.KeyObject>();
  const publicKeys = new Map<string, crypto.KeyObject>();
  const fingerprints = new Set<string>();
  for (const [kid, val] of Object.entries(parsed)) {
    if (typeof val !== 'string' || !val.trim()) {
      throw new BoardPublicationSignerError('SIGNING_KEYSET_INVALID', `empty key entry '${kid}'`);
    }
    let priv: crypto.KeyObject;
    try {
      priv = crypto.createPrivateKey({
        key: Buffer.from(val, 'base64'),
        format: 'der',
        type: 'pkcs8',
      });
    } catch {
      throw new BoardPublicationSignerError('SIGNING_KEYSET_INVALID', `key entry '${kid}' is not PKCS#8 DER`);
    }
    if (priv.asymmetricKeyType !== 'ed25519') {
      throw new BoardPublicationSignerError('SIGNING_KEYSET_INVALID', `key entry '${kid}' must be Ed25519`);
    }
    const pub = crypto.createPublicKey(priv);
    const pubDer = pub.export({ format: 'der', type: 'spki' });
    fingerprints.add(sha256Hex(pubDer));
    keys.set(kid, priv);
    publicKeys.set(kid, pub);
  }
  const retired = new Set(
    (env[cfg.retiredVar] || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  if (!keys.has(activeKeyId)) {
    throw new BoardPublicationSignerError('SIGNING_KEYSET_INVALID', `${cfg.activeVar} names no entry in ${cfg.keysVar}`);
  }
  if (retired.has(activeKeyId)) {
    throw new BoardPublicationSignerError('SIGNING_KEYSET_INVALID', `active ${authority} key cannot also be retired`);
  }
  return { keys, publicKeys, retired, activeKeyId, fingerprints };
}

function assertAuthoritiesSeparated(env: NodeJS.ProcessEnv = process.env): {
  publication: Ed25519Keyset;
  broker: Ed25519Keyset;
} {
  const publication = loadKeyset('publication', env);
  const broker = loadKeyset('broker', env);
  for (const kid of publication.keys.keys()) {
    if (broker.keys.has(kid)) {
      throw new BoardPublicationSignerError(
        'AUTHORITY_KEY_COLLISION',
        `publication and broker signing authorities must not share key id '${kid}'`,
      );
    }
  }
  for (const fp of publication.fingerprints) {
    if (broker.fingerprints.has(fp)) {
      throw new BoardPublicationSignerError(
        'AUTHORITY_KEY_COLLISION',
        'publication and broker signing authorities must use distinct Ed25519 key material',
      );
    }
  }
  return { publication, broker };
}

export function publicJwksForAuthority(
  authority: AuthorityKind,
  env: NodeJS.ProcessEnv = process.env,
): { keys: Array<Record<string, string>> } {
  if (!boardAuthorityConfigured(authority, env)) {
    return { keys: [] };
  }
  const ks = loadKeyset(authority, env);
  const keys: Array<Record<string, string>> = [];
  for (const [kid, pub] of ks.publicKeys) {
    if (ks.retired.has(kid)) continue;
    const jwk = pub.export({ format: 'jwk' }) as Record<string, string>;
    delete jwk.d;
    keys.push({ ...jwk, kid, use: 'sig', alg: 'EdDSA' });
  }
  return { keys };
}

function signJwt(
  authority: AuthorityKind,
  typ: string,
  claims: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const separated = assertAuthoritiesSeparated(env);
  const ks = separated[authority];
  const key = ks.keys.get(ks.activeKeyId)!;
  const header = { alg: 'EdDSA', typ, kid: ks.activeKeyId };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf8'), key);
  return `${signingInput}.${sig.toString('base64url')}`;
}

function verifyJwt<T extends { iss: string; aud: string; iat: number; nbf: number; exp: number }>(
  token: unknown,
  authority: AuthorityKind,
  expectedTyp: string,
  expected: { issuer?: string; audience?: string; nowSeconds?: number },
  env: NodeJS.ProcessEnv = process.env,
): T {
  if (typeof token !== 'string') {
    throw new BoardPublicationSignerError('TOKEN_MALFORMED', 'token must be a string');
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new BoardPublicationSignerError('TOKEN_MALFORMED', 'token must have 3 JWT segments');
  }
  const header = decodeJwtPart<{ alg?: unknown; typ?: unknown; kid?: unknown }>(parts[0], 'header');
  if (!header || typeof header !== 'object' || header.alg !== 'EdDSA' || header.typ !== expectedTyp || typeof header.kid !== 'string') {
    throw new BoardPublicationSignerError('TOKEN_INVALID_HEADER', `unexpected JWT header for ${expectedTyp}`);
  }
  const separated = assertAuthoritiesSeparated(env);
  const ks = separated[authority];
  const pub = ks.publicKeys.get(header.kid);
  if (!pub) {
    throw new BoardPublicationSignerError('TOKEN_UNKNOWN_KEY', `unknown ${authority} key id '${header.kid}'`);
  }
  const signingInput = `${parts[0]}.${parts[1]}`;
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(parts[2], 'base64url');
  } catch {
    throw new BoardPublicationSignerError('TOKEN_MALFORMED', 'invalid signature encoding');
  }
  if (!crypto.verify(null, Buffer.from(signingInput, 'utf8'), pub, sigBytes)) {
    throw new BoardPublicationSignerError('TOKEN_BAD_SIGNATURE', 'Ed25519 signature verification failed');
  }
  const claims = decodeJwtPart<T>(parts[1], 'claims');
  if (!claims || typeof claims !== 'object') {
    throw new BoardPublicationSignerError('TOKEN_MALFORMED', 'claims must be an object');
  }
  if (expected.issuer !== undefined && claims.iss !== expected.issuer) {
    throw new BoardPublicationSignerError('TOKEN_ISSUER_MISMATCH', 'token issuer mismatch');
  }
  if (expected.audience !== undefined && claims.aud !== expected.audience) {
    throw new BoardPublicationSignerError('TOKEN_AUDIENCE_MISMATCH', 'token audience mismatch');
  }
  const now = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || now >= claims.exp) {
    throw new BoardPublicationSignerError('TOKEN_EXPIRED', 'token has expired');
  }
  if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || now + BOARD_PUBLICATION_SKEW_SECONDS < claims.nbf) {
    throw new BoardPublicationSignerError('TOKEN_NOT_YET_VALID', 'token nbf is in the future');
  }
  return claims;
}

export interface BoardApprovedProjectCompartment {
  projectId: string;
  compartmentId: string;
}

export interface BoardCapabilityClaims {
  iss: string;
  aud: string;
  protocolVersion: 2;
  audience: 'project';
  releaseAuthorization: 'current';
  deploymentId: string;
  sourceId: string;
  connectorPrincipalId: string;
  policyGeneration: number;
  approvedProjects: BoardApprovedProjectCompartment[];
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
}

export function signBoardPublicationCapability(
  input: {
    issuer: string;
    sourceId: string;
    deploymentId: string;
    connectorPrincipalId: string;
    policyGeneration: number;
    approvedProjects: BoardApprovedProjectCompartment[];
    ttlSeconds?: number;
    nowSeconds?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): { token: string; claims: BoardCapabilityClaims } {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = Math.max(
    1,
    Math.min(
      Math.trunc(input.ttlSeconds ?? BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS),
      BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS,
    ),
  );
  const claims: BoardCapabilityClaims = {
    iss: input.issuer,
    aud: input.sourceId,
    protocolVersion: 2,
    audience: 'project',
    releaseAuthorization: 'current',
    deploymentId: input.deploymentId,
    sourceId: input.sourceId,
    connectorPrincipalId: input.connectorPrincipalId,
    policyGeneration: input.policyGeneration,
    approvedProjects: input.approvedProjects.map((entry) => ({
      projectId: entry.projectId.toLowerCase(),
      compartmentId: entry.compartmentId.toLowerCase(),
    })),
    iat: now,
    nbf: now - BOARD_PUBLICATION_SKEW_SECONDS,
    exp: now + ttl,
    jti: crypto.randomBytes(16).toString('base64url'),
  };
  const token = signJwt('publication', BOARD_PUBLICATION_CAPABILITY_TYP, claims as unknown as Record<string, unknown>, env);
  return { token, claims };
}

export function verifyBoardPublicationCapability(
  token: unknown,
  expected: {
    issuer?: string;
    sourceId: string;
    deploymentId: string;
    connectorPrincipalId?: string;
    minPolicyGeneration?: number;
    nowSeconds?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): BoardCapabilityClaims {
  const claims = verifyJwt<BoardCapabilityClaims>(
    token,
    'publication',
    BOARD_PUBLICATION_CAPABILITY_TYP,
    { issuer: expected.issuer, audience: expected.sourceId, nowSeconds: expected.nowSeconds },
    env,
  );
  if (claims.protocolVersion !== 2 || claims.audience !== 'project' || claims.releaseAuthorization !== 'current') {
    throw new BoardPublicationSignerError('CAPABILITY_UNSUPPORTED', 'unsupported capability protocol or audience');
  }
  if (claims.deploymentId !== expected.deploymentId || claims.sourceId !== expected.sourceId) {
    throw new BoardPublicationSignerError('CAPABILITY_DEPLOYMENT_MISMATCH', 'capability deployment/source mismatch');
  }
  if (expected.connectorPrincipalId && claims.connectorPrincipalId !== expected.connectorPrincipalId) {
    throw new BoardPublicationSignerError('CAPABILITY_CONNECTOR_MISMATCH', 'capability connector identity mismatch');
  }
  if (claims.exp - claims.iat > BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS + BOARD_PUBLICATION_SKEW_SECONDS) {
    throw new BoardPublicationSignerError('CAPABILITY_TTL_EXCEEDED', 'capability lifetime exceeds pilot cap');
  }
  if (expected.minPolicyGeneration !== undefined && claims.policyGeneration < expected.minPolicyGeneration) {
    throw new BoardPublicationSignerError('CAPABILITY_POLICY_STALE', 'capability policy generation is stale');
  }
  return claims;
}

export interface BoardDecisionClaims {
  iss: string;
  aud: string;
  protocolVersion: 2;
  audience: 'project';
  releaseAuthorization: 'current';
  deploymentId: string;
  sourceId: string;
  connectorPrincipalId: string;
  policyGeneration: number;
  kind: BoardObjectKind;
  objectId: string;
  decision: BoardDecisionKind;
  decisionSeq: number;
  projectId: string | null;
  compartmentId: string | null;
  sourceRevision: string;
  payloadDigest: string | null;
  removalReason: string | null;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
}

export function signBoardPublicationDecision(
  input: {
    issuer: string;
    sourceId: string;
    deploymentId: string;
    connectorPrincipalId: string;
    policyGeneration: number;
    kind: BoardObjectKind;
    objectId: string;
    decision: BoardDecisionKind;
    decisionSeq: number;
    projectId: string | null;
    compartmentId: string | null;
    sourceRevision: string;
    payloadDigest: string | null;
    removalReason?: string | null;
    ttlSeconds?: number;
    nowSeconds?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): { token: string; claims: BoardDecisionClaims } {
  if (input.decision === 'publish') {
    if (!input.projectId || input.compartmentId !== input.projectId || !input.payloadDigest) {
      throw new BoardPublicationSignerError('DECISION_INVALID', 'publish decision requires matching projectId, compartmentId, and payloadDigest');
    }
  } else if (input.payloadDigest !== null) {
    throw new BoardPublicationSignerError('DECISION_INVALID', 'withdraw decision must not carry payloadDigest');
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = Math.max(60, Math.min(Math.trunc(input.ttlSeconds ?? 3600), 86400));
  const claims: BoardDecisionClaims = {
    iss: input.issuer,
    aud: input.sourceId,
    protocolVersion: 2,
    audience: 'project',
    releaseAuthorization: 'current',
    deploymentId: input.deploymentId,
    sourceId: input.sourceId,
    connectorPrincipalId: input.connectorPrincipalId,
    policyGeneration: input.policyGeneration,
    kind: input.kind,
    objectId: input.objectId.toLowerCase(),
    decision: input.decision,
    decisionSeq: input.decisionSeq,
    projectId: input.projectId ? input.projectId.toLowerCase() : null,
    compartmentId: input.compartmentId ? input.compartmentId.toLowerCase() : null,
    sourceRevision: input.sourceRevision,
    payloadDigest: input.payloadDigest,
    removalReason: input.removalReason ?? null,
    iat: now,
    nbf: now - BOARD_PUBLICATION_SKEW_SECONDS,
    exp: now + ttl,
    jti: crypto.randomBytes(16).toString('base64url'),
  };
  const token = signJwt('publication', BOARD_PUBLICATION_DECISION_TYP, claims as unknown as Record<string, unknown>, env);
  return { token, claims };
}

export function verifyBoardPublicationDecision(
  token: unknown,
  expected: {
    issuer?: string;
    sourceId: string;
    deploymentId: string;
    nowSeconds?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): BoardDecisionClaims {
  const claims = verifyJwt<BoardDecisionClaims>(
    token,
    'publication',
    BOARD_PUBLICATION_DECISION_TYP,
    { issuer: expected.issuer, audience: expected.sourceId, nowSeconds: expected.nowSeconds },
    env,
  );
  if (claims.protocolVersion !== 2 || claims.deploymentId !== expected.deploymentId || claims.sourceId !== expected.sourceId) {
    throw new BoardPublicationSignerError('DECISION_DEPLOYMENT_MISMATCH', 'decision deployment/source mismatch');
  }
  return claims;
}

export interface BoardBrokerAuthorizedPair {
  kind: BoardObjectKind;
  objectId: string;
  projectId: string;
  compartmentId: string;
  sourceRevision: string;
}

export interface BoardBrokerGrantClaims {
  iss: string;
  aud: string;
  deploymentId: string;
  sourceId: string;
  mapping: 'project-inherited';
  operation: 'get' | 'search';
  callerPrincipalId: string;
  delegationChain: string[] | null;
  requestDigest: string;
  authorizedPairs: BoardBrokerAuthorizedPair[];
  authzGeneration: number;
  policyGeneration: number;
  nonce: string;
  iat: number;
  nbf: number;
  exp: number;
}

export function signBoardBrokerGrant(
  input: {
    issuer: string;
    audience: string;
    deploymentId: string;
    sourceId: string;
    operation: 'get' | 'search';
    callerPrincipalId: string;
    delegationChain?: string[] | null;
    requestDigest: string;
    authorizedPairs: BoardBrokerAuthorizedPair[];
    authzGeneration: number;
    policyGeneration?: number;
    nonce?: string;
    ttlSeconds?: number;
    nowSeconds?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): { token: string; claims: BoardBrokerGrantClaims } {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = Math.max(
    1,
    Math.min(
      Math.trunc(input.ttlSeconds ?? BOARD_BROKER_GRANT_MAX_TTL_SECONDS),
      BOARD_BROKER_GRANT_MAX_TTL_SECONDS,
    ),
  );
  const claims: BoardBrokerGrantClaims = {
    iss: input.issuer,
    aud: input.audience,
    deploymentId: input.deploymentId,
    sourceId: input.sourceId,
    mapping: 'project-inherited',
    operation: input.operation,
    callerPrincipalId: input.callerPrincipalId,
    delegationChain: input.delegationChain ? [...input.delegationChain] : null,
    requestDigest: input.requestDigest,
    authorizedPairs: input.authorizedPairs.map((pair) => ({
      ...pair,
      objectId: pair.objectId.toLowerCase(),
      projectId: pair.projectId.toLowerCase(),
      compartmentId: pair.compartmentId.toLowerCase(),
    })),
    authzGeneration: input.authzGeneration,
    policyGeneration: input.policyGeneration ?? 1,
    nonce: input.nonce ?? crypto.randomBytes(16).toString('base64url'),
    iat: now,
    nbf: now - BOARD_PUBLICATION_SKEW_SECONDS,
    exp: now + ttl,
  };
  const token = signJwt('broker', BOARD_BROKER_GRANT_TYP, claims as unknown as Record<string, unknown>, env);
  return { token, claims };
}

export function verifyBoardBrokerGrant(
  token: unknown,
  expected: {
    issuer?: string;
    audience: string;
    deploymentId: string;
    sourceId: string;
    operation: 'get' | 'search';
    requestDigest: string;
    nowSeconds?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): BoardBrokerGrantClaims {
  const claims = verifyJwt<BoardBrokerGrantClaims>(
    token,
    'broker',
    BOARD_BROKER_GRANT_TYP,
    { issuer: expected.issuer, audience: expected.audience, nowSeconds: expected.nowSeconds },
    env,
  );
  if (claims.deploymentId !== expected.deploymentId || claims.sourceId !== expected.sourceId) {
    throw new BoardPublicationSignerError('GRANT_DEPLOYMENT_MISMATCH', 'broker grant deployment/source mismatch');
  }
  if (claims.operation !== expected.operation || claims.requestDigest !== expected.requestDigest) {
    throw new BoardPublicationSignerError('GRANT_REQUEST_MISMATCH', 'broker grant does not match this exact request');
  }
  if (claims.exp - claims.iat > BOARD_BROKER_GRANT_MAX_TTL_SECONDS + BOARD_PUBLICATION_SKEW_SECONDS) {
    throw new BoardPublicationSignerError('GRANT_TTL_EXCEEDED', 'broker grant lifetime exceeds pilot cap');
  }
  return claims;
}
