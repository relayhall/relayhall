/**
 * Task c005f090 — Group-only federated OIDC login admission, revocation,
 * owner continuity, and zero-leak isolation.
 *
 * Exercises the real relying-party router, SsoAuthenticationService,
 * IdentityProviderService, SsoDiscoveryService, validateIdToken,
 * readGroupClaim, resolveGroupBindings, DirectoryCarriageService,
 * GroupService, evaluateLoginWhitelist, LoginSessionService,
 * IdentityLinkService, SsoLogoutService, authMiddleware,
 * sharedAuthorizationMiddleware, AuthorizationRepository,
 * AuthorizationService, projectsRouter, reportsRouter, and
 * KnowledgeLifecycleExporter against an in-memory relational pool double
 * and RS256-signing ProviderDouble so Tier-1 Fast CI runs every assertion
 * without external PostgreSQL.
 */
import crypto from 'crypto';
import express from 'express';
import http from 'http';

process.env.NODE_ENV = 'test';
process.env.RELAYHALL_SESSIONS = 'on';
process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = 'on';
process.env.RELAYHALL_PUBLIC_API_URL = 'https://board.example.test/api';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sso-group-only-admission-jwt-secret-32b';

interface Row {
  [key: string]: any;
}

interface DbState {
  identityProviders: Row[];
  loginGroups: Row[];
  ssoRequests: Row[];
  logoutUses: Row[];
  principals: Row[];
  identityLinks: Row[];
  authSessions: Row[];
  groups: Row[];
  groupMembers: Row[];
  directoryGroupReferences: Row[];
  accountDirectoryGroupReferences: Row[];
  directorySyncState: Row[];
  projects: Row[];
  reports: Row[];
  grants: Row[];
  auditEvents: Row[];
}

function emptyState(): DbState {
  return {
    identityProviders: [],
    loginGroups: [],
    ssoRequests: [],
    logoutUses: [],
    principals: [],
    identityLinks: [],
    authSessions: [],
    groups: [],
    groupMembers: [],
    directoryGroupReferences: [],
    accountDirectoryGroupReferences: [],
    directorySyncState: [],
    projects: [],
    reports: [],
    grants: [],
    auditEvents: [],
  };
}

function cloneState(state: DbState): DbState {
  return structuredClone(state);
}

const dbState: { current: DbState } = { current: emptyState() };

function normalizeSql(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

const mockPool = {
  query: jest.fn(),
  connect: jest.fn(),
};

jest.mock('../db/connection', () => ({
  pool: mockPool,
}));

import { createSsoRouter } from '../routes/sso';
import projectsRouter from '../routes/projects';
import reportsRouter from '../routes/reports';
import { authMiddleware } from '../middleware/auth';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import { apiErrorHandler } from '../utils/apiErrors';
import { jsonBodyOptions } from '../utils/jsonBodyTypes';
import {
  authorizationService,
  type AuthorizationAction,
  type AuthorizationActor,
  type AuthorizationGrant,
} from '../services/AuthorizationService';
import { mapResource } from '../services/AuthorizationRepository';
import { principalService } from '../services/PrincipalService';
import { loginSessionService, SESSION_COOKIE_NAME } from '../services/LoginSessionService';
import { identityProviderService } from '../services/identity/IdentityProviderService';
import { identityLinkService } from '../services/identity/IdentityLinkService';
import { SsoDiscoveryService } from '../services/identity/SsoDiscoveryService';
import {
  SSO_STATE_COOKIE_NAME,
  ssoAuthenticationService,
} from '../services/identity/SsoAuthenticationService';
import { ssoLogoutService } from '../services/identity/SsoLogoutService';
import { MAX_GROUP_CLAIM_VALUE_OCTETS, readGroupClaim } from '../services/identity/ssoGroupClaims';
import {
  createLifecyclePayload,
  computeServiceRowStateDigest,
  type LifecycleExportConfig,
  type LifecycleRows,
} from '../services/KnowledgeLifecycleExporter';
import { resetKnowledgeAssertionKeysetCache } from '../services/KnowledgeAssertionSigner';
import type { AuditActor } from '../services/AuditService';
import { ProviderDouble } from './conformance/providerDouble';

function parseAuthorizedQuery(sql: string, params: any[]): {
  action: AuthorizationAction;
  actor: AuthorizationActor;
} {
  // Inspect the actual SQL emitted by AuthorizationService.sqlCondition so a
  // mutation in sqlCondition (e.g. unconditionally emitting TRUE for non-admins
  // or omitting the grants/group_members arm) fails immediately.
  const principalId = params.find(
    (p, idx) => idx > 0 && typeof p === 'string' && /^[0-9a-f-]{36}$/i.test(p),
  ) as string | undefined;
  const principal = principalId
    ? dbState.current.principals.find((row) => row.id === principalId)
    : undefined;
  const isAdmin = principal && ['admin', 'orchestrator'].includes(String(principal.role ?? '').toLowerCase());
  if (!isAdmin) {
    if (/WHERE [^]+ AND \(\s*TRUE\s*\)$/i.test(sql) || /WHERE [^]+ AND TRUE$/i.test(sql)) {
      throw new Error(`sqlCondition emitted unconditional TRUE for non-admin principal ${principalId}`);
    }
    if (!sql.includes('FROM grants g') || !sql.includes('FROM group_members gm')) {
      throw new Error(`sqlCondition omitted grants/group_members SQL arm: ${sql}`);
    }
  }
  const writeVerbParam = params.some((p) => Array.isArray(p) && p.includes('write') && !p.includes('read'));
  const action: AuthorizationAction = writeVerbParam ? 'write' : 'read';
  return {
    action,
    actor: {
      authenticated: Boolean(principal && principal.status === 'active'),
      principalId: principal?.id ?? null,
      handle: principal?.handle ?? 'anonymous',
      role: principal?.role ?? 'user',
      scopes: isAdmin ? ['root'] : ['projects:read', 'projects:write', 'reports:read'],
    },
  };
}

function effectiveGrantsForActor(principalId: string | null, now = new Date()): AuthorizationGrant[] {
  if (!principalId) return [];
  const activeGroupIds = new Set(
    dbState.current.groupMembers
      .filter((gm) => gm.account_principal_id === principalId)
      .map((gm) => String(gm.group_id))
      .filter((gid) => {
        const groupRow = dbState.current.groups.find((g) => g.id === gid);
        if (!groupRow) return false;
        const groupPrincipal = dbState.current.principals.find((p) => p.id === groupRow.principal_id);
        return !groupPrincipal || groupPrincipal.status === 'active';
      }),
  );
  return dbState.current.grants
    .filter((g) => {
      if (g.expires_at && new Date(g.expires_at).getTime() <= now.getTime()) return false;
      if (g.grantee_type === 'principal') return g.grantee_id === principalId;
      if (g.grantee_type === 'group') return activeGroupIds.has(String(g.grantee_id));
      return false;
    })
    .map((g) => ({
      granteeType: g.grantee_type,
      granteeId: g.grantee_id,
      resourceType: g.resource_type,
      resourceId: g.resource_id ?? null,
      verb: g.verb,
      expiresAt: g.expires_at ?? null,
    }));
}

async function executeSql(state: DbState, rawText: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
  const sql = normalizeSql(rawText);
  const now = new Date();
  const nowIso = now.toISOString();

  if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
    return { rows: [{ locked: true }], rowCount: 1 };
  }

  // audit_events
  if (sql.startsWith('INSERT INTO audit_events')) {
    const parsedMeta = typeof params[8] === 'string' ? JSON.parse(params[8]) : (params[8] ?? {});
    const row = {
      id: crypto.randomUUID(),
      occurred_at: now,
      action: params[0],
      outcome: params[1] ?? 'success',
      actor_principal_id: params[2] ?? null,
      actor_handle: params[3] ?? 'unknown',
      auth_method: params[4] ?? null,
      credential_id: params[5] ?? null,
      resource_type: params[6] ?? null,
      resource_id: params[7] ?? null,
      metadata: parsedMeta,
      transport: params[9] ?? null,
      handoff_id: params[10] ?? null,
      requested_by_principal_id: params[11] ?? null,
    };
    state.auditEvents.push(row);
    return { rows: [row], rowCount: 1 };
  }

  // identity_providers
  if (sql.startsWith("SELECT id FROM identity_providers WHERE status = 'active' AND ($1::uuid IS NULL OR id <> $1::uuid)")) {
    const exceptId = params[0] ?? null;
    const active = state.identityProviders
      .filter((p) => p.status === 'active' && (!exceptId || p.id !== exceptId))
      .slice(0, 1);
    return { rows: active.map((p) => ({ id: p.id })), rowCount: active.length };
  }
  if (sql === "SELECT id FROM identity_providers WHERE status = 'active' LIMIT 1") {
    const active = state.identityProviders.filter((p) => p.status === 'active').slice(0, 1);
    return { rows: active.map((p) => ({ id: p.id })), rowCount: active.length };
  }
  if (sql.startsWith('INSERT INTO identity_providers')) {
    if (state.identityProviders.some((p) => p.issuer === params[3])) {
      const err: any = new Error('duplicate issuer');
      err.code = '23505';
      err.constraint = 'ux_identity_providers_issuer';
      throw err;
    }
    const row: Row = {
      id: params[0],
      name: params[1],
      status: params[2],
      issuer: params[3],
      discovery_url: params[4],
      client_id: params[5],
      client_auth_method: params[6],
      client_secret_ct: params[7],
      client_secret_key_id: params[8],
      client_private_key_ct: params[9],
      client_private_key_key_id: params[10],
      scopes_requested: params[11],
      extra_authorize_params: JSON.parse(params[12] ?? '{}'),
      additional_endpoint_origins: JSON.parse(params[13] ?? '[]'),
      handle_claim: params[14],
      display_name_claim: params[15],
      email_claim: params[16],
      groups_claim: params[17],
      required_claims: JSON.parse(params[18] ?? '{}'),
      subject_immutable: params[19],
      provisioning_mode: params[20],
      group_binding_mode: params[21],
      login_group_whitelist_enabled: params[22],
      allow_private_issuer_address: params[23],
      allow_claim_matching: params[24],
      retain_id_token: params[25],
      provider_owns_profile: params[26],
      clock_skew_seconds: params[27],
      session_ttl_seconds: params[28],
      authentication_request_ttl_seconds: params[29],
      backchannel_logout_enabled: params[30],
      created_by_principal_id: params[31],
      scim_heartbeat_interval_hours: params[32],
      scim_group_ref_attribute: params[33],
      step_up_policy: params[34] ? JSON.parse(params[34]) : null,
      scim_client_principal_id: null,
      last_discovery_at: null,
      last_discovery_error_present: false,
      jwks_refreshed_at: null,
      created_at: now,
      updated_at: now,
    };
    state.identityProviders.push(row);
    return { rows: [projectProviderRow(row)], rowCount: 1 };
  }
  if (sql.startsWith('UPDATE identity_providers SET name = COALESCE($2, name)')) {
    const row = state.identityProviders.find((p) => p.id === params[0]);
    if (!row) return { rows: [], rowCount: 0 };
    if (params[1] !== null) row.name = params[1];
    row.status = params[2];
    if (params[3] !== null) row.issuer = params[3];
    if (params[4] !== null) row.discovery_url = params[4];
    if (params[5] !== null) row.client_id = params[5];
    if (params[6] !== null) row.client_auth_method = params[6];
    if (params[7] !== null) row.client_secret_ct = params[7];
    if (params[8] !== null) row.client_secret_key_id = params[8];
    if (params[9] !== null) row.client_private_key_ct = params[9];
    if (params[10] !== null) row.client_private_key_key_id = params[10];
    if (params[11] !== null) row.scopes_requested = params[11];
    if (params[12] !== null) row.extra_authorize_params = JSON.parse(params[12]);
    if (params[13] !== null) row.additional_endpoint_origins = JSON.parse(params[13]);
    if (params[14] !== null) row.handle_claim = params[14];
    if (params[15] !== null) row.display_name_claim = params[15];
    if (params[16] !== null) row.email_claim = params[16];
    if (params[17] !== null) row.groups_claim = params[17];
    if (params[18] !== null) row.required_claims = JSON.parse(params[18]);
    row.subject_immutable = params[19];
    row.provisioning_mode = params[20];
    if (params[21] !== null) row.group_binding_mode = params[21];
    if (params[22] !== null) row.allow_private_issuer_address = params[22];
    if (params[23] !== null) row.allow_claim_matching = params[23];
    if (params[24] !== null) row.retain_id_token = params[24];
    if (params[25] !== null) row.provider_owns_profile = params[25];
    if (params[26] !== null) row.clock_skew_seconds = params[26];
    if (params[27] !== null) row.session_ttl_seconds = params[27];
    if (params[28] !== null) row.authentication_request_ttl_seconds = params[28];
    if (params[29] !== null) row.backchannel_logout_enabled = params[29];
    if (params[30] !== null) row.login_group_whitelist_enabled = params[30];
    if (params[31] === true) row.scim_heartbeat_interval_hours = params[32];
    if (params[33] !== null) row.scim_group_ref_attribute = params[33];
    if (params[34] === true) row.step_up_policy = params[35] ? JSON.parse(params[35]) : null;
    row.updated_at = now;
    return { rows: [projectProviderRow(row)], rowCount: 1 };
  }
  if (sql.startsWith('UPDATE identity_providers SET last_discovery_at = now()')) {
    const row = state.identityProviders.find((p) => p.id === params[0]);
    if (row) {
      row.last_discovery_at = now;
      row.last_discovery_error_present = Boolean(params[1]);
      if (params[2]) row.jwks_refreshed_at = now;
    }
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  if (sql === 'SELECT client_secret_ct, client_secret_key_id FROM identity_providers WHERE id = $1') {
    const row = state.identityProviders.find((p) => p.id === params[0]);
    return {
      rows: row ? [{ client_secret_ct: row.client_secret_ct, client_secret_key_id: row.client_secret_key_id }] : [],
      rowCount: row ? 1 : 0,
    };
  }
  if (sql.includes('FROM identity_providers WHERE id = $1')) {
    const row = state.identityProviders.find((p) => p.id === params[0]);
    return { rows: row ? [projectProviderRow(row)] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.includes("FROM identity_providers WHERE status = 'active'")) {
    const rows = state.identityProviders.filter((p) => p.status === 'active').map(projectProviderRow);
    return { rows, rowCount: rows.length };
  }
  if (sql.includes('FROM identity_providers ORDER BY created_at')) {
    const rows = state.identityProviders.map(projectProviderRow);
    return { rows, rowCount: rows.length };
  }

  // identity_provider_login_groups & evaluateLoginWhitelist
  if (sql.startsWith('INSERT INTO identity_provider_login_groups')) {
    const [providerId, groupId, addedBy] = params;
    if (!state.groups.some((g) => g.id === groupId)) {
      const err: any = new Error('no such group');
      err.code = '23503';
      throw err;
    }
    if (state.loginGroups.some((lg) => lg.identity_provider_id === providerId && lg.group_id === groupId)) {
      return { rows: [], rowCount: 0 };
    }
    const row = { identity_provider_id: providerId, group_id: groupId, added_by_principal_id: addedBy ?? null, added_at: now };
    state.loginGroups.push(row);
    return { rows: [{ group_id: groupId }], rowCount: 1 };
  }
  if (sql.startsWith('DELETE FROM identity_provider_login_groups')) {
    const [providerId, groupId] = params;
    const idx = state.loginGroups.findIndex((lg) => lg.identity_provider_id === providerId && lg.group_id === groupId);
    if (idx === -1) return { rows: [], rowCount: 0 };
    state.loginGroups.splice(idx, 1);
    return { rows: [{ group_id: groupId }], rowCount: 1 };
  }
  if (sql.includes('FROM identity_provider_login_groups w') && sql.includes('LEFT JOIN group_members')) {
    const [providerId, accountPrincipalId] = params;
    const rows = state.loginGroups
      .filter((w) => w.identity_provider_id === providerId)
      .map((w) => ({
        group_id: w.group_id,
        is_member: state.groupMembers.some(
          (gm) => gm.group_id === w.group_id && gm.account_principal_id === accountPrincipalId,
        ),
      }));
    return { rows, rowCount: rows.length };
  }
  if (sql.includes('FROM identity_provider_login_groups') && sql.includes('JOIN groups g')) {
    const providerId = params[0];
    const rows = state.loginGroups
      .filter((w) => w.identity_provider_id === providerId)
      .map((w) => {
        const g = state.groups.find((gr) => gr.id === w.group_id);
        return {
          group_id: w.group_id,
          group_name: g?.name ?? '',
          external_group_ref: g?.external_group_ref ?? null,
          added_at: w.added_at,
          added_by_principal_id: w.added_by_principal_id,
        };
      });
    return { rows, rowCount: rows.length };
  }

  // directory_sync_state
  if (sql.startsWith('DELETE FROM directory_sync_state')) {
    const before = state.directorySyncState.length;
    state.directorySyncState = state.directorySyncState.filter((r) => r.provider !== params[0]);
    return { rows: [], rowCount: before - state.directorySyncState.length };
  }
  if (sql.startsWith('INSERT INTO directory_sync_state')) {
    const existing = state.directorySyncState.find((r) => r.provider === params[0]);
    if (existing) {
      existing.last_success_at = now;
      existing.last_attempt_at = now;
      existing.last_error_present = false;
    } else {
      state.directorySyncState.push({
        provider: params[0],
        last_success_at: now,
        last_attempt_at: now,
        last_error_present: false,
        staleness_threshold_hours: params[1] ?? 24,
      });
    }
    return { rows: [], rowCount: 1 };
  }

  // sso_authentication_requests
  if (sql.startsWith('INSERT INTO sso_authentication_requests')) {
    const ttlSecs = Number(params[9] ?? 600);
    const expiresAt = new Date(now.getTime() + ttlSecs * 1000);
    const row: Row = {
      id: params[0],
      identity_provider_id: params[1],
      state_hash: params[2],
      nonce_hash: params[3],
      pkce_verifier_ct: params[4],
      pkce_key_id: params[5],
      redirect_uri: params[6],
      return_ref: params[7],
      max_age_requested: params[8],
      requested_at: now,
      expires_at: expiresAt,
      step_up_principal_id: params[10],
      step_up_action: params[11],
      step_up_target_id: params[12],
      consumed_at: null,
      consumed_outcome: null,
    };
    state.ssoRequests.push(row);
    return { rows: [row], rowCount: 1 };
  }
  if (sql.startsWith('UPDATE sso_authentication_requests SET consumed_at = now()')) {
    const row = state.ssoRequests.find(
      (r) => r.state_hash === params[0] && r.consumed_at === null && r.expires_at.getTime() > now.getTime(),
    );
    if (!row) return { rows: [], rowCount: 0 };
    row.consumed_at = now;
    row.consumed_outcome = 'attempted';
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (sql.startsWith('UPDATE sso_authentication_requests SET consumed_outcome = $2')) {
    const row = state.ssoRequests.find((r) => r.id === params[0]);
    if (row) row.consumed_outcome = params[1];
    return { rows: [], rowCount: row ? 1 : 0 };
  }

  // sso_logout_token_uses
  if (sql.startsWith('INSERT INTO sso_logout_token_uses')) {
    const [providerId, replayKey, tokenExpiresAt] = params;
    if (state.logoutUses.some((u) => u.identity_provider_id === providerId && u.replay_key === replayKey)) {
      const err: any = new Error('duplicate logout token');
      err.code = '23505';
      throw err;
    }
    state.logoutUses.push({
      identity_provider_id: providerId,
      replay_key: replayKey,
      token_expires_at: tokenExpiresAt,
      seen_at: now,
    });
    return { rows: [], rowCount: 1 };
  }

  // principals
  if (sql.startsWith('INSERT INTO principals')) {
    const handle = String(params[1]);
    if (state.principals.some((p) => p.handle === handle)) {
      return { rows: [], rowCount: 0 };
    }
    const row: Row = {
      id: crypto.randomUUID(),
      kind: params[0],
      handle,
      display_name: params[2] ?? handle,
      role: params[3] ?? null,
      purpose: params[4] ?? null,
      status: 'active',
      parent_principal_id: null,
      legacy_identity: false,
      metadata: {},
      created_at: nowIso,
      updated_at: nowIso,
    };
    state.principals.push(row);
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (sql.startsWith("UPDATE principals SET metadata = metadata || jsonb_build_object('email'")) {
    const row = state.principals.find((p) => p.id === params[0]);
    if (row) {
      row.metadata = { ...(row.metadata ?? {}), email: params[1] };
      row.updated_at = nowIso;
    }
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith('UPDATE principals SET') && sql.includes('WHERE id =')) {
    const idMatch = sql.match(/WHERE id = \$(\d+)/);
    const idParam = idMatch ? params[Number(idMatch[1]) - 1] : params[0];
    const row = state.principals.find((p) => p.id === idParam);
    if (!row) return { rows: [], rowCount: 0 };
    if (sql.includes('display_name =')) {
      const m = sql.match(/display_name = \$(\d+)/);
      if (m) row.display_name = params[Number(m[1]) - 1];
    }
    if (sql.includes('status =')) {
      const m = sql.match(/status = \$(\d+)/);
      if (m) row.status = params[Number(m[1]) - 1];
    }
    if (sql.includes('role =')) {
      const m = sql.match(/role = \$(\d+)/);
      if (m) row.role = params[Number(m[1]) - 1];
    }
    row.updated_at = nowIso;
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (sql.startsWith('SELECT DISTINCT task_id, role FROM access_vehicle_links')) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith('SELECT *') && sql.includes('FROM principals WHERE id = $1')) {
    const row = state.principals.find((p) => p.id === params[0]);
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith('SELECT *') && sql.includes('FROM principals WHERE handle = $1')) {
    const row = state.principals.find((p) => p.handle === params[0]);
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith('SELECT status, kind FROM principals WHERE id = $1')) {
    const row = state.principals.find((p) => p.id === params[0]);
    return { rows: row ? [{ status: row.status, kind: row.kind }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith('UPDATE principal_credentials SET revoked_at')) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith('UPDATE warrants SET revoked_at')) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith('DELETE FROM step_up_tokens') || sql.startsWith('UPDATE cli_act_sessions')) {
    return { rows: [], rowCount: 0 };
  }

  // identity_links
  if (sql.includes("FROM identity_links WHERE link_kind = 'sso'") && sql.includes('subject = $2')) {
    const [providerId, subject] = params;
    const row = state.identityLinks.find(
      (l) => l.link_kind === 'sso' && l.identity_provider_id === providerId && l.subject === subject && l.revoked_at === null,
    );
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.includes("FROM identity_links WHERE link_kind = 'sso'") && sql.includes('account_principal_id = $2')) {
    const [providerId, accountPrincipalId] = params;
    const row = state.identityLinks.find(
      (l) => l.link_kind === 'sso' && l.identity_provider_id === providerId && l.account_principal_id === accountPrincipalId && l.revoked_at === null,
    );
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith('SELECT') && sql.includes('FROM identity_links WHERE account_principal_id = $1')) {
    const rows = state.identityLinks.filter((l) => l.account_principal_id === params[0]);
    return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
  }
  if (sql.startsWith('INSERT INTO identity_links')) {
    const isProven = sql.includes("'proven'");
    const row: Row = {
      id: crypto.randomUUID(),
      account_principal_id: params[0],
      link_kind: 'sso',
      state: isProven ? 'proven' : 'expected',
      identity_provider_id: params[1],
      subject: params[2],
      established_by: params[3] ?? null,
      established_at: now,
      promoted_at: isProven ? now : null,
      last_seen_at: isProven ? now : null,
      revoked_at: null,
      revoke_reason: null,
    };
    state.identityLinks.push(row);
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (sql.startsWith('UPDATE identity_links SET last_seen_at = now() WHERE id = $1')) {
    const row = state.identityLinks.find((l) => l.id === params[0]);
    if (row) row.last_seen_at = now;
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith('UPDATE identity_links SET revoked_at = now()')) {
    const [linkId, reason] = params;
    const row = state.identityLinks.find((l) => l.id === linkId && l.revoked_at === null);
    if (!row) return { rows: [], rowCount: 0 };
    row.revoked_at = now;
    row.revoke_reason = reason ?? 'unlinked';
    return { rows: [{ ...row }], rowCount: 1 };
  }

  // auth_sessions
  if (sql.startsWith('INSERT INTO auth_sessions')) {
    const row: Row = {
      id: params[0],
      principal_id: params[1],
      token_hash: params[2],
      credential_id: params[3],
      ip: params[4],
      user_agent: params[5],
      created_at: now,
      last_seen_at: now,
      expires_at: params[6],
      identity_provider_id: params[7],
      identity_link_id: params[8],
      oidc_sid: params[9],
      id_token_ct: params[10],
      id_token_key_id: params[11],
      role_snapshot: null,
      revoked_at: null,
      revoke_reason: null,
    };
    state.authSessions.push(row);
    return { rows: [{ id: row.id }], rowCount: 1 };
  }
  if (sql.includes('FROM auth_sessions s WHERE s.token_hash = $1')) {
    const [tokenHash, idleCutoff] = params;
    const row = state.authSessions.find(
      (s) => s.token_hash === tokenHash
        && s.revoked_at === null
        && new Date(s.expires_at).getTime() > now.getTime()
        && new Date(s.last_seen_at).getTime() > new Date(idleCutoff).getTime(),
    );
    return {
      rows: row ? [{ session_id: row.id, role_snapshot: row.role_snapshot, principal_id: row.principal_id }] : [],
      rowCount: row ? 1 : 0,
    };
  }
  if (sql.startsWith('UPDATE auth_sessions SET last_seen_at = now() WHERE id = $1')) {
    const row = state.authSessions.find((s) => s.id === params[0]);
    if (row) row.last_seen_at = now;
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith('UPDATE auth_sessions SET revoked_at = now()')) {
    let count = 0;
    for (const s of state.authSessions) {
      if (s.revoked_at !== null) continue;
      let match = false;
      if (sql.includes('WHERE identity_link_id = $1')) {
        match = s.identity_link_id === params[0];
        if (match) s.revoke_reason = 'link_unlinked';
      } else if (sql.includes('WHERE identity_provider_id = $1 AND oidc_sid = $2')) {
        match = s.identity_provider_id === params[0] && s.oidc_sid === params[1];
        if (match) s.revoke_reason = 'idp_backchannel';
      } else if (sql.includes('WHERE identity_provider_id = $1 AND revoked_at IS NULL AND identity_link_id IN')) {
        const linkIds = new Set(
          state.identityLinks
            .filter((l) => l.link_kind === 'sso' && l.identity_provider_id === params[0] && l.subject === params[1])
            .map((l) => l.id),
        );
        match = s.identity_provider_id === params[0] && linkIds.has(s.identity_link_id);
        if (match) s.revoke_reason = 'idp_backchannel';
      } else if (sql.includes('WHERE principal_id = $1')) {
        const exceptId = params[2] ?? null;
        match = s.principal_id === params[0] && (!exceptId || s.id !== exceptId);
        if (match) s.revoke_reason = params[1];
      } else if (sql.includes('WHERE id = $1')) {
        match = s.id === params[0];
        if (match) s.revoke_reason = params[1];
      }
      if (match) {
        s.revoked_at = now;
        s.id_token_ct = null;
        s.id_token_key_id = null;
        count += 1;
      }
    }
    return { rows: [], rowCount: count };
  }

  // groups & carriage & group_members
  if (sql.includes('FROM groups WHERE identity_provider_id = $1 AND external_group_ref = ANY($2::text[])')) {
    const [providerId, refs] = params;
    const refSet = new Set((refs as string[]) ?? []);
    const rows = state.groups
      .filter((g) => g.identity_provider_id === providerId && g.external_group_ref !== null && refSet.has(g.external_group_ref))
      .map((g) => ({ id: g.id, name: g.name, external_group_ref: g.external_group_ref }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith('DELETE FROM groups WHERE id = $1')) {
    const groupId = params[0];
    if (state.loginGroups.some((lg) => lg.group_id === groupId)) {
      const err: any = new Error('update or delete on table "groups" violates foreign key constraint on "identity_provider_login_groups"');
      err.code = '23503';
      throw err;
    }
    const before = state.groups.length;
    state.groups = state.groups.filter((g) => g.id !== groupId);
    return { rows: [], rowCount: before - state.groups.length };
  }
  if (sql.startsWith('INSERT INTO directory_group_references')) {
    const [providerId, ref, displayName, scimExternalId] = params;
    let row = state.directoryGroupReferences.find(
      (r) => r.identity_provider_id === providerId && r.external_group_ref === ref,
    );
    if (row) {
      row.last_seen_at = nowIso;
      row.updated_at = nowIso;
      if (displayName !== null && displayName !== undefined) row.display_name = displayName;
      if (scimExternalId !== null && scimExternalId !== undefined) row.scim_external_id = scimExternalId;
    } else {
      row = {
        id: crypto.randomUUID(),
        identity_provider_id: providerId,
        external_group_ref: ref,
        display_name: displayName ?? null,
        scim_external_id: scimExternalId ?? null,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        updated_at: nowIso,
      };
      state.directoryGroupReferences.push(row);
    }
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (sql.startsWith('DELETE FROM account_directory_group_references adgr USING directory_group_references dgr')) {
    const [accountPrincipalId, source, providerId, distinctRefs] = params;
    const keepRefs = new Set((distinctRefs as string[]) ?? []);
    const before = state.accountDirectoryGroupReferences.length;
    state.accountDirectoryGroupReferences = state.accountDirectoryGroupReferences.filter((adgr) => {
      if (adgr.account_principal_id !== accountPrincipalId || adgr.source !== source) return true;
      const dgr = state.directoryGroupReferences.find((r) => r.id === adgr.directory_group_reference_id);
      if (!dgr || dgr.identity_provider_id !== providerId) return true;
      return keepRefs.has(dgr.external_group_ref);
    });
    return { rows: [], rowCount: before - state.accountDirectoryGroupReferences.length };
  }
  if (sql.startsWith('INSERT INTO account_directory_group_references')) {
    const [refId, accountPrincipalId, source] = params;
    const existing = state.accountDirectoryGroupReferences.find(
      (r) => r.directory_group_reference_id === refId && r.account_principal_id === accountPrincipalId && r.source === source,
    );
    if (existing) {
      existing.last_seen_at = nowIso;
      return { rows: [{ created: false }], rowCount: 1 };
    }
    state.accountDirectoryGroupReferences.push({
      directory_group_reference_id: refId,
      account_principal_id: accountPrincipalId,
      source,
      first_seen_at: nowIso,
      last_seen_at: nowIso,
    });
    return { rows: [{ created: true }], rowCount: 1 };
  }
  if (sql.includes('SELECT dgr.external_group_ref FROM account_directory_group_references adgr')) {
    const [accountPrincipalId, providerId] = params;
    const rows = state.accountDirectoryGroupReferences
      .filter((adgr) => adgr.account_principal_id === accountPrincipalId)
      .map((adgr) => state.directoryGroupReferences.find((dgr) => dgr.id === adgr.directory_group_reference_id))
      .filter((dgr): dgr is Row => Boolean(dgr && dgr.identity_provider_id === providerId))
      .map((dgr) => ({ external_group_ref: dgr.external_group_ref }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT group_id FROM group_members WHERE source = 'directory' AND account_principal_id = $1")) {
    const rows = state.groupMembers
      .filter((gm) => gm.source === 'directory' && gm.account_principal_id === params[0])
      .map((gm) => ({ group_id: gm.group_id }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith('DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2')) {
    const [groupId, accountId] = params;
    const before = state.groupMembers.length;
    state.groupMembers = state.groupMembers.filter(
      (gm) => !(gm.group_id === groupId && gm.account_principal_id === accountId),
    );
    return { rows: [], rowCount: before - state.groupMembers.length };
  }
  if (sql.startsWith('INSERT INTO group_members')) {
    const [groupId, accountId, addedBy] = params;
    const source = sql.includes("'local'") ? 'local' : 'directory';
    if (state.groupMembers.some((gm) => gm.group_id === groupId && gm.account_principal_id === accountId)) {
      return { rows: [], rowCount: 0 };
    }
    state.groupMembers.push({
      group_id: groupId,
      account_principal_id: accountId,
      source,
      added_by_principal_id: addedBy ?? null,
      added_at: nowIso,
    });
    return { rows: [{ group_id: groupId }], rowCount: 1 };
  }

  // AuthorizationRepository point resolve & authorizedIds
  if (sql.startsWith('SELECT id, owner_principal_id, visibility FROM projects WHERE id::text = $1 OR name = $1')) {
    const rows = state.projects
      .filter((p) => p.id === params[0] || p.name === params[0])
      .slice(0, 2)
      .map((p) => ({ id: p.id, owner_principal_id: p.owner_principal_id, visibility: p.visibility }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith('SELECT r.id, r.author_principal_id') && sql.includes('FROM reports r')) {
    const prefix = String(params[0]);
    const rows = state.reports
      .filter((r) => r.deleted_at === null && String(r.id).startsWith(prefix))
      .slice(0, 2)
      .map((r) => {
        const proj = state.projects.find((p) => p.id === r.project_id);
        return {
          id: r.id,
          author_principal_id: r.author_principal_id,
          account_owner_principal_id: r.account_owner_principal_id,
          visibility: r.visibility,
          project_id: r.project_id,
          project_visibility: proj?.visibility ?? null,
          project_status: proj?.status ?? null,
          project_steward_id: proj?.owner_principal_id ?? null,
        };
      });
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith('SELECT p.id::text AS id FROM projects p WHERE p.id = ANY($1::uuid[]) AND')) {
    const candidateIds = new Set((params[0] as string[]) ?? []);
    const { action, actor } = parseAuthorizedQuery(sql, params);
    const grants = effectiveGrantsForActor(actor.principalId, now);
    const rows = state.projects
      .filter((p) => candidateIds.has(p.id))
      .filter((p) => authorizationService.authorizeResource(actor, action, mapResource('project', p), grants, now).allowed)
      .map((p) => ({ id: p.id }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith('SELECT r.id::text AS id FROM reports r') && sql.includes('WHERE r.id = ANY($1::uuid[]) AND')) {
    const candidateIds = new Set((params[0] as string[]) ?? []);
    const { action, actor } = parseAuthorizedQuery(sql, params);
    const grants = effectiveGrantsForActor(actor.principalId, now);
    const rows = state.reports
      .filter((r) => candidateIds.has(r.id) && r.deleted_at === null)
      .filter((r) => {
        const proj = state.projects.find((p) => p.id === r.project_id);
        const mapped = mapResource('report', {
          ...r,
          project_visibility: proj?.visibility ?? null,
          project_status: proj?.status ?? null,
          project_steward_id: proj?.owner_principal_id ?? null,
        });
        // Amendment E1006: the SQL predicate this double stands in for carries
        // the restricted-link guard, and the in-memory Project arm decides only
        // when it is handed the Report's linked Tasks. These Reports link none
        // (a fixture Report that does fails the double closed).
        const linkedIds = [...(r.task_ids ?? []), ...(r.source_task_id ? [r.source_task_id] : [])];
        const linkedTasks = linkedIds.map((id: string) => ({ type: 'task' as const, id, restrictedAccess: true }));
        return authorizationService.authorizeResource(actor, action, { ...mapped, linkedTasks }, grants, now).allowed;
      })
      .map((r) => ({ id: r.id }));
    return { rows, rowCount: rows.length };
  }

  // ProjectService.list & getById
  if (sql.startsWith('SELECT p.*,') && sql.includes('FROM projects p')) {
    let rows = [...state.projects];
    if (sql.includes('WHERE p.id = $1')) {
      rows = rows.filter((p) => p.id === params[0]);
    } else {
      if (sql.includes("p.status != 'archived'")) {
        rows = rows.filter((p) => p.status !== 'archived');
      } else if (sql.includes('p.status = $1')) {
        rows = rows.filter((p) => p.status === params[0]);
      }
      if (sql.includes('p.is_hidden = FALSE')) {
        rows = rows.filter((p) => !p.is_hidden);
      }
    }
    const enriched = rows.map((p) => {
      const ownerPrincipal = state.principals.find((pr) => pr.id === p.owner_principal_id);
      const ownerGroup = state.groups.find((g) => g.principal_id === p.owner_principal_id);
      return {
        ...p,
        project_owner_kind: ownerPrincipal?.kind ?? null,
        project_owner_display_name: ownerPrincipal?.display_name ?? null,
        project_owner_handle: ownerPrincipal?.handle ?? null,
        project_owner_group_name: ownerGroup?.name ?? null,
      };
    });
    return { rows: enriched, rowCount: enriched.length };
  }

  // ReportManager.list, E1191 (S-PERF-REPORTS): ONE statement, visibility in
  // the query. The double decides it with the SAME in-memory rule the
  // authorizedIds double above applies (the actor parsed from the emitted
  // sqlCondition, which must still carry its grants and group arms), over the
  // live active Reports, then pages them in the default order.
  if (sql.startsWith('WITH matched AS MATERIALIZED') && sql.includes('FROM reports r')) {
    // The caller is the principal `reportVisibilitySql` binds last (before
    // LIMIT and OFFSET): an administrator's sqlCondition binds nothing, so the
    // first-uuid rule of parseAuthorizedQuery cannot see it there.
    const callerId = [...params.slice(0, -2)].reverse()
      .find((p) => typeof p === 'string' && /^[0-9a-f-]{36}$/i.test(p)) as string | undefined;
    const caller = callerId ? state.principals.find((row) => row.id === callerId) : undefined;
    const callerIsAdmin = Boolean(caller && ['admin', 'orchestrator'].includes(String(caller.role ?? '').toLowerCase()));
    const { action, actor } = callerIsAdmin
      ? {
          action: 'read' as AuthorizationAction,
          actor: {
            authenticated: caller!.status === 'active', principalId: caller!.id, handle: caller!.handle,
            role: caller!.role, scopes: ['root'],
          } as AuthorizationActor,
        }
      : parseAuthorizedQuery(sql, params);
    const grants = effectiveGrantsForActor(actor.principalId, now);
    if (state.reports.some((r) => r.auto_promoted)) {
      throw new Error('ssoGroupOnlyAdmission double: an auto-promoted fixture Report needs the promotion narrowing modelled');
    }
    const visible = state.reports
      .filter((r) => r.deleted_at === null && r.status === 'active')
      .filter((r) => {
        const proj = state.projects.find((p) => p.id === r.project_id);
        const mapped = mapResource('report', {
          ...r,
          project_visibility: proj?.visibility ?? null,
          project_status: proj?.status ?? null,
          project_steward_id: proj?.owner_principal_id ?? null,
        });
        const linkedIds = [...(r.task_ids ?? []), ...(r.source_task_id ? [r.source_task_id] : [])];
        const linkedTasks = linkedIds.map((id: string) => ({ type: 'task' as const, id, restrictedAccess: true }));
        return authorizationService.authorizeResource(actor, action, { ...mapped, linkedTasks }, grants, now).allowed;
      })
      .sort((a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
        || String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
        || String(b.id).localeCompare(String(a.id)));
    const [limit, offset] = params.slice(-2) as [number, number];
    const page = visible.slice(offset, offset + limit).map((r) => {
      const proj = state.projects.find((p) => p.id === r.project_id);
      const author = state.principals.find((p) => p.id === r.author_principal_id);
      return {
        ...r,
        list_total_count: String(visible.length),
        project_name: proj?.name ?? null,
        author_actor_display_name: author?.display_name ?? null,
        author_actor_handle: author?.handle ?? null,
      };
    });
    const rows = page.length > 0 ? page : [{ list_total_count: String(visible.length), id: null }];
    return { rows, rowCount: rows.length };
  }

  if (sql.startsWith('SELECT r.id, r.auto_promoted, r.source_task_id, r.source_outpost_visibility_tier FROM reports r')) {
    const rows = state.reports
      .filter((r) => r.deleted_at === null && r.status === 'active')
      .map((r) => ({
        id: r.id,
        auto_promoted: Boolean(r.auto_promoted),
        source_task_id: r.source_task_id ?? null,
        source_outpost_visibility_tier: r.source_outpost_visibility_tier ?? null,
      }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith('SELECT COUNT(*) as total FROM reports r')) {
    const allowedIds = new Set((params[params.length - 1] as string[]) ?? []);
    const count = state.reports.filter((r) => r.deleted_at === null && r.status === 'active' && allowedIds.has(r.id)).length;
    return { rows: [{ total: String(count) }], rowCount: 1 };
  }
  if (sql.startsWith('SELECT r.*, p.name as project_name') && sql.includes('FROM reports r')) {
    let rows = state.reports.filter((r) => r.deleted_at === null);
    if (sql.includes('WHERE r.id = $1')) {
      rows = rows.filter((r) => r.id === params[0]);
    } else {
      const allowedIds = new Set((params[params.length - 3] as string[]) ?? []);
      rows = rows.filter((r) => r.status === 'active' && allowedIds.has(r.id));
    }
    const mapped = rows.map((r) => {
      const proj = state.projects.find((p) => p.id === r.project_id);
      const author = state.principals.find((p) => p.id === r.author_principal_id);
      return {
        ...r,
        project_name: proj?.name ?? null,
        author_actor_display_name: author?.display_name ?? null,
        author_actor_handle: author?.handle ?? null,
      };
    });
    return { rows: mapped, rowCount: mapped.length };
  }

  if (sql.startsWith('UPDATE principal_credentials pc') && sql.includes('FROM gateway_obo_credentials goc')) {
    return { rows: [], rowCount: 0 };
  }

  if (sql.startsWith('UPDATE connector_pairing_reservations')) {
    return { rows: [], rowCount: 0 };
  }

  if (sql.includes('FROM warrants') && sql.includes('auto_managed = TRUE')) {
    return { rows: [], rowCount: 0 };
  }

  if (sql.includes('FROM tool_area_audiences')) {
    return { rows: [{ audience_mode: 'everyone' }], rowCount: 1 };
  }

  throw new Error(`Unhandled SQL in ssoGroupOnlyAdmission pool double: ${sql}`);
}

function projectProviderRow(row: Row): Row {
  return {
    ...row,
    has_client_secret: Boolean(row.client_secret_ct),
    has_client_private_key: Boolean(row.client_private_key_ct),
  };
}

function wirePoolDouble(): void {
  mockPool.query.mockImplementation((text: string, params?: any[]) => executeSql(dbState.current, text, params ?? []));
  mockPool.connect.mockImplementation(async () => {
    let txSnapshot: DbState | null = null;
    return {
      query: async (text: string, params?: any[]) => {
        const norm = normalizeSql(text);
        // Row 2086773: the Report narrowing runs in its own read-only transaction with JIT off.
        if (norm === 'BEGIN' || norm === 'BEGIN READ ONLY') {
          txSnapshot = cloneState(dbState.current);
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'SET LOCAL jit = off') {
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'COMMIT') {
          txSnapshot = null;
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'ROLLBACK') {
          if (txSnapshot) {
            dbState.current = txSnapshot;
            txSnapshot = null;
          }
          return { rows: [], rowCount: 0 };
        }
        return executeSql(dbState.current, text, params ?? []);
      },
      release: () => undefined,
    };
  });
}

function clearPrincipalCaches(): void {
  const svc = principalService as any;
  svc.byId?.clear?.();
  svc.byHandle?.clear?.();
}

const ISSUER = 'https://idp.example.test/tenant/relayhall';
const CLIENT_ID = 'relayhall-rp-client';
const CLIENT_SECRET = 'relayhall-rp-secret';
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const SYSTEM_ACTOR = { principalId: null, handle: 'owner-plane-test', authMethod: 'system' } as unknown as AuditActor;

const IDS = {
  alice: '11111111-1111-4111-8111-111111111111',
  groupOperatorsPrincipal: '22222222-1111-4111-8111-111111111111',
  groupOperators: '22222222-2222-4222-8222-222222222222',
  groupFamilyPrincipal: '33333333-1111-4111-8111-111111111111',
  groupFamily: '33333333-3333-4333-8333-333333333333',
  projectPrivate: '44444444-1111-4111-8111-111111111111',
  projectOperators: '44444444-2222-4222-8222-222222222222',
  projectFamily: '44444444-3333-4333-8333-333333333333',
  reportPrivate: '55555555-1111-4111-8111-111111111111',
  reportFamily: '55555555-3333-4333-8333-333333333333',
  knowledgeService: '66666666-1111-4111-8111-111111111111',
};

describe('Group-only OIDC login admission, revocation, and zero-leak isolation (c005f090)', () => {
  const double = new ProviderDouble();
  let server: http.Server;
  let baseUrl: string;
  let providerId: string;

  beforeAll(async () => {
    wirePoolDouble();
    const discovery = new SsoDiscoveryService(double);
    Object.assign(ssoAuthenticationService as object, { discovery, transport: double });
    Object.assign(ssoLogoutService as object, { discovery });

    const app = express();
    app.use(express.json(jsonBodyOptions));
    app.use(express.urlencoded({ extended: false }));
    app.use('/auth/sso', createSsoRouter({ issueBrowserAccessCookie: jest.fn() }));
    app.use('/projects', authMiddleware, sharedAuthorizationMiddleware, projectsRouter);
    app.use('/reports', authMiddleware, sharedAuthorizationMiddleware, reportsRouter);
    app.use(apiErrorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    dbState.current = emptyState();
    clearPrincipalCaches();
    double.requests.length = 0;
    double.register({ issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });

    const nowIso = new Date().toISOString();
    // Seed existing owner Account `alice` (role: 'admin')
    dbState.current.principals.push(
      {
        id: IDS.alice,
        kind: 'human',
        handle: 'alice',
        display_name: 'Alice Owner',
        role: 'admin',
        purpose: null,
        status: 'active',
        parent_principal_id: null,
        legacy_identity: false,
        metadata: { email: 'alice@example.org' },
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: IDS.groupOperatorsPrincipal,
        kind: 'group',
        handle: 'group-team-operators',
        display_name: 'Team Operators',
        role: null,
        purpose: null,
        status: 'active',
        parent_principal_id: null,
        legacy_identity: false,
        metadata: {},
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: IDS.groupFamilyPrincipal,
        kind: 'group',
        handle: 'group-team-family',
        display_name: 'Team Family',
        role: null,
        purpose: null,
        status: 'active',
        parent_principal_id: null,
        legacy_identity: false,
        metadata: {},
        created_at: nowIso,
        updated_at: nowIso,
      },
    );

    // Create active group-only OIDC provider with requiredClaims: {} (zero username allowlist)
    const created = await identityProviderService.create(
      {
        name: 'Organization OIDC',
        status: 'active',
        issuer: ISSUER,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        clientAuthMethod: 'client_secret_basic',
        scopesRequested: 'openid profile email groups',
        handleClaim: 'preferred_username',
        displayNameClaim: 'name',
        emailClaim: 'email',
        groupsClaim: 'groups',
        requiredClaims: {},
        subjectImmutable: true,
        provisioningMode: 'jit',
        groupBindingMode: 'claim',
        loginGroupWhitelistEnabled: true,
        backchannelLogoutEnabled: true,
      },
      SYSTEM_ACTOR,
    );
    providerId = created.id;

    // Bind two directory Groups (`oidc-operators` -> team-operators, `oidc-family` -> team-family)
    dbState.current.groups.push(
      {
        id: IDS.groupOperators,
        principal_id: IDS.groupOperatorsPrincipal,
        name: 'team-operators',
        description: 'Operators group',
        identity_provider_id: providerId,
        external_group_ref: 'oidc-operators',
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: IDS.groupFamily,
        principal_id: IDS.groupFamilyPrincipal,
        name: 'team-family',
        description: 'Family group',
        identity_provider_id: providerId,
        external_group_ref: 'oidc-family',
        created_at: nowIso,
        updated_at: nowIso,
      },
    );

    // Pre-existing proven link for owner `alice`
    await identityLinkService.establishProven({
      accountPrincipalId: IDS.alice,
      identityProviderId: providerId,
      subject: 'sub-alice-owner',
    });

    // Authorize both bound Groups at the login whitelist
    await identityProviderService.addLoginGroup(providerId, IDS.groupOperators, SYSTEM_ACTOR);
    await identityProviderService.addLoginGroup(providerId, IDS.groupFamily, SYSTEM_ACTOR);

    // Seed three private Projects (2 unshared with team-family, 1 candidate for explicit sharing)
    dbState.current.projects.push(
      {
        id: IDS.projectPrivate,
        name: 'Private Owner Vault',
        description: 'Unshared private owner project',
        goal: null,
        status: 'active',
        visibility: 'private',
        owner_principal_id: IDS.alice,
        inbox_phase_id: null,
        default_verifier_principal_id: null,
        revision: 'rev-private-1',
        is_hidden: false,
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: IDS.projectOperators,
        name: 'Operators Runbooks',
        description: 'Shared only with team-operators',
        goal: null,
        status: 'active',
        visibility: 'private',
        owner_principal_id: IDS.alice,
        inbox_phase_id: null,
        default_verifier_principal_id: null,
        revision: 'rev-ops-1',
        is_hidden: false,
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: IDS.projectFamily,
        name: 'Family Collaboration',
        description: 'Project for explicit group sharing test',
        goal: null,
        status: 'active',
        visibility: 'private',
        owner_principal_id: IDS.alice,
        inbox_phase_id: null,
        default_verifier_principal_id: null,
        revision: 'rev-family-1',
        is_hidden: false,
        created_at: nowIso,
        updated_at: nowIso,
      },
    );

    // Grant `team-operators` access to `Operators Runbooks` only
    dbState.current.grants.push({
      id: crypto.randomUUID(),
      grantee_type: 'group',
      grantee_id: IDS.groupOperators,
      resource_type: 'project',
      resource_id: IDS.projectOperators,
      verb: 'read',
      granted_by_principal_id: IDS.alice,
      expires_at: null,
      origin: 'manual',
      created_at: nowIso,
    });

    // Seed two Project-scoped Reports (visibility 'default', gated by project access under RELAYHALL_REPORTS_PROJECT_ACCESS=on)
    dbState.current.reports.push(
      {
        id: IDS.reportPrivate,
        title: 'Private Owner Report',
        content: 'Confidential owner analysis',
        content_hash: 'aa'.repeat(32),
        summary: 'Private summary',
        tags: [],
        project_id: IDS.projectPrivate,
        task_ids: [],
        author: 'alice',
        author_actor_id: 'alice',
        author_principal_id: IDS.alice,
        account_owner_principal_id: IDS.alice,
        origin: 'api',
        visibility: 'default',
        auto_promoted: false,
        source_task_id: null,
        source_stream_entry_id: null,
        source_outpost_visibility_tier: null,
        handover: null,
        pinned: false,
        status: 'active',
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
      },
      {
        id: IDS.reportFamily,
        title: 'Family Shared Report',
        content: 'Family project notes',
        content_hash: 'bb'.repeat(32),
        summary: 'Family summary',
        tags: [],
        project_id: IDS.projectFamily,
        task_ids: [],
        author: 'alice',
        author_actor_id: 'alice',
        author_principal_id: IDS.alice,
        account_owner_principal_id: IDS.alice,
        origin: 'api',
        visibility: 'default',
        auto_promoted: false,
        source_task_id: null,
        source_stream_entry_id: null,
        source_outpost_visibility_tier: null,
        handover: null,
        pinned: false,
        status: 'active',
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
      },
    );
  });

  function extractCookie(setCookies: string[], cookieName: string): string | null {
    for (const raw of setCookies) {
      const first = raw.split(';')[0] ?? '';
      const eq = first.indexOf('=');
      if (eq === -1) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (name === cookieName && value.length > 0) return decodeURIComponent(value);
    }
    return null;
  }

  async function runOidcCallbackFlow(
    claims: Record<string, unknown>,
    acceptHeader = 'application/json',
  ): Promise<{
    status: number;
    location: string | null;
    sessionCookie: string | null;
    body: any;
  }> {
    const startRes = await fetch(`${baseUrl}/auth/sso/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityProviderId: providerId }),
    });
    expect(startRes.status).toBe(200);
    const startCookies = startRes.headers.getSetCookie();
    const stateCookie = extractCookie(startCookies, SSO_STATE_COOKIE_NAME);
    expect(stateCookie).toBeTruthy();

    const startJson = (await startRes.json()) as { authorizeUrl: string };
    const authUrl = new URL(startJson.authorizeUrl);
    const state = authUrl.searchParams.get('state')!;
    const nonce = authUrl.searchParams.get('nonce')!;
    const nowSec = Math.floor(Date.now() / 1000);

    const code = double.issueCode(ISSUER, {
      iss: ISSUER,
      aud: CLIENT_ID,
      exp: nowSec + 300,
      iat: nowSec,
      nonce,
      ...claims,
    });

    const cbUrl = `${baseUrl}/auth/sso/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}&iss=${encodeURIComponent(ISSUER)}`;
    const cbRes = await fetch(cbUrl, {
      method: 'GET',
      headers: {
        Accept: acceptHeader,
        Cookie: `${SSO_STATE_COOKIE_NAME}=${encodeURIComponent(stateCookie!)}`,
      },
      redirect: 'manual',
    });

    const cbCookies = cbRes.headers.getSetCookie();
    const sessionToken = extractCookie(cbCookies, SESSION_COOKIE_NAME);
    const text = await cbRes.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = text; }

    return {
      status: cbRes.status,
      location: cbRes.headers.get('location'),
      sessionCookie: sessionToken ? `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}` : null,
      body,
    };
  }

  it('1. admits a new non-admin member of an authorized group via JIT + claim binding with requiredClaims={} and survives preferred_username renames', async () => {
    const firstLogin = await runOidcCallbackFlow({
      sub: 'sub-bob-001',
      preferred_username: 'Bob',
      name: 'Bob Member',
      email: 'bob@example.org',
      sid: 'sid-bob-1',
      groups: ['oidc-family', 'oidc-unmapped-hobby'],
    });

    expect(firstLogin.status).toBe(302);
    expect(firstLogin.location).toBe('/');
    expect(firstLogin.sessionCookie).toMatch(/^relayhall_session=/);

    const bob = dbState.current.principals.find((p) => p.handle === 'bob');
    expect(bob).toBeDefined();
    expect(bob!.role).toBe('user');
    expect(bob!.kind).toBe('human');

    const link = await identityLinkService.findBySubject(providerId, 'sub-bob-001');
    expect(link).toMatchObject({
      accountPrincipalId: bob!.id,
      state: 'proven',
      identityProviderId: providerId,
      subject: 'sub-bob-001',
    });

    const bobMemberships = dbState.current.groupMembers.filter((gm) => gm.account_principal_id === bob!.id);
    expect(bobMemberships).toEqual([
      expect.objectContaining({ group_id: IDS.groupFamily, source: 'directory' }),
    ]);

    const loginAudit = dbState.current.auditEvents.find(
      (e) => e.action === 'sso.login' && e.actor_principal_id === bob!.id,
    );
    expect(loginAudit?.metadata).toMatchObject({
      identity_provider_id: providerId,
      subject: 'sub-bob-001',
      group_claim_verdict: 'claim_present',
      bound_group_refs: 1,
      applied_group_count: 1,
      login_group_whitelist: 'member',
    });

    // Simulate an upstream directory username rename (`Bob` -> `bob_renamed`) on the same immutable `sub`:
    // with `requiredClaims: {}`, no brittle per-username claim pin refuses the callback, and `sub` resolves the same Account.
    const renamedLogin = await runOidcCallbackFlow({
      sub: 'sub-bob-001',
      preferred_username: 'bob_renamed',
      name: 'Bob Member',
      email: 'bob@example.org',
      sid: 'sid-bob-2',
      groups: ['oidc-family'],
    });
    expect(renamedLogin.status).toBe(302);
    expect(renamedLogin.sessionCookie).toMatch(/^relayhall_session=/);
    const humanAccounts = dbState.current.principals.filter((p) => p.kind === 'human');
    expect(humanAccounts.map((p) => p.id).sort()).toEqual([IDS.alice, bob!.id].sort());
  });

  it('2. refuses non-members cleanly with SSO_LOGIN_GROUP_REFUSED (0 sessions minted), fails closed on empty whitelist, and bounds oversized group claims', async () => {
    // JSON caller refusal
    const jsonRefusal = await runOidcCallbackFlow({
      sub: 'sub-mallory-001',
      preferred_username: 'mallory',
      name: 'Mallory Outsider',
      email: 'mallory@example.org',
      groups: ['oidc-external-guests'],
    }, 'application/json');

    expect(jsonRefusal.status).toBe(400);
    expect(jsonRefusal.sessionCookie).toBeNull();
    expect(jsonRefusal.body).toMatchObject({
      error: 'SSO refused',
      code: 'SSO_LOGIN_GROUP_REFUSED',
    });

    // Browser HTML caller refusal redirects cleanly to login landing with named code only
    const htmlRefusal = await runOidcCallbackFlow({
      sub: 'sub-mallory-001',
      preferred_username: 'mallory',
      name: 'Mallory Outsider',
      email: 'mallory@example.org',
      groups: ['oidc-external-guests'],
    }, BROWSER_ACCEPT);

    expect(htmlRefusal.status).toBe(302);
    expect(htmlRefusal.location).toBe('/dashboard/?sso_refused=SSO_LOGIN_GROUP_REFUSED');
    expect(htmlRefusal.sessionCookie).toBeNull();

    const mallory = dbState.current.principals.find((p) => p.handle === 'mallory');
    expect(mallory).toBeDefined();
    expect(dbState.current.authSessions.filter((s) => s.principal_id === mallory!.id)).toHaveLength(0);

    const refusedAudit = dbState.current.auditEvents.filter(
      (e) => e.action === 'sso.login_refused' && e.actor_principal_id === mallory!.id,
    );
    expect(refusedAudit.length).toBeGreaterThanOrEqual(2);
    expect(refusedAudit[0].metadata).toMatchObject({
      reason: 'not_a_member',
      allowed_group_count: 2,
      group_claim_verdict: 'claim_present',
    });

    // Oversized > 1024-octet group claim string fails closed as `unparseable` (never 500 DirectoryCarriageError)
    const oversizedGroup = 'g'.repeat(MAX_GROUP_CLAIM_VALUE_OCTETS + 25);
    expect(readGroupClaim({ groups: [oversizedGroup] }, 'groups')).toEqual({
      verdict: 'unparseable',
      values: [],
    });
    const oversizedAttempt = await runOidcCallbackFlow({
      sub: 'sub-oversized-001',
      preferred_username: 'oversized_user',
      groups: [oversizedGroup],
    }, 'application/json');
    expect(oversizedAttempt.status).toBe(400);
    expect(oversizedAttempt.sessionCookie).toBeNull();
    expect(oversizedAttempt.body?.code).toBe('SSO_LOGIN_GROUP_REFUSED');

    // Removing all login-allowed groups while whitelist remains enabled fails closed (`no_allowed_groups`)
    await identityProviderService.removeLoginGroup(providerId, IDS.groupOperators, SYSTEM_ACTOR);
    await identityProviderService.removeLoginGroup(providerId, IDS.groupFamily, SYSTEM_ACTOR);
    const emptyWhitelistAttempt = await runOidcCallbackFlow({
      sub: 'sub-bob-empty',
      preferred_username: 'bob_empty',
      groups: ['oidc-family'],
    }, 'application/json');
    expect(emptyWhitelistAttempt.status).toBe(400);
    expect(emptyWhitelistAttempt.sessionCookie).toBeNull();
    expect(emptyWhitelistAttempt.body?.code).toBe('SSO_LOGIN_GROUP_REFUSED');
    const emptyAudit = dbState.current.auditEvents.find(
      (e) => e.action === 'sso.login_refused' && e.metadata?.subject === 'sub-bob-empty',
    );
    expect(emptyAudit?.metadata?.reason).toBe('no_allowed_groups');
  });

  it('3. removing group membership blocks re-login, immediately strips group-shared object access, and honours back-channel / unlink / disable session revocation', async () => {
    // Share `Family Collaboration` explicitly with `team-family`
    dbState.current.grants.push({
      id: crypto.randomUUID(),
      grantee_type: 'group',
      grantee_id: IDS.groupFamily,
      resource_type: 'project',
      resource_id: IDS.projectFamily,
      verb: 'read',
      granted_by_principal_id: IDS.alice,
      expires_at: null,
      origin: 'manual',
      created_at: new Date().toISOString(),
    });

    // Step A: Bob signs in as a member of `oidc-family` and reads the shared project
    const initial = await runOidcCallbackFlow({
      sub: 'sub-bob-revoke',
      preferred_username: 'bob',
      name: 'Bob Member',
      sid: 'sid-bob-live',
      groups: ['oidc-family'],
    });
    expect(initial.status).toBe(302);
    const bobCookie = initial.sessionCookie!;
    const bob = dbState.current.principals.find((p) => p.handle === 'bob')!;

    const beforeRemovalProject = await fetch(`${baseUrl}/projects/${IDS.projectFamily}`, {
      headers: { Cookie: bobCookie },
    });
    expect(beforeRemovalProject.status).toBe(200);

    // Step B: IdP removes Bob from `oidc-family` (`groups: []`). Next OIDC login syncs removal and refuses re-login!
    const sessionsBeforeRelogin = dbState.current.authSessions.filter((s) => s.principal_id === bob.id).length;
    const relogin = await runOidcCallbackFlow({
      sub: 'sub-bob-revoke',
      preferred_username: 'bob',
      name: 'Bob Member',
      sid: 'sid-bob-denied',
      groups: [],
    }, 'application/json');

    expect(relogin.status).toBe(400);
    expect(relogin.sessionCookie).toBeNull();
    expect(relogin.body?.code).toBe('SSO_LOGIN_GROUP_REFUSED');
    expect(dbState.current.authSessions.filter((s) => s.principal_id === bob.id)).toHaveLength(sessionsBeforeRelogin);
    expect(dbState.current.groupMembers.filter((gm) => gm.account_principal_id === bob.id)).toHaveLength(0);

    // Even BEFORE Bob's earlier login session expires, his group-granted project & report access is IMMEDIATELY gone!
    const listAfterRemoval = await fetch(`${baseUrl}/projects`, {
      headers: { Cookie: bobCookie },
    });
    expect(listAfterRemoval.status).toBe(200);
    expect(((await listAfterRemoval.json()) as any).projects).toEqual([]);

    const pointAfterRemoval = await fetch(`${baseUrl}/projects/${IDS.projectFamily}`, {
      headers: { Cookie: bobCookie },
    });
    expect(pointAfterRemoval.status).toBe(404);

    // AZ-30 invariant: a `local` membership override is preserved across directory sync until locally removed
    await mockPool.query(
      "INSERT INTO group_members (group_id, account_principal_id, source, added_by_principal_id) VALUES ($1, $2, 'local', $3)",
      [IDS.groupFamily, bob.id, IDS.alice],
    );
    const localAdmitted = await runOidcCallbackFlow({
      sub: 'sub-bob-revoke',
      preferred_username: 'bob',
      sid: 'sid-bob-local',
      groups: [],
    });
    expect(localAdmitted.status).toBe(302);
    await mockPool.query('DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2', [
      IDS.groupFamily,
      bob.id,
    ]);

    // Step C: Immediate session termination via OIDC Back-Channel Logout (`sid`), `unlink`, and Account `disabled`
    const nowSec = Math.floor(Date.now() / 1000);
    const logoutJwt = double.signIdToken(ISSUER, {
      iss: ISSUER,
      aud: CLIENT_ID,
      iat: nowSec,
      exp: nowSec + 120,
      jti: 'bcl-jti-1',
      sid: 'sid-bob-live',
      events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
    });
    const bclRes = await fetch(`${baseUrl}/auth/sso/backchannel-logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ logout_token: logoutJwt }).toString(),
    });
    expect(bclRes.status).toBe(200);

    const afterBclRes = await fetch(`${baseUrl}/projects`, {
      headers: { Cookie: bobCookie },
    });
    expect(afterBclRes.status).toBe(401);

    // Unlink revokes any remaining live federated sessions (`sid-bob-local`) in the same transaction (SS-24)
    const localSessionCookie = localAdmitted.sessionCookie!;
    const bobLink = (await identityLinkService.findBySubject(providerId, 'sub-bob-revoke'))!;
    const unlinked = await identityLinkService.unlink(bobLink.id, 'offboarded', SYSTEM_ACTOR);
    expect(unlinked.sessionsRevoked).toBe(1);
    const afterUnlinkRes = await fetch(`${baseUrl}/projects`, {
      headers: { Cookie: localSessionCookie },
    });
    expect(afterUnlinkRes.status).toBe(401);

    // ON DELETE RESTRICT protects a login-whitelisted Group from accidental deletion
    await expect(mockPool.query('DELETE FROM groups WHERE id = $1', [IDS.groupFamily])).rejects.toMatchObject({
      code: '23503',
    });

    // Account disablement revokes sessions and refuses session resolution
    const directSession = await loginSessionService.mint({ principalId: bob.id });
    await principalService.updatePrincipal(bob.id, { status: 'disabled' });
    clearPrincipalCaches();
    const afterDisableRes = await fetch(`${baseUrl}/projects`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(directSession.token)}` },
    });
    expect(afterDisableRes.status).toBe(401);
  });

  it('4. preserves existing owner (`alice`) OIDC login + full access and audits requiredClaims/group-binding policy transitions without leaking claim values', async () => {
    // Transition provider from a legacy username-pinned `requiredClaims` to `{}` and verify audit keys
    await identityProviderService.update(
      providerId,
      { requiredClaims: { preferred_username: ['AliceLegacyPin'] } },
      SYSTEM_ACTOR,
    );
    await identityProviderService.update(
      providerId,
      { requiredClaims: {} },
      SYSTEM_ACTOR,
    );

    const updateAudits = dbState.current.auditEvents.filter((e) => e.action === 'identity_provider.update');
    expect(updateAudits).toHaveLength(2);
    expect(updateAudits[0].metadata).toMatchObject({
      required_claims_keys_before: [],
      required_claims_keys_after: ['preferred_username'],
      group_binding_mode_before: 'claim',
      group_binding_mode_after: 'claim',
      groups_claim_before: 'groups',
      groups_claim_after: 'groups',
    });
    expect(updateAudits[1].metadata).toMatchObject({
      required_claims_keys_before: ['preferred_username'],
      required_claims_keys_after: [],
    });
    expect(JSON.stringify(updateAudits)).not.toContain('AliceLegacyPin');

    // Transactional *Within helpers (identity_provider.policy change-request path) carry the same audit metadata
    const txClient = await mockPool.connect();
    try {
      await txClient.query('BEGIN');
      const stagedProvider = await identityProviderService.createWithin(
        txClient as any,
        {
          name: 'Staged OIDC Policy Target',
          status: 'disabled',
          issuer: 'https://idp-staged.example.test/tenant/relayhall',
          clientId: 'staged-client',
          clientSecret: 'staged-secret',
          subjectImmutable: true,
          provisioningMode: 'jit',
          groupBindingMode: 'claim',
          groupsClaim: 'groups',
          loginGroupWhitelistEnabled: true,
          requiredClaims: { preferred_username: ['StagedSecretPin'] },
        },
        SYSTEM_ACTOR,
      );
      await identityProviderService.updateWithin(
        txClient as any,
        stagedProvider.id,
        { requiredClaims: {} },
        SYSTEM_ACTOR,
      );
      await txClient.query('COMMIT');

      const stagedCreateAudit = dbState.current.auditEvents.find(
        (e) => e.action === 'identity_provider.create' && e.resource_id === stagedProvider.id,
      );
      expect(stagedCreateAudit?.metadata).toMatchObject({
        group_binding_mode: 'claim',
        groups_claim: 'groups',
        login_group_whitelist_enabled: true,
        required_claims_keys: ['preferred_username'],
      });
      const stagedUpdateAudit = dbState.current.auditEvents.find(
        (e) => e.action === 'identity_provider.update' && e.resource_id === stagedProvider.id,
      );
      expect(stagedUpdateAudit?.metadata).toMatchObject({
        group_binding_mode_before: 'claim',
        group_binding_mode_after: 'claim',
        groups_claim_before: 'groups',
        groups_claim_after: 'groups',
        required_claims_keys_before: ['preferred_username'],
        required_claims_keys_after: [],
      });
      expect(JSON.stringify([stagedCreateAudit, stagedUpdateAudit])).not.toContain('StagedSecretPin');
    } finally {
      txClient.release();
    }

    // Owner `alice` signs in via OIDC with group claims and retains full access to all 3 projects and both reports
    const aliceLogin = await runOidcCallbackFlow({
      sub: 'sub-alice-owner',
      preferred_username: 'alice',
      name: 'Alice Owner',
      email: 'alice@example.org',
      groups: ['oidc-operators', 'oidc-family'],
    });
    expect(aliceLogin.status).toBe(302);
    const aliceCookie = aliceLogin.sessionCookie!;

    const aliceProjectsRes = await fetch(`${baseUrl}/projects`, {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceProjectsRes.status).toBe(200);
    const aliceProjects = ((await aliceProjectsRes.json()) as any).projects;
    expect(aliceProjects.map((p: any) => p.id).sort()).toEqual(
      [IDS.projectPrivate, IDS.projectOperators, IDS.projectFamily].sort(),
    );

    const aliceReportsRes = await fetch(`${baseUrl}/reports`, {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceReportsRes.status).toBe(200);
    const aliceReports = ((await aliceReportsRes.json()) as any).reports;
    expect(aliceReports.map((r: any) => r.id).sort()).toEqual(
      [IDS.reportPrivate, IDS.reportFamily].sort(),
    );
  });

  it('5. enforces zero-leak isolation for a new group member (`0` unshared projects, reports, and knowledge compartments; explicit group sharing admits ONLY shared project)', async () => {
    const bobLogin = await runOidcCallbackFlow({
      sub: 'sub-bob-isolation',
      preferred_username: 'bob',
      name: 'Bob Member',
      email: 'bob@example.org',
      groups: ['oidc-family'],
    });
    expect(bobLogin.status).toBe(302);
    const bobCookie = bobLogin.sessionCookie!;
    const bob = dbState.current.principals.find((p) => p.handle === 'bob')!;

    // (a) Before any explicit sharing with `team-family`: 0 projects listed, concealed 404 on every unshared project (read AND write!)
    const initialProjectsRes = await fetch(`${baseUrl}/projects`, {
      headers: { Cookie: bobCookie },
    });
    expect(initialProjectsRes.status).toBe(200);
    expect(((await initialProjectsRes.json()) as any).projects).toEqual([]);

    for (const unsharedProjectId of [IDS.projectPrivate, IDS.projectOperators, IDS.projectFamily]) {
      const pointRead = await fetch(`${baseUrl}/projects/${unsharedProjectId}`, {
        headers: { Cookie: bobCookie },
      });
      expect(pointRead.status).toBe(404);

      const pointPatch = await fetch(`${baseUrl}/projects/${unsharedProjectId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': 'rev-private-1',
          Cookie: bobCookie,
        },
        body: JSON.stringify({ description: 'probe existence' }),
      });
      // Concealed 404 (never 403) so probing PATCH cannot disclose unshared project IDs
      expect(pointPatch.status).toBe(404);
    }

    // (b) 0 unshared Project Reports visible in list or point routes
    const initialReportsRes = await fetch(`${baseUrl}/reports`, {
      headers: { Cookie: bobCookie },
    });
    expect(initialReportsRes.status).toBe(200);
    expect(((await initialReportsRes.json()) as any).reports).toEqual([]);

    for (const reportId of [IDS.reportPrivate, IDS.reportFamily]) {
      const reportPoint = await fetch(`${baseUrl}/reports/${reportId}`, {
        headers: { Cookie: bobCookie },
      });
      expect(reportPoint.status).toBe(404);
    }

    // (c) KnowledgeLifecycleExporter: Bob receives 0 grants on unshared project compartments
    const assertionPair = crypto.generateKeyPairSync('ed25519');
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({
      'sso-group-key': (assertionPair.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
    });
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'sso-group-key';
    resetKnowledgeAssertionKeysetCache();

    const serviceRow: LifecycleRows['source'] = {
      id: IDS.knowledgeService,
      slug: 'knowledge-vault',
      status: 'published',
      retired_at: null,
      descriptor_retired_at: null,
      revision: 'rev-svc-1',
      knowledge_query_endpoint: 'https://knowledge.example.org/search',
      knowledge_get_endpoint: null,
      knowledge_write_endpoint: null,
      knowledge_core_credential_ref: 'knowledge-source/knowledge-vault',
      knowledge_claims_mode: 'asserted',
      knowledge_subject_mode: 'pairwise',
      knowledge_relevant_groups: [IDS.groupOperators, IDS.groupFamily],
      knowledge_allowed_networks: [],
      descriptor: {
        options: [],
        knowledgeSource: {
          classes: [{ key: 'notes', content: 'docs' }],
          compartments: [],
          protocol_version: 2,
          compartment_mode: 'dynamic-opaque',
          categories: ['relaybrain:note'],
        },
      },
    };
    const stateDigest = computeServiceRowStateDigest(serviceRow);
    const exportConfig: LifecycleExportConfig = {
      enabled: true,
      sourceId: IDS.knowledgeService,
      sourceConfigVersion: '1',
      acceptedServiceStates: [stateDigest],
      issuer: 'https://board.example.org',
      actorRef: 'system:lifecycle-exporter',
      accountSelection: 'all-human',
      accountIds: [],
      projectSelection: 'all-projects',
      projectIds: [],
      projectGrants: [],
      personalConsents: [],
      keyRef: 'lifecycle/default',
      kid: 'lifecycle-kid-1',
      outputPath: '/tmp/lifecycle.jwt',
      generationPath: '/tmp/lifecycle.gen',
    };

    const snapshotBefore = createLifecyclePayload(
      exportConfig,
      {
        source: serviceRow,
        accounts: dbState.current.principals.filter((p) => p.kind === 'human') as any,
        groups: dbState.current.groups.map((g) => ({ id: g.id })),
        projects: dbState.current.projects.map((p) => ({
          id: p.id,
          name: p.name,
          status: p.status,
          owner_principal_id: p.owner_principal_id,
        })),
        compartmentGrants: [],
        personalConsents: [],
      },
      1,
      Math.floor(Date.now() / 1000),
    );
    for (const proj of snapshotBefore.projects) {
      // Only owner/admin `alice` holds implicit grants; `bob` and `team-family` hold 0!
      expect(proj.grants.some((g: any) => g.subject_id === bob.id || g.subject_id === IDS.groupFamily)).toBe(false);
      expect(proj.grants.some((g: any) => g.subject_id === IDS.alice)).toBe(true);
    }

    // (d) Explicitly share ONLY `Family Collaboration` with `team-family`
    dbState.current.grants.push(
      {
        id: crypto.randomUUID(),
        grantee_type: 'group',
        grantee_id: IDS.groupFamily,
        resource_type: 'project',
        resource_id: IDS.projectFamily,
        verb: 'read',
        granted_by_principal_id: IDS.alice,
        expires_at: null,
        origin: 'manual',
        created_at: new Date().toISOString(),
      },
      {
        id: crypto.randomUUID(),
        grantee_type: 'group',
        grantee_id: IDS.groupFamily,
        resource_type: 'project',
        resource_id: IDS.projectFamily,
        verb: 'write',
        granted_by_principal_id: IDS.alice,
        expires_at: null,
        origin: 'manual',
        created_at: new Date().toISOString(),
      },
    );

    const afterShareProjectsRes = await fetch(`${baseUrl}/projects`, {
      headers: { Cookie: bobCookie },
    });
    expect(afterShareProjectsRes.status).toBe(200);
    const bobVisibleProjects = ((await afterShareProjectsRes.json()) as any).projects;
    expect(bobVisibleProjects.map((p: any) => p.id)).toEqual([IDS.projectFamily]);

    expect((await fetch(`${baseUrl}/projects/${IDS.projectFamily}`, { headers: { Cookie: bobCookie } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/projects/${IDS.projectPrivate}`, { headers: { Cookie: bobCookie } })).status).toBe(404);
    expect((await fetch(`${baseUrl}/projects/${IDS.projectOperators}`, { headers: { Cookie: bobCookie } })).status).toBe(404);

    // Bob now sees ONLY the Report on `Family Collaboration`, while `Private Owner Report` remains concealed (404)
    const afterShareReportsRes = await fetch(`${baseUrl}/reports`, {
      headers: { Cookie: bobCookie },
    });
    expect(afterShareReportsRes.status).toBe(200);
    const bobVisibleReports = ((await afterShareReportsRes.json()) as any).reports;
    expect(bobVisibleReports.map((r: any) => r.id)).toEqual([IDS.reportFamily]);
    expect((await fetch(`${baseUrl}/reports/${IDS.reportFamily}`, { headers: { Cookie: bobCookie } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/reports/${IDS.reportPrivate}`, { headers: { Cookie: bobCookie } })).status).toBe(404);

    // Knowledge compartment grant for `team-family` on `Family Collaboration` admits ONLY `Family Collaboration`
    const snapshotAfter = createLifecyclePayload(
      exportConfig,
      {
        source: serviceRow,
        accounts: dbState.current.principals.filter((p) => p.kind === 'human') as any,
        groups: dbState.current.groups.map((g) => ({ id: g.id })),
        projects: dbState.current.projects.map((p) => ({
          id: p.id,
          name: p.name,
          status: p.status,
          owner_principal_id: p.owner_principal_id,
        })),
        compartmentGrants: [
          {
            project_id: IDS.projectFamily,
            subject_type: 'group',
            subject_id: IDS.groupFamily,
            operation: 'read',
            consent_ref: 'approval:share-family',
            approval_id: null,
          },
        ],
        personalConsents: [],
      },
      2,
      Math.floor(Date.now() / 1000),
    );
    const familyComp = snapshotAfter.projects.find((p: any) => p.id === IDS.projectFamily)!;
    const privateComp = snapshotAfter.projects.find((p: any) => p.id === IDS.projectPrivate)!;
    const opsComp = snapshotAfter.projects.find((p: any) => p.id === IDS.projectOperators)!;
    expect(familyComp.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject_type: 'group', subject_id: IDS.groupFamily, operation: 'read' }),
      ]),
    );
    expect(privateComp.grants.some((g: any) => g.subject_id === IDS.groupFamily || g.subject_id === bob.id)).toBe(false);
    expect(opsComp.grants.some((g: any) => g.subject_id === IDS.groupFamily || g.subject_id === bob.id)).toBe(false);
  });
});
