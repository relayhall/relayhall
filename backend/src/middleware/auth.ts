import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import {
  getApiKey,
  getReportsReadKey,
  equalSecret,
} from '../config/secrets';
import { verifyDashboardToken } from '../utils/dashboardToken';
import { principalService, parsePrincipalKey, Principal } from '../services/PrincipalService';
import type { AuthorizationActor } from '../services/AuthorizationService';
import type { AuditAuthMethod } from '../services/AuditService';
import { isFlagOn, FLAG_AUTH_REQUIRE_PRINCIPAL, FLAG_SESSIONS } from '../utils/featureFlags';
import { LEGACY_SERVICE_SCOPES, scopesForRole } from '../utils/identityScopes';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { delegationService, DelegationEvaluatorError, boundAgentContextIsLive, isAppointedMainConnector } from '../services/DelegationService';
import { AGENT_EXCLUDED_SCOPES } from '../services/AgentMintService';
import { SESSION_COOKIE_NAME, loginSessionService } from '../services/LoginSessionService';
import { resolveActiveLoginSession, SessionAuthenticationUnavailableError } from '../services/sessionAuthentication';
import { readCookie } from '../utils/cookies';
import { evaluateTransportPin } from '../utils/credentialAcceptance';
import type { TransportClass } from '../utils/transportMap';
import { auditService } from '../services/AuditService';
import type { DelegationActorLink } from '../services/AuthorizationService';
import { cliHandoffService, equalHex, type HandoffRow } from '../services/CliHandoffService';
import { normalizeHandoffPath, readHandoffAdmits } from '../utils/cliHandoffPaths';
import { runInCliHandoff, currentCliHandoff } from '../utils/cliHandoffContext';
import { canonicalSha256 } from '../utils/jcs';
import { normalizePathForScope } from '../utils/scopeMap';
import { gatewayOboService } from '../services/gateway/GatewayOboService';
import { GatewayError, gatewayClearanceRefusedBody } from '../services/gateway/GatewaySecurity';
import { runInGatewayOboContext, type GatewayOboContext } from '../utils/gatewayOboContext';

// §10: every legacy authentication carries an audited legacy marker,
// throttled per credential-hour so the ledger records presence, not volume.
const legacyAuditWindows = new Map<string, number>();
const LEGACY_AUDIT_WINDOW_MS = 60 * 60 * 1000;

function shouldAuditLegacy(key: string): boolean {
  const now = Date.now();
  const last = legacyAuditWindows.get(key) ?? 0;
  if (now - last < LEGACY_AUDIT_WINDOW_MS) return false;
  legacyAuditWindows.set(key, now);
  return true;
}

const API_KEY = getApiKey();
const REPORTS_READ_KEY = getReportsReadKey();

export interface AuthRequest extends Request {
  userId?: string;
  /** AZ-S3: middleware-resolved delegation chain (acting first). */
  delegationLinks?: DelegationActorLink[] | null;
  /** Resolved identity row; undefined for pre-substrate/unknown identities. */
  principal?: Principal;
  /** Explicit route scopes. Missing/null is an invalid fail-closed state. */
  scopes?: string[] | null;
  credentialId?: string;
  /** auth_sessions.role_snapshot — only set when RELAYHALL_SESSIONS is on. */
  sessionRole?: string | null;
  /** Owning Account role for a deriving Main credential with `tasks:admin` in force (§3.4, E203, E696). */
  mainAccountRole?: string | null;
  /** §3.6 (E204): server-derived credential authority facts for GET /principals/me and session brief disclosure. */
  credentialAuthority?: {
    source: 'account-role' | 'credential' | 'gateway-obo';
    accountPrincipalId: string | null;
    accountRole: string | null;
    narrowedScopes: string[];
    storedScopes: string[];
    ownerControl: boolean;
    oauthMainTransition: boolean;
    mintCeiling: string[];
    viaGatewayServiceId?: string | null;
  } | null;
  /** The live login session this request arrived on, when it did (SS-W1). */
  sessionId?: string;
  /** Populated by the shared authorization middleware after its route ceiling. */
  authorizationActor?: AuthorizationActor;
  /** Server-derived authentication mechanism for audit attribution. */
  authMethod?: AuditAuthMethod;
  /** CLI step-up §7.3: the hand-off a `cli_session` request performs. */
  handoffId?: string;
  /** CLI step-up §7.3: who asked for it, as the server verified it. Never authority. */
  requestedBy?: { principalId: string; credentialId: string };
  isGatewayService?: boolean;
  gatewayServiceId?: string;
  /** §3(a): stripped control flag for shepherded-Task acknowledgement. */
  acknowledgeShepherd?: boolean;
  /** Execution Options v3.8 §2: memoized live automation-mark lookup for Connector credentials. */
  isAutomationConnector?: boolean;
}

export function isGatewayControlRestAllowed(method: string, mountedPath: string): boolean {
  const upper = method.toUpperCase();
  const clean = normalizePathForScope(mountedPath).replace(/\/+$/, '') || '/';
  if (upper === 'POST') {
    return (
      clean === '/gateway/verify'
      || clean === '/gateway/verifications/confirm'
      || clean === '/gateway/access-check'
      || clean === '/gateway/execute'
      || clean === '/gateway/venues/watchdog-report'
      || clean === '/gateway/venues/ack-reset'
      || clean === '/gateway/confirmations'
      || clean === '/oauth/token'
      || clean === '/principals/me/brief'
    );
  }
  if (upper === 'GET') {
    return (
      clean === '/principals/me'
      || /^\/gateway\/verifications\/[^/]+\/status$/.test(clean)
    );
  }
  return false;
}

/** The MCP envelope route (`mcp/provenance` MCP_ROUTE_PATH; pinned equal by gatewayBorderSecurity). On it a
 * gateway key is admitted only under the MCP stamp: the per-tool gate in `mcp/server` then confines it to
 * the gateway control tools, and every tool's dispatched route meets this same acceptance again. */
export const GATEWAY_MCP_ENVELOPE_PATH = '/mcp';

/** The one refusal a gateway Service's own `rh_` key meets on any door but the control endpoints
 * (design F8 §2.0 A.1, §2.1). Same status, code and body on every door. */
export const GATEWAY_OBO_CREDENTIAL_REQUIRED_BODY = Object.freeze({
  error: 'Forbidden',
  code: 'GATEWAY_OBO_CREDENTIAL_REQUIRED',
  message: 'A gateway service credential may only call gateway control endpoints; present a verified user rhob_ OBO credential for board operations.',
});

/** Whether a gateway key may be accepted at this door: a control endpoint, or the MCP envelope under the
 * MCP stamp. A door with no REST shape (the /events/ws socket, the OTLP/gRPC ingress, the CLI hand-off
 * requester) names a path that is not a control endpoint, so it is refused. */
export function gatewayKeyDoorAllowed(method: string | undefined, mountedPath: string, stamped: TransportClass): boolean {
  if (stamped === 'mcp' && mountedPath === GATEWAY_MCP_ENVELOPE_PATH) return true;
  return typeof method === 'string' && isGatewayControlRestAllowed(method, mountedPath);
}

export async function acceptGatewayOboBearer(
  req: AuthRequest,
  rawToken: string,
  transport: 'api' | 'mcp',
): Promise<GatewayOboContext> {
  const accepted = await gatewayOboService.acceptGatewayOboCredential(rawToken, transport);
  req.authMethod = 'gateway_obo';
  req.credentialId = accepted.credentialId;
  req.sessionId = undefined;
  req.sessionRole = null;
  req.mainAccountRole = null;
  req.scopes = accepted.scopesInForce;
  req.userId = accepted.subjectPrincipal.handle;
  req.principal = {
    ...accepted.subjectPrincipal,
    role: 'user',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as Principal;
  req.delegationLinks = accepted.delegationLinks;
  req.isGatewayService = false;
  req.gatewayServiceId = accepted.gatewayServiceId;
  req.credentialAuthority = {
    source: 'gateway-obo',
    accountPrincipalId: accepted.subjectPrincipal.id,
    accountRole: null,
    narrowedScopes: accepted.scopesInForce,
    storedScopes: accepted.scopesInForce,
    ownerControl: false,
    oauthMainTransition: false,
    mintCeiling: [],
    viaGatewayServiceId: accepted.gatewayServiceId,
  };
  return accepted.oboContext;
}

/**
 * Resolve a principal for a legacy identity string and attach it. Tolerant by
 * contract: attachment is additive telemetry until enforcement flips — any
 * failure leaves the request exactly as the pre-identity code built it.
 */
async function attachPrincipalByHandle(req: AuthRequest, handle: string): Promise<void> {
  const principal = await principalService.getPrincipalByHandle(handle);
  if (principal) {
    req.principal = principal;
  }
}

export const authMiddleware = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    // 1 (retired). The journal publish key branch (`x-journal-publish-key` →
    // journal_publisher + ['journal:publish']) left core with the Journal
    // plugin (P1.3 ruling A7). The header is no longer an authority source
    // here; the publish pipeline's external contract lives with the plugin.
    // Step numbering below follows spec b48bb799 §2.1 and is deliberately
    // NOT compacted.

    // 2. Scoped read-only key: GET-only access to reports (knowledge-fabric
    // connector). The journal:read half of this grant was trimmed with the
    // Journal extraction (P1.3 ruling A7) — journal paths now fail closed.
    const reportsReadKey = req.headers['x-reports-read-key'] as string;
    if (reportsReadKey) {
      const mountedPath = `${req.baseUrl || ''}${req.path}`;
      const scopedPath = /^\/reports(\/[0-9a-f-]{36})?\/?$/.test(mountedPath);
      const scopedMethod = req.method === 'GET';
      const revoked = equalSecret(reportsReadKey, REPORTS_READ_KEY)
        ? await principalService.isLegacyEnvKeyRevoked('RELAYHALL_REPORTS_READ_API_KEY')
        : false;
      if (!scopedPath || !scopedMethod || revoked || !equalSecret(reportsReadKey, REPORTS_READ_KEY)) {
        res.status(403).json({ error: 'Forbidden', message: 'Reports read key is invalid or out of scope' });
        return;
      }
      req.userId = 'reports_reader';
      req.scopes = ['reports:read'];
      req.authMethod = 'reports_read_key';
      principalService.bumpCredentialLastUsed('RELAYHALL_REPORTS_READ_API_KEY');
      await attachPrincipalByHandle(req, 'reports_reader');
      next();
      return;
    }
    // 3. Check for API key (non-expiring, for service accounts / automation).
    // A wrong value falls through to the bearer branch exactly as before; a
    // successfully-read revocation marker makes a matching value fall through
    // too (fail-close without changing the response shape).
    const apiKey = req.headers['x-api-key'];
    if (equalSecret(apiKey, API_KEY) && !(await principalService.isLegacyEnvKeyRevoked('RELAYHALL_API_KEY'))) {
      req.userId = 'service_account';
      req.scopes = [...LEGACY_SERVICE_SCOPES];
      req.authMethod = 'legacy_api_key';
      principalService.bumpCredentialLastUsed('RELAYHALL_API_KEY');
      await attachPrincipalByHandle(req, 'service_account');
      next();
      return;
    }

    const authHeader = req.headers.authorization;
    const mountedPath = `${req.baseUrl || ''}${req.path}`;

    // NOTE: the Content Engine media cookie (`nim_content_engine_media`) and
    // its artifact-route override left core with the CE plugin (P1.3 ruling
    // A5) — cookies are never an identity source here. The plugin mints and
    // verifies its own capability cookie.

    // 4. Principal API keys (`rh_…`, spec §3.1). New contract with nothing
    // legacy to preserve; every failure returns the exact 401 body a
    // malformed bearer produced before this branch existed.
    //
    // C4: the acceptance itself moved to `acceptPrincipalKey` below, which the
    // board's in-process MCP ingress calls with its own transport stamp. The
    // behaviour on this path is unchanged in every respect — same order, same
    // bodies, same codes — and the two ingresses can no longer drift apart in
    // what a credential is allowed to do, only in where it came from.
    if (authHeader && authHeader.startsWith('Bearer rh_')) {
      const outcome = await acceptPrincipalKey(req, authHeader, mountedPath, REST_TRANSPORT_STAMP);
      // R2: a gateway key off the control endpoints is refused INSIDE acceptPrincipalKey (403
      // GATEWAY_OBO_CREDENTIAL_REQUIRED), and answered by the denied branch below.
      if (outcome.kind === 'ok') {
        next();
        return;
      }
      if (outcome.kind === 'denied') { res.status(outcome.status).json(outcome.body); return; }
      // Unreachable under the guard above; fail closed rather than fall
      // through into the JWT arm with an rh_ token in hand.
      res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
      return;
    }

    if (authHeader && authHeader.startsWith('Bearer rhob_')) {
      try {
        const oboContext = await acceptGatewayOboBearer(
          req,
          authHeader.substring(7),
          REST_TRANSPORT_STAMP as 'api',
        );
        runInGatewayOboContext(oboContext, () => next());
        return;
      } catch (err) {
        if (err instanceof GatewayError) {
          if (err.code === 'GATEWAY_CLEARANCE_REFUSED') {
            res.status(403).json(gatewayClearanceRefusedBody());
            return;
          }
          res.status(err.status).json({
            error: err.status === 401 ? 'Unauthorized' : err.status === 503 ? 'Service Unavailable' : 'Forbidden',
            code: err.code,
            message: err.message,
          });
          return;
        }
        const errorId = logCaughtFailure('[Auth] gateway OBO authentication failed:', err);
        res.status(503).json({
          error: 'Service Unavailable',
          code: 'GATEWAY_OBO_AUTH_UNAVAILABLE',
          message: 'Gateway OBO authentication failed closed',
          errorId,
        });
        return;
      }
    }

    // 4b. CLI act session (`rhca_…`, CLI step-up design §7.3, slice CS-2).
    // Before the JWT branch, after the terminal `rh_` branch (an `rh_` header
    // never reaches it), and a cookie never mixes with it (the cookie branch
    // runs only without an Authorization header). Every refusal off the bound
    // request is byte-identical to an unauthenticated call (the outside
    // anchor): an act session confers nothing anywhere else.
    if (authHeader && authHeader.startsWith('Bearer rhca_')) {
      const accepted = await acceptCliActSession(req, authHeader.substring(7), mountedPath);
      if (accepted.kind === 'unauthenticated') {
        res.status(401).json({ error: 'Unauthorized', message: 'No token provided' });
        return;
      }
      if (accepted.kind === 'body-mismatch') {
        res.status(403).json({
          error: 'Forbidden', code: 'HANDOFF_BODY_MISMATCH',
          message: 'The request body is not the body the person approved (send finalBody from the exchange verbatim)',
        });
        return;
      }
      runInCliHandoff(accepted.context, () => {
        const context = currentCliHandoff()!;
        void (async () => {
          await cliHandoffService.recordUse(accepted.row, {
            principalId: req.principal!.id, handle: req.principal!.handle, authMethod: 'cli_session',
          });
          // The outcome is the ACT's own audit row, not the use row above.
          context.auditIds.length = 0;
          if (accepted.row.kind === 'act') {
            // §6.5: the act's status and audit row are on the hand-off BEFORE
            // the response leaves, so a status read after the answer is true.
            const end = res.end.bind(res) as (...args: unknown[]) => Response;
            (res as unknown as { end: (...args: unknown[]) => Response }).end = (...args: unknown[]): Response => {
              const auditId = context.auditIds.length ? context.auditIds[context.auditIds.length - 1] : null;
              cliHandoffService.recordOutcome(accepted.row.id, res.statusCode, auditId)
                .catch((err: unknown) => { logCaughtWarning('[Auth] CLI hand-off outcome write failed:', err); })
                .finally(() => { end(...args); });
              return res;
            };
          }
          next();
        })().catch((err: unknown) => {
          const errorId = logCaughtFailure('[Auth] CLI act session failed:', err);
          if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error', code: 'AUTH_FAILED', message: 'Authentication failed', errorId });
        });
      });
      return;
    }

    // 5. Bearer JWT (standard auth)
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      // 6. Server-side session cookie — inert until RELAYHALL_SESSIONS=on,
      // which SS-W1 is the wave that flips. Sits in the would-have-401'd slot
      // so every bearer-carrying request stays byte-identical.
      if (isFlagOn(FLAG_SESSIONS)) {
        const sessionToken = readCookie(req.headers.cookie, SESSION_COOKIE_NAME);
        if (sessionToken && (await attachSessionPrincipal(req, sessionToken))) {
          next();
          return;
        }
      }
      res.status(401).json({ error: 'Unauthorized', message: 'No token provided' });
      return;
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Verify token as an IDENTITY. A signature-valid capability token (the
    // browser cookie) carries no userId and must not authenticate the API.
    const decoded = verifyDashboardToken(token);

    if (decoded.principalId) {
      // v2 payload: principal id is authoritative, handle is the userId.
      req.userId = decoded.userId;
      const principal = await principalService.getPrincipalById(decoded.principalId);
      // Disabling a principal is documented as the kill switch, and it was
      // only ever enforced on the rh_ branch — a disabled principal's JWT
      // kept full access. A disabled identity is disabled on every path.
      if (principal && principal.status !== 'active') {
        res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
        return;
      }
      // AZ-A12 clause 3(a): a Group principal never authenticates, so a token
      // naming one is answered exactly like a disabled identity's.
      if (principal && principal.kind === 'group') {
        res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
        return;
      }
      if (principal) {
        req.principal = principal;
        req.userId = principal.handle;
      } else if (isFlagOn(FLAG_AUTH_REQUIRE_PRINCIPAL)) {
        res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
        return;
      }
    } else {
      // Legacy payload: resolve by handle; an unknown handle keeps today's
      // behaviour and feeds the telemetry that gates the CB-8 flag flip.
      const { principal, degraded } = await principalService.resolveHandle(decoded.userId);
      if (principal && principal.status !== 'active') {
        res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
        return;
      }
      // AZ-A12 clause 3(a): the handle path refuses a Group principal too.
      if (principal && principal.kind === 'group') {
        res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
        return;
      }
      if (principal) {
        req.principal = principal;
        req.userId = principal.handle;
      } else {
        req.userId = decoded.userId;
        if (degraded) {
          // Substrate unreadable — NOT evidence that this handle lacks a
          // principal. Kept out of the CB-8 gate feed; the throttled
          // PrincipalService warning already records the outage itself.
          if (isFlagOn(FLAG_AUTH_REQUIRE_PRINCIPAL)) {
            res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
            return;
          }
        } else {
          console.warn(`[auth] unknown-handle-jwt handle=${decoded.userId} path=${mountedPath}`);
          if (isFlagOn(FLAG_AUTH_REQUIRE_PRINCIPAL)) {
            res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
            return;
          }
        }
      }
    }
    req.scopes = scopesForRole(resolveActorRole({
      handle: req.userId ?? '',
      principalRole: req.principal?.role,
    }));
    req.authMethod = 'dashboard_jwt';

    next();
  } catch (error) {
    if (error instanceof SessionAuthenticationUnavailableError) {
      const errorId = logCaughtFailure('[Auth] session authentication lookup unavailable:', error.cause);
      res.status(503).json({ error: 'Service Unavailable', code: 'SESSION_AUTH_UNAVAILABLE', message: 'Session authentication is temporarily unavailable', errorId });
      return;
    }
    if (error instanceof jwt.TokenExpiredError) {
      res.status(401).json({ error: 'Unauthorized', message: 'Token expired' });
      return;
    }

    if (error instanceof jwt.JsonWebTokenError) {
      res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
      return;
    }

    const errorId = logCaughtFailure('[Auth] authentication failed:', error);
    res.status(500).json({ error: 'Internal Server Error', code: 'AUTH_FAILED', message: 'Authentication failed', errorId });
  }
};

/**
 * Session-cookie resolution (spec §2.1 step 6). Returns true only when a
 * live, unexpired, un-idled, unrevoked session row resolves to an active
 * principal. An unreadable lookup throws a typed unavailable outcome.
 *
 * The row lookup and both expiry predicates live in `LoginSessionService`,
 * which is also where the session was minted — so the door that issues a
 * session and the door that accepts one can never disagree about when it
 * stops being live.
 *
 * `role_snapshot` is read but never written here, and SS-W1 mints it NULL
 * (SS-9). NULL and empty/unknown are deliberately DIFFERENT: with NULL,
 * `resolveActorRole` falls through to `principals.role`; with an empty or
 * unknown string it returns that string and `scopesForRole` fails it closed
 * to `[]`. Both behaviours are pinned by
 * `__tests__/sessionRoleSnapshot.test.ts`.
 */
async function attachSessionPrincipal(req: AuthRequest, sessionToken: string): Promise<boolean> {
  const resolved = await resolveActiveLoginSession(sessionToken);
  if (!resolved) return false;
  const { session, principal } = resolved;
  loginSessionService.touch(session.sessionId, principal.id);
  req.principal = principal;
  req.userId = principal.handle;
  req.sessionId = session.sessionId;
  req.sessionRole = session.roleSnapshot;
  req.scopes = scopesForRole(resolveActorRole({
    handle: req.userId,
    principalRole: principal.role,
    sessionRole: req.sessionRole,
  }));
  req.authMethod = 'session';
  return true;
}

type CliActSessionOutcome =
  | { kind: 'unauthenticated' }
  | { kind: 'body-mismatch' }
  | { kind: 'ok'; row: HandoffRow; context: { handoffId: string; requestedByPrincipalId: string } };

/**
 * The CLI act session (CLI step-up design §4.3, §4.4, §7.3; slice CS-2).
 *
 * Accepted only when ALL hold, each on the server's own data:
 *   - the token is the act token of an `exchanged` hand-off, unexpired on the
 *     database clock (hash lookup, constant-time re-compare);
 *   - an act: the method and the server-normalized route equal the stored
 *     request's, with no query string; a read hand-off: `GET /approvals` or
 *     `GET /approvals/:id` only;
 *   - the approver is an active, non-legacy human Account (never a Group);
 *   - the stored session she approved in re-resolves LIVE for her;
 *   - an act: the JCS sha256 of the body (without `stepUpToken`) equals the
 *     stored final body's (else 403 HANDOFF_BODY_MISMATCH, nothing spent);
 *   - an act: ONE conditional UPDATE marks it used, so it authenticates once.
 *
 * The request then runs as HER, on her live session: principal, session id,
 * the scopes `attachSessionPrincipal` derives for that session (live role),
 * and `authMethod = 'cli_session'`. The requester's credential contributes
 * nothing but its name (`req.requestedBy`).
 */
async function acceptCliActSession(req: AuthRequest, token: string, mountedPath: string): Promise<CliActSessionOutcome> {
  const unauthenticated: CliActSessionOutcome = { kind: 'unauthenticated' };
  const row = await cliHandoffService.findActSession(token);
  if (!row) return unauthenticated;
  const hasQuery = (req.originalUrl ?? req.url ?? '').includes('?');
  if (row.kind === 'act') {
    if (req.method !== row.method || hasQuery || normalizeHandoffPath(mountedPath) !== row.route) return unauthenticated;
  } else if (!readHandoffAdmits(req.method, mountedPath)) {
    return unauthenticated;
  }
  const approver = row.approver_principal_id ? await principalService.getPrincipalByIdStrict(row.approver_principal_id) : undefined;
  if (!approver || approver.status !== 'active' || approver.kind !== 'human' || approver.legacyIdentity) return unauthenticated;
  const session = row.approver_session_id ? await loginSessionService.resolveById(row.approver_session_id) : undefined;
  if (!session || session.principalId !== approver.id) return unauthenticated;
  if (row.kind === 'act') {
    const presented = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? { ...(req.body as Record<string, unknown>) } : {};
    delete presented.stepUpToken;
    let digest = '';
    try { digest = canonicalSha256(presented); } catch { digest = ''; }
    if (!equalHex(digest, row.body_sha256)) return { kind: 'body-mismatch' };
    if (!(await cliHandoffService.markUsed(row.id))) return unauthenticated;
  }
  req.principal = approver;
  req.userId = approver.handle;
  req.sessionId = session.sessionId;
  req.sessionRole = session.roleSnapshot;
  req.delegationLinks = null;
  req.scopes = scopesForRole(resolveActorRole({
    handle: req.userId,
    principalRole: approver.role,
    sessionRole: req.sessionRole,
  }));
  req.authMethod = 'cli_session';
  req.handoffId = row.id;
  req.requestedBy = { principalId: row.requested_by_principal_id, credentialId: row.requested_by_credential_id };
  return { kind: 'ok', row, context: { handoffId: row.id, requestedByPrincipalId: row.requested_by_principal_id } };
}

/** REST ingress provenance: stamped after transport termination, never read
 * from a header, so a forged provenance header still classifies `api` (T15). */
export const REST_TRANSPORT_STAMP: TransportClass = 'api';

export type PrincipalKeyOutcome =
  | { kind: 'ok' }
  | { kind: 'not-principal-key' }
  | { kind: 'denied'; status: number; body: Record<string, unknown> };

/**
 * The ONE `rh_` principal-credential acceptance path (AUTHZ design 4d961e37
 * §5.1/§7.3/§7.5).
 *
 * Extracted at RH-P3.C4 so the REST ingress (`authMiddleware`, stamping
 * `api`) and the board's in-process MCP endpoint handler (`mcp/provenance`,
 * stamping `mcp`) run the SAME sequence: token parse, timing-safe
 * authentication, transport pin against SERVER-DERIVED provenance, legacy
 * audit marker, live delegation-chain and bound-task liveness, effective
 * scopes. `stamped` is supplied by the ingress and by nothing else.
 *
 * On success the request carries principal, scopes, credential id, auth
 * method and delegation links, exactly as before. On failure it returns the
 * status and body the ingress should send — this function never writes to a
 * response, so both ingresses keep their own error envelope duties (the MCP
 * one adds `WWW-Authenticate`).
 */
export async function acceptPrincipalKey(
  req: AuthRequest,
  authHeader: string | undefined,
  mountedPath: string,
  stamped: TransportClass,
): Promise<PrincipalKeyOutcome> {
  if (!authHeader || !authHeader.startsWith('Bearer rh_')) return { kind: 'not-principal-key' };

  const parts = parsePrincipalKey(authHeader.substring(7));
  const authenticated = parts ? await principalService.authenticatePrincipalKey(parts) : undefined;
  if (!authenticated) {
    return { kind: 'denied', status: 401, body: { error: 'Unauthorized', message: 'Invalid token' } };
  }
  // ── AZ-S3 §7.5: transport pin vs SERVER-DERIVED provenance ──────
  // The stamp is never read from headers, so forged provenance headers still
  // classify as the ingress's own class (T15). An UNCLASSIFIED route rejects
  // every non-'any' pin (T26, fail closed).
  //
  // C2 (review r2, B2): the pin is evaluated by the ONE shared predicate in
  // utils/credentialAcceptance, which the webhook delivery worker calls as
  // well — so a PUSH path can never be more permissive than this ingress.
  const transportDecision = evaluateTransportPin(
    authenticated.credential.transport, mountedPath, stamped,
  );
  if (!transportDecision.allowed) {
    return {
      kind: 'denied',
      status: 403,
      body: { error: 'Forbidden', code: 'TRANSPORT_MISMATCH', message: 'This credential is pinned to a different transport class (design 4d961e37 §7.5)' },
    };
  }

  req.principal = authenticated.principal;
  req.userId = authenticated.principal.handle;
  req.scopes = authenticated.credential.scopes;
  req.credentialId = authenticated.credential.id;
  req.authMethod = 'principal_api_key';
  const storedScopes = [...authenticated.credential.scopes];
  const initialNarrowed = [...(authenticated.credential.narrowedScopes ?? [])];
  req.credentialAuthority = {
    source: 'credential',
    accountPrincipalId: authenticated.principal.parentPrincipalId ?? null,
    accountRole: null,
    narrowedScopes: initialNarrowed,
    storedScopes,
    ownerControl: false,
    // Review 4.8: a transition is the live receipt on the chain (set below), never a metadata flag.
    oauthMainTransition: false,
    mintCeiling: storedScopes.filter(
      (s) => s !== 'root' && !s.endsWith(':admin') && !AGENT_EXCLUDED_SCOPES.has(s),
    ),
  };

  if (authenticated.principal.legacyIdentity) {
    // §10 compatibility arm: legacy rows evaluate under the unchanged
    // Phase-2 arms; the authentication carries an audited legacy marker
    // (throttled per credential-hour).
    if (shouldAuditLegacy(authenticated.credential.id)) {
      auditService.record({
        action: 'legacy.authenticated',
        actor: { principalId: authenticated.principal.id, handle: authenticated.principal.handle, authMethod: 'principal_api_key', credentialId: authenticated.credential.id },
        resourceType: 'credential',
        resourceId: authenticated.credential.id,
        metadata: { legacy: true, throttled: 'per-credential-hour' },
      }).catch(() => undefined);
    }
  } else if (authenticated.principal.parentPrincipalId) {
    // ── AZ-S3 §5.1: chain liveness + effective scopes, evaluated LIVE.
    // Any evaluator failure fails the WHOLE request (503) — never a
    // partial or empty-success list (AZ-34, T29).
    let chain;
    let boundTaskDead = false;
    try {
      chain = await delegationService.resolveChain(authenticated.principal.id);
      if (chain.alive) {
        const acting = chain.links[0];
        if (acting.kind === 'agent' && acting.boundTaskId) {
          // §7.3/T6: bound-task terminal status and lease expiry are
          // evaluated LIVE — a between-sweep replay dies here.
          boundTaskDead = !(await boundAgentContextIsLive(acting));
        }
      }
    } catch (err) {
      const errorId = logCaughtFailure('[Auth] delegation evaluator failed:', err);
      if (err instanceof DelegationEvaluatorError) {
        return { kind: 'denied', status: 503, body: { error: 'Service Unavailable', code: 'DELEGATION_EVALUATOR_FAILED', message: 'Delegation chain evaluation failed — the request fails closed (AZ-34)', errorId } };
      }
      return { kind: 'denied', status: 503, body: { error: 'Service Unavailable', code: 'DELEGATION_EVALUATOR_FAILED', message: 'Delegation liveness evaluation failed — the request fails closed (AZ-34)', errorId } };
    }
    if (!chain.alive || boundTaskDead) {
      return { kind: 'denied', status: 401, body: { error: 'Unauthorized', message: 'Invalid token' } };
    }
    const account = chain.links[chain.links.length - 1];
    const accountScopes = scopesForRole(account.role);
    const inForce = typeof delegationService.scopesInForce === 'function'
      ? delegationService.scopesInForce(chain, authenticated.credential, account.role)
      : {
          scopes: delegationService.effectiveScopes(chain, authenticated.credential.scopes, accountScopes),
          source: 'credential' as const,
          narrowed: [...(authenticated.credential.narrowedScopes ?? [])],
        };
    req.scopes = inForce.scopes;
    req.mainAccountRole =
      inForce.source === 'account-role' && inForce.scopes.includes('tasks:admin')
        ? account.role
        : null;
    req.credentialAuthority = {
      source: inForce.source,
      accountPrincipalId: account.principalId,
      accountRole: account.role ?? null,
      narrowedScopes: inForce.narrowed,
      storedScopes,
      ownerControl: typeof isAppointedMainConnector === 'function' ? isAppointedMainConnector(chain) : false,
      oauthMainTransition: chain.links[0]?.hasLiveOauthMainTransition === true,
      mintCeiling: inForce.scopes.filter(
        (s) => s !== 'root' && !s.endsWith(':admin') && !AGENT_EXCLUDED_SCOPES.has(s),
      ),
    };
    req.delegationLinks = chain.links.map((link) => ({
      principalId: link.principalId,
      kind: link.kind,
      role: link.role,
      parentPrincipalId: link.parentPrincipalId,
      boundTaskId: link.boundTaskId,
      boundTaskRole: link.boundTaskRole,
      legacyIdentity: link.legacyIdentity,
      ownExpression: link.ownExpression,
    }));
  }

  if (authenticated.gatewayService) {
    if (authenticated.gatewayService.retiredAt !== null || authenticated.gatewayService.status !== 'published') {
      return {
        kind: 'denied',
        status: 401,
        body: { error: 'Unauthorized', message: 'Gateway service is not active' },
      };
    }
    // R2 (review B1): the control-only rule is enforced HERE, at the one acceptance every door calls, so a
    // door that never looks at the mark (the feed socket, the OTLP ingress, the CLI hand-off requester, and
    // any future caller) inherits the refusal instead of re-deriving it.
    if (!gatewayKeyDoorAllowed(req.method, mountedPath, stamped)) {
      return { kind: 'denied', status: 403, body: { ...GATEWAY_OBO_CREDENTIAL_REQUIRED_BODY } };
    }
    req.isGatewayService = true;
    req.gatewayServiceId = authenticated.gatewayService.id;
  }

  principalService.bumpLastSeen(authenticated.principal.id);
  return { kind: 'ok' };
}
