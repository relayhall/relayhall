import { sessionIdleMs } from '../services/LoginSessionService';
// Principal + credential management (spec b48bb799 §3.3).
// Phase 1 (CB-2) delivered the read endpoints the board UI consumes; CB-5 adds
// issuance, rotation and revocation — the capability-contract primitive.
import { auditChainFor } from '../utils/auditChain';
import { pool } from '../db/connection';
import { auditService } from '../services/AuditService';
import { Router, Response } from 'express';
import type { PoolClient } from 'pg';
import { AuthRequest } from '../middleware/auth';
import {
  principalService, isMissingRelationError, PRINCIPAL_KINDS, type Principal, type PrincipalKind,
  parsePrincipalPageQuery,
} from '../services/PrincipalService';
import { grantService, GrantError } from '../services/GrantService';
import { credentialLifecycleService, CredentialLifecycleError } from '../services/CredentialLifecycleService';
import { accountPasswordService } from '../services/AccountPasswordService';
import { CredentialPolicyError } from '../services/PrincipalService';
import { auditActorFromRequest } from '../utils/auditActor';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { principalRoleService, RoleChangeError } from '../services/PrincipalRoleService';
import {
  canAssignRole,
  refusesCredentials,
  resolveIssuerAuthority,
  validateNewHandle,
  validateRequestedScopes,
} from '../utils/credentialAuthority';
import {
  AUTHORITY_EDIT_ACT, PASSWORD_ACT, administratorSessionOf, classifyLoginSession, isLoginSessionKind, isStoredLoginSessionKind,
} from '../utils/administratorSession';
import { homeGroupService, HomeGroupError } from '../services/HomeGroupService';
import { sendApiError } from '../utils/apiErrors';
import { RequestFaultError } from '../utils/httpErrors';
import { delegableScopes, delegableScopesForCaller } from '../utils/identityScopes';
import { credentialKeysRefusal, CREDENTIAL_KEYS_NOT_CONFIGURED } from '../utils/credentialKeysRefusal';
import { AGENT_EXCLUDED_SCOPES } from '../services/AgentMintService';
import { localAdministratorHandle } from '../config/localAdministrator';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { boardEndpointFor, composeOnboardingPack } from '../utils/onboardingPack';
// 653be44f: the own-chain read model behind My connections (§3.1).
import { ownConnectorsService, ConnectorObjectCapError } from '../services/OwnConnectorsService';
import { refuseHumanAct } from '../utils/humanActs';
import { directoryCarriageService } from '../services/DirectoryCarriageService';
import {
  compileSessionBrief, parseBriefInlineOptions, ReportReferenceLookupError,
} from '../utils/promptTemplate';
import { recordBootstrap } from '../services/McpBootstrapService';
import { MCP_SESSION_SOURCE_PRODUCT, mcpSessionSeed } from '../services/McpSessionTelemetry';
import { telemetryPrincipalService } from '../services/TelemetryPrincipalService';
import { sessionChannelLinkService, signBootstrapBindingToken } from '../services/SessionChannelLinkService';
import { telemetryPepperConfigured, telemetrySessionReference } from '../utils/telemetryPepper';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { authorizationService } from '../services/AuthorizationService';
import { accessSurfaceService } from '../services/AccessSurfaceService';
import { ROOT_SCOPE } from '../utils/scopeMap';
import { roleCatalogue } from '../utils/roleCatalogue';
import { lensesFor } from '../utils/lenses';
import { groupStewardService } from '../services/GroupStewardService';
import { groupService } from '../services/GroupService';
import { stepUpService, StepUpError, stepUpChallengeBody } from '../services/StepUpService';
import { authorityEditExecutor, MainAppointmentError } from '../services/AuthorityEditExecutor';
import { pluginAdministratorStanding } from './pluginAdmin';
import { QuotaOverrideError, quotaOverrideService } from '../services/QuotaOverrideService';
import { quotaViewerOf } from '../utils/quotaViewer';
import { serviceRegistry } from '../services/ServiceRegistry';
import { sendServiceError } from './services';

/** Authority of the calling identity — see utils/credentialAuthority.
 * Exported for the Access Explorer's directory projection (card 1e56dbef),
 * which lists hidden principals under exactly this guard. */
export function issuerAuthority(req: AuthRequest) {
  return resolveIssuerAuthority({
    scopes: req.scopes,
    role: resolveActorRole({
      handle: req.userId || '',
      principalRole: req.principal?.role ?? null,
      sessionRole: req.sessionRole ?? null,
    }),
  });
}

/** Guard shared by every management route; responds and returns false on deny. */
function requireManageAuthority(req: AuthRequest, res: Response) {
  const authority = issuerAuthority(req);
  if (!authority.canManage) {
    res.status(403).json({ error: 'Forbidden', message: authority.reason || 'Not permitted' });
    return null;
  }
  return authority;
}

/**
 * AZ-A12 clause 2 (card 20f40e40): a Group principal's lifecycle runs ONLY
 * through /groups, under that family's root ceiling. Every /principals/:id
 * mutation therefore refuses one with this code, BEFORE any other check, and
 * records the refusal as a durable audit row.
 */
export const GROUP_PRINCIPAL_MANAGED_BY_GROUPS = 'GROUP_PRINCIPAL_MANAGED_BY_GROUPS';

const PRINCIPAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The guard each /principals/:id mutation runs first. It resolves the
 * target's kind BY UUID in SQL (the column is a canonical uuid, so an
 * uppercase path id reaches the same row), never by comparing id strings and
 * never through the id-keyed read cache. A non-UUID id is not a principal id
 * at all, so the guard steps aside and the route answers as it always has.
 * Responds and returns true when it refused (or could not read the kind,
 * which fails closed).
 */
async function refuseGroupPrincipal(req: AuthRequest, res: Response, route: string): Promise<boolean> {
  const id = req.params.id;
  if (typeof id !== 'string' || !PRINCIPAL_ID_PATTERN.test(id)) return false;
  let kind: string | null;
  try {
    const row = await pool.query('SELECT kind FROM principals WHERE id = $1', [id]);
    kind = row.rows[0]?.kind ?? null;
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return true;
    }
    const errorId = logCaughtFailure('[Principals API] principal kind lookup failed:', err);
    sendApiError(res, 500, 'PRINCIPAL_KIND_UNREADABLE', 'Failed to read the principal', undefined, { errorId });
    return true;
  }
  if (kind !== 'group') return false;
  const targetPrincipalId = id.toLowerCase();
  await auditService.record({
    action: 'principal.mutation_refused', actor: auditActorFromRequest(req), outcome: 'denied',
    resourceType: 'principal', resourceId: targetPrincipalId,
    metadata: { refusal: GROUP_PRINCIPAL_MANAGED_BY_GROUPS, route, targetPrincipalId },
  }).catch(() => undefined);
  sendApiError(res, 422, GROUP_PRINCIPAL_MANAGED_BY_GROUPS,
    'This principal is a Group. A Group principal is managed only through /groups: rename, delete and '
    + 'PUT /groups/{id}/ownership-status (AZ-A12 clause 2).',
    undefined, { groupId: targetPrincipalId });
  return true;
}

const router = Router();

/**
 * What stands in for the credential in RE-SHOWN instructions (owner record
 * 99d6b0ad §3.1). The onboarding pack itself is one-time and never stored
 * (§7.4), so the copy block a person re-opens is rendered by the same code
 * with this literal where the token was. It is deliberately not a valid
 * credential shape: nothing can mistake it for one, and a person who pastes
 * it unchanged gets an authentication refusal rather than a silent failure.
 */
const CREDENTIAL_PLACEHOLDER = '<paste your connection credential here>';

/** The seam every role-act audit row names, success or refusal. */
const ROLE_ACT_SEAM = 'POST /principals/:id/role';

/** Public shape: never expose metadata (it can carry spawn session keys).
 * Exported for the Access Explorer's directory projection (card 1e56dbef),
 * which shows a principal exactly as this list does. */
export function toApiPrincipal(p: {
  id: string;
  kind: string;
  handle: string;
  displayName: string | null;
  status: string;
  role: string | null;
  harness: string | null;
  personalityId: string | null;
  parentPrincipalId: string | null;
  lastSeenAt: string | null;
  metadata?: Record<string, unknown>;
}) {
  const provenance = p.metadata?.configured === true
    ? 'environment'
    : p.metadata?.bootstrap === true
      ? 'bootstrap'
      : 'managed';
  return {
    id: p.id,
    kind: p.kind,
    handle: p.handle,
    displayName: p.displayName,
    status: p.status,
    role: p.role,
    harness: p.harness,
    personalityId: p.personalityId,
    parentPrincipalId: p.parentPrincipalId,
    lastSeenAt: p.lastSeenAt,
    provenance,
  };
}

function checkStoredHumanOwnerSession(req: AuthRequest, res: Response): boolean {
  if (!isStoredLoginSessionKind(req.authMethod) || !req.sessionId || !req.principal
    || req.principal.kind !== 'human' || req.principal.parentPrincipalId) {
    res.status(403).json({ success: false, code: 'OWNER_SESSION_REQUIRED',
      error: 'The owning human account must appoint its Main connector' }); return false;
  }
  return true;
}

async function loadLockedOwnerAndConnector(
  client: PoolClient,
  req: AuthRequest,
  res: Response,
  requireActiveConnector: boolean,
): Promise<{ human: any; connector: any } | null> {
  const rows = await client.query(
    `SELECT id, kind, handle, display_name, role, status, parent_principal_id,
            legacy_identity, bound_task_id, source_tag, own_expression, owner_control_account_id
       FROM principals
      WHERE id=ANY($1::uuid[])
      ORDER BY id FOR UPDATE`,
    [[req.principal!.id, req.params.id]]);
  const session = await client.query(
    `SELECT id FROM auth_sessions WHERE id=$1 AND principal_id=$2
     AND revoked_at IS NULL AND expires_at > clock_timestamp()
     AND last_seen_at > clock_timestamp() - ($3::double precision * interval '1 millisecond')`,
    [req.sessionId, req.principal!.id, sessionIdleMs()]);
  if (session.rows.length !== 1) {
    await client.query('ROLLBACK');
    res.status(403).json({ success: false, code: 'OWNER_SESSION_REQUIRED',
      error: 'A current owner session is required' }); return null;
  }
  const human = rows.rows.find(row => row.id === req.principal!.id);
  const connector = rows.rows.find(row => row.id === req.params.id);
  if (!human || human.kind !== 'human' || human.status !== 'active' || human.parent_principal_id
    || human.legacy_identity || !connector || connector.kind !== 'service'
    || connector.parent_principal_id !== human.id || connector.legacy_identity || connector.bound_task_id
    || requireActiveConnector && connector.status !== 'active') {
    await client.query('ROLLBACK');
    res.status(403).json({ success: false, code: 'OWN_CONNECTOR_REQUIRED',
      error: 'Only a direct Service connector of this account can hold owner control' }); return null;
  }
  return { human, connector };
}

/** A human appoints or revokes Main only for their direct Service child.
 * This changes no credential scope or object selector. */
router.post('/:id/owner-control', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!checkStoredHumanOwnerSession(req, res)) return;
  if (typeof req.body?.enabled !== 'boolean' || typeof req.body?.reason !== 'string'
    || !req.body.reason.trim() || req.body.reason.length > 2000
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    res.status(400).json({ success: false, code: 'OWNER_CONTROL_INPUT_REQUIRED',
      error: 'A connector ID, enabled boolean and reason are required' }); return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loaded = await loadLockedOwnerAndConnector(client, req, res, Boolean(req.body.enabled));
    if (!loaded) return;
    const { human, connector } = loaded;
    if (req.body.enabled && await principalService.hasAnyOauthOrigin(client, connector)) {
      await client.query('ROLLBACK');
      await auditService.record({
        action: 'principal.owner_control',
        actor: auditActorFromRequest(req),
        outcome: 'denied',
        resourceType: 'principal',
        resourceId: connector.id,
        metadata: {
          accountPrincipalId: human.id,
          enabled: true,
          refusal: 'OAUTH_MAIN_TRANSITION_REQUIRED',
          chain: await auditChainFor(pool, connector.id),
        },
      }).catch(() => undefined);
      res.status(409).json({
        success: false,
        code: 'OAUTH_MAIN_TRANSITION_REQUIRED',
        error: 'An OAuth-provisioned Connector requires the OAuth Main transition review before it can derive from your Account',
        message: 'An OAuth-provisioned Connector requires the OAuth Main transition review before it can derive from your Account',
      });
      return;
    }
    const stepUp = req.body.enabled
      ? await stepUpService.consume(client, {
          token: typeof req.body?.stepUpToken === 'string' ? req.body.stepUpToken : '',
          principalId: human.id,
          action: 'principal.owner_control',
          targetId: connector.id,
        })
      : null;
    // Section 8.3: the one core the identity.main_appointment approval runs too.
    const { seeded } = await authorityEditExecutor.writeMainAppointmentWithin(client, {
      human, connector, enabled: Boolean(req.body.enabled), reason: req.body.reason.trim(),
      actor: auditActorFromRequest(req), stepUp: stepUp ? { tokenId: stepUp.tokenId, method: stepUp.method } : null,
    });
    await client.query('COMMIT');
    principalService.clearCacheForTests();
    res.json({
      success: true,
      connectorId: connector.id,
      ownerControlAccountId: req.body.enabled ? human.id : null,
      ...(seeded ? { seededCredentials: seeded } : {}),
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof MainAppointmentError) {
      res.status(error.status).json({
        success: false,
        code: error.code,
        error: error.message,
        message: error.message,
      });
      return;
    }
    if (error instanceof StepUpError) {
      await auditService.record({
        action: 'principal.owner_control',
        actor: auditActorFromRequest(req),
        outcome: 'denied',
        resourceType: 'principal',
        resourceId: req.params.id,
        metadata: {
          accountPrincipalId: req.principal!.id,
          enabled: req.body.enabled,
          refusal: error.code,
          chain: await auditChainFor(pool, req.params.id),
        },
      }).catch(() => undefined);
      res.status(error.status).json({
        success: false,
        error: 'Forbidden',
        code: error.code,
        message: error.message,
        ...stepUpChallengeBody(error),
      });
      return;
    }
    const errorId = logCaughtFailure('[Owner control] Appointment failed:', error);
    res.status(500).json({ success: false, code: 'OWNER_CONTROL_FAILED', error: 'The Main appointment could not be updated', errorId });
  } finally { client.release(); }
});

// GET /principals/:id/owner-control/oauth-transition — read the OAuth Main transition review snapshot (§3.3, E199, E200, E714).
router.get('/:id/owner-control/oauth-transition', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!checkStoredHumanOwnerSession(req, res)) return;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    res.status(400).json({ success: false, code: 'OWNER_CONTROL_INPUT_REQUIRED',
      error: 'A valid connector UUID is required' }); return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loaded = await loadLockedOwnerAndConnector(client, req, res, true);
    if (!loaded) return;
    const { human, connector } = loaded;
    if (!(await principalService.hasAnyOauthOrigin(client, connector))) {
      await client.query('ROLLBACK');
      res.status(409).json({
        success: false,
        code: 'OAUTH_CONNECTOR_REQUIRED',
        error: 'Only an OAuth-provisioned Connector uses the OAuth Main transition',
        message: 'Only an OAuth-provisioned Connector uses the OAuth Main transition',
      });
      return;
    }
    const review = await principalService.buildOauthTransitionReview(client, human, connector, false);
    await client.query('COMMIT');
    res.json({
      success: true,
      ...review,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const errorId = logCaughtFailure('[OAuth Main transition] Review read failed:', error);
    res.status(500).json({ success: false, code: 'OAUTH_MAIN_TRANSITION_READ_FAILED', error: 'The OAuth Main transition review could not be loaded', errorId });
  } finally { client.release(); }
});

// POST /principals/:id/owner-control/oauth-transition — approve the OAuth Main transition with step-up (§3.3, E199, E200, E714).
router.post('/:id/owner-control/oauth-transition', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!checkStoredHumanOwnerSession(req, res)) return;
  if (typeof req.body?.reviewToken !== 'string' || !req.body.reviewToken.trim()
    || typeof req.body?.reason !== 'string' || !req.body.reason.trim() || req.body.reason.length > 2000
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    res.status(400).json({ success: false, code: 'OWNER_CONTROL_INPUT_REQUIRED',
      error: 'A connector ID, reviewToken and reason are required' }); return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loaded = await loadLockedOwnerAndConnector(client, req, res, true);
    if (!loaded) return;
    const { human, connector } = loaded;
    if (!(await principalService.hasAnyOauthOrigin(client, connector))) {
      await client.query('ROLLBACK');
      res.status(409).json({
        success: false,
        code: 'OAUTH_CONNECTOR_REQUIRED',
        error: 'Only an OAuth-provisioned Connector uses the OAuth Main transition',
        message: 'Only an OAuth-provisioned Connector uses the OAuth Main transition',
      });
      return;
    }
    const review = await principalService.buildOauthTransitionReview(client, human, connector, true);
    if (req.body.reviewToken.trim() !== review.reviewToken) {
      await client.query('ROLLBACK');
      await auditService.record({
        action: 'principal.oauth_main_transition',
        actor: auditActorFromRequest(req),
        outcome: 'denied',
        resourceType: 'principal',
        resourceId: connector.id,
        metadata: {
          accountPrincipalId: human.id,
          refusal: 'OAUTH_MAIN_TRANSITION_STALE',
          chain: await auditChainFor(pool, connector.id),
        },
      }).catch(() => undefined);
      res.status(409).json({
        success: false,
        code: 'OAUTH_MAIN_TRANSITION_STALE',
        error: 'The Connector credentials or Account role changed since you opened this review; reload the review and try again',
        message: 'The Connector credentials or Account role changed since you opened this review; reload the review and try again',
      });
      return;
    }
    const stepUp = await stepUpService.consume(client, {
      token: typeof req.body?.stepUpToken === 'string' ? req.body.stepUpToken : '',
      principalId: human.id,
      action: 'principal.oauth_main_transition',
      targetId: connector.id,
    });
    await client.query(
      'UPDATE principals SET owner_control_account_id = $2 WHERE id = $1',
      [connector.id, human.id],
    );
    await client.query(
      `UPDATE oauth_main_transitions
          SET withdrawn_at = clock_timestamp(),
              withdrawn_reason = 'superseded by new OAuth Main transition'
        WHERE connector_principal_id = $1
          AND withdrawn_at IS NULL`,
      [connector.id],
    );
    const insertedRes = await client.query(
      `INSERT INTO oauth_main_transitions (
         connector_principal_id,
         account_principal_id,
         client_id,
         consent_snapshot,
         credential_ids_at_approval,
         narrowed_scopes,
         approved_by,
         step_up_token_id
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8)
       RETURNING *`,
      [
        connector.id,
        human.id,
        review.clientId,
        JSON.stringify(review.consentSnapshot),
        JSON.stringify(review.credentialIdsAtApproval),
        JSON.stringify(review.narrowedScopes),
        human.id,
        stepUp.tokenId,
      ],
    );
    const inserted = insertedRes.rows[0];
    // Review 4.1 / E717: the transition appoints a Main, so the Connector's
    // existing non-mcp keys are seeded to their stored list in this same
    // transaction, by the helper every appointment door uses (OAuth-issued
    // tokens are governed by the receipt and are not seeded). The review the
    // owner approved already showed each key after this seed.
    const seeded = await authorityEditExecutor.seedMainConnectorCredentials(client, connector.id, {
      seed: 'E717', actor: auditActorFromRequest(req),
    });
    await auditService.record({
      action: 'principal.oauth_main_transition',
      actor: auditActorFromRequest(req),
      resourceType: 'principal',
      resourceId: connector.id,
      metadata: {
        transitionId: String(inserted.id),
        accountPrincipalId: human.id,
        connectorPrincipalId: connector.id,
        clientId: review.clientId,
        consentSnapshot: review.consentSnapshot,
        credentialIdsAtApproval: review.credentialIdsAtApproval,
        narrowedScopes: review.narrowedScopes,
        resultingScopes: review.resultingScopes,
        reason: req.body.reason.trim(),
        stepUpTokenId: stepUp.tokenId,
        stepUpMethod: stepUp.method,
        seededCredentialIds: seeded.filter((entry) => entry.updated).map((entry) => entry.credentialId),
        chain: await auditChainFor(client, connector.id),
      },
    }, client);
    await client.query('COMMIT');
    principalService.clearCacheForTests();
    res.json({
      success: true,
      connectorId: connector.id,
      ownerControlAccountId: human.id,
      seededCredentials: seeded,
      transition: {
        id: String(inserted.id),
        connectorPrincipalId: String(inserted.connector_principal_id),
        accountPrincipalId: String(inserted.account_principal_id),
        clientId: String(inserted.client_id),
        consentSnapshot: review.consentSnapshot,
        credentialIdsAtApproval: review.credentialIdsAtApproval,
        narrowedScopes: review.narrowedScopes,
        approvedBy: String(inserted.approved_by),
        stepUpTokenId: String(inserted.step_up_token_id),
        approvedAt: new Date(inserted.approved_at).toISOString(),
        withdrawnAt: null,
        withdrawnReason: null,
      },
      review,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof StepUpError) {
      await auditService.record({
        action: 'principal.oauth_main_transition',
        actor: auditActorFromRequest(req),
        outcome: 'denied',
        resourceType: 'principal',
        resourceId: req.params.id,
        metadata: {
          accountPrincipalId: req.principal!.id,
          refusal: error.code,
          chain: await auditChainFor(pool, req.params.id),
        },
      }).catch(() => undefined);
      res.status(error.status).json({
        success: false,
        error: 'Forbidden',
        code: error.code,
        message: error.message,
        ...stepUpChallengeBody(error),
      });
      return;
    }
    const errorId = logCaughtFailure('[OAuth Main transition] Approval failed:', error);
    res.status(500).json({ success: false, code: 'OAUTH_MAIN_TRANSITION_FAILED', error: 'The OAuth Main transition could not be completed', errorId });
  } finally { client.release(); }
});

// GET /principals — list configured principals. Hidden compatibility rows are
// available only to callers with management authority. `limit` (1-200),
// `offset` or `cursor` read one page (see below).
router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const includeHidden = req.query.includeHidden === 'true' || req.query.includeHidden === '1';
    if (includeHidden && !requireManageAuthority(req, res)) return;
    // AZ-A12 clause 3(h): Group principals are not people and are not listed
    // as principals unless the caller asks for kind=group. includeHidden never
    // adds them.
    const requestedKind = req.query.kind;
    let kind: PrincipalKind | undefined;
    if (requestedKind !== undefined) {
      if (typeof requestedKind !== 'string' || !(PRINCIPAL_KINDS as readonly string[]).includes(requestedKind)) {
        sendApiError(res, 400, 'INVALID_PRINCIPAL_KIND', `kind must be one of: ${PRINCIPAL_KINDS.join(', ')}`);
        return;
      }
      kind = requestedKind as PrincipalKind;
    }
    // Card 419b1909 (subtask 2085330): `limit`, `offset` and `cursor` are
    // additive. Without them the answer is the legacy unbounded list; with
    // any, it is ONE page in the `GET /grants` envelope, read under the same
    // visibility filter as the list (paging runs after it, in SQL).
    const paging = parsePrincipalPageQuery(req.query as Record<string, unknown>);
    if (!paging.ok) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', paging.refusal.message, undefined, { field: paging.refusal.field });
      return;
    }
    if (paging.page) {
      const paged = await principalService.pagePrincipals(includeHidden, kind, paging.page);
      res.json({ success: true, principals: paged.principals.map(toApiPrincipal), pagination: paged.pagination });
      return;
    }
    const principals = await principalService.listPrincipals(includeHidden, kind);
    res.json({ success: true, principals: principals.map(toApiPrincipal) });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] Error listing principals:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'PRINCIPALS_READ_FAILED', message: 'Failed to list principals', errorId });
  }
});

// GET /principals/roles — THE ROLE CATALOGUE (card a2d1e317): one entry per
// assignable role, its purpose, the kinds it is meant for, and its scope
// ceiling as derived from `scopesForRole`. Read-only and identical for every
// caller, so it rides the `/principals` family GET ceiling (`principals:read`)
// with no handler gate of its own; it names no principal and no object.
router.get('/roles', (_req: AuthRequest, res: Response): void => {
  res.json({ success: true, roles: roleCatalogue() });
});

// GET /principals/me — the caller's resolved principal. Legacy identities that
// have no principal row (unknown-handle JWTs, pre-migration DB) get a 404, not
// an error: absence is a valid, expected state until CB-8 flips
// RELAYHALL_AUTH_REQUIRE_PRINCIPAL.
router.get('/me', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }

  // Card `d0f030a9`. WHICH SETTINGS NAVIGATION ENTRIES THIS SESSION MAY SEE,
  // decided by the Access-surface arm itself (`armDecision`) and not by any
  // rule the frontend keeps. It rides on this route rather than on one of its
  // own for the same reason `delegableScopes` does: the shell already reads
  // `/principals/me` on mount, and a second definition of an authorization
  // predicate is the thing being avoided.
  //
  // A FAILURE HERE MUST NOT 500 THIS ROUTE. `/principals/me` is what the whole
  // authenticated app boots on, and an unreachable catalogue must degrade to a
  // signed-in board, not to a login loop. `null` is the documented "the board
  // did not answer" shape — the shell then falls back to the pre-SETGOV
  // root gate, which is strictly NARROWER than the arm on every entry, so the
  // degraded direction is the closed one.
  let settingsSurfaces: Awaited<ReturnType<typeof accessSurfaceService.settingsSurfaces>> | null = null;
  // The correlation id of a degraded answer. `logCaughtFailure` mints one and
  // the request path may not DISCARD it (review `3db17273` r3 B2/B3): a
  // degraded field with no id is a support ticket nobody can trace. It rides
  // in the envelope beside the `null` it explains, and is `null` whenever the
  // menu resolved — so its presence IS the statement that this answer is
  // degraded, rather than a comment claiming it might be.
  let settingsSurfacesErrorId: string | null = null;
  if (req.authMethod !== 'gateway_obo') {
    try {
      settingsSurfaces = await accessSurfaceService.settingsSurfaces({
        principalId: req.principal.id,
        authMethod: req.authMethod,
        // The ROUTE STAGE's own decision, asked of the same service the stage
        // asks — never re-derived from `scopes.includes('root')` here.
        rootAuthorized: authorizationService.authorizeRoute(actorFromRequest(req), ROOT_SCOPE).allowed,
      });
    } catch (e) {
      settingsSurfacesErrorId = logCaughtFailure('[Principals API] settings-surface menu not resolved:', e);
    }
  }

  const sessionDelegable = delegableScopes(req.scopes);
  const authority = req.credentialAuthority
    ? req.credentialAuthority
    : {
        source: (isLoginSessionKind(req.authMethod) || req.principal.kind === 'human' ? 'account-role' : 'credential') as 'account-role' | 'credential',
        accountPrincipalId: req.principal.kind === 'human' ? req.principal.id : (req.principal.parentPrincipalId ?? null),
        accountRole: req.principal.role ?? null,
        narrowedScopes: [] as string[],
        storedScopes: Array.isArray(req.scopes) && !isLoginSessionKind(req.authMethod) ? [...req.scopes] : [],
        ownerControl: req.principal.kind === 'human',
        oauthMainTransition: false,
        mintCeiling: sessionDelegable.filter((s) => !s.endsWith(':admin') && !AGENT_EXCLUDED_SCOPES.has(s)),
      };

  res.json({
    settingsSurfaces,
    settingsSurfacesErrorId,
    success: true,
    principal: toApiPrincipal(req.principal),
    scopes: req.scopes ?? null,
    authority,
    // Card 6e25ae48. `scopes` is what this caller may REACH; this is what it
    // may hand to a bearer credential, and for an administrator the two differ
    // by the whole flow: `root` is reachable and never delegable. Answered by
    // the server so the connection surfaces do not have to mirror the scope
    // catalogue to work it out.
    //
    // It reads the AUTHENTICATION KIND and not only the scope set (round-1
    // finding B3, verdict `7cce6577`): this route answers bearer callers too,
    // and neither issuance surface will take one that does not hold `root`. A
    // field naming what a caller may delegate must be empty when the answer is
    // nothing — see `utils/identityScopes.delegableScopesForCaller`.
    delegableScopes: req.authMethod === 'gateway_obo' ? [] : delegableScopesForCaller(req.authMethod, req.scopes),
    // E1191 (R-10): "does this session administer plugins?", answered with the
    // SAME predicate `GET /plugin-admin` applies (`pluginAdministratorStanding`),
    // so the dashboard no longer has to ask that route on every load and log a
    // red 403 for every member. It grants nothing: every /plugin-admin route
    // still decides for itself. A board without this field leaves the
    // dashboard on its old probe.
    pluginAdministrator: pluginAdministratorStanding(req).ok,
  });
});

// GET /principals/me/lenses — THE LENS CONTRACT (RH-LENSES-d, card 4e159741;
// design v7.1 `96f0bd3d` §8.3). Which dashboard sections this caller is
// OFFERED: `member` always, `admin` for a root LOGIN SESSION. Ceiling
// `authenticated` (its scopeMap rule sits above the /principals family), and
// self-only by construction: there is no identifier in the path.
//
// A LENS GRANTS NOTHING (I-L2). It is recomputed here on every request from
// two facts the request already carries - the server-derived authentication
// kind and the route stage's own answer to "would this request pass a root
// ceiling?" - and it is read by no other route: every section it leads to
// keeps its own ceiling. Nothing is stored, cached or written to a token, and
// the read is not audited (the effective-access class of read).
//
// LENSES-c c1-B (card b5c83682; design delta C.8): the MANAGER arm. The
// Groups in which this principal holds a LIVE owner or manager row (the shared
// fragment, read per request) are handed to the derivation, which emits the
// arm - `manager` in `lenses` and `manager.stewardedGroups`, owners first -
// only when there is at least one. With none, the payload carries no `manager`
// key at all (A-L53). The arm confers nothing either (I-L2, control R-8-c).
router.get('/me/lenses', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  try {
    // The ROUTE STAGE's own decision, asked of the same service the stage asks,
    // exactly as GET /principals/me asks it for the Settings menu.
    const rootAuthorized = authorizationService.authorizeRoute(actorFromRequest(req), ROOT_SCOPE).allowed;
    const stewardedGroups = await groupStewardService.stewardedGroupsFor(req.principal.id);
    res.json(lensesFor({ authMethod: req.authMethod, rootAuthorized, stewardedGroups }));
  } catch (e) {
    const errorId = logCaughtFailure('[Principals API] lenses unavailable', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'The lenses could not be read', undefined, { errorId });
  }
});

// GET /principals/me/effective-access — the SELF preview (AZ-S2, design
// 4d961e37 §9.2/§9.5): the caller's own object-authority sources —
// direct grants, group grants, and published profile rules reached
// directly or through group assignment. Agent-plane by the /principals/me
// principals:read rule; the cross-principal what-if lives on
// /access-profiles/what-if (owner plane).
/**
 * POST /principals/me/brief — the SESSION ALTITUDE of the Brief family
 * (vocabulary `b94dd86e` §3; strategy `4e40f06f` §2.10; RH-P3.C4 subtask [2]).
 *
 * Returns the complete working context for the identity this credential acts
 * as — personality inlined, the bound Task's attached Reports, the granted
 * skill index and the board-workflow doctrine — assembled server-side as ONE
 * payload.
 *
 * IT IS ALSO THE ONE PLACE THE BOOTSTRAP RECORD IS WRITTEN. The MCP bootstrap
 * verb composes this route rather than reimplementing it, so "has bootstrapped"
 * means exactly one thing on both surfaces: this identity was handed its
 * working context. Recording it anywhere else would let the two drift, and a
 * gate whose precondition can be satisfied two ways is a gate with two
 * definitions.
 *
 * The record is written AFTER the compile succeeds. A Brief that failed closed
 * was never delivered, and marking a credential bootstrapped on a payload it
 * did not receive would turn the control into a formality.
 */
router.post('/me/brief', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal || !req.credentialId) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  const parsed = parseBriefInlineOptions(req.body);
  if (!parsed.ok) {
    res.status(400).json({ success: false, code: parsed.code, error: parsed.error });
    return;
  }
  try {
    const found = await principalService.getCredentialWithPrincipal(req.credentialId);
    if (!found) {
      res.status(404).json({ error: 'Not Found', message: 'No credential resolved for this identity' });
      return;
    }
    const brief = await compileSessionBrief(
      {
        principal: req.principal,
        credential: {
          id: req.credentialId,
          scopes: Array.isArray(req.scopes) ? req.scopes : [],
          transport: String(found.credential.transport ?? 'any'),
          expiresAt: found.credential.expiresAt ? String(found.credential.expiresAt) : null,
          ...(req.credentialAuthority
            ? {
                scopeSource: req.credentialAuthority.source,
                narrowedScopes: req.credentialAuthority.narrowedScopes,
                storedScopes: req.credentialAuthority.storedScopes,
                accountRole: req.credentialAuthority.accountRole,
              }
            : {}),
        },
      },
      {
        actor: req.authorizationActor ?? actorFromRequest(req),
        inlineReports: parsed.inlineReports,
        tokenBudget: parsed.tokenBudget,
      },
    );
    const record = await recordBootstrap(req.credentialId);
    let telemetrySession: {
      connectorId: string;
      sourceProduct: string;
      sessionRef: string;
      bindingToken: string;
      bootstrappedAt: string;
      expiresAt: string;
    } | undefined;
    try {
      if (telemetryPepperConfigured()) {
        const derived = await telemetryPrincipalService.derive({
          actingPrincipalId: req.principal.id,
          delegationLinks: req.delegationLinks,
        });
        if (derived.ok) {
          const organizationId = await sessionChannelLinkService.resolveActiveOrganizationAnchor(
            derived.binding.accountId,
            derived.binding.connectorId,
          );
          if (organizationId) {
            const bootstrappedAtDate = new Date(record.bootstrappedAt);
            const expiresAtDate = new Date(record.expiresAt);
            const seed = mcpSessionSeed(req.credentialId, { bootstrappedAt: bootstrappedAtDate });
            const sessionRef = telemetrySessionReference(MCP_SESSION_SOURCE_PRODUCT, { conversation_id: seed });
            const bindingToken = sessionRef
              ? signBootstrapBindingToken({
                  accountId: derived.binding.accountId,
                  organizationId,
                  connectorId: derived.binding.connectorId,
                  mcpSessionRef: sessionRef,
                  bootstrappedAtMs: bootstrappedAtDate.getTime(),
                  expiresAtMs: expiresAtDate.getTime(),
                })
              : null;
            if (sessionRef && bindingToken) {
              telemetrySession = {
                connectorId: derived.binding.connectorId,
                sourceProduct: MCP_SESSION_SOURCE_PRODUCT,
                sessionRef,
                bindingToken,
                bootstrappedAt: record.bootstrappedAt,
                expiresAt: record.expiresAt,
              };
            }
          }
        }
      }
    } catch {
      telemetrySession = undefined;
    }
    res.json({
      success: true,
      brief,
      principalId: req.principal.id,
      credentialId: req.credentialId,
      bootstrappedUntil: record.expiresAt,
      tokenEstimate: Math.ceil(brief.length / 4),
      ...(telemetrySession ? { telemetrySession } : {}),
    });
  } catch (err) {
    if (err instanceof ReportReferenceLookupError) {
      // The same fail-closed contract the task altitude carries: a Brief
      // silently missing references the caller is entitled to is not a
      // success, and a credential is not marked bootstrapped on one.
      const errorId = logCaughtFailure('[Principals API] Referenced-report lookup failed while compiling a session brief:', err);
      res.status(503).json({
        success: false,
        errorId,
        error: 'The Brief could not establish this identity\'s attached reports',
        code: 'REPORT_REFERENCE_LOOKUP_FAILED',
        message: 'The Brief could not establish this identity\'s attached reports; refusing to compile without them',
      });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] session brief failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'SESSION_BRIEF_FAILED', message: 'Failed to compile the session brief', errorId });
  }
});

router.get('/me/effective-access', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  try {
    const { authorityPreviewService, previewOptions } = await import('../services/AuthorityPreviewService');
    const access = await authorityPreviewService.self(req, previewOptions(req.query));
    res.json({ success: true, access });
  } catch (e) {
    // AuthorityPreviewError is a RequestFaultError: developer-authored refusals.
    if (e instanceof RequestFaultError) {
      res.status(e.status).json({ error: e.code, code: e.code, message: e.message });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] effective-access failed:', e);
    res.status(503).json({ error: 'Service Unavailable', code: 'EFFECTIVE_ACCESS_FAILED', message: 'Failed to compute effective access', errorId });
  }
});


// ── RH-LENSES-b (card 4287af8a) · THE HOME GROUP ────────────────────────────
//
// Design 96f0bd3d s7.2. The stored row is a POINTER; `homeGroup(a)` is DERIVED
// at read (derivation D-L2) and resolves only while the Group is `featured`,
// the Account is a member of it, and the Account is `active`. There is no
// cleanup trigger, so an unresolving pointer SURVIVES and starts resolving
// again the moment the condition that broke it is restored - with no re-write.
//
// These routes are registered ABOVE the `/principals/:id` family below so the
// literal `me` segment never resolves as a principal id.

function sendHomeGroupError(res: Response, e: unknown): boolean {
  if (e instanceof HomeGroupError) {
    sendApiError(res, e.status, e.code, e.message, undefined, e.field ? { field: e.field } : undefined);
    return true;
  }
  return false;
}

/** GET /principals/me/home-group - the RESOLVED value, the raw pointer, and
 *  why it does not resolve when it does not (`authenticated`). */
router.get('/me/home-group', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  try {
    res.json({ success: true, homeGroup: await homeGroupService.view(req.principal.id) });
  } catch (e) {
    if (sendHomeGroupError(res, e)) return;
    const errorId = logCaughtFailure('[Principals API] read home group failed:', e);
    sendApiError(res, 500, 'HOME_GROUP_READ_FAILED', 'Failed to read the home group', undefined, { errorId });
  }
});

/** PUT /principals/me/home-group - the person chooses among their featured
 *  groups (owner decision 3). Writes `source='self'`; confers nothing. */
router.put('/me/home-group', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== 'groupId') {
        sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field '${key}' - accepted fields are: groupId`);
        return;
      }
    }
    const homeGroup = await homeGroupService.set(
      req.principal.id, body.groupId, 'self', auditActorFromRequest(req));
    res.json({ success: true, homeGroup });
  } catch (e) {
    if (sendHomeGroupError(res, e)) return;
    const errorId = logCaughtFailure('[Principals API] set home group failed:', e);
    sendApiError(res, 500, 'HOME_GROUP_SET_FAILED', 'Failed to set the home group', undefined, { errorId });
  }
});

/** DELETE /principals/me/home-group - clears the pointer. Clearing an absent
 *  pointer is a no-op, not a 404: the caller's stated end state is reached. */
router.delete('/me/home-group', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  try {
    const homeGroup = await homeGroupService.clear(req.principal.id, auditActorFromRequest(req));
    res.json({ success: true, homeGroup });
  } catch (e) {
    if (sendHomeGroupError(res, e)) return;
    const errorId = logCaughtFailure('[Principals API] clear home group failed:', e);
    sendApiError(res, 500, 'HOME_GROUP_CLEAR_FAILED', 'Failed to clear the home group', undefined, { errorId });
  }
});

/**
 * PUT /principals/{id}/home-group - an administrator sets it FOR an Account
 * (owner decision 3). Writes `source='admin'`.
 *
 * CEILING: `principals:admin` from the `/principals` family rule, NARROWED here
 * to a ROOT LOGIN SESSION. Both resolved root and the login-session kind
 * are enforced below. The design writes this route's ceiling as
 * "principals:admin + root session (rule 4)"; the rule-4 arm is parked post-v1
 * (owner ruling 60307311 s1.4), but the session-versus-bearer classification is
 * not parked - it LANDED at `utils/administratorSession.ts` and is IMPORTED
 * here, never re-implemented (obligation B-L19's direction of reuse). Requiring
 * a login session can only narrow this surface, never widen it, and a bearer
 * credential setting another person's home group is exactly the machine act
 * AZ-18 refuses.
 */
router.put('/:id/home-group', async (req: AuthRequest, res: Response): Promise<void> => {
  if (await refuseGroupPrincipal(req, res, 'PUT /principals/:id/home-group')) return;
  const session = classifyLoginSession(req.authMethod, "Setting another Account's home group");
  if (!session.ok) {
    sendApiError(res, session.status, session.code, session.message);
    return;
  }
  if (!req.scopes?.includes('root')) {
    sendApiError(res, 403, 'ROOT_SESSION_REQUIRED', "Setting another Account's home group requires a root login session");
    return;
  }
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== 'groupId') {
        sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field '${key}' - accepted fields are: groupId`);
        return;
      }
    }
    const homeGroup = await homeGroupService.set(
      req.params.id, body.groupId, 'admin', auditActorFromRequest(req));
    res.json({ success: true, homeGroup });
  } catch (e) {
    if (sendHomeGroupError(res, e)) return;
    const errorId = logCaughtFailure('[Principals API] set home group (admin) failed:', e);
    sendApiError(res, 500, 'HOME_GROUP_SET_FAILED', 'Failed to set the home group', undefined, { errorId });
  }
});
// GET /principals/me/directory-group-references — the caller's OWN carriage
// (RH-LENSES-a, card 74e02a05; design 07764243 §5.3, owner record 99d6b0ad
// §4's "Directory groups (N)" on a person's profile).
//
// Concealment is STRUCTURAL, exactly as it is for `/me/connectors` below:
// the route takes no id, so there is nothing to guess, and the query is
// anchored on the caller's own principal. Members never learn other
// people's group lists, which is the second half of owner decision 5.
//
// It confers nothing and discloses nothing new about authority: a carriage
// row is an observation the Identity provider made about this very person,
// and whether it reaches a Group is already visible to them in their own
// group memberships.
router.get('/me/directory-group-references', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  try {
    const references = await directoryCarriageService.listOwnCarriage(req.principal.id);
    res.json({ success: true, references });
  } catch (e) {
    const errorId = logCaughtFailure('[Principals API] own directory group references failed:', e);
    res.status(500).json({
      error: 'Internal Server Error',
      code: 'DIRECTORY_GROUP_REFERENCES_FAILED',
      message: 'Failed to read your directory group references',
      errorId,
    });
  }
});

// GET /principals/me/connectors — the caller's OWN Connector chain (card
// 653be44f; owner design record 99d6b0ad §3.1; AUTHZ 4d961e37 §9.2).
//
// The read model behind "My connections" and the day-one flow's empty state:
// every Connector this Account created, its credentials (never a secret), and
// the Agents minted beneath each. It adds NO authority — the rows are the same
// ones `GET /principals` and the AZ-S4 own-subtree credential listing already
// disclose to a `principals:read` caller; this route only narrows them to the
// caller's own subtree and joins the paired registry row.
//
// Concealment is STRUCTURAL: the route takes no id, so there is nothing to
// guess, and the query is anchored on `parent_principal_id = <the caller>`.
// Another Account's Connectors, Agents and Warrants are unreachable here by
// construction rather than by a check that could be forgotten.
//
// The re-showable instructions ride along (owner record §3.1: "endpoints and
// instructions re-shown any time (not secret)"). They are composed by the SAME
// renderer that builds the one-time onboarding pack (§7.4), with the credential
// replaced by a named placeholder — so the instructions a person re-reads can
// never drift from the ones the pack handed them, and the secret is not in the
// response.
router.get('/me/connectors', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.principal) {
    res.status(404).json({ error: 'Not Found', message: 'No principal resolved for this identity' });
    return;
  }
  try {
    const connectors = await ownConnectorsService.listForAccount(req.principal.id);
    const endpoint = boardEndpointFor(req);
    const instructionPack = composeOnboardingPack({
      endpoint,
      credential: {
        credentialId: '',
        keyId: '',
        secretOnce: CREDENTIAL_PLACEHOLDER,
        expiresAt: null,
        transport: 'any',
      },
      scopes: [],
      rules: [],
    });
    res.json({
      success: true,
      connectors,
      // The editor's transport menu needs the server's session decision. A
      // principal role alone cannot distinguish a login from a bearer caller.
      mayLoosenCredentialTransport: Boolean(req.scopes?.includes('root')) || administratorSessionOf({
        authMethod: req.authMethod,
        handle: req.userId,
        principalRole: req.principal.role ?? null,
        sessionRole: req.sessionRole ?? null,
      }, resolveActorRole, AUTHORITY_EDIT_ACT).ok,
      instructions: {
        boardEndpoint: instructionPack.boardEndpoint,
        bootstrapLine: instructionPack.bootstrapLine,
        // Card 94e8bb0b: credential-free by construction, so re-shown verbatim.
        bootstrapPrompt: instructionPack.bootstrapPrompt,
        configurationGuidance: instructionPack.configurationGuidance,
        mcpConfig: instructionPack.mcpConfig,
        cliEnv: instructionPack.cliEnv,
        previewPath: instructionPack.previewPath,
        credentialPlaceholder: CREDENTIAL_PLACEHOLDER,
      },
    });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] own-connector listing failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'OWN_CONNECTORS_READ_FAILED', message: 'Failed to list your connectors', errorId });
  }
});

// GET /principals/remediation-queue — the §10 Access-manager remediation
// queue (AZ-S4, design 4d961e37 §10, review M9; owner plane — root by the
// scope map): every legacy_identity row (frozen out of the new machinery,
// evaluated under the Phase-2 arms until the owner-executed Phase-5
// transition) and every parentless service Account still carrying the
// 'LEGACY - pending owner review' purpose backfill, with live-credential
// counts so the owner can sequence the replacement work.
/**
 * PATCH /principals/me/connectors/:id -- set or change own_expression.objects on
 * the caller's own active, direct non-Main Connector (D1 Option A2, card 33329326, E945).
 */
router.patch('/me/connectors/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isStoredLoginSessionKind(req.authMethod) || !req.sessionId || !req.principal
    || req.principal.kind !== 'human' || req.principal.parentPrincipalId) {
    refuseHumanAct(req, res, 'CN1', {
      status: 403,
      code: 'OWNER_SESSION_REQUIRED',
      error: 'A current stored login session of the owning human Account is required to edit Connector object access',
    });
    return;
  }
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'connector id must be a full UUID');
    return;
  }
  const connectorId = req.params.id.toLowerCase();
  const humanPrincipalId = req.principal.id;
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    sendApiError(res, 422, 'INVALID_OBJECT_CAP', 'Request body must be a JSON object with objects');
    return;
  }
  const unknownFields = Object.keys(req.body).filter((k) => !['objects', 'reason', 'stepUpToken'].includes(k));
  if (unknownFields.length > 0 || !('objects' in req.body)) {
    sendApiError(res, 422, 'INVALID_OBJECT_CAP',
      unknownFields.length > 0
        ? `Unknown field(s): ${unknownFields.join(', ')}`
        : 'objects is required');
    return;
  }
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  const stepUpToken = typeof req.body.stepUpToken === 'string' ? req.body.stepUpToken : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const session = await client.query(
      `SELECT id FROM auth_sessions WHERE id = $1 AND principal_id = $2
        AND revoked_at IS NULL AND expires_at > clock_timestamp()
        AND last_seen_at > clock_timestamp() - ($3::double precision * interval '1 millisecond')`,
      [req.sessionId, humanPrincipalId, sessionIdleMs()],
    );
    if (session.rows.length !== 1) {
      await client.query('ROLLBACK');
      res.status(403).json({ success: false, code: 'OWNER_SESSION_REQUIRED', error: 'A current owner session is required' });
      return;
    }
    const { human, connector } = await ownConnectorsService.loadLockedOwnerAndConnectorForObjectCap(
      client,
      humanPrincipalId,
      connectorId,
    );
    const result = await ownConnectorsService.updateConnectorObjectCapWithin(client, {
      human,
      connector,
      rawObjects: req.body.objects,
      reason,
      stepUp: { kind: 'token', token: stepUpToken },
      actor: auditActorFromRequest(req),
    });
    await client.query('COMMIT');
    principalService.invalidatePrincipals([result.connectorId]);
    res.json({ success: true, ...result });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof StepUpError) {
      await auditService.record({
        action: 'connector.object_cap.edit',
        actor: auditActorFromRequest(req),
        outcome: 'denied',
        resourceType: 'principal',
        resourceId: connectorId,
        metadata: { accountPrincipalId: humanPrincipalId, refusal: error.code, chain: await auditChainFor(pool, connectorId) },
      }).catch(() => undefined);
      res.status(error.status).json({
        success: false,
        error: 'Forbidden',
        code: error.code,
        message: error.message,
        ...stepUpChallengeBody(error),
      });
      return;
    }
    if (error instanceof ConnectorObjectCapError) {
      await auditService.record({
        action: 'connector.object_cap.edit',
        actor: auditActorFromRequest(req),
        outcome: 'denied',
        resourceType: 'principal',
        resourceId: connectorId,
        metadata: { accountPrincipalId: humanPrincipalId, refusal: error.code, chain: await auditChainFor(pool, connectorId) },
      }).catch(() => undefined);
      res.status(error.status).json({
        success: false,
        error: error.status === 403 ? 'Forbidden' : error.status === 409 ? 'Conflict' : 'Unprocessable Entity',
        code: error.code,
        message: error.message,
        ...(error.field ? { field: error.field } : {}),
      });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] connector object cap update failed:', error);
    res.status(500).json({
      success: false,
      code: 'CONNECTOR_OBJECT_CAP_FAILED',
      error: 'The Connector object access update could not be completed',
      errorId,
    });
  } finally {
    client.release();
  }
});

/**
 * POST /principals/me/connectors/:id/credentials — mint a new credential on
 * one of the caller's own active, direct Connectors (login session only).
 */
/**
 * PATCH /principals/me/connectors/:id/device -- set or clear advisory deviceName
 * or shareOsHostname toggle on the caller's own active, direct Connector (4.4).
 */
router.patch('/me/connectors/:id/device', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isStoredLoginSessionKind(req.authMethod) || !req.sessionId || !req.principal
    || req.principal.kind !== 'human' || req.principal.parentPrincipalId) {
    refuseHumanAct(req, res, 'CN1', {
      status: 403,
      code: 'OWNER_SESSION_REQUIRED',
      error: 'A current stored login session of the owning human Account is required to update Connector device settings',
    });
    return;
  }
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'connector id must be a full UUID');
    return;
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    sendApiError(res, 422, 'INVALID_DEVICE_NAME', 'Request body must be a JSON object');
    return;
  }
  const bodyObj = req.body as Record<string, unknown>;
  const unknownFields = Object.keys(bodyObj).filter((k) => !['deviceName', 'shareOsHostname'].includes(k));
  if (unknownFields.length > 0 || (!('deviceName' in bodyObj) && !('shareOsHostname' in bodyObj))) {
    sendApiError(
      res,
      422,
      'INVALID_DEVICE_NAME',
      unknownFields.length > 0
        ? `Unknown field(s): ${unknownFields.join(', ')}`
        : 'Provide deviceName or shareOsHostname',
    );
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await ownConnectorsService.updateDeviceSettings(client, {
      connectorId: req.params.id,
      accountPrincipalId: req.principal.id,
      deviceName: bodyObj.deviceName,
      shareOsHostname: bodyObj.shareOsHostname,
      actor: auditActorFromRequest(req),
    });
    await client.query('COMMIT');
    res.json({ success: true, ...updated });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (err instanceof ConnectorObjectCapError) {
      sendApiError(res, err.status, err.code, err.message, undefined, err.field ? { field: err.field } : undefined);
      return;
    }
    const errorId = logCaughtFailure('[Principals API] connector device update failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'CONNECTOR_DEVICE_UPDATE_FAILED', message: 'Failed to update Connector device settings', errorId });
  } finally {
    client.release();
  }
});

/**
 * PATCH /principals/me/connectors/:id/alerts -- mute or unmute stale-telemetry
 * alerts (`principals.stale_alert_muted`) on the caller's own active, direct
 * Connector (card 125fbef7, F6 Alerts Q2).
 */
router.patch('/me/connectors/:id/alerts', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isStoredLoginSessionKind(req.authMethod) || !req.sessionId || !req.principal
    || req.principal.kind !== 'human' || req.principal.parentPrincipalId) {
    refuseHumanAct(req, res, 'CN1', {
      status: 403,
      code: 'OWNER_SESSION_REQUIRED',
      error: 'A current stored login session of the owning human Account is required to update Connector alert settings',
    });
    return;
  }
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'connector id must be a full UUID');
    return;
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    sendApiError(res, 422, 'INVALID_ALERT_SETTINGS', 'Request body must be a JSON object');
    return;
  }
  const bodyObj = req.body as Record<string, unknown>;
  const unknownFields = Object.keys(bodyObj).filter((k) => k !== 'staleAlertMuted');
  if (unknownFields.length > 0 || !('staleAlertMuted' in bodyObj)) {
    sendApiError(
      res,
      422,
      'INVALID_ALERT_SETTINGS',
      unknownFields.length > 0
        ? `Unknown field(s): ${unknownFields.join(', ')}`
        : 'staleAlertMuted is required',
    );
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await ownConnectorsService.updateAlertSettings(client, {
      connectorId: req.params.id,
      accountPrincipalId: req.principal.id,
      staleAlertMuted: bodyObj.staleAlertMuted,
      actor: auditActorFromRequest(req),
    });
    await client.query('COMMIT');
    res.json({ success: true, ...updated });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (err instanceof ConnectorObjectCapError) {
      sendApiError(res, err.status, err.code, err.message, undefined, err.field ? { field: err.field } : undefined);
      return;
    }
    const errorId = logCaughtFailure('[Principals API] connector alert update failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'CONNECTOR_ALERT_UPDATE_FAILED', message: 'Failed to update Connector alert settings', errorId });
  } finally {
    client.release();
  }
});

router.post('/me/connectors/:id/credentials', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isLoginSessionKind(req.authMethod) || !req.principal
    || req.principal.kind !== 'human' || Boolean(req.principal.parentPrincipalId)) {
    await auditService.record({
      action: 'credential.mint',
      actor: auditActorFromRequest(req),
      outcome: 'denied',
      resourceType: 'principal',
      resourceId: PRINCIPAL_ID_PATTERN.test(req.params.id) ? req.params.id.toLowerCase() : null,
      metadata: { refusal: 'SESSION_ONLY' },
    }).catch(() => undefined);
    sendApiError(res, 403, 'SESSION_ONLY', 'Creating a Connector credential requires a login session of the owning Account');
    return;
  }
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'connector id must be a full UUID');
    return;
  }
  const connectorId = req.params.id.toLowerCase();
  const humanPrincipalId = req.principal.id;
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    sendApiError(res, 400, 'INVALID_ISSUE_REQUEST', 'Request body must be a JSON object');
    return;
  }
  const unknownFields = Object.keys(req.body).filter((k) => !['label', 'scopes', 'transport', 'expiresAt'].includes(k));
  if (unknownFields.length > 0) {
    sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field(s): ${unknownFields.join(', ')}`);
    return;
  }

  try {
    const targetRes = await pool.query(
      `SELECT p.id::text AS id, p.kind, p.status, p.parent_principal_id::text AS parent_principal_id,
              p.bound_task_id::text AS bound_task_id, p.legacy_identity, p.source_tag,
              p.handle, p.display_name
         FROM principals p
        WHERE p.id = $1::uuid
          AND p.parent_principal_id = $2::uuid
          AND p.kind = 'service'
          AND p.bound_task_id IS NULL
        LIMIT 1`,
      [connectorId, humanPrincipalId],
    );
    const target = targetRes.rows[0];
    if (!target) {
      res.status(404).json({ error: 'Not Found', code: 'CONNECTOR_NOT_FOUND', message: 'Connector not found' });
      return;
    }
    const svcRes = await pool.query(
      `SELECT id, kind FROM services WHERE principal_id = $1::uuid LIMIT 1`,
      [target.id],
    );
    const isRegistryConnector = svcRes.rows[0]?.kind === 'connector';
    const isOauthConnector = svcRes.rows.length === 0 && typeof target.source_tag === 'string' && target.source_tag.startsWith('oauth:');
    if (!isRegistryConnector && !isOauthConnector) {
      res.status(404).json({ error: 'Not Found', code: 'CONNECTOR_NOT_FOUND', message: 'Connector not found' });
      return;
    }

    const auditMintDenial = async (refusal: string, extra?: Record<string, unknown>): Promise<void> => {
      await auditService.record({
        action: 'credential.mint',
        actor: auditActorFromRequest(req),
        outcome: 'denied',
        resourceType: 'principal',
        resourceId: target.id,
        metadata: { refusal, ...(extra ?? {}), chain: await auditChainFor(pool, target.id) },
      }).catch(() => undefined);
    };

    if (target.status === 'terminated') {
      await auditMintDenial('PRINCIPAL_TERMINATED');
      sendApiError(res, 409, 'PRINCIPAL_TERMINATED', 'Credential issuance refuses terminated principals (A17.10)');
      return;
    }
    if (target.status !== 'active') {
      await auditMintDenial('PRINCIPAL_NOT_ACTIVE');
      sendApiError(res, 400, 'PRINCIPAL_NOT_ACTIVE', 'Cannot issue credentials for a disabled connector');
      return;
    }

    const rawScopes = req.body.scopes;
    if (!Array.isArray(rawScopes) || rawScopes.length === 0 || !rawScopes.every((s: unknown) => typeof s === 'string')) {
      await auditMintDenial('INVALID_SCOPES');
      sendApiError(res, 400, 'INVALID_SCOPES', 'scopes must be a non-empty array of scope strings');
      return;
    }
    if (rawScopes.includes(ROOT_SCOPE)) {
      await auditMintDenial('ROOT_NOT_MINTABLE', { scopes: rawScopes });
      sendApiError(res, 422, 'ROOT_NOT_MINTABLE', 'root is never delegable to a bearer credential (design 4d961e37 §5.2 rule 2 / AZ-18)');
      return;
    }
    const scopeCheck = validateRequestedScopes(rawScopes, { canManage: true, grantableScopes: null });
    if (!scopeCheck.ok) {
      await auditMintDenial('INVALID_SCOPES', { scopes: rawScopes });
      sendApiError(res, 400, 'INVALID_SCOPES', scopeCheck.error);
      return;
    }
    const sessionDelegable = new Set<string>(delegableScopesForCaller(req.authMethod, req.scopes));
    const exceeding = scopeCheck.scopes.filter((s) => !sessionDelegable.has(s));
    if (exceeding.length > 0) {
      await auditMintDenial('ISSUE_EXCEEDS_SESSION', { scopes: scopeCheck.scopes, exceeding });
      sendApiError(
        res,
        403,
        'ISSUE_EXCEEDS_SESSION',
        `requested credential scopes exceed the session's delegable set (§5.2 rule 1): ${exceeding.join(', ')}`,
      );
      return;
    }

    const transport = req.body.transport === undefined ? 'any' : req.body.transport;
    if (!['any', 'mcp', 'api'].includes(transport)) {
      await auditMintDenial('INVALID_TRANSPORT');
      sendApiError(res, 400, 'INVALID_TRANSPORT', "transport must be 'any', 'mcp' or 'api' (§7.5)");
      return;
    }

    let expiresAt: Date | null = null;
    if (req.body.expiresAt !== undefined && req.body.expiresAt !== null && req.body.expiresAt !== '') {
      if (typeof req.body.expiresAt !== 'string') {
        await auditMintDenial('INVALID_EXPIRY');
        sendApiError(res, 400, 'INVALID_EXPIRY', 'expiresAt must be an ISO timestamp');
        return;
      }
      const parsed = new Date(req.body.expiresAt);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        await auditMintDenial('INVALID_EXPIRY');
        sendApiError(res, 400, 'INVALID_EXPIRY', 'expiresAt must be a future ISO timestamp');
        return;
      }
      expiresAt = parsed;
    }

    if (req.body.label !== undefined && req.body.label !== null && typeof req.body.label !== 'string') {
      await auditMintDenial('INVALID_LABEL');
      sendApiError(res, 400, 'INVALID_LABEL', 'label must be a string or null');
      return;
    }
    const label = typeof req.body.label === 'string' && req.body.label.trim().length > 0
      ? req.body.label.trim().slice(0, 128)
      : null;

    const issued = await principalService.issueCredential({
      principalId: target.id,
      scopes: scopeCheck.scopes,
      label,
      expiresAt,
      transport,
      createdByPrincipalId: humanPrincipalId,
    }, auditActorFromRequest(req));

    // Deliberately never log issued.fullKey.
    console.log(`[Principals API] issued own-connector credential ${issued.keyId} for ${target.handle}`);
    res.status(201).json({
      success: true,
      credential: {
        id: issued.credentialId,
        keyId: issued.keyId,
        label,
        scopes: scopeCheck.scopes,
        transport,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        state: 'live',
      },
      secretOnce: issued.fullKey,
      warning: 'This is the only time the full key is shown. Store it now.',
    });
  } catch (err) {
    if (err instanceof CredentialPolicyError) {
      res.status(err.status).json({ error: 'Refused', code: err.code, message: err.message });
      return;
    }
    if (credentialKeysRefusal(err)) {
      res.status(503).json({
        error: 'Service Unavailable',
        code: CREDENTIAL_KEYS_NOT_CONFIGURED,
        message: 'Credential encryption keys are not provisioned; run ./setup.sh (answer "no" to keep .env) and restart RelayHall.',
      });
      return;
    }
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] own-connector credential issuance failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'CREDENTIAL_ISSUE_FAILED', message: 'Failed to issue credential', errorId });
  }
});

/**
 * POST /principals/me/connectors/:id/retire — allow the owning human Account
 * to retire its own direct registry Connector from Settings > Connections
 * (cc4f503e; login session only; structural ownership concealment).
 */
router.post('/me/connectors/:id/retire', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isLoginSessionKind(req.authMethod) || !req.principal
    || req.principal.kind !== 'human' || Boolean(req.principal.parentPrincipalId)) {
    await auditService.record({
      action: 'service.retire',
      actor: auditActorFromRequest(req),
      outcome: 'denied',
      resourceType: 'principal',
      resourceId: PRINCIPAL_ID_PATTERN.test(req.params.id) ? req.params.id.toLowerCase() : null,
      metadata: { refusal: 'SESSION_ONLY' },
    }).catch(() => undefined);
    sendApiError(res, 403, 'SESSION_ONLY', 'Retiring a Connector requires a login session of the owning Account');
    return;
  }
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'connector id must be a full UUID');
    return;
  }
  const unknownQuery = Object.keys(req.query).filter((k) => k !== 'dryRun');
  if (unknownQuery.length > 0) {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', `Unknown query parameter(s): ${unknownQuery.join(', ')}`);
    return;
  }
  const dryRunRaw = req.query.dryRun;
  if (dryRunRaw !== undefined && dryRunRaw !== 'true' && dryRunRaw !== 'false') {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'dryRun must be true or false');
    return;
  }
  const dryRun = dryRunRaw === 'true';
  if (req.body !== undefined) {
    if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'Request body must be an empty JSON object');
      return;
    }
    const extraFields = Object.keys(req.body);
    if (extraFields.length > 0) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field(s): ${extraFields.join(', ')}`);
      return;
    }
  }

  const connectorId = req.params.id.toLowerCase();
  const humanPrincipalId = req.principal.id;
  const rawIfMatch = (req.headers['if-match'] as string | undefined) ?? '';
  const revision = rawIfMatch.replace(/^"+|"+$/g, '').trim() || undefined;

  try {
    const targetRes = await pool.query(
      `SELECT p.id::text AS id, p.kind, p.status, p.parent_principal_id::text AS parent_principal_id,
              p.bound_task_id::text AS bound_task_id, s.id::text AS service_id, s.kind AS service_kind
         FROM principals p
         JOIN services s ON s.principal_id = p.id
        WHERE p.id = $1::uuid
          AND p.parent_principal_id = $2::uuid
          AND p.kind = 'service'
          AND p.bound_task_id IS NULL
          AND s.kind = 'connector'
        LIMIT 1`,
      [connectorId, humanPrincipalId],
    );
    const target = targetRes.rows[0];
    if (!target) {
      res.status(404).json({ error: 'Not Found', code: 'CONNECTOR_NOT_FOUND', message: 'Connector not found' });
      return;
    }

    const retired = await serviceRegistry.retireService(
      String(target.service_id),
      revision,
      humanPrincipalId,
      { dryRun },
      auditActorFromRequest(req),
    );
    res.json({ success: true, service: retired, ...(dryRun ? { dryRun: true } : {}) });
  } catch (err) {
    if (sendServiceError(res, err)) return;
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] own-connector retirement failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'CONNECTOR_RETIRE_FAILED', message: 'Failed to retire connector', errorId });
  }
});

router.get('/remediation-queue', async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    // AZ-30 / AZ-A4 clause 2 (RH-P5.SSO.W4): the deprovision-detected flag is
    // "surfaced in the Access manager", and this queue is where the Access
    // manager surfaces what needs a human. A directory-provisioned Account
    // whose Identity provider signalled deprovision joins it, with the signal
    // named, until the directory re-enables it or the owner acts.
    const result = await pool.query(
      `SELECT p.id, p.kind, p.handle, p.display_name, p.status, p.role, p.purpose,
              p.legacy_identity, p.parent_principal_id, p.created_at,
              d.deprovision_signal, d.deprovisioned_at, d.identity_provider_id,
              (SELECT COUNT(*)::int FROM principal_credentials c
                WHERE c.principal_id = p.id AND c.revoked_at IS NULL
                  AND (c.expires_at IS NULL OR c.expires_at > NOW())) AS live_credentials
         FROM principals p
         LEFT JOIN directory_provisioned_accounts d ON d.account_principal_id = p.id
        WHERE p.legacy_identity = TRUE
           OR (p.parent_principal_id IS NULL AND p.kind = 'service'
               AND p.purpose = 'LEGACY - pending owner review')
           OR d.deprovision_signal IS NOT NULL
        ORDER BY p.legacy_identity DESC, d.deprovisioned_at DESC NULLS LAST, p.created_at ASC`,
    );
    res.json({
      success: true,
      queue: result.rows.map((row) => ({
        principalId: String(row.id),
        kind: row.kind,
        handle: String(row.handle),
        displayName: row.display_name ?? null,
        status: row.status,
        role: row.role ?? null,
        purpose: row.purpose ?? null,
        legacyIdentity: Boolean(row.legacy_identity),
        parented: Boolean(row.parent_principal_id),
        liveCredentials: Number(row.live_credentials ?? 0),
        deprovisionSignal: row.deprovision_signal ?? null,
        deprovisionedAt: row.deprovisioned_at ? new Date(row.deprovisioned_at).toISOString() : null,
        identityProviderId: row.identity_provider_id ? String(row.identity_provider_id) : null,
        reason: row.deprovision_signal
          ? `deprovision detected by the directory (${String(row.deprovision_signal)}): the Account was auto-disabled (AZ-A4 clause 2) — confirm the offboarding, or re-enable the person at the Identity provider`
          : row.legacy_identity
            ? 'legacy_identity: pre-096 shape on the §10 compatibility arm — replace with a login session or a delegated Connector at the Phase-5 transition'
            : 'purpose backfill pending owner review (sol M9)',
        createdAt: new Date(row.created_at).toISOString(),
      })),
    });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] remediation queue failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'REMEDIATION_QUEUE_FAILED', message: 'Failed to read the remediation queue', errorId });
  }
});

// ── Management (CB-5) ───────────────────────────────────────────────────────

/** Management writes and their audit row commit together; caches publish after COMMIT. */
async function auditedPrincipalWrite<T>(write: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await write(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

// POST /principals — create a human, service, or agent identity.
router.post('/', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!requireManageAuthority(req, res)) return;
  try {
    const handleCheck = validateNewHandle(req.body?.handle);
    if (!handleCheck.ok) {
      res.status(400).json({ error: 'Bad Request', message: handleCheck.error });
      return;
    }
    const kind = req.body?.kind;
    if (kind !== 'human' && kind !== 'service' && kind !== 'agent') {
      res.status(400).json({ error: 'Bad Request', message: "kind must be 'human', 'service' or 'agent'" });
      return;
    }
    if (kind === 'agent') {
      // A17.3/AZ-S3: Agent identities are task-bounded layer-3 rows minted
      // ONLY through the delegation machinery (AZ-S5); POST /principals
      // creates Accounts. Under scoping note 1 this refusal IS the S3 T11
      // defense, so it is a mint refusal governed by §5.2 rule 8 and is
      // durably audited — the attempt creates no row to chain to, so the
      // acting actor and the requested handle are recorded (review
      // 70aca6f8 B1).
      await auditService.record({
        action: 'credential.mint', actor: auditActorFromRequest(req), outcome: 'denied',
        resourceType: 'principal', resourceId: null,
        metadata: { refusal: 'AGENT_MINT_ONLY', requestedHandle: req.body?.handle ?? null, requestedKind: 'agent', chain: [] },
      }).catch(() => undefined);
      res.status(422).json({ error: 'Unprocessable Entity', code: 'AGENT_MINT_ONLY', message: 'Agent identities arrive through the delegation machinery (design 4d961e37 §3); POST /principals creates Accounts' });
      return;
    }
    const purpose = typeof req.body?.purpose === 'string' ? req.body.purpose.trim() : '';
    if (kind === 'service' && !purpose) {
      // A17.1: service Accounts MUST declare a purpose at creation.
      res.status(422).json({ error: 'Unprocessable Entity', code: 'PURPOSE_REQUIRED', message: 'service Accounts must declare a purpose at creation (design 4d961e37 A17.1)' });
      return;
    }
    if (purpose.length > 500) {
      res.status(422).json({ error: 'Unprocessable Entity', code: 'INVALID_PURPOSE', message: 'purpose must be at most 500 characters' });
      return;
    }
    // Role is the other escalation axis: resolveActorRole reads
    // principals.role, so creating an admin principal and issuing it a key
    // would route around the scope ceiling entirely.
    const requestedRole = typeof req.body?.role === 'string' ? req.body.role : null;
    const issuerRole = resolveActorRole({
      handle: req.userId || '',
      principalRole: req.principal?.role ?? null,
      sessionRole: req.sessionRole ?? null,
    });
    if (!canAssignRole(issuerRole, requestedRole)) {
      res.status(400).json({
        error: 'Bad Request',
        message: `Cannot assign role '${requestedRole}' — unknown role, or above your own authority`,
      });
      return;
    }

    const created = await auditedPrincipalWrite(async client => {
      const principal = await principalService.createPrincipal({
        purpose: purpose || null,
        handle: handleCheck.handle,
        kind,
        displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : null,
        role: requestedRole,
      }, client);
      if (principal) await auditService.record({ action: 'principal.create', actor: auditActorFromRequest(req),
        resourceType: 'principal', resourceId: principal.id,
        metadata: { kind: principal.kind, handle: principal.handle, role: principal.role } }, client);
      return principal;
    });
    if (!created) {
      res.status(409).json({ error: 'Conflict', message: 'A principal with that handle already exists' });
      return;
    }
    principalService.cachePrincipal(created);
    res.status(201).json({ success: true, principal: toApiPrincipal(created) });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] create failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'PRINCIPAL_CREATE_FAILED', message: 'Failed to create principal', errorId });
  }
});

// PATCH /principals/:id — display name and enable/disable.
// Disabling is the kill switch: authenticateCbKey already refuses any
// credential whose principal is not active, so this invalidates every key the
// principal holds without touching the credential rows.
router.patch('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  if (await refuseGroupPrincipal(req, res, 'PATCH /principals/:id')) return;
  if (!requireManageAuthority(req, res)) return;
  try {
    const status = req.body?.status;
    if (status !== undefined && status !== 'active' && status !== 'disabled') {
      res.status(400).json({ error: 'Bad Request', message: "status must be 'active' or 'disabled'" });
      return;
    }
    const target = await principalService.getPrincipalById(req.params.id);
    if (!target) {
      res.status(404).json({ error: 'Not Found', message: 'Principal not found' });
      return;
    }
    if (target.handle === 'system' && status === 'disabled') {
      res.status(400).json({
        error: 'Bad Request',
        message: 'The system principal cannot be disabled — internal writes depend on it',
      });
      return;
    }
    // Now that disable is enforced on the JWT path too, disabling the owner's
    // identity would lock her out of the dashboard with no in-band way back.
    // Locking the owner out is the worst outcome this lane can produce (R11),
    // so it is not reachable through the API; it remains possible directly in
    // the database if it is ever genuinely wanted.
    if (target.handle === 'dashboard_user' && status === 'disabled') {
      res.status(400).json({
        error: 'Bad Request',
        message: 'The owner principal cannot be disabled through the API — this is the dashboard login identity',
      });
      return;
    }
    // The account-status seam (E325 section 3 `identity.status`, section 12
    // Q31 (a)): the same function the decision of an approved identity.status
    // change calls. A disable now also revokes the principal's stored login
    // sessions and lapses the pending requests naming it as grantee, in this
    // transaction (the declared tightening of AZ-A4's reversible disable).
    const updated = await auditedPrincipalWrite(async client => (await principalService.applyAccountStatus(client, {
      principalId: req.params.id,
      displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : undefined,
      status, actor: auditActorFromRequest(req),
    })).principal);
    if (updated && (typeof req.body?.displayName === 'string' || status !== undefined)) principalService.cachePrincipal(updated);
    res.json({ success: true, principal: updated ? toApiPrincipal(updated) : null });
  } catch (err) {
    const errorId = logCaughtFailure('[Principals API] update failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'PRINCIPAL_UPDATE_FAILED', message: 'Failed to update principal', errorId });
  }
});

/**
 * THE ROLE-CHANGE ACT — POST /principals/:id/role
 * (owner ruling `60307311` §1.2; absorbs card `f98ed951`).
 *
 * An audited owner-plane act that changes ONE principal's role, and the only
 * one: `PATCH /principals/:id` deliberately still accepts `displayName` and
 * `status` and nothing else, so the role axis has exactly one door and that
 * door is this one.
 *
 * ── WHO ──
 *
 * An ADMINISTRATOR SESSION, never a bearer credential (AZ-18). The predicate
 * is `administratorSessionOf`, shared with the CLI's error text and the
 * Access manager's control, and it is the same authentication-kind dispatch
 * the owner plane already uses in `middleware/sharedAuthorization.ts`,
 * `routes/warrants.ts` and `routes/delegation.ts`. An `rh_` principal
 * credential — root-scoped or not — is refused by name, and so is the legacy
 * service key and the reports-read key: they are not sessions.
 *
 * This is deliberately NOT `requireManageAuthority`. That guard demands the
 * `root` scope, which `operator` does not hold, and the ruling names operators
 * as administrators. What an operator may ASSIGN is bounded below.
 *
 * ── WHAT ──
 *
 * `canAssignRole` — the SAME ceiling `POST /principals` applies at creation
 * (`credentialAuthority.ts:30-39`), not a second ordering invented here — so
 * the two doors onto the role axis can never disagree. It refuses every value
 * outside `ASSIGNABLE_ROLES`, which is how "never `root`" is enforced: `root`
 * is the global SCOPE sentinel and not a role at all, and the two roles that
 * DERIVE it (`admin`, `orchestrator`) are assignable only by an `admin`
 * issuer.
 *
 * Four further refusals, each because the state it prevents is worse than the
 * convenience it costs:
 *
 *  - THE ACTOR'S OWN ROW. No self-promotion, and no self-demotion either: the
 *    second is how an administrator locks the deployment out of its own
 *    Access manager in one request.
 *  - THE `system` PRINCIPAL, the request-less internal actor that already
 *    holds no credential and cannot be disabled (`refusesCredentials`).
 *  - THE NAMED LOCAL ADMINISTRATOR. `PATCH /principals/:id` already refuses to
 *    DISABLE it, because "locking the owner out is the worst outcome this lane
 *    can produce (R11)"; demoting it to `viewer` is the same outcome by a
 *    different verb, since the break-glass token's authority resolves through
 *    `principals.role`. Fixed here for the same reason and by symmetry.
 *  - AN ELEVATED ROLE ON ANYTHING BUT A PARENTLESS HUMAN ACCOUNT. Migration
 *    `096`'s CHECK already refuses a parented one; the kind test is the half
 *    the schema does not carry. Without it, an administrator could promote a
 *    legacy parentless SERVICE row — one that DOES hold `rh_` bearer keys — to
 *    `admin`, and every key it holds would derive the `root` sentinel on the
 *    next request. That is a bearer credential with owner authority, which is
 *    precisely what AUTHZ §7.1 forbids.
 *
 * ── WHEN IT BITES ──
 *
 * Immediately: on the target's NEXT REQUEST, not at their next login.
 * `auth_sessions.role_snapshot` is declared RETAINED, UNUSED (migration
 * `062:61`) and a repo-wide census finds no writer, so `resolveActorRole`
 * falls through to `principals.role` for every live session. The one thing
 * that could delay it is `PrincipalService`'s 60-second read cache, which
 * `updatePrincipal` refreshes as it writes. The response says so rather than
 * leaving the caller to guess.
 */
router.post('/:id/role', async (req: AuthRequest, res: Response): Promise<void> => {
  if (await refuseGroupPrincipal(req, res, 'POST /principals/:id/role')) return;
  const deny = async (status: number, code: string, message: string, targetId: string | null): Promise<void> => {
    await auditService.record({
      action: 'principal.role.changed', actor: auditActorFromRequest(req), outcome: 'denied',
      resourceType: 'principal', resourceId: targetId,
      metadata: { refusal: code, requestedRole: typeof req.body?.role === 'string' ? req.body.role : null, seam: ROLE_ACT_SEAM },
    }).catch(() => undefined);
    res.status(status).json({ error: status === 404 ? 'Not Found' : status === 400 ? 'Bad Request' : status === 422 ? 'Unprocessable Entity' : 'Forbidden', code, message });
  };

  try {
    const session = administratorSessionOf({
      authMethod: req.authMethod,
      handle: req.userId,
      principalRole: req.principal?.role ?? null,
      sessionRole: req.sessionRole ?? null,
    }, resolveActorRole);
    if (!session.ok) {
      await deny(session.status, session.code, session.message, null);
      return;
    }

    // The identifier is caller data on a route whose column is a canonical
    // `uuid`: a malformed value is a 404, never a driver error.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
      await deny(404, 'PRINCIPAL_NOT_FOUND', 'Principal not found', null);
      return;
    }

    // THE CHECKS, THE WRITE AND ITS LEDGER ROW are the one role-change seam
    // (`PrincipalRoleService.change`, lifted for the universal change request,
    // E325 section 3 `identity.role`): the decision of an approved request
    // calls the same function with the decider as the issuer, so the two doors
    // onto the role axis refuse by the same codes and write the same row.
    //
    // THE WRITE AND ITS LEDGER ROW COMMIT TOGETHER, OR NEITHER DOES (review
    // verdict 2c284891 B2). Before this, the UPDATE autocommitted and the audit
    // row followed on its own connection: a ledger that rejected left the role
    // CHANGED and told the caller the act had failed — the worst of both, and a
    // direct contradiction of the promise in `docs/principals.md` that every
    // attempt is audited. The first-run act next door was already written this
    // way; this is the same discipline, applied where it was missing.
    //
    // The REFUSALS above deliberately keep their fire-and-forget audit: they
    // change nothing, so a ledger outage must not convert a refusal into a 500 —
    // the caller is refused either way, which is the safe direction.
    let prepared;
    try {
      prepared = await principalRoleService.prepare({
        targetId: req.params.id, role: req.body?.role,
        issuer: { principalId: req.principal?.id ?? null, issuerRole: session.issuerRole },
      });
    } catch (err) {
      if (err instanceof RoleChangeError) {
        await deny(err.status, err.code, err.message, err.targetId);
        return;
      }
      throw err;
    }
    const client = await pool.connect();
    let updated: Principal;
    let previousRole: string | null;
    try {
      await client.query('BEGIN');
      ({ updated, previousRole } = await principalRoleService.apply(client, prepared, {
        actor: auditActorFromRequest(req), seam: ROLE_ACT_SEAM,
      }));
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (err instanceof RoleChangeError) {
        await deny(err.status, err.code, err.message, err.targetId);
        return;
      }
      throw err;
    } finally {
      client.release();
    }
    // Only now: the row is committed, so publishing it cannot advertise a
    // change that rolled back.
    principalService.cachePrincipal(updated);

    res.json({
      success: true,
      principal: toApiPrincipal(updated),
      previousRole,
      // Stated because the obvious guess is wrong in both directions: it is
      // not "at next login" (no login path writes a role snapshot) and it is
      // not "instantly for requests already in flight".
      effectiveFrom: 'next-request',
      note: `${updated.handle} carries the role '${updated.role}' from their next request; no re-login is required.`,
    });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] role change failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'ROLE_CHANGE_FAILED', message: 'Failed to change the role', errorId });
  }
});

// ── F7-QUOTA S2 (design v1.1 sections 4-6; card 5908f92c) ─────────────────
// GET    /principals/me/quotas            the caller's own limits and headroom (any credential)
// GET    /principals/:id/quotas           one principal's limits: self; an Account's login session for its
//                                           own subtree; an administrator session for any; else 404 PRINCIPAL_NOT_FOUND
// PUT    /principals/:id/quotas/:quota    set an override (login session; a raise above the default is an
//                                           administrator's, with step-up quota.override.set)
// DELETE /principals/:id/quotas/:quota    clear it (the owning Account or an administrator; login session)
// A bearer never writes a limit (V-F7Q-1): it is refused SESSION_ONLY with the
// principal.quota request named as the way to ask (human act Q1).
// The viewer (human session, administrator) is decided by `quotaViewerOf`
// (utils/quotaViewer.ts), the one predicate every limit-setting surface uses.

function sendQuotaError(res: Response, err: unknown, where: string): void {
  if (err instanceof QuotaOverrideError) {
    res.status(err.status).json({ success: false, error: err.status === 404 ? 'Not Found' : 'Refused', code: err.code, message: err.message, ...err.detail });
    return;
  }
  if (err instanceof StepUpError) {
    res.status(err.status).json({ success: false, error: 'Refused', code: err.code, message: err.message, ...stepUpChallengeBody(err) });
    return;
  }
  const errorId = logCaughtFailure(`[Principals API] ${where} failed`, err);
  res.status(503).json({ success: false, code: 'QUOTA_UNAVAILABLE', message: 'The limits could not be read or written', errorId });
}

router.get('/me/quotas', async (req: AuthRequest, res: Response): Promise<void> => {
  res.set('Cache-Control', 'private, no-store');
  try {
    res.json(await quotaOverrideService.read(quotaViewerOf(req), String(req.principal?.id ?? '')));
  } catch (err) {
    sendQuotaError(res, err, 'quota read');
  }
});

router.get('/:id/quotas', async (req: AuthRequest, res: Response): Promise<void> => {
  res.set('Cache-Control', 'private, no-store');
  try {
    res.json(await quotaOverrideService.read(quotaViewerOf(req), String(req.params.id)));
  } catch (err) {
    sendQuotaError(res, err, 'quota read');
  }
});

async function quotaWrite(req: AuthRequest, res: Response, act: 'set' | 'clear'): Promise<void> {
  res.set('Cache-Control', 'private, no-store');
  const viewer = quotaViewerOf(req);
  if (!viewer.humanSession) {
    const message = `${act === 'set' ? 'Setting' : 'Clearing'} a limit is a login-session act: sign in at the dashboard or run \`relayhall login\`; a Connector or Agent asks with a principal.quota request`;
    await auditService.record({
      action: act === 'set' ? 'quota.override.set' : 'quota.override.clear', actor: auditActorFromRequest(req), outcome: 'denied',
      resourceType: 'principal', resourceId: PRINCIPAL_ID_PATTERN.test(String(req.params.id)) ? String(req.params.id) : null,
      metadata: { refusal: 'SESSION_ONLY', quota: String(req.params.quota ?? ''), authMethod: req.authMethod ?? 'unknown' },
    }).catch(() => undefined);
    refuseHumanAct(req, res, 'Q1', {
      status: 403, code: 'SESSION_ONLY', error: 'Refused', message,
      ...(PRINCIPAL_ID_PATTERN.test(String(req.params.id)) ? { targetId: String(req.params.id) } : {}),
    });
    return;
  }
  try {
    const actor = auditActorFromRequest(req);
    const out = act === 'set'
      ? await quotaOverrideService.set({ viewer, principalId: String(req.params.id), quota: String(req.params.quota), body: (req.body ?? {}) as Record<string, unknown>, actor })
      : await quotaOverrideService.clear({ viewer, principalId: String(req.params.id), quota: String(req.params.quota), actor });
    res.json(out);
  } catch (err) {
    if (err instanceof QuotaOverrideError && err.status !== 404) {
      await auditService.record({
        action: act === 'set' ? 'quota.override.set' : 'quota.override.clear', actor: auditActorFromRequest(req), outcome: 'denied',
        resourceType: 'principal', resourceId: PRINCIPAL_ID_PATTERN.test(String(req.params.id)) ? String(req.params.id) : null,
        metadata: { refusal: err.code, quota: String(req.params.quota ?? '') },
      }).catch(() => undefined);
    }
    sendQuotaError(res, err, `quota ${act}`);
  }
}

router.put('/:id/quotas/:quota', (req: AuthRequest, res: Response) => quotaWrite(req, res, 'set'));
router.delete('/:id/quotas/:quota', (req: AuthRequest, res: Response) => quotaWrite(req, res, 'clear'));

// GET /principals/:id/credentials — never includes secrets. A caller may
// introspect its OWN grants with principals:read (A12.5 / §5.2: introspection
// is agent-plane-readable); listing another principal's credentials remains a
// management action.
router.get('/:id/credentials', async (req: AuthRequest, res: Response): Promise<void> => {
  const isOwn = req.principal?.id != null && req.principal.id === req.params.id;
  // AZ-S4 (design §9.2 self-service subtree; review 1897c959 B3): an
  // authenticated LOGIN SESSION introspects the credentials of its OWN
  // descendant subtree — the owning Account sees its Connectors' and
  // Agents' rows (secrets excluded; reveal keeps its own step-up gate).
  // Bearer callers keep the pre-S4 own/manage split.
  const inSubtree = !isOwn && isLoginSessionKind(req.authMethod) && req.principal?.id != null
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)
    && await credentialLifecycleService.isDescendant(req.principal.id, req.params.id);
  if (!isOwn && !inSubtree && !requireManageAuthority(req, res)) return;
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) { sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'principal id must be a full UUID'); return; } // card 9cdc6b27
  try {
    const credentials = await principalService.listCredentials(req.params.id);
    res.json({ success: true, credentials });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] credential list failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'CREDENTIALS_READ_FAILED', message: 'Failed to list credentials', errorId });
  }
});

// GET /principals/:id/grants — a principal's object-level grants (RH-P2.3).
// Same introspection split as credentials: OWN grants at principals:read
// (A12.5 — introspection is agent-plane-readable), another principal's
// grants behind the manage gate. Grant MUTATION never lives here — it is
// owner-plane on /grants (§2.9).
router.get('/:id/grants', async (req: AuthRequest, res: Response): Promise<void> => {
  const isOwn = req.principal?.id != null && req.principal.id === req.params.id;
  if (!isOwn && !requireManageAuthority(req, res)) return;
  try {
    const grants = await grantService.grantsFor(req.params.id);
    res.json({ success: true, grants });
  } catch (err) {
    if (err instanceof GrantError) {
      res.status(err.status).json({ error: 'Bad Request', message: err.message });
      return;
    }
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Grants substrate is not migrated yet' });
      return;
    }
    // Secret-safe sink (P2.1/P2.2 standard): fixed text + bounded category.
    const errorId = logCaughtFailure('[Principals API] grant introspection failed', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'GRANTS_READ_FAILED', message: 'Failed to list grants', errorId });
  }
});

// GET /principals/:id/groups — a principal's Group memberships and steward roles
// (AM2-4, §5). Uses the same own-or-manage gate as /:id/grants and /:id/credentials
// so a non-administrator cannot scrape another person's non-shared Groups.
router.get('/:id/groups', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'principal id must be a full UUID');
    return;
  }
  const isOwn = req.principal?.id != null && req.principal.id === req.params.id;
  if (!isOwn && !requireManageAuthority(req, res)) return;
  try {
    const listed = await principalService.listPrincipals(true, undefined, { principalIds: [req.params.id] });
    if (listed.length !== 1) {
      sendApiError(res, 404, 'PRINCIPAL_NOT_FOUND', 'No such principal');
      return;
    }
    const memberships = await groupService.listForPrincipal(req.params.id);
    const groups = await Promise.all(
      memberships.map(async (m) => {
        const stewards = await groupStewardService.list(m.groupId);
        const match = stewards.find((s) => s.accountPrincipalId === req.params.id);
        return {
          ...m,
          stewardRole: match?.role ?? null,
          stewardLive: match?.live ?? false,
        };
      }),
    );
    res.json({ success: true, groups });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] group membership read failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'GROUPS_READ_FAILED', message: 'Failed to list principal groups', errorId });
  }
});

// POST /principals/:id/credentials — mint a key. The full key appears in this
// response and nowhere else, ever: not in a log line, not in any later read.
router.post('/:id/credentials', async (req: AuthRequest, res: Response): Promise<void> => {
  if (await refuseGroupPrincipal(req, res, 'POST /principals/:id/credentials')) return;
  const authority = requireManageAuthority(req, res);
  if (!authority) return;
  try {
    const target = await principalService.getPrincipalById(req.params.id);
    if (!target) {
      res.status(404).json({ error: 'Not Found', message: 'Principal not found' });
      return;
    }
    // The three refusals (spec §3.3) — each audited as a denied
    // credential.mint with the affected chain (§5.2 rule 8, review
    // 731415a7 B4).
    const auditMintDenial = async (refusal: string): Promise<void> => {
      await auditService.record({
        action: 'credential.mint', actor: auditActorFromRequest(req), outcome: 'denied',
        resourceType: 'principal', resourceId: target.id,
        metadata: { refusal, chain: await auditChainFor(pool, target.id) },
      }).catch(() => undefined);
    };
    if (refusesCredentials(target.handle)) {
      await auditMintDenial('SYSTEM_PRINCIPAL');
      res.status(400).json({ error: 'Bad Request', message: 'The system principal cannot hold credentials' });
      return;
    }
    if (target.status !== 'active') {
      await auditMintDenial('PRINCIPAL_NOT_ACTIVE');
      res.status(400).json({ error: 'Bad Request', message: 'Cannot issue credentials for a disabled principal' });
      return;
    }
    const scopeCheck = validateRequestedScopes(req.body?.scopes, authority);
    if (!scopeCheck.ok) {
      await auditMintDenial('INVALID_SCOPES');
      res.status(400).json({ error: 'Bad Request', message: scopeCheck.error });
      return;
    }

    let expiresAt: Date | null = null;
    if (req.body?.expiresAt) {
      const parsed = new Date(req.body.expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        res.status(400).json({ error: 'Bad Request', message: 'expiresAt must be an ISO timestamp' });
        return;
      }
      if (parsed.getTime() <= Date.now()) {
        await auditMintDenial('INVALID_EXPIRY');
        res.status(400).json({ error: 'Bad Request', message: 'expiresAt must be in the future' });
        return;
      }
      expiresAt = parsed;
    }

    const transport = req.body?.transport === undefined ? 'any' : req.body.transport;
    if (!['any', 'mcp', 'api'].includes(transport)) {
      await auditMintDenial('INVALID_TRANSPORT');
      res.status(400).json({ error: 'Bad Request', message: "transport must be 'any', 'mcp' or 'api' (§7.5)" });
      return;
    }
    const issued = await principalService.issueCredential({
      principalId: target.id,
      scopes: scopeCheck.scopes,
      label: typeof req.body?.label === 'string' ? req.body.label : null,
      expiresAt,
      transport,
      createdByPrincipalId: req.principal?.id ?? null,
    }, auditActorFromRequest(req));

    // Deliberately no logging of issued.fullKey on any path.
    console.log(`[Principals API] issued credential ${issued.keyId} for ${target.handle} (${scopeCheck.scopes.join(', ')})`);
    // §7.4 (RH-P3.AZ-S5, review m11): a CONNECTOR credential issuance carries
    // the one-time onboarding pack — board endpoint, MCP snippets, the
    // §2.10 bootstrap line, CLI env and the authority summary. Rendered
    // once, never stored.
    const isConnector = target.kind === 'service' && Boolean(target.parentPrincipalId);
    res.status(201).json({
      success: true,
      id: issued.credentialId,
      keyId: issued.keyId,
      scopes: scopeCheck.scopes,
      secretOnce: issued.fullKey,
      warning: 'This is the only time the full key is shown. Store it now.',
      ...(isConnector ? {
        onboarding: composeOnboardingPack({
          endpoint: boardEndpointFor(req),
          credential: {
            credentialId: issued.credentialId,
            keyId: issued.keyId,
            secretOnce: issued.fullKey,
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
            transport,
          },
          scopes: scopeCheck.scopes,
          rules: [],
        }),
      } : {}),
    });
  } catch (err) {
    if (err instanceof CredentialPolicyError) {
      res.status(err.status).json({ error: 'Refused', code: err.code, message: err.message });
      return;
    }
    if (credentialKeysRefusal(err)) {
      res.status(503).json({
        error: 'Service Unavailable',
        code: CREDENTIAL_KEYS_NOT_CONFIGURED,
        message: 'Credential encryption keys are not provisioned; run ./setup.sh (answer "no" to keep .env) and restart RelayHall.',
      });
      return;
    }
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] issuance failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'CREDENTIAL_ISSUE_FAILED', message: 'Failed to issue credential', errorId });
  }
});

// ── SS-W1 · the per-Account login password (design d95136d7 §8.1) ─────────
//
// A password is NOT a bearer credential and does not travel through the
// issuance route above: AUTHZ 4d961e37 §7.1 forbids bearer keys on Accounts
// and, in the same sentence, names passwords as how Accounts authenticate.
// So these two routes are the whole surface, and neither returns a secret.
//
// Authority: root manages any Account's password (the manage gate every
// other route on this mount uses); an Account may set its OWN. When the
// caller is setting their own and one already exists, the current password
// must be re-entered — otherwise a stolen session could lock its owner out
// of their own Account in one call.

/** True when the request is the named Account acting on itself. */
function isSelf(req: AuthRequest, targetId: string): boolean {
  return Boolean(req.principal?.id) && req.principal?.id === targetId;
}

/** The seam every password-act audit row names, success or refusal. */
const PASSWORD_ACT_SEAM = 'principals/:id/password';

/**
 * THE PASSWORD ACT — WHO MAY TOUCH AN ACCOUNT'S PASSWORD (card `bc5cd9f0`).
 *
 * ── WHAT WAS MISSING ──
 *
 * BETA-SMOKE created a second human Account on a fresh install with SSO off and
 * found no shipped way to let that person sign in. `PUT /:id/password` has
 * existed since SS-W1 and works; it simply had no caller. The Identities row
 * offered only "Disable", the CLI had no verb, `relayhall invitation mint`
 * needs an Identity provider a fresh install does not have, and the first-run
 * act is closed after the first administrator (409 FIRST_RUN_CLOSED). Onboarding
 * a colleague meant hand-written HTTP. This commit gives the route the smallest
 * complete surface — an Access manager control and a CLI verb — and, because a
 * surface is where authority actually gets exercised, states what the route
 * admits instead of leaving it on a gate written for credential management.
 *
 * ── WHO, AND WHY IT IS NARROWER THAN IT WAS ──
 *
 * An ADMINISTRATOR SESSION, never a bearer credential, through the same
 * predicate the role act uses (`administratorSessionOf`, carrying the password
 * act's own codes so the two are distinguishable in the ledger). This
 * deliberately replaces `requireManageAuthority`, and moves in two directions:
 *
 *  - It NARROWS. That guard admits any caller presenting the `root` scope,
 *    an `rh_` bearer credential included. Giving a human Account a password is
 *    how a person comes to hold a login session, so a machine credential able
 *    to do it is a machine credential able to manufacture a human identity for
 *    whoever holds the key — the shape AZ-18 forbids, on the axis AUTHZ §7.1
 *    reserves for login sessions. The SELF arm is inside the same rule rather
 *    than an exception to it: an Account is keyless (§7.1), so a bearer caller
 *    there could only be a Connector or an Agent, which `AccountPasswordService`
 *    already refuses by name (PASSWORD_IS_FOR_HUMANS) — closing it here means
 *    the refusal no longer depends on that later check being the one that fires.
 *  - It WIDENS by one role. `operator` holds every mintable scope but not
 *    `root`, so the old gate refused it, while owner ruling `60307311` §1.1
 *    names operators as administrators. What an operator may actually reach is
 *    bounded below by the same function that bounds the role axis.
 *
 * ── WHAT, AND WHY `canAssignRole` AND NOT A NEW ORDERING ──
 *
 * NON-ESCALATION: an issuer may act on an Account whose role it could itself
 * ASSIGN. `canAssignRole` is the ceiling `POST /principals` applies at creation
 * and the role act applies at change; a second ordering invented here would be
 * a second answer to "who is above whom", and two answers drift.
 *
 * It is also how "never `root`" is enforced, by the same mechanism the role act
 * uses: `root` is the global SCOPE sentinel and not a role, so it is absent
 * from `ASSIGNABLE_ROLES` and refused outright, and the two roles that DERIVE
 * it — `admin`, `orchestrator` — are reachable only by an `admin` issuer. An
 * operator therefore cannot give itself an administrator's login by setting one.
 *
 * THE NAMED LOCAL ADMINISTRATOR is refused, by symmetry with the role act and
 * for its reason: its authentication is the deployment's way back in, and this
 * is not where that is changed.
 *
 * ── WHY CLEARING IS HERE TOO ──
 *
 * `DELETE /:id/password` retires an Account's password, which is how a person
 * loses their way in. Leaving it on the old gate while this one tightens would
 * have left a machine credential able to lock every human out of a board it
 * cannot itself sign into — a worse hole than the one being closed, opened by
 * the act of closing it. One guard, both verbs.
 */
interface PasswordActAuthority {
  ok: boolean;
  self: boolean;
}

async function authorizePasswordAct(req: AuthRequest, res: Response): Promise<PasswordActAuthority> {
  const self = isSelf(req, req.params.id);
  const deny = async (status: number, code: string, message: string, targetId: string | null): Promise<PasswordActAuthority> => {
    // Fire-and-forget, exactly as the role act's refusals are: a refusal
    // changes nothing, so a ledger outage must not turn one into a 500.
    await auditService.record({
      action: 'credential.password.set', actor: auditActorFromRequest(req), outcome: 'denied',
      resourceType: 'principal', resourceId: targetId,
      metadata: { refusal: code, seam: PASSWORD_ACT_SEAM },
    }).catch(() => undefined);
    res.status(status).json({
      error: status === 404 ? 'Not Found' : status === 422 ? 'Unprocessable Entity' : 'Forbidden',
      code,
      message,
    });
    return { ok: false, self };
  };

  if (self) {
    // A bearer credential never performs this act, its own row included.
    if (!isLoginSessionKind(req.authMethod)) {
      return deny(403, PASSWORD_ACT.requiresSession,
        'Setting your own password is a login-session act (AZ-18): sign in at the dashboard, or run `relayhall login`. Bearer credentials never perform it.',
        req.params.id);
    }
    return { ok: true, self };
  }

  const session = administratorSessionOf({
    authMethod: req.authMethod,
    handle: req.userId,
    principalRole: req.principal?.role ?? null,
    sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, PASSWORD_ACT);
  if (!session.ok) return deny(session.status, session.code, session.message, null);

  // Caller data on a route whose column is a canonical `uuid`: a malformed
  // value is a 404, never a driver error.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return deny(404, 'PRINCIPAL_NOT_FOUND', 'Principal not found', null);
  }
  const target = await principalService.getPrincipalById(req.params.id);
  if (!target) return deny(404, 'PRINCIPAL_NOT_FOUND', 'Principal not found', req.params.id);
  if (target.handle === localAdministratorHandle()) {
    return deny(422, 'LOCAL_ADMINISTRATOR_PASSWORD_FIXED',
      'The named local administrator is the break-glass identity; its password is not set from here, so the deployment always has a way back in (the same rule that refuses to disable it or change its role).',
      target.id);
  }
  if (!canAssignRole(session.issuerRole, target.role)) {
    return deny(403, 'PASSWORD_ABOVE_YOUR_AUTHORITY',
      `Cannot manage the password of an Account carrying the role '${target.role ?? 'none'}' — it is above your own authority ('${session.issuerRole}').`,
      target.id);
  }
  return { ok: true, self };
}

router.put('/:id/password', async (req: AuthRequest, res: Response): Promise<void> => {
  if (await refuseGroupPrincipal(req, res, 'PUT /principals/:id/password')) return;
  const authority = await authorizePasswordAct(req, res);
  if (!authority.ok) return;
  const self = authority.self;
  try {
    const { password, currentPassword } = (req.body ?? {}) as Record<string, unknown>;
    if (self && (await accountPasswordService.has(req.params.id))) {
      const target = req.principal;
      const proven = target
        ? await accountPasswordService.verify(target.handle, currentPassword)
        : undefined;
      if (!proven || proven.principal.id !== req.params.id) {
        res.status(401).json({
          error: 'Unauthorized',
          code: 'CURRENT_PASSWORD_REQUIRED',
          message: 'Re-enter your current password to change it',
        });
        return;
      }
    }
    await accountPasswordService.set(req.params.id, password, auditActorFromRequest(req));
    res.json({
      success: true,
      // Said out loud because the obvious guess splits both ways and the answer
      // matters: somebody replacing a password they believe another person
      // knows needs to be told it does not sign that person out.
      //
      // Not an omission. `auth_sessions` enumerates its revoke reasons in
      // migration `062:70` — logout, idp_backchannel, disabled_user, admin,
      // expired_sweep — and none of them means "the password changed"; the only
      // callers of `revokeAllForPrincipal` today are self-logout and SCIM
      // deprovisioning. Revoking under a borrowed reason would put a misleading
      // word in a ledger this product treats as evidence, and adding an honest
      // one is a migration this lane has not reserved. So it is stated rather
      // than silently done or silently skipped.
      sessionsRevoked: false,
      note: self
        ? 'Your password is set. Your other sign-ins are not ended by this.'
        : 'The password is set and can be used to sign in now. Any sessions that Account already has stay signed in — setting a password does not end them.',
    });
  } catch (err) {
    if (err instanceof CredentialPolicyError) {
      res.status(err.status).json({ error: 'Refused', code: err.code, message: err.message });
      return;
    }
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] set password failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'PASSWORD_SET_FAILED', message: 'Failed to set the password', errorId });
  }
});

router.delete('/:id/password', async (req: AuthRequest, res: Response): Promise<void> => {
  if (await refuseGroupPrincipal(req, res, 'DELETE /principals/:id/password')) return;
  // The same guard, for the reason in its header: clearing a password is how a
  // person loses their way in, and a verb that only tightened one direction
  // would open a bigger hole than it closed.
  const authority = await authorizePasswordAct(req, res);
  if (!authority.ok) return;
  try {
    const cleared = await accountPasswordService.clear(req.params.id, auditActorFromRequest(req));
    res.json({ success: true, cleared });
  } catch (err) {
    if (isMissingRelationError(err)) {
      res.status(503).json({ error: 'Service Unavailable', message: 'Identity substrate is not migrated yet' });
      return;
    }
    const errorId = logCaughtFailure('[Principals API] clear password failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'PASSWORD_CLEAR_FAILED', message: 'Failed to clear the password', errorId });
  }
});

// POST /principals/:id/terminate — irreversible offboarding (A17.10, T24):
// the target and its whole descendant subtree get the durable terminated
// status and every credential in the subtree is revoked permanently.
// Idempotent. Owner-plane by the manage gate (root).
function sendCredentialLifecycleError(res: Response, e: unknown): boolean {
  if (e instanceof CredentialLifecycleError) {
    res.status(e.status).json({ error: 'Refused', code: e.code, message: e.message });
    return true;
  }
  return false;
}

router.post('/:id/terminate', async (req: AuthRequest, res: Response): Promise<void> => {
  if (await refuseGroupPrincipal(req, res, 'POST /principals/:id/terminate')) return;
  if (!requireManageAuthority(req, res)) return;
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) { sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'principal id must be a full UUID'); return; } // card 9cdc6b27
  try {
    const result = await credentialLifecycleService.terminate(req.params.id, auditActorFromRequest(req));
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendCredentialLifecycleError(res, err)) return;
    const errorId = logCaughtFailure('[Principals API] terminate failed:', err);
    res.status(500).json({ error: 'Internal Server Error', code: 'TERMINATE_FAILED', message: 'Failed to terminate the principal', errorId });
  }
});

export default router;
