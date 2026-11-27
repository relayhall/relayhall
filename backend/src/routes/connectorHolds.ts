/**
 * The core hold switch per connector (the Budgets design, ratified by owner
 * ruling E492, sections 3.1 and 3.2; slice H1). Mounted at `/connector-holds`
 * through routeRegistry.ts.
 *
 *   GET  /connector-holds/self          the caller's OWN chain: { held, connectorId, holds[], message } (tasks:read)
 *   GET  /connector-holds               the holds this caller may read (?state=open|all, ?connectorId=) (services:read)
 *   GET  /connector-holds/:id           one hold, the same audience; anything else is the same 404 as an unknown id
 *   POST /connector-holds/batch-set     open a hold on connectors of one Account, all or nothing
 *   POST /connector-holds/batch-clear   the holder clears its own holds (reset | budget-removed), all or nothing
 *   POST /connector-holds/:id/release   a person lifts a hold (login session + step-up); writes a release window
 *
 * Slice H2 (design 3.2 and 3.3):
 *   GET  /connector-holds/enrolment                 the Account's Budgets enrolment (login session; services:read)
 *   POST /connector-holds/enrolment                 enrol: creates the hold Connector, its holds:write credential once (session + step-up)
 *   POST /connector-holds/enrolment/leave           leave: revokes it, closes its open holds budget-removed (session + step-up)
 *   GET  /connector-holds/holder/{connectors|observations|rollups|release-windows|readings}
 *                                                   the hold Connector's reads (holds:write), its own Account only
 *   GET  /connector-holds/account/{observations|rollups|release-windows}
 *                                                   the same reads for the Account's own login session (services:read)
 *   The hold Connector also sets (holder kind plugin) and clears (reset |
 *   budget-removed) through batch-set and batch-clear.
 *
 * WHO READS. An administrator LOGIN session reads every hold; any other login
 * session, and an Account's own bearer, read the holds on the Account's own
 * connectors; a Connector's bearer, or one of its Agents', reads the holds on
 * that Connector. No other caller reads any (an empty list; a point read is the
 * same 404 as an unknown id).
 *
 * WHO WRITES. Setting and releasing are human-plane acts in slice H1: a login
 * session with no delegation link (bearers are refused SESSION_ONLY). A set
 * is made by an administrator (any Account's connectors) or by the connectors'
 * own Account; a person never clears (HOLD_RELEASE_REQUIRED): a person
 * releases, with a step-up. The plugin holder is an Account's hold Connector
 * (slice H2): a bearer whose credential carries exactly `holds:write` under a
 * live enrolment; it sets and clears on its own Account's connectors only, and
 * every other bearer is still refused SESSION_ONLY. None of the writes is reachable over MCP: the two MCP tools are
 * reads, `relayhall_usage_hold_get` over GET /connector-holds/self and (owner
 * ruling E603) `relayhall_usage_hold_list` over GET /connector-holds, so an
 * agent can never lift its own hold.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { auditService } from '../services/AuditService';
import { auditActorFromRequest } from '../utils/auditActor';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { administratorSessionOf, isLoginSessionKind, CONNECTOR_HOLD_ACT } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { scopesForRole } from '../utils/identityScopes';
import { StepUpError } from '../services/StepUpService';
import { CredentialPolicyError } from '../services/PrincipalService';
import {
  CONNECTOR_HOLD_AUDIT_RESOURCE_TYPE, CONNECTOR_HOLD_SCHEMA, ConnectorHoldError, connectorHoldService, heldConnectorOf, holdView,
  type HoldViewer,
} from '../services/ConnectorHoldService';
import { pathUuidParam } from '../middleware/validate';
import { connectorHoldEnrolmentService, readRangeOf, type HoldHolder, type ReadingViewer } from '../services/ConnectorHoldEnrolmentService';

const router = Router();
router.param('id', pathUuidParam('INVALID_CONNECTOR_HOLD_ID', 'connector hold'));

/** A login session with no delegation link: the only caller that sets or releases (section 3.2). */
function humanSession(req: AuthRequest): boolean {
  return isLoginSessionKind(req.authMethod) && !(req.delegationLinks && req.delegationLinks.length > 1)
    && Boolean(req.principal?.id) && req.principal?.parentPrincipalId === null;
}

/** A session whose role reaches no write scope (a viewer's ceiling is `:read` only): it never sets a hold. */
function readOnlyRole(req: AuthRequest): boolean {
  const role = resolveActorRole({ handle: req.userId ?? '', principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null });
  return !scopesForRole(role).some((scope) => !scope.endsWith(':read'));
}

function administratorSession(req: AuthRequest): boolean {
  if (!isLoginSessionKind(req.authMethod)) return false;
  return administratorSessionOf({
    authMethod: req.authMethod, handle: req.userId, principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, CONNECTOR_HOLD_ACT).ok;
}

/** The reader, decided from the authentication itself, never from a request parameter. */
export function holdViewerOf(req: AuthRequest): HoldViewer {
  const principalId = String(req.principal?.id ?? '');
  const administrator = administratorSession(req);
  const chainConnectorId = isLoginSessionKind(req.authMethod) ? null : heldConnectorOf(req.delegationLinks);
  const parentless = Boolean(req.principal?.id) && req.principal?.parentPrincipalId === null && req.principal?.kind === 'human';
  return { principalId, administrator, chainConnectorId, accountId: chainConnectorId === null && parentless ? principalId : null };
}

async function refuse(req: AuthRequest, res: Response, action: string, status: number, code: string, message: string): Promise<void> {
  await auditService.record({
    action, actor: auditActorFromRequest(req), outcome: 'denied', resourceType: CONNECTOR_HOLD_AUDIT_RESOURCE_TYPE,
    resourceId: typeof req.params?.id === 'string' ? req.params.id : null,
    metadata: { refusal: code, authMethod: req.authMethod ?? 'unknown' },
  }).catch(() => undefined);
  res.status(status).json({ success: false, error: 'Refused', code, message });
}

function sendConnectorHoldError(res: Response, err: unknown): boolean {
  if (err instanceof ConnectorHoldError) {
    res.status(err.status).json({ success: false, error: 'Refused', code: err.code, message: err.message });
    return true;
  }
  if (err instanceof StepUpError) {
    res.status(err.status).json({ success: false, error: 'Refused', code: err.code, message: err.message,
      ...(err.challenge ? { stepUp: err.challenge } : {}) });
    return true;
  }
  return false;
}

const SESSION_ONLY_MESSAGE = 'is a login-session act: sign in at the dashboard or run `relayhall login`; bearer credentials never perform it';

router.get('/self', async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    res.json(await connectorHoldService.selfRead(req.delegationLinks));
  } catch (err) {
    const errorId = logCaughtFailure('[Connector holds] self read failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
});

router.get('/', async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  const state = req.query.state === undefined ? 'open' : req.query.state;
  if (state !== 'open' && state !== 'all') {
    res.status(400).json({ success: false, error: 'Bad Request', code: 'CONNECTOR_HOLD_FILTER_INVALID', message: 'state must be open or all' });
    return;
  }
  const connectorId = req.query.connectorId;
  if (connectorId !== undefined && (typeof connectorId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(connectorId))) {
    res.status(400).json({ success: false, error: 'Bad Request', code: 'CONNECTOR_HOLD_FILTER_INVALID', message: 'connectorId must be a full lower-case UUID' });
    return;
  }
  try {
    const viewer = holdViewerOf(req);
    const rows = await connectorHoldService.list(viewer, { state, connectorId: connectorId ?? null });
    res.json({ schemaVersion: CONNECTOR_HOLD_SCHEMA, holds: rows.map((row) => holdView(row, viewer)) });
  } catch (err) {
    const errorId = logCaughtFailure('[Connector holds] list failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
});

/** The hold Connector this request acts as (slice H2), or null: from the authentication and stored rows only. */
async function holderOf(req: AuthRequest): Promise<HoldHolder | null> {
  return connectorHoldEnrolmentService.holderOf({
    authMethod: req.authMethod, credentialId: req.credentialId, links: req.delegationLinks, effectiveScopes: req.scopes ?? null,
  });
}

type HoldRead = (viewer: ReadingViewer, query: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** The reads of design 3.3, one body for both audiences; the viewer decides the narrowing. */
const READS: Record<string, HoldRead> = {
  connectors: async (viewer, query) => {
    readRangeOf(query, []);
    return { connectors: await connectorHoldEnrolmentService.connectors(viewer) };
  },
  observations: async (viewer, query) => {
    const range = readRangeOf(query, ['windowId']);
    return { from: range.from, to: range.to, ...(await connectorHoldEnrolmentService.observations(viewer, range)) };
  },
  rollups: async (viewer, query) => ({ rollups: await connectorHoldEnrolmentService.rollups(viewer, readRangeOf(query, [])) }),
  'release-windows': async (viewer, query) => {
    const range = readRangeOf(query, ['state']);
    return { releaseWindows: await connectorHoldEnrolmentService.releaseWindows(viewer, { connectorId: range.connectorId, state: query.state }) };
  },
  readings: async (viewer, query) => connectorHoldEnrolmentService.readings(viewer, readRangeOf(query, [])),
};

/** One literal route per read, so every family is a mapped path (the route and Access-surface censuses read them). */
const HOLDER_READ_PATHS = ['connectors', 'observations', 'rollups', 'release-windows', 'readings'] as const;
const ACCOUNT_READ_PATHS = ['observations', 'rollups', 'release-windows'] as const;

async function holderRead(req: AuthRequest, res: Response, name: string): Promise<void> {
  res.set('Cache-Control', 'private, no-store');
  try {
    const holder = await holderOf(req);
    if (!holder) {
      await refuse(req, res, 'connector.hold.read', 403, 'HOLD_CONNECTOR_REQUIRED',
        "These reads are an Account's hold Connector's: a credential carrying exactly holds:write under a live Budgets enrolment");
      return;
    }
    const viewer: ReadingViewer = { accountId: holder.accountId, holderConnectorId: holder.connectorId };
    res.json({ schemaVersion: CONNECTOR_HOLD_SCHEMA, accountId: holder.accountId, ...(await READS[name](viewer, req.query as Record<string, unknown>)) });
  } catch (err) {
    if (sendConnectorHoldError(res, err)) return;
    const errorId = logCaughtFailure('[Connector holds] holder read failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
}

async function accountRead(req: AuthRequest, res: Response, name: string): Promise<void> {
  res.set('Cache-Control', 'private, no-store');
  try {
    if (!humanSession(req)) {
      await refuse(req, res, 'connector.hold.read', 403, 'SESSION_ONLY', `Reading the Account's quota history ${SESSION_ONLY_MESSAGE}`);
      return;
    }
    const accountId = String(req.principal!.id);
    res.json({ schemaVersion: CONNECTOR_HOLD_SCHEMA, accountId,
      ...(await READS[name]({ accountId, holderConnectorId: null }, req.query as Record<string, unknown>)) });
  } catch (err) {
    if (sendConnectorHoldError(res, err)) return;
    const errorId = logCaughtFailure('[Connector holds] account read failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
}

for (const name of HOLDER_READ_PATHS) router.get(`/holder/${name}`, (req: AuthRequest, res: Response) => holderRead(req, res, name));
for (const name of ACCOUNT_READ_PATHS) router.get(`/account/${name}`, (req: AuthRequest, res: Response) => accountRead(req, res, name));

router.get('/enrolment', async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    if (!humanSession(req)) {
      await refuse(req, res, 'connector.hold.enrolment.read', 403, 'SESSION_ONLY', `Reading the Budgets enrolment ${SESSION_ONLY_MESSAGE}`);
      return;
    }
    res.json(await connectorHoldEnrolmentService.status(String(req.principal!.id)));
  } catch (err) {
    if (sendConnectorHoldError(res, err)) return;
    const errorId = logCaughtFailure('[Connector holds] enrolment read failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
});

/** Enrolling and leaving: the Account's own login session, a person (never a viewer: its ceiling is read only), with a step-up. */
async function enrolmentAct(req: AuthRequest, res: Response, act: 'enrol' | 'leave'): Promise<void> {
  res.set('Cache-Control', 'private, no-store');
  const action = act === 'enrol' ? 'connector.hold.enrol' : 'connector.hold.leave';
  try {
    if (!humanSession(req) || req.principal?.kind !== 'human') {
      await refuse(req, res, action, 403, 'SESSION_ONLY', `${act === 'enrol' ? 'Enrolling in' : 'Leaving'} Budgets ${SESSION_ONLY_MESSAGE}`);
      return;
    }
    if (act === 'enrol' && !(req.scopes ?? []).some((scope) => scope === 'holds:write' || scope === 'root')) {
      await refuse(req, res, action, 403, 'HOLD_ENROLMENT_READ_ONLY_ROLE',
        'Enrolling in Budgets needs a role that may write: a viewer session reads holds but never enrols');
      return;
    }
    const input = { accountId: String(req.principal!.id), actor: auditActorFromRequest(req), body: (req.body ?? {}) as Record<string, unknown> };
    const outcome = act === 'enrol' ? await connectorHoldEnrolmentService.enrol(input) : await connectorHoldEnrolmentService.leave(input);
    res.status(act === 'enrol' ? 201 : 200).json(outcome);
  } catch (err) {
    if (sendConnectorHoldError(res, err)) return;
    if (err instanceof CredentialPolicyError) {
      res.status(err.status).json({ success: false, error: 'Refused', code: err.code, message: err.message });
      return;
    }
    const errorId = logCaughtFailure(`[Connector holds] ${act} failed`, err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
}

router.post('/enrolment', (req: AuthRequest, res: Response) => enrolmentAct(req, res, 'enrol'));
router.post('/enrolment/leave', (req: AuthRequest, res: Response) => enrolmentAct(req, res, 'leave'));

router.get('/:id', async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const viewer = holdViewerOf(req);
    const row = await connectorHoldService.get(viewer, req.params.id);
    if (!row) {
      res.status(404).json({ success: false, error: 'Not Found', code: 'CONNECTOR_HOLD_NOT_FOUND', message: 'No connector hold with that id' });
      return;
    }
    res.json({ schemaVersion: CONNECTOR_HOLD_SCHEMA, hold: holdView(row, viewer) });
  } catch (err) {
    const errorId = logCaughtFailure('[Connector holds] read failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
});

router.post('/batch-set', async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const holder = humanSession(req) ? null : await holderOf(req);
    if (holder) {
      // Slice H2: the Account's hold Connector sets on its own Account's connectors only (holder kind plugin).
      const outcome = await connectorHoldService.setBatch({
        holder: { principalId: holder.connectorId, kind: 'plugin' }, holderAccountId: holder.accountId,
        actor: auditActorFromRequest(req), body: (req.body ?? {}) as Record<string, unknown>,
      });
      res.json({ success: true, ...outcome });
      return;
    }
    if (!humanSession(req)) {
      await refuse(req, res, 'connector.hold.set', 403, 'SESSION_ONLY', `Setting a connector hold ${SESSION_ONLY_MESSAGE}`);
      return;
    }
    if (readOnlyRole(req)) {
      await refuse(req, res, 'connector.hold.set', 403, 'CONNECTOR_HOLD_READ_ONLY_ROLE',
        'Setting a connector hold needs a role that may write: a viewer session reads holds but never sets one');
      return;
    }
    const administrator = administratorSession(req);
    const principalId = String(req.principal!.id);
    const outcome = await connectorHoldService.setBatch({
      holder: { principalId, kind: administrator ? 'administrator' : 'account' },
      holderAccountId: principalId,
      actor: auditActorFromRequest(req),
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.json({ success: true, ...outcome });
  } catch (err) {
    if (sendConnectorHoldError(res, err)) return;
    const errorId = logCaughtFailure('[Connector holds] set failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
});

router.post('/batch-clear', async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  if (humanSession(req)) {
    await refuse(req, res, 'connector.hold.clear', 403, 'HOLD_RELEASE_REQUIRED',
      'A person lifts a hold by releasing it (POST /connector-holds/{id}/release, signed in with step-up), never by a clear');
    return;
  }
  try {
    // Slice H2: only an Account's hold Connector clears, and only its own holds (reset | budget-removed).
    const holder = await holderOf(req);
    if (!holder) {
      await refuse(req, res, 'connector.hold.clear', 403, 'SESSION_ONLY',
        "Clearing a connector hold is open only to an Account's hold Connector (holds:write); a person releases");
      return;
    }
    const outcome = await connectorHoldService.clearBatch({
      holder: { principalId: holder.connectorId, kind: 'plugin' }, actor: auditActorFromRequest(req),
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.json({ success: true, ...outcome });
  } catch (err) {
    if (sendConnectorHoldError(res, err)) return;
    const errorId = logCaughtFailure('[Connector holds] clear failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
});

router.post('/:id/release', async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    if (!humanSession(req)) {
      await refuse(req, res, 'connector.hold.release', 403, 'SESSION_ONLY', `Releasing a connector hold ${SESSION_ONLY_MESSAGE}`);
      return;
    }
    res.json(await connectorHoldService.release({
      holdId: req.params.id, viewer: holdViewerOf(req), actor: auditActorFromRequest(req), body: (req.body ?? {}) as Record<string, unknown>,
    }));
  } catch (err) {
    if (sendConnectorHoldError(res, err)) return;
    const errorId = logCaughtFailure('[Connector holds] release failed', err);
    res.status(503).json({ success: false, code: 'CONNECTOR_HOLD_UNAVAILABLE', errorId });
  }
});

export default router;
