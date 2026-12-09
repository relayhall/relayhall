/**
 * Live verification for slice F2 · MAIN S1 tranche 1: six targets, E702, step-up
 * (card f631af29-37a6-4b3e-bdd3-42f1f6701a3a; MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md).
 *
 * Covers:
 *   - Migration 180 (`180_main_s1_tranche1_targets.sql`): idempotence, 44-type
 *     vocabulary in `approvals_target_type_check`, upgrade from 179.
 *   - Drill d17: all six tranche-1 targets end-to-end (`service.lifecycle`,
 *     `knowledge.source_retire` including Check Note N4 `board` warning and
 *     retired-source routing, `knowledge.repository_register`,
 *     `knowledge.repository_update`, `knowledge.repository_detach`,
 *     `blueprint.lifecycle` including author self-review refusal and decider
 *     reach check m27).
 *   - Drill d19 (E705, m1, m28): `POST /principals/:id/owner-control` requires
 *     a `principal.account_control.grant` step-up token on appoint (`enabled: true`),
 *     needs no step-up on withdrawal (`enabled: false`), and refuses bearers.
 *   - Drill d21 (E702, Check Note N3, m25): foreign task archive is refused to
 *     every bearer (including Main) across single PATCH, mixed PATCH
 *     `{status: 'archived', title}`, batch PATCH `{status: 'archived', tags}`
 *     (locking rows FOR UPDATE per Check Note N3), bulk-archive, and MCP
 *     `relayhall_task_archive` / `relayhall_task_move`, while own-task archive
 *     and human-session archive succeed.
 */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import { Pool } from 'pg';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return new URL(TEST_DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('s1Tranche1TargetsAndGuardsLive', TEST_DB_URL);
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
const { CHANGE_TARGET_TYPES } = require('../utils/changeTargets');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcpRoutes = require('../mcp/httpRoute').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_179 = path.join(MIGRATIONS, '179_knowledge_source_configuration_target.sql');
const FILE_180 = path.join(MIGRATIONS, '180_main_s1_tranche1_targets.sql');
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
const REASON = 'F2-MAIN S1 drill: filing tranche-1 human act for review and decision.';
const SYSTEM_ACTOR = { handle: 's1-suite', authMethod: 'system' as const };

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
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
  text: string;
}

const tag = (): string => crypto.randomBytes(5).toString('hex');

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      ...who.headers,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function mcpCall(who: Caller, toolName: string, args: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      ...who.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  return res.json();
}

async function person(label: string, role: string): Promise<Caller> {
  const handle = `s1-${label}-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  const accountId = String(created.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: accountId });
  return {
    label,
    accountId,
    principalId: accountId,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

async function connectorOf(
  label: string,
  accountId: string,
  scopes: string[],
  grantsOwnerControl = false,
): Promise<Caller> {
  const handle = `s1-conn-${label}-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, owner_control_account_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 's1 drill connector', $3, $4::jsonb) RETURNING id`,
    [handle, accountId, grantsOwnerControl ? accountId : null, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId, scopes, label: `s1-${tag()}`, transport: 'any' },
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
let REVIEWER: Caller;
let OUTSIDER: Caller;

beforeAll(async () => {
  if (!HAS_LIVE_DB) return;
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  OPERATOR = await person('operator', 'operator');
  AUTHOR = await person('author', 'editor');
  REVIEWER = await person('reviewer', 'editor');
  OUTSIDER = await person('outsider', 'user');
});

afterAll(async () => {
  if (!HAS_LIVE_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('(M-static) migration 180 static vocabulary', () => {
  it("lists all 44 CHANGE_TARGET_TYPES in 179's order plus the 6 tranche-1 targets", () => {
    const s1 = [
      'service.lifecycle',
      'knowledge.source_retire',
      'knowledge.repository_register',
      'knowledge.repository_update',
      'knowledge.repository_detach',
      'blueprint.lifecycle',
    ];
    expect(vocabularyOf(FILE_180)).toEqual([...vocabularyOf(FILE_179), ...s1]);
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
    expect(vocabularyOf(FILE_180)).toHaveLength(44);
  });
});

// ═════════════════════════════ (M) migration 180 ═════════════════════════════

describeLive('(M) migration 180 (180_main_s1_tranche1_targets.sql)', () => {
  const S1_TARGETS = [
    'service.lifecycle',
    'knowledge.source_retire',
    'knowledge.repository_register',
    'knowledge.repository_update',
    'knowledge.repository_detach',
    'blueprint.lifecycle',
  ];

  it('M180-1: re-applies twice in a rolled-back transaction and changes nothing', async () => {
    const sql = fs.readFileSync(FILE_180, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 180', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_180));
      await client.query(sql);
      await client.query(sql);
    });
  });

  it("M180-2: its CHECK is 179's, in 179's order, with the 6 tranche-1 targets appended (44 total), matching CHANGE_TARGET_TYPES", async () => {
    expect(vocabularyOf(FILE_180)).toEqual([...vocabularyOf(FILE_179), ...S1_TARGETS]);
    expect(vocabularyOf(FILE_180)).toHaveLength(44);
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

  it("M180-3: the upgrade from 179's vocabulary refuses the 6 new types before 180 and admits them after", async () => {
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
    await replayInRolledBackTransaction(pool, 'the upgrade from 179 to 180', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_179));
      await client.query(fs.readFileSync(FILE_179, 'utf8'));
      for (const target of S1_TARGETS) expect(await probe(client, target)).toBe('23514');
      expect(await probe(client, 'knowledge.source_configuration')).toBeNull();
      await client.query(fs.readFileSync(FILE_180, 'utf8'));
      for (const target of S1_TARGETS) expect(await probe(client, target)).toBeNull();
    });
  });
});

// ═════════════════════════════ (D19) E705 step-up ═════════════════════════════

describeLive('(D19) E705: appointing a Main requires a step-up token; withdrawal does not (m1, m28)', () => {
  it('refuses bearers on POST /principals/:id/owner-control, requires step-up on enabled: true, and allows enabled: false without step-up', async () => {
    const conn = await connectorOf('d19', AUTHOR.accountId, ['principals:read', 'principals:write'], false);

    // m1: bearer is refused even with a step-up token.
    const bearerTry = await call(conn, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'bearer self-appoint attempt',
      stepUpToken: await stepUp(AUTHOR, 'principal.owner_control', conn.principalId),
    });
    expect({ status: bearerTry.status, code: bearerTry.json?.code }).toEqual({
      status: 403,
      code: 'OWNER_SESSION_REQUIRED',
    });

    // m28: human session appointing (`enabled: true`) without stepUpToken is refused 403 STEP_UP_REQUIRED.
    const noStepUp = await call(AUTHOR, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'appoint without step-up',
    });
    expect({ status: noStepUp.status, code: noStepUp.json?.code, action: noStepUp.json?.stepUp?.action }).toEqual({
      status: 403,
      code: 'STEP_UP_REQUIRED',
      action: 'principal.owner_control',
    });

    // Wrong targetId on stepUpToken is refused.
    const wrongTarget = await call(AUTHOR, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'appoint wrong target',
      stepUpToken: await stepUp(AUTHOR, 'principal.owner_control', ROOT.principalId),
    });
    expect(wrongTarget.status).toBe(403);

    // Valid stepUpToken appoints the connector.
    const appointed = await call(AUTHOR, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'appoint main connector',
      stepUpToken: await stepUp(AUTHOR, 'principal.owner_control', conn.principalId),
    });
    expect(appointed.status).toBe(200);
    expect(appointed.json.ownerControlAccountId).toBe(AUTHOR.accountId);

    // Withdrawal (`enabled: false`) needs no step-up token.
    const withdrawn = await call(AUTHOR, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: false,
      reason: 'withdraw main connector',
    });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.json.ownerControlAccountId).toBeNull();
  });
});

// ═════════════════════════════ (D21) E702 foreign archive ═════════════════════════════

describeLive('(D21) E702 + Check Note N3: foreign task archive is closed to every bearer across REST and MCP', () => {
  let projectId: string;
  let projectName: string;
  let ownTaskId: string;
  let foreignTaskId: string;
  let mainBearer: Caller;

  beforeAll(async () => {
    projectName = `s1-d21-${tag()}`;
    const proj = await call(AUTHOR, 'POST', '/projects', { name: projectName });
    expect(proj.status).toBe(201);
    projectId = String(proj.json.project.id);
    await pool.query("UPDATE projects SET visibility = 'shared' WHERE id = $1", [projectId]);

    const tOwn = await call(AUTHOR, 'POST', '/tasks', { title: 'Own task', project: projectName });
    expect(tOwn.status).toBe(201);
    ownTaskId = String(tOwn.json.task.id);

    const tForeign = await call(REVIEWER, 'POST', '/tasks', { title: 'Foreign task', project: projectName });
    expect(tForeign.status).toBe(201);
    foreignTaskId = String(tForeign.json.task.id);

    mainBearer = await connectorOf(
      'd21-main',
      AUTHOR.accountId,
      ['tasks:read', 'tasks:write', 'tasks:admin', 'projects:read'],
      true,
    );
  });

  it('refuses bearer foreign archive on single PATCH, mixed PATCH {status: archived, title}, batch PATCH {status: archived, tags}, bulk-archive, and MCP tools', async () => {
    // 1. Single REST PATCH { status: 'archived' } on foreign task.
    const single = await call(mainBearer, 'PATCH', `/tasks/${foreignTaskId}`, { status: 'archived' });
    expect({
      status: single.status,
      code: single.json?.code,
    }).toEqual({
      status: 403,
      code: 'TASK_ARCHIVE_FORBIDDEN',
    });

    // 2. Mixed REST PATCH { status: 'archived', title: 'sneak' } on foreign task.
    const mixed = await call(mainBearer, 'PATCH', `/tasks/${foreignTaskId}`, {
      status: 'archived',
      title: 'sneak',
    });
    expect({ status: mixed.status, code: mixed.json?.code }).toEqual({
      status: 403,
      code: 'TASK_ARCHIVE_FORBIDDEN',
    });
    const afterMixed = (await pool.query('SELECT status, title FROM tasks WHERE id = $1', [foreignTaskId])).rows[0];
    expect(afterMixed).toEqual({ status: 'todo', title: 'Foreign task' });

    // 3. Batch REST PATCH { ids: [foreignTaskId], updates: { status: 'archived', tags: ['x'] } }
    //    Check Note N3 + §3.4: locks rows FOR UPDATE before assertHumanTaskArchiveAuthority, and refuses bearer batch archive with per-id TASK_UPDATE_FAILED.
    const batch = await call(mainBearer, 'PATCH', '/tasks/batch', {
      ids: [foreignTaskId],
      updates: { status: 'archived', tags: ['x'] },
    });
    expect(batch.status).toBe(422);
    expect(batch.json?.succeeded).toBe(0);
    expect(Array.isArray(batch.json?.results) && batch.json.results.length).toBe(1);
    expect(batch.json.results[0]).toMatchObject({ id: foreignTaskId, success: false, error: 'TASK_UPDATE_FAILED' });
    const afterBatch = (await pool.query('SELECT id, status FROM tasks WHERE id = ANY($1::uuid[])', [[ownTaskId, foreignTaskId]])).rows;
    expect(afterBatch.every((r: any) => r.status === 'todo')).toBe(true);

    // 4. Direct archive REST POST /tasks/:id/archive and bulk-archive POST /tasks/bulk-archive on foreign task.
    const directArchive = await call(mainBearer, 'POST', `/tasks/${foreignTaskId}/archive`, {});
    expect({ status: directArchive.status, code: directArchive.json?.code }).toEqual({
      status: 403,
      code: 'TASK_ARCHIVE_FORBIDDEN',
    });
    const bulk = await call(mainBearer, 'POST', '/tasks/bulk-archive', { taskIds: [foreignTaskId] });
    expect(bulk.status).toBe(200);
    expect(bulk.json?.archivedCount).toBe(0);
    expect(bulk.json?.failedCount).toBe(1);
    expect(bulk.json?.results?.[0]?.archived).toBe(false);

    // 5. Bootstrap MCP session, then test MCP relayhall_task_archive on foreign task.
    await mcpCall(mainBearer, 'relayhall_brief_compile', { session: true });
    const mcpArchive = await mcpCall(mainBearer, 'relayhall_task_archive', { task: foreignTaskId, idempotencyKey: crypto.randomUUID() });
    expect(mcpArchive.result?.isError).toBe(true);
    expect(JSON.stringify(mcpArchive.result)).toContain('TASK_ARCHIVE_FORBIDDEN');

    // 6. MCP relayhall_task_move with status: 'archived' on foreign task.
    const mcpMove = await mcpCall(mainBearer, 'relayhall_task_move', { task: foreignTaskId, status: 'archived', idempotencyKey: crypto.randomUUID() });
    expect(mcpMove.result?.isError).toBe(true);
    expect(JSON.stringify(mcpMove.result)).toContain('TASK_ARCHIVE_FORBIDDEN');

    // 7. Own task archive by Main bearer succeeds across REST and MCP.
    const ownPatch = await call(mainBearer, 'PATCH', `/tasks/${ownTaskId}`, { status: 'archived' });
    expect(ownPatch.status).toBe(200);
    await call(AUTHOR, 'POST', `/tasks/${ownTaskId}/unarchive`);

    const ownMcp = await mcpCall(mainBearer, 'relayhall_task_archive', { task: ownTaskId, idempotencyKey: crypto.randomUUID() });
    expect(ownMcp.result?.isError).toBeFalsy();

    // 8. Human login session with Task write (AUTHOR, project owner) archives the foreign task directly.
    const humanForeign = await call(AUTHOR, 'PATCH', `/tasks/${foreignTaskId}`, { status: 'archived' });
    expect(humanForeign.status).toBe(200);
  });
});

// ═════════════════════════════ (D17) Six S1 targets end-to-end ═════════════════════════════

describeLive('(D17) Six tranche-1 targets end-to-end (guards, filing, deciding, applying, N4, m20, m25, m27)', () => {
  it('T1.1 + T1.2: service.lifecycle and knowledge.source_retire guard bearer routes, partition non-knowledge vs knowledge sources (even after retire), and surface N4 on board', async () => {
    const opBearer = await connectorOf(
      'op-svc',
      OPERATOR.accountId,
      ['services:read', 'services:write', 'services:admin'],
      true,
    );

    // Create a connector service with its own connector principal and 2 descriptor versions.
    const svcTargetBearer = await connectorOf(
      'target-svc-conn',
      OPERATOR.accountId,
      ['services:read'],
      false,
    );
    const svcRes = await pool.query(
      `INSERT INTO services (slug, name, description, kind, status, principal_id)
       VALUES ($1, $2, 'connector svc', 'connector', 'published', $3) RETURNING id, revision`,
      [`s1-svc-${tag()}`, 'S1 Connector Service', svcTargetBearer.principalId],
    );
    const svcId = String(svcRes.rows[0].id);
    const initialRev = String(svcRes.rows[0].revision);
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, '{"schemaVersion":"1.0"}'::jsonb, $2),
              ($1, 2, '{"schemaVersion":"1.0","v":2}'::jsonb, $3)`,
      [svcId, 'a'.repeat(64), 'b'.repeat(64)],
    );
    await pool.query('UPDATE services SET current_descriptor_version = 2 WHERE id = $1', [svcId]);

    // Bearer is refused on service-retire and delete with service.lifecycle file block.
    const retRefused = await call(opBearer, 'POST', `/services/${svcId}/retire`, {});
    expect({
      status: retRefused.status,
      code: retRefused.json?.code,
      targetType: retRefused.json?.file?.targetType,
      operation: retRefused.json?.file?.change?.operation,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'service.lifecycle',
      operation: 'retire',
    });

    const delRefused = await call(opBearer, 'DELETE', `/services/${svcId}`);
    expect({
      status: delRefused.status,
      code: delRefused.json?.code,
      targetType: delRefused.json?.file?.targetType,
      operation: delRefused.json?.file?.change?.operation,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'service.lifecycle',
      operation: 'delete',
    });

    // Filing knowledge.source_retire on a non-knowledge service is refused 422 NOT_A_KNOWLEDGE_SOURCE.
    const wrongTarget1 = await fileBearer(opBearer, {
      targetType: 'knowledge.source_retire',
      targetId: svcId,
      change: retRefused.json.file.change,
    });
    expect({ status: wrongTarget1.status, code: wrongTarget1.json?.code }).toEqual({
      status: 422,
      code: 'NOT_A_KNOWLEDGE_SOURCE',
    });

    // File and approve descriptor_retire, then retire, then delete on connector service via service.lifecycle.
    const filedVer = await fileBearer(opBearer, {
      targetType: 'service.lifecycle',
      targetId: svcId,
      change: { operation: 'descriptor_retire', version: 1, expectedRevision: initialRev },
    });
    expect(filedVer.status).toBe(202);
    // Non-administrator (AUTHOR, role editor) cannot see or decide service.lifecycle (concealed as 404 APPROVAL_NOT_FOUND).
    const nonAdminDecide = await decide(AUTHOR, filedVer.json.approval.id);
    expect({ status: nonAdminDecide.status, code: nonAdminDecide.json?.code }).toEqual({
      status: 404,
      code: 'APPROVAL_NOT_FOUND',
    });
    const rootDecideVer = await decide(ROOT, filedVer.json.approval.id);
    expect(rootDecideVer.status).toBe(200);
    const v1Row = (await pool.query(
      'SELECT retired_at FROM service_descriptor_versions WHERE service_id = $1 AND version = 1',
      [svcId],
    )).rows[0];
    expect(v1Row.retired_at).not.toBeNull();

    // Re-fetch current revision via bearer retire refusal and file retire.
    const retRefused2 = await call(opBearer, 'POST', `/services/${svcId}/retire`, {});
    const filedRet = await fileBearer(opBearer, retRefused2.json.file);
    expect(filedRet.status).toBe(202);
    expect((await decide(ROOT, filedRet.json.approval.id)).status).toBe(200);
    expect((await pool.query('SELECT status FROM services WHERE id = $1', [svcId])).rows[0].status).toBe('retired');

    // Delete the unreferenced service via service.lifecycle.
    const delRefused2 = await call(opBearer, 'DELETE', `/services/${svcId}`);
    const filedDel = await fileBearer(opBearer, delRefused2.json.file);
    expect(filedDel.status).toBe(202);
    expect((await decide(ROOT, filedDel.json.approval.id)).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM services WHERE id = $1', [svcId])).rows).toHaveLength(0);

    // Now test a knowledge source (and the built-in `board` source for Check Note N4).
    const kRes = await pool.query(
      `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint,
         knowledge_claims_mode, knowledge_subject_mode, knowledge_core_credential_ref)
       VALUES ($1, $2, 'k source', 'service', 'published', 'direct', 'https://k.invalid/search', 'asserted', 'direct', 's1/core')
       RETURNING id, revision`,
      [`s1-ks-${tag()}`, 'S1 Knowledge Source'],
    );
    const kId = String(kRes.rows[0].id);
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, '{"knowledgeSource":{"protocol_version":2,"compartment_mode":"dynamic-opaque","contentKinds":["docs"],"categories":["s1:doc"],"compartments":[]}}'::jsonb, $2)`,
      [kId, 'c'.repeat(64)],
    );
    await pool.query('UPDATE services SET current_descriptor_version = 1 WHERE id = $1', [kId]);

    // Bearer descriptor version retire on knowledge source -> 403 BEARER_ACT_REQUIRES_SESSION + knowledge.source_retire.
    const kVerRefused = await call(opBearer, 'POST', `/services/${kId}/descriptor/versions/1/retire`, {});
    expect({
      status: kVerRefused.status,
      code: kVerRefused.json?.code,
      targetType: kVerRefused.json?.file?.targetType,
      operation: kVerRefused.json?.file?.change?.operation,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'knowledge.source_retire',
      operation: 'descriptor_retire',
    });

    // Bearer retire on knowledge source -> 403 BEARER_ACT_REQUIRES_SESSION + knowledge.source_retire.
    const kRetRefused = await call(opBearer, 'POST', `/services/${kId}/retire`, {});
    expect({
      status: kRetRefused.status,
      code: kRetRefused.json?.code,
      targetType: kRetRefused.json?.file?.targetType,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'knowledge.source_retire',
    });

    // Build note / m25: service.lifecycle refuses a knowledge source with 422 USE_KNOWLEDGE_SOURCE_RETIRE.
    const wrongTarget2 = await fileBearer(opBearer, {
      targetType: 'service.lifecycle',
      targetId: kId,
      change: kRetRefused.json.file.change,
    });
    expect({ status: wrongTarget2.status, code: wrongTarget2.json?.code }).toEqual({
      status: 422,
      code: 'USE_KNOWLEDGE_SOURCE_RETIRE',
    });

    // File and approve knowledge.source_retire (OPERATOR can decide knowledge.source_retire!).
    const kFiledRet = await fileBearer(opBearer, kRetRefused.json.file);
    expect(kFiledRet.status).toBe(202);
    const kDecidedRet = await decide(OPERATOR, kFiledRet.json.approval.id);
    expect(kDecidedRet.status).toBe(200);
    expect((await pool.query('SELECT status FROM services WHERE id = $1', [kId])).rows[0].status).toBe('retired');

    // Even AFTER the knowledge source is retired (and if current_descriptor_version is NULL),
    // DELETE /services/:id still classifies it as a knowledge source (never falls between the two targets).
    await pool.query('UPDATE services SET current_descriptor_version = NULL WHERE id = $1', [kId]);
    const kDelRefused = await call(opBearer, 'DELETE', `/services/${kId}`);
    expect({
      status: kDelRefused.status,
      code: kDelRefused.json?.code,
      targetType: kDelRefused.json?.file?.targetType,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'knowledge.source_retire',
    });
    const kFiledDel = await fileBearer(opBearer, kDelRefused.json.file);
    expect(kFiledDel.status).toBe(202);
    expect((await decide(OPERATOR, kFiledDel.json.approval.id)).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM services WHERE id = $1', [kId])).rows).toHaveLength(0);

    // Check Note N4: built-in `board` source retire decision page warning.
    const boardRow = (await pool.query("SELECT id, revision FROM services WHERE slug = 'board'")).rows[0];
    if (boardRow) {
      const boardFiled = await fileBearer(opBearer, {
        targetType: 'knowledge.source_retire',
        targetId: String(boardRow.id),
        change: {
          operation: 'retire',
          expectedRevision: String(boardRow.revision),
        },
      });
      expect(boardFiled.status).toBe(202);
      const specRow = (await pool.query('SELECT change_spec FROM approvals WHERE id = $1', [boardFiled.json.approval.id])).rows[0];
      const facts = specRow.change_spec.facts;
      expect(String(facts.warning)).toContain('permanently removes Reports, Tasks and Skills from knowledge search');
      expect(String(facts.warning)).toContain('irreversible');
      await decide(OPERATOR, boardFiled.json.approval.id, 'deny');
    }
  });

  it('T1.3 + T1.4 + T1.5: knowledge.repository_register, knowledge.repository_update, and knowledge.repository_detach end-to-end (m20)', async () => {
    const hostName = `git-${tag()}.s1.test`;
    const hostRes = await call(OPERATOR, 'POST', '/knowledge-repositories/forge-hosts', {
      host: hostName,
      schemes: ['https'],
      stepUpToken: await stepUp(OPERATOR, 'knowledge.forge.host.declare', hostName),
    });
    expect(hostRes.status).toBe(201);

    const kRes = await pool.query(
      `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint,
         knowledge_claims_mode, knowledge_subject_mode, knowledge_core_credential_ref)
       VALUES ($1, $2, 'repo k source', 'service', 'published', 'direct', 'https://k-repo.invalid/search', 'asserted', 'direct', 's1/core')
       RETURNING id`,
      [`s1-repo-ks-${tag()}`, 'S1 Repo Knowledge Source'],
    );
    const serviceId = String(kRes.rows[0].id);
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, '{"knowledgeSource":{"protocol_version":2,"compartment_mode":"dynamic-opaque","contentKinds":["docs"],"categories":["s1:doc"],"compartments":[]}}'::jsonb, $2)`,
      [serviceId, 'd'.repeat(64)],
    );
    await pool.query('UPDATE services SET current_descriptor_version = 1 WHERE id = $1', [serviceId]);

    const authorBearer = await connectorOf(
      'author-repo',
      AUTHOR.accountId,
      ['knowledge-repositories:read', 'knowledge-repositories:write', 'projects:read'],
      true,
    );

    // CodeMap v2 RM-1b (E961(b), design v2 section 4.2): a registration binds an Owner, a Project and a Group
    // relevant to the Service; the administrator who decides holds the registration standing.
    const bindGroup = String((await pool.query(
      `WITH gp AS (INSERT INTO principals (id, kind, handle, display_name, status)
                   SELECT m.id, 'group', 'group:' || m.id::text, 's1 repo group', 'active' FROM (SELECT gen_random_uuid() AS id) m RETURNING id)
       INSERT INTO groups (id, name, description, featured) SELECT id, $1, '', false FROM gp RETURNING id`, [`s1-repo-group-${tag()}`])).rows[0].id);
    await pool.query('UPDATE services SET knowledge_relevant_groups = $2::uuid[] WHERE id = $1', [serviceId, [bindGroup]]);
    const bindProject = await call(AUTHOR, 'POST', '/projects', { name: `s1-repo-bind-${tag()}` });
    expect(bindProject.status).toBe(201);
    // 1. knowledge.repository_register (m20)
    const regRefused = await call(authorBearer, 'POST', '/knowledge-repositories', {
      serviceId,
      displayName: 'S1 Repo',
      url: `https://${hostName}/org/repo.git`,
      ownerPrincipalId: AUTHOR.accountId,
      projectId: String(bindProject.json.project.id),
      groupIds: [bindGroup],
    });
    expect({
      status: regRefused.status,
      code: regRefused.json?.code,
      targetType: regRefused.json?.file?.targetType,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'knowledge.repository_register',
    });

    const filedReg = await fileBearer(authorBearer, regRefused.json.file);
    expect(filedReg.status).toBe(202);
    // RF-1 (design 3.7 / section 8.3): a register is decided by root or an administrator, never by the
    // registering Account's own non-administrator session, and never applied as anyone but the decider.
    const selfReg = await decide(AUTHOR, filedReg.json.approval.id);
    expect([selfReg.status, selfReg.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [filedReg.json.approval.id])).rows[0].status).toBe('pending');
    expect((await pool.query('SELECT count(*)::int AS n FROM knowledge_repositories WHERE service_id = $1', [serviceId])).rows[0].n).toBe(0);
    const decidedReg = await decide(OPERATOR, filedReg.json.approval.id);
    expect(decidedReg.status).toBe(200);
    const repoId = String(decidedReg.json.approval.change.appliedEffect.repositoryId);
    expect(repoId).toMatch(/^[0-9a-f-]{36}$/i);

    // 2. knowledge.repository_update
    const updRefused = await call(authorBearer, 'PATCH', `/knowledge-repositories/${repoId}`, {
      displayName: 'S1 Repo Renamed',
      intervalHours: 12,
    });
    expect({
      status: updRefused.status,
      code: updRefused.json?.code,
      targetType: updRefused.json?.file?.targetType,
      targetId: updRefused.json?.file?.targetId,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'knowledge.repository_update',
      targetId: repoId,
    });

    const filedUpd = await fileBearer(authorBearer, updRefused.json.file);
    expect(filedUpd.status).toBe(202);
    const decidedUpd = await decide(AUTHOR, filedUpd.json.approval.id);
    expect(decidedUpd.status).toBe(200);
    const repoAfterUpd = (await pool.query('SELECT display_name, interval_hours FROM knowledge_repositories WHERE id = $1', [repoId])).rows[0];
    expect(repoAfterUpd).toEqual({ display_name: 'S1 Repo Renamed', interval_hours: 12 });

    // 3. knowledge.repository_detach
    const proj = await call(AUTHOR, 'POST', '/projects', { name: `s1-repo-proj-${tag()}` });
    expect(proj.status).toBe(201);
    const projId = String(proj.json.project.id);
    await pool.query("UPDATE projects SET visibility = 'shared' WHERE id = $1", [projId]);
    const att = await call(AUTHOR, 'POST', `/knowledge-repositories/${repoId}/attachments`, {
      project: projId,
      stepUpToken: await stepUp(AUTHOR, 'knowledge.repository.attach', repoId),
    });
    expect(att.status).toBe(201);
    const attachmentId = String(att.json.attachment.id);

    const detRefused = await call(authorBearer, 'DELETE', `/knowledge-repositories/${repoId}/attachments/${attachmentId}`);
    expect({
      status: detRefused.status,
      code: detRefused.json?.code,
      targetType: detRefused.json?.file?.targetType,
      attachmentId: detRefused.json?.file?.change?.attachmentId,
    }).toEqual({
      status: 403,
      code: 'BEARER_ACT_REQUIRES_SESSION',
      targetType: 'knowledge.repository_detach',
      attachmentId,
    });

    const filedDet = await fileBearer(authorBearer, detRefused.json.file);
    expect(filedDet.status).toBe(202);
    const decidedDet = await decide(AUTHOR, filedDet.json.approval.id);
    expect(decidedDet.status).toBe(200);
    expect((await pool.query('SELECT 1 FROM knowledge_repository_attachments WHERE id = $1', [attachmentId])).rows).toHaveLength(0);
  });

  it('T1.6: blueprint.lifecycle files publish and retire, enforces distinct-reviewer rule (BLUEPRINT_SELF_REVIEW_REFUSED) and decider reach (m27)', async () => {
    const bpKey = `s1-bp-${tag()}`;
    const doc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: {
        key: bpKey,
        name: 'S1 Blueprint',
        version: 1,
        summary: 'summary',
        description: '',
        tags: [],
        provenance: 'human-authored',
      },
      parameters: [
        { key: 'name', label: 'Name', promptText: 'Which name?', type: 'string', required: false, default: `Project ${tag()}` },
      ],
      target: { mode: 'new-project', project: { name: '{{name}}' } },
      phases: [{ key: 'prepare', name: 'Prepare', position: 0 }],
      tasks: [{ key: 'first', title: 'First {{name}}', phase: 'prepare', subtasks: [{ text: 'Check' }] }],
      dependencies: [],
      references: [],
      humanGates: [],
      reports: [],
    };
    const createdBp = await call(AUTHOR, 'POST', '/blueprints', doc);
    expect(createdBp.status).toBe(201);
    const blueprintId = String(createdBp.json.blueprint.id);
    const submitted = await call(AUTHOR, 'POST', `/blueprints/${blueprintId}/versions/1/submit`, {});
    expect(submitted.status).toBe(200);

    const authorBearer = await connectorOf(
      'author-bp',
      AUTHOR.accountId,
      ['blueprints:read', 'blueprints:write', 'blueprints:admin'],
      true,
    );

    // Bearer publish is refused with file: { targetType: 'blueprint.lifecycle' }.
    const pubRefused = await call(authorBearer, 'POST', `/blueprints/${blueprintId}/versions/1/publish`, {});
    expect({
      status: pubRefused.status,
      targetType: pubRefused.json?.file?.targetType,
    }).toEqual({
      status: 403,
      targetType: 'blueprint.lifecycle',
    });

    // File blueprint.lifecycle publish via author's bearer -> selfDecision: 'refused' refuses AUTHOR.
    const filedPub = await fileBearer(authorBearer, {
      targetType: 'blueprint.lifecycle',
      targetId: blueprintId,
      change: {
        operation: 'publish',
        version: 1,
      },
    });
    expect(filedPub.status).toBe(202);
    const pubApprovalId = String(filedPub.json.approval.id);

    const selfDecisionTry = await decide(AUTHOR, pubApprovalId);
    expect({ status: selfDecisionTry.status, code: selfDecisionTry.json?.code }).toEqual({
      status: 403,
      code: 'SELF_DECISION_REFUSED',
    });

    // Even when a different Account (ROOT's connector) files blueprint.lifecycle publish on a version authored by OPERATOR,
    // OPERATOR (an administrator session) is refused by the target's distinct-reviewer rule (BLUEPRINT_SELF_REVIEW_REFUSED).
    const rootBpBearer = await connectorOf(
      'root-bp',
      ROOT.accountId,
      ['blueprints:read', 'blueprints:write', 'blueprints:admin'],
      true,
    );
    const bpKey2 = `s1-bp2-${tag()}`;
    const createdBp2 = await call(OPERATOR, 'POST', '/blueprints', {
      ...doc,
      blueprint: { ...doc.blueprint, key: bpKey2, name: 'S1 Blueprint 2' },
    });
    expect(createdBp2.status).toBe(201);
    const blueprintId2 = String(createdBp2.json.blueprint.id);
    expect((await call(OPERATOR, 'POST', `/blueprints/${blueprintId2}/versions/1/submit`, {})).status).toBe(200);
    const filedPub2 = await fileBearer(rootBpBearer, {
      targetType: 'blueprint.lifecycle',
      targetId: blueprintId2,
      change: { operation: 'publish', version: 1 },
    });
    expect(filedPub2.status).toBe(202);
    const filedPub2ApprovalId = String(filedPub2.json.approval.id);

    const selfReview = await decide(OPERATOR, filedPub2ApprovalId);
    expect({ status: selfReview.status, code: selfReview.json?.code }).toEqual({
      status: 403,
      code: 'BLUEPRINT_SELF_REVIEW_REFUSED',
    });

    // m27: An outsider without reach over the blueprint cannot decide blueprint.lifecycle (concealed as 404 or refused 403).
    const outsiderTry = await decide(OUTSIDER, pubApprovalId);
    expect([403, 404]).toContain(outsiderTry.status);

    // Distinct reviewer (ROOT) approves publish -> version 1 is published.
    const rootPub = await decide(ROOT, pubApprovalId);
    expect(rootPub.status).toBe(200);
    const afterPub = (await pool.query(
      'SELECT status FROM blueprint_versions WHERE blueprint_id = $1 AND version = 1',
      [blueprintId],
    )).rows[0];
    expect(afterPub).toEqual({ status: 'published' });

    // File blueprint.lifecycle retire via bearer and approve -> version 1 is retired.
    const filedDep = await fileBearer(authorBearer, {
      targetType: 'blueprint.lifecycle',
      targetId: blueprintId,
      change: {
        operation: 'retire',
        version: 1,
        note: 'superseded in drill',
      },
    });
    expect(filedDep.status).toBe(202);
    const rootDep = await decide(ROOT, filedDep.json.approval.id);
    expect(rootDep.status).toBe(200);
    const afterDep = (await pool.query(
      'SELECT status FROM blueprint_versions WHERE blueprint_id = $1 AND version = 1',
      [blueprintId],
    )).rows[0];
    expect(afterDep.status).toBe('retired');
  });
});
