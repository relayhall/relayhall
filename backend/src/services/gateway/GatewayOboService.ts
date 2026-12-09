/**
 * GatewayOboService — short-lived On-Behalf-Of (`rhob_...`) token minting,
 * per-call live 8-table + epoch + intersection acceptance, locked transaction
 * re-resolution (`resolveFreshOboActor`), and 5-way instant cascade revocation.
 */
import type { PoolClient } from 'pg';
import { pool } from '../../db/connection';
import type { AuthorizationActor, DelegationActorLink } from '../AuthorizationService';
import { evaluateCredentialAcceptance } from '../../utils/credentialAcceptance';
import { scopesForRole } from '../../utils/identityScopes';
import { auditService } from '../AuditService';
import type { GatewayOboContext, GatewayVenueKind } from '../../utils/gatewayOboContext';
import {
  GATEWAY_WORK_PLANE_SCOPES,
  GatewayError,
  OBO_TOKEN_PATTERN,
  UUID_PATTERN,
  assertGatewayBorderEnabled,
  clampOboTtlSeconds,
  deriveOpaqueSubjectRef,
  equalHex,
  generateOboToken,
  gatewaySourceAuthority,
  intersectGatewayScopes,
  oboKeyIdFromSecret,
  sha256Hex,
  venueObjectsCapFor,
} from './GatewaySecurity';
import type { AuditActor } from '../AuditService';

type Queryable = Pick<PoolClient, 'query'>;

function parseScopesJson(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseUuidArray(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw.map((v) => String(v).toLowerCase());
  return null;
}

/** The scopes half of a principal's own expression: 'parent', an explicit list, or null (no authority). */
function parseOwnScopes(raw: unknown): 'parent' | string[] | null {
  let expr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      expr = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!expr || typeof expr !== 'object') return null;
  const scopes = (expr as { scopes?: unknown }).scopes;
  if (scopes === 'parent') return 'parent';
  if (Array.isArray(scopes)) return scopes.filter((v): v is string => typeof v === 'string');
  return null;
}

function sameId(a: unknown, b: unknown): boolean {
  return a !== null && a !== undefined && b !== null && b !== undefined
    && String(a).toLowerCase() === String(b).toLowerCase();
}

/** W129 gap 2 + F8 v1.1: every joined row (including gvb.installation_id & broker audience) matches the OBO credential. */
function oboBindingConsistent(row: any): boolean {
  const provider = String(row.platform_provider);
  const workspace = String(row.workspace_id);
  if (!sameId(row.il_account_id, row.subject_account_id)) return false;
  if (row.il_link_kind !== 'platform') return false;
  if (String(row.il_platform_provider) !== provider || String(row.il_workspace_id) !== workspace) return false;
  if (!sameId(row.gi_gateway_service_id, row.gateway_service_id)) return false;
  if (String(row.gi_platform_provider) !== provider || String(row.gi_workspace_id) !== workspace) return false;
  if (row.gvb_id && (
    String(row.gvb_platform_provider) !== provider
    || String(row.gvb_workspace_id) !== workspace
    || !sameId(row.gvb_installation_id, row.installation_id)
  )) return false;
  if (!sameId(row.src_principal_id, row.gw_p_id)) return false;
  if (row.audience_kind === 'broker') {
    if (!row.gba_id || row.gba_revoked_at !== null) return false;
    if (!sameId(row.gba_broker_service_id, row.audience_service_id)) return false;
    if (!sameId(row.gba_gateway_service_id, row.gateway_service_id)) return false;
    if (!sameId(row.gba_installation_id, row.installation_id)) return false;
  }
  return true;
}

export interface AcceptedGatewayObo {
  credentialId: string;
  keyId: string | null;
  subjectPrincipal: {
    id: string;
    handle: string;
    displayName: string | null;
    kind: 'human';
    role: 'user';
    status: 'active';
    parentPrincipalId: null;
    legacyIdentity: false;
  };
  subjectAccountRole: string | null;
  scopesInForce: string[];
  delegationLinks: DelegationActorLink[];
  oboContext: GatewayOboContext;
  gatewayPrincipalId: string;
  gatewayServiceId: string;
  sourceCredentialId: string;
  expiresAt: string | null;
}

const LIVE_OBO_SELECT = `
  SELECT
    pc.id AS pc_id, pc.key_id AS pc_key_id, pc.credential_type AS pc_type,
    pc.secret_hash AS pc_secret_hash, pc.scopes AS pc_scopes, pc.metadata AS pc_metadata,
    pc.expires_at AS pc_expires_at, pc.revoked_at AS pc_revoked_at, pc.grace_until AS pc_grace_until,
    goc.source_credential_id, goc.gateway_service_id, goc.installation_id,
    goc.subject_account_id, goc.identity_link_id, goc.venue_binding_id,
    goc.platform_provider, goc.workspace_id, goc.venue_kind, goc.venue_external_id,
    goc.project_filter_ids AS goc_project_filter_ids, goc.clearance_epoch AS goc_clearance_epoch,
    goc.audience_kind, goc.audience_service_id, goc.broker_audience_id, goc.first_used_at,
    src_pc.id AS src_id, src_pc.scopes AS src_scopes, src_pc.narrowed_scopes AS src_narrowed_scopes,
    src_pc.expires_at AS src_expires_at, src_pc.revoked_at AS src_revoked_at,
    src_pc.credential_type AS src_type, src_pc.key_id AS src_key_id, src_pc.secret_hash AS src_secret_hash,
    src_pc.grace_until AS src_grace_until, src_pc.transport AS src_transport,
    src_pc.principal_id AS src_principal_id,
    gw_p.id AS gw_p_id, gw_p.status AS gw_p_status, gw_p.legacy_identity AS gw_p_legacy,
    gw_p.owner_control_account_id AS gw_p_owner_control, gw_p.own_expression AS gw_p_own_expression,
    owner_p.id AS owner_id, owner_p.role AS owner_role, owner_p.status AS owner_status,
    owner_p.terminated_at AS owner_terminated_at, owner_p.parent_principal_id AS owner_parent_id,
    s.id AS svc_id, s.slug AS svc_slug, s.kind AS svc_kind, s.status AS svc_status, s.retired_at AS svc_retired_at,
    gi.id AS gi_id, gi.revoked_at AS gi_revoked_at, gi.gateway_service_id AS gi_gateway_service_id,
    gi.platform_provider AS gi_platform_provider, gi.workspace_id AS gi_workspace_id,
    subj_p.id AS subj_id, subj_p.handle AS subj_handle, subj_p.display_name AS subj_display_name,
    subj_p.kind AS subj_kind, subj_p.role AS subj_role, subj_p.status AS subj_status,
    subj_p.terminated_at AS subj_terminated_at, subj_p.legacy_identity AS subj_legacy,
    subj_p.parent_principal_id AS subj_parent_id, subj_p.clearance_epoch AS subj_epoch,
    il.id AS il_id, il.state AS il_state, il.revoked_at AS il_revoked_at, il.clearance_epoch AS il_epoch,
    il.account_principal_id AS il_account_id, il.link_kind AS il_link_kind,
    il.platform_provider AS il_platform_provider, il.workspace_id AS il_workspace_id,
    gvb.id AS gvb_id, gvb.installation_id AS gvb_installation_id,
    gvb.revoked_at AS gvb_revoked_at, gvb.clearance_scopes AS gvb_scopes,
    gvb.platform_provider AS gvb_platform_provider, gvb.workspace_id AS gvb_workspace_id,
    gvb.project_filter_ids AS gvb_project_filter_ids, gvb.clearance_epoch AS gvb_epoch,
    gba.id AS gba_id, gba.revoked_at AS gba_revoked_at,
    gba.broker_service_id AS gba_broker_service_id, gba.introspector_service_id AS gba_introspector_service_id,
    gba.gateway_service_id AS gba_gateway_service_id, gba.installation_id AS gba_installation_id,
    gba.relevant_group_ids AS gba_relevant_group_ids,
    gba.venue_selector_map AS gba_venue_selector_map, gba.gateway_selector_map AS gba_gateway_selector_map,
    gba.subject_selector_mode AS gba_subject_selector_mode,
    gvw.muted_reason AS gvw_muted_reason, gvw.surplus_member_count AS gvw_surplus_member_count,
    gvw.override_until AS gvw_override_until, gvw.last_checked_at AS gvw_last_checked_at,
    gvw.last_acknowledged_epoch AS gvw_last_acked_epoch
  FROM principal_credentials pc
  JOIN gateway_obo_credentials goc ON goc.credential_id = pc.id
  JOIN principal_credentials src_pc ON src_pc.id = goc.source_credential_id
  JOIN principals gw_p ON gw_p.id = pc.principal_id
  LEFT JOIN principals owner_p ON owner_p.id = gw_p.parent_principal_id
  JOIN services s ON s.id = goc.gateway_service_id AND s.principal_id = gw_p.id
  JOIN gateway_installations gi ON gi.id = goc.installation_id
  JOIN principals subj_p ON subj_p.id = goc.subject_account_id
  JOIN identity_links il ON il.id = goc.identity_link_id
  LEFT JOIN gateway_venue_bindings gvb ON gvb.id = goc.venue_binding_id
  LEFT JOIN gateway_broker_audiences gba ON gba.id = goc.broker_audience_id
  LEFT JOIN gateway_venue_watchdog_state gvw ON gvw.venue_binding_id = gvb.id
`;

export class GatewayOboService {
  async mintOboToken(
    client: PoolClient,
    input: {
      gatewayServiceId: string;
      gatewayPrincipalId: string;
      sourceCredentialId: string;
      sourceGatewayScopes: string[];
      installationId: string;
      subjectAccountId: string;
      subjectRole: string | null;
      identityLinkId: string;
      venueBindingId: string | null;
      platformProvider: string;
      workspaceId: string;
      venueKind: GatewayVenueKind;
      venueExternalId: string;
      venueClearanceScopes: string[];
      projectFilterIds: string[] | null;
      clearanceEpoch: number;
      ttlSeconds?: unknown;
      sessionIsolationKey: string;
      subjectHandle: string;
      redeliveryUntil?: Date | null;
    },
  ) {
    assertGatewayBorderEnabled();
    const subjectScopes = scopesForRole(input.subjectRole);
    const effectiveScopes = intersectGatewayScopes({
      venueScopes: input.venueClearanceScopes,
      subjectScopes,
      sourceGatewayScopes: input.sourceGatewayScopes,
    });
    return this.insertOboCredentialWithin(client, {
      ...input,
      effectiveScopes,
    });
  }

  async mintExchangedOboToken(input: {
    subjectOboToken: string;
    callingGatewayServiceId: string;
    callingSourceCredentialId: string;
    callingSourceScopes: string[];
    requestedScopes?: string[] | null;
    audience?: unknown;
    ttlSeconds?: unknown;
  }) {
    assertGatewayBorderEnabled();
    const accepted = await this.acceptGatewayOboCredential(input.subjectOboToken, 'api');
    if (accepted.gatewayServiceId.toLowerCase() !== input.callingGatewayServiceId.toLowerCase()) {
      throw new GatewayError(403, 'GATEWAY_OBO_MISMATCH', 'Subject token does not belong to the calling gateway service');
    }
    const baseSet = new Set(accepted.scopesInForce);
    const callingSet = new Set(input.callingSourceScopes);
    const intersectedBase = accepted.scopesInForce.filter((s) => callingSet.has(s));
    let targetScopes = intersectedBase;
    if (input.requestedScopes && input.requestedScopes.length > 0) {
      const unknownOrDisallowed = input.requestedScopes.filter((s) => !baseSet.has(s) || !callingSet.has(s));
      if (unknownOrDisallowed.length > 0) {
        throw new GatewayError(400, 'INVALID_SCOPE', 'Requested scope exceeds current clearance');
      }
      targetScopes = input.requestedScopes.filter((s, i, a) => a.indexOf(s) === i);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const liveRes = await client.query(
        `${LIVE_OBO_SELECT} WHERE pc.id = $1 AND pc.credential_type = 'obo_token' FOR SHARE OF subj_p, gw_p, pc`,
        [accepted.credentialId],
      );
      const row = liveRes.rows[0];
      if (!row) throw new GatewayError(401, 'INVALID_OBO_CREDENTIAL', 'Subject OBO token is no longer active');
      const liveAccepted = this.evaluateJoinedRow(row, 'api');
      const liveSet = new Set(liveAccepted.scopesInForce);
      const effectiveScopes = targetScopes.filter((s) => liveSet.has(s));
      let audienceKind: 'board' | 'broker' = 'board';
      let audienceServiceId: string | null = null;
      let brokerAudienceId: string | null = null;
      const rawAudience = typeof input.audience === 'string' ? input.audience.trim() : '';
      if (rawAudience && rawAudience.toLowerCase() !== 'board') {
        const lowerAud = rawAudience.toLowerCase();
        const svcClause = UUID_PATTERN.test(lowerAud) ? 'bs.id = $1' : 'bs.slug = $1';
        const audRes = await client.query(
          `SELECT gba.id AS gba_id, bs.id AS broker_service_id
             FROM services bs
             JOIN gateway_broker_audiences gba ON gba.broker_service_id = bs.id
            WHERE ${svcClause}
              AND bs.status <> 'retired' AND bs.retired_at IS NULL AND bs.kind <> 'gateway'
              AND gba.gateway_service_id = $2
              AND gba.installation_id = $3
              AND gba.revoked_at IS NULL
            LIMIT 1`,
          [lowerAud, liveAccepted.gatewayServiceId, liveAccepted.oboContext.installationId],
        );
        if (audRes.rows.length === 0) {
          await auditService.record({
            action: 'gateway.obo.exchange_refused',
            actor: {
              principalId: liveAccepted.gatewayPrincipalId,
              handle: String(row.gw_p_id),
              authMethod: 'principal_api_key',
              credentialId: input.callingSourceCredentialId,
            },
            resourceType: 'service',
            resourceId: UUID_PATTERN.test(lowerAud) ? lowerAud : null,
            metadata: {
              gatewayServiceId: liveAccepted.gatewayServiceId,
              installationId: liveAccepted.oboContext.installationId,
              requestedAudience: rawAudience,
            },
          }, client);
          await client.query('COMMIT');
          throw new GatewayError(403, 'GATEWAY_AUDIENCE_NOT_ENTITLED',
            'Gateway installation is not entitled to mint OBO tokens for the requested broker audience');
        }
        audienceKind = 'broker';
        audienceServiceId = String(audRes.rows[0].broker_service_id);
        brokerAudienceId = String(audRes.rows[0].gba_id);
      }

      const liveEpoch = Number(row.il_epoch) + (row.gvb_id ? Number(row.gvb_epoch) : 0) + Number(row.subj_epoch);
      const sessionIso = typeof row.pc_metadata?.sessionIsolationKey === 'string'
        ? row.pc_metadata.sessionIsolationKey
        : `gw_exch_${liveAccepted.credentialId}`;
      const minted = await this.insertOboCredentialWithin(client, {
        gatewayServiceId: liveAccepted.gatewayServiceId,
        gatewayPrincipalId: liveAccepted.gatewayPrincipalId,
        sourceCredentialId: input.callingSourceCredentialId,
        installationId: liveAccepted.oboContext.installationId,
        subjectAccountId: liveAccepted.subjectPrincipal.id,
        identityLinkId: liveAccepted.oboContext.identityLinkId,
        venueBindingId: liveAccepted.oboContext.venueBindingId,
        platformProvider: liveAccepted.oboContext.platformProvider,
        workspaceId: liveAccepted.oboContext.workspaceId,
        venueKind: liveAccepted.oboContext.venueKind,
        venueExternalId: liveAccepted.oboContext.venueExternalId,
        projectFilterIds: liveAccepted.oboContext.projectFilterIds,
        clearanceEpoch: liveEpoch,
        ttlSeconds: input.ttlSeconds,
        sessionIsolationKey: sessionIso,
        subjectHandle: liveAccepted.subjectPrincipal.handle,
        effectiveScopes,
        audienceKind,
        audienceServiceId,
        brokerAudienceId,
      });
      await client.query('COMMIT');
      return { ...minted, sessionIsolationKey: sessionIso, audienceKind, audienceServiceId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async insertOboCredentialWithin(
    client: PoolClient,
    input: {
      gatewayServiceId: string;
      gatewayPrincipalId: string;
      sourceCredentialId: string;
      installationId: string;
      subjectAccountId: string;
      identityLinkId: string;
      venueBindingId: string | null;
      platformProvider: string;
      workspaceId: string;
      venueKind: GatewayVenueKind;
      venueExternalId: string;
      projectFilterIds: string[] | null;
      clearanceEpoch: number;
      ttlSeconds?: unknown;
      sessionIsolationKey: string;
      subjectHandle: string;
      effectiveScopes: string[];
      audienceKind?: 'board' | 'broker';
      audienceServiceId?: string | null;
      brokerAudienceId?: string | null;
      redeliveryUntil?: Date | null;
    },
  ) {
    // W129 gap 2 at the write: the link the token will carry is the subject's own proven platform link
    // in this workspace, and the installation is this gateway's live binding of that workspace.
    const binding = await client.query(
      `SELECT il.account_principal_id, il.link_kind, il.state, il.revoked_at,
              il.platform_provider AS il_provider, il.workspace_id AS il_workspace,
              gi.gateway_service_id, gi.platform_provider AS gi_provider, gi.workspace_id AS gi_workspace,
              gi.revoked_at AS gi_revoked_at, gw_p.handle AS gw_handle
         FROM identity_links il, gateway_installations gi, principals gw_p
        WHERE il.id = $1 AND gi.id = $2 AND gw_p.id = $3`,
      [input.identityLinkId, input.installationId, input.gatewayPrincipalId],
    );
    const b = binding.rows[0];
    if (!b
      || !sameId(b.account_principal_id, input.subjectAccountId)
      || b.link_kind !== 'platform' || b.state !== 'proven' || b.revoked_at !== null
      || String(b.il_provider) !== input.platformProvider || String(b.il_workspace) !== input.workspaceId
      || !sameId(b.gateway_service_id, input.gatewayServiceId) || b.gi_revoked_at !== null
      || String(b.gi_provider) !== input.platformProvider || String(b.gi_workspace) !== input.workspaceId) {
      throw new GatewayError(409, 'GATEWAY_OBO_BINDING_MISMATCH',
        'The identity link or installation does not match the requested OBO subject and workspace');
    }

    const gwLimit = Math.max(1, Number(process.env.RELAYHALL_GATEWAY_MINT_LIMIT_PER_MIN ?? 60));
    const subjLimit = Math.max(1, Number(process.env.RELAYHALL_GATEWAY_SUBJECT_MINT_LIMIT_PER_MIN ?? 20));
    const rateKeys: Array<[string, number]> = [
      [`gw:${input.gatewayServiceId}`, gwLimit],
      [`subj:${input.gatewayServiceId}:${input.subjectAccountId}`, subjLimit],
    ];
    for (const [rateKey, limit] of rateKeys) {
      const rateRes = await client.query(
        `INSERT INTO gateway_mint_rate (rate_key, window_started_at, mints)
         VALUES ($1, NOW(), 1)
         ON CONFLICT (rate_key) DO UPDATE
           SET window_started_at = CASE
                 WHEN gateway_mint_rate.window_started_at <= NOW() - INTERVAL '60 seconds' THEN NOW()
                 ELSE gateway_mint_rate.window_started_at
               END,
               mints = CASE
                 WHEN gateway_mint_rate.window_started_at <= NOW() - INTERVAL '60 seconds' THEN 1
                 ELSE gateway_mint_rate.mints + 1
               END
         RETURNING mints`,
        [rateKey],
      );
      if (Number(rateRes.rows[0]?.mints ?? 0) > limit) {
        throw new GatewayError(429, 'GATEWAY_MINT_RATE_LIMIT', 'Gateway OBO mint rate limit exceeded');
      }
    }

    const ttl = clampOboTtlSeconds(input.ttlSeconds);
    const rawToken = generateOboToken();
    const keyId = oboKeyIdFromSecret();
    const secretHash = sha256Hex(rawToken);
    const venueRef = `${input.platformProvider}:${input.workspaceId}:${input.venueKind}:${input.venueExternalId}`;

    const credInsert = await client.query(
      `INSERT INTO principal_credentials (
         principal_id, credential_type, key_id, secret_hash, label, scopes, narrowed_scopes,
         expires_at, transport, created_by_principal_id, metadata
       ) VALUES (
         $1, 'obo_token', $2, $3, $4, $5::jsonb, '[]'::jsonb,
         NOW() + make_interval(secs => $6), 'any', $1, $7::jsonb
       ) RETURNING id, expires_at`,
      [
        input.gatewayPrincipalId,
        keyId,
        secretHash,
        `gateway-obo:${input.platformProvider}:${input.venueKind}`,
        JSON.stringify(input.effectiveScopes),
        ttl,
        JSON.stringify({
          gatewayServiceId: input.gatewayServiceId,
          subjectAccountId: input.subjectAccountId,
          venueRef,
          sessionIsolationKey: input.sessionIsolationKey,
        }),
      ],
    );
    const credentialId = String(credInsert.rows[0].id);
    const expiresAt = new Date(credInsert.rows[0].expires_at).toISOString();

    const audienceKind = input.audienceKind ?? 'board';
    const audienceServiceId = audienceKind === 'broker' ? (input.audienceServiceId ?? null) : null;
    const brokerAudienceId = audienceKind === 'broker' ? (input.brokerAudienceId ?? null) : null;

    await client.query(
      `INSERT INTO gateway_obo_credentials (
         credential_id, source_credential_id, gateway_service_id, installation_id,
         subject_account_id, identity_link_id, venue_binding_id,
         platform_provider, workspace_id, venue_kind, venue_external_id,
         project_filter_ids, clearance_epoch, audience_kind, audience_service_id, broker_audience_id, redelivery_until
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::uuid[], $13, $14, $15, $16, $17)`,
      [
        credentialId,
        input.sourceCredentialId,
        input.gatewayServiceId,
        input.installationId,
        input.subjectAccountId,
        input.identityLinkId,
        input.venueBindingId,
        input.platformProvider,
        input.workspaceId,
        input.venueKind,
        input.venueExternalId,
        input.projectFilterIds,
        input.clearanceEpoch,
        audienceKind,
        audienceServiceId,
        brokerAudienceId,
        input.redeliveryUntil ?? null,
      ],
    );

    await auditService.record({
      action: 'gateway.obo.mint',
      // W129 gap 3: the gateway minted the token with its own key, so the gateway is the actor (the audit
      // model: the principal that authenticated, with its credential); the subject goes in metadata.
      actor: {
        principalId: input.gatewayPrincipalId,
        handle: String(b.gw_handle),
        authMethod: 'principal_api_key',
        credentialId: input.sourceCredentialId,
      },
      resourceType: 'credential',
      resourceId: credentialId,
      metadata: {
        gatewayServiceId: input.gatewayServiceId,
        subjectAccountId: input.subjectAccountId,
        subjectHandle: input.subjectHandle,
        sourceCredentialId: input.sourceCredentialId,
        identityLinkId: input.identityLinkId,
        venueBindingId: input.venueBindingId,
        venueRef,
        clearanceEpoch: input.clearanceEpoch,
        scopes: input.effectiveScopes,
        projectFilterIds: input.projectFilterIds,
        ttlSeconds: ttl,
      },
    }, client);

    return {
      oboToken: rawToken,
      credentialId,
      keyId,
      expiresAt,
      scopes: input.effectiveScopes,
      projectFilterIds: input.projectFilterIds,
      venueRef,
      clearanceEpoch: input.clearanceEpoch,
    };
  }

  private evaluateJoinedRow(row: any, transport: 'api' | 'mcp' | 'introspect'): AcceptedGatewayObo {
    if (!row || row.pc_type !== 'obo_token') {
      throw new GatewayError(401, 'INVALID_OBO_CREDENTIAL', 'Invalid gateway OBO credential');
    }
    const oboAcceptance = evaluateCredentialAcceptance({
      credentialType: row.pc_type === 'obo_token' ? 'api_key' : row.pc_type,
      keyId: row.pc_key_id,
      secretHash: row.pc_secret_hash,
      revokedAt: row.pc_revoked_at,
      expiresAt: row.pc_expires_at,
      graceUntil: row.pc_grace_until,
      principalStatus: String(row.gw_p_status),
    });
    if (!oboAcceptance.ok) {
      throw new GatewayError(401, oboAcceptance.denial, `Gateway OBO credential rejected (${oboAcceptance.denial})`);
    }
    const srcAcceptance = evaluateCredentialAcceptance({
      credentialType: row.src_type,
      keyId: row.src_key_id,
      secretHash: row.src_secret_hash,
      revokedAt: row.src_revoked_at,
      expiresAt: row.src_expires_at,
      graceUntil: row.src_grace_until,
      principalStatus: String(row.gw_p_status),
    });
    if (!srcAcceptance.ok) {
      throw new GatewayError(401, 'GATEWAY_SOURCE_CREDENTIAL_REVOKED', 'Gateway source credential is no longer active');
    }
    if (
      row.gw_p_legacy
      || row.gw_p_owner_control !== null
      || row.svc_kind !== 'gateway'
      || row.svc_status !== 'published'
      || row.svc_retired_at !== null
      || row.gi_revoked_at !== null
    ) {
      throw new GatewayError(401, 'GATEWAY_SERVICE_UNAVAILABLE', 'Gateway service or installation is no longer active');
    }
    if (
      row.subj_status !== 'active'
      || row.subj_terminated_at !== null
      || row.subj_legacy
      || String(row.subj_kind) !== 'human'
      || row.subj_parent_id !== null
    ) {
      throw new GatewayError(401, 'GATEWAY_SUBJECT_UNAVAILABLE', 'Linked human Account is not active');
    }
    if (row.il_state !== 'proven' || row.il_revoked_at !== null) {
      throw new GatewayError(401, 'GATEWAY_LINK_REVOKED', 'External chat identity link is revoked or not proven');
    }
    if (row.venue_binding_id !== null && (!row.gvb_id || row.gvb_revoked_at !== null)) {
      throw new GatewayError(401, 'GATEWAY_VENUE_REVOKED', 'Venue clearance binding is revoked');
    }
    // W129 gap 2: every row the token names must agree with the token itself. The link is the subject's
    // own platform link in the token's workspace, the installation is the token's gateway's binding of
    // that workspace, the venue binding (if any) is in that workspace, and the source credential is the
    // gateway's own. No constraint ties these rows together, so acceptance does.
    if (!oboBindingConsistent(row)) {
      throw new GatewayError(401, 'GATEWAY_OBO_BINDING_MISMATCH',
        'Gateway OBO credential does not match its identity link, installation or source credential');
    }

    if (transport !== 'introspect' && row.audience_kind === 'broker') {
      throw new GatewayError(403, 'GATEWAY_CLEARANCE_REFUSED',
        'Broker-audience OBO tokens cannot be used on board REST or MCP endpoints');
    }
    if (transport === 'introspect' && row.audience_kind !== 'broker') {
      throw new GatewayError(403, 'GATEWAY_AUDIENCE_MISMATCH',
        'Board-audience OBO tokens cannot be introspected by a broker connector');
    }

    const overrideActive = Boolean(row.gvw_override_until && new Date(row.gvw_override_until).getTime() > Date.now());
    const staleWatchdog = Boolean(
      row.gvw_last_checked_at && (Date.now() - new Date(row.gvw_last_checked_at).getTime() > 24 * 3600 * 1000),
    );
    const epochUnacked = Boolean(
      row.gvb_id && row.gvw_last_acked_epoch !== null && row.gvw_last_acked_epoch !== undefined
      && Number(row.gvw_last_acked_epoch) < Number(row.gvb_epoch),
    );
    if (!overrideActive && (
      row.gvw_muted_reason
      || Number(row.gvw_surplus_member_count ?? 0) > 0
      || staleWatchdog
      || epochUnacked
    )) {
      throw new GatewayError(403, 'GATEWAY_VENUE_MUTED',
        'Gateway venue is muted or awaiting clearance epoch reset acknowledgement');
    }

    const liveVenueEpoch = row.gvb_id ? Number(row.gvb_epoch) : 0;
    const liveClearanceEpoch = Number(row.il_epoch) + liveVenueEpoch + Number(row.subj_epoch);
    if (liveClearanceEpoch !== Number(row.goc_clearance_epoch)) {
      throw new GatewayError(401, 'GATEWAY_OBO_EPOCH_STALE',
        'Gateway OBO clearance epoch is stale; re-verify to obtain a fresh OBO token');
    }

    const storedTokenScopes = parseScopesJson(row.pc_scopes);
    // W129 gap 4: the source credential lends its LIVE authority (credential minus narrowed, within the
    // gateway's own expression and its owning Account), never its raw stored list and never root.
    const ownerLive = Boolean(row.owner_id)
      && row.owner_status === 'active'
      && row.owner_terminated_at === null
      && row.owner_parent_id === null;
    if (!ownerLive) {
      throw new GatewayError(401, 'GATEWAY_SERVICE_UNAVAILABLE', 'Gateway service or installation is no longer active');
    }
    const liveSourceGatewayScopes = gatewaySourceAuthority({
      credentialScopes: parseScopesJson(row.src_scopes),
      narrowedScopes: parseScopesJson(row.src_narrowed_scopes),
      ownScopes: parseOwnScopes(row.gw_p_own_expression),
      ownerAccountScopes: scopesForRole(row.owner_role ? String(row.owner_role) : null),
    });
    const subjectScopes = scopesForRole(row.subj_role ? String(row.subj_role) : null);

    let liveVenueScopes: string[];
    if (row.gvb_id) liveVenueScopes = Array.isArray(row.gvb_scopes) ? row.gvb_scopes.map(String) : [];
    else if (row.venue_kind === 'dm') liveVenueScopes = [...GATEWAY_WORK_PLANE_SCOPES];
    else liveVenueScopes = [];

    const scopesInForce = intersectGatewayScopes({
      venueScopes: liveVenueScopes,
      subjectScopes,
      sourceGatewayScopes: liveSourceGatewayScopes,
      tokenScopes: storedTokenScopes,
    });

    const projectFilterIds = row.gvb_id
      ? parseUuidArray(row.gvb_project_filter_ids)
      : parseUuidArray(row.goc_project_filter_ids);
    const venueObjectsCap = venueObjectsCapFor(projectFilterIds);

    const gwPrincipalId = String(row.gw_p_id);
    const subjId = String(row.subj_id);
    const subjHandle = String(row.subj_handle);
    const venueRef = `${row.platform_provider}:${row.workspace_id}:${row.venue_kind}:${row.venue_external_id}`;

    const gwOboLink: DelegationActorLink = {
      principalId: gwPrincipalId,
      kind: 'service',
      role: null,
      parentPrincipalId: subjId,
      boundTaskId: null,
      legacyIdentity: false,
      ownExpression: { scopes: scopesInForce, objects: venueObjectsCap },
      syntheticOboLink: true,
      venueProjectFilterIds: projectFilterIds,
    };
    const subjectAccountLink: DelegationActorLink = {
      principalId: subjId,
      kind: 'human',
      role: row.subj_role ? String(row.subj_role) : 'user',
      parentPrincipalId: null,
      boundTaskId: null,
      legacyIdentity: false,
      ownExpression: null,
    };

    const oboContext: GatewayOboContext = {
      gatewayServiceId: String(row.svc_id),
      gatewaySlug: String(row.svc_slug),
      gatewayPrincipalId: gwPrincipalId,
      subjectAccountId: subjId,
      subjectHandle: subjHandle,
      credentialId: String(row.pc_id),
      sourceCredentialId: String(row.src_id),
      installationId: String(row.gi_id),
      identityLinkId: String(row.il_id),
      venueBindingId: row.gvb_id ? String(row.gvb_id) : null,
      platformProvider: String(row.platform_provider),
      workspaceId: String(row.workspace_id),
      venueKind: String(row.venue_kind) as GatewayVenueKind,
      venueExternalId: String(row.venue_external_id),
      venueRef,
      projectFilterIds,
      scopesInForce,
      transport: transport === 'mcp' ? 'mcp' : 'api',
    };

    return {
      credentialId: String(row.pc_id),
      keyId: row.pc_key_id ? String(row.pc_key_id) : null,
      subjectPrincipal: {
        id: subjId,
        handle: subjHandle,
        displayName: row.subj_display_name ? String(row.subj_display_name) : null,
        kind: 'human',
        role: 'user',
        status: 'active',
        parentPrincipalId: null,
        legacyIdentity: false,
      },
      subjectAccountRole: row.subj_role ? String(row.subj_role) : null,
      scopesInForce,
      delegationLinks: [gwOboLink, subjectAccountLink],
      oboContext,
      gatewayPrincipalId: gwPrincipalId,
      gatewayServiceId: String(row.svc_id),
      sourceCredentialId: String(row.src_id),
      expiresAt: row.pc_expires_at ? new Date(row.pc_expires_at).toISOString() : null,
    };
  }

  async acceptGatewayOboCredential(rawToken: string, transport: 'api' | 'mcp' = 'api', queryable: Queryable = pool): Promise<AcceptedGatewayObo> {
    assertGatewayBorderEnabled();
    if (!OBO_TOKEN_PATTERN.test(rawToken)) {
      throw new GatewayError(401, 'INVALID_OBO_CREDENTIAL', 'Malformed gateway OBO credential');
    }
    const presentedHash = sha256Hex(rawToken);
    const result = await queryable.query(
      `${LIVE_OBO_SELECT} WHERE pc.credential_type = 'obo_token' AND pc.secret_hash = $1 LIMIT 1`,
      [presentedHash],
    );
    const row = result.rows[0];
    if (!row || !equalHex(presentedHash, String(row.pc_secret_hash ?? ''))) {
      throw new GatewayError(401, 'INVALID_OBO_CREDENTIAL', 'Invalid gateway OBO credential');
    }
    const accepted = this.evaluateJoinedRow(row, transport);
    if (row.first_used_at === null || row.first_used_at === undefined) {
      await queryable.query(
        'UPDATE gateway_obo_credentials SET first_used_at = COALESCE(first_used_at, NOW()) WHERE credential_id = $1 AND first_used_at IS NULL',
        [accepted.credentialId],
      );
    }
    return accepted;
  }

  async introspectOboToken(
    rawToken: string,
    introspectorServiceId: string,
    auditActor: AuditActor,
  ): Promise<
    | { active: false }
    | {
        active: true;
        subject_account_ref: string | null;
        group_ids: string[];
        selectors: { venue: Record<string, unknown>; subject: Record<string, unknown>; gateway: Record<string, unknown> };
        clearance_epoch: number;
        expires_at: string | null;
      }
  > {
    assertGatewayBorderEnabled();
    const recordRefusal = async (reason: string, resourceId: string | null = null) => {
      await auditService.record({
        action: 'gateway.introspect.refused',
        actor: auditActor,
        resourceType: 'credential',
        resourceId,
        metadata: { introspectorServiceId, reason },
      });
      return { active: false as const };
    };

    if (!OBO_TOKEN_PATTERN.test(rawToken)) {
      return recordRefusal('malformed_token');
    }
    const presentedHash = sha256Hex(rawToken);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `${LIVE_OBO_SELECT} WHERE pc.credential_type = 'obo_token' AND pc.secret_hash = $1 LIMIT 1 FOR SHARE OF subj_p, gw_p, pc`,
        [presentedHash],
      );
      const row = result.rows[0];
      if (!row || !equalHex(presentedHash, String(row.pc_secret_hash ?? ''))) {
        await auditService.record({
          action: 'gateway.introspect.refused',
          actor: auditActor,
          resourceType: 'credential',
          resourceId: null,
          metadata: { introspectorServiceId, reason: 'not_found' },
        }, client);
        await client.query('COMMIT');
        return { active: false };
      }

      if (!row.gba_id || row.gba_revoked_at !== null || !sameId(row.gba_introspector_service_id, introspectorServiceId)) {
        await auditService.record({
          action: 'gateway.introspect.refused',
          actor: auditActor,
          resourceType: 'credential',
          resourceId: String(row.pc_id),
          metadata: { introspectorServiceId, reason: 'introspector_not_entitled' },
        }, client);
        await client.query('COMMIT');
        return { active: false };
      }

      let accepted: AcceptedGatewayObo;
      try {
        accepted = this.evaluateJoinedRow(row, 'introspect');
      } catch (err) {
        const reason = err instanceof GatewayError ? err.code : 'evaluation_failed';
        await auditService.record({
          action: 'gateway.introspect.refused',
          actor: auditActor,
          resourceType: 'credential',
          resourceId: String(row.pc_id),
          metadata: { introspectorServiceId, reason },
        }, client);
        await client.query('COMMIT');
        return { active: false };
      }

      await client.query(
        'UPDATE gateway_obo_credentials SET first_used_at = COALESCE(first_used_at, NOW()) WHERE credential_id = $1 AND first_used_at IS NULL',
        [accepted.credentialId],
      );

      const relevantGroups = Array.isArray(row.gba_relevant_group_ids)
        ? row.gba_relevant_group_ids.map((g: unknown) => String(g).toLowerCase())
        : [];
      let groupIds: string[] = [];
      if (relevantGroups.length > 0) {
        const grpRes = await client.query(
          `SELECT gm.group_id::text AS group_id
             FROM group_members gm
             JOIN groups g ON g.id = gm.group_id
             JOIN principals p ON p.id = g.id
            WHERE gm.account_principal_id = $1
              AND gm.group_id = ANY($2::uuid[])
              AND p.status = 'active'
            ORDER BY gm.group_id ASC`,
          [accepted.subjectPrincipal.id, relevantGroups],
        );
        groupIds = grpRes.rows.map((r) => String(r.group_id).toLowerCase());
      }

      const subjectSelectorMode = String(row.gba_subject_selector_mode ?? 'opaque_account_ref');
      const subjectAccountRef = subjectSelectorMode === 'group_intersection_only'
        ? null
        : deriveOpaqueSubjectRef(String(row.audience_service_id), accepted.subjectPrincipal.id);

      await auditService.record({
        action: 'gateway.introspect.served',
        actor: auditActor,
        resourceType: 'credential',
        resourceId: accepted.credentialId,
        metadata: {
          introspectorServiceId,
          brokerServiceId: String(row.audience_service_id),
          brokerAudienceId: String(row.gba_id),
          clearanceEpoch: Number(row.goc_clearance_epoch),
          groupCount: groupIds.length,
        },
      }, client);
      await client.query('COMMIT');

      return {
        active: true,
        subject_account_ref: subjectAccountRef,
        group_ids: groupIds,
        selectors: {
          venue: row.gba_venue_selector_map && typeof row.gba_venue_selector_map === 'object'
            ? row.gba_venue_selector_map as Record<string, unknown>
            : {},
          subject: { mode: subjectSelectorMode },
          gateway: row.gba_gateway_selector_map && typeof row.gba_gateway_selector_map === 'object'
            ? row.gba_gateway_selector_map as Record<string, unknown>
            : {},
        },
        clearance_epoch: Number(row.goc_clearance_epoch),
        expires_at: accepted.expiresAt,
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async resolveFreshOboActor(client: PoolClient, credentialId: string): Promise<AuthorizationActor> {
    assertGatewayBorderEnabled();
    const result = await client.query(
      `${LIVE_OBO_SELECT} WHERE pc.id = $1 AND pc.credential_type = 'obo_token' FOR SHARE OF subj_p, gw_p, pc`,
      [credentialId],
    );
    const row = result.rows[0];
    if (!row) throw new GatewayError(403, 'TASK_REPORT_AUTHORITY_REVOKED', 'Gateway OBO authority is no longer active');
    const accepted = this.evaluateJoinedRow(row, 'api');
    await client.query(
      'UPDATE gateway_obo_credentials SET first_used_at = COALESCE(first_used_at, NOW()) WHERE credential_id = $1 AND first_used_at IS NULL',
      [accepted.credentialId],
    );
    return {
      principalId: accepted.subjectPrincipal.id,
      handle: accepted.subjectPrincipal.handle,
      role: 'agent',
      scopes: accepted.scopesInForce,
      authenticated: true,
      suppressAdministratorArm: true,
      delegation: { links: accepted.delegationLinks },
    };
  }

  private async revokeWhere(client: Queryable, clause: string, params: unknown[]): Promise<number> {
    const r = await client.query(
      `UPDATE principal_credentials pc
          SET revoked_at = COALESCE(pc.revoked_at, NOW()),
              metadata = jsonb_set(COALESCE(pc.metadata, '{}'::jsonb), '{revoke_reason}', to_jsonb($1::text))
         FROM gateway_obo_credentials goc
        WHERE goc.credential_id = pc.id AND pc.revoked_at IS NULL AND ${clause}`,
      params,
    );
    return r.rowCount ?? 0;
  }

  async revokeActiveOboBySubjectWithin(client: Queryable, subjectAccountIds: string | string[], reason: string): Promise<number> {
    const ids = Array.isArray(subjectAccountIds) ? subjectAccountIds : [subjectAccountIds];
    return ids.length ? this.revokeWhere(client, 'goc.subject_account_id = ANY($2::uuid[])', [reason, ids]) : 0;
  }

  async revokeActiveOboByLinkWithin(client: Queryable, identityLinkIds: string | string[], reason: string): Promise<number> {
    const ids = Array.isArray(identityLinkIds) ? identityLinkIds : [identityLinkIds];
    return ids.length ? this.revokeWhere(client, 'goc.identity_link_id = ANY($2::uuid[])', [reason, ids]) : 0;
  }

  async revokeActiveOboByVenueWithin(
    client: Queryable,
    input: { venueBindingId: string; platformProvider: string; workspaceId: string; venueExternalId: string },
    reason: string,
  ): Promise<number> {
    return this.revokeWhere(
      client,
      '(goc.venue_binding_id = $2 OR (goc.platform_provider = $3 AND goc.workspace_id = $4 AND goc.venue_external_id = $5))',
      [reason, input.venueBindingId, input.platformProvider, input.workspaceId, input.venueExternalId],
    );
  }

  async revokeActiveOboByInstallationWithin(client: Queryable, installationId: string, reason: string): Promise<number> {
    return this.revokeWhere(client, 'goc.installation_id = $2', [reason, installationId]);
  }

  async revokeActiveOboByGatewayServiceWithin(client: Queryable, gatewayServiceId: string, reason: string): Promise<number> {
    return this.revokeWhere(client, 'goc.gateway_service_id = $2', [reason, gatewayServiceId]);
  }

  async revokeActiveOboBySourceCredentialWithin(client: Queryable, sourceCredentialId: string, reason: string): Promise<number> {
    return this.revokeWhere(client, 'goc.source_credential_id = $2', [reason, sourceCredentialId]);
  }

  async revokeActiveOboByBrokerAudienceWithin(client: Queryable, brokerAudienceId: string, reason: string): Promise<number> {
    return this.revokeWhere(client, 'goc.broker_audience_id = $2', [reason, brokerAudienceId]);
  }
}

export const gatewayOboService = new GatewayOboService();
