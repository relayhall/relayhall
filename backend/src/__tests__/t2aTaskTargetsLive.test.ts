/**
 * Live verification for slice F2 · MAIN T2a targets: tasks
 * (card 07f81357-0473-42b1-a7c8-f5cf1074dbe6; MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md).
 *
 * Covers:
 *   - Migration 182 (`182_main_t2a_task_targets.sql`): idempotence, 49-type
 *     vocabulary in `approvals_target_type_check` (44 from 180 + 5 T2a targets),
 *     and upgrade from 180.
 *   - Drill d22:
 *     1. `task.archive` (`operation: 'archive' | 'restore'`): bearer refusal on
 *        `POST /tasks/:id/archive` (T3), `POST /tasks/:id/unarchive` (T4),
 *        `POST /tasks/bulk-archive` (T5), `PATCH /tasks/:id` (T10), and
 *        `PATCH /tasks/batch` (T11); filing, administrator decision with step-up,
 *        stale check (`409 EDIT_STALE` / `TARGET_CHANGED`), standing check
 *        (`403 REQUEST_STANDING_NONE`), and audit ledger (`task.archive`,
 *        `task.unarchive`).
 *     2. `task.delete`: bearer refusal on `DELETE /tasks/:id` (X2); filing,
 *        administrator decision with step-up, task deletion without self-lapsing
 *        the deciding approval row (`reapAccessRequestsAtTerminal`), stale check,
 *        and audit ledger (`task.delete`).
 *     3. `phase.delete`: bearer refusal on `DELETE /phases/:id` (X12); non-empty
 *        phase refused `409 PHASE_IN_USE` at filing; empty phase filed,
 *        administrator decision with step-up, stale check on revision change,
 *        and audit ledger (`phase.delete`).
 *     4. `report.delete`: bearer refusal on `DELETE /reports/:id` (X13, soft)
 *        and `DELETE /reports/:id?hard=true` (X13, hard); soft delete decided by
 *        an administrator (`report.soft_delete`); hard delete refused to a
 *        non-root administrator (`403 APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR`)
 *        and decided by a root session only (`report.delete`).
 *     5. `task.owner_completion`: bearer refusal on
 *        `PATCH /tasks/:id/subtasks/by-id/:subtaskId/status` (T12); non-owner
 *        refused `403 REQUEST_STANDING_NONE`; account owner's connector files
 *        subtask and whole-task completion, administrator decides with step-up,
 *        and `task.account_disposition` audit rows carry the decision ledger.
 *     6. `task.roles` (`verificationNone` extension, T6 / T13) and
 *        `knowledge.shared_writer` (`action: 'remove'` extension, KS2): Agent
 *        refusal on `PATCH /tasks/:id/roles` and `POST /tasks`, filing and
 *        deciding `verificationNone: true` and `false` (and `409 VERIFICATION_NONE_CLEARED`
 *        on re-setting after clear), and bearer refusal, filing, and deciding
 *        shared-writer removal (`knowledge.shared_writer.remove`).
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
const HAS_LIVE_DB = requireLiveDatabase('t2aTaskTargetsLive', TEST_DB_URL);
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
const { grantService } = require('../services/GrantService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { CHANGE_TARGET_TYPES, T2A_TASK_TARGET_TYPES } = require('../utils/changeTargets');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcpRoutes = require('../mcp/httpRoute').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_180 = path.join(MIGRATIONS, '180_main_s1_tranche1_targets.sql');
const FILE_182 = path.join(MIGRATIONS, '182_main_t2a_task_targets.sql');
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
const REASON = 'F2-MAIN T2a drill d22: filing task/phase/report human act for review and decision.';
const SYSTEM_ACTOR = { handle: 't2a-suite', authMethod: 'system' as const };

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
      'Idempotency-Key': `t2a-idem-${tag()}-${crypto.randomUUID()}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function person(label: string, role: string): Promise<Caller> {
  const handle = `t2a-${label}-${tag()}`;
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
  const handle = `t2a-conn-${label}-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, owner_control_account_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 't2a drill connector', $3, $4::jsonb) RETURNING id`,
    [handle, accountId, grantsOwnerControl ? accountId : null, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId, scopes, label: `t2a-${tag()}`, transport: 'any' },
    SYSTEM_ACTOR,
  );
  return {
    label,
    accountId,
    principalId,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

async function agentOf(
  label: string,
  connector: Caller,
  boundTaskId: string,
  scopes: string[],
): Promise<Caller> {
  const handle = `t2a-agent-${label}-${tag()}`;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [handle, connector.principalId, boundTaskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId, scopes, label: `t2a-ag-${tag()}`, transport: 'any' },
    SYSTEM_ACTOR,
  );
  return {
    label,
    accountId: connector.accountId,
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
let REVIEWER: Caller;
let OUTSIDER: Caller;
let sharedProjectId: string;
let sharedProjectName: string;
let authorBearer: Caller;
let reviewerBearer: Caller;
let outsiderBearer: Caller;
let operatorBearer: Caller;

beforeAll(async () => {
  if (!HAS_LIVE_DB) return;
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  OPERATOR = await person('operator', 'operator');
  AUTHOR = await person('author', 'editor');
  REVIEWER = await person('reviewer', 'editor');
  OUTSIDER = await person('outsider', 'user');

  sharedProjectName = `t2a-proj-${tag()}`;
  const proj = await call(AUTHOR, 'POST', '/projects', { name: sharedProjectName });
  expect(proj.status).toBe(201);
  sharedProjectId = String(proj.json.project.id);
  await pool.query("UPDATE projects SET visibility = 'shared' WHERE id = $1", [sharedProjectId]);

  // Grant OPERATOR write on sharedProjectId so OPERATOR has object reach to decide T2a targets on it.
  await grantService.create(
    { granteeId: OPERATOR.accountId, resourceType: 'project', resourceId: sharedProjectId, verb: 'write' },
    SYSTEM_ACTOR,
  );
  // Grant REVIEWER write on sharedProjectId (for foreign task creation and non-owner tests).
  await grantService.create(
    { granteeId: REVIEWER.accountId, resourceType: 'project', resourceId: sharedProjectId, verb: 'write' },
    SYSTEM_ACTOR,
  );

  authorBearer = await connectorOf(
    'author',
    AUTHOR.accountId,
    ['tasks:read', 'tasks:write', 'phases:read', 'phases:write', 'reports:read', 'reports:write', 'projects:read'],
    false,
  );
  reviewerBearer = await connectorOf(
    'reviewer',
    REVIEWER.accountId,
    ['tasks:read', 'tasks:write', 'phases:read', 'phases:write', 'reports:read', 'reports:write', 'projects:read'],
    false,
  );
  outsiderBearer = await connectorOf(
    'outsider',
    OUTSIDER.accountId,
    ['tasks:read', 'projects:read'],
    false,
  );
  operatorBearer = await connectorOf(
    'operator',
    OPERATOR.accountId,
    ['principals:read', 'services:read', 'tasks:read', 'projects:read'],
    false,
  );
});

afterAll(async () => {
  if (!HAS_LIVE_DB) return;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('(M-static) migration 182 static vocabulary', () => {
  it("lists all 49 CHANGE_TARGET_TYPES in 180's order plus the 5 T2a targets", () => {
    const t2a = [
      'task.archive',
      'task.delete',
      'phase.delete',
      'report.delete',
      'task.owner_completion',
    ];
    expect([...T2A_TASK_TARGET_TYPES]).toEqual(t2a);
    expect(vocabularyOf(FILE_182)).toEqual([...vocabularyOf(FILE_180), ...t2a]);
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
    expect(vocabularyOf(FILE_182)).toHaveLength(49);
  });
});

// ═════════════════════════════ (M) migration 182 ═════════════════════════════

describeLive('(M) migration 182 (182_main_t2a_task_targets.sql)', () => {
  const T2A_TARGETS = [
    'task.archive',
    'task.delete',
    'phase.delete',
    'report.delete',
    'task.owner_completion',
  ];

  it('M182-1: re-applies twice in a rolled-back transaction and changes nothing', async () => {
    const sql = fs.readFileSync(FILE_182, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 182', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_182));
      await client.query(sql);
      await client.query(sql);
    });
  });

  it("M182-2: its CHECK is 180's, in 180's order, with the 5 T2a targets appended (49 total), matching CHANGE_TARGET_TYPES", async () => {
    expect(vocabularyOf(FILE_182)).toEqual([...vocabularyOf(FILE_180), ...T2A_TARGETS]);
    expect(vocabularyOf(FILE_182)).toHaveLength(49);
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

  it("M182-3: the upgrade from 180's vocabulary refuses the 5 new types before 182 and admits them after", async () => {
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
    await replayInRolledBackTransaction(pool, 'the upgrade from 180 to 182', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(FILE_180));
      await client.query(fs.readFileSync(FILE_180, 'utf8'));
      for (const target of T2A_TARGETS) expect(await probe(client, target)).toBe('23514');
      expect(await probe(client, 'service.lifecycle')).toBeNull();
      await client.query(fs.readFileSync(FILE_182, 'utf8'));
      for (const target of T2A_TARGETS) expect(await probe(client, target)).toBeNull();
    });
  });
});

// ═════════════════════════════ (D22) T2a targets end-to-end ═════════════════════════════

describeLive('(D22) T2a targets end-to-end (task.archive, task.delete, phase.delete, report.delete, task.owner_completion, task.roles, knowledge.shared_writer)', () => {
  it('D22-1: task.archive guards direct/bulk/generic/batch archive & unarchive routes, files and decides archive and restore, enforces stale and standing checks, and records decision ledger', async () => {
    const tRes = await call(AUTHOR, 'POST', '/tasks', {
      title: `t2a-archive-${tag()}`,
      project: sharedProjectName,
      status: 'todo',
    });
    expect(tRes.status).toBe(201);
    const taskId = String(tRes.json.task.id);

    // 1. Direct bearer refusals: T3 (archive), T4 (unarchive), T5 (bulk-archive).
    const archRef = await call(authorBearer, 'POST', `/tasks/${taskId}/archive`, { reason: 'cleanup old card' });
    expect(archRef.status).toBe(403);
    expect(archRef.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T3',
      file: {
        targetType: 'task.archive',
        targetId: taskId,
        change: { operation: 'archive', reason: 'cleanup old card' },
      },
    });

    const unarchRef = await call(authorBearer, 'POST', `/tasks/${taskId}/unarchive`, {});
    expect(unarchRef.status).toBe(403);
    expect(unarchRef.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T4',
      file: {
        targetType: 'task.archive',
        targetId: taskId,
        change: { operation: 'restore' },
      },
    });

    await pool.query("UPDATE tasks SET status = 'completed' WHERE id = $1", [taskId]);
    const bulkRef = await call(authorBearer, 'POST', '/tasks/bulk-archive', { taskIds: [taskId] });
    expect(bulkRef.status).toBe(200);
    expect(bulkRef.json?.results?.[0]).toMatchObject({
      id: taskId,
      archived: false,
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T5',
      file: {
        targetType: 'task.archive',
        targetId: taskId,
        change: { operation: 'archive' },
      },
    });
    await pool.query("UPDATE tasks SET status = 'todo' WHERE id = $1", [taskId]);

    // T10 (PATCH /tasks/:id {status: 'archived'}) and T11 (PATCH /tasks/batch) on a foreign task.
    const patchArchRef = await call(reviewerBearer, 'PATCH', `/tasks/${taskId}`, { status: 'archived' });
    expect(patchArchRef.status).toBe(403);
    expect(patchArchRef.json).toMatchObject({
      code: 'TASK_ARCHIVE_FORBIDDEN',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T10',
      file: {
        targetType: 'task.archive',
        targetId: taskId,
        change: { operation: 'archive' },
      },
    });

    // 2. Outsider without write standing cannot file task.archive (403 REQUEST_STANDING_NONE).
    const outFile = await fileBearer(outsiderBearer, archRef.json.file);
    expect({ status: outFile.status, code: outFile.json?.code }).toEqual({
      status: 403,
      code: 'REQUEST_STANDING_NONE',
    });

    // 3. File archive, verify non-administrator cannot decide (404 APPROVAL_NOT_FOUND), administrator decides with step-up.
    const filedArch = await fileBearer(authorBearer, archRef.json.file);
    expect(filedArch.status).toBe(202);
    const archApprovalId = String(filedArch.json.approval.id);

    const selfDecide = await decide(AUTHOR, archApprovalId);
    expect({ status: selfDecide.status, code: selfDecide.json?.code }).toEqual({
      status: 403,
      code: 'SELF_DECISION_REFUSED',
    });
    const outsiderDecide = await decide(OUTSIDER, archApprovalId);
    expect({ status: outsiderDecide.status, code: outsiderDecide.json?.code }).toEqual({
      status: 404,
      code: 'APPROVAL_NOT_FOUND',
    });

    const decidedArch = await decide(OPERATOR, archApprovalId);
    expect(decidedArch.status).toBe(200);
    expect(decidedArch.json.approval.status).toBe('approved');

    const taskAfterArch = (await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(taskAfterArch.status).toBe('archived');

    const archAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.archive' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [taskId],
    )).rows[0];
    expect(archAudit?.metadata).toMatchObject({
      approvalId: archApprovalId,
      kind: 'change',
      targetType: 'task.archive',
    });

    // 4. File restore (unarchive) and decide with administrator step-up.
    const filedRest = await fileBearer(authorBearer, unarchRef.json.file);
    expect(filedRest.status).toBe(202);
    const restApprovalId = String(filedRest.json.approval.id);

    const decidedRest = await decide(OPERATOR, restApprovalId);
    expect(decidedRest.status).toBe(200);
    expect((await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0].status).toBe('todo');

    const restAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.unarchive' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [taskId],
    )).rows[0];
    expect(restAudit?.metadata).toMatchObject({
      approvalId: restApprovalId,
      kind: 'change',
      targetType: 'task.archive',
    });

    // 5. Stale check: file archive while status is 'todo', move task to 'in-progress' before decide -> 409 EDIT_STALE / TARGET_CHANGED.
    const filedStale = await fileBearer(authorBearer, archRef.json.file);
    expect(filedStale.status).toBe(202);
    const staleApprovalId = String(filedStale.json.approval.id);
    await pool.query("UPDATE tasks SET status = 'in-progress' WHERE id = $1", [taskId]);

    const decidedStale = await decide(OPERATOR, staleApprovalId);
    expect({ status: decidedStale.status, code: decidedStale.json?.code }).toEqual({
      status: 409,
      code: 'EDIT_STALE',
    });
    const staleRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [staleApprovalId])).rows[0];
    expect(staleRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });
  });

  it('D22-1b (RF-5): every door out of Archived meets the restore check; a bearer is refused with T14/T15 and the Task stays archived, a human session restores', async () => {
    const created = await call(AUTHOR, 'POST', '/tasks', { title: `rf5-restore-${tag()}`, project: sharedProjectName, status: 'todo' });
    expect(created.status).toBe(201);
    const taskId = String(created.json.task.id);
    const statusOf = async (): Promise<string> => String((await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0].status);
    const archive = async (): Promise<void> => {
      const archived = await call(AUTHOR, 'POST', `/tasks/${taskId}/archive`, { reason: 'rf5 restore drill' });
      expect({ status: archived.status, now: await statusOf() }).toEqual({ status: 200, now: 'archived' });
    };
    const authorAgent = await agentOf('rf5', authorBearer, taskId, ['tasks:read', 'tasks:write']);
    const mainBearer = await connectorOf('rf5-main', AUTHOR.accountId, ['tasks:read', 'tasks:write', 'projects:read'], true);
    const tokenOf = (who: Caller): string => who.headers.Authorization.replace(/^Bearer /, '');
    const mcp = async (who: Caller, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> => {
      const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokenOf(who)}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const raw = await response.text();
      let parsed: any = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      return { isError: Boolean(parsed?.result?.isError || parsed?.error), text: String(parsed?.result?.content?.[0]?.text ?? raw) };
    };
    const restoreBlock = (actId: string) => ({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId,
      file: { targetType: 'task.archive', targetId: taskId, change: { operation: 'restore' } },
    });
    await archive();

    // REST generic edit (the CLI's `move` sends this same PATCH): every bearer
    // without account control is refused, whatever status it names.
    for (const [who, status] of [[authorBearer, 'in-progress'], [reviewerBearer, 'todo'], [reviewerBearer, 'review'], [authorBearer, 'stuck']] as Array<[Caller, string]>) {
      const refused = await call(who, 'PATCH', `/tasks/${taskId}`, { status });
      expect({ who: who.label, status: refused.status, code: refused.json?.code }).toEqual({ who: who.label, status: 403, code: 'TASK_ARCHIVE_FORBIDDEN' });
      expect(refused.json).toMatchObject(restoreBlock('T14'));
      expect(await statusOf()).toBe('archived');
    }
    // An Agent bound to the Task stops authenticating once it is archived.
    const agentMove = await call(authorAgent, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' });
    expect({ status: agentMove.status, now: await statusOf() }).toEqual({ status: 401, now: 'archived' });

    // MCP relayhall_task_move: the same refusal and the same request hint.
    for (const who of [authorBearer, reviewerBearer]) {
      const brief = await mcp(who, 'relayhall_brief_compile', { session: true });
      expect({ who: who.label, isError: brief.isError }).toEqual({ who: who.label, isError: false });
      const moved = await mcp(who, 'relayhall_task_move', { task: taskId, status: 'in-progress' });
      expect({ who: who.label, isError: moved.isError }).toEqual({ who: who.label, isError: true });
      expect(moved.text).toContain('[TASK_ARCHIVE_FORBIDDEN]');
      expect(moved.text).toContain('targetType `task.archive`');
      expect(await statusOf()).toBe('archived');
    }

    // Batch edit: the per-row refusal names T15.
    const batch = await call(reviewerBearer, 'PATCH', '/tasks/batch', { ids: [taskId], updates: { status: 'todo' } });
    expect(batch.status).toBe(422);
    expect(batch.json?.results?.[0]).toMatchObject({ id: taskId, success: false, code: 'TASK_ARCHIVE_FORBIDDEN', ...restoreBlock('T15') });
    expect(await statusOf()).toBe('archived');

    // The refusal is fileable, and a person decides it.
    const filed = await fileBearer(authorBearer, (await call(authorBearer, 'PATCH', `/tasks/${taskId}`, { status: 'todo' })).json.file);
    expect(filed.status).toBe(202);
    expect(await statusOf()).toBe('archived');
    const denied = await decide(OPERATOR, String(filed.json.approval.id), 'deny');
    expect({ status: denied.status, now: await statusOf() }).toEqual({ status: 200, now: 'archived' });

    // The same check T4 runs admits the Account's own Main, over MCP too.
    const mainBrief = await mcp(mainBearer, 'relayhall_brief_compile', { session: true });
    expect(mainBrief.isError).toBe(false);
    const mainMove = await mcp(mainBearer, 'relayhall_task_move', { task: taskId, status: 'in-progress' });
    expect({ isError: mainMove.isError, text: mainMove.text }).toEqual({ isError: false, text: expect.stringContaining('in-progress') });
    expect(await statusOf()).toBe('in-progress');

    // A human session restores through each REST door.
    await archive();
    const humanPatch = await call(AUTHOR, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect({ status: humanPatch.status, now: await statusOf() }).toEqual({ status: 200, now: 'todo' });
    await archive();
    // (The batch carries no session context, so a status the role gate holds
    // back for the batch, such as todo, is a separate rule; in-progress is not.)
    const humanBatch = await call(AUTHOR, 'PATCH', '/tasks/batch', { ids: [taskId], updates: { status: 'in-progress' } });
    expect({ status: humanBatch.status, row: humanBatch.json?.results?.[0]?.success, now: await statusOf() }).toEqual({ status: 200, row: true, now: 'in-progress' });
    await archive();
    const humanUnarchive = await call(AUTHOR, 'POST', `/tasks/${taskId}/unarchive`, {});
    expect({ status: humanUnarchive.status, now: await statusOf() }).toEqual({ status: 200, now: 'in-progress' });
  });

  it('D22-2: task.delete guards DELETE /tasks/:id (X2), enforces stale check, and deletes task on administrator decision without self-lapsing the approval row', async () => {
    const tRes = await call(AUTHOR, 'POST', '/tasks', {
      title: `t2a-delete-${tag()}`,
      project: sharedProjectName,
      status: 'todo',
    });
    expect(tRes.status).toBe(201);
    const taskId = String(tRes.json.task.id);

    // 1. Bearer refusal on DELETE /tasks/:id (X2).
    const delRef = await call(authorBearer, 'DELETE', `/tasks/${taskId}`);
    expect(delRef.status).toBe(403);
    expect(delRef.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'X2',
      file: {
        targetType: 'task.delete',
        targetId: taskId,
      },
    });

    // 2. Stale check when status changes before decide.
    const filedStale = await fileBearer(authorBearer, {
      targetType: 'task.delete',
      targetId: taskId,
      change: { expectedStatus: 'todo' },
    });
    expect(filedStale.status).toBe(202);
    await pool.query("UPDATE tasks SET status = 'in-progress' WHERE id = $1", [taskId]);
    const staleDecide = await decide(OPERATOR, filedStale.json.approval.id);
    expect({ status: staleDecide.status, code: staleDecide.json?.code }).toEqual({
      status: 409,
      code: 'EDIT_STALE',
    });

    // 3. File and decide task.delete.
    const filedDel = await fileBearer(authorBearer, {
      targetType: 'task.delete',
      targetId: taskId,
      change: {},
    });
    expect(filedDel.status).toBe(202);
    const delApprovalId = String(filedDel.json.approval.id);

    const decidedDel = await decide(OPERATOR, delApprovalId);
    expect(decidedDel.status).toBe(200);
    expect(decidedDel.json.approval.status).toBe('approved');

    // Task row is gone and approval row remains 'approved' (not lapsed by reapAccessRequestsAtTerminal).
    expect((await pool.query('SELECT 1 FROM tasks WHERE id = $1', [taskId])).rows).toHaveLength(0);
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [delApprovalId])).rows[0].status).toBe('approved');

    const delAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.delete' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [taskId],
    )).rows[0];
    expect(delAudit?.metadata).toMatchObject({
      approvalId: delApprovalId,
      kind: 'change',
      targetType: 'task.delete',
    });
  });

  it('D22-3: phase.delete guards DELETE /phases/:id (X12), refuses non-empty phases at filing (409 PHASE_IN_USE), enforces revision stale check, and deletes empty phase on administrator decision', async () => {
    const phRes = await call(AUTHOR, 'POST', '/phases', {
      projectId: sharedProjectId,
      name: `t2a-phase-${tag()}`,
      goal: 'Phase for T2a delete drill',
    });
    expect(phRes.status).toBe(201);
    const phaseId = String(phRes.json.phase.id);

    // 1. Bearer refusal on DELETE /phases/:id (X12).
    const delRef = await call(authorBearer, 'DELETE', `/phases/${phaseId}`);
    expect(delRef.status).toBe(403);
    expect(delRef.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'X12',
      file: {
        targetType: 'phase.delete',
        targetId: phaseId,
      },
    });

    // 2. Non-empty phase refused 409 PHASE_IN_USE at filing.
    const tInPhase = await call(AUTHOR, 'POST', '/tasks', {
      title: `t2a-in-phase-${tag()}`,
      project: sharedProjectName,
      phaseId,
    });
    expect(tInPhase.status).toBe(201);
    const taskInPhaseId = String(tInPhase.json.task.id);

    const nonEmptyFile = await fileBearer(authorBearer, {
      targetType: 'phase.delete',
      targetId: phaseId,
      change: {},
    });
    expect({ status: nonEmptyFile.status, code: nonEmptyFile.json?.code }).toEqual({
      status: 409,
      code: 'PHASE_IN_USE',
    });

    // Unphase the task so the phase is empty.
    await pool.query('UPDATE tasks SET phase_id = NULL WHERE id = $1', [taskInPhaseId]);

    // 3. Stale check when phase revision advances before decide.
    const filedStale = await fileBearer(authorBearer, {
      targetType: 'phase.delete',
      targetId: phaseId,
      change: {},
    });
    expect(filedStale.status).toBe(202);
    await pool.query("UPDATE phases SET revision = gen_random_uuid() WHERE id = $1", [phaseId]);
    const staleDecide = await decide(OPERATOR, filedStale.json.approval.id);
    expect({ status: staleDecide.status, code: staleDecide.json?.code }).toEqual({
      status: 409,
      code: 'EDIT_STALE',
    });

    // 4. File and decide phase.delete on empty phase.
    const filedDel = await fileBearer(authorBearer, {
      targetType: 'phase.delete',
      targetId: phaseId,
      change: {},
    });
    expect(filedDel.status).toBe(202);
    const delApprovalId = String(filedDel.json.approval.id);

    const decidedDel = await decide(OPERATOR, delApprovalId);
    expect(decidedDel.status).toBe(200);
    expect(decidedDel.json.approval.status).toBe('approved');
    expect((await pool.query('SELECT 1 FROM phases WHERE id = $1', [phaseId])).rows).toHaveLength(0);

    const delAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'phase.delete' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [phaseId],
    )).rows[0];
    expect(delAudit?.metadata).toMatchObject({
      approvalId: delApprovalId,
      kind: 'change',
      targetType: 'phase.delete',
    });
  });

  it('D22-4: report.delete guards DELETE /reports/:id (X13), allows administrator to decide mode: soft, and restricts mode: hard to a root session only', async () => {
    const rRes = await call(AUTHOR, 'POST', '/reports', {
      title: `t2a-report-${tag()}`,
      summary: 'T2a report summary',
      content: 'Report body for T2a delete drill.',
      projectId: sharedProjectId,
    });
    expect(rRes.status).toBe(201);
    const reportId = String(rRes.json.report.id);

    // 1. Bearer refusal on DELETE /reports/:id (soft) and DELETE /reports/:id?hard=true (hard).
    const softRef = await call(authorBearer, 'DELETE', `/reports/${reportId}`);
    expect(softRef.status).toBe(403);
    expect(softRef.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'X13',
      file: {
        targetType: 'report.delete',
        targetId: reportId,
        change: { mode: 'soft' },
      },
    });

    const hardRef = await call(authorBearer, 'DELETE', `/reports/${reportId}?hard=true`);
    expect(hardRef.status).toBe(403);
    expect(hardRef.json).toMatchObject({
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'X13',
      file: {
        targetType: 'report.delete',
        targetId: reportId,
        change: { mode: 'hard' },
      },
    });

    // 2. File and decide soft delete via OPERATOR (non-root administrator).
    const filedSoft = await fileBearer(authorBearer, softRef.json.file);
    expect(filedSoft.status).toBe(202);
    const softApprovalId = String(filedSoft.json.approval.id);

    const decidedSoft = await decide(OPERATOR, softApprovalId);
    expect(decidedSoft.status).toBe(200);
    expect((await pool.query('SELECT deleted_at FROM reports WHERE id = $1', [reportId])).rows[0].deleted_at).not.toBeNull();

    const softAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'report.soft_delete' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [reportId],
    )).rows[0];
    expect(softAudit?.metadata).toMatchObject({
      approvalId: softApprovalId,
      kind: 'change',
      targetType: 'report.delete',
    });

    // 3. File hard delete, verify OPERATOR (non-root administrator) is refused 403 APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR, and ROOT decides it.
    const filedHard = await fileBearer(authorBearer, hardRef.json.file);
    expect(filedHard.status).toBe(202);
    const hardApprovalId = String(filedHard.json.approval.id);

    const opTryHard = await decide(OPERATOR, hardApprovalId);
    expect({ status: opTryHard.status, code: opTryHard.json?.code }).toEqual({
      status: 403,
      code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR',
    });

    const rootDecideHard = await decide(ROOT, hardApprovalId);
    expect(rootDecideHard.status).toBe(200);
    expect((await pool.query('SELECT 1 FROM reports WHERE id = $1', [reportId])).rows).toHaveLength(0);

    const hardAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'report.hard_delete' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [reportId],
    )).rows[0];
    expect(hardAudit?.metadata).toMatchObject({
      approvalId: hardApprovalId,
      kind: 'change',
      targetType: 'report.delete',
    });
  });

  it('D22-5: task.owner_completion guards subtask owner completion (T12), refuses non-owner filers, refuses a decider without account control (RF-1), and completes subtask and whole task for the controlling Account', async () => {
    const tRes = await call(AUTHOR, 'POST', '/tasks', {
      title: `t2a-owner-comp-${tag()}`,
      project: sharedProjectName,
      status: 'in-progress',
      subtasks: [{ text: 'First subtask' }, { text: 'Second subtask' }],
    });
    expect(tRes.status).toBe(201);
    const taskId = String(tRes.json.task.id);
    const subRows = tRes.json.task.subtasks;
    const sub1Id = String(subRows[0].id);
    const sub2Id = String(subRows[1].id);
    await pool.query("UPDATE subtasks SET status = 'review' WHERE task_id = $1", [taskId]);

    // 1. Bearer without owner_control_account_id is refused on PATCH /tasks/:id/subtasks/by-id/:subtaskId/status (T12).
    const subRef = await call(authorBearer, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${sub1Id}/status`, {
      status: 'completed',
      completionMode: 'owner',
      reviewNote: 'owner disposition note',
    });
    expect(subRef.status).toBe(403);
    expect(subRef.json).toMatchObject({
      code: 'ACCOUNT_CONTROL_REQUIRED',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T12',
      file: {
        targetType: 'task.owner_completion',
        targetId: taskId,
        change: {
          subtaskId: sub1Id,
          status: 'completed',
          reviewNote: 'owner disposition note',
        },
      },
    });

    // 2. Non-account-owner's connector (reviewerBearer) is refused 403 REQUEST_STANDING_NONE when filing task.owner_completion.
    const nonOwnerFile = await fileBearer(reviewerBearer, subRef.json.file);
    expect({ status: nonOwnerFile.status, code: nonOwnerFile.json?.code }).toEqual({
      status: 403,
      code: 'REQUEST_STANDING_NONE',
    });

    // 3. Account owner's connector (authorBearer) files subtask owner completion. RF-1 (section 8.3): the
    //    direct door admits only actual account control of the Task, so OPERATOR (an administrator with
    //    write on the Task but no account control) is refused the direct door AND the approval.
    const filedSub = await fileBearer(authorBearer, subRef.json.file);
    expect(filedSub.status).toBe(202);
    const subApprovalId = String(filedSub.json.approval.id);

    const operatorDirectSub = await call(OPERATOR, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${sub1Id}/status`, {
      status: 'completed',
      completionMode: 'owner',
      reviewNote: 'operator direct',
    });
    expect([operatorDirectSub.status, operatorDirectSub.json?.code]).toEqual([403, 'ACCOUNT_CONTROL_REQUIRED']);
    const operatorSub = await decide(OPERATOR, subApprovalId);
    expect([operatorSub.status, operatorSub.json?.code]).toEqual([403, 'ACCOUNT_CONTROL_REQUIRED']);
    expect((await pool.query('SELECT status FROM subtasks WHERE id = $1', [sub1Id])).rows[0].status).toBe('review');
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [subApprovalId])).rows[0].status).toBe('pending');
    // An administrator may still DENY it (a denial applies nothing), which frees the Task for the next filing.
    expect((await decide(OPERATOR, subApprovalId, 'deny')).status).toBe(200);

    // 4. Whole-Task completion: the direct door admits account control or the independent Verifier in
    //    review; OPERATOR holds neither, so the direct PATCH and the approval are both refused.
    await pool.query("UPDATE subtasks SET status = 'completed' WHERE id = $1", [sub2Id]);
    const filedTaskComp = await fileBearer(authorBearer, {
      targetType: 'task.owner_completion',
      targetId: taskId,
      change: {
        status: 'completed',
        reviewNote: 'whole task owner completion',
      },
    });
    expect(filedTaskComp.status).toBe(202);
    const taskCompApprovalId = String(filedTaskComp.json.approval.id);
    const operatorDirectTask = await call(OPERATOR, 'PATCH', `/tasks/${taskId}`, { status: 'completed' });
    expect([operatorDirectTask.status, operatorDirectTask.json?.code]).toEqual([403, 'TASK_COMPLETION_FORBIDDEN']);
    const operatorTask = await decide(OPERATOR, taskCompApprovalId);
    expect([operatorTask.status, operatorTask.json?.code]).toEqual([403, 'TASK_COMPLETION_FORBIDDEN']);
    expect((await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0].status).toBe('in-progress');

    // 5. The controlling Account decides: an administrator Account owns its own Project and Task, files
    //    through its own Connector, and decides on its own stored session (its self-decision is lifted).
    //    The approval runs the direct act's account-control test on it, and the audit names THAT Account.
    const OWNER_ADMIN = await person('owner-admin', 'admin');
    const ownerProjectName = `t2a-owner-proj-${tag()}`;
    expect((await call(OWNER_ADMIN, 'POST', '/projects', { name: ownerProjectName })).status).toBe(201);
    const ownerBearer = await connectorOf('owner-admin', OWNER_ADMIN.accountId, ['tasks:read', 'tasks:write', 'projects:read'], false);
    const ownTask = await call(OWNER_ADMIN, 'POST', '/tasks', {
      title: `t2a-owner-comp-own-${tag()}`,
      project: ownerProjectName,
      status: 'in-progress',
      subtasks: [{ text: 'Own first subtask' }, { text: 'Own second subtask' }],
    });
    expect(ownTask.status).toBe(201);
    const ownTaskId = String(ownTask.json.task.id);
    const ownSub1 = String(ownTask.json.task.subtasks[0].id);
    await pool.query("UPDATE subtasks SET status = 'review' WHERE task_id = $1", [ownTaskId]);

    const ownSubFiled = await fileBearer(ownerBearer, {
      targetType: 'task.owner_completion',
      targetId: ownTaskId,
      change: { subtaskId: ownSub1, status: 'completed', reviewNote: 'owner disposition note' },
    });
    expect(ownSubFiled.status).toBe(202);
    const ownSubApprovalId = String(ownSubFiled.json.approval.id);
    const decidedSub = await decide(OWNER_ADMIN, ownSubApprovalId);
    expect(decidedSub.status).toBe(200);
    const sub1After = (await pool.query('SELECT status, note FROM subtasks WHERE id = $1', [ownSub1])).rows[0];
    expect(sub1After).toEqual({ status: 'completed', note: 'owner disposition note' });

    const subAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.account_disposition' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [ownTaskId],
    )).rows[0];
    expect(subAudit?.metadata).toMatchObject({
      approvalId: ownSubApprovalId,
      kind: 'change',
      targetType: 'task.owner_completion',
      subtaskId: ownSub1,
      accountPrincipalId: OWNER_ADMIN.accountId,
    });

    const ownTaskFiled = await fileBearer(ownerBearer, {
      targetType: 'task.owner_completion',
      targetId: ownTaskId,
      change: { status: 'completed', reviewNote: 'whole task owner completion' },
    });
    expect(ownTaskFiled.status).toBe(202);
    const ownTaskApprovalId = String(ownTaskFiled.json.approval.id);
    const decidedTaskComp = await decide(OWNER_ADMIN, ownTaskApprovalId);
    expect(decidedTaskComp.status).toBe(200);
    expect(decidedTaskComp.json.approval.status).toBe('approved');
    expect((await pool.query('SELECT status FROM tasks WHERE id = $1', [ownTaskId])).rows[0].status).toBe('completed');
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [ownTaskApprovalId])).rows[0].status).toBe('approved');
    const taskAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.account_disposition' AND resource_id = $1 AND outcome = 'success'
          AND metadata->>'approvalId' = $2 ORDER BY occurred_at DESC LIMIT 1`,
      [ownTaskId, ownTaskApprovalId],
    )).rows[0];
    expect(taskAudit?.metadata).toMatchObject({ accountPrincipalId: OWNER_ADMIN.accountId, basis: 'account-owner-control', subtaskId: null });
  });

  it('D22-6: task.roles (verificationNone extension, T6/T13) and knowledge.shared_writer (remove extension, KS2) work end-to-end', async () => {
    // Part A: task.roles verificationNone extension (T6 / T13)
    const tRes = await call(AUTHOR, 'POST', '/tasks', {
      title: `t2a-vnone-${tag()}`,
      project: sharedProjectName,
      status: 'todo',
    });
    expect(tRes.status).toBe(201);
    const taskId = String(tRes.json.task.id);

    const agent = await agentOf('vnone-ag', authorBearer, taskId, ['tasks:read', 'tasks:write', 'services:invoke']);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [taskId, agent.principalId]);

    // Agent is refused on PATCH /tasks/:id/roles {verificationNone: true} with T6 -> file: { targetType: 'task.roles' }.
    const t6Ref = await call(agent, 'PATCH', `/tasks/${taskId}/roles`, { verificationNone: true });
    expect(t6Ref.status).toBe(403);
    expect(t6Ref.json).toMatchObject({
      code: 'VERIFICATION_NONE_AGENT',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T6',
      file: {
        targetType: 'task.roles',
        targetId: taskId,
        change: { verificationNone: true },
      },
    });

    // File and decide verificationNone: true.
    const filedSetNone = await fileBearer(authorBearer, t6Ref.json.file);
    expect(filedSetNone.status).toBe(202);
    const setNoneId = String(filedSetNone.json.approval.id);
    const decidedSetNone = await decide(OPERATOR, setNoneId);
    expect(decidedSetNone.status).toBe(200);
    expect((await pool.query('SELECT verification_none FROM tasks WHERE id = $1', [taskId])).rows[0].verification_none).toBe(true);

    const setNoneAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.verification_none.set' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [taskId],
    )).rows[0];
    expect(setNoneAudit?.metadata).toMatchObject({
      approvalId: setNoneId,
      kind: 'change',
      targetType: 'task.roles',
    });

    // File and decide verificationNone: false (clear).
    const filedClearNone = await fileBearer(authorBearer, {
      targetType: 'task.roles',
      targetId: taskId,
      change: { verificationNone: false },
    });
    expect(filedClearNone.status).toBe(202);
    const clearNoneId = String(filedClearNone.json.approval.id);
    const decidedClearNone = await decide(OPERATOR, clearNoneId);
    expect(decidedClearNone.status).toBe(200);
    const afterClear = (await pool.query('SELECT verification_none, verification_none_cleared_at FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(afterClear.verification_none).toBe(false);
    expect(afterClear.verification_none_cleared_at).not.toBeNull();

    const clearNoneAudit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.verification_none.clear' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [taskId],
    )).rows[0];
    expect(clearNoneAudit?.metadata).toMatchObject({
      approvalId: clearNoneId,
      kind: 'change',
      targetType: 'task.roles',
    });

    // Re-filing verificationNone: true after clear is refused 409 VERIFICATION_NONE_CLEARED.
    const reSetRef = await fileBearer(authorBearer, {
      targetType: 'task.roles',
      targetId: taskId,
      change: { verificationNone: true },
    });
    expect({ status: reSetRef.status, code: reSetRef.json?.code }).toEqual({
      status: 409,
      code: 'VERIFICATION_NONE_CLEARED',
    });

    // Part B: knowledge.shared_writer remove extension (KS2)
    const kRes = await pool.query(
      `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint,
         knowledge_write_endpoint, knowledge_claims_mode, knowledge_subject_mode, knowledge_core_credential_ref)
       VALUES ($1, $2, 'ks2 source', 'service', 'published', 'direct', 'https://ks2.invalid/search',
         'https://ks2.invalid/write', 'asserted', 'direct', 't2a/core')
       RETURNING id`,
      [`t2a-ks-${tag()}`, 'T2a Shared Writer Source'],
    );
    const sourceId = String(kRes.rows[0].id);
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, '{"knowledgeSource":{"protocol_version":2,"compartment_mode":"dynamic-opaque","contentKinds":["docs"],"categories":["t2a:doc"],"compartments":[]}}'::jsonb, $2)`,
      [sourceId, 'e'.repeat(64)],
    );
    await pool.query('UPDATE services SET current_descriptor_version = 1 WHERE id = $1', [sourceId]);

    await grantService.create(
      { granteeId: OPERATOR.accountId, resourceType: 'service', resourceId: sourceId, verb: 'read' },
      SYSTEM_ACTOR,
    );
    await grantService.create(
      { granteeId: AUTHOR.accountId, resourceType: 'service', resourceId: sourceId, verb: 'read' },
      SYSTEM_ACTOR,
    );

    // Seed AUTHOR onto knowledge_shared_writers.
    await pool.query(
      `INSERT INTO knowledge_shared_writers (source_id, scope, account_id, added_by, reason)
       VALUES ($1, 'organisation', $2, $3, 'Seeded for KS2 remove drill')`,
      [sourceId, AUTHOR.accountId, ROOT.accountId],
    );

    // Bearer refusal on POST /knowledge-shared-writers/remove (KS2).
    const ks2Ref = await call(operatorBearer, 'POST', '/knowledge-shared-writers/remove', {
      source: sourceId,
      accountId: AUTHOR.accountId,
      reason: 'Remove writer in T2a drill',
    });
    expect(ks2Ref.status).toBe(403);
    expect(ks2Ref.json).toMatchObject({
      code: 'SHARED_WRITER_REQUIRES_SESSION',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'KS2',
      file: {
        targetType: 'knowledge.shared_writer',
        targetId: `${sourceId}:organisation`,
        change: {
          action: 'remove',
          sourceId,
          accountId: AUTHOR.accountId,
        },
      },
    });

    // Ordinary user bearer cannot file remove (403 REQUEST_STANDING_NONE).
    const userRemoveTry = await fileBearer(authorBearer, ks2Ref.json.file);
    expect({ status: userRemoveTry.status, code: userRemoveTry.json?.code }).toEqual({
      status: 403,
      code: 'REQUEST_STANDING_NONE',
    });

    // Administrator's bearer (operatorBearer) files remove, and ROOT decides with step-up.
    const filedKs2 = await fileBearer(operatorBearer, ks2Ref.json.file);
    expect(filedKs2.status).toBe(202);
    const ks2ApprovalId = String(filedKs2.json.approval.id);

    const decidedKs2 = await decide(ROOT, ks2ApprovalId);
    expect(decidedKs2.status).toBe(200);
    expect(
      (await pool.query('SELECT 1 FROM knowledge_shared_writers WHERE source_id = $1 AND account_id = $2', [sourceId, AUTHOR.accountId])).rows,
    ).toHaveLength(0);

    const ks2Audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'knowledge.shared_writer.remove' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [AUTHOR.accountId],
    )).rows[0];
    expect(ks2Audit?.metadata).toMatchObject({
      approvalId: ks2ApprovalId,
      source: sourceId,
      accountId: AUTHOR.accountId,
    });
  });
});
