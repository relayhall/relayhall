/**
 * quotaViewer.ts — who is asking about a limit, decided from the
 * authentication itself and never from a request parameter (F7-QUOTA design
 * v1.1 section 4, C1; slices S2 and S3; card 5908f92c).
 *
 * One predicate for every surface that sets a limit: the override routes
 * (`/principals/:id/quotas`), a Warrant's `agentQuota` on creation and Blueprint
 * setup's new Warrant. A HUMAN SESSION is a login session with no delegation
 * link, acting as a parentless human Account; an ADMINISTRATOR is such a
 * session that `administratorSessionOf` admits (root included).
 */
import type { AuthRequest } from '../middleware/auth';
import { administratorSessionOf, isLoginSessionKind } from './administratorSession';
import { resolveActorRole } from './taskAutomationRole';
import type { QuotaViewer } from '../services/QuotaOverrideService';

export const QUOTA_ACT = {
  description: 'Raising a limit above the deployment default',
  requiresSession: 'SESSION_ONLY',
  requiresAdministrator: 'QUOTA_RAISE_NEEDS_ADMINISTRATOR',
};

export function quotaViewerOf(req: AuthRequest): QuotaViewer {
  const principalId = String(req.principal?.id ?? '');
  const humanSession = isLoginSessionKind(req.authMethod) && !(req.delegationLinks && req.delegationLinks.length > 1)
    && Boolean(req.principal?.id) && req.principal?.parentPrincipalId === null && req.principal?.kind === 'human';
  const administrator = humanSession && administratorSessionOf({
    authMethod: req.authMethod, handle: req.userId, principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, QUOTA_ACT).ok;
  return { principalId, humanSession, administrator };
}
