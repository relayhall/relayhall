/**
 * GatewayVerificationService — 6-step deterministic verification pipeline,
 * two-sided browser + chat identity confirmation, deterministic HMAC isolation
 * key derivation, and short-lived `rhob_...` OBO token minting (`E661`, `E743`).
 */
import { pool } from '../../db/connection';
import { handoffOriginUrl } from '../../utils/handoffOrigin';
import { auditService } from '../AuditService';
import { identityLinkService } from '../identity/IdentityLinkService';
import { stepUpService } from '../StepUpService';
import { gatewayOboService } from './GatewayOboService';
import {
  GATEWAY_CHALLENGE_MAX_ATTEMPTS,
  GATEWAY_CHALLENGE_TTL_SECONDS,
  GATEWAY_EVENT_DEDUP_TTL_SECONDS,
  GATEWAY_VENUE_KINDS,
  GatewayError,
  type GatewayVenueKind,
  type GatewayVerificationMode,
  PROVIDER_PATTERN,
  TYPED_CONFIRM_CODE_PATTERN,
  URL_SECRET_PATTERN,
  UUID_PATTERN,
  assertCallerMatchesVerifiedPayload,
  assertGatewayBorderEnabled,
  assertGatewaySignatureCanary,
  assertVerificationModeAllowed,
  deriveGatewayIsolationKeys,
  equalHex,
  generateCrockfordConfirmCode,
  generateUrlSecret,
  parseVerifiedPlatformEventPayload,
  sha256Hex,
  verifyPlatformEventSignature,
} from './GatewaySecurity';
import { gatewayVenueService } from './GatewayVenueService';

function verificationOriginUrl(challengeId: string): string {
  const url = handoffOriginUrl(`/dashboard/gateway-verify/${challengeId}`);
  if (!url) {
    throw new GatewayError(503, 'HANDOFF_ORIGIN_UNCONFIGURED',
      'Gateway browser verification is unavailable until RELAYHALL_PUBLIC_APP_URL (or one exact CORS_ORIGIN) is configured');
  }
  return url;
}

export class GatewayVerificationService {
  async verify(
    gatewayServiceId: string,
    gatewayPrincipalId: string,
    gatewayCredentialId: string,
    gatewayScopes: string[],
    body: {
      platformProvider?: unknown;
      workspaceId?: unknown;
      externalUserId?: unknown;
      externalHandleHint?: unknown;
      venue?: {
        venueKind?: unknown;
        venueExternalId?: unknown;
        parentVenueExternalId?: unknown;
        participantCount?: unknown;
        isPublic?: unknown;
      };
      event?: {
        eventId?: unknown;
        timestampMs?: unknown;
        signature?: unknown;
        signatureTimestamp?: unknown;
        rawBody?: unknown;
      };
      ttlSeconds?: unknown;
    },
  ): Promise<Record<string, unknown>> {
    assertGatewayBorderEnabled();

    const platformProvider = typeof body.platformProvider === 'string' ? body.platformProvider.trim().toLowerCase() : '';
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
    const externalUserId = typeof body.externalUserId === 'string' ? body.externalUserId.trim() : '';
    const externalHandleHint = typeof body.externalHandleHint === 'string' && body.externalHandleHint.trim()
      ? body.externalHandleHint.trim().slice(0, 255)
      : null;

    if (!PROVIDER_PATTERN.test(platformProvider) || !workspaceId || !externalUserId) {
      throw new GatewayError(422, 'INVALID_VERIFY_INPUT', 'platformProvider, workspaceId, and externalUserId are required');
    }
    const venue = body.venue ?? {};
    const venueKind = typeof venue.venueKind === 'string' ? venue.venueKind.trim() : '';
    const venueExternalId = typeof venue.venueExternalId === 'string' ? venue.venueExternalId.trim() : '';
    const parentVenueExternalId = typeof venue.parentVenueExternalId === 'string' && venue.parentVenueExternalId.trim()
      ? venue.parentVenueExternalId.trim()
      : null;

    if (!(GATEWAY_VENUE_KINDS as readonly string[]).includes(venueKind) || !venueExternalId) {
      throw new GatewayError(422, 'INVALID_VENUE', 'venue.venueKind and venue.venueExternalId are required');
    }
    const event = body.event ?? {};
    const eventId = typeof event.eventId === 'string' ? event.eventId.trim() : '';
    if (!eventId) {
      throw new GatewayError(422, 'INVALID_EVENT', 'event.eventId is required');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const instRes = await client.query(
        `SELECT id, gateway_service_id, verification_mode, verify_config_json
           FROM gateway_installations
          WHERE platform_provider = $1 AND workspace_id = $2 AND revoked_at IS NULL FOR SHARE`,
        [platformProvider, workspaceId],
      );
      const inst = instRes.rows[0];
      if (!inst || String(inst.gateway_service_id).toLowerCase() !== gatewayServiceId.toLowerCase()) {
        throw new GatewayError(403, 'GATEWAY_INSTALLATION_NOT_BOUND',
          'No active root-bound installation matches this gateway service and workspace');
      }

      const verificationMode = String(inst.verification_mode) as GatewayVerificationMode;
      assertVerificationModeAllowed(verificationMode);
      assertGatewaySignatureCanary();
      const verifyConfig = (inst.verify_config_json && typeof inst.verify_config_json === 'object')
        ? inst.verify_config_json as Record<string, unknown>
        : {};

      verifyPlatformEventSignature({
        verificationMode,
        verifyConfig,
        event,
      });

      const parsedPayload = parseVerifiedPlatformEventPayload(verificationMode, event.rawBody);
      assertCallerMatchesVerifiedPayload({
        verificationMode,
        verifyConfig,
        parsed: parsedPayload,
        claimed: {
          workspaceId,
          externalUserId,
          eventId,
          venueKind,
          venueExternalId,
          parentVenueExternalId,
        },
      });

      const redeliveryWindowSec = 300;
      const dedupRes = await client.query(
        `INSERT INTO gateway_event_dedup (
           platform_provider, workspace_id, event_id, gateway_service_id, source_credential_id, redelivery_until, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(secs => $6), NOW() + make_interval(secs => $7))
         ON CONFLICT (platform_provider, workspace_id, event_id) DO NOTHING RETURNING event_id`,
        [platformProvider, workspaceId, eventId, gatewayServiceId, gatewayCredentialId, redeliveryWindowSec, GATEWAY_EVENT_DEDUP_TTL_SECONDS],
      );
      if (dedupRes.rows.length === 0) {
        const lockedDedup = await client.query(
          `SELECT source_credential_id, minted_obo_credential_id, redelivery_until, redelivery_consumed_at
             FROM gateway_event_dedup
            WHERE platform_provider = $1 AND workspace_id = $2 AND event_id = $3
            FOR UPDATE`,
          [platformProvider, workspaceId, eventId],
        );
        const dupRow = lockedDedup.rows[0];
        const prevCredId = dupRow?.minted_obo_credential_id ? String(dupRow.minted_obo_credential_id) : null;
        let alreadyUsed = false;
        let canReplacePreUse = false;

        if (
          dupRow
          && prevCredId
          && String(dupRow.source_credential_id ?? '').toLowerCase() === gatewayCredentialId.toLowerCase()
          && dupRow.redelivery_until
          && new Date(dupRow.redelivery_until).getTime() > Date.now()
          && dupRow.redelivery_consumed_at === null
        ) {
          const prevOboRes = await client.query(
            `SELECT pc.revoked_at, pc.expires_at, goc.first_used_at, goc.redelivery_consumed_at
               FROM principal_credentials pc
               JOIN gateway_obo_credentials goc ON goc.credential_id = pc.id
              WHERE pc.id = $1 FOR UPDATE OF pc, goc`,
            [prevCredId],
          );
          const prevObo = prevOboRes.rows[0];
          alreadyUsed = Boolean(prevObo?.first_used_at);
          if (
            prevObo
            && prevObo.first_used_at === null
            && prevObo.redelivery_consumed_at === null
            && prevObo.revoked_at === null
            && (!prevObo.expires_at || new Date(prevObo.expires_at).getTime() > Date.now())
          ) {
            canReplacePreUse = true;
          }
        } else if (prevCredId) {
          const usedCheck = await client.query(
            'SELECT first_used_at FROM gateway_obo_credentials WHERE credential_id = $1',
            [prevCredId],
          );
          alreadyUsed = Boolean(usedCheck.rows[0]?.first_used_at);
        }

        if (!canReplacePreUse) {
          throw new GatewayError(
            409,
            'GATEWAY_EVENT_REPLAYED',
            'This gateway event has already been processed',
            prevCredId ? { credentialId: prevCredId, alreadyUsed } : {},
          );
        }

        // Q2 B (zero sealed token storage): consume one-time pre-use redelivery window, revoke unused token, and revalidate live arms.
        await client.query(
          `UPDATE gateway_event_dedup SET redelivery_consumed_at = NOW() WHERE platform_provider = $1 AND workspace_id = $2 AND event_id = $3`,
          [platformProvider, workspaceId, eventId],
        );
        await client.query(
          `UPDATE gateway_obo_credentials SET redelivery_consumed_at = NOW() WHERE credential_id = $1`,
          [prevCredId],
        );
        await client.query(
          `UPDATE principal_credentials
              SET revoked_at = COALESCE(revoked_at, NOW()),
                  metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{revoke_reason}', '"q2b_preuse_redelivery"'::jsonb)
            WHERE id = $1`,
          [prevCredId],
        );
      }

      if (venueKind === 'dm') {
        const participantCount = Number(venue.participantCount);
        const isPublic = Boolean(venue.isPublic);
        if (!Number.isFinite(participantCount) || participantCount !== 1 || isPublic) {
          throw new GatewayError(400, 'GATEWAY_VENUE_KIND_MISMATCH',
            'A DM venue requires participantCount === 1 and isPublic !== true');
        }
      }

      const resolved = await identityLinkService.resolvePlatformLink(
        platformProvider, workspaceId, externalUserId, client,
      );

      if (resolved && !resolved.subjectEligible) {
        await auditService.record({
          action: 'gateway.verify.subject_ineligible',
          actor: {
            principalId: gatewayPrincipalId,
            handle: `gateway:${gatewayServiceId}`,
            authMethod: 'principal_api_key',
            credentialId: gatewayCredentialId,
          },
          resourceType: 'identity_link',
          resourceId: resolved.link.id,
          metadata: { platformProvider, workspaceId, externalUserId, accountPrincipalId: resolved.link.accountPrincipalId },
        }, client);
        await client.query('COMMIT');
        return { success: true, verified: false, state: 'ACCOUNT_DISABLED', obo: null, venueClearance: null };
      }

      if (!resolved) {
        const existingConfirm = await client.query(
          `SELECT id, expires_at FROM gateway_verification_challenges
            WHERE gateway_service_id = $1 AND platform_provider = $2 AND workspace_id = $3
              AND external_user_id = $4 AND state = 'pending_chat_confirm' AND expires_at > NOW()
            ORDER BY created_at DESC LIMIT 1`,
          [gatewayServiceId, platformProvider, workspaceId, externalUserId],
        );
        if (existingConfirm.rows[0]) {
          await client.query('COMMIT');
          return {
            success: true,
            verified: false,
            state: 'PENDING_CHAT_CONFIRM',
            challengeId: String(existingConfirm.rows[0].id),
            expiresAt: new Date(existingConfirm.rows[0].expires_at).toISOString(),
            obo: null,
            venueClearance: null,
          };
        }

        const urlSecret = generateUrlSecret();
        const chRes = await client.query(
          `INSERT INTO gateway_verification_challenges (
             gateway_service_id, installation_id, platform_provider, workspace_id,
             external_user_id, external_handle_hint, venue_kind, venue_external_id,
             url_secret_sha256, state, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending_browser', NOW() + make_interval(secs => $10))
           RETURNING id, expires_at`,
          [
            gatewayServiceId, inst.id, platformProvider, workspaceId,
            externalUserId, externalHandleHint, venueKind, venueExternalId,
            sha256Hex(urlSecret), GATEWAY_CHALLENGE_TTL_SECONDS,
          ],
        );
        const challengeId = String(chRes.rows[0].id);
        const expiresAt = new Date(chRes.rows[0].expires_at).toISOString();
        const verificationUrl = `${verificationOriginUrl(challengeId)}#t=${urlSecret}`;
        await client.query('COMMIT');
        return {
          success: true,
          verified: false,
          state: 'UNLINKED',
          challengeId,
          verificationUrl,
          expiresAt,
          obo: null,
          venueClearance: null,
        };
      }

      await client.query('UPDATE identity_links SET last_seen_at = NOW() WHERE id = $1', [resolved.link.id]);

      const venueClearance = await gatewayVenueService.resolveEffectiveVenueClearance(client, {
        installationId: String(inst.id),
        platformProvider,
        workspaceId,
        venueKind: venueKind as GatewayVenueKind,
        venueExternalId,
        parentVenueExternalId,
      });

      if (venueClearance.venueBindingId) {
        const wdRes = await client.query(
          `SELECT last_checked_at, last_acknowledged_epoch, surplus_member_count, muted_reason, override_until
             FROM gateway_venue_watchdog_state
            WHERE venue_binding_id = $1`,
          [venueClearance.venueBindingId],
        );
        const wd = wdRes.rows[0];
        if (wd) {
          const overrideActive = Boolean(wd.override_until && new Date(wd.override_until).getTime() > Date.now());
          if (!overrideActive) {
            const stale = Boolean(wd.last_checked_at && (Date.now() - new Date(wd.last_checked_at).getTime() > 24 * 3600 * 1000));
            if (wd.muted_reason === 'surplus_membership' || Number(wd.surplus_member_count ?? 0) > 0) {
              await client.query('COMMIT');
              return { success: true, verified: false, state: 'VENUE_MUTED', reason: 'surplus_membership', obo: null, venueClearance: null };
            }
            if (wd.muted_reason === 'stale_check' || stale) {
              await client.query('COMMIT');
              return { success: true, verified: false, state: 'VENUE_MUTED', reason: 'stale_check', obo: null, venueClearance: null };
            }
            const lastAcked = Number(wd.last_acknowledged_epoch ?? 0);
            if (wd.muted_reason === 'epoch_unacked' || lastAcked < venueClearance.venueEpoch) {
              await client.query('COMMIT');
              return {
                success: true,
                verified: false,
                state: 'EPOCH_RESET_REQUIRED',
                requiredEpoch: venueClearance.venueEpoch,
                lastAcknowledgedEpoch: lastAcked,
                obo: null,
                venueClearance: null,
              };
            }
          }
        }
      }

      const clearanceEpoch = Number(resolved.link.clearanceEpoch ?? 1)
        + venueClearance.venueEpoch
        + Number(resolved.subjectClearanceEpoch);

      const isolation = deriveGatewayIsolationKeys({
        provider: platformProvider,
        workspaceId,
        subjectAccountId: resolved.account.id,
        identityLinkId: resolved.link.id,
        venueKind,
        venueExternalId,
        clearanceEpoch,
      });

      const obo = await gatewayOboService.mintOboToken(client, {
        gatewayServiceId,
        gatewayPrincipalId,
        sourceCredentialId: gatewayCredentialId,
        sourceGatewayScopes: gatewayScopes,
        installationId: String(inst.id),
        subjectAccountId: resolved.account.id,
        subjectRole: resolved.account.role,
        identityLinkId: resolved.link.id,
        venueBindingId: venueClearance.venueBindingId,
        platformProvider,
        workspaceId,
        venueKind: venueKind as GatewayVenueKind,
        venueExternalId,
        venueClearanceScopes: venueClearance.clearanceScopes,
        projectFilterIds: venueClearance.projectFilterIds,
        clearanceEpoch,
        ttlSeconds: body.ttlSeconds,
        sessionIsolationKey: isolation.sessionIsolationKey,
        subjectHandle: resolved.account.handle,
        redeliveryUntil: new Date(Date.now() + 300_000),
      });

      await client.query(
        `UPDATE gateway_event_dedup
            SET minted_obo_credential_id = $1
          WHERE platform_provider = $2 AND workspace_id = $3 AND event_id = $4`,
        [obo.credentialId, platformProvider, workspaceId, eventId],
      );

      await client.query('COMMIT');
      return {
        success: true,
        verified: true,
        state: 'VERIFIED',
        subject: { accountPrincipalId: resolved.account.id, handle: resolved.account.handle },
        identityLinkId: resolved.link.id,
        venueClearance: {
          venueBindingId: venueClearance.venueBindingId,
          venueKind,
          venueExternalId,
          clearanceScopes: venueClearance.clearanceScopes,
          projectFilterIds: venueClearance.projectFilterIds,
          effectiveScopes: obo.scopes,
        },
        isolation,
        obo: {
          token: obo.oboToken,
          credentialId: obo.credentialId,
          keyId: obo.keyId,
          expiresAt: obo.expiresAt,
          scopes: obo.scopes,
          projectFilterIds: obo.projectFilterIds,
          venueRef: obo.venueRef,
        },
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async inspectChallenge(challengeId: string, urlSecret: unknown, accountPrincipalId: string): Promise<Record<string, unknown>> {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(challengeId)) throw new GatewayError(400, 'INVALID_ID', 'challengeId must be a valid UUID');
    if (typeof urlSecret !== 'string' || !URL_SECRET_PATTERN.test(urlSecret)) {
      throw new GatewayError(403, 'GATEWAY_CHALLENGE_SECRET_INVALID', 'Invalid challenge secret');
    }
    const r = await pool.query(
      `SELECT c.id, c.platform_provider, c.workspace_id, c.external_user_id,
              c.external_handle_hint, c.venue_kind, c.venue_external_id,
              c.url_secret_sha256, c.state, c.expires_at,
              gi.workspace_name_hint, s.slug AS gateway_slug, s.name AS gateway_name
         FROM gateway_verification_challenges c
         JOIN gateway_installations gi ON gi.id = c.installation_id
         JOIN services s ON s.id = c.gateway_service_id
        WHERE c.id = $1`,
      [challengeId],
    );
    const ch = r.rows[0];
    if (!ch || ch.state !== 'pending_browser' || new Date(ch.expires_at).getTime() <= Date.now()) {
      throw new GatewayError(404, 'GATEWAY_CHALLENGE_NOT_FOUND', 'Verification challenge not found or expired');
    }
    if (!equalHex(sha256Hex(urlSecret), String(ch.url_secret_sha256))) {
      throw new GatewayError(403, 'GATEWAY_CHALLENGE_SECRET_INVALID', 'Verification secret mismatch');
    }
    const acc = await pool.query(
      'SELECT id, kind, status, terminated_at, parent_principal_id, legacy_identity FROM principals WHERE id = $1',
      [accountPrincipalId],
    );
    const subj = acc.rows[0];
    if (!subj || subj.kind !== 'human' || subj.status !== 'active' || subj.terminated_at !== null
      || subj.parent_principal_id !== null || subj.legacy_identity) {
      throw new GatewayError(403, 'ACCOUNT_REQUIRED', 'An active human Account login session is required');
    }
    return {
      challengeId: String(ch.id),
      state: String(ch.state),
      platformProvider: String(ch.platform_provider),
      workspaceId: String(ch.workspace_id),
      workspaceNameHint: ch.workspace_name_hint ? String(ch.workspace_name_hint) : null,
      externalUserId: String(ch.external_user_id),
      externalHandleHint: ch.external_handle_hint ? String(ch.external_handle_hint) : null,
      venueKind: String(ch.venue_kind),
      venueExternalId: String(ch.venue_external_id),
      gatewaySlug: String(ch.gateway_slug),
      gatewayName: String(ch.gateway_name),
      expiresAt: new Date(ch.expires_at).toISOString(),
    };
  }

  async approveBrowser(
    challengeId: string,
    urlSecret: unknown,
    accountPrincipalId: string,
    accountHandle: string,
    sessionId: string,
    stepUpToken: unknown,
  ): Promise<{ challengeId: string; confirmCode: string; expiresAt: string; state: 'pending_chat_confirm' }> {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(challengeId)) throw new GatewayError(400, 'INVALID_ID', 'challengeId must be a valid UUID');
    if (typeof urlSecret !== 'string' || !URL_SECRET_PATTERN.test(urlSecret)) {
      throw new GatewayError(403, 'GATEWAY_CHALLENGE_SECRET_INVALID', 'Invalid verification secret');
    }
    if (typeof stepUpToken !== 'string' || !stepUpToken.trim()) {
      throw new GatewayError(403, 'STEP_UP_REQUIRED', 'A fresh step-up token is required to approve linking');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const acc = await client.query(
        'SELECT id, kind, status, terminated_at, parent_principal_id, legacy_identity FROM principals WHERE id = $1 FOR SHARE',
        [accountPrincipalId],
      );
      const subj = acc.rows[0];
      if (!subj || subj.kind !== 'human' || subj.status !== 'active' || subj.terminated_at !== null
        || subj.parent_principal_id !== null || subj.legacy_identity) {
        throw new GatewayError(403, 'ACCOUNT_REQUIRED', 'An active human Account login session is required');
      }

      const locked = await client.query('SELECT * FROM gateway_verification_challenges WHERE id = $1 FOR UPDATE', [challengeId]);
      const ch = locked.rows[0];
      if (!ch || ch.state !== 'pending_browser' || new Date(ch.expires_at).getTime() <= Date.now()) {
        throw new GatewayError(404, 'GATEWAY_CHALLENGE_NOT_FOUND', 'Verification challenge not found or expired');
      }
      if (!equalHex(sha256Hex(urlSecret), String(ch.url_secret_sha256))) {
        throw new GatewayError(403, 'GATEWAY_CHALLENGE_SECRET_INVALID', 'Verification secret mismatch');
      }

      const consumed = await stepUpService.consume(client, {
        token: stepUpToken.trim(),
        principalId: accountPrincipalId,
        action: 'gateway.identity.link',
        targetId: challengeId.toLowerCase(),
      });

      const confirmCode = generateCrockfordConfirmCode();
      const updated = await client.query(
        `UPDATE gateway_verification_challenges
            SET state = 'pending_chat_confirm', account_principal_id = $2, confirm_code_sha256 = $3,
                browser_approved_at = NOW(), browser_session_id = $4
          WHERE id = $1 RETURNING expires_at`,
        [challengeId, accountPrincipalId, sha256Hex(confirmCode), sessionId || null],
      );

      await auditService.record({
        action: 'gateway.verification.browser_approved',
        actor: { principalId: accountPrincipalId, handle: accountHandle, authMethod: 'session' },
        resourceType: 'gateway_verification_challenge',
        resourceId: challengeId,
        metadata: {
          platformProvider: ch.platform_provider,
          workspaceId: ch.workspace_id,
          externalUserId: ch.external_user_id,
          stepUpTokenId: consumed.tokenId,
          stepUpMethod: consumed.method,
        },
      }, client);

      await client.query('COMMIT');
      return {
        challengeId,
        confirmCode,
        expiresAt: new Date(updated.rows[0].expires_at).toISOString(),
        state: 'pending_chat_confirm',
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async confirmLink(
    gatewayServiceId: string,
    gatewayPrincipalId: string,
    gatewayCredentialId: string,
    body: { challengeId?: unknown; platformProvider?: unknown; workspaceId?: unknown; externalUserId?: unknown; confirmCode?: unknown },
  ): Promise<{ confirmed: true; identityLinkId: string; accountPrincipalId: string }> {
    assertGatewayBorderEnabled();
    const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim().toLowerCase() : '';
    const platformProvider = typeof body.platformProvider === 'string' ? body.platformProvider.trim().toLowerCase() : '';
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
    const externalUserId = typeof body.externalUserId === 'string' ? body.externalUserId.trim() : '';
    const confirmCode = typeof body.confirmCode === 'string' ? body.confirmCode.trim().toUpperCase() : '';

    if (!PROVIDER_PATTERN.test(platformProvider) || !workspaceId || !externalUserId) {
      throw new GatewayError(422, 'INVALID_CONFIRM_INPUT', 'platformProvider, workspaceId, and externalUserId are required');
    }
    // W129 gap 1: the confirmation names its challenge; nothing is inferred from "the newest pending one".
    if (!UUID_PATTERN.test(challengeId)) {
      throw new GatewayError(422, 'INVALID_CONFIRM_INPUT', 'challengeId must be the UUID of the challenge being confirmed');
    }
    if (!TYPED_CONFIRM_CODE_PATTERN.test(confirmCode)) {
      throw new GatewayError(403, 'GATEWAY_CONFIRM_CODE_INVALID', 'Invalid confirmation code');
    }

    const instRes = await pool.query(
      `SELECT id FROM gateway_installations
        WHERE gateway_service_id = $1 AND platform_provider = $2 AND workspace_id = $3 AND revoked_at IS NULL LIMIT 1`,
      [gatewayServiceId, platformProvider, workspaceId],
    );
    if (!instRes.rows[0]) {
      throw new GatewayError(403, 'GATEWAY_INSTALLATION_NOT_BOUND',
        'No active root-bound installation matches this gateway service and workspace');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // W129 gap 1: lock exactly the named challenge. Another gateway's challenge reads as absent.
      const chRes = await client.query(
        `SELECT *, (expires_at <= NOW()) AS is_expired FROM gateway_verification_challenges
          WHERE id = $1 AND gateway_service_id = $2 FOR UPDATE`,
        [challengeId, gatewayServiceId],
      );
      const ch = chRes.rows[0];
      if (!ch) {
        throw new GatewayError(404, 'GATEWAY_CHALLENGE_NOT_FOUND',
          'No browser-approved link verification challenge is waiting for confirmation');
      }
      if (String(ch.platform_provider) !== platformProvider || String(ch.workspace_id) !== workspaceId
        || String(ch.external_user_id) !== externalUserId
        || String(ch.installation_id).toLowerCase() !== String(instRes.rows[0].id).toLowerCase()) {
        throw new GatewayError(409, 'GATEWAY_CHALLENGE_MISMATCH',
          'The named challenge was issued for a different chat user, workspace or installation');
      }
      if (ch.state !== 'pending_chat_confirm' || !ch.account_principal_id || !ch.confirm_code_sha256) {
        throw new GatewayError(404, 'GATEWAY_CHALLENGE_NOT_FOUND',
          'No browser-approved link verification challenge is waiting for confirmation');
      }
      if (ch.is_expired === true) {
        throw new GatewayError(410, 'GATEWAY_CHALLENGE_EXPIRED', 'The named verification challenge has expired');
      }

      if (Number(ch.confirm_attempts) >= GATEWAY_CHALLENGE_MAX_ATTEMPTS) {
        await client.query("UPDATE gateway_verification_challenges SET state = 'cancelled' WHERE id = $1", [ch.id]);
        await client.query('COMMIT');
        throw new GatewayError(429, 'GATEWAY_CONFIRM_ATTEMPTS_EXCEEDED', 'Maximum confirmation code attempts exceeded');
      }

      const presentedHash = sha256Hex(confirmCode);
      if (!equalHex(presentedHash, String(ch.confirm_code_sha256))) {
        const nextAttempts = Number(ch.confirm_attempts) + 1;
        await client.query(
          `UPDATE gateway_verification_challenges
              SET confirm_attempts = $2::int,
                  state = CASE WHEN $2::int >= $3::int THEN 'cancelled' ELSE state END
            WHERE id = $1`,
          [ch.id, nextAttempts, GATEWAY_CHALLENGE_MAX_ATTEMPTS],
        );
        await client.query('COMMIT');
        throw new GatewayError(403, 'GATEWAY_CONFIRM_CODE_INVALID', 'Confirmation code does not match');
      }

      const acc = await client.query(
        'SELECT id, handle, kind, status, terminated_at, parent_principal_id, legacy_identity FROM principals WHERE id = $1 FOR SHARE',
        [ch.account_principal_id],
      );
      const subj = acc.rows[0];
      if (!subj || subj.kind !== 'human' || subj.status !== 'active' || subj.terminated_at !== null
        || subj.parent_principal_id !== null || subj.legacy_identity) {
        throw new GatewayError(409, 'GATEWAY_SUBJECT_UNAVAILABLE', 'Account cannot be linked');
      }

      const link = await identityLinkService.establishPlatformProven({
        accountPrincipalId: String(subj.id),
        platformProvider,
        workspaceId,
        externalUserId,
        externalHandleHint: ch.external_handle_hint ? String(ch.external_handle_hint) : null,
        establishedByPrincipalId: String(subj.id),
      }, client);

      await client.query(
        `UPDATE gateway_verification_challenges
            SET state = 'confirmed', confirmed_at = NOW(), resulting_identity_link_id = $2
          WHERE id = $1`,
        [ch.id, link.id],
      );

      // W129 gap 3: the gateway completed the chat side with its own key, so the gateway is the actor;
      // the linked Account (who approved the browser side, audited separately) goes in metadata.
      const gw = await client.query('SELECT handle FROM principals WHERE id = $1', [gatewayPrincipalId]);
      await auditService.record({
        action: 'gateway.identity_link.confirmed',
        actor: {
          principalId: gatewayPrincipalId,
          handle: gw.rows[0]?.handle ? String(gw.rows[0].handle) : `gateway:${gatewayServiceId}`,
          authMethod: 'principal_api_key',
          credentialId: gatewayCredentialId,
        },
        resourceType: 'identity_link',
        resourceId: link.id,
        metadata: {
          gatewayServiceId,
          gatewayPrincipalId,
          challengeId: ch.id,
          platformProvider,
          workspaceId,
          externalUserId,
          subjectAccountId: String(subj.id),
          subjectHandle: String(subj.handle),
        },
      }, client);

      await client.query('COMMIT');
      return { confirmed: true, identityLinkId: link.id, accountPrincipalId: String(subj.id) };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async getChallengeStatusForGateway(
    challengeId: string,
    gatewayServiceId: string,
  ): Promise<{ challengeId: string; state: string; expiresAt: string; confirmedAt: string | null }> {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(challengeId)) throw new GatewayError(400, 'INVALID_ID', 'challengeId must be a valid UUID');
    const r = await pool.query(
      'SELECT id, state, expires_at, confirmed_at FROM gateway_verification_challenges WHERE id = $1 AND gateway_service_id = $2',
      [challengeId, gatewayServiceId],
    );
    const ch = r.rows[0];
    if (!ch) throw new GatewayError(404, 'GATEWAY_CHALLENGE_NOT_FOUND', 'Verification challenge not found');
    const expired = new Date(ch.expires_at).getTime() <= Date.now()
      && (ch.state === 'pending_browser' || ch.state === 'pending_chat_confirm');
    return {
      challengeId: String(ch.id),
      state: expired ? 'expired' : String(ch.state),
      expiresAt: new Date(ch.expires_at).toISOString(),
      confirmedAt: ch.confirmed_at ? new Date(ch.confirmed_at).toISOString() : null,
    };
  }
}

export const gatewayVerificationService = new GatewayVerificationService();
