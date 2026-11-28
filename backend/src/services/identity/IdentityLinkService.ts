/**
 * IdentityLinkService — the Identity link (vocabulary A23.2, extending A19.2;
 * design `d95136d7` §6.2; SS-8, SS-24).
 *
 * An Identity link is NOT a credential (AZ-18): it has no secret, no hash and
 * nothing to present, and it authenticates nothing on its own. It RECORDS that
 * a proof happened. That is why one table carries both the SSO and the platform
 * producer under `link_kind` — two tables mapping external identities to
 * Accounts would be two revocation stories, which is the drift class C6
 * doctrine makes unrepresentable.
 *
 * ── WHAT THIS SERVICE DOES *NOT* HAVE TO ENFORCE ──
 *
 * Migration 104 already refuses, at the database boundary and with the
 * application out of the picture: a session referencing a link that is not
 * `proven` AND unrevoked; a `proven -> expected` reversal; a second live link
 * for one `(Identity provider, subject)`; a mixed-arm row. This service is
 * therefore free to be readable, because the invariants do not depend on it
 * being read carefully. That was the point of putting them in the schema.
 *
 * ── THE ONE INVARIANT THAT NEEDS A TRANSACTION ──
 *
 * SS-24: "unlinking a link with a live session either revokes that session in
 * the same transaction or refuses the transition — never leaves it." The
 * deferred constraint trigger makes the second half true for every writer;
 * `unlink` below makes the FIRST half true, so an operator unlinking through
 * the owner plane gets the sessions killed rather than a refusal they cannot
 * act on. Account `disable`/`terminate` reach the same rows through the
 * Account, and the two paths are asserted to agree.
 */
import { PoolClient } from 'pg';
import { pool } from '../../db/connection';
import { auditService, type AuditActor } from '../AuditService';

export type LinkKind = 'sso' | 'platform';
export type LinkState = 'expected' | 'proven';

export class IdentityLinkError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'IdentityLinkError';
  }
}

export interface IdentityLink {
  id: string;
  accountPrincipalId: string;
  linkKind: LinkKind;
  state: LinkState;
  identityProviderId: string | null;
  subject: string | null;
  platformProvider: string | null;
  workspaceId: string | null;
  externalUserId: string | null;
  externalHandleHint: string | null;
  clearanceEpoch: number;
  revokedBy: string | null;
  establishedAt: Date;
  promotedAt: Date | null;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  revokeReason: string | null;
}

const SELECT_COLUMNS = `
  id, account_principal_id, link_kind, state, identity_provider_id, subject,
  platform_provider, workspace_id, external_user_id, external_handle_hint,
  clearance_epoch, revoked_by,
  established_at, promoted_at, last_seen_at, revoked_at, revoke_reason`;

function mapRow(row: Record<string, unknown>): IdentityLink {
  return {
    id: String(row.id),
    accountPrincipalId: String(row.account_principal_id),
    linkKind: row.link_kind as LinkKind,
    state: row.state as LinkState,
    identityProviderId: row.identity_provider_id === null || row.identity_provider_id === undefined
      ? null
      : String(row.identity_provider_id),
    subject: row.subject === null || row.subject === undefined ? null : String(row.subject),
    platformProvider: row.platform_provider === null || row.platform_provider === undefined
      ? null
      : String(row.platform_provider),
    workspaceId: row.workspace_id === null || row.workspace_id === undefined
      ? null
      : String(row.workspace_id),
    externalUserId: row.external_user_id === null || row.external_user_id === undefined
      ? null
      : String(row.external_user_id),
    externalHandleHint: row.external_handle_hint === null || row.external_handle_hint === undefined
      ? null
      : String(row.external_handle_hint),
    clearanceEpoch: row.clearance_epoch !== undefined && row.clearance_epoch !== null ? Number(row.clearance_epoch) : 1,
    revokedBy: row.revoked_by === null || row.revoked_by === undefined ? null : String(row.revoked_by),
    establishedAt: row.established_at as Date,
    promotedAt: (row.promoted_at as Date | null) ?? null,
    lastSeenAt: (row.last_seen_at as Date | null) ?? null,
    revokedAt: (row.revoked_at as Date | null) ?? null,
    revokeReason: (row.revoke_reason as string | null) ?? null,
  };
}

export class IdentityLinkService {
  /**
   * The live link for one `(Identity provider, subject)` pair.
   *
   * The KEY IS THE PAIR (SS-4). A `sub` is unique within an issuer and nowhere
   * else: two Identity providers can emit the same `sub`, and one provider
   * re-cut can re-emit one. Looking up by subject alone would be the defect
   * §6.1 retired the `jwt_subject` vehicle over.
   */
  async findBySubject(identityProviderId: string, subject: string): Promise<IdentityLink | undefined> {
    const result = await pool.query(
      `SELECT ${SELECT_COLUMNS} FROM identity_links
        WHERE link_kind = 'sso' AND identity_provider_id = $1 AND subject = $2 AND revoked_at IS NULL`,
      [identityProviderId, subject],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : undefined;
  }

  async findByAccount(identityProviderId: string, accountPrincipalId: string, queryable: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> } = pool): Promise<IdentityLink | undefined> {
    const result = await queryable.query(
      `SELECT ${SELECT_COLUMNS} FROM identity_links
        WHERE link_kind = 'sso' AND identity_provider_id = $1 AND account_principal_id = $2 AND revoked_at IS NULL`,
      [identityProviderId, accountPrincipalId],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : undefined;
  }

  async listForAccount(accountPrincipalId: string): Promise<IdentityLink[]> {
    const result = await pool.query(
      `SELECT ${SELECT_COLUMNS} FROM identity_links WHERE account_principal_id = $1 ORDER BY established_at`,
      [accountPrincipalId],
    );
    return result.rows.map(mapRow);
  }

  /**
   * Write a link that a real authentication just established.
   *
   * `invited` and `jit` write `proven` DIRECTLY — only `directory` ever writes
   * `expected`, through `establishExpected` below (the W4 producer). The
   * `promoted_at` stamp is required by the schema for any proven row, so the
   * instant a link became a proof is always recorded.
   */
  async establishProven(
    input: {
      accountPrincipalId: string;
      identityProviderId: string;
      subject: string;
      establishedByPrincipalId?: string | null;
    },
    client: PoolClient | typeof pool = pool,
  ): Promise<IdentityLink> {
    const result = await client.query(
      `INSERT INTO identity_links
         (account_principal_id, link_kind, state, identity_provider_id, subject, established_by, promoted_at, last_seen_at)
       VALUES ($1, 'sso', 'proven', $2, $3, $4, now(), now())
       RETURNING ${SELECT_COLUMNS}`,
      [input.accountPrincipalId, input.identityProviderId, input.subject, input.establishedByPrincipalId ?? null],
    );
    return mapRow(result.rows[0]);
  }

  /**
   * Write a directory EXPECTATION — the `expected` producer (SS-22, SS-24;
   * RH-P5.SSO.W4 candidate B, A24 "writing `expected` Identity links").
   *
   * The subject an expectation records is the Identity provider's
   * `externalId` for the person, by owner ruling `6bdcc16c` §1: required on
   * a directory-mode push, refused by name when absent, and NEVER inferred
   * from `userName` or an email (SS-20 — "no provisioning mode ever selects
   * an existing Account by matching a claim string"). The caller decides
   * that; this method only records what it was handed, under the key SS-4
   * fixes: the PAIR `(Identity provider, subject)`.
   *
   * `promoted_at` is not named in the statement and so is NULL by
   * construction — migration 104's `identity_links_promoted_at_matches_state`
   * would refuse anything else — and the constraint trigger on
   * `auth_sessions` refuses a login session against this row until
   * `promote` has run. An expectation authenticates nothing; that is the
   * whole difference between "the directory expected this person" and
   * "someone turned up claiming to be them".
   *
   * `client` is the SCIM rung's own transaction: the Account, its
   * provenance row and its expectation commit together or not at all.
   */
  async establishExpected(
    input: {
      accountPrincipalId: string;
      identityProviderId: string;
      subject: string;
      establishedByPrincipalId?: string | null;
    },
    client: PoolClient | typeof pool = pool,
  ): Promise<IdentityLink> {
    const result = await client.query(
      `INSERT INTO identity_links
         (account_principal_id, link_kind, state, identity_provider_id, subject, established_by)
       VALUES ($1, 'sso', 'expected', $2, $3, $4)
       RETURNING ${SELECT_COLUMNS}`,
      [input.accountPrincipalId, input.identityProviderId, input.subject, input.establishedByPrincipalId ?? null],
    );
    return mapRow(result.rows[0]);
  }

  /**
   * Promote a directory expectation into a proof — ONE conditional statement.
   *
   * Two concurrent first logins cannot both promote: the loser sees zero rows.
   * A promotion that matches nothing REFUSES rather than creating, which is the
   * difference between "the directory expected this person" and "someone turned
   * up claiming to be them".
   */
  async promote(
    identityProviderId: string,
    subject: string,
    client: PoolClient | typeof pool = pool,
  ): Promise<IdentityLink | undefined> {
    const result = await client.query(
      `UPDATE identity_links
          SET state = 'proven', promoted_at = now(), last_seen_at = now()
        WHERE link_kind = 'sso' AND identity_provider_id = $1 AND subject = $2
          AND state = 'expected' AND revoked_at IS NULL
        RETURNING ${SELECT_COLUMNS}`,
      [identityProviderId, subject],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : undefined;
  }

  /** Liveness touch on a successful login. Never changes state. */
  async touch(linkId: string, client: PoolClient | typeof pool = pool): Promise<void> {
    await client.query('UPDATE identity_links SET last_seen_at = now() WHERE id = $1', [linkId]);
  }

  /**
   * Unlink — ONE TRANSACTION, sessions first (SS-24).
   *
   * The order matters and is not cosmetic. The deferred constraint trigger
   * evaluates at COMMIT, so either order commits successfully; but revoking the
   * sessions first means that if anything later in the transaction fails, the
   * link and its sessions roll back together and the system is never briefly
   * inconsistent for a concurrent reader.
   */
  async unlink(linkId: string, reason: string, actor: AuditActor): Promise<{ link: IdentityLink; sessionsRevoked: number }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sessions = await client.query(
        // SSO-R16 binds ID-token disposal to LOGIN-SESSION DEATH, and this is one of
        // the deaths: the retained token is dropped in the same statement that
        // revokes the login session, exactly as LoginSessionService.revoke does.
        // Leaving it would keep an encrypted ID token alive on a dead login session —
        // a retention window nobody declared. Found by the SS-9 write census.
        `UPDATE auth_sessions
            SET revoked_at = now(), revoke_reason = 'admin',
                id_token_ct = NULL, id_token_key_id = NULL
          WHERE identity_link_id = $1 AND revoked_at IS NULL`,
        [linkId],
      );
      const result = await client.query(
        `UPDATE identity_links SET revoked_at = now(), revoke_reason = $2
          WHERE id = $1 AND revoked_at IS NULL
        RETURNING ${SELECT_COLUMNS}`,
        [linkId, reason],
      );
      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        throw new Error('no such live Identity link');
      }
      const { gatewayOboService } = await import('../gateway/GatewayOboService');
      await gatewayOboService.revokeActiveOboByLinkWithin(client, linkId, 'identity link unlinked');
      await client.query('COMMIT');
      const link = mapRow(result.rows[0]);
      await auditService.record({
        action: 'identity_link.unlink',
        actor,
        resourceType: 'identity_link',
        resourceId: linkId,
        metadata: {
          account_principal_id: link.accountPrincipalId,
          identity_provider_id: link.identityProviderId,
          sessions_revoked: sessions.rowCount ?? 0,
          reason,
        },
      });
      return { link, sessionsRevoked: sessions.rowCount ?? 0 };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async unlinkWithin(
    client: PoolClient,
    linkId: string,
    reason: string,
    actor: AuditActor,
    decisionLedger?: Record<string, unknown>,
  ): Promise<{ link: IdentityLink; sessionsRevoked: number }> {
    const sessions = await client.query(
      `UPDATE auth_sessions
          SET revoked_at = now(), revoke_reason = 'admin',
              id_token_ct = NULL, id_token_key_id = NULL
        WHERE identity_link_id = $1 AND revoked_at IS NULL`,
      [linkId],
    );
    const result = await client.query(
      `UPDATE identity_links SET revoked_at = now(), revoke_reason = $2
        WHERE id = $1 AND revoked_at IS NULL
      RETURNING ${SELECT_COLUMNS}`,
      [linkId, reason],
    );
    if (result.rows.length === 0) {
      throw new Error('no such live Identity link');
    }
    const { gatewayOboService } = await import('../gateway/GatewayOboService');
    await gatewayOboService.revokeActiveOboByLinkWithin(client, linkId, 'identity link unlinked');
    const link = mapRow(result.rows[0]);
    await auditService.record({
      action: 'identity_link.unlink',
      actor,
      resourceType: 'identity_link',
      resourceId: linkId,
      metadata: {
        account_principal_id: link.accountPrincipalId,
        identity_provider_id: link.identityProviderId,
        sessions_revoked: sessions.rowCount ?? 0,
        reason,
        ...(decisionLedger ? { decisionLedger } : {}),
      },
    }, client);
    return { link, sessionsRevoked: sessions.rowCount ?? 0 };
  }

  /**
   * Every live link an Account holds, revoked with its sessions.
   *
   * No route reaches this today: a board disable (`PATCH /principals/{id}`) is
   * shallow and a SCIM disable revokes login sessions on its own path, so this
   * is the seam the one disable cascade will call (change-request design
   * section 3, `identity.status`, slice T2 S4). It agrees with `unlink`: both
   * leave the same set of live sessions, which is empty.
   */
  async revokeAllForAccount(accountPrincipalId: string, reason: string): Promise<number> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        // The same SSO-R16 disposal rule on the Account-wide path.
        `UPDATE auth_sessions
            SET revoked_at = now(), revoke_reason = 'disabled_user',
                id_token_ct = NULL, id_token_key_id = NULL
          WHERE revoked_at IS NULL
            AND identity_link_id IN (SELECT id FROM identity_links WHERE account_principal_id = $1 AND revoked_at IS NULL)`,
        [accountPrincipalId],
      );
      const links = await client.query(
        `UPDATE identity_links SET revoked_at = now(), revoke_reason = $2
          WHERE account_principal_id = $1 AND revoked_at IS NULL
        RETURNING id`,
        [accountPrincipalId, reason.slice(0, 64)],
      );
      const { gatewayOboService } = await import('../gateway/GatewayOboService');
      await gatewayOboService.revokeActiveOboBySubjectWithin(client, accountPrincipalId, reason);
      await client.query('COMMIT');
      return links.rowCount ?? 0;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async resolvePlatformLink(
    platformProvider: string,
    workspaceId: string,
    externalUserId: string,
    queryable: Pick<PoolClient, 'query'> = pool,
  ): Promise<{
    link: IdentityLink;
    account: { id: string; handle: string; role: string | null };
    subjectClearanceEpoch: number;
    subjectEligible: boolean;
  } | null> {
    const r = await queryable.query(
      `SELECT il.id, il.account_principal_id, il.link_kind, il.state, il.identity_provider_id, il.subject,
              il.platform_provider, il.workspace_id, il.external_user_id, il.external_handle_hint,
              il.clearance_epoch, il.revoked_by, il.established_at, il.promoted_at, il.last_seen_at,
              il.revoked_at, il.revoke_reason,
              subj_p.id AS subj_id, subj_p.handle AS subj_handle, subj_p.kind AS subj_kind,
              subj_p.role AS subj_role, subj_p.status AS subj_status, subj_p.terminated_at AS subj_terminated_at,
              subj_p.legacy_identity AS subj_legacy, subj_p.parent_principal_id AS subj_parent_id,
              subj_p.clearance_epoch AS subj_epoch
         FROM identity_links il
         JOIN principals subj_p ON subj_p.id = il.account_principal_id
        WHERE il.link_kind = 'platform'
          AND il.platform_provider = $1
          AND il.workspace_id = $2
          AND il.external_user_id = $3
          AND il.state = 'proven'
          AND il.revoked_at IS NULL
        LIMIT 1`,
      [platformProvider, workspaceId, externalUserId],
    );
    const row = r.rows[0];
    if (!row) return null;
    const subjectEligible =
      row.subj_status === 'active'
      && row.subj_terminated_at === null
      && !row.subj_legacy
      && String(row.subj_kind) === 'human'
      && row.subj_parent_id === null;
    return {
      link: mapRow(row),
      account: {
        id: String(row.subj_id),
        handle: String(row.subj_handle),
        role: row.subj_role ? String(row.subj_role) : null,
      },
      subjectClearanceEpoch: Number(row.subj_epoch ?? 1),
      subjectEligible,
    };
  }

  async establishPlatformProven(
    input: {
      accountPrincipalId: string;
      platformProvider: string;
      workspaceId: string;
      externalUserId: string;
      externalHandleHint?: string | null;
      establishedByPrincipalId?: string | null;
    },
    client: PoolClient | typeof pool = pool,
  ): Promise<IdentityLink> {
    const existing = await client.query(
      `SELECT ${SELECT_COLUMNS} FROM identity_links
        WHERE link_kind = 'platform' AND platform_provider = $1 AND workspace_id = $2
          AND external_user_id = $3 AND revoked_at IS NULL
        FOR UPDATE`,
      [input.platformProvider, input.workspaceId, input.externalUserId],
    );
    if (existing.rows[0]) {
      const current = mapRow(existing.rows[0]);
      if (current.accountPrincipalId.toLowerCase() !== input.accountPrincipalId.toLowerCase()) {
        throw new IdentityLinkError(409, 'IDENTITY_LINK_CONFLICT',
          'This external chat user is already linked to another RelayHall Account');
      }
      const refreshed = await client.query(
        `UPDATE identity_links
            SET last_seen_at = now(),
                external_handle_hint = COALESCE($2, external_handle_hint)
          WHERE id = $1 RETURNING ${SELECT_COLUMNS}`,
        [current.id, input.externalHandleHint ?? null],
      );
      return mapRow(refreshed.rows[0]);
    }
    const inserted = await client.query(
      `INSERT INTO identity_links (
         account_principal_id, link_kind, state, platform_provider, workspace_id,
         external_user_id, external_handle_hint, established_by, promoted_at, last_seen_at
       ) VALUES ($1, 'platform', 'proven', $2, $3, $4, $5, $6, now(), now())
       RETURNING ${SELECT_COLUMNS}`,
      [
        input.accountPrincipalId,
        input.platformProvider,
        input.workspaceId,
        input.externalUserId,
        input.externalHandleHint ?? null,
        input.establishedByPrincipalId ?? input.accountPrincipalId,
      ],
    );
    return mapRow(inserted.rows[0]);
  }

  async listPlatformLinksForAccount(accountPrincipalId: string): Promise<Array<IdentityLink & { accountHandle: string }>> {
    const r = await pool.query(
      `SELECT il.id, il.account_principal_id, il.link_kind, il.state, il.identity_provider_id, il.subject,
              il.platform_provider, il.workspace_id, il.external_user_id, il.external_handle_hint,
              il.clearance_epoch, il.revoked_by, il.established_at, il.promoted_at, il.last_seen_at,
              il.revoked_at, il.revoke_reason, p.handle AS account_handle
         FROM identity_links il
         JOIN principals p ON p.id = il.account_principal_id
        WHERE il.link_kind = 'platform' AND il.account_principal_id = $1 AND il.revoked_at IS NULL
        ORDER BY il.established_at DESC`,
      [accountPrincipalId],
    );
    return r.rows.map((row) => ({ ...mapRow(row), accountHandle: String(row.account_handle) }));
  }

  async listPlatformLinksAdmin(filters: { accountPrincipalId?: string; includeRevoked?: boolean } = {}): Promise<Array<IdentityLink & { accountHandle: string }>> {
    const clauses = ["il.link_kind = 'platform'"];
    const params: unknown[] = [];
    if (!filters.includeRevoked) clauses.push('il.revoked_at IS NULL');
    if (filters.accountPrincipalId) {
      params.push(filters.accountPrincipalId);
      clauses.push(`il.account_principal_id = $${params.length}`);
    }
    const r = await pool.query(
      `SELECT il.id, il.account_principal_id, il.link_kind, il.state, il.identity_provider_id, il.subject,
              il.platform_provider, il.workspace_id, il.external_user_id, il.external_handle_hint,
              il.clearance_epoch, il.revoked_by, il.established_at, il.promoted_at, il.last_seen_at,
              il.revoked_at, il.revoke_reason, p.handle AS account_handle
         FROM identity_links il
         JOIN principals p ON p.id = il.account_principal_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY il.established_at DESC`,
      params,
    );
    return r.rows.map((row) => ({ ...mapRow(row), accountHandle: String(row.account_handle) }));
  }

  async getPlatformLinkById(linkId: string): Promise<IdentityLink | null> {
    const r = await pool.query(
      `SELECT ${SELECT_COLUMNS} FROM identity_links WHERE id = $1 AND link_kind = 'platform'`,
      [linkId],
    );
    return r.rows[0] ? mapRow(r.rows[0]) : null;
  }

  async revokePlatformLinkWithin(
    client: PoolClient,
    linkId: string,
    actorPrincipalId: string,
    reason: string,
    auditActor: AuditActor,
    extraMetadata: Record<string, unknown> = {},
  ): Promise<{ link: IdentityLink; revokedOboCount: number }> {
    const locked = await client.query(
      `SELECT ${SELECT_COLUMNS} FROM identity_links WHERE id = $1 AND link_kind = 'platform' AND revoked_at IS NULL FOR UPDATE`,
      [linkId],
    );
    if (!locked.rows[0]) {
      throw new IdentityLinkError(404, 'IDENTITY_LINK_NOT_FOUND', 'Active platform identity link not found');
    }
    const safeReason = (reason.trim() || 'revoked').slice(0, 64);
    const { gatewayOboService } = await import('../gateway/GatewayOboService');
    const revokedOboCount = await gatewayOboService.revokeActiveOboByLinkWithin(client, linkId, safeReason);
    const updated = await client.query(
      `UPDATE identity_links
          SET revoked_at = now(), revoked_by = $2, revoke_reason = $3, clearance_epoch = clearance_epoch + 1
        WHERE id = $1 RETURNING ${SELECT_COLUMNS}`,
      [linkId, actorPrincipalId, safeReason],
    );
    const link = mapRow(updated.rows[0]);
    await auditService.record({
      action: 'identity_link.platform.revoke',
      actor: auditActor,
      resourceType: 'identity_link',
      resourceId: linkId,
      metadata: {
        accountPrincipalId: link.accountPrincipalId,
        platformProvider: link.platformProvider,
        workspaceId: link.workspaceId,
        externalUserId: link.externalUserId,
        reason: safeReason,
        revokedOboCount,
        ...extraMetadata,
      },
    }, client);
    return { link, revokedOboCount };
  }
}

export const identityLinkService = new IdentityLinkService();
