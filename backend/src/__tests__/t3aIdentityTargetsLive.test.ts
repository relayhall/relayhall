/**
 * Live verification for slice F2 · MAIN T3a targets: identity
 * (card 1fd0327e-a12e-4b74-bb8b-2736fa7ac9a1; MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md).
 *
 * Covers:
 *   - Migration 184 (`184_main_t3a_identity_targets.sql`): idempotence, 56-type
 *     vocabulary in `approvals_target_type_check` (51 from 183 + 5 T3a targets),
 *     and upgrade from 183.
 *   - Drill d20 & d22 for all 5 T3a targets:
 *     1. `identity.home_group` (`PUT /principals/:id/home-group`, PR8)
 *     2. `identity.main_appointment` (`POST /principals/:id/owner-control`, PR9, appoint only)
 *     3. `connector.register` (`POST /services`, SV1, SV2, with ConnectorCredentialIssuance *:admin cap)
 *     4. `connector.hold_enrolment` (`POST /connector-holds/enrolment` & `/leave`, CH1, CH2)
 *     5. `connector.hold` (`POST /connector-holds/batch-set`, `/batch-clear`, `/:id/release`, CH3, CH4, CH5)
 */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import { Pool } from 'pg';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { insertGroupRow } from './support/groupRows';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return new URL(TEST_DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('t3aIdentityTargetsLive', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsedUrl = new URL(TEST_DB_URL);
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DB_HOST = parsedUrl.hostname || '127.0.0.1';
  process.env.DB_PORT = parsedUrl.port || '5432';
  process.env.DB_NAME = TEST_DB_NAME;
  process.env.DB_USER = decodeURIComponent(parsedUrl.username || 'postgres');
  process.env.DB_PASSWORD = decodeURIComponent(parsedUrl.password || 'postgres');
}
process.env.AUTH_DEV_STUB = 'false';
process.env.RELAYHALL_SESSIONS = 'on';
const describeLive = HAS_LIVE_DB ? describe : describe.skip;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pool }: { pool: Pool } = require('../db/connection');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { registerProtectedRoutes } = require('../routeRegistry');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { authMiddleware } = require('../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { apiErrorHandler } = require('../utils/apiErrors');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { stepUpService } = require('../services/StepUpService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { principalService } = require('../services/PrincipalService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { CHANGE_TARGET_TYPES, T3A_IDENTITY_TARGET_TYPES } = require('../utils/changeTargets');

jest.setTimeout(300_000);

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_183 = path.join(MIGRATIONS, '183_main_t2b_registry_targets.sql');
const FILE_184 = path.join(MIGRATIONS, '184_main_t3a_identity_targets.sql');
const FILE_187 = path.join(MIGRATIONS, '187_main_t3d_e716_targets.sql');
const FILE_189 = path.join(MIGRATIONS, '189_knowledge_note_erase_target.sql');
// DD-7 (card 7caff884): 190 restates 189's vocabulary plus knowledge.document_erase; it is now the newest.
const FILE_190 = path.join(MIGRATIONS, '190_knowledge_document_erase_target.sql');
const FILE_198 = path.join(MIGRATIONS, '198_connector_object_cap_target.sql');
const FILE_200 = path.join(MIGRATIONS, '200_gateway_change_targets.sql');
// CodeMap v2 RM-1b (E961(b)): 202 restates 200's vocabulary plus knowledge.repository_rebuild; it is now the newest.
const FILE_202 = path.join(MIGRATIONS, '202_codemap_cq2_cq3_contract.sql');
// F9 Tool Registry Slice 1 (E1053): 207 restates 202's 78 targets plus 4 tool.* targets.
const FILE_207 = path.join(MIGRATIONS, '207_tool_registry.sql');
const FILE_215 = path.join(MIGRATIONS, '215_f8_messaging_gateway_completion.sql');
const FILE_216 = path.join(MIGRATIONS, '216_rc_approvals_target_type_union.sql');
const FILE_219 = path.join(MIGRATIONS, '219_connector_selectability.sql');
const FILE_228 = path.join(MIGRATIONS, '228_execution_setting_change_requests.sql');
// F7-QUOTA S2 (card 5908f92c) - reserved slot 232 (230-231 held in RESERVED): principal.quota appended.
const FILE_232 = path.join(MIGRATIONS, '232_principal_quota_overrides.sql');
// Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): connector.invoker_disclosure appended.
const FILE_234 = path.join(MIGRATIONS, '234_invoker_provenance_and_disclosure.sql');
const REASON = 'F2-MAIN T3a drill d22: filing identity and connector human act for review and decision.';
const SYSTEM_ACTOR = { handle: 't3a-suite', authMethod: 'system' as const };

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller {
  label: string;
  accountId: string;
  principalId: string;
  headers: Record<string, string>;
}

interface Answer {
  status: number;
  json: any;
}

const tag = (): string => `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

async function call(
  who: Caller,
  method: string,
  route: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    'Idempotency-Key': `t3a-idem-${tag()}-${crypto.randomUUID()}`,
    ...who.headers,
    ...extraHeaders,
  };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${origin}${route}`, { method, headers, body: payload });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function person(label: string, role: 'admin' | 'operator' | 'editor' | 'user' | 'viewer'): Promise<Caller> {
  const handle = role === 'admin' && label === 'root' ? 'root' : `t3a-${label}-${tag()}`;
  const upserted = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, role, status)
     VALUES ('human', $1, $2, $3, 'active')
     ON CONFLICT (handle) DO UPDATE SET role = EXCLUDED.role, status = 'active', legacy_identity = FALSE
     RETURNING id`,
    [handle, handle, role],
  );
  const id = String(upserted.rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return {
    label,
    accountId: id,
    principalId: id,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${session.token}`,
    },
  };
}

async function connectorOf(
  label: string,
  accountId: string,
  scopes: string[],
  accountControl = false,
): Promise<Caller> {
  const handle = `t3a-conn-${label}-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, owner_control_account_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [
      handle,
      accountId,
      accountControl ? accountId : null,
      JSON.stringify({ scopes: 'parent', objects: 'parent' }),
    ],
  );
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId, scopes, label: `t3a-${tag()}`, transport: 'any' },
    SYSTEM_ACTOR,
  );
  return {
    label,
    accountId,
    principalId,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

async function stepUp(who: Caller, action: string, targetId: string): Promise<string> {
  return (await stepUpService.mint(who.principalId, action, targetId, 'password')).token;
}

async function fileBearer(who: Caller, fileBlock: Record<string, unknown>): Promise<Answer> {
  return call(who, 'POST', '/delegation/access-requests', {
    kind: 'change',
    reason: REASON,
    targetType: fileBlock.targetType,
    ...(fileBlock.targetId !== undefined ? { targetId: fileBlock.targetId } : {}),
    ...(fileBlock.granteePrincipalId !== undefined ? { granteePrincipalId: fileBlock.granteePrincipalId } : {}),
    ...(fileBlock.change !== undefined ? { change: fileBlock.change } : {}),
  });
}

async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny' = 'approve'): Promise<Answer> {
  const token = await stepUp(decider, 'approval.decide', approvalId);
  return call(decider, 'POST', `/approvals/${approvalId}/${decision}`, { stepUpToken: token });
}

function vocabularyOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  if (start < 0) throw new Error(`approvals_target_type_check is not in ${path.basename(file)}`);
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

let ROOT: Caller;
let OPERATOR: Caller;
let AUTHOR: Caller;
let OUTSIDER: Caller;
let VIEWER: Caller;
let featuredGroup1Id: string;
let featuredGroup2Id: string;
let authorBearer: Caller;
let outsiderBearer: Caller;
let viewerBearer: Caller;
let operatorAdminBearer: Caller;

beforeAll(async () => {
  if (!HAS_LIVE_DB) return;
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  OPERATOR = await person('operator', 'operator');
  AUTHOR = await person('author', 'editor');
  OUTSIDER = await person('outsider', 'user');
  VIEWER = await person('viewer', 'viewer');

  featuredGroup1Id = await insertGroupRow(pool, { name: `t3a featured 1 ${tag()}`, featured: true });
  featuredGroup2Id = await insertGroupRow(pool, { name: `t3a featured 2 ${tag()}`, featured: true });

  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local'), ($3, $2, 'local')`,
    [featuredGroup1Id, AUTHOR.accountId, featuredGroup2Id],
  );

  authorBearer = await connectorOf(
    'author',
    AUTHOR.accountId,
    ['principals:read', 'services:read', 'services:write', 'tasks:read'],
    false,
  );
  outsiderBearer = await connectorOf(
    'outsider',
    OUTSIDER.accountId,
    ['principals:read', 'services:read', 'tasks:read'],
    false,
  );
  viewerBearer = await connectorOf(
    'viewer',
    VIEWER.accountId,
    ['principals:read', 'services:read', 'tasks:read'],
    false,
  );
  operatorAdminBearer = await connectorOf(
    'operator-admin',
    OPERATOR.accountId,
    ['principals:read', 'principals:admin', 'services:read', 'services:write'],
    false,
  );
});

afterAll(async () => {
  if (!HAS_LIVE_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('(M-static) migration 184 static vocabulary', () => {
  it("lists all 56 CHANGE_TARGET_TYPES in 183's order plus the 5 T3a targets", () => {
    const t3a = [
      'identity.home_group',
      'identity.main_appointment',
      'connector.register',
      'connector.hold_enrolment',
      'connector.hold',
    ];
    expect([...T3A_IDENTITY_TARGET_TYPES]).toEqual(t3a);
    expect(vocabularyOf(FILE_184)).toEqual([...vocabularyOf(FILE_183), ...t3a]);
    expect(vocabularyOf(FILE_198)).toEqual([...vocabularyOf(FILE_190), 'connector.object_cap']);
    expect(vocabularyOf(FILE_234)).toEqual([...CHANGE_TARGET_TYPES]);
    expect(vocabularyOf(FILE_228)).toEqual([...vocabularyOf(FILE_219), 'task.execution_settings']);
    expect(vocabularyOf(FILE_232)).toEqual([...vocabularyOf(FILE_228), 'principal.quota']);
    expect(vocabularyOf(FILE_234)).toEqual([...vocabularyOf(FILE_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(FILE_216)).toEqual([...vocabularyOf(FILE_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_207)).toEqual([...vocabularyOf(FILE_202), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(vocabularyOf(FILE_215)).toEqual([...vocabularyOf(FILE_202), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_202)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild']);
    expect(vocabularyOf(FILE_200)).toEqual([...vocabularyOf(FILE_198), 'gateway.installation_bind', 'gateway.venue_override', 'gateway.venue_bind', 'identity.platform_link_revoke']);
    expect(vocabularyOf(FILE_190)).toEqual([...vocabularyOf(FILE_189), 'knowledge.document_erase']);
    expect(vocabularyOf(FILE_189)).toEqual([...vocabularyOf(FILE_187), 'knowledge.note_erase']);
    expect(vocabularyOf(FILE_184)).toHaveLength(56);
  });
});

// ═════════════════════════════ (M) migration 184 ═════════════════════════════

describeLive('(M) migration 184 (184_main_t3a_identity_targets.sql)', () => {
  const T3A_TARGETS = [
    'identity.home_group',
    'identity.main_appointment',
    'connector.register',
    'connector.hold_enrolment',
    'connector.hold',
  ];

  it('M184-1: re-applies twice in a rolled-back transaction and changes nothing', async () => {
    const sql = fs.readFileSync(FILE_184, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 184', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_184));
      await client.query(sql);
      await client.query(sql);
    });
  });

  it("M184-2: its CHECK is 183's, in 183's order, with the 5 T3a targets appended (56 total), matching CHANGE_TARGET_TYPES", async () => {
    expect(vocabularyOf(FILE_184)).toEqual([...vocabularyOf(FILE_183), ...T3A_TARGETS]);
    expect(vocabularyOf(FILE_184)).toHaveLength(56);
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`,
    )).rows[0].def);
    const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
    expect(live).toEqual([...CHANGE_TARGET_TYPES]);
    expect(vocabularyOf(FILE_198)).toEqual([...vocabularyOf(FILE_190), 'connector.object_cap']);
    expect(live).toEqual(vocabularyOf(FILE_234));
    expect(vocabularyOf(FILE_228)).toEqual([...vocabularyOf(FILE_219), 'task.execution_settings']);
    expect(vocabularyOf(FILE_232)).toEqual([...vocabularyOf(FILE_228), 'principal.quota']);
    expect(vocabularyOf(FILE_234)).toEqual([...vocabularyOf(FILE_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_216)).toEqual([...vocabularyOf(FILE_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_207)).toEqual([...vocabularyOf(FILE_202), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(vocabularyOf(FILE_215)).toEqual([...vocabularyOf(FILE_202), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_202)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild']);
    expect(vocabularyOf(FILE_200)).toEqual([...vocabularyOf(FILE_198), 'gateway.installation_bind', 'gateway.venue_override', 'gateway.venue_bind', 'identity.platform_link_revoke']);
  });

  it("M184-3: the upgrade from 183's vocabulary refuses the 5 new types before 184 and admits them after", async () => {
    const probe = async (client: any, targetType: string): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try {
        await client.query(
          `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
             target_type, target_id, change_spec, reason)
           VALUES ('change', 'pending', $1, '{}'::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', $2, 'probe', '{}'::jsonb, $3)`,
          [AUTHOR.principalId, targetType, REASON],
        );
        await client.query('SET CONSTRAINTS ALL DEFERRED');
        return null;
      } catch (e: any) {
        return String(e?.code);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
    };
    await replayInRolledBackTransaction(pool, 'the upgrade from 183 to 184', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_183));
      await client.query(fs.readFileSync(FILE_183, 'utf8'));
      for (const target of T3A_TARGETS) expect(await probe(client, target)).toBe('23514');
      expect(await probe(client, 'skill.owner')).toBeNull();
      await client.query(fs.readFileSync(FILE_184, 'utf8'));
      for (const target of T3A_TARGETS) expect(await probe(client, target)).toBeNull();
    });
  });
});

// ═════════════════════════ (d22-1) identity.home_group ═══════════════════════

describeLive('(d22-1) identity.home_group (PR8)', () => {
  it('enriches bearer refusal on PUT /principals/:id/home-group (PR8) with file.targetType = identity.home_group, enforces standing, detects staleness, and applies with decisionLedger', async () => {
    // 1. Direct bearer call on PUT /principals/:id/home-group returns enriched PR8 refusal
    const directRefusal = await call(operatorAdminBearer, 'PUT', `/principals/${AUTHOR.accountId}/home-group`, {
      groupId: featuredGroup1Id,
    });
    expect(directRefusal.status).toBe(403);
    expect(directRefusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(directRefusal.json.actId).toBe('PR8');
    expect(directRefusal.json.file).toMatchObject({
      targetType: 'identity.home_group',
      targetId: AUTHOR.accountId,
      change: { groupId: featuredGroup1Id },
    });

    // 2. Object-only target refuses granteePrincipalId with 422 GRANTEE_NOT_ADMISSIBLE
    const deniedGrantee = await fileBearer(authorBearer, {
      targetType: 'identity.home_group',
      targetId: AUTHOR.accountId,
      granteePrincipalId: AUTHOR.accountId,
      change: { groupId: featuredGroup1Id },
    });
    expect(deniedGrantee.status).toBe(422);
    expect(deniedGrantee.json.code).toBe('GRANTEE_NOT_ADMISSIBLE');

    // 3. Non-admin bearer cannot file identity.home_group for another Account
    const deniedStanding = await fileBearer(outsiderBearer, {
      targetType: 'identity.home_group',
      targetId: AUTHOR.accountId,
      change: { groupId: featuredGroup1Id },
    });
    expect(deniedStanding.status).toBe(403);
    expect(deniedStanding.json.code).toBe('REQUEST_STANDING_NONE');

    // 4. Account's own bearer files identity.home_group for its own Account directly from refusal.file
    const filed = await fileBearer(authorBearer, directRefusal.json.file);
    expect(filed.status).toBe(202);
    const approvalId = String(filed.json.approval.id);
    expect(filed.json.approval.targetType).toBe('identity.home_group');
    const filedGranteeRow = (
      await pool.query('SELECT grantee_type, grantee_principal_id FROM approvals WHERE id = $1', [approvalId])
    ).rows[0];
    expect(filedGranteeRow).toEqual({ grantee_type: null, grantee_principal_id: null });

    // 4. Non-admin requester cannot self-decide
    const selfDecide = await decide(AUTHOR, approvalId, 'approve');
    expect(selfDecide.status).toBe(403);
    expect(selfDecide.json.code).toBe('SELF_DECISION_REFUSED');

    // 5. RF-1 (section 8.3): setting another Account's home group directly needs a ROOT login session,
    //    so an administrator who is not root is refused the direct door AND the approval; root decides.
    const operatorDirect = await call(OPERATOR, 'PUT', `/principals/${AUTHOR.accountId}/home-group`, { groupId: featuredGroup1Id });
    expect([operatorDirect.status, operatorDirect.json.code]).toEqual([403, 'ROOT_SESSION_REQUIRED']);
    const operatorDecide = await decide(OPERATOR, approvalId, 'approve');
    expect([operatorDecide.status, operatorDecide.json.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    const decided = await decide(ROOT, approvalId, 'approve');
    expect(decided.status).toBe(200);
    expect(decided.json.approval.status).toBe('approved');

    const pointerRow = await pool.query(
      'SELECT group_id::text AS group_id, source FROM account_home_groups WHERE account_principal_id = $1',
      [AUTHOR.accountId],
    );
    expect(pointerRow.rows[0]).toEqual({
      group_id: featuredGroup1Id,
      source: 'admin',
    });

    const audit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'home_group.set' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [AUTHOR.accountId],
    );
    expect(audit.rows.length).toBe(1);
    expect(audit.rows[0].metadata.decisionLedger).toMatchObject({
      approvalId,
      targetType: 'identity.home_group',
      kind: 'change',
      deciderStanding: 'root',
    });

    // 6. Stale check: file for featuredGroup2Id, mutate pointer before decision -> 409 EDIT_STALE
    const filedStale = await fileBearer(operatorAdminBearer, {
      targetType: 'identity.home_group',
      targetId: AUTHOR.accountId,
      change: { groupId: featuredGroup2Id },
    });
    expect(filedStale.status).toBe(202);
    const staleApprovalId = String(filedStale.json.approval.id);

    await pool.query('DELETE FROM account_home_groups WHERE account_principal_id = $1', [AUTHOR.accountId]);
    const staleDecide = await decide(ROOT, staleApprovalId, 'approve');
    expect(staleDecide.status).toBe(409);
    expect(staleDecide.json.code).toBe('EDIT_STALE');
    const staleRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [staleApprovalId])).rows[0];
    expect(staleRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });
  });
});

// ═══════════════════════ (d22-2) identity.main_appointment ═══════════════════

describeLive('(d22-2) identity.main_appointment (PR9)', () => {
  it('enriches bearer refusal on POST /principals/:id/owner-control (PR9), refuses enabled: false (APPOINT_ONLY), is decided only by the owning Account through the owner-control core (RF-1), allows multiple Main connectors per Account (E196), detects staleness, and appoints with decisionLedger', async () => {
    const candidateConn = await connectorOf('candidate-main', AUTHOR.accountId, ['tasks:read'], false);

    // 1. Direct bearer call on POST /principals/:id/owner-control returns enriched PR9 refusal
    const directRefusal = await call(authorBearer, 'POST', `/principals/${candidateConn.principalId}/owner-control`, {
      enabled: true,
      reason: 'Appoint main connector via d22 drill',
    });
    expect(directRefusal.status).toBe(403);
    expect(directRefusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(directRefusal.json.actId).toBe('PR9');
    expect(directRefusal.json.file).toMatchObject({
      targetType: 'identity.main_appointment',
      targetId: candidateConn.principalId,
      change: { enabled: true, reason: 'Appoint main connector via d22 drill' },
    });

    // 2. Withdraw (enabled: false) is refused with APPOINT_ONLY
    const withdrawAttempt = await fileBearer(authorBearer, {
      targetType: 'identity.main_appointment',
      targetId: candidateConn.principalId,
      change: { enabled: false },
    });
    expect(withdrawAttempt.status).toBe(422);
    expect(withdrawAttempt.json.code).toBe('APPOINT_ONLY');

    // 3. Outsider cannot file for AUTHOR's Connector
    const outsiderAttempt = await fileBearer(outsiderBearer, {
      targetType: 'identity.main_appointment',
      targetId: candidateConn.principalId,
      change: { enabled: true },
    });
    expect(outsiderAttempt.status).toBe(403);
    expect(outsiderAttempt.json.code).toBe('REQUEST_STANDING_NONE');

    // 4. AUTHOR's bearer files identity.main_appointment directly from directRefusal.json.file
    const filed = await fileBearer(authorBearer, directRefusal.json.file);
    expect(filed.status).toBe(202);
    const approvalId = String(filed.json.approval.id);
    const filedGranteeRow = (
      await pool.query('SELECT grantee_type, grantee_principal_id FROM approvals WHERE id = $1', [approvalId])
    ).rows[0];
    expect(filedGranteeRow).toEqual({ grantee_type: null, grantee_principal_id: null });

    // 5. Non-admin requester (AUTHOR) is refused 403 SELF_DECISION_REFUSED and non-admin third party (OUTSIDER) is concealed 404
    const selfDecide = await decide(AUTHOR, approvalId, 'approve');
    expect(selfDecide.status).toBe(403);
    expect(selfDecide.json.code).toBe('SELF_DECISION_REFUSED');

    const outsiderDecide = await decide(OUTSIDER, approvalId, 'approve');
    expect(outsiderDecide.status).toBe(404);
    expect(outsiderDecide.json.code).toBe('APPROVAL_NOT_FOUND');

    // 6. RF-1 (section 8.3): the direct owner-control door admits ONLY the owning human on its own
    //    session, so neither an administrator nor root appoints another Account's Main, directly or by
    //    approval; this request (filed by AUTHOR's own Connector) stays pending, as AUTHOR cannot
    //    self-decide it either.
    const operatorDirect = await call(OPERATOR, 'POST', `/principals/${candidateConn.principalId}/owner-control`, {
      enabled: true,
      reason: 'operator tries the owner-control door directly',
      stepUpToken: await stepUp(OPERATOR, 'principal.owner_control', candidateConn.principalId),
    });
    expect([operatorDirect.status, operatorDirect.json.code]).toEqual([403, 'OWN_CONNECTOR_REQUIRED']);
    for (const decider of [OPERATOR, ROOT]) {
      const refused = await decide(decider, approvalId, 'approve');
      expect([refused.status, refused.json.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    }
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [approvalId])).rows[0].status).toBe('pending');
    const notAppointed = await pool.query(
      'SELECT owner_control_account_id::text AS owner_control_account_id FROM principals WHERE id = $1',
      [candidateConn.principalId],
    );
    expect(notAppointed.rows[0]?.owner_control_account_id).toBeNull();

    // 7. An administrator files for AUTHOR's Connector; AUTHOR, the owning Account, decides on its own
    //    session (no self-decision: the requester is another Account) and the owner-control core runs:
    //    the appointment, the E717 seed of the Connector's keys and the decision ledger.
    const secondConn = await connectorOf('second-main', AUTHOR.accountId, ['tasks:read'], false);
    const filedSecond = await fileBearer(operatorAdminBearer, {
      targetType: 'identity.main_appointment',
      targetId: secondConn.principalId,
      change: { enabled: true },
    });
    expect(filedSecond.status).toBe(202);
    const secondApprovalId = String(filedSecond.json.approval.id);
    for (const decider of [OPERATOR, ROOT]) {
      const refused = await decide(decider, secondApprovalId, 'approve');
      expect([refused.status, refused.json.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    }
    const decidedSecond = await decide(AUTHOR, secondApprovalId, 'approve');
    expect(decidedSecond.status).toBe(200);
    expect(decidedSecond.json.approval.status).toBe('approved');
    const pq = await pool.query(
      'SELECT owner_control_account_id::text AS owner_control_account_id FROM principals WHERE id = $1',
      [secondConn.principalId],
    );
    expect(pq.rows[0]?.owner_control_account_id).toBe(AUTHOR.accountId);
    const audit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'principal.owner_control' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [secondConn.principalId],
    );
    expect(audit.rows.length).toBe(1);
    expect(audit.rows[0].metadata.decisionLedger).toMatchObject({
      approvalId: secondApprovalId,
      targetType: 'identity.main_appointment',
      kind: 'change',
      deciderStanding: 'owner',
    });
    expect(audit.rows[0].metadata.accountPrincipalId).toBe(AUTHOR.accountId);
    expect(Array.isArray(audit.rows[0].metadata.seededCredentialIds)).toBe(true);

    // 8. Appointing a Connector that is ALREADY appointed is refused 409 ALREADY_APPOINTED at filing
    const alreadyAppointedAttempt = await fileBearer(authorBearer, {
      targetType: 'identity.main_appointment',
      targetId: secondConn.principalId,
      change: { enabled: true },
    });
    expect(alreadyAppointedAttempt.status).toBe(409);
    expect(alreadyAppointedAttempt.json.code).toBe('ALREADY_APPOINTED');

    // 9. E196: an Account that already has one Main connector CAN appoint a second one
    const fourthConn = await connectorOf('fourth-main', AUTHOR.accountId, ['tasks:read'], false);
    const filedFourth = await fileBearer(operatorAdminBearer, {
      targetType: 'identity.main_appointment',
      targetId: fourthConn.principalId,
      change: { enabled: true },
    });
    expect(filedFourth.status).toBe(202);
    expect((await decide(AUTHOR, String(filedFourth.json.approval.id), 'approve')).status).toBe(200);
    const bothAppointed = await pool.query(
      'SELECT id::text AS id, owner_control_account_id::text AS owner_control_account_id FROM principals WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[secondConn.principalId, fourthConn.principalId]],
    );
    expect(bothAppointed.rows).toHaveLength(2);
    expect(bothAppointed.rows.every((r: any) => r.owner_control_account_id === AUTHOR.accountId)).toBe(true);

    // 10. The direct door's OAuth gate runs on the approval too: an OAuth-provisioned Connector needs the
    //     OAuth Main transition review (E714), so the approval is refused and nothing is appointed.
    const oauthConn = await connectorOf('oauth-main', AUTHOR.accountId, ['tasks:read'], false);
    await pool.query('UPDATE principals SET source_tag = $2 WHERE id = $1', [oauthConn.principalId, `oauth:t3a-${tag()}`]);
    const filedOauth = await fileBearer(operatorAdminBearer, {
      targetType: 'identity.main_appointment',
      targetId: oauthConn.principalId,
      change: { enabled: true },
    });
    expect(filedOauth.status).toBe(202);
    const oauthDecide = await decide(AUTHOR, String(filedOauth.json.approval.id), 'approve');
    expect([oauthDecide.status, oauthDecide.json.code]).toEqual([409, 'OAUTH_MAIN_TRANSITION_REQUIRED']);
    const oauthRow = await pool.query('SELECT owner_control_account_id FROM principals WHERE id = $1', [oauthConn.principalId]);
    expect(oauthRow.rows[0].owner_control_account_id).toBeNull();

    // 11. Stale check: file on a third unappointed Connector, then appoint it directly before decision -> 409 EDIT_STALE
    const thirdConn = await connectorOf('third-main', AUTHOR.accountId, ['tasks:read'], false);
    const filedStale = await fileBearer(operatorAdminBearer, {
      targetType: 'identity.main_appointment',
      targetId: thirdConn.principalId,
      change: { enabled: true },
    });
    expect(filedStale.status).toBe(202);
    const staleApprovalId = String(filedStale.json.approval.id);

    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [
      thirdConn.principalId,
      AUTHOR.accountId,
    ]);
    const staleDecide = await decide(AUTHOR, staleApprovalId, 'approve');
    expect(staleDecide.status).toBe(409);
    expect(staleDecide.json.code).toBe('EDIT_STALE');
    const staleRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [staleApprovalId])).rows[0];
    expect(staleRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });

    await pool.query('UPDATE principals SET owner_control_account_id = NULL WHERE id = ANY($1::uuid[])', [
      [candidateConn.principalId, secondConn.principalId, thirdConn.principalId, fourthConn.principalId],
    ]);
  });
});

// ═════════════════════════ (d22-3) connector.register ════════════════════════

describeLive('(d22-3) connector.register (SV1, SV2)', () => {
  it('enriches bearer refusal on POST /services (SV1 & SV2), files directly from refusal.file, enforces ConnectorCredentialIssuance *:admin/root cap at filing, detects staleness, and registers Connector with initial credential and decisionLedger', async () => {
    const slug = `t3a-reg-${tag()}`;

    // 1. Direct bearer call on POST /services with issueCredential returns enriched SV1 refusal
    const directRefusal = await call(authorBearer, 'POST', '/services', {
      slug,
      name: `T3a Registered Connector ${slug}`,
      description: 'Registered via connector.register change target',
      kind: 'connector',
      runtimeMode: 'direct',
      telemetryTier: 'presence',
      issueCredential: {
        scopes: ['tasks:read', 'tasks:write'],
        label: 'initial-cred',
        transport: 'any',
      },
    });
    expect(directRefusal.status).toBe(403);
    expect(directRefusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(directRefusal.json.actId).toBe('SV1');
    expect(directRefusal.json.file.targetType).toBe('connector.register');

    // Direct bearer call on POST /services without issueCredential returns enriched SV2 refusal (422 CONNECTOR_NEEDS_ACCOUNT)
    const sv2Slug = `t3a-sv2-${tag()}`;
    const sv2Refusal = await call(authorBearer, 'POST', '/services', {
      slug: sv2Slug,
      name: `T3a SV2 Connector ${sv2Slug}`,
      kind: 'connector',
    });
    expect(sv2Refusal.status).toBe(422);
    expect(sv2Refusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(sv2Refusal.json.actId).toBe('SV2');
    expect(sv2Refusal.json.file.targetType).toBe('connector.register');

    // 2. Cap of ConnectorCredentialIssuance.ts:122-125: refuses *:admin and root scopes at filing
    const adminCapRefusal = await fileBearer(authorBearer, {
      targetType: 'connector.register',
      targetId: AUTHOR.accountId,
      change: {
        slug,
        name: 'Admin Cap Test',
        kind: 'connector',
        issueCredential: {
          scopes: ['tasks:read', 'tasks:admin'],
          transport: 'any',
        },
      },
    });
    expect(adminCapRefusal.status).toBe(422);
    expect(adminCapRefusal.json.code).toBe('ADMIN_SCOPE_NOT_ADMISSIBLE');

    const rootCapRefusal = await fileBearer(authorBearer, {
      targetType: 'connector.register',
      targetId: AUTHOR.accountId,
      change: {
        slug,
        name: 'Root Cap Test',
        kind: 'connector',
        issueCredential: {
          scopes: ['root'],
          transport: 'any',
        },
      },
    });
    expect(rootCapRefusal.status).toBe(422);
    expect(rootCapRefusal.json.code).toBe('ROOT_NOT_MINTABLE');

    // 3. Standing check: viewer (role 'viewer', lacks services:write) and outsider (filing for another Account) cannot file connector.register
    const noStandingViewer = await fileBearer(viewerBearer, {
      targetType: 'connector.register',
      targetId: VIEWER.accountId,
      change: {
        slug,
        name: 'Viewer Connector',
        kind: 'connector',
      },
    });
    expect(noStandingViewer.status).toBe(403);
    expect(noStandingViewer.json.code).toBe('REQUEST_STANDING_NONE');

    const noStandingCrossAccount = await fileBearer(outsiderBearer, {
      targetType: 'connector.register',
      targetId: AUTHOR.accountId,
      change: {
        slug,
        name: 'Cross Account Connector',
        kind: 'connector',
      },
    });
    expect(noStandingCrossAccount.status).toBe(403);
    expect(noStandingCrossAccount.json.code).toBe('REQUEST_STANDING_NONE');

    // 4. Valid filing by authorBearer directly from directRefusal.json.file (SV1)
    const filed = await fileBearer(authorBearer, directRefusal.json.file);
    expect(filed.status).toBe(202);
    const approvalId = String(filed.json.approval.id);
    const filedGranteeRow = (
      await pool.query('SELECT grantee_type, grantee_principal_id FROM approvals WHERE id = $1', [approvalId])
    ).rows[0];
    expect(filedGranteeRow).toEqual({ grantee_type: null, grantee_principal_id: null });

    // 5. RF-1 (section 8.3): only a root session registers a Connector under ANOTHER Account, so an
    //    administrator who is not root is refused the direct door and the approval alike; root decides.
    const operatorDirect = await call(OPERATOR, 'POST', '/services', {
      slug: `t3a-op-${tag()}`, name: 'Operator direct register', kind: 'connector', ownerAccountId: AUTHOR.accountId,
    });
    expect([operatorDirect.status, operatorDirect.json.code]).toEqual([403, 'OWNER_OUT_OF_SUBTREE']);
    const operatorDecide = await decide(OPERATOR, approvalId, 'approve');
    expect([operatorDecide.status, operatorDecide.json.code]).toEqual([403, 'OWNER_OUT_OF_SUBTREE']);
    expect((await pool.query('SELECT 1 FROM services WHERE slug = $1', [slug])).rows).toHaveLength(0);
    const decided = await decide(ROOT, approvalId, 'approve');
    expect(decided.status).toBe(200);
    expect(decided.json.approval.status).toBe('approved');

    const svcRow = await pool.query(
      'SELECT id::text AS id, slug, kind, principal_id::text AS principal_id FROM services WHERE slug = $1',
      [slug],
    );
    expect(svcRow.rows.length).toBe(1);
    expect(svcRow.rows[0].kind).toBe('connector');
    const connectorPrincipalId = String(svcRow.rows[0].principal_id);

    const credRow = await pool.query(
      'SELECT id::text AS id, scopes FROM principal_credentials WHERE principal_id = $1 AND revoked_at IS NULL',
      [connectorPrincipalId],
    );
    expect(credRow.rows.length).toBe(1);
    expect(credRow.rows[0].scopes).toEqual(['tasks:read', 'tasks:write']);

    const audit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'connector.register' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [svcRow.rows[0].id],
    );
    expect(audit.rows.length).toBe(1);
    expect(audit.rows[0].metadata.decisionLedger).toMatchObject({
      approvalId,
      targetType: 'connector.register',
      kind: 'change',
      deciderStanding: 'root',
    });

    // 6. Stale check: file directly from sv2Refusal.json.file (SV2), then insert that slug before decision -> 409 EDIT_STALE
    const filedStale = await fileBearer(authorBearer, sv2Refusal.json.file);
    expect(filedStale.status).toBe(202);
    const staleApprovalId = String(filedStale.json.approval.id);

    await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id)
       VALUES ('service', $1, $1, 'active', $2)`,
      [sv2Slug, AUTHOR.accountId],
    );
    const staleDecide = await decide(OPERATOR, staleApprovalId, 'approve');
    expect(staleDecide.status).toBe(409);
    expect(staleDecide.json.code).toBe('EDIT_STALE');
    const staleRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [staleApprovalId])).rows[0];
    expect(staleRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });
  });
});

// ═══════════════════════ (d22-4) connector.hold_enrolment ════════════════════

describeLive('(d22-4) connector.hold_enrolment (CH1, CH2)', () => {
  it('enriches bearer refusals on POST /connector-holds/enrolment (CH1) and /leave (CH2), files directly from refusal.file, is decided only by the Account itself (RF-1), and enrols + leaves with decisionLedger', async () => {
    // 1. Direct bearer call on POST /connector-holds/enrolment returns enriched CH1 refusal
    const ch1Refusal = await call(authorBearer, 'POST', '/connector-holds/enrolment', {});
    expect(ch1Refusal.status).toBe(403);
    expect(ch1Refusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(ch1Refusal.json.actId).toBe('CH1');
    expect(ch1Refusal.json.file).toMatchObject({
      targetType: 'connector.hold_enrolment',
      change: { operation: 'enrol' },
    });

    // 2. Direct bearer call on POST /connector-holds/enrolment/leave returns enriched CH2 refusal
    const ch2Refusal = await call(authorBearer, 'POST', '/connector-holds/enrolment/leave', {});
    expect(ch2Refusal.status).toBe(403);
    expect(ch2Refusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(ch2Refusal.json.actId).toBe('CH2');
    expect(ch2Refusal.json.file).toMatchObject({
      targetType: 'connector.hold_enrolment',
      change: { operation: 'leave' },
    });

    // 3. Viewer role (read-only) cannot file connector.hold_enrolment
    const viewerRefusal = await fileBearer(viewerBearer, {
      targetType: 'connector.hold_enrolment',
      targetId: VIEWER.accountId,
      change: { operation: 'enrol' },
    });
    expect(viewerRefusal.status).toBe(403);
    expect(viewerRefusal.json.code).toBe('REQUEST_STANDING_NONE');

    // 4. File enrol directly from ch1Refusal.json.file and verify non-admin cannot decide
    const filedEnrol = await fileBearer(authorBearer, ch1Refusal.json.file);
    expect(filedEnrol.status).toBe(202);
    const enrolApprovalId = String(filedEnrol.json.approval.id);
    const filedGranteeRow = (
      await pool.query('SELECT grantee_type, grantee_principal_id FROM approvals WHERE id = $1', [enrolApprovalId])
    ).rows[0];
    expect(filedGranteeRow).toEqual({ grantee_type: null, grantee_principal_id: null });

    const authorSelfDecide = await decide(AUTHOR, enrolApprovalId, 'approve');
    expect(authorSelfDecide.status).toBe(403);
    expect(authorSelfDecide.json.code).toBe('SELF_DECISION_REFUSED');

    const outsiderDecide = await decide(OUTSIDER, enrolApprovalId, 'approve');
    expect(outsiderDecide.status).toBe(404);
    expect(outsiderDecide.json.code).toBe('APPROVAL_NOT_FOUND');

    // RF-1 (section 8.3): enrolling and leaving are the Account's own act on its own session, so neither
    // an administrator nor root decides them for AUTHOR, and AUTHOR cannot self-decide its own
    // Connector's request: it stays pending. An administrator's filing for AUTHOR is decided by AUTHOR.
    for (const decider of [OPERATOR, ROOT]) {
      const refused = await decide(decider, enrolApprovalId, 'approve');
      expect([refused.status, refused.json.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    }
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [enrolApprovalId])).rows[0].status).toBe('pending');

    const filedForAuthor = await fileBearer(operatorAdminBearer, {
      targetType: 'connector.hold_enrolment',
      targetId: AUTHOR.accountId,
      change: { operation: 'enrol', accountId: AUTHOR.accountId },
    });
    expect(filedForAuthor.status).toBe(202);
    const forAuthorId = String(filedForAuthor.json.approval.id);
    const operatorOnAuthors = await decide(OPERATOR, forAuthorId, 'approve');
    expect([operatorOnAuthors.status, operatorOnAuthors.json.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    const decidedEnrol = await decide(AUTHOR, forAuthorId, 'approve');
    expect(decidedEnrol.status).toBe(200);
    expect(decidedEnrol.json.approval.status).toBe('approved');

    const enrRow = await pool.query(
      'SELECT id::text AS id, connector_id::text AS connector_id FROM connector_hold_enrolments WHERE account_id = $1 AND left_at IS NULL',
      [AUTHOR.accountId],
    );
    expect(enrRow.rows.length).toBe(1);
    const enrolmentId = String(enrRow.rows[0].id);

    const enrolAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'connector.hold.enrol' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [enrolmentId],
    );
    expect(enrolAudit.rows.length).toBe(1);
    expect(enrolAudit.rows[0].metadata.decisionLedger).toMatchObject({
      approvalId: forAuthorId,
      targetType: 'connector.hold_enrolment',
      kind: 'change',
      deciderStanding: 'owner',
    });

    // 5. An administrator files the leave for AUTHOR; only AUTHOR decides it
    const filedLeave = await fileBearer(operatorAdminBearer, {
      targetType: 'connector.hold_enrolment',
      targetId: AUTHOR.accountId,
      change: { operation: 'leave', accountId: AUTHOR.accountId },
    });
    expect(filedLeave.status).toBe(202);
    const leaveApprovalId = String(filedLeave.json.approval.id);

    const operatorLeave = await decide(OPERATOR, leaveApprovalId, 'approve');
    expect([operatorLeave.status, operatorLeave.json.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);
    const decidedLeave = await decide(AUTHOR, leaveApprovalId, 'approve');
    expect(decidedLeave.status).toBe(200);
    expect(decidedLeave.json.approval.status).toBe('approved');

    const afterLeave = await pool.query(
      'SELECT left_at FROM connector_hold_enrolments WHERE id = $1',
      [enrolmentId],
    );
    expect(afterLeave.rows[0]?.left_at).not.toBeNull();

    const leaveAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'connector.hold.leave' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [enrolmentId],
    );
    expect(leaveAudit.rows.length).toBe(1);
    expect(leaveAudit.rows[0].metadata.decisionLedger).toMatchObject({
      approvalId: leaveApprovalId,
      targetType: 'connector.hold_enrolment',
      kind: 'change',
      deciderStanding: 'owner',
    });
  });
});

// ═══════════════════════════ (d22-5) connector.hold ══════════════════════════

describeLive('(d22-5) connector.hold (CH3, CH4, CH5)', () => {
  it('enriches bearer refusals on batch-set (CH3), batch-clear (CH4), and release (CH5), files directly from refusal.file, enforces admin-only decider standing, detects staleness, applies set and release with decisionLedger, and never applies a clear (RF-1)', async () => {
    const targetConn = await connectorOf('hold-target', AUTHOR.accountId, ['tasks:read'], false);

    // 1. Direct bearer refusals CH3 and CH4
    const ch3Refusal = await call(authorBearer, 'POST', '/connector-holds/batch-set', {
      connectorIds: [targetConn.principalId],
      reasonCode: 'quota-reached',
      reasonText: 'Daily budget cap reached',
    });
    expect(ch3Refusal.status).toBe(403);
    expect(ch3Refusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(ch3Refusal.json.actId).toBe('CH3');
    expect(ch3Refusal.json.file.targetType).toBe('connector.hold');

    const ch4Refusal = await call(operatorAdminBearer, 'POST', '/connector-holds/batch-clear', {
      connectorIds: [targetConn.principalId],
      reason: 'reset',
    });
    expect(ch4Refusal.status).toBe(403);
    expect(ch4Refusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(ch4Refusal.json.actId).toBe('CH4');
    expect(ch4Refusal.json.file.targetType).toBe('connector.hold');

    // 2. Viewer role cannot file connector.hold
    const viewerRefusal = await fileBearer(viewerBearer, {
      targetType: 'connector.hold',
      targetId: targetConn.principalId,
      change: {
        operation: 'set',
        connectorIds: [targetConn.principalId],
        reasonCode: 'quota-reached',
        reasonText: 'Viewer attempt',
      },
    });
    expect(viewerRefusal.status).toBe(403);
    expect(viewerRefusal.json.code).toBe('REQUEST_STANDING_NONE');

    // 3. File operation = 'set' directly from ch3Refusal.json.file and verify non-admin cannot decide
    const filedSet = await fileBearer(authorBearer, ch3Refusal.json.file);
    expect(filedSet.status).toBe(202);
    const setApprovalId = String(filedSet.json.approval.id);
    const filedGranteeRow = (
      await pool.query('SELECT grantee_type, grantee_principal_id FROM approvals WHERE id = $1', [setApprovalId])
    ).rows[0];
    expect(filedGranteeRow).toEqual({ grantee_type: null, grantee_principal_id: null });

    const authorSelfDecideSet = await decide(AUTHOR, setApprovalId, 'approve');
    expect(authorSelfDecideSet.status).toBe(403);
    expect(authorSelfDecideSet.json.code).toBe('SELF_DECISION_REFUSED');

    const outsiderDecideSet = await decide(OUTSIDER, setApprovalId, 'approve');
    expect(outsiderDecideSet.status).toBe(404);
    expect(outsiderDecideSet.json.code).toBe('APPROVAL_NOT_FOUND');

    const decidedSet = await decide(OPERATOR, setApprovalId, 'approve');
    expect(decidedSet.status).toBe(200);
    expect(decidedSet.json.approval.status).toBe('approved');

    const openHold = await pool.query(
      'SELECT id::text AS id, reason_code FROM connector_holds WHERE connector_id = $1 AND closed_at IS NULL',
      [targetConn.principalId],
    );
    expect(openHold.rows.length).toBe(1);
    const holdId = String(openHold.rows[0].id);

    const setAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'connector.hold.set' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [holdId],
    );
    expect(setAudit.rows.length).toBe(1);
    expect(setAudit.rows[0].metadata.decisionLedger).toMatchObject({
      approvalId: setApprovalId,
      targetType: 'connector.hold',
      kind: 'change',
      deciderStanding: 'administrator',
    });

    // 4. File operation = 'clear' directly from ch4Refusal.json.file; non-admin owner AUTHOR cannot decide (403 APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR)
    const filedClear = await fileBearer(operatorAdminBearer, ch4Refusal.json.file);
    expect(filedClear.status).toBe(202);
    const clearApprovalId = String(filedClear.json.approval.id);

    const authorNonAdminDecideClear = await decide(AUTHOR, clearApprovalId, 'approve');
    expect(authorNonAdminDecideClear.status).toBe(403);
    expect(authorNonAdminDecideClear.json.code).toBe('APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR');

    // RF-1 (section 8.3): no person clears a hold directly (HOLD_RELEASE_REQUIRED: a person releases,
    // only an Account's hold Connector clears), so no decider applies a clear either, root included.
    const rootDirectClear = await call(ROOT, 'POST', '/connector-holds/batch-clear', ch4Refusal.json.file.change);
    expect([rootDirectClear.status, rootDirectClear.json.code]).toEqual([403, 'HOLD_RELEASE_REQUIRED']);
    const decidedClear = await decide(ROOT, clearApprovalId, 'approve');
    expect([decidedClear.status, decidedClear.json.code]).toEqual([403, 'HOLD_RELEASE_REQUIRED']);
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [clearApprovalId])).rows[0].status).toBe('pending');
    const afterClear = await pool.query('SELECT closed_at FROM connector_holds WHERE id = $1', [holdId]);
    expect(afterClear.rows[0]?.closed_at).toBeNull();
    // fixture: close the hold the way its own hold Connector would, so the next step opens a fresh one
    await pool.query(`UPDATE connector_holds SET closed_at = now(), closed_how = 'reset' WHERE id = $1`, [holdId]);

    // 5. Open a connector-placed hold, get CH5 bearer refusal on /:id/release, and file directly from ch5Refusal.json.file
    const holderInsert = await pool.query(
      `INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
       VALUES ($1, $2, $3, 'plugin', 'five-hour-window', 'Window exhausted') RETURNING id::text AS id`,
      [targetConn.principalId, AUTHOR.accountId, authorBearer.principalId],
    );
    const releaseHoldId = String(holderInsert.rows[0].id);

    const ch5Refusal = await call(authorBearer, 'POST', `/connector-holds/${releaseHoldId}/release`, {
      durationHours: 12,
      extraShare: 25,
    });
    expect(ch5Refusal.status).toBe(403);
    expect(ch5Refusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(ch5Refusal.json.actId).toBe('CH5');
    expect(ch5Refusal.json.file).toMatchObject({
      targetType: 'connector.hold',
      targetId: releaseHoldId,
      change: {
        operation: 'release',
        durationHours: 12,
        extraShare: 25,
      },
    });

    const filedRelease = await fileBearer(authorBearer, ch5Refusal.json.file);
    expect(filedRelease.status).toBe(202);
    const releaseApprovalId = String(filedRelease.json.approval.id);

    const authorSelfDecideRelease = await decide(AUTHOR, releaseApprovalId, 'approve');
    expect(authorSelfDecideRelease.status).toBe(403);
    expect(authorSelfDecideRelease.json.code).toBe('SELF_DECISION_REFUSED');

    const outsiderDecideRelease = await decide(OUTSIDER, releaseApprovalId, 'approve');
    expect(outsiderDecideRelease.status).toBe(404);
    expect(outsiderDecideRelease.json.code).toBe('APPROVAL_NOT_FOUND');

    const decidedRelease = await decide(OPERATOR, releaseApprovalId, 'approve');
    expect(decidedRelease.status).toBe(200);
    expect(decidedRelease.json.approval.status).toBe('approved');

    const afterRelease = await pool.query('SELECT closed_at, closed_how FROM connector_holds WHERE id = $1', [
      releaseHoldId,
    ]);
    expect(afterRelease.rows[0]?.closed_at).not.toBeNull();
    expect(afterRelease.rows[0]?.closed_how).toBe('released');

    const releaseAudit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'connector.hold.release' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [releaseHoldId],
    );
    expect(releaseAudit.rows.length).toBe(1);
    expect(releaseAudit.rows[0].metadata.decisionLedger).toMatchObject({
      approvalId: releaseApprovalId,
      targetType: 'connector.hold',
      kind: 'change',
      deciderStanding: 'administrator',
    });

    // 6. Stale check on release: open hold, file release, close hold before decision -> 409 EDIT_STALE
    const staleHoldInsert = await pool.query(
      `INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
       VALUES ($1, $2, $3, 'plugin', 'stale-window', 'Stale test') RETURNING id::text AS id`,
      [targetConn.principalId, AUTHOR.accountId, authorBearer.principalId],
    );
    const staleHoldId = String(staleHoldInsert.rows[0].id);

    const filedStaleRelease = await fileBearer(authorBearer, {
      targetType: 'connector.hold',
      targetId: staleHoldId,
      change: {
        operation: 'release',
        durationHours: 6,
      },
    });
    expect(filedStaleRelease.status).toBe(202);
    const staleReleaseApprovalId = String(filedStaleRelease.json.approval.id);

    await pool.query(`UPDATE connector_holds SET closed_at = now(), closed_how = 'reset' WHERE id = $1`, [staleHoldId]);
    const staleReleaseDecide = await decide(OPERATOR, staleReleaseApprovalId, 'approve');
    expect(staleReleaseDecide.status).toBe(409);
    expect(staleReleaseDecide.json.code).toBe('EDIT_STALE');
    const staleReleaseRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [staleReleaseApprovalId])).rows[0];
    expect(staleReleaseRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });
  });
});
