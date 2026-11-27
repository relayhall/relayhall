/**
 * GET /knowledge-source-statistics — the status panel's RECORDED FIGURES (F14
 * Knowledge pages, design ratified as E497, slice F14-3c; design sections 3.1
 * and 3.4): queries per day, and the share each source answered, from the
 * core's own search and get audit (services/KnowledgeStatistics.ts). Mounted
 * through routeRegistry.ts at its own path, with an EXACT scope-map entry whose
 * ceiling is `services:read` on every plane (the dashboard, REST, the
 * CLI and the MCP tool, which declares the same scope).
 *
 * THE AUDIENCE (section 3.4: "estate-wide for root and administrator login
 * sessions, the viewer's own searches for everyone else") is decided HERE, from
 * the authentication, never from a request parameter:
 *
 *   estate  root, or an administrator LOGIN SESSION (a session cookie or the
 *           dashboard JWT): every caller's rows, for every capable, unretired
 *           knowledge Service (the administrator set of slice F14-3a);
 *   own     every other login session, and EVERY rh_ bearer, answered as
 *           `audience: 'own'` in one of two server-chosen arms (owner ruling
 *           E563, the F14 design's amendment line 2):
 *             account    a login session whose principal is a parentless
 *                        Account: the rows the Account wrote AND the rows of
 *                        its own Connectors and Agents, the subtree read from
 *                        the stored principal chain (services/
 *                        KnowledgeStatistics.ts), never from the request;
 *             principal  EVERY rh_ bearer (its own Connector or Agent, never
 *                        its Account's, its parent's or a sibling's rows),
 *                        and a login session whose principal is not a
 *                        parentless Account: only the rows that one
 *                        principal wrote;
 *           both over the sources of the caller's own `GET /knowledge-sources`
 *           set, and only when it could READ
 *           that set: a caller that does not pass the route ceiling of
 *           `GET /knowledge-sources` (knowledge-contents:read, asked exactly as
 *           the scope map asks it) gets `sources: []` and still its own queries
 *           per day, so this read never names a source the caller's own source
 *           list would refuse to name.
 *
 * A BEARER READS THE ESTATE ONLY AS AN ADMINISTRATOR BEARER (owner ruling
 * E612, `administratorBearerOf`: an administrator Account's own credential, its
 * Main Connector, or a Connector holding services:admin). Every other bearer,
 * an Agent and an administrator's other Connectors included, reads its own
 * principal's rows only. A bearer whose chain
 * does not resolve to an active Account is refused PRINCIPAL_REQUIRED; the
 * legacy API key and the reports key are refused
 * KNOWLEDGE_STATISTICS_REQUIRES_SESSION before anything is read.
 *
 * There is no id: a source outside the caller's set is simply not in the answer,
 * with no marker and no count, so the read is not an oracle over the source
 * registry. A refused read here is not audited: it changes nothing.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { ROOT_SCOPE, requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import {
  administratorBearerOf, administratorSessionOf, isBearerCredentialKind, isLoginSessionKind, KNOWLEDGE_STATISTICS_ACT,
} from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { knowledgeAccountPrincipalId } from '../services/KnowledgeArmEvaluator';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { readKnowledgeStatistics, type StatisticsAudience } from '../services/KnowledgeStatistics';
import { isTopLevelAccount, sessionOwnAudience } from '../services/KnowledgeOwnAudience';
import { listQueryableSources } from './knowledge';

export const knowledgeStatisticsRouter = Router();

type Refusal = { ok: false; status: number; code: string; message: string };

const PRINCIPAL_REFUSAL: Refusal = {
  ok: false, status: 403, code: 'PRINCIPAL_REQUIRED', message: 'This read requires a resolved principal identity',
};

// The parentless-Account test and the session's own arm are the ONE decision
// in services/KnowledgeOwnAudience.ts, shared with the Sources tab's
// per-source status read (owner ruling E574).
export { isTopLevelAccount };

/**
 * The audience of a statistics read, or the refusal. The authentication KIND
 * first: a login session may be the estate (root or an administrator) or its
 * own Account with its own Connectors and Agents; an rh_ bearer is the estate
 * when it is an administrator bearer (E612), else its own principal; anything
 * else is refused with the act's session code.
 */
export async function statisticsAudience(req: AuthRequest): Promise<{ ok: true; audience: StatisticsAudience } | Refusal> {
  const administrator = administratorSessionOf({
    authMethod: req.authMethod, handle: req.userId, principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, KNOWLEDGE_STATISTICS_ACT);
  if (isLoginSessionKind(req.authMethod)) {
    if (req.scopes?.includes(ROOT_SCOPE)) return { ok: true, audience: { kind: 'estate' } };
    if (administrator.ok) return { ok: true, audience: { kind: 'estate' } };
    const accountId = req.principal?.id;
    if (!accountId) return PRINCIPAL_REFUSAL;
    // E563: an Account's own view counts its own Connectors and Agents too; a
    // session that resolved to anything but a parentless Account reads only
    // its own principal's rows.
    return { ok: true, audience: sessionOwnAudience(req.principal!) };
  }
  if (isBearerCredentialKind(req.authMethod)) {
    // Never a subtree: the estate for an administrator bearer (E612), else the
    // figures of the bearer's OWN principal, and only once its whole chain
    // resolves to an active Account.
    const own = req.principal?.id;
    if (!own || !knowledgeAccountPrincipalId(req)) return PRINCIPAL_REFUSAL;
    if ((await administratorBearerOf(req)).ok) return { ok: true, audience: { kind: 'estate' } };
    return { ok: true, audience: { kind: 'principal', principalId: String(own) } };
  }
  return administrator as Refusal;
}

/**
 * Whether the caller may READ its own source list at all: the route ceiling of
 * `GET /knowledge-sources` (knowledge-contents:read), read from the scope map
 * and checked with the scope map's own predicate, so the two can never differ.
 */
export function mayListOwnSources(req: AuthRequest): boolean {
  return scopesSatisfy(req.scopes, requiredScopeFor('GET', '/knowledge-sources'));
}

knowledgeStatisticsRouter.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const decided = await statisticsAudience(req);
    if (!decided.ok) {
      res.status(decided.status).json({ success: false, error: 'Refused', code: decided.code, message: decided.message });
      return;
    }
    // The sources the caller may address: the administrator set for the estate,
    // the caller's own queryable set (its own authority) for everyone else.
    // The own arm also needs the caller to pass GET /knowledge-sources' own
    // route ceiling, asked as the scope map asks it, or it lists nothing.
    const addressable = decided.audience.kind === 'estate'
      ? await knowledgeSourceService.listKnowledgeCapableSources()
      : (mayListOwnSources(req) ? await listQueryableSources(req) : []);
    const sources = addressable.map((source) => ({ id: source.id, name: source.name, inProcess: source.inProcess === true }));
    res.json({ success: true, ...(await readKnowledgeStatistics(sources, decided.audience)) });
  } catch (e) {
    const errorId = logCaughtFailure('[Knowledge statistics] read failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the knowledge statistics', undefined, { errorId });
  }
});
