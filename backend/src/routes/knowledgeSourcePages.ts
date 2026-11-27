/**
 * The two core reads behind the Knowledge page's Sources tab (F14 Knowledge
 * pages, design ratified as E497, slice F14-3a; design sections 3.0 and 3.1).
 * Both are mounted through routeRegistry.ts at their own paths, each with an
 * EXACT scope-map entry (`authenticated`, the gate in the handler). They do NOT
 * ride the `/knowledge-sources` -> `knowledge-contents:read` rule, and neither
 * is a router of `/knowledge-sources` (that route stays unchanged: the CLI
 * consumes it).
 *
 *   GET /knowledge-source-administration   the administrator list: every capable,
 *                                          unretired knowledge Service, with its
 *                                          owner-plane settings (reference NAMES
 *                                          and booleans) and registration state
 *   GET /knowledge-source-status/:id       reachability from the core's own
 *                                          search/get audit: aggregates only
 *   GET /knowledge-source-access/:id       the Access tab (slice F14-3b, choice
 *                                          C4): the export selection, the
 *                                          compartment grants, the shared
 *                                          writers and the consent count, by
 *                                          viewer (see ACCESS GATE below)
 *
 * ADMINISTRATION GATE (owner ruling E612: authority follows the person, on
 * every plane): an rh_ BEARER reads the list exactly when it is an
 * ADMINISTRATOR BEARER (`administratorBearerOf`: an administrator Account's own
 * credential, its Main Connector, or a Connector holding services:admin; never
 * an Agent), on REST, the CLI token and MCP
 * (`relayhall_knowledge_source_administration_list`); every other bearer and
 * every API key is refused KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION, the
 * act's code unchanged. A LOGIN SESSION needs a resolved principal, then root or
 * an administrator session. A non-administrator session is refused
 * KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_ADMINISTRATOR.
 *
 * Where the status, Access and statistics reads below give "root or an
 * administrator session" the administrator arm, an administrator bearer gets
 * the same arm (E612); every other bearer keeps the arm E548 gave it.
 *
 * STATUS GATE (owner ruling E548 carries it to MCP and the CLI token): the
 * route ceiling is `services:read` (scope map), on every plane. Then a LOGIN
 * SESSION or an rh_ BEARER (the legacy API key and the reports key are refused
 * KNOWLEDGE_SOURCE_STATUS_REQUIRES_SESSION before anything is read). A root or
 * administrator session gets estate-wide aggregates for every source in the
 * administrator set; any other login session gets aggregates over its OWN rows
 * only, and only for a source in its own `GET /knowledge-sources` set. An
 * administrator bearer (E612) reads the estate exactly as an administrator
 * session does. Every other rh_ bearer NEVER reads the estate, a root bearer of
 * a non-administrator included: it reads its OWN principal's rows, never its
 * Account's or a parent's, for a source of its own `GET /knowledge-sources` set
 * that it may read (that route's own ceiling) and that its OWN authority reads
 * at the point (the `GET /services/{id}` decision); a bearer whose chain does
 * not resolve is refused PRINCIPAL_REQUIRED. "Its own rows" follow owner ruling E574 (as the
 * recorded figures follow E563): a session of a parentless Account counts the
 * Account itself and its own Connectors and Agents, past ones included (E575);
 * a session that resolved to a parented principal counts only that principal's
 * rows. Both own arms are the ONE decision in services/KnowledgeOwnAudience.ts.
 * The arm is chosen here, from the authentication, and never from a request
 * parameter. A source outside the
 * viewer's set, an unknown id and a non-UUID id all answer the SAME 404
 * KNOWLEDGE_SOURCE_NOT_FOUND, so the route is not an oracle over the source
 * registry (the `knowledge.ts` rule for an empty set).
 *
 * ACCESS GATE (F14-3b, design section 3.2, choice C4 — a new read authority;
 * owner ruling E548 carries it to MCP and the CLI). The route ceiling is
 * `services:read` (scope map), on every plane. Then a LOGIN SESSION or an rh_
 * BEARER (the legacy API key and the reports key are refused
 * KNOWLEDGE_SOURCE_ACCESS_REQUIRES_SESSION before anything is read). The
 * ADMINISTRATOR view is root's, an administrator session's and (E612) an
 * administrator bearer's; `*:admin` never reaches an Agent, and an Agent is
 * never an administrator bearer. Every other bearer gets at most
 * the OWNER view, computed through its OWN effective authority (own ∩ parent:
 * its scopes, including `projects:write`, and its own objects) and its
 * chain-root Account must resolve and be active. The VIEWER is decided here
 * and never by a request parameter: an administrator session may address every
 * capable, unretired knowledge Service but the board's own; every other caller
 * only a source of its own `GET /knowledge-sources` set; and EVERY caller only
 * a source its own authority can read at the point (the decision
 * `GET /services/{id}` makes), so a source it cannot GET is the same 404. A
 * non-administrator is `owner` when the change-request owner tier reaches at
 * least one Project (`ChangeRequestService.ownedProjectIds`, enumerated from its
 * own predicate), otherwise `none` (200 with empty rows, never a 403). A source
 * outside the caller's set, the board source, an unknown id and a non-UUID id
 * answer the SAME 404 KNOWLEDGE_SOURCE_NOT_FOUND.
 *
 * A refused read here is not audited, like the registration reads: it changes
 * nothing.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { ROOT_SCOPE } from '../utils/scopeMap';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import {
  administratorBearerOf, administratorBearerRefusal, administratorSessionOf, isBearerCredentialKind, isLoginSessionKind,
  KNOWLEDGE_SOURCE_ACCESS_ACT, KNOWLEDGE_SOURCE_ADMINISTRATION_ACT, KNOWLEDGE_SOURCE_STATUS_ACT,
} from '../utils/administratorSession';
import { knowledgeAccountPrincipalId } from '../services/KnowledgeArmEvaluator';
import { principalService } from '../services/PrincipalService';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { changeRequestService } from '../services/ChangeRequestService';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { ADMINISTRATION_SCHEMA, listKnowledgeSourceAdministration } from '../services/KnowledgeSourceAdministration';
import { deriveDefaultKnowledgeConnector } from '../services/KnowledgeSourceRegistration';
import { readSourceStatus, type StatusAudience } from '../services/KnowledgeSourceStatus';
import { sessionOwnAudience } from '../services/KnowledgeOwnAudience';
import { accessSourceRow, readSourceAccess, type AccessViewer } from '../services/KnowledgeSourceAccess';
import { listQueryableSources } from './knowledge';
import { mayListOwnSources } from './knowledgeStatistics';

export const knowledgeSourceAdministrationRouter = Router();
export const knowledgeSourceStatusRouter = Router();
export const knowledgeSourceAccessRouter = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The ONE refusal for a source the viewer may not address: unknown, hidden and malformed ids are byte-identical. */
const NOT_FOUND = { code: 'KNOWLEDGE_SOURCE_NOT_FOUND', message: 'No such knowledge source' } as const;

/** The Access read answers exactly the same refusal for every source it may not address. */
const ACCESS_NOT_FOUND = NOT_FOUND;

type Refusal = { ok: false; status: number; code: string; message: string };

function refusalBody(code: string, message: string) {
  return { success: false, error: 'Refused', code, message };
}

const PRINCIPAL_REFUSAL: Refusal = {
  ok: false, status: 403, code: 'PRINCIPAL_REQUIRED', message: 'This read requires a resolved principal identity',
};

/**
 * Root, or an administrator login session, or the refusal. The order is the
 * registration family's: the authentication KIND first (a bearer, a root bearer
 * included, never reaches the role question), then a resolved principal where
 * the read needs one, then root, then the role.
 */
function administratorStanding(req: AuthRequest, act: typeof KNOWLEDGE_SOURCE_ADMINISTRATION_ACT, requirePrincipal: boolean):
  { ok: true; standing: 'root' | 'administrator' } | Refusal {
  const administrator = administratorSessionOf({
    authMethod: req.authMethod, handle: req.userId, principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, act);
  if (!isLoginSessionKind(req.authMethod)) return administrator as Refusal;
  if (requirePrincipal && !req.principal?.id) return PRINCIPAL_REFUSAL;
  if (req.scopes?.includes(ROOT_SCOPE)) return { ok: true, standing: 'root' };
  if (!administrator.ok) return administrator;
  return { ok: true, standing: 'administrator' };
}

/**
 * The standing of the administration list. An rh_ bearer: an administrator
 * bearer (E612) or the act's own session code. Anything else: login session,
 * resolved principal, then root or an administrator.
 */
export async function administrationStanding(req: AuthRequest): Promise<{ ok: true; standing: 'root' | 'administrator' } | Refusal> {
  if (isBearerCredentialKind(req.authMethod)) {
    if ((await administratorBearerOf(req)).ok) return { ok: true, standing: 'administrator' };
    return administratorBearerRefusal(KNOWLEDGE_SOURCE_ADMINISTRATION_ACT, 'The administration list of knowledge sources');
  }
  return administratorStanding(req, KNOWLEDGE_SOURCE_ADMINISTRATION_ACT, true);
}

/**
 * The audience of a status read, or the refusal. An rh_ bearer (owner ruling
 * E548: MCP and the CLI token), once its whole chain resolves to an Account,
 * reads the estate when it is an administrator bearer (E612), else its OWN
 * principal's rows: never a subtree, and never the estate for an Agent or for an
 * administrator's Connector that is neither its Main nor holds services:admin.
 * Any other machine credential is
 * refused with the act's session code. Root or an administrator session reads
 * the estate; every other login session reads its own rows (E574: a parentless
 * Account's with its own Connectors' and Agents'), which needs the principal to
 * be resolved.
 */
export async function statusAudience(req: AuthRequest): Promise<{ ok: true; audience: StatusAudience } | Refusal> {
  if (isBearerCredentialKind(req.authMethod)) {
    const own = req.principal?.id;
    if (!own || !knowledgeAccountPrincipalId(req)) return PRINCIPAL_REFUSAL;
    // E612: an administrator bearer reads the estate, as an administrator session does.
    if ((await administratorBearerOf(req)).ok) return { ok: true, audience: { kind: 'estate' } };
    return { ok: true, audience: { kind: 'principal', principalId: String(own) } };
  }
  const standing = administratorStanding(req, KNOWLEDGE_SOURCE_STATUS_ACT, false);
  if (standing.ok) return { ok: true, audience: { kind: 'estate' } };
  if (standing.code === KNOWLEDGE_SOURCE_STATUS_ACT.requiresSession) return standing;
  const accountId = req.principal?.id;
  if (!accountId) return PRINCIPAL_REFUSAL;
  return { ok: true, audience: sessionOwnAudience(req.principal!) };
}

type AccessStanding = { ok: true; administrator: boolean; accountId: string };

/**
 * E548: an rh_ bearer reads as its chain-root Account. The Account is the one
 * the knowledge reads already resolve (`knowledgeAccountPrincipalId`, the whole
 * chain verified); an unresolvable chain is refused. A bearer is
 * `administrator` exactly when it is an administrator bearer (E612,
 * `administratorBearerOf`); any other bearer, whatever its Account's role or
 * its credential's scopes, reads at most the owner view, through its own
 * effective authority.
 */
async function bearerStanding(req: AuthRequest): Promise<AccessStanding | Refusal> {
  const bearerAccountId = knowledgeAccountPrincipalId(req);
  if (!bearerAccountId) return PRINCIPAL_REFUSAL;
  const account = await principalService.getPrincipalById(bearerAccountId);
  if (!account || account.status !== 'active') return PRINCIPAL_REFUSAL;
  // E612: an administrator bearer gets the administrator view; every other bearer at most the owner view.
  const administrator = (await administratorBearerOf(req)).ok;
  return { ok: true, administrator, accountId: bearerAccountId };
}

/**
 * The standing of an Access read: a login session or an rh_ bearer (any other
 * machine credential is refused with the act's own code before anything is
 * read); a bearer reads as its Account; a session needs a resolved principal,
 * then root or an administrator session, or else an ordinary session whose
 * viewer the handler then decides.
 */
export async function accessStanding(req: AuthRequest): Promise<AccessStanding | Refusal> {
  const administrator = administratorSessionOf({
    authMethod: req.authMethod, handle: req.userId, principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, KNOWLEDGE_SOURCE_ACCESS_ACT);
  const loginSession = isLoginSessionKind(req.authMethod);
  if (!loginSession && !isBearerCredentialKind(req.authMethod)) return administrator as Refusal;
  if (!loginSession) return bearerStanding(req);
  const accountId = req.principal?.id;
  if (!accountId) return PRINCIPAL_REFUSAL;
  if (req.scopes?.includes(ROOT_SCOPE)) return { ok: true, administrator: true, accountId: String(accountId) };
  return { ok: true, administrator: administrator.ok, accountId: String(accountId) };
}

/** Whether a non-administrator may address this source: in its own queryable set, never the board's own source. */
async function ownerMayAddress(req: AuthRequest, id: string): Promise<boolean> {
  const queryable = await listQueryableSources(req);
  return queryable.some((candidate) => !candidate.inProcess && candidate.id.toLowerCase() === id);
}

/**
 * Whether the caller's OWN authority reads this Service at the point: the very
 * decision the shared middleware makes for `GET /services/{id}` (own ∩ parent
 * for a bearer, so a Connector whose own objects are [] reads nothing), asked
 * of every caller, administrators included.
 */
async function sourceReadable(req: AuthRequest, id: string): Promise<boolean> {
  const point = await authorizationRepository.authorizePoint(req.authorizationActor ?? actorFromRequest(req), 'service', id, 'read');
  return point.exists && point.allowed && !point.concealed;
}

/** Every Project the caller owns, on the change-request owner tier, enumerated from its own predicate. */
async function ownedProjects(req: AuthRequest): Promise<string[]> {
  return changeRequestService.ownedProjectIds(req.authorizationActor ?? actorFromRequest(req));
}

knowledgeSourceAdministrationRouter.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const standing = await administrationStanding(req);
    if (!standing.ok) {
      res.status(standing.status).json(refusalBody(standing.code, standing.message));
      return;
    }
    const sources = await listKnowledgeSourceAdministration();
    // The built-in default knowledge connector (E543), derived on read after the standing gate.
    const defaultConnector = await deriveDefaultKnowledgeConnector();
    res.json({ success: true, schemaVersion: ADMINISTRATION_SCHEMA, defaultConnector, sources });
  } catch (e) {
    const errorId = logCaughtFailure('[Knowledge source administration] list failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list the knowledge sources for administration', undefined, { errorId });
  }
});

knowledgeSourceStatusRouter.get('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const decided = await statusAudience(req);
    if (!decided.ok) {
      res.status(decided.status).json(refusalBody(decided.code, decided.message));
      return;
    }
    const id = String(req.params.id ?? '');
    // A bearer on its OWN arm. An administrator bearer (E612) is on the estate
    // arm and addresses the administrator set exactly as an administrator
    // session does.
    const bearer = isBearerCredentialKind(req.authMethod) && decided.audience.kind !== 'estate';
    // The set the viewer may address: the administrator set for the estate arm,
    // the viewer's own `GET /knowledge-sources` set for the own arm. A bearer
    // addresses its own set only when it may READ that set (the route ceiling of
    // `GET /knowledge-sources`, asked as the scope map asks it), and only a
    // source its OWN authority reads at the point (the `GET /services/{id}`
    // decision, own ∩ parent), so every other source is the same 404.
    const addressable = UUID.test(id) && (!bearer || mayListOwnSources(req))
      ? (decided.audience.kind === 'estate'
        ? await knowledgeSourceService.listKnowledgeCapableSources()
        : await listQueryableSources(req))
      : [];
    let source = addressable.find((candidate) => candidate.id.toLowerCase() === id.toLowerCase());
    if (source && bearer && !(await sourceReadable(req, source.id))) source = undefined;
    if (!source) {
      sendApiError(res, 404, NOT_FOUND.code, NOT_FOUND.message);
      return;
    }
    res.json({ success: true, ...(await readSourceStatus(source.id, decided.audience)) });
  } catch (e) {
    const errorId = logCaughtFailure('[Knowledge source status] read failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the knowledge source status', undefined, { errorId });
  }
});

knowledgeSourceAccessRouter.get('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const standing = await accessStanding(req);
    if (!standing.ok) {
      res.status(standing.status).json(refusalBody(standing.code, standing.message));
      return;
    }
    const id = String(req.params.id ?? '').toLowerCase();
    let addressable = false;
    if (UUID.test(id)) {
      addressable = standing.administrator
        ? (await knowledgeSourceService.listKnowledgeCapableSources())
          .some((candidate) => !candidate.inProcess && candidate.id.toLowerCase() === id)
        : await ownerMayAddress(req, id);
      if (addressable) addressable = await sourceReadable(req, id);
    }
    const source = addressable ? await accessSourceRow(id) : null;
    if (!source) {
      // The status read's own refusal, so the two reads conceal alike.
      sendApiError(res, 404, ACCESS_NOT_FOUND.code, ACCESS_NOT_FOUND.message);
      return;
    }
    let viewer: AccessViewer = { kind: 'administrator' };
    if (!standing.administrator) {
      const owned = await ownedProjects(req);
      viewer = owned.length > 0 ? { kind: 'owner', projectIds: owned } : { kind: 'none' };
    }
    res.json({ success: true, ...(await readSourceAccess(source, viewer, standing.accountId)) });
  } catch (e) {
    const errorId = logCaughtFailure('[Knowledge source access] read failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the access of the knowledge source', undefined, { errorId });
  }
});
