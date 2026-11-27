/**
 * /auth/cli-handoffs — the CLI step-up hand-off routes (CLI step-up design
 * §4, §6, §7.2, §9.1; owner ruling E560; slice CS-2).
 *
 * Mounted on the existing PUBLIC `/auth` mount (no new public mount), so
 * `authMiddleware` never runs here and every route resolves its own caller:
 *
 *   POST /auth/cli-handoffs                 requester: an enabled requester Connector credential (`rh_`)
 *   GET  /auth/cli-handoffs/:id             approver: a human Account on a STORED cookie session, the requester's chain-root
 *   POST /auth/cli-handoffs/:id/approve     approver + exact Origin + JSON
 *   POST /auth/cli-handoffs/:id/deny        approver + exact Origin + JSON
 *   POST /auth/cli-handoffs/:id/exchange    the same requester credential + code + PKCE verifier
 *   GET  /auth/cli-handoffs/:id/status      the same requester credential + PKCE verifier (header)
 *
 * The requester's credential grants NOTHING: its scopes never enter the act
 * (§4.2). A bearer can only ask; the person approves the exact act in her own
 * stored session with a fresh step-up; the program then performs that one
 * request with an act session (`rhca_`, `middleware/auth.ts`). None of these
 * routes is on MCP (§10), and `rhca_` is refused on all of them.
 *
 * Throttles on every door (§9.1): start 10 per minute per requester credential
 * and per source, at most 5 pending per Account and 200 globally; the page,
 * approve and deny under the login throttle per source and per Account (the
 * CS-0 keys); exchange and status failures 5 per 10 minutes per source, then
 * the login throttle's backoff. A failure never kills a hand-off (N9).
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';
import { acceptPrincipalKey, REST_TRANSPORT_STAMP, type AuthRequest } from '../middleware/auth';
import { principalService, type Principal } from '../services/PrincipalService';
import { pool } from '../db/connection';
import { readCookie } from '../utils/cookies';
import { isFlagOn, FLAG_SESSIONS } from '../utils/featureFlags';
import { SESSION_COOKIE_NAME } from '../services/LoginSessionService';
import { resolveActiveLoginSession, SessionAuthenticationUnavailableError } from '../services/sessionAuthentication';
import { loginThrottle, loginClientKey, accountThrottleKey } from '../middleware/loginRateLimit';
import { requireHandoffOrigin } from '../utils/handoffOrigin';
import { auditService } from '../services/AuditService';
import { accountPasswordService } from '../services/AccountPasswordService';
import { stepUpMethodsFor } from '../services/stepUpMethods';
import { providerIdForSession } from './sso';
import { canonicalize, canonicalSha256, CanonicalJsonError } from '../utils/jcs';
import {
  ALWAYS_RESERVED_FIELDS, HANDOFF_BODY_LIMIT_BYTES, HandoffActError, READ_HANDOFF_ACT, handoffActByName, matchHandoffRoute,
  type HandoffActRow,
} from '../utils/cliHandoffActs';
import { cliHandoffService, CliHandoffError, type HandoffRow } from '../services/CliHandoffService';
import { pathUuidParam } from '../middleware/validate';
import { readTargetAsApprover, type HandoffTarget } from '../services/cliHandoffApproverReads';
import { connectorHoldService, holdsApplying, holdMessage, releaseRouteOf, type HoldRow } from '../services/ConnectorHoldService';
import { sendApiError } from '../utils/apiErrors';

export const cliHandoffsRouter = Router();

// A hand-off id is a full UUID, refused by name before anything else runs:
// a malformed id can name no row, so the shape refusal discloses nothing
// (not even whether the origin is configured), and it never counts toward
// a throttle. The non-UUID path id census measures it.
cliHandoffsRouter.param('id', pathUuidParam('INVALID_HANDOFF_ID', 'hand-off'));

/** The mounted prefix, for the transport-pin evaluation of the requester credential. */
export const CLI_HANDOFFS_MOUNT = '/auth/cli-handoffs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK_REDIRECT = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})\/relayhall-cli\/callback$/;
const JSON_CONTENT_TYPE = /^application\/json\s*(?:;|$)/i;
export const CODE_VERIFIER_HEADER = 'x-relayhall-code-verifier';

const START_FIELDS = ['act', 'method', 'route', 'body', 'codeChallenge', 'codeChallengeMethod', 'redirectUri', 'clientLabel', 'clientVersion'];
const APPROVE_FIELDS = ['stepUpToken', 'password', 'confirmation', 'confirmedFingerprint'];

// ── Throttles (§9.1) ────────────────────────────────────────────────────────

/** A fixed-window counter per key, bounded in size. */
export class WindowCounter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly now: () => number = () => Date.now()) {}
  /** Count one event; answers the seconds to wait when it is over the limit, else 0. */
  hit(key: string): number {
    const at = this.now();
    if (this.windows.size > 10_000) this.windows.clear();
    const current = this.windows.get(key);
    if (!current || at - current.start >= this.windowMs) {
      this.windows.set(key, { start: at, count: 1 });
      return 0;
    }
    current.count += 1;
    return current.count > this.limit ? Math.max(1, Math.ceil((current.start + this.windowMs - at) / 1000)) : 0;
  }
  /** The seconds to wait if the key is already over the limit, without counting. */
  blocked(key: string): number {
    const current = this.windows.get(key);
    if (!current) return 0;
    const at = this.now();
    if (at - current.start >= this.windowMs) return 0;
    return current.count >= this.limit ? Math.max(1, Math.ceil((current.start + this.windowMs - at) / 1000)) : 0;
  }
  reset(): void { this.windows.clear(); }
}

export const startByCredential = new WindowCounter(10, 60_000);
export const startBySource = new WindowCounter(10, 60_000);
export const exchangeFailuresBySource = new WindowCounter(5, 10 * 60_000);
const exchangeBackoffKey = (source: string): string => `cli-handoff:${source}`;

/** Test seam: forget every window. */
export function resetCliHandoffThrottles(): void {
  startByCredential.reset();
  startBySource.reset();
  exchangeFailuresBySource.reset();
}

function throttled(res: Response, seconds: number): void {
  res.setHeader('Retry-After', String(seconds));
  res.status(429).json({ error: 'Too Many Requests', code: 'HANDOFF_THROTTLED', message: `Too many CLI hand-off requests. Retry in ${seconds}s.` });
}

function refuse(res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ error: 'Hand-off refused', code, message, ...extra });
}

/** Every request body a hand-off route accepts is JSON (§9.1): the global urlencoded parser stays on, so refuse forms here. */
function requireJson(req: Request, res: Response, next: NextFunction): void {
  const type = req.headers['content-type'];
  if (typeof type === 'string' && JSON_CONTENT_TYPE.test(type)) { next(); return; }
  refuse(res, 415, 'HANDOFF_JSON_REQUIRED', 'CLI hand-off requests must be sent as application/json');
}

/** A denied lifecycle row, ids and codes only (§8 "refusals by name"). Never throws. */
async function auditRefusal(actor: { principalId: string; handle: string; authMethod: 'session' | 'principal_api_key'; credentialId?: string },
  door: string, code: string, handoffId: string | null): Promise<void> {
  await auditService.record({
    action: 'auth.cli_handoff.refused', outcome: 'denied',
    actor: { principalId: actor.principalId, handle: actor.handle, authMethod: actor.authMethod, credentialId: actor.credentialId ?? null },
    resourceType: 'cli_handoff', resourceId: handoffId,
    metadata: { door, refusal: code },
  }).catch((e) => { logCaughtWarning('[CliHandoff] refusal audit failed:', e); });
}

// ── The requester (§4.2, C15) ───────────────────────────────────────────────

interface Requester { principalId: string; credentialId: string; accountId: string; handle: string }

/**
 * The requester: an `rh_` CONNECTOR credential the owning Account enabled as
 * a hand-off requester, accepted through the ONE `rh_` acceptance path with
 * the REST stamp (a credential pinned to `mcp` is refused TRANSPORT_MISMATCH
 * as everywhere). Its scopes are never read: they enter nothing.
 */
async function requireRequester(req: Request, res: Response, door: string): Promise<Requester | null> {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer rh_')) {
    refuse(res, 401, 'HANDOFF_REQUESTER_REQUIRED', 'A CLI hand-off is asked for with an enabled requester Connector credential (Authorization: Bearer rh_...)');
    return null;
  }
  const authReq = req as AuthRequest;
  const outcome = await acceptPrincipalKey(authReq, header, `${CLI_HANDOFFS_MOUNT}${req.path === '/' ? '' : req.path}`, REST_TRANSPORT_STAMP);
  if (outcome.kind !== 'ok') {
    if (outcome.kind === 'denied') res.status(outcome.status).json(outcome.body);
    else refuse(res, 401, 'HANDOFF_REQUESTER_REQUIRED', 'A requester credential is required');
    return null;
  }
  const principal = authReq.principal!;
  const credentialId = String(authReq.credentialId);
  const actor = { principalId: principal.id, handle: principal.handle, authMethod: 'principal_api_key' as const, credentialId };
  if (principal.kind === 'agent') {
    await auditRefusal(actor, door, 'HANDOFF_REQUESTER_AGENT', null);
    refuse(res, 403, 'HANDOFF_REQUESTER_AGENT', 'An Agent credential cannot ask for a CLI hand-off: an Agent asks a person through a change request');
    return null;
  }
  const links = authReq.delegationLinks ?? [];
  const account = links.length === 2 ? links[1] : null;
  const isConnector = principal.kind === 'service' && Boolean(principal.parentPrincipalId) && account !== null
    && links[0].principalId === principal.id && account.kind === 'human' && account.principalId === principal.parentPrincipalId;
  const flag = isConnector
    ? (await pool.query(
      `SELECT cli_handoff_requester_at FROM principal_credentials
        WHERE id = $1 AND principal_id = $2 AND credential_type = 'api_key' AND revoked_at IS NULL`, [credentialId, principal.id])).rows[0]
    : undefined;
  if (!isConnector || !flag?.cli_handoff_requester_at) {
    await auditRefusal(actor, door, 'HANDOFF_REQUESTER_NOT_ENABLED', null);
    refuse(res, 403, 'HANDOFF_REQUESTER_NOT_ENABLED',
      "Only a Connector credential its Account enabled as a CLI hand-off requester (dashboard, Credentials) can ask for a hand-off");
    return null;
  }
  const owner: Principal | undefined = await principalService.getPrincipalByIdStrict(account!.principalId);
  if (!owner || owner.kind !== 'human' || owner.status !== 'active' || owner.legacyIdentity) {
    await auditRefusal(actor, door, 'HANDOFF_REQUESTER_NOT_ENABLED', null);
    refuse(res, 403, 'HANDOFF_REQUESTER_NOT_ENABLED', 'The requester credential must belong to an active Account');
    return null;
  }
  // Budgets design 3.1 (C2): a held Connector starts nothing. This mount is
  // public (/auth), so the hold gate in sharedAuthorizationMiddleware never
  // runs here; START and EXCHANGE apply the same read and the same 423 body.
  // Status stays open (a read). A failed hold read passes, as at the gate (C3).
  const held = door === 'status' ? null : await heldRequesterHolds(principal.id);
  if (held) {
    await auditRefusal(actor, door, 'USAGE_HOLD', null);
    sendUsageHold(res, principal.id, held);
    return null;
  }
  return { principalId: principal.id, credentialId, accountId: owner.id, handle: principal.handle };
}

/**
 * The connector hold gate's read for a requester Connector: its holds in force
 * that apply to its own token (a requester is never an Agent: those are
 * refused above), or null when none applies or the read failed.
 */
async function heldRequesterHolds(connectorId: string): Promise<HoldRow[] | null> {
  let holds: HoldRow[];
  try {
    holds = await connectorHoldService.holdsInForceForConnector(connectorId);
  } catch (err) {
    logCaughtWarning('[CliHandoff] hold read failed; the request passes (fail open)', err);
    return null;
  }
  const applying = holdsApplying(holds, false);
  return applying.length === 0 ? null : applying;
}

/** The gate's 423 USAGE_HOLD body, byte for byte. */
function sendUsageHold(res: Response, connectorId: string, applying: readonly HoldRow[]): void {
  sendApiError(res, 423, 'USAGE_HOLD', holdMessage(applying), undefined, {
    connectorId,
    holds: applying.map((hold) => ({
      id: hold.id, reasonCode: hold.reasonCode, reasonText: hold.reasonText, agentsOnly: hold.agentsOnly,
      expiresAt: hold.expiresAt, releaseVia: releaseRouteOf(hold.id),
    })),
    releaseVia: releaseRouteOf(applying[0].id),
  });
}

// ── The approver (§4.2, C16) ────────────────────────────────────────────────

interface Approver { principal: Principal; sessionId: string; sessionToken: string }

/**
 * The approver: a human Account acting as itself on a STORED cookie session.
 * Any `Authorization` header is refused, so a cookie never mixes with a
 * bearer, a break-glass JWT or an act session, and no delegation link can
 * exist; a request with no stored session but a dashboard JWT is refused
 * HANDOFF_STORED_SESSION_REQUIRED (the break-glass JWT never approves).
 */
async function requireApprover(req: Request, res: Response): Promise<Approver | null> {
  const token = isFlagOn(FLAG_SESSIONS) ? readCookie(req.headers.cookie, SESSION_COOKIE_NAME) : undefined;
  if (req.headers.authorization !== undefined || !token) {
    if (req.headers.authorization !== undefined || readCookie(req.headers.cookie, SESSION_COOKIE_NAME)) {
      refuse(res, 403, 'HANDOFF_STORED_SESSION_REQUIRED', 'A CLI hand-off is approved in a signed-in dashboard session (a stored login session), never with a bearer or the break-glass sign-in');
    } else {
      res.status(401).json({ error: 'Unauthorized', message: 'Sign in to the dashboard to see this hand-off' });
    }
    return null;
  }
  const resolved = await resolveActiveLoginSession(token);
  if (!resolved) {
    res.status(401).json({ error: 'Unauthorized', message: 'Sign in to the dashboard to see this hand-off' });
    return null;
  }
  return { principal: resolved.principal, sessionId: resolved.session.sessionId, sessionToken: token };
}

function approverThrottled(req: Request, principalId: string): number | null {
  const bySource = loginThrottle.check(loginClientKey(req));
  const byAccount = loginThrottle.check(accountThrottleKey(principalId));
  if (bySource.allowed && byAccount.allowed) return null;
  return Math.max(bySource.retryAfterSeconds, byAccount.retryAfterSeconds, 1);
}
function recordApproverFailure(req: Request, principalId: string): void {
  loginThrottle.recordFailure(loginClientKey(req));
  loginThrottle.recordFailure(accountThrottleKey(principalId));
}

/**
 * The hand-off as THIS approver may see it: the requester's chain-root
 * Account only, a human, non-legacy Account acting as itself. Anything else,
 * and an absent id, is the one HANDOFF_NOT_FOUND (a requester can only ever
 * ask its own Account).
 */
async function handoffForApprover(req: Request, res: Response, approver: Approver): Promise<HandoffRow | null> {
  const id = String(req.params.id ?? '');
  const row = UUID.test(id) ? await cliHandoffService.get(id.toLowerCase()) : null;
  const p = approver.principal;
  if (!row || row.requester_account_id !== p.id || p.kind !== 'human' || p.status !== 'active' || p.legacyIdentity || p.parentPrincipalId) {
    recordApproverFailure(req, p.id);
    refuse(res, 404, 'HANDOFF_NOT_FOUND', 'No such hand-off');
    return null;
  }
  return row;
}

async function requesterSummary(row: HandoffRow): Promise<Record<string, unknown>> {
  const result = await pool.query(
    `SELECT p.handle, p.display_name, c.label, c.cli_handoff_requester_at
       FROM principal_credentials c JOIN principals p ON p.id = c.principal_id
      WHERE c.id = $1`, [row.requested_by_credential_id]);
  const r = result.rows[0] ?? {};
  return {
    principalId: row.requested_by_principal_id,
    handle: r.handle ?? null,
    displayName: r.display_name ?? null,
    credentialId: row.requested_by_credential_id,
    credentialLabel: r.label ?? null,
    requesterFlagSince: r.cli_handoff_requester_at ? new Date(r.cli_handoff_requester_at).toISOString() : null,
    sourceIp: row.ip ?? null,
    clientVersion: row.client_version ?? null,
    // §4.2: shown "(as the program describes itself)"; display only.
    clientLabelAsDescribed: row.client_label ?? null,
  };
}

function sendHandoffError(res: Response, e: unknown): boolean {
  if (e instanceof CliHandoffError) { refuse(res, e.status, e.code, e.message, e.extra); return true; }
  if (e instanceof HandoffActError) { refuse(res, e.status, e.code, e.message, e.field ? { field: e.field } : {}); return true; }
  if (e instanceof SessionAuthenticationUnavailableError) {
    const errorId = logCaughtFailure('[CliHandoff] session authentication lookup unavailable:', e.cause);
    res.status(503).json({ error: 'Service Unavailable', code: 'SESSION_AUTH_UNAVAILABLE', message: 'Session authentication is temporarily unavailable', errorId });
    return true;
  }
  return false;
}


const plainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

// ── POST /auth/cli-handoffs — start (§4.2, §7.2) ────────────────────────────

cliHandoffsRouter.post('/', requireJson, async (req: Request, res: Response): Promise<void> => {
  try {
    const source = loginClientKey(req);
    const bySource = startBySource.hit(source);
    if (bySource) { throttled(res, bySource); return; }
    const requester = await requireRequester(req, res, 'start');
    if (!requester) return;
    const byCredential = startByCredential.hit(requester.credentialId);
    if (byCredential) { throttled(res, byCredential); return; }
    const actor = { principalId: requester.principalId, handle: requester.handle, authMethod: 'principal_api_key' as const, credentialId: requester.credentialId };
    const reject = async (status: number, code: string, message: string, extra: Record<string, unknown> = {}): Promise<void> => {
      await auditRefusal(actor, 'start', code, null);
      refuse(res, status, code, message, extra);
    };

    const input = plainObject(req.body) ? req.body : {};
    const unknown = Object.keys(input).filter((key) => !START_FIELDS.includes(key)).sort();
    if (unknown.length) { await reject(400, 'HANDOFF_FIELD_UNKNOWN', `Unknown fields: ${unknown.join(', ')}`); return; }
    if (input.codeChallengeMethod !== 'S256' || typeof input.codeChallenge !== 'string' || !CODE_CHALLENGE.test(input.codeChallenge)) {
      await reject(400, 'HANDOFF_PKCE_REQUIRED', 'codeChallenge (base64url SHA-256 of the verifier, 43 characters) with codeChallengeMethod S256 is required');
      return;
    }
    let redirectUri: string | null = null;
    if (input.redirectUri !== undefined && input.redirectUri !== null) {
      const match = typeof input.redirectUri === 'string' ? LOOPBACK_REDIRECT.exec(input.redirectUri) : null;
      const port = match ? Number(match[2]) : 0;
      if (!match || port < 1 || port > 65535) {
        await reject(400, 'HANDOFF_REDIRECT_INVALID', 'redirectUri must be http://127.0.0.1:<port>/relayhall-cli/callback or http://[::1]:<port>/relayhall-cli/callback');
        return;
      }
      redirectUri = input.redirectUri as string;
    }
    const display = (value: unknown, max: number): string | null | undefined => {
      if (value === undefined || value === null) return null;
      if (typeof value !== 'string' || value.length > max) return undefined;
      return value;
    };
    const clientLabel = display(input.clientLabel, 64);
    const clientVersion = display(input.clientVersion, 64);
    if (clientLabel === undefined || clientVersion === undefined) {
      await reject(400, 'HANDOFF_FIELD_INVALID', 'clientLabel and clientVersion are strings of at most 64 characters');
      return;
    }

    let kind: 'act' | 'read';
    let row: HandoffActRow | null = null;
    let route: string;
    let method: string;
    let body: Record<string, unknown> | null = null;
    let action: string | null = null;
    let targetId: string | null = null;
    if (input.act === READ_HANDOFF_ACT) {
      if (input.method !== undefined || input.route !== undefined || input.body !== undefined) {
        await reject(422, 'HANDOFF_ACT_UNKNOWN', 'The approvals read hand-off carries no method, route or body');
        return;
      }
      kind = 'read'; method = 'GET'; route = '/approvals';
    } else {
      row = handoffActByName(input.act);
      const matched = row ? matchHandoffRoute(row, input.method, input.route) : null;
      if (!row || !matched) {
        await reject(422, 'HANDOFF_ACT_UNKNOWN', 'This request is not a CLI hand-off act (CLI step-up design section 5)');
        return;
      }
      kind = 'act'; method = row.method; route = matched.route;
      const rawBody = input.body === undefined ? {} : input.body;
      if (!plainObject(rawBody)) { await reject(422, 'HANDOFF_BODY_INVALID', 'body must be a JSON object'); return; }
      let size: number;
      try { size = Buffer.byteLength(canonicalize(rawBody), 'utf8'); } catch (e) {
        if (e instanceof CanonicalJsonError) { await reject(422, 'HANDOFF_BODY_INVALID', 'body must be plain JSON'); return; }
        throw e;
      }
      if (size > HANDOFF_BODY_LIMIT_BYTES) { await reject(413, 'HANDOFF_BODY_TOO_LARGE', `the act body is at most ${HANDOFF_BODY_LIMIT_BYTES} bytes`); return; }
      const reserved = Object.keys(rawBody).filter((key) => (ALWAYS_RESERVED_FIELDS as readonly string[]).includes(key) || row!.browserFields.includes(key)
        || (row!.reservedFields ?? []).includes(key)).sort();
      if (reserved.length) {
        await reject(422, 'HANDOFF_FIELD_RESERVED', `Only the person's browser sets: ${reserved.join(', ')}`, { fields: reserved });
        return;
      }
      const notAllowed = Object.keys(rawBody).filter((key) => !row!.startFields.includes(key)).sort();
      if (notAllowed.length) {
        await reject(422, 'HANDOFF_FIELD_UNKNOWN', `This act's body carries only: ${row.startFields.join(', ') || 'nothing'}`, { fields: notAllowed });
        return;
      }
      body = rawBody;
      action = row.stepUpAction;
      try {
        targetId = row.targetId(matched.pathId, body);
      } catch (e) {
        if (e instanceof HandoffActError) { await reject(e.status, e.code, e.message, e.field ? { field: e.field } : {}); return; }
        throw e;
      }
    }
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 512) : null;
    const started = await cliHandoffService.start({
      kind, registryAct: kind === 'read' ? READ_HANDOFF_ACT : row!.name, method, route, body, action, targetId,
      codeChallenge: input.codeChallenge, redirectUri,
      requester, ip: /^[0-9a-f:.]+$/i.test(source) ? source : null, userAgent, clientLabel, clientVersion,
    });
    res.status(201).json({ success: true, ...started });
  } catch (e) {
    if (sendHandoffError(res, e)) return;
    const errorId = logCaughtFailure('[CliHandoff] start failed:', e);
    res.status(500).json({ error: 'Internal Server Error', code: 'HANDOFF_FAILED', message: 'The CLI hand-off could not be processed', errorId });
  }
});

// ── GET /auth/cli-handoffs/:id — the page model under the approver (§4.2, B2) ──

cliHandoffsRouter.get('/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const approver = await requireApprover(req, res);
    if (!approver) return;
    const wait = approverThrottled(req, approver.principal.id);
    if (wait !== null) { throttled(res, wait); return; }
    const row = await handoffForApprover(req, res, approver);
    if (!row) return;
    const deciding = row.state === 'pending' && row.live;
    const target: HandoffTarget | null = deciding
      ? await readTargetAsApprover(approver.sessionToken, handoffActByName(row.registry_act), {
        kind: row.kind, registryAct: row.registry_act, route: row.route, body: row.body, targetId: row.target_id,
      })
      : null;
    const requestedBy = await requesterSummary(row);
    const approval = target?.status === 'found' ? (target.view as any).approval : null;
    res.json({
      success: true,
      handoff: {
        id: row.id, kind: row.kind, act: row.registry_act, method: row.method, route: row.route,
        state: deciding ? 'pending' : (row.state === 'pending' ? 'closed' : row.state),
        expiresAt: new Date(row.expires_at).toISOString(),
        request: row.body,
        // §4.2: the first 16 hex of the canonical sha256, also printed by the CLI.
        bodyDigest: row.body_sha256 ? row.body_sha256.slice(0, 16) : null,
        stepUp: row.kind === 'act' ? { action: row.action, targetId: row.target_id } : null,
        pairingPhrase: cliHandoffService.pairingPhraseOf(row),
        typedBack: row.redirect_uri === null,
        requestedBy,
        requesterIsFiler: Boolean(approval && approval.requesterPrincipalId === row.requested_by_principal_id),
      },
      target,
    });
  } catch (e) {
    if (sendHandoffError(res, e)) return;
    const errorId = logCaughtFailure('[CliHandoff] page failed:', e);
    res.status(500).json({ error: 'Internal Server Error', code: 'HANDOFF_FAILED', message: 'The CLI hand-off could not be processed', errorId });
  }
});

// ── POST /auth/cli-handoffs/:id/approve (§4.2, §4.5, §6.4) ──────────────────

cliHandoffsRouter.post('/:id/approve', requireHandoffOrigin, async (req: Request, res: Response): Promise<void> => {
  try {
    const approver = await requireApprover(req, res);
    if (!approver) return;
    const p = approver.principal;
    const wait = approverThrottled(req, p.id);
    if (wait !== null) { throttled(res, wait); return; }
    const row = await handoffForApprover(req, res, approver);
    if (!row) return;
    const actor = { principalId: p.id, handle: p.handle, authMethod: 'session' as const };
    const reject = async (status: number, code: string, message: string, extra: Record<string, unknown> = {}): Promise<void> => {
      await auditRefusal(actor, 'approve', code, row.id);
      refuse(res, status, code, message, extra);
    };
    if (row.state !== 'pending' || !row.live) { await reject(409, 'HANDOFF_NOT_PENDING', 'This hand-off is no longer waiting for a decision'); return; }
    const input = plainObject(req.body) ? req.body : {};
    const unknown = Object.keys(input).filter((key) => !APPROVE_FIELDS.includes(key)).sort();
    const actRow = handoffActByName(row.registry_act);
    const browserFields = actRow?.browserFields ?? [];
    const misplaced = Object.keys(input).filter((key) => (key === 'confirmation' || key === 'confirmedFingerprint') && !browserFields.includes(key));
    if (unknown.length || misplaced.length || (row.kind === 'read' && Object.keys(input).length > 0)) {
      await reject(400, 'HANDOFF_FIELD_UNKNOWN', `Unknown or misplaced fields: ${[...unknown, ...misplaced].join(', ') || Object.keys(input).join(', ')}`);
      return;
    }

    // B2: the targets are re-read under her NOW. Not found (absent or
    // unreadable, one answer) closes the hand-off; to the requester that is
    // indistinguishable from a denial.
    const target = await readTargetAsApprover(approver.sessionToken, actRow, {
      kind: row.kind, registryAct: row.registry_act, route: row.route, body: row.body, targetId: row.target_id,
    });
    const session = { principalId: p.id, handle: p.handle, sessionId: approver.sessionId };
    if (target.status === 'not_found') {
      await cliHandoffService.close(row, session, 'target_not_found');
      refuse(res, 404, 'HANDOFF_TARGET_NOT_FOUND', 'The act names nothing this Account can see; the hand-off is closed');
      return;
    }
    if (target.status === 'not_renderable') {
      await cliHandoffService.close(row, session, 'kind_not_renderable');
      refuse(res, 422, 'HANDOFF_KIND_NOT_RENDERABLE', 'This kind of request is decided on the dashboard; the hand-off is closed');
      return;
    }

    // §6.4 (B4): the browser's amendments become part of the final stored body.
    let finalBody = row.body;
    if (browserFields.length > 0) {
      if (!['checked', 'typed'].includes(String(input.confirmation)) || typeof input.confirmedFingerprint !== 'string'
        || input.confirmedFingerprint.length === 0 || input.confirmedFingerprint.length > 200) {
        await reject(422, 'HANDOFF_CONFIRMATION_REQUIRED', "Confirm the fingerprint: confirmation 'checked' or 'typed' with confirmedFingerprint");
        return;
      }
      finalBody = { ...(row.body ?? {}), confirmedFingerprint: input.confirmedFingerprint, confirmation: input.confirmation };
    }

    // §4.5 (C16, R2-B1, R10): the arm. SSO where the Account has it; otherwise
    // the Account's OWN password verified here, never the deployment hash.
    let stepUpToken: string | null = null;
    let passwordVerified = false;
    if (row.kind === 'act') {
      const sessionIdentityProviderId = await providerIdForSession(approver.sessionId);
      const { methods } = await stepUpMethodsFor({
        principalId: p.id, handle: p.handle, sessionIdentityProviderId, localAdministratorPasswordConfigured: false,
      });
      const hasToken = typeof input.stepUpToken === 'string' && input.stepUpToken.length > 0;
      const hasPassword = typeof input.password === 'string' && input.password.length > 0;
      if (methods.includes('sso')) {
        if (hasPassword || !hasToken) {
          await reject(403, 'HANDOFF_STEP_UP_ARM', 'This Account steps up through its Identity provider for a CLI hand-off: send the token from /auth/step-up/collect', { methods: ['sso'] });
          return;
        }
        stepUpToken = input.stepUpToken as string;
      } else {
        if (hasToken || !hasPassword) {
          await reject(403, 'HANDOFF_STEP_UP_ARM', "A CLI hand-off is approved with this Account's own password entered on this page", { methods: ['password'] });
          return;
        }
        const verified = await accountPasswordService.verify(p.handle, input.password);
        if (!verified || verified.principal.id !== p.id) {
          recordApproverFailure(req, p.id);
          await reject(403, 'HANDOFF_PASSWORD_INVALID', 'The password does not match this Account');
          return;
        }
        loginThrottle.recordSuccess(accountThrottleKey(p.id));
        passwordVerified = true;
      }
    }

    const approved = await cliHandoffService.approve({ row, approver: session, finalBody, stepUpToken, passwordVerified });
    res.json({
      success: true, state: 'approved', code: approved.code, codeExpiresAt: approved.codeExpiresAt,
      // Loopback: the page sends the browser here; typed-back: it shows the code.
      redirectTo: approved.redirectUri
        ? `${approved.redirectUri}?code=${encodeURIComponent(approved.code)}&handoff=${encodeURIComponent(row.id)}`
        : null,
      bodyDigest: finalBody ? canonicalSha256(finalBody).slice(0, 16) : null,
    });
  } catch (e) {
    if (sendHandoffError(res, e)) return;
    const errorId = logCaughtFailure('[CliHandoff] approve failed:', e);
    res.status(500).json({ error: 'Internal Server Error', code: 'HANDOFF_FAILED', message: 'The CLI hand-off could not be processed', errorId });
  }
});

// ── POST /auth/cli-handoffs/:id/deny ────────────────────────────────────────

cliHandoffsRouter.post('/:id/deny', requireHandoffOrigin, async (req: Request, res: Response): Promise<void> => {
  try {
    const approver = await requireApprover(req, res);
    if (!approver) return;
    const p = approver.principal;
    const wait = approverThrottled(req, p.id);
    if (wait !== null) { throttled(res, wait); return; }
    const row = await handoffForApprover(req, res, approver);
    if (!row) return;
    if (plainObject(req.body) && Object.keys(req.body).length > 0) {
      refuse(res, 400, 'HANDOFF_FIELD_UNKNOWN', 'Deny carries no fields');
      return;
    }
    const closed = row.state === 'pending' && row.live
      && await cliHandoffService.close(row, { principalId: p.id, handle: p.handle, sessionId: approver.sessionId }, 'denied');
    if (!closed) { refuse(res, 409, 'HANDOFF_NOT_PENDING', 'This hand-off is no longer waiting for a decision'); return; }
    res.json({ success: true, state: 'closed' });
  } catch (e) {
    if (sendHandoffError(res, e)) return;
    const errorId = logCaughtFailure('[CliHandoff] deny failed:', e);
    res.status(500).json({ error: 'Internal Server Error', code: 'HANDOFF_FAILED', message: 'The CLI hand-off could not be processed', errorId });
  }
});

// ── exchange and status: the same requester, failures counted per source (N9) ──

async function requesterWithFailureWindow(req: Request, res: Response, door: string): Promise<{ requester: Requester; fail: () => void } | null> {
  const source = loginClientKey(req);
  const blocked = exchangeFailuresBySource.blocked(source);
  const backoff = loginThrottle.check(exchangeBackoffKey(source));
  if (blocked || !backoff.allowed) { throttled(res, Math.max(blocked, backoff.retryAfterSeconds, 1)); return null; }
  const requester = await requireRequester(req, res, door);
  if (!requester) return null;
  const fail = (): void => {
    if (exchangeFailuresBySource.hit(source) > 0) loginThrottle.recordFailure(exchangeBackoffKey(source));
  };
  return { requester, fail };
}

cliHandoffsRouter.post('/:id/exchange', requireJson, async (req: Request, res: Response): Promise<void> => {
  let fail: (() => void) | null = null;
  try {
    const caller = await requesterWithFailureWindow(req, res, 'exchange');
    if (!caller) return;
    fail = caller.fail;
    const id = String(req.params.id ?? '');
    const input = plainObject(req.body) ? req.body : {};
    if (!UUID.test(id) || Object.keys(input).some((key) => key !== 'code' && key !== 'codeVerifier')) {
      fail();
      refuse(res, 400, 'HANDOFF_EXCHANGE_REFUSED', 'The code, the verifier or the hand-off does not match');
      return;
    }
    const exchanged = await cliHandoffService.exchange({
      id: id.toLowerCase(), code: input.code, codeVerifier: input.codeVerifier, credentialId: caller.requester.credentialId,
      requester: { principalId: caller.requester.principalId, handle: caller.requester.handle },
    });
    res.json({ success: true, ...exchanged });
  } catch (e) {
    if (e instanceof CliHandoffError && fail) fail();
    if (sendHandoffError(res, e)) return;
    const errorId = logCaughtFailure('[CliHandoff] exchange failed:', e);
    res.status(500).json({ error: 'Internal Server Error', code: 'HANDOFF_FAILED', message: 'The CLI hand-off could not be processed', errorId });
  }
});

cliHandoffsRouter.get('/:id/status', async (req: Request, res: Response): Promise<void> => {
  let fail: (() => void) | null = null;
  try {
    const caller = await requesterWithFailureWindow(req, res, 'status');
    if (!caller) return;
    fail = caller.fail;
    const id = String(req.params.id ?? '');
    if (!UUID.test(id) || Object.keys(req.query).length > 0) {
      fail();
      refuse(res, 400, 'HANDOFF_STATUS_REFUSED', 'The verifier or the hand-off does not match');
      return;
    }
    const status = await cliHandoffService.status({
      id: id.toLowerCase(), codeVerifier: req.headers[CODE_VERIFIER_HEADER], credentialId: caller.requester.credentialId,
    });
    res.json({ success: true, ...status });
  } catch (e) {
    if (e instanceof CliHandoffError && fail) fail();
    if (sendHandoffError(res, e)) return;
    const errorId = logCaughtFailure('[CliHandoff] status failed:', e);
    res.status(500).json({ error: 'Internal Server Error', code: 'HANDOFF_FAILED', message: 'The CLI hand-off could not be processed', errorId });
  }
});
