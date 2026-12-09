/**
 * F2-MAIN T3d E716 Targets Live Suite (owner rulings E716, E720, E721; ratified
 * design MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md sha 598c4e75, sections 3.1,
 * 4.4, 6, 7 row T3d, 8.2–8.6, Check Notes N6 & N7):
 *
 *   - (M-static) & (M): Migration 187 (`187_main_t3d_e716_targets.sql`),
 *     restating all 66 target types from 186 + the 4 new T3d (E716) target types
 *     (`identity.terminate`, `skill.lifecycle`, `personality.rows`,
 *     `identity_provider.policy`) = 70 target types in full by name in
 *     `approvals_target_type_check`.
 *   - (d22-1) `identity.terminate` (`PR7`: `POST /principals/:id/terminate`, Check Note N6)
 *   - (d22-2) `skill.lifecycle` (`S1`, `X3`, `X4`, `X6`: publish, retire_version, audience, delete)
 *   - (d22-3) `personality.rows` (`PE1`, `PE2`, `PE3`: create, update, retire)
 *   - (d22-4) `identity_provider.policy` (`R36`–`R41`, `R43`–`R45` fileable + `R42` `not_by_nature` per Check Note N7)
 *
 * DESTRUCTIVE: runs against a disposable local PostgreSQL database (`RELAYHALL_TEST_DB_URL`).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');
const FILE_186 = '186_main_t3c_rest_targets.sql';
const FILE_187 = '187_main_t3d_e716_targets.sql';
const FILE_189 = '189_knowledge_note_erase_target.sql';
// DD-7 (card 7caff884): 190 restates 189's vocabulary plus knowledge.document_erase; it is now the newest.
const FILE_190 = '190_knowledge_document_erase_target.sql';
const FILE_198 = '198_connector_object_cap_target.sql';
const FILE_200 = '200_gateway_change_targets.sql';
// CodeMap v2 RM-1b (E961(b)): 202 restates 200's vocabulary plus knowledge.repository_rebuild; it is now the newest.
const FILE_202 = '202_codemap_cq2_cq3_contract.sql';
// F9 Tool Registry Slice 1 (E1053): 207 restates 202's 78 targets plus 4 tool.* targets.
const FILE_207 = '207_tool_registry.sql';
const FILE_215 = '215_f8_messaging_gateway_completion.sql';
const FILE_216 = '216_rc_approvals_target_type_union.sql';
const FILE_219 = '219_connector_selectability.sql';
const FILE_228 = '228_execution_setting_change_requests.sql';
// F7-QUOTA S2 (card 5908f92c, migration 232): principal.quota appended.
const FILE_232 = '232_principal_quota_overrides.sql';
// Runner identity S1 (card 7ad3f3f0, migration 234): connector.invoker_disclosure appended.
const FILE_234 = '234_invoker_provenance_and_disclosure.sql';

const EXPECTED_70_TARGET_TYPES = [
  // Original 44 from migrations 158..180:
  'grant.rows', 'grant.edit', 'grant.revoke',
  'credential.scopes', 'credential.issue', 'credential.revoke',
  'identity.create', 'identity.role', 'identity.status',
  'warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume',
  'group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status',
  'profile.assignment',
  'project.owner', 'task.account_owner', 'report.account_owner',
  'project.default_verifier', 'phase.default_verifier',
  'task.roles', 'charter.revision', 'phase.goal', 'task.access', 'phase.access', 'report.visibility',
  'plugin.capability',
  'knowledge.compartment', 'knowledge.shared_writer',
  'knowledge.source_register', 'knowledge.source_certificate',
  'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase',
  'knowledge.source_configuration',
  'service.lifecycle', 'knowledge.source_retire',
  'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_detach',
  'blueprint.lifecycle',
  // 5 from migration 182 (T2a):
  'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
  // 2 from migration 183 (T2b):
  'skill.owner', 'knowledge.forge_declaration',
  // 5 from migration 184 (T3a):
  'identity.home_group', 'identity.main_appointment', 'connector.register', 'connector.hold_enrolment', 'connector.hold',
  // 6 from migration 185 (T3b):
  'appearance.change', 'webhook.change', 'litellm.change',
  'notification.endpoint', 'directory_group.reference', 'profile.definition',
  // 4 from migration 186 (T3c):
  'task.stream_redact', 'task.native_quarantine',
  'project.create_group_owned', 'group.home_pointer',
  // 4 from migration 187 (T3d / E716):
  'identity.terminate', 'skill.lifecycle',
  'personality.rows', 'identity_provider.policy',
] as const;

const T3D_NEW_TARGETS = [
  'identity.terminate',
  'skill.lifecycle',
  'personality.rows',
  'identity_provider.policy',
] as const;

function vocabularyOf(filePath: string): string[] {
  const sql = fs.readFileSync(filePath, 'utf8');
  const blockMatch = sql.match(/target_type\s+IN\s*\(([\s\S]*?)\)\s*\)/i);
  if (!blockMatch) return [];
  return Array.from(blockMatch[1].matchAll(/'([^']+)'/g), (m) => m[1]);
}

// ═══════════════════════════════════════════════════════════════════════════
// (M-static) Static migration 187 & vocabulary verification
// ═══════════════════════════════════════════════════════════════════════════

describe('(M-static) Migration 187 static file and target vocabulary', () => {
  it('M-static: 187_main_t3d_e716_targets.sql is registered in RESERVED and restates all 70 target types in full by name', () => {
    const sql186Path = path.join(MIGRATIONS_DIR, FILE_186);
    const sql187Path = path.join(MIGRATIONS_DIR, FILE_187);
    expect(fs.existsSync(sql187Path)).toBe(true);
    const sql = fs.readFileSync(sql187Path, 'utf8');
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS approvals_target_type_check');
    expect(sql).toContain('ADD CONSTRAINT approvals_target_type_check');

    const quoted186 = vocabularyOf(sql186Path);
    const quoted187 = vocabularyOf(sql187Path);
    expect(quoted186.length).toBe(66);
    expect(quoted187.length).toBe(70);
    expect(quoted187).toEqual([...quoted186, ...T3D_NEW_TARGETS]);
    expect(quoted187).toEqual([...EXPECTED_70_TARGET_TYPES]);

    const reserved = fs.readFileSync(path.join(MIGRATIONS_DIR, 'RESERVED'), 'utf8');
    expect(reserved).toMatch(/^187\s+/m);

    const {
      CHANGE_TARGET_TYPES,
      T3D_E716_TARGET_TYPES,
      BUILT_TARGET_TYPES,
      OUT_TARGET_TYPES,
    } = require('../utils/changeTargets');
    expect([...T3D_E716_TARGET_TYPES]).toEqual([...T3D_NEW_TARGETS]);
    // Migration 189 (note erase design v1.4) appends one type after 187's 70, and 190 (DD-7) one more after
    // 189's 71: the list is exactly 190's vocabulary, and 189's is 187's plus knowledge.note_erase.
    expect([...CHANGE_TARGET_TYPES]).toEqual([
      ...EXPECTED_70_TARGET_TYPES,
      'knowledge.note_erase',
      'knowledge.document_erase',
      'connector.object_cap',
      'gateway.installation_bind',
      'gateway.venue_override',
      'gateway.venue_bind',
      'identity.platform_link_revoke',
      // CodeMap v2 RM-1b (E961(b), migration 202) + F8 v1.1 (migration 215).
      'knowledge.repository_rebuild',
      // F9 Tool Registry Slice 1 (E1053, migration 207).
      'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set',
      // F8 v1.1 (E1116, migration 215).
      'gateway.broker_audience',
      'gateway.watchdog_override',
      // SD-C1 (E1298, migration 219).
      'task.connector_selection',
      'service.selectability_share',
      // Execution Options v3.8 Slice X5 (migration 228).
      'task.execution_settings',
      // F7-QUOTA S2 (migration 232).
      'principal.quota',
      // Runner identity S1 (migration 234).
      'connector.invoker_disclosure',
    ]);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_190))).toEqual([...EXPECTED_70_TARGET_TYPES, 'knowledge.note_erase', 'knowledge.document_erase']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_198))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_190)), 'connector.object_cap']);
    expect([...CHANGE_TARGET_TYPES]).toEqual(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_234)));
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_228))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_219)), 'task.execution_settings']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_232))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_228)), 'principal.quota']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_234))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_232)), 'connector.invoker_disclosure']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_219))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_216)), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_216))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_207)), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_207))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_202)), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_215))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_202)), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_202))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_200)), 'knowledge.repository_rebuild']);
    expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_189))).toEqual([...EXPECTED_70_TARGET_TYPES, 'knowledge.note_erase']);
    for (const target of T3D_NEW_TARGETS) {
      expect(BUILT_TARGET_TYPES).toContain(target);
      expect(OUT_TARGET_TYPES[target]).toBeUndefined();
    }
    expect(Object.keys(OUT_TARGET_TYPES).sort()).toEqual([
      'agent.mint',
      'credential.expiry',
      'credential.extend',
      'credential.reveal',
      'credential.rotate',
      'credential.transport',
      'knowledge.personal_consent',
      'knowledge.shared_read',
      'project.is_hidden',
      'project.visibility',
      'resource.agent_visibility',
      'service.owner_plane',
      'task.visibility',
    ]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Live DB harness setup
// ═══════════════════════════════════════════════════════════════════════════

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
const HAS_LIVE_DB = Boolean(TEST_DB_URL) || requireLiveDatabase('t3dE716TargetsLive', TEST_DB_URL);
const describeLive = HAS_LIVE_DB ? describe : describe.skip;

describeLive('F2-MAIN T3d E716 targets live PostgreSQL suite (migration 187, d22-1..4)', () => {
  const DEPLOYMENT_ID = '99999999-9999-4999-8999-999999999999';

  if (TEST_DB_URL) {
    const parsed = new URL(TEST_DB_URL);
    const TEST_DB_NAME = parsed.pathname.replace(/^\/+/, '');
    const localDisposable =
      ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname) &&
      (TEST_DB_NAME.endsWith('_test') || TEST_DB_NAME === 'relayhall_test');
    const ciService =
      process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
    if (
      !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME) ||
      (!localDisposable && !ciService)
    ) {
      throw new Error(`t3dE716TargetsLive refuses the non-disposable database target named "${TEST_DB_NAME}"`);
    }

    Object.assign(process.env, {
      DB_HOST: parsed.hostname,
      DB_PORT: parsed.port || '5432',
      DB_NAME: TEST_DB_NAME,
      DB_USER: decodeURIComponent(parsed.username),
      DB_PASSWORD: decodeURIComponent(parsed.password),
      NODE_ENV: 'test',
      RELAYHALL_SESSIONS: 'on',
      JWT_SECRET: crypto.randomBytes(32).toString('hex'),
      DOCKER_HOST_ALIAS: '127.0.0.1',
      RELAYHALL_APPROVAL_QUOTA_PENDING: '1000',
      RELAYHALL_APPROVAL_QUOTA_DAILY: '1000',
      RELAYHALL_DEPLOYMENT_ID: DEPLOYMENT_ID,
      RELAYHALL_IDP_SECRET_T3D: 'super-secret-from-env-t3d-value-987654',
    });
  }

  const express = require('express');
  const { pool } = require('../db/connection');
  const { registerProtectedRoutes } = require('../routeRegistry');
  const { authMiddleware } = require('../middleware/auth');
  const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
  const { apiErrorHandler } = require('../utils/apiErrors');
  const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
  const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
  const { stepUpService } = require('../services/StepUpService');
  const { principalService } = require('../services/PrincipalService');
  const { ssoDiscoveryService } = require('../services/identity/SsoDiscoveryService');

  jest.setTimeout(240_000);

  const REASON = 'T3d E716 target drill: governance change requested for review and decision.';
  const tag = (): string => crypto.randomBytes(4).toString('hex');
  const parseJson = (v: unknown): any => (typeof v === 'string' ? JSON.parse(v) : v);

  interface Caller {
    label: string;
    principalId: string;
    handle: string;
    headers: Record<string, string>;
  }
  interface Bearer extends Caller {
    credentialId: string;
  }
  interface Answer {
    status: number;
    json: any;
    text: string;
  }

  let server: http.Server;
  let origin: string;

  let ROOT: Caller;
  let ADMIN2: Caller;
  let USER: Caller;
  // RF-1: an administrator without the root sentinel, for the direct-door / approval pairs.
  let OPERATOR: Caller;
  let ADMIN_BEARER: Bearer;
  let USER_BEARER: Bearer;

  async function call(
    who: Caller,
    method: string,
    routePath: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<Answer> {
    const response = await fetch(`${origin}${routePath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Connection: 'close',
        ...who.headers,
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  }

  async function makeHuman(role: string, label: string): Promise<{ id: string; handle: string }> {
    const handle = `t3d-${label}-${tag()}`;
    const res = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
      [handle, `T3d ${label}`, role],
    );
    return { id: String(res.rows[0].id), handle };
  }

  async function person(label: string, role: string): Promise<Caller> {
    const created = await makeHuman(role, label);
    const minted = await loginSessionService.mint({ principalId: created.id });
    return {
      label,
      principalId: created.id,
      handle: created.handle,
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
    };
  }

  async function connectorOf(ownerId: string, scopes: string[], label = 'conn'): Promise<Bearer> {
    const handle = `t3d-${label}-${tag()}`;
    const created = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', $2, 'T3d test connector', $3::jsonb) RETURNING id`,
      [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    );
    const id = String(created.rows[0].id);
    await pool.query(
      `INSERT INTO services (slug, name, description, kind, runtime_mode, status, principal_id)
       VALUES ($1, $1, 'T3d test connector service', 'connector', 'direct', 'published', $2)`,
      [handle, id],
    );
    const issued = await principalService.issueCredential(
      {
        principalId: id,
        scopes,
        label: `t3d-cred-${tag()}`,
        transport: 'any',
      },
      { handle: 't3d-suite', authMethod: 'system' as const },
    );
    return {
      label,
      principalId: id,
      handle,
      credentialId: String(issued.credentialId),
      headers: { Authorization: `Bearer ${issued.fullKey}` },
    };
  }

  function stripRefusalHintMeta(body: Record<string, unknown>): Record<string, unknown> {
    const { door: _d, mcp: _m, cli: _c, fields: _f, hint: _h, ...rest } = body;
    return rest;
  }

  async function fileSession(who: Caller, body: Record<string, unknown>): Promise<Answer> {
    return call(who, 'POST', '/approvals/requests', {
      kind: 'change',
      reason: REASON,
      ...stripRefusalHintMeta(body),
    });
  }

  async function fileBearer(who: Bearer, body: Record<string, unknown>): Promise<Answer> {
    return call(who, 'POST', '/delegation/access-requests', {
      kind: 'change',
      reason: REASON,
      ...stripRefusalHintMeta(body),
    });
  }

  async function decide(
    decider: Caller,
    approvalId: string,
    decision: 'approve' | 'deny' = 'approve',
    body: Record<string, unknown> = {},
  ): Promise<Answer & { tokenId: string }> {
    const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
    const ans = await call(decider, 'POST', `/approvals/${approvalId}/${decision}`, {
      stepUpToken: stepUp.token,
      ...body,
    });
    return { ...ans, tokenId: stepUp.tokenId };
  }

  async function createGroupFixture(label: string, featured = true): Promise<string> {
    const groupId = crypto.randomUUID();
    const handle = `group:${groupId}`;
    const name = `T3d Group ${label} ${tag()}`;
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status)
       VALUES ($1, 'group', $2, $3, 'active')`,
      [groupId, handle, name],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, featured)
       VALUES ($1, $2, 'T3d test group', $3)`,
      [groupId, name, featured],
    );
    return groupId;
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json(jsonBodyOptions));
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
      app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
    });
    app.use(apiErrorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    ROOT = await person('root', 'admin');
    ADMIN2 = await person('admin2', 'admin');
    USER = await person('user', 'editor');
    OPERATOR = await person('operator', 'operator');

    ADMIN_BEARER = await connectorOf(
      ROOT.principalId,
      [
        'principals:read',
        'principals:write',
        'services:read',
        'services:write',
        'skills:read',
        'skills:write',
        'tasks:read',
        'tasks:write',
        'projects:read',
        'projects:write',
      ],
      'admin-bearer',
    );
    USER_BEARER = await connectorOf(
      USER.principalId,
      [
        'principals:read',
        'principals:write',
        'skills:read',
        'skills:write',
        'tasks:read',
        'tasks:write',
        'projects:read',
        'projects:write',
      ],
      'user-bearer',
    );
  });

  afterAll(async () => {
    await pool.query(
      `DELETE FROM approvals WHERE target_type = ANY($1::text[])`,
      [[...T3D_NEW_TARGETS]],
    );
    if (server) {
      (server as any).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool.end();
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (M) Live PostgreSQL constraint checks for migration 187
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(M) Live PostgreSQL constraint checks for migration 187', () => {
    it('M187-1: pg_get_constraintdef on approvals_target_type_check contains all 70 target types in exact order', async () => {
      const res = await pool.query(
        `SELECT pg_get_constraintdef(oid) AS def
           FROM pg_constraint
          WHERE conrelid = 'approvals'::regclass
            AND conname = 'approvals_target_type_check'`,
      );
      expect(res.rows.length).toBe(1);
      const def = String(res.rows[0].def);
      const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
      expect(live).toEqual([
        ...EXPECTED_70_TARGET_TYPES,
        'knowledge.note_erase',
        'knowledge.document_erase',
        'connector.object_cap',
        'gateway.installation_bind',
        'gateway.venue_override',
        'gateway.venue_bind',
        'identity.platform_link_revoke',
        // CodeMap v2 RM-1b (E961(b), migration 202) + F8 v1.1 (migration 215).
        'knowledge.repository_rebuild',
        // F9 Tool Registry Slice 1 (E1053, migration 207).
        'tool.connector.enable',
        'tool.connector.disable',
        'tool.connector.owner',
        'tool.manager_group.set',
        'gateway.broker_audience',
        'gateway.watchdog_override',
        'task.connector_selection',
        'service.selectability_share',
        'task.execution_settings',
        'principal.quota',
        'connector.invoker_disclosure',
      ]);
      expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_190))).toEqual([...EXPECTED_70_TARGET_TYPES, 'knowledge.note_erase', 'knowledge.document_erase']);
      expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_198))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_190)), 'connector.object_cap']);
      expect(live).toEqual(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_234)));
      expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_228))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_219)), 'task.execution_settings']);
      expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_232))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_228)), 'principal.quota']);
      expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_234))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_232)), 'connector.invoker_disclosure']);
      expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_219))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_216)), 'task.connector_selection', 'service.selectability_share']);
      expect(vocabularyOf(path.join(MIGRATIONS_DIR, FILE_207))).toEqual([...vocabularyOf(path.join(MIGRATIONS_DIR, FILE_202)), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    });

    it('M187-2: direct SQL INSERT into approvals succeeds inside a rolled-back transaction for all 4 new T3d target types', async () => {
      const client = await pool.connect();
      try {
        for (const targetType of T3D_NEW_TARGETS) {
          await client.query('BEGIN');
          const ins = await client.query(
            `INSERT INTO approvals (
               kind, status, requester_principal_id, session_evidence,
               requested_scopes, requested_rules, reason, pending_expires_at,
               target_type, target_id, change_spec
             ) VALUES (
               'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
               '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
               $3, 'test-target-id', $4::jsonb
             ) RETURNING id, target_type`,
            [
              ROOT.principalId,
              REASON,
              targetType,
              JSON.stringify({ type: targetType, before: {}, requested: { operation: 'test' } }),
            ],
          );
          expect(ins.rows[0].target_type).toBe(targetType);
          await client.query('ROLLBACK');
        }
      } finally {
        client.release();
      }
    });

    it('M187-3: direct SQL INSERT with unknown target_type is rejected (23514), and 186 -> 187 upgrade refuses the 4 new types before 187 and admits them after', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await expect(
          client.query(
            `INSERT INTO approvals (
               kind, status, requester_principal_id, session_evidence,
               requested_scopes, requested_rules, reason, pending_expires_at,
               target_type, target_id, change_spec
             ) VALUES (
               'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
               '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
               'unknown.t3d_target', 'test-target-id', '{"type":"unknown.t3d_target","before":{},"requested":{}}'::jsonb
             )`,
            [ROOT.principalId, REASON],
          ),
        ).rejects.toMatchObject({ code: '23514' });
        await client.query('ROLLBACK');

        // Verify upgrade from 186 -> 187 inside a rolled-back transaction
        await client.query('BEGIN');
        await setAsideRowsOnlyLaterMigrationsAdmit(client, FILE_186);
        await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, FILE_186), 'utf8'));
        for (const targetType of T3D_NEW_TARGETS) {
          await client.query('SAVEPOINT sp_before_187');
          await expect(
            client.query(
              `INSERT INTO approvals (
                 kind, status, requester_principal_id, session_evidence,
                 requested_scopes, requested_rules, reason, pending_expires_at,
                 target_type, target_id, change_spec
               ) VALUES (
                 'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
                 '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
                 $3, 'test-target-id', '{}'::jsonb
               )`,
              [ROOT.principalId, REASON, targetType],
            ),
          ).rejects.toMatchObject({ code: '23514' });
          await client.query('ROLLBACK TO SAVEPOINT sp_before_187');
        }
        await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, FILE_187), 'utf8'));
        for (const targetType of T3D_NEW_TARGETS) {
          const ins = await client.query(
            `INSERT INTO approvals (
               kind, status, requester_principal_id, session_evidence,
               requested_scopes, requested_rules, reason, pending_expires_at,
               target_type, target_id, change_spec
             ) VALUES (
               'change', 'pending', $1, '{"door":"request","authMethod":"session","standing":"root"}'::jsonb,
               '[]'::jsonb, '[]'::jsonb, $2, NOW() + INTERVAL '7 days',
               $3, 'test-target-id', '{}'::jsonb
             ) RETURNING target_type`,
            [ROOT.principalId, REASON, targetType],
          );
          expect(ins.rows[0].target_type).toBe(targetType);
        }
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-1) identity.terminate (PR7, Check Note N6)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-1) identity.terminate (PR7: POST /principals/:id/terminate, Check Note N6)', () => {
    it('RF-1: an approval never terminates the last active root Account (the guard the decide runs, on a rolled-back transaction)', async () => {
      const { assertTerminationLeavesDeciderAndRoot } = require('../services/E716ChangeTargets');
      const lone = await makeHuman('admin', 'lone-root');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE principals SET role = 'editor'
            WHERE kind = 'human' AND parent_principal_id IS NULL AND role IN ('admin', 'orchestrator') AND id <> $1`,
          [lone.id],
        );
        await expect(assertTerminationLeavesDeciderAndRoot(client, lone.id, USER.principalId))
          .rejects.toMatchObject({ code: 'TERMINATE_LAST_ROOT' });
        await client.query(`UPDATE principals SET role = 'admin' WHERE id = $1`, [ROOT.principalId]);
        await expect(assertTerminationLeavesDeciderAndRoot(client, lone.id, ROOT.principalId)).resolves.toBeUndefined();
        await expect(assertTerminationLeavesDeciderAndRoot(client, lone.id, lone.id))
          .rejects.toMatchObject({ code: 'TERMINATE_HOLDS_DECIDER' });
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('returns bearer 403 file hint on PR7, surfaces subtreeCount and holdsDecider on the decision read (Check Note N6), and cascades termination with decisionLedger on principal.terminate', async () => {
      // 1. Create a target Account with a child Connector and a grandchild Agent (subtree of 3)
      const targetAcct = await makeHuman('editor', 'term-target');
      const childConnRes = await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose)
         VALUES ('service', $1, $1, 'active', $2, 'Child connector') RETURNING id`,
        [`t3d-child-conn-${tag()}`, targetAcct.id],
      );
      const childConnId = String(childConnRes.rows[0].id);
      const childAgentRes = await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose)
         VALUES ('service', $1, $1, 'active', $2, 'Second child connector') RETURNING id`,
        [`t3d-child-conn2-${tag()}`, targetAcct.id],
      );
      const childAgentId = String(childAgentRes.rows[0].id);

      // 2. Bearer call to POST /principals/:id/terminate returns 403 with file hint
      const directAns = await call(ADMIN_BEARER, 'POST', `/principals/${targetAcct.id}/terminate`, {
        reason: 'decommission account and subtree',
      });
      expect(directAns.status).toBe(403);
      expect(directAns.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'PR7',
        file: {
          targetType: 'identity.terminate',
          targetId: targetAcct.id,
          change: {
            principalId: targetAcct.id,
            reason: 'decommission account and subtree',
          },
        },
      });

      // 3. Non-admin filer is refused with 403
      const userFileAns = await fileBearer(USER_BEARER, directAns.json.file);
      expect(userFileAns.status).toBe(403);

      // 4. Admin bearer files identity.terminate -> 202
      const fileAns = await fileBearer(ADMIN_BEARER, directAns.json.file);
      expect(fileAns.status).toBe(202);
      const approvalId = String(fileAns.json.approval.id);

      // 5. Check Note N6: GET /approvals/:id as ROOT (not in subtree) shows subtreeCount = 3, holdsDecider = false
      const getAsRoot = await call(ROOT, 'GET', `/approvals/${approvalId}`);
      expect(getAsRoot.status).toBe(200);
      expect(getAsRoot.json.decision.change.subtreeCount).toBe(3);
      expect(getAsRoot.json.decision.change.holdsDecider).toBe(false);
      expect(getAsRoot.json.approval.change.spec.facts).toMatchObject({
        subtreeCount: 3,
        holdsDecider: false,
      });

      // 6. Check Note N6: when a terminate request targets an admin Account (ADMIN2 with 1 child connector, subtreeCount = 2),
      // reading GET /approvals/:id as ADMIN2 surfaces holdsDecider = true!
      const admin2Child = await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose)
         VALUES ('service', $1, $1, 'active', $2, 'Admin2 child connector') RETURNING id`,
        [`t3d-admin2-conn-${tag()}`, ADMIN2.principalId],
      );
      expect(admin2Child.rows.length).toBe(1);

      const selfTermFile = await fileSession(ROOT, {
        targetType: 'identity.terminate',
        targetId: ADMIN2.principalId,
        change: { principalId: ADMIN2.principalId, reason: 'test subtree holds decider' },
      });
      expect(selfTermFile.status).toBe(202);
      const selfTermApprovalId = String(selfTermFile.json.approval.id);

      const getAsAdmin2 = await call(ADMIN2, 'GET', `/approvals/${selfTermApprovalId}`);
      expect(getAsAdmin2.status).toBe(200);
      expect(getAsAdmin2.json.decision.change.subtreeCount).toBe(2);
      expect(getAsAdmin2.json.decision.change.holdsDecider).toBe(true);
      expect(getAsAdmin2.json.approval.change.spec.facts).toMatchObject({
        subtreeCount: 2,
        holdsDecider: true,
      });

      // RF-1 (section 8.3): the flag is enforced, not only shown. A termination whose live subtree holds
      // the decider is not decidable by it, and its approval is refused before anything is written.
      expect(getAsAdmin2.json.decision.decidable).toBe(false);
      expect(getAsAdmin2.json.decision.refusal?.code).toBe('TERMINATE_HOLDS_DECIDER');
      const admin2Approve = await decide(ADMIN2, selfTermApprovalId, 'approve');
      expect([admin2Approve.status, admin2Approve.json?.code]).toEqual([409, 'TERMINATE_HOLDS_DECIDER']);
      expect((await pool.query('SELECT status FROM principals WHERE id = $1', [ADMIN2.principalId])).rows[0].status).toBe('active');
      expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [selfTermApprovalId])).rows[0].status).toBe('pending');

      // Deny the ADMIN2 test request so ADMIN2 stays active
      const denyAdmin2 = await decide(ROOT, selfTermApprovalId, 'deny', { denialReason: 'keep admin2 active' });
      expect(denyAdmin2.status).toBe(200);

      // RF-1 (section 8.3): terminating is root-only on the direct door (manage authority), so an
      // administrator without root is refused the door AND the approval, and nothing is terminated.
      const opDirect = await call(OPERATOR, 'POST', `/principals/${targetAcct.id}/terminate`, { reason: 'operator direct' });
      expect(opDirect.status).toBe(403);
      const opDecide = await decide(OPERATOR, approvalId, 'approve');
      expect([opDecide.status, opDecide.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
      const stillActive = await pool.query(`SELECT status FROM principals WHERE id = ANY($1::uuid[])`, [[targetAcct.id, childConnId, childAgentId]]);
      expect(stillActive.rows.map((r: any) => r.status)).toEqual(['active', 'active', 'active']);
      expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [approvalId])).rows[0].status).toBe('pending');

      // 7. Approve the targetAcct termination request as ROOT -> 200
      const decAns = await decide(ROOT, approvalId, 'approve');
      expect(decAns.status).toBe(200);
      expect(decAns.json.approval.status).toBe('approved');
      expect(decAns.json.approval.change.appliedAt).toBeTruthy();

      // Verify all 3 principals in the subtree are now terminated
      const pRows = await pool.query(
        `SELECT id, status FROM principals WHERE id = ANY($1::uuid[])`,
        [[targetAcct.id, childConnId, childAgentId]],
      );
      expect(pRows.rows.length).toBe(3);
      for (const row of pRows.rows) {
        expect(row.status).toBe('terminated');
      }

      // Verify principal.terminate audit row carries decisionLedger
      const auditRes = await pool.query(
        `SELECT action, actor_principal_id, metadata
           FROM audit_events
          WHERE action = 'principal.terminate' AND resource_id = $1
          ORDER BY occurred_at DESC LIMIT 1`,
        [targetAcct.id],
      );
      expect(auditRes.rows.length).toBe(1);
      expect(auditRes.rows[0].actor_principal_id).toBe(ROOT.principalId);
      const meta = parseJson(auditRes.rows[0].metadata);
      expect(meta.decisionLedger).toMatchObject({
        approvalId,
        deciderPrincipalId: ROOT.principalId,
      });
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-2) skill.lifecycle (S1, X3, X4, X6)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-2) skill.lifecycle (S1 publish, X3 retire_version, X4 audience, X6 delete)', () => {
    it('supports publish (with independent-review enforcement), retire_version, audience, and delete with decisionLedger audit attribution', async () => {
      // 1. Create a skill owned by ROOT with version 1 in_review authored by USER, and version 2 in_review authored by ROOT
      const skillId = crypto.randomUUID();
      const v1Id = crypto.randomUUID();
      const v2Id = crypto.randomUUID();
      const skillInsert = await pool.query(
        `INSERT INTO skills (id, name, is_global, owner_principal_id)
         VALUES ($1, $2, FALSE, $3)
         RETURNING revision::text AS revision`,
        [skillId, `t3d-skill-${tag()}`, ROOT.principalId],
      );
      let rev = String(skillInsert.rows[0].revision);

      await pool.query(
        `INSERT INTO skill_versions
           (id, skill_id, version, skill_md, description, category, tags, config, provenance, created_by_principal_id)
         VALUES
           ($1, $3, 1, '# Skill v1', 'Version 1 by USER', 'ops', '{}', '{}'::jsonb, 'human-authored', $4),
           ($2, $3, 2, '# Skill v2', 'Version 2 by ROOT', 'ops', '{}', '{}'::jsonb, 'human-authored', $5)`,
        [v1Id, v2Id, skillId, USER.principalId, ROOT.principalId],
      );
      await pool.query(
        `INSERT INTO skill_version_events (skill_version_id, status, actor_principal_id, note)
         VALUES
           ($1, 'draft', $3, 'Initial draft'),
           ($1, 'review', $3, 'Submitted for review'),
           ($2, 'draft', $4, 'Second draft'),
           ($2, 'review', $4, 'Submitted for review')`,
        [v1Id, v2Id, USER.principalId, ROOT.principalId],
      );

      // 2. S1: Bearer POST /skills/:id/versions/1/publish returns 403 with file hint
      const pubDirect = await call(
        ADMIN_BEARER,
        'POST',
        `/skills/${skillId}/versions/1/publish`,
        { note: 'publish v1' },
        { 'If-Match': `"${rev}"` },
      );
      expect(pubDirect.status).toBe(403);
      expect(pubDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'S1',
        file: {
          targetType: 'skill.lifecycle',
          targetId: skillId,
          change: {
            operation: 'publish',
            version: 1,
            note: 'publish v1',
            expectedRevision: rev,
          },
        },
      });

      // 3. S1 independent review guard: file publish for version 2 (authored by ROOT) and verify ROOT cannot self-approve it (409 INDEPENDENT_REVIEW_REQUIRED), while ADMIN2 CAN approve it
      const fileV2Pub = await fileBearer(ADMIN_BEARER, {
        targetType: 'skill.lifecycle',
        targetId: skillId,
        change: {
          operation: 'publish',
          version: 2,
          note: 'publish v2',
          expectedRevision: rev,
        },
      });
      expect(fileV2Pub.status).toBe(202);
      const v2PubApprovalId = String(fileV2Pub.json.approval.id);

      const selfPubDecide = await decide(ROOT, v2PubApprovalId, 'approve');
      expect(selfPubDecide.status).toBe(409);
      expect(selfPubDecide.json.code).toBe('INDEPENDENT_REVIEW_REQUIRED');

      const denyV2Pub = await decide(ROOT, v2PubApprovalId, 'deny', { denialReason: 'will publish v1 first' });
      expect(denyV2Pub.status).toBe(200);

      // 4. File and approve publish for version 1 (authored by USER, decided by ROOT) -> 200
      const fileV1Pub = await fileBearer(ADMIN_BEARER, pubDirect.json.file);
      expect(fileV1Pub.status).toBe(202);
      const v1PubApprovalId = String(fileV1Pub.json.approval.id);

      const v1PubDecide = await decide(ROOT, v1PubApprovalId, 'approve');
      expect(v1PubDecide.status).toBe(200);

      const pubAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'skill.publish' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [skillId],
      );
      expect(pubAudit.rows.length).toBe(1);
      expect(parseJson(pubAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: v1PubApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // Refresh revision after publish
      rev = String((await pool.query(`SELECT revision::text AS revision FROM skills WHERE id = $1`, [skillId])).rows[0].revision);

      // 5. X4: Bearer PATCH /skills/:id/audience returns 403 with file hint -> file & approve -> 200
      const audDirect = await call(
        ADMIN_BEARER,
        'PATCH',
        `/skills/${skillId}/audience`,
        { is_global: true },
        { 'If-Match': `"${rev}"` },
      );
      expect(audDirect.status).toBe(403);
      expect(audDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'X4',
        file: {
          targetType: 'skill.lifecycle',
          targetId: skillId,
          change: {
            operation: 'audience',
            is_global: true,
            expectedRevision: rev,
          },
        },
      });

      const fileAud = await fileBearer(ADMIN_BEARER, audDirect.json.file);
      expect(fileAud.status).toBe(202);
      const audApprovalId = String(fileAud.json.approval.id);
      const audDecide = await decide(ROOT, audApprovalId, 'approve');
      expect(audDecide.status).toBe(200);

      const skillAfterAud = await pool.query(`SELECT is_global, revision::text AS revision FROM skills WHERE id = $1`, [skillId]);
      expect(skillAfterAud.rows[0].is_global).toBe(true);
      rev = String(skillAfterAud.rows[0].revision);

      const audAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'skill.set_global' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [skillId],
      );
      expect(audAudit.rows.length).toBe(1);
      expect(parseJson(audAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: audApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // 6. X3: Bearer POST /skills/:id/versions/1/retire returns 403 with file hint -> file & approve -> 200
      const retDirect = await call(
        ADMIN_BEARER,
        'POST',
        `/skills/${skillId}/versions/1/retire`,
        { note: 'retiring v1' },
        { 'If-Match': `"${rev}"` },
      );
      expect(retDirect.status).toBe(403);
      expect(retDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'X3',
        file: {
          targetType: 'skill.lifecycle',
          targetId: skillId,
          change: {
            operation: 'retire_version',
            version: 1,
            note: 'retiring v1',
            expectedRevision: rev,
          },
        },
      });

      const fileRet = await fileBearer(ADMIN_BEARER, retDirect.json.file);
      expect(fileRet.status).toBe(202);
      const retApprovalId = String(fileRet.json.approval.id);
      const retDecide = await decide(ROOT, retApprovalId, 'approve');
      expect(retDecide.status).toBe(200);

      const retAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'skill.retire' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [skillId],
      );
      expect(retAudit.rows.length).toBe(1);
      expect(parseJson(retAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: retApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // Refresh revision
      rev = String((await pool.query(`SELECT revision::text AS revision FROM skills WHERE id = $1`, [skillId])).rows[0].revision);

      // 7. X6: DELETE /skills/:id refuses with 409 SKILL_HAS_HISTORY when versions exist, and succeeds on a versionless skill
      const delWithHistory = await fileBearer(ADMIN_BEARER, {
        targetType: 'skill.lifecycle',
        targetId: skillId,
        change: { operation: 'delete', expectedRevision: rev },
      });
      expect(delWithHistory.status).toBe(409);
      expect(delWithHistory.json.code).toBe('SKILL_HAS_HISTORY');

      const emptySkillId = crypto.randomUUID();
      const emptySkillIns = await pool.query(
        `INSERT INTO skills (id, name, is_global, owner_principal_id)
         VALUES ($1, $2, FALSE, $3)
         RETURNING revision::text AS revision`,
        [emptySkillId, `t3d-empty-skill-${tag()}`, ROOT.principalId],
      );
      const emptyRev = String(emptySkillIns.rows[0].revision);

      const delDirect = await call(
        ADMIN_BEARER,
        'DELETE',
        `/skills/${emptySkillId}`,
        undefined,
        { 'If-Match': `"${emptyRev}"` },
      );
      expect(delDirect.status).toBe(403);
      expect(delDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'X6',
        file: {
          targetType: 'skill.lifecycle',
          targetId: emptySkillId,
          change: {
            operation: 'delete',
            expectedRevision: emptyRev,
          },
        },
      });

      const fileDel = await fileBearer(ADMIN_BEARER, delDirect.json.file);
      expect(fileDel.status).toBe(202);
      const delApprovalId = String(fileDel.json.approval.id);
      const delDecide = await decide(ROOT, delApprovalId, 'approve');
      expect(delDecide.status).toBe(200);

      const emptyCheck = await pool.query(`SELECT id FROM skills WHERE id = $1`, [emptySkillId]);
      expect(emptyCheck.rows.length).toBe(0);

      const delAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'skill.delete' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [emptySkillId],
      );
      expect(delAudit.rows.length).toBe(1);
      expect(parseJson(delAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: delApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-3) personality.rows (PE1, PE2, PE3)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-3) personality.rows (PE1 create, PE2 update, PE3 retire)', () => {
    it('files and applies create, update, and retire on personality.rows with decisionLedger audit attribution, and refuses built-in personalities', async () => {
      const slug = `t3d-pers-${tag()}`;

      // 1. PE1: Bearer POST /personalities returns 403 with file hint
      const createDirect = await call(ADMIN_BEARER, 'POST', '/personalities', {
        slug,
        name: 'T3d Reviewer',
        description: 'Reviews T3d changes',
        category: 'engineering',
        color: '#2563EB',
        content: 'Always verify migration constraints and audit ledgers.',
      });
      expect(createDirect.status).toBe(403);
      expect(createDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'PE1',
        file: {
          targetType: 'personality.rows',
          targetId: slug,
          change: {
            operation: 'create',
            slug,
            name: 'T3d Reviewer',
          },
        },
      });

      const fileCreate = await fileBearer(ADMIN_BEARER, createDirect.json.file);
      expect(fileCreate.status).toBe(202);
      const createApprovalId = String(fileCreate.json.approval.id);

      // RF-1 (section 8.3): personality writes are root-only on the direct door (manage authority), so
      // an administrator without root is refused the door AND the approval, and no row is written.
      const opDirect = await call(OPERATOR, 'POST', '/personalities', {
        slug, name: 'T3d Reviewer', description: 'operator direct', category: 'engineering', color: '#2563EB', content: 'operator direct',
      });
      expect(opDirect.status).toBe(403);
      const opDecide = await decide(OPERATOR, createApprovalId, 'approve');
      expect([opDecide.status, opDecide.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
      expect((await pool.query('SELECT 1 FROM personalities WHERE slug = $1', [slug])).rows).toHaveLength(0);
      expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [createApprovalId])).rows[0].status).toBe('pending');

      const createDecide = await decide(ROOT, createApprovalId, 'approve');
      expect(createDecide.status).toBe(200);
      const personalityId = String(createDecide.json.approval.change.appliedEffect.personalityId);
      expect(personalityId).toBeTruthy();

      const createAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'personality.create' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [personalityId],
      );
      expect(createAudit.rows.length).toBe(1);
      expect(parseJson(createAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: createApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // 2. PE2: Bearer PUT /personalities/:id returns 403 with file hint
      const updateDirect = await call(ADMIN_BEARER, 'PATCH', `/personalities/${personalityId}`, {
        name: 'T3d Principal Reviewer',
        description: 'Updated description',
      });
      expect(updateDirect.status).toBe(403);
      expect(updateDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'PE2',
        file: {
          targetType: 'personality.rows',
          targetId: personalityId,
          change: {
            operation: 'update',
            name: 'T3d Principal Reviewer',
            description: 'Updated description',
          },
        },
      });

      const fileUpdate = await fileBearer(ADMIN_BEARER, updateDirect.json.file);
      expect(fileUpdate.status).toBe(202);
      const updateApprovalId = String(fileUpdate.json.approval.id);

      const updateDecide = await decide(ROOT, updateApprovalId, 'approve');
      expect(updateDecide.status).toBe(200);

      const persRow = await pool.query(`SELECT name, description FROM personalities WHERE id = $1`, [personalityId]);
      expect(persRow.rows[0]).toEqual({
        name: 'T3d Principal Reviewer',
        description: 'Updated description',
      });

      const updateAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'personality.update' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [personalityId],
      );
      expect(updateAudit.rows.length).toBe(1);
      expect(parseJson(updateAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: updateApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // 3. Built-in personality ('generalist') is refused with 409 PERSONALITY_NOT_MANAGED
      const builtinFile = await fileBearer(ADMIN_BEARER, {
        targetType: 'personality.rows',
        targetId: 'generalist',
        change: { operation: 'retire' },
      });
      expect(builtinFile.status).toBe(409);
      expect(builtinFile.json.code).toBe('PERSONALITY_NOT_MANAGED');

      // 4. PE3: Bearer DELETE /personalities/:id returns 403 with file hint
      const retireDirect = await call(ADMIN_BEARER, 'DELETE', `/personalities/${personalityId}`, {
        reason: 'no longer needed',
      });
      expect(retireDirect.status).toBe(403);
      expect(retireDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'PE3',
        file: {
          targetType: 'personality.rows',
          targetId: personalityId,
          change: {
            operation: 'retire',
            reason: 'no longer needed',
          },
        },
      });

      const fileRetire = await fileBearer(ADMIN_BEARER, retireDirect.json.file);
      expect(fileRetire.status).toBe(202);
      const retireApprovalId = String(fileRetire.json.approval.id);

      const retireDecide = await decide(ROOT, retireApprovalId, 'approve');
      expect(retireDecide.status).toBe(200);

      const afterRetire = await pool.query(`SELECT retired_at, retired_reason FROM personalities WHERE id = $1`, [personalityId]);
      expect(afterRetire.rows.length).toBe(1);
      expect(afterRetire.rows[0].retired_at).toBeTruthy();
      expect(afterRetire.rows[0].retired_reason).toBe('no longer needed');

      const retireAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'personality.retire' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [personalityId],
      );
      expect(retireAudit.rows.length).toBe(1);
      expect(parseJson(retireAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: retireApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // (d22-4) identity_provider.policy (R36..R41, R43..R45 + R42 not_by_nature)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('(d22-4) identity_provider.policy (R36–R41, R43–R45 fileable, R42 not_by_nature, Check Note N7)', () => {
    it('refuses raw secrets (422 SECRET_VALUE_REFUSED), marks R42 notFileable (Check Note N7), and executes create, update, scim_client_set/clear, login_group_add/remove, test_connection, unlink, and delete with decisionLedger', async () => {
      const issuer = `https://idp-${tag()}.example.org`;

      // 1. Check Note N7: raw clientSecret in change request is refused with 422 SECRET_VALUE_REFUSED
      const rawSecretFile = await fileBearer(ADMIN_BEARER, {
        targetType: 'identity_provider.policy',
        targetId: issuer,
        change: {
          operation: 'create',
          name: 'Raw Secret IdP',
          issuer,
          clientId: 'client-1',
          clientSecret: 'raw-secret-must-be-refused',
          subjectImmutable: true,
        },
      });
      expect(rawSecretFile.status).toBe(422);
      expect(rawSecretFile.json.code).toBe('SECRET_VALUE_REFUSED');

      // RF-1 (review brief 3.2): a provider secret is named only by a declared reference
      // (RELAYHALL_IDP_SECRET_*). The board's own secrets are never readable through it, and the
      // refusal is the same whether or not the named variable exists in this process.
      const envRefFiling = (field: 'clientSecretEnv' | 'clientPrivateKeyEnv', name: string) => fileBearer(ADMIN_BEARER, {
        targetType: 'identity_provider.policy',
        targetId: issuer,
        change: {
          operation: 'create', name: 'Env Ref IdP', issuer, clientId: 'client-env',
          clientAuthMethod: field === 'clientSecretEnv' ? 'client_secret_basic' : 'private_key_jwt',
          [field]: name, subjectImmutable: true, status: 'disabled', provisioningMode: 'invited',
        },
      });
      expect(typeof process.env.JWT_SECRET).toBe('string');
      expect(process.env.RF1_SURELY_UNSET_VARIABLE).toBeUndefined();
      const jwtRef = await envRefFiling('clientSecretEnv', 'JWT_SECRET');
      const unsetRef = await envRefFiling('clientSecretEnv', 'RF1_SURELY_UNSET_VARIABLE');
      const dbRef = await envRefFiling('clientPrivateKeyEnv', 'DB_PASSWORD');
      for (const refused of [jwtRef, unsetRef, dbRef]) {
        expect([refused.status, refused.json?.code]).toEqual([422, 'INVALID_SECRET_ENV_REF']);
        expect(JSON.stringify(refused.json)).not.toContain(String(process.env.JWT_SECRET));
      }
      expect(unsetRef.json.message).toBe(jwtRef.json.message);
      expect(unsetRef.json.message).not.toContain('JWT_SECRET');

      // The decide re-checks the reference before reading any variable (a request filed before the
      // namespace existed cannot be altered after filing, so the resolver the apply calls is asked directly).
      const { resolveEnvSecretAtApply } = require('../services/E716ChangeTargets');
      expect(() => resolveEnvSecretAtApply('JWT_SECRET', 'clientSecretEnv')).toThrow(expect.objectContaining({ code: 'INVALID_SECRET_ENV_REF' }));
      expect(() => resolveEnvSecretAtApply('RF1_SURELY_UNSET_VARIABLE', 'clientSecretEnv')).toThrow(expect.objectContaining({ code: 'INVALID_SECRET_ENV_REF' }));
      expect(resolveEnvSecretAtApply('RELAYHALL_IDP_SECRET_T3D', 'clientSecretEnv')).toBe(process.env.RELAYHALL_IDP_SECRET_T3D);

      // 2. R36: Bearer POST /identity-providers returns 403 with file hint -> file with clientSecretEnv -> approve -> 200
      const createDirect = await call(ADMIN_BEARER, 'POST', '/identity-providers', {
        name: 'Corp OIDC',
        issuer,
        clientId: 'rh-oidc-client',
        clientAuthMethod: 'client_secret_basic',
        clientSecretEnv: 'RELAYHALL_IDP_SECRET_T3D',
        subjectImmutable: true,
        status: 'disabled',
        provisioningMode: 'invited',
      });
      expect(createDirect.status).toBe(403);
      expect(createDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R36',
        file: {
          targetType: 'identity_provider.policy',
          targetId: issuer,
        },
      });

      const fileCreate = await fileBearer(ADMIN_BEARER, createDirect.json.file);
      expect(fileCreate.status).toBe(202);
      const createApprovalId = String(fileCreate.json.approval.id);

      const createDecide = await decide(ROOT, createApprovalId, 'approve');
      expect(createDecide.status).toBe(200);
      const providerId = String(createDecide.json.approval.change.appliedEffect.providerId);
      expect(providerId).toBeTruthy();

      const idpRow = await pool.query(
        `SELECT name, issuer, client_secret_ct IS NOT NULL AS has_secret FROM identity_providers WHERE id = $1`,
        [providerId],
      );
      expect(idpRow.rows[0]).toEqual({
        name: 'Corp OIDC',
        issuer,
        has_secret: true,
      });

      const createAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_provider.create' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [providerId],
      );
      expect(createAudit.rows.length).toBe(1);
      expect(parseJson(createAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: createApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // 3. Check Note N7: R42 (POST /identity-providers/:id/invitations) returns notFileable (mints one-time invitation code)
      const inviteDirect = await call(ADMIN_BEARER, 'POST', `/identity-providers/${providerId}/invitations`, {
        newAccountIntent: true,
      });
      expect(inviteDirect.status).toBe(403);
      expect(inviteDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R42',
      });
      expect(inviteDirect.json.file).toBeUndefined();
      expect(inviteDirect.json.notFileable?.reason).toContain('one-time invitation code');

      // 4. R37: Bearer PATCH /identity-providers/:id -> file & approve update
      const updateDirect = await call(ADMIN_BEARER, 'PATCH', `/identity-providers/${providerId}`, {
        name: 'Corp OIDC Updated',
        loginGroupWhitelistEnabled: true,
      });
      expect(updateDirect.status).toBe(403);
      expect(updateDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R37',
        file: {
          targetType: 'identity_provider.policy',
          targetId: providerId,
          change: {
            operation: 'update',
            name: 'Corp OIDC Updated',
            loginGroupWhitelistEnabled: true,
          },
        },
      });

      const fileUpdate = await fileBearer(ADMIN_BEARER, updateDirect.json.file);
      expect(fileUpdate.status).toBe(202);
      const updateApprovalId = String(fileUpdate.json.approval.id);
      const updateDecide = await decide(ROOT, updateApprovalId, 'approve');
      expect(updateDecide.status).toBe(200);

      const updateAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_provider.update' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [providerId],
      );
      expect(updateAudit.rows.length).toBe(1);
      expect(parseJson(updateAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: updateApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // 5. R38 & R39: PUT & DELETE /identity-providers/:id/scim-client (scim_client_set & scim_client_clear)
      const scimHandle = `t3d-scim-${tag()}`;
      const scimPrincRes = await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose)
         VALUES ('service', $1, $1, 'active', NULL, 'SCIM provisioning service account') RETURNING id`,
        [scimHandle],
      );
      const scimPrincipalId = String(scimPrincRes.rows[0].id);
      const scimConnHandle = `${scimHandle}-conn`;
      const scimConnRes = await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose)
         VALUES ('service', $1, $1, 'active', $2, 'SCIM provisioning connector') RETURNING id`,
        [scimConnHandle, scimPrincipalId],
      );
      const scimConnPrincipalId = String(scimConnRes.rows[0].id);
      await pool.query(
        `INSERT INTO services (slug, name, description, kind, runtime_mode, status, principal_id)
         VALUES ($1, $1, 'SCIM connector service', 'connector', 'direct', 'published', $2)`,
        [scimConnHandle, scimConnPrincipalId],
      );

      const scimSetDirect = await call(ADMIN_BEARER, 'PUT', `/identity-providers/${providerId}/scim-client`, {
        principalId: scimPrincipalId,
      });
      expect(scimSetDirect.status).toBe(403);
      expect(scimSetDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R38',
        file: {
          targetType: 'identity_provider.policy',
          targetId: providerId,
          change: {
            operation: 'scim_client_set',
            principalId: scimPrincipalId,
          },
        },
      });

      const fileScimSet = await fileBearer(ADMIN_BEARER, scimSetDirect.json.file);
      expect(fileScimSet.status).toBe(202);
      const scimSetApprovalId = String(fileScimSet.json.approval.id);
      const scimSetDecide = await decide(ROOT, scimSetApprovalId, 'approve');
      expect(scimSetDecide.status).toBe(200);

      const scimSetAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_provider.scim_client.set' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [providerId],
      );
      expect(scimSetAudit.rows.length).toBe(1);
      expect(parseJson(scimSetAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: scimSetApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      const scimClearDirect = await call(ADMIN_BEARER, 'DELETE', `/identity-providers/${providerId}/scim-client`);
      expect(scimClearDirect.status).toBe(403);
      expect(scimClearDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R39',
        file: {
          targetType: 'identity_provider.policy',
          targetId: providerId,
          change: {
            operation: 'scim_client_clear',
          },
        },
      });

      const fileScimClear = await fileBearer(ADMIN_BEARER, scimClearDirect.json.file);
      expect(fileScimClear.status).toBe(202);
      const scimClearApprovalId = String(fileScimClear.json.approval.id);
      const scimClearDecide = await decide(ROOT, scimClearApprovalId, 'approve');
      expect(scimClearDecide.status).toBe(200);

      const scimClearAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_provider.scim_client.clear' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [providerId],
      );
      expect(scimClearAudit.rows.length).toBe(1);
      expect(parseJson(scimClearAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: scimClearApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // 6. R43 & R44: POST & DELETE /identity-providers/:id/login-groups (login_group_add & login_group_remove)
      const loginGroupId = await createGroupFixture('idp-login');
      const lgAddDirect = await call(ADMIN_BEARER, 'POST', `/identity-providers/${providerId}/login-groups`, {
        groupId: loginGroupId,
      });
      expect(lgAddDirect.status).toBe(403);
      expect(lgAddDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R43',
        file: {
          targetType: 'identity_provider.policy',
          targetId: providerId,
          change: {
            operation: 'login_group_add',
            groupId: loginGroupId,
          },
        },
      });

      const fileLgAdd = await fileBearer(ADMIN_BEARER, lgAddDirect.json.file);
      expect(fileLgAdd.status).toBe(202);
      const lgAddApprovalId = String(fileLgAdd.json.approval.id);
      const lgAddDecide = await decide(ROOT, lgAddApprovalId, 'approve');
      expect(lgAddDecide.status).toBe(200);

      const lgAddAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_provider.login_group_add' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [providerId],
      );
      expect(lgAddAudit.rows.length).toBe(1);
      expect(parseJson(lgAddAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: lgAddApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      const lgRemDirect = await call(
        ADMIN_BEARER,
        'DELETE',
        `/identity-providers/${providerId}/login-groups/${loginGroupId}`,
      );
      expect(lgRemDirect.status).toBe(403);
      expect(lgRemDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R44',
        file: {
          targetType: 'identity_provider.policy',
          targetId: providerId,
          change: {
            operation: 'login_group_remove',
            groupId: loginGroupId,
          },
        },
      });

      const fileLgRem = await fileBearer(ADMIN_BEARER, lgRemDirect.json.file);
      expect(fileLgRem.status).toBe(202);
      const lgRemApprovalId = String(fileLgRem.json.approval.id);
      const lgRemDecide = await decide(ROOT, lgRemApprovalId, 'approve');
      expect(lgRemDecide.status).toBe(200);

      const lgRemAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_provider.login_group_remove' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [providerId],
      );
      expect(lgRemAudit.rows.length).toBe(1);
      expect(parseJson(lgRemAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: lgRemApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // 7. R41: POST /identity-providers/:id/test-connection (test_connection)
      const testConnDirect = await call(ADMIN_BEARER, 'POST', `/identity-providers/${providerId}/test-connection`);
      expect(testConnDirect.status).toBe(403);
      expect(testConnDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R41',
        file: {
          targetType: 'identity_provider.policy',
          targetId: providerId,
          change: {
            operation: 'test_connection',
          },
        },
      });

      const spyDiscovery = jest.spyOn(ssoDiscoveryService, 'metadata').mockResolvedValueOnce({
        issuer,
        authorizationEndpoint: new URL(`${issuer}/authorize`),
        tokenEndpoint: new URL(`${issuer}/token`),
        jwksUri: new URL(`${issuer}/jwks`),
        endSessionEndpoint: null,
        backchannelLogoutSupported: false,
        idTokenSigningAlgValuesSupported: ['RS256'],
        fetchedAt: Date.now(),
      });
      try {
        const fileTestConn = await fileBearer(ADMIN_BEARER, testConnDirect.json.file);
        expect(fileTestConn.status).toBe(202);
        const testConnApprovalId = String(fileTestConn.json.approval.id);
        const testConnDecide = await decide(ROOT, testConnApprovalId, 'approve');
        expect(testConnDecide.status).toBe(200);

        const testConnAudit = await pool.query(
          `SELECT metadata FROM audit_events WHERE action = 'identity_provider.test_connection' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
          [providerId],
        );
        expect(testConnAudit.rows.length).toBe(1);
        expect(parseJson(testConnAudit.rows[0].metadata).decisionLedger).toMatchObject({
          approvalId: testConnApprovalId,
          deciderPrincipalId: ROOT.principalId,
        });
      } finally {
        spyDiscovery.mockRestore();
      }

      // 8. R45: DELETE /identity-providers/links/:linkId (unlink)
      const linkIns = await pool.query(
        `INSERT INTO identity_links (account_principal_id, link_kind, state, identity_provider_id, subject)
         VALUES ($1, 'sso', 'expected', $2, $3) RETURNING id`,
        [USER.principalId, providerId, `sub-${tag()}`],
      );
      const linkId = String(linkIns.rows[0].id);

      const unlinkDirect = await call(ADMIN_BEARER, 'DELETE', `/identity-providers/links/${linkId}`, {
        reason: 'remove stale sso link',
      });
      expect(unlinkDirect.status).toBe(403);
      expect(unlinkDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R45',
        file: {
          targetType: 'identity_provider.policy',
          targetId: linkId,
          change: {
            operation: 'unlink',
            linkId,
            reason: 'remove stale sso link',
          },
        },
      });

      const fileUnlink = await fileBearer(ADMIN_BEARER, unlinkDirect.json.file);
      expect(fileUnlink.status).toBe(202);
      const unlinkApprovalId = String(fileUnlink.json.approval.id);
      const unlinkDecide = await decide(ROOT, unlinkApprovalId, 'approve');
      expect(unlinkDecide.status).toBe(200);

      const linkCheck = await pool.query(`SELECT revoked_at, revoke_reason FROM identity_links WHERE id = $1`, [linkId]);
      expect(linkCheck.rows.length).toBe(1);
      expect(linkCheck.rows[0].revoked_at).toBeTruthy();
      expect(linkCheck.rows[0].revoke_reason).toBe('remove stale sso link');

      const unlinkAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_link.unlink' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [linkId],
      );
      expect(unlinkAudit.rows.length).toBe(1);
      expect(parseJson(unlinkAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: unlinkApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });

      // Clean up test fixture identity_link row so R40 delete (which enforces SS-8 no-historical-links) can proceed
      await pool.query(`DELETE FROM identity_links WHERE id = $1`, [linkId]);

      // 9. R40: DELETE /identity-providers/:id (delete)
      const deleteDirect = await call(ADMIN_BEARER, 'DELETE', `/identity-providers/${providerId}`);
      expect(deleteDirect.status).toBe(403);
      expect(deleteDirect.json).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'R40',
        file: {
          targetType: 'identity_provider.policy',
          targetId: providerId,
          change: {
            operation: 'delete',
          },
        },
      });

      const fileDelete = await fileBearer(ADMIN_BEARER, deleteDirect.json.file);
      expect(fileDelete.status).toBe(202);
      const deleteApprovalId = String(fileDelete.json.approval.id);
      const deleteDecide = await decide(ROOT, deleteApprovalId, 'approve');
      expect(deleteDecide.status).toBe(200);

      const idpAfterDel = await pool.query(`SELECT id FROM identity_providers WHERE id = $1`, [providerId]);
      expect(idpAfterDel.rows.length).toBe(0);

      const deleteAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE action = 'identity_provider.delete' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [providerId],
      );
      expect(deleteAudit.rows.length).toBe(1);
      expect(parseJson(deleteAudit.rows[0].metadata).decisionLedger).toMatchObject({
        approvalId: deleteApprovalId,
        deciderPrincipalId: ROOT.principalId,
      });
    });
  });
});
