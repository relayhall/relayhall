/**
 * GatewaySecurity — shared cryptographic primitives, fail-closed work-plane
 * scope/object intersections, platform signature checks, anti-oracle refusal
 * builder, and runtime kill switch for the F8 Messaging Gateway border.
 */
import crypto from 'crypto';
import type { Response } from 'express';
import { delegableScopes } from '../../utils/identityScopes';
import type { DelegationOwnRule } from '../AuthorizationService';

export const GATEWAY_WORK_PLANE_SCOPES = [
  'projects:read',
  'phases:read',
  'tasks:read',
  'reports:read',
  'knowledge-contents:read',
  'tasks:write',
  'reports:write',
] as const;

export type GatewayWorkPlaneScope = (typeof GATEWAY_WORK_PLANE_SCOPES)[number];

export const GATEWAY_VENUE_KINDS = ['dm', 'group_dm', 'channel', 'thread', 'room'] as const;
export type GatewayVenueKind = (typeof GATEWAY_VENUE_KINDS)[number];

export const GATEWAY_VERIFICATION_MODES = ['gateway_attested', 'discord_ed25519', 'slack_hmac_sha256'] as const;
export type GatewayVerificationMode = (typeof GATEWAY_VERIFICATION_MODES)[number];

export const GATEWAY_EVENT_MAX_SKEW_MS = 300_000;
export const GATEWAY_EVENT_DEDUP_TTL_SECONDS = 900;
export const GATEWAY_CHALLENGE_TTL_SECONDS = 900;
export const GATEWAY_CHALLENGE_MAX_ATTEMPTS = 5;
export const GATEWAY_OBO_DEFAULT_TTL_SECONDS = 300;
export const GATEWAY_OBO_MIN_TTL_SECONDS = 30;
export const GATEWAY_OBO_MAX_TTL_SECONDS = 900;

export const GATEWAY_CLEARANCE_REFUSED_CODE = 'GATEWAY_CLEARANCE_REFUSED';
export const GATEWAY_CLEARANCE_REFUSED_MESSAGE =
  'This operation is not permitted for the current user and venue clearance.';

export const OBO_TOKEN_PATTERN = /^rhob_[A-Za-z0-9_-]{43}$/;
export const URL_SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
export const TYPED_CONFIRM_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{8}$/;
export const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{1,62}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const WORK_SCOPE_SET = new Set<string>(GATEWAY_WORK_PLANE_SCOPES);

export class GatewayError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export function isGatewayBorderEnabled(): boolean {
  return process.env.RELAYHALL_GATEWAY_BORDER_ENABLED !== 'false';
}

export function assertGatewayBorderEnabled(): void {
  if (!isGatewayBorderEnabled()) {
    throw new GatewayError(503, 'GATEWAY_BORDER_DISABLED', 'Messaging gateway border is currently disabled');
  }
}

export function gatewayClearanceRefusedBody(): { error: { code: string; message: string } } {
  return {
    error: {
      code: GATEWAY_CLEARANCE_REFUSED_CODE,
      message: GATEWAY_CLEARANCE_REFUSED_MESSAGE,
    },
  };
}

export function sendGatewayClearanceRefused(res: Response): void {
  res.status(403).json(gatewayClearanceRefusedBody());
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function equalHex(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || a.length !== b.length) return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function generateUrlSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function generateCrockfordConfirmCode(): string {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (const byte of bytes) out += CROCKFORD[byte & 31];
  return out;
}

export function generateOboToken(): string {
  return `rhob_${crypto.randomBytes(32).toString('base64url')}`;
}

export function oboKeyIdFromSecret(): string {
  return `obo_${crypto.randomBytes(12).toString('hex')}`;
}

function isolationSecretKey(): Buffer {
  const explicit = (process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET ?? '').trim();
  if (explicit.length >= 16) {
    return crypto.createHash('sha256').update(`relayhall-gw-iso-explicit:${explicit}`, 'utf8').digest();
  }
  const credKeys = (process.env.RELAYHALL_CREDENTIAL_KEYS ?? '').trim();
  const jwtSecret = (process.env.JWT_SECRET ?? '').trim();
  if (credKeys || jwtSecret) {
    return crypto.createHash('sha256').update(`relayhall-gw-iso:${credKeys}:${jwtSecret}`, 'utf8').digest();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new GatewayError(503, 'GATEWAY_ISOLATION_SECRET_UNCONFIGURED',
      'Gateway session isolation key requires RELAYHALL_GATEWAY_ISOLATION_SECRET or RELAYHALL_CREDENTIAL_KEYS');
  }
  return crypto.createHash('sha256').update('relayhall-gw-iso-nonprod-fallback', 'utf8').digest();
}

export function deriveGatewayIsolationKeys(input: {
  provider: string;
  workspaceId: string;
  subjectAccountId: string;
  identityLinkId: string;
  venueKind: string;
  venueExternalId: string;
  clearanceEpoch: number;
}): {
  userSessionKey: string;
  venueSessionKey: string;
  sessionIsolationKey: string;
  clearanceEpoch: number;
} {
  const key = isolationSecretKey();
  const hmac = (msg: string) => crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex');
  const userSessionKey = `gw_usr_${hmac(`${input.provider}:${input.workspaceId}:${input.subjectAccountId}:${input.identityLinkId}`)}`;
  const venueSessionKey = `gw_ven_${hmac(`${input.provider}:${input.workspaceId}:${input.venueKind}:${input.venueExternalId}:${input.clearanceEpoch}`)}`;
  const sessionIsolationKey = `gw_iso_${hmac(`${userSessionKey}:${venueSessionKey}`)}`;
  return { userSessionKey, venueSessionKey, sessionIsolationKey, clearanceEpoch: input.clearanceEpoch };
}

export function clampOboTtlSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return GATEWAY_OBO_DEFAULT_TTL_SECONDS;
  const num = Number(raw);
  if (!Number.isFinite(num)) return GATEWAY_OBO_DEFAULT_TTL_SECONDS;
  return Math.max(GATEWAY_OBO_MIN_TTL_SECONDS, Math.min(GATEWAY_OBO_MAX_TTL_SECONDS, Math.floor(num)));
}

export function intersectGatewayScopes(input: {
  venueScopes: readonly string[];
  subjectScopes: readonly string[];
  sourceGatewayScopes: readonly string[];
  tokenScopes?: readonly string[] | null;
}): GatewayWorkPlaneScope[] {
  const delegableSubject = new Set(delegableScopes([...input.subjectScopes]));
  const venueSet = new Set(input.venueScopes);
  // W129 gap 4: the source credential lends only the work-plane scopes it names. `root` is never
  // delegable, so it stands for nothing here (it used to pass every work-plane scope).
  const sourceSet = new Set(input.sourceGatewayScopes.filter((s) => s !== 'root'));
  const tokenSet = input.tokenScopes ? new Set(input.tokenScopes) : null;

  return GATEWAY_WORK_PLANE_SCOPES.filter((scope) => {
    if (!WORK_SCOPE_SET.has(scope)) return false;
    if (!venueSet.has(scope)) return false;
    if (!delegableSubject.has(scope)) return false;
    if (!sourceSet.has(scope)) return false;
    if (tokenSet && !tokenSet.has(scope)) return false;
    return true;
  });
}

/**
 * W129 gap 4: the live authority a gateway's source credential lends, evaluated at every OBO acceptance
 * the same way `DelegationService.effectiveScopes` evaluates the gateway's own key: stored credential
 * scopes minus narrowed, ∩ the gateway principal's own expression, ∩ the owning Account's role-derived
 * scopes (a root Account's sentinel is the superset). `root` and `*:admin` never survive. No own
 * expression or no live owning Account means no authority (inheritance is never implicit).
 */
export function gatewaySourceAuthority(input: {
  credentialScopes: readonly string[];
  narrowedScopes: readonly string[];
  ownScopes: 'parent' | readonly string[] | null;
  ownerAccountScopes: readonly string[] | null;
}): string[] {
  if (input.ownScopes === null || input.ownerAccountScopes === null) return [];
  const narrowed = new Set(input.narrowedScopes);
  let effective = input.credentialScopes.filter((s) => !narrowed.has(s) && s !== 'root' && !s.endsWith(':admin'));
  if (input.ownScopes !== 'parent') {
    const own = new Set(input.ownScopes);
    effective = effective.filter((s) => own.has(s));
  }
  if (!input.ownerAccountScopes.includes('root')) {
    const owner = new Set(input.ownerAccountScopes);
    effective = effective.filter((s) => owner.has(s));
  }
  return [...new Set(effective)];
}

export function venueObjectsCapFor(projectFilterIds: readonly string[] | null): 'parent' | DelegationOwnRule[] {
  if (projectFilterIds === null) return 'parent';
  const ids = [...projectFilterIds];
  return [
    { resourceType: 'project', selectorForm: 'exact', selectorIds: ids, verbs: ['read', 'write'] },
    { resourceType: 'phase', selectorForm: 'all-in-project', selectorIds: ids, verbs: ['read'] },
    { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: ids, verbs: ['read', 'write'] },
    { resourceType: 'report', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read', 'write'] },
    { resourceType: 'service', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read'] },
  ];
}

export function normalizeVenueClearanceScopes(raw: unknown): GatewayWorkPlaneScope[] {
  if (!Array.isArray(raw)) {
    throw new GatewayError(422, 'INVALID_CLEARANCE_SCOPES', 'clearanceScopes must be an array of gateway work-plane scopes');
  }
  const normalized: GatewayWorkPlaneScope[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !WORK_SCOPE_SET.has(entry)) {
      throw new GatewayError(422, 'INVALID_CLEARANCE_SCOPES',
        `Unsupported gateway clearance scope; allowed scopes: ${GATEWAY_WORK_PLANE_SCOPES.join(', ')}`);
    }
    const typed = entry as GatewayWorkPlaneScope;
    if (!normalized.includes(typed)) normalized.push(typed);
  }
  return normalized;
}

export function normalizeProjectFilterIds(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new GatewayError(422, 'INVALID_PROJECT_FILTER', 'projectFilterIds must be null or an array of UUIDs');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
      throw new GatewayError(422, 'INVALID_PROJECT_FILTER', 'Each entry in projectFilterIds must be a valid project UUID');
    }
    const lower = item.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function resolveEd25519Key(verifyConfig: Record<string, unknown>): crypto.KeyObject | null {
  const inlineHex = typeof verifyConfig.publicKeyHex === 'string' ? verifyConfig.publicKeyHex.trim() : '';
  const envName = typeof verifyConfig.publicKeyEnv === 'string' ? verifyConfig.publicKeyEnv.trim() : '';
  const raw = inlineHex || (envName ? (process.env[envName] ?? '').trim() : '');
  if (!raw) return null;
  if (raw.includes('BEGIN PUBLIC KEY')) return crypto.createPublicKey(raw);
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw, 'hex')]);
    return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  }
  return null;
}

const INLINE_VERIFY_SECRET_KEY = /^(signingsecret|webhooksecret|clientsecret|apikey|privatekey|privatekeypem|secret|token)$/i;

export function isForbiddenVerifyConfigSecretKey(key: string): boolean {
  const compact = key.replace(/[_-]/g, '').toLowerCase();
  if (compact.endsWith('env')) return false;
  if (compact.startsWith('publickey')) return false;
  return INLINE_VERIFY_SECRET_KEY.test(compact)
    || compact.includes('secret')
    || compact.includes('privatekey')
    || compact.includes('apikey');
}

/**
 * Validates installation verifyConfigJson: refuses inline secret material so
 * secrets remain in env refs (`signingSecretEnv`) and never land in Postgres,
 * change-request JSONB, audit events, or GET responses (`B3`).
 */
export function normalizeVerifyConfigJson(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayError(422, 'INVALID_VERIFY_CONFIG', 'verifyConfigJson must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (isForbiddenVerifyConfigSecretKey(key)) {
      throw new GatewayError(
        422,
        'INVALID_VERIFY_CONFIG',
        'Inline webhook secrets are not permitted in verifyConfigJson; configure an env reference such as signingSecretEnv',
      );
    }
  }
  return { ...obj };
}

/** Redacts any sensitive verifyConfigJson keys on read (`B3`). */
export function redactVerifyConfigJson(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = isForbiddenVerifyConfigSecretKey(k) ? '[REDACTED]' : v;
  }
  return out;
}

function resolveSlackSigningSecret(verifyConfig: Record<string, unknown>): string | null {
  const envName = typeof verifyConfig.signingSecretEnv === 'string' ? verifyConfig.signingSecretEnv.trim() : '';
  const secret = envName ? (process.env[envName] ?? '') : '';
  return secret ? secret : null;
}

export function verifyPlatformEventSignature(input: {
  verificationMode: GatewayVerificationMode;
  verifyConfig: Record<string, unknown>;
  event: {
    eventId?: unknown;
    timestampMs?: unknown;
    signature?: unknown;
    signatureTimestamp?: unknown;
    rawBody?: unknown;
  };
}): void {
  const tsMs = Number(input.event.timestampMs);
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > GATEWAY_EVENT_MAX_SKEW_MS) {
    throw new GatewayError(401, 'GATEWAY_EVENT_TIMESTAMP_SKEW',
      'Gateway event timestamp is missing or outside the 300s clock skew window');
  }
  if (input.verificationMode === 'gateway_attested') return;
  const sig = typeof input.event.signature === 'string' ? input.event.signature.trim() : '';
  const sigTs = typeof input.event.signatureTimestamp === 'string'
    ? input.event.signatureTimestamp
    : String(input.event.signatureTimestamp ?? '');
  const rawBody = typeof input.event.rawBody === 'string' ? input.event.rawBody : '';
  if (!sig || !sigTs || !rawBody) {
    throw new GatewayError(401, 'GATEWAY_EVENT_SIGNATURE_INVALID', 'Missing platform event signature proof');
  }
  if (input.verificationMode === 'discord_ed25519') {
    const pubKey = resolveEd25519Key(input.verifyConfig);
    if (!pubKey || !/^[0-9a-fA-F]{128}$/.test(sig)) {
      throw new GatewayError(401, 'GATEWAY_EVENT_SIGNATURE_INVALID', 'Invalid Discord Ed25519 signature or verifier key');
    }
    const ok = crypto.verify(null, Buffer.from(`${sigTs}${rawBody}`, 'utf8'), pubKey, Buffer.from(sig, 'hex'));
    if (!ok) {
      throw new GatewayError(401, 'GATEWAY_EVENT_SIGNATURE_INVALID', 'Discord Ed25519 signature verification failed');
    }
    return;
  }
  if (input.verificationMode === 'slack_hmac_sha256') {
    const secret = resolveSlackSigningSecret(input.verifyConfig);
    if (!secret) {
      throw new GatewayError(401, 'GATEWAY_EVENT_SIGNATURE_INVALID', 'Slack signing secret is not configured');
    }
    const expected = 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${sigTs}:${rawBody}`, 'utf8').digest('hex');
    if (!equalHex(expected.toLowerCase(), sig.toLowerCase())) {
      throw new GatewayError(401, 'GATEWAY_EVENT_SIGNATURE_INVALID', 'Slack HMAC-SHA256 signature verification failed');
    }
  }
}
