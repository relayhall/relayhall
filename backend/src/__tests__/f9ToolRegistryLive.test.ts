/**
 * F9 Tool Registry Slice 1 Live Integration Suite (owner ruling E1053, ratified v1.5).
 * Fails closed without RELAYHALL_TEST_DB_URL — never skips.
 */
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for f9ToolRegistryLive; it never skips');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(database)
  || (!local && !ci)) {
  throw new Error(`Refusing non-disposable DB ${parsed.hostname}/${database}`);
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_PUBLIC_APP_URL: 'https://app.relayhall.test',
});

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { CHANGE_TARGET_TYPES } = require('../utils/changeTargets');
const { MCP_TOOLS } = require('../mcp/registry');
const { TaskManagerDB } = require('../services/TaskManagerDB');
const { feedEventService } = require('../services/FeedEventService');

jest.setTimeout(180_000);

const RUN = crypto.randomBytes(4).toString('hex');
const tag = () => `f9-${RUN}-${crypto.randomBytes(4).toString('hex')}`;
const APP_ORIGIN = 'https://app.relayhall.test';

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
}

let server: http.Server;
let origin: string;
let ROOT: Caller;
let ADMIN: Caller;
let ALICE_MGR: Caller;
let BOB: Caller;
let CAROL: Caller;
let PROJECT_ID: string;

async function reqJson(headers: Record<string, string>, method: string, p: string, body?: unknown) {
  const res = await fetch(`${origin}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function human(role: string, label: string): Promise<Caller> {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id`,
    [handle, role],
  )).rows[0].id);
  const sess = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}`, Origin: APP_ORIGIN } };
}

async function createConnector(
  owner: Caller,
  slugPrefix: string,
  units: Array<{ unitRef: string; kind: string; title: string }>,
  options: { visibilityTier?: 'unrestricted' | 'assigned-only' } = {},
) {
  const slug = `${slugPrefix}-${tag()}`;
  const reg = await reqJson(owner.headers, 'POST', '/services', {
    slug,
    name: `Connector ${slug}`,
    kind: 'connector',
    issueCredential: {
      scopes: ['services:invoke', 'tasks:read', 'tasks:write'],
      transport: 'any',
      label: 'conn',
    },
  });
  expect(reg.status).toBe(201);
  const serviceId = String(reg.json.service.id);
  const connectorToken = String(reg.json.onboarding.credential.secretOnce);
  const connectorPrincipalId = String((await pool.query('SELECT principal_id FROM services WHERE id = $1', [serviceId])).rows[0].principal_id);

  const desc = await reqJson(
    { ...owner.headers, 'If-Match': String(reg.json.service.revision) },
    'PUT',
    `/services/${serviceId}/descriptor`,
    { descriptor: { options: [], units } },
  );
  expect([200, 201]).toContain(desc.status);

  const pub = await reqJson(
    { ...owner.headers, 'If-Match': String(desc.json.service.revision) },
    'PATCH',
    `/services/${serviceId}`,
    { status: 'published' },
  );
  expect(pub.status).toBe(200);

  const targetTier = options.visibilityTier ?? 'unrestricted';
  await pool.query(`UPDATE services SET visibility_tier = $2 WHERE id = $1`, [serviceId, targetTier]);

  return { serviceId, slug, connectorToken, connectorPrincipalId };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', r); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT = await human('orchestrator', 'root');
  // Grant ROOT root scope via session? Wait: root role in principals vs admin! Wait — in sharedAuthorization, ADMIN role is admin, ROOT_SCOPE is root!
  // Let's also mint a root-scoped credential/grant helper or keep ROOT as admin + root bearer key for /grants!
  ADMIN = await human('admin', 'admin');
  ALICE_MGR = await human('user', 'alice');
  BOB = await human('user', 'bob');
  CAROL = await human('user', 'carol');

  PROJECT_ID = String((await pool.query(
    `INSERT INTO projects(name,visibility,owner_principal_id) VALUES($1,'shared',$2) RETURNING id`,
    [`F9Proj-${tag()}`, ADMIN.id],
  )).rows[0].id);
});

afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
});

describe('F9 Tool Registry Slice 1 Live PG16 Contract (E1053)', () => {
  it('verifies migration 207 schema constraints, triggers (active local Group / human owner), and off-MCP skill link writes', async () => {
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`,
    )).rows[0].def);
    const liveTargets = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
    expect(liveTargets).toEqual([...CHANGE_TARGET_TYPES]);
    // Card 9b761f09: 86 -> 87 for 'task.execution_settings' (v3.8 slice X5, migration 228). The toEqual above
    // derives the list from CHANGE_TARGET_TYPES; this count stays a fixed outside anchor, moved by name.
    expect(liveTargets).toContain('task.execution_settings');
    // F7-QUOTA S2 (card 5908f92c): 87 -> 88 for 'principal.quota' (migration 232), moved by name: the raw 87
    // stays the count without that one named target.
    expect(liveTargets).toContain('principal.quota');
    // Runner identity S1 (card 7ad3f3f0): 88 -> 89 for 'connector.invoker_disclosure' (migration 234), moved by name.
    expect(liveTargets).toContain('connector.invoker_disclosure');
    expect(liveTargets.filter((type) => type !== 'principal.quota' && type !== 'connector.invoker_disclosure')).toHaveLength(87);
    expect(liveTargets.filter((type) => type !== 'connector.invoker_disclosure')).toHaveLength(88);
    expect(liveTargets).toHaveLength(89);

    const standingDef = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_decider_standing_check' AND conrelid = 'approvals'::regclass`,
    )).rows[0].def);
    expect(standingDef).toContain('tool-manager');

    const grantTypeDef = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'grants_resource_type_check' AND conrelid = 'grants'::regclass`,
    )).rows[0].def);
    expect(grantTypeDef).toContain('tool');

    const feedTypeDef = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'feed_events_object_type_check' AND conrelid = 'feed_events'::regclass`,
    )).rows[0].def);
    expect(feedTypeDef).toContain('service');

    // E1053 / E537: MCP has read-only list & get only; zero link-write or governance MCP tools exist.
    const toolMcpNames = MCP_TOOLS.map((t: any) => t.name).filter((n: string) => n.startsWith('relayhall_tool_'));
    expect(toolMcpNames.sort()).toEqual(['relayhall_tool_get', 'relayhall_tool_list']);

    // Negative trigger checks on connector_tool_settings.owner_principal_id & tool_registry_settings.manager_group_principal_id
    const svc = await createConnector(ADMIN, 'trig', [{ unitRef: 'agent:probe', kind: 'agent', title: 'Probe' }]);
    const nonHumanSvcPrincipal = svc.connectorPrincipalId;
    await expect(pool.query(
      `UPDATE connector_tool_settings SET owner_principal_id = $1 WHERE service_id = $2`,
      [nonHumanSvcPrincipal, svc.serviceId],
    )).rejects.toMatchObject({ code: '23514' });

    const legacyId = String((await pool.query(
      `INSERT INTO principals(kind,handle,display_name,status,role,legacy_identity) VALUES('human',$1,$1,'active','user',TRUE) RETURNING id`,
      [`legacy-${tag()}`],
    )).rows[0].id);
    await expect(pool.query(
      `UPDATE connector_tool_settings SET owner_principal_id = $1 WHERE service_id = $2`,
      [legacyId, svc.serviceId],
    )).rejects.toMatchObject({ code: '23514' });

    // Disabled Group refused by relayhall_tool_manager_group_shape
    const disGrpRes = await reqJson(ADMIN.headers, 'POST', '/groups', { name: `DisGrp-${tag()}`, description: 'Disabled test group' });
    expect(disGrpRes.status).toBe(201);
    const disabledGrpId = String(disGrpRes.json.group.id);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [disabledGrpId]);
    await expect(pool.query(
      `UPDATE tool_registry_settings SET manager_group_principal_id = $1 WHERE id = TRUE`,
      [disabledGrpId],
    )).rejects.toMatchObject({ code: '23514' });

    // Trigger check for human owner rejected by tool_registry_settings_manager_group_shape
    await expect(pool.query(
      `UPDATE tool_registry_settings SET manager_group_principal_id = $1 WHERE id = TRUE`,
      [BOB.id],
    )).rejects.toMatchObject({ code: '23514' });

    // Replay-safety sanity: migration 207 can be re-executed cleanly in a rolled-back transaction (always executes ROLLBACK)
    const sql207 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '207_tool_registry.sql'), 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 207', async (replayClient: any) => {
      await replayClient.query('ALTER TABLE feed_events DISABLE TRIGGER trg_feed_events_no_update_delete');
      await setAsideRowsOnlyLaterMigrationsAdmit(replayClient, '207_tool_registry.sql');
      await replayClient.query('ALTER TABLE feed_events ENABLE TRIGGER trg_feed_events_no_update_delete');
      await replayClient.query(sql207);
    });
  });

  it('guarantees disabled AND no-row Connectors still claim & run Tasks uninterrupted while refusing unit dispatch (403 CONNECTOR_TOOL_DISABLED)', async () => {
    // 1. Disabled-by-default Connector (has row is_enabled = FALSE)
    const connDisabled = await createConnector(ADMIN, 'dis-claim', [
      { unitRef: 'workflow:triage', kind: 'workflow', title: 'Triage' },
    ]);
    const ctsDisabled = await pool.query('SELECT is_enabled, owner_principal_id FROM connector_tool_settings WHERE service_id = $1', [connDisabled.serviceId]);
    expect(ctsDisabled.rows[0]).toEqual({ is_enabled: false, owner_principal_id: ADMIN.id });

    // 2. Connector with NO connector_tool_settings row at all (simulates pre-existing or uninitialized row)
    const connNoRow = await createConnector(ADMIN, 'norow-claim', [
      { unitRef: 'flow:ingest', kind: 'flow', title: 'Ingest' },
    ]);
    await pool.query('DELETE FROM connector_tool_settings WHERE service_id = $1', [connNoRow.serviceId]);

    // Standard Tasks (without unitRef) assigned to disabled and no-row Connectors MUST be claimable via real POST /tasks/:id/claim & TaskManagerDB.claimTask
    const tDisabled = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Std-Disabled-${tag()}`,
      verificationNone: true,
      description: 'Plain connector claim while tool switch is OFF',
      projectId: PROJECT_ID,
      autoStart: true,
      executionProfile: { serviceId: connDisabled.serviceId, descriptorVersion: 1, options: {} },
    });
    expect(tDisabled.status).toBe(201);
    const epochDisabled = String((await pool.query('SELECT epoch FROM task_native_assignment_epochs WHERE task_id = $1', [tDisabled.json.task.id])).rows[0].epoch);
    const claimDisabled = await reqJson(
      { Authorization: `Bearer ${connDisabled.connectorToken}` },
      'POST',
      `/tasks/${tDisabled.json.task.id}/claim`,
      { expectedAssignmentEpoch: epochDisabled },
    );
    expect(claimDisabled.status).toBe(200);
    expect(claimDisabled.json.claim.outcome).toBe('claimed');

    const tNoRow = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Std-NoRow-${tag()}`,
      verificationNone: true,
      description: 'Plain connector claim when connector_tool_settings row is absent',
      projectId: PROJECT_ID,
      autoStart: true,
      executionProfile: { serviceId: connNoRow.serviceId, descriptorVersion: 1, options: {} },
    });
    expect(tNoRow.status).toBe(201);
    const epochNoRow = String((await pool.query('SELECT epoch FROM task_native_assignment_epochs WHERE task_id = $1', [tNoRow.json.task.id])).rows[0].epoch);
    const claimNoRow = await reqJson(
      { Authorization: `Bearer ${connNoRow.connectorToken}` },
      'POST',
      `/tasks/${tNoRow.json.task.id}/claim`,
      { expectedAssignmentEpoch: epochNoRow },
    );
    expect(claimNoRow.status).toBe(200);
    expect(claimNoRow.json.claim.outcome).toBe('claimed');

    // Direct TaskManagerDB.claimTask check on a third no-row Task
    const tNoRow2 = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Std-NoRow-DB-${tag()}`,
      verificationNone: true,
      description: 'Direct claimTask test',
      projectId: PROJECT_ID,
      autoStart: true,
      executionProfile: { serviceId: connNoRow.serviceId, descriptorVersion: 1, options: {} },
    });
    expect(tNoRow2.status).toBe(201);
    const tm = new TaskManagerDB();
    const dbOutcome = await tm.claimTask(String(tNoRow2.json.task.id), connNoRow.connectorPrincipalId);
    expect(dbOutcome).toBe('claimed');

    // Unit dispatch (executionProfile.unitRef) MUST refuse 403 CONNECTOR_TOOL_DISABLED for BOTH disabled and no-row Connectors
    const unitRefusedDisabled = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Unit-Disabled-${tag()}`,
      description: 'Unit dispatch must refuse',
      projectId: PROJECT_ID,
      executionProfile: { serviceId: connDisabled.serviceId, descriptorVersion: 1, unitRef: 'workflow:triage', options: {} },
    });
    expect(unitRefusedDisabled.status).toBe(403);
    expect(unitRefusedDisabled.json.code).toBe('CONNECTOR_TOOL_DISABLED');

    const unitRefusedNoRow = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Unit-NoRow-${tag()}`,
      description: 'Unit dispatch must refuse when row missing',
      projectId: PROJECT_ID,
      executionProfile: { serviceId: connNoRow.serviceId, descriptorVersion: 1, unitRef: 'flow:ingest', options: {} },
    });
    expect(unitRefusedNoRow.status).toBe(403);
    expect(unitRefusedNoRow.json.code).toBe('CONNECTOR_TOOL_DISABLED');

    // Also PATCH /tasks/:id setting unitRef refuses 403 CONNECTOR_TOOL_DISABLED
    const tBasic = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Patch-Unit-${tag()}`,
      description: 'Will try patch to disabled unit',
      projectId: PROJECT_ID,
    });
    expect(tBasic.status).toBe(201);
    const patchRefused = await reqJson(ADMIN.headers, 'PATCH', `/tasks/${tBasic.json.task.id}`, {
      executionProfile: { serviceId: connDisabled.serviceId, descriptorVersion: 1, unitRef: 'workflow:triage', options: {} },
    });
    expect(patchRefused.status).toBe(403);
    expect(patchRefused.json.code).toBe('CONNECTOR_TOOL_DISABLED');

    // Enabling connDisabled directly via step-up allows unitRef dispatch; unknown unitRef still refuses 422 UNIT_NOT_IN_DESCRIPTOR
    const suEnable = await stepUpService.mint(ADMIN.id, 'tool.connector.enable', connDisabled.serviceId, 'password');
    const enRes = await reqJson(ADMIN.headers, 'POST', `/tools/connectors/${connDisabled.serviceId}/enable`, {
      stepUpToken: suEnable.token,
    });
    expect(enRes.status).toBe(200);
    expect(enRes.json.connector.isEnabled).toBe(true);

    const badUnit = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Bad-Unit-${tag()}`,
      description: 'Invalid unitRef',
      projectId: PROJECT_ID,
      executionProfile: { serviceId: connDisabled.serviceId, descriptorVersion: 1, unitRef: 'workflow:missing', options: {} },
    });
    expect(badUnit.status).toBe(422);
    expect(badUnit.json.code).toBe('UNIT_NOT_IN_DESCRIPTOR');

    const okUnit = await reqJson(ADMIN.headers, 'POST', '/tasks', {
      title: `Ok-Unit-${tag()}`,
      description: 'Enabled unit dispatch succeeds',
      projectId: PROJECT_ID,
      executionProfile: { serviceId: connDisabled.serviceId, descriptorVersion: 1, unitRef: 'workflow:triage', options: {} },
    });
    expect(okUnit.status).toBe(201);
    expect(okUnit.json.task.executionProfile.unitRef).toBe('workflow:triage');

    // Negative authority check: CAROL lacks tool:use & service:invoke -> refused
    const carolDenied = await reqJson(CAROL.headers, 'POST', '/tasks', {
      title: `Carol-Denied-${tag()}`,
      description: 'Unauthorized unit dispatch',
      projectId: PROJECT_ID,
      executionProfile: { serviceId: connDisabled.serviceId, descriptorVersion: 1, unitRef: 'workflow:triage', options: {} },
    });
    expect(carolDenied.status).toBe(403);
  });

  it('enforces Tool visibility intersection & assigned-only concealment across /tools, grants, AccessExplorer, Group deletion & Approvals Hub', async () => {
    const connAssignedOnly = await createConnector(
      ADMIN,
      'priv-harness',
      [{ unitRef: 'agent:secret', kind: 'agent', title: 'Secret Agent' }],
      { visibilityTier: 'assigned-only' },
    );
    const connShared = await createConnector(
      ADMIN,
      'shared-harness',
      [{ unitRef: 'workflow:analyze', kind: 'workflow', title: 'Analyze' }],
      { visibilityTier: 'unrestricted' },
    );

    const grantHeaders = ROOT.headers;

    const gToolWildcard = await reqJson(grantHeaders, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: BOB.id,
      resourceType: 'tool',
      resourceId: null,
      verb: 'read',
    });
    expect(gToolWildcard.status).toBe(201);

    const gSvcWildcard = await reqJson(grantHeaders, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: BOB.id,
      resourceType: 'service',
      resourceId: null,
      verb: 'read',
    });
    expect(gSvcWildcard.status).toBe(201);

    // Concealment invariant: assigned-only Connector MUST NOT leak via wildcard tool:read + service:read!
    const bobPrivGet = await reqJson(BOB.headers, 'GET', `/tools/${connAssignedOnly.serviceId}`);
    expect(bobPrivGet.status).toBe(404);
    const bobList = await reqJson(BOB.headers, 'GET', '/tools?origin=connector_unit');
    expect(bobList.status).toBe(200);
    const bobIds = (bobList.json.connectors as any[]).map((c) => c.serviceId);
    expect(bobIds).toContain(connShared.serviceId);
    expect(bobIds).not.toContain(connAssignedOnly.serviceId);

    // CAROL without grants sees no connector units, only builtin operations
    const carolList = await reqJson(CAROL.headers, 'GET', '/tools');
    expect(carolList.status).toBe(200);
    expect((carolList.json.connectors as any[])).toHaveLength(0);
    expect((carolList.json.builtins as any[]).length).toBeGreaterThan(10);

    // Setup Tool Managers Group with ALICE_MGR as an active member
    const tmGrpRes = await reqJson(ADMIN.headers, 'POST', '/groups', {
      name: `Tool Managers ${tag()}`,
      description: 'Active local Tool Managers Group',
    });
    expect(tmGrpRes.status).toBe(201);
    const tmGrpId = String(tmGrpRes.json.group.id);
    const addAlice = await reqJson(ADMIN.headers, 'POST', `/groups/${tmGrpId}/members`, { accountPrincipalId: ALICE_MGR.id });
    expect([200, 201]).toContain(addAlice.status);

    // Bearer refused 403 BEARER_ACT_REQUIRES_SESSION on governance routes (TL1..TL4)
    const connBearer = { Authorization: `Bearer ${connShared.connectorToken}` };
    const bearerSetGrp = await reqJson(connBearer, 'PUT', '/tools/settings/manager-group', { managerGroupPrincipalId: tmGrpId });
    expect(bearerSetGrp.status).toBe(403);
    expect(bearerSetGrp.json.code).toBe('BEARER_ACT_REQUIRES_SESSION');
    const bearerEnable = await reqJson(connBearer, 'POST', `/tools/connectors/${connShared.serviceId}/enable`, {});
    expect(bearerEnable.status).toBe(403);
    expect(bearerEnable.json.code).toBe('BEARER_ACT_REQUIRES_SESSION');
    const bearerOwner = await reqJson(connBearer, 'PUT', `/tools/connectors/${connShared.serviceId}/owner`, { ownerPrincipalId: BOB.id });
    expect(bearerOwner.status).toBe(403);
    expect(bearerOwner.json.code).toBe('BEARER_ACT_REQUIRES_SESSION');

    // Non-admin cannot configure manager group directly
    const bobSetGrp = await reqJson(BOB.headers, 'PUT', '/tools/settings/manager-group', { managerGroupPrincipalId: tmGrpId });
    expect(bobSetGrp.status).toBe(403);

    // Admin sets Tool Managers Group with step-up
    const suMgr = await stepUpService.mint(ADMIN.id, 'tool.manager_group.set', 'tool-registry-settings', 'password');
    const adminSetGrp = await reqJson(ADMIN.headers, 'PUT', '/tools/settings/manager-group', {
      managerGroupPrincipalId: tmGrpId,
      stepUpToken: suMgr.token,
    });
    expect(adminSetGrp.status).toBe(200);
    expect(adminSetGrp.json.settings.managerGroupPrincipalId).toBe(tmGrpId);

    // GroupService.remove refuses deleting configured Tool Managers Group (even when empty)
    await reqJson(ADMIN.headers, 'DELETE', `/groups/${tmGrpId}/members/${ALICE_MGR.id}`);
    const delTmGrp = await reqJson(ADMIN.headers, 'DELETE', `/groups/${tmGrpId}`);
    expect(delTmGrp.status).toBe(409);
    expect(delTmGrp.json.code).toBe('GROUP_IS_TOOL_MANAGER_GROUP');
    await reqJson(ADMIN.headers, 'POST', `/groups/${tmGrpId}/members`, { accountPrincipalId: ALICE_MGR.id });

    // Ordinary user session BOB files tool.connector.enable approval request -> ALICE_MGR (non-admin Tool Managers Group member!) sees & approves it!
    const fileEnable = await reqJson(BOB.headers, 'POST', '/approvals/requests', {
      kind: 'change',
      targetType: 'tool.connector.enable',
      targetId: connShared.serviceId,
      reason: 'Need workflow:analyze enabled for triage',
      change: { reason: 'Allow unit dispatch' },
    });
    expect(fileEnable.status).toBe(202);
    const enableApprovalId = String(fileEnable.json.approval.id);

    // CAROL (not in Tool Managers Group) cannot see it (404) or decide it (403)
    const carolGetAppr = await reqJson(CAROL.headers, 'GET', `/approvals/${enableApprovalId}`);
    expect(carolGetAppr.status).toBe(404);
    const suCarol = await stepUpService.mint(CAROL.id, 'approval.decide', enableApprovalId, 'password');
    const carolApprove = await reqJson(CAROL.headers, 'POST', `/approvals/${enableApprovalId}/approve`, { stepUpToken: suCarol.token });
    expect([403, 404]).toContain(carolApprove.status);

    // ALICE_MGR sees it in /approvals (ApprovalService self-scope) AND approves it with step-up ('tool-manager' standing)
    const aliceListAppr = await reqJson(ALICE_MGR.headers, 'GET', '/approvals');
    expect(aliceListAppr.status).toBe(200);
    expect((aliceListAppr.json.approvals as any[]).map((a) => a.id)).toContain(enableApprovalId);

    const suAlice = await stepUpService.mint(ALICE_MGR.id, 'approval.decide', enableApprovalId, 'password');
    const aliceApprove = await reqJson(ALICE_MGR.headers, 'POST', `/approvals/${enableApprovalId}/approve`, {
      stepUpToken: suAlice.token,
    });
    expect(aliceApprove.status).toBe(200);
    expect(aliceApprove.json.approval.status).toBe('approved');
    const enableApprRow = (await pool.query('SELECT status, decider_standing FROM approvals WHERE id = $1', [enableApprovalId])).rows[0];
    expect(enableApprRow).toEqual({ status: 'approved', decider_standing: 'tool-manager' });

    // Connector is now enabled!
    const sharedTool = await reqJson(BOB.headers, 'GET', `/tools/${connShared.serviceId}`);
    expect(sharedTool.status).toBe(200);
    expect(sharedTool.json.connector.isEnabled).toBe(true);

    // Owner Group setup & tool.connector.owner approval round-trip (ALICE_MGR cannot decide owner change; ADMIN can)
    const ownerGrpRes = await reqJson(ADMIN.headers, 'POST', '/groups', {
      name: `Tool Owners ${tag()}`,
      description: 'Group owner of connector tool',
    });
    expect(ownerGrpRes.status).toBe(201);
    const ownerGrpId = String(ownerGrpRes.json.group.id);
    await reqJson(ADMIN.headers, 'POST', `/groups/${ownerGrpId}/members`, { accountPrincipalId: CAROL.id });

    // Non-admin cannot file tool.connector.owner
    const bobFileOwner = await reqJson(BOB.headers, 'POST', '/approvals/requests', {
      kind: 'change',
      targetType: 'tool.connector.owner',
      targetId: connShared.serviceId,
      reason: 'Unauthorized owner change',
      change: { ownerPrincipalId: ownerGrpId },
    });
    expect(bobFileOwner.status).toBe(403);

    // Admin files tool.connector.owner -> ALICE_MGR cannot approve -> ADMIN approves
    const adminFileOwner = await reqJson(ADMIN.headers, 'POST', '/approvals/requests', {
      kind: 'change',
      targetType: 'tool.connector.owner',
      targetId: connShared.serviceId,
      reason: 'Transfer connector tool ownership to Team Group',
      change: { ownerPrincipalId: ownerGrpId },
    });
    expect(adminFileOwner.status).toBe(202);
    const ownerApprovalId = String(adminFileOwner.json.approval.id);

    const suAliceOwner = await stepUpService.mint(ALICE_MGR.id, 'approval.decide', ownerApprovalId, 'password');
    const aliceOwnerDeny = await reqJson(ALICE_MGR.headers, 'POST', `/approvals/${ownerApprovalId}/approve`, {
      stepUpToken: suAliceOwner.token,
    });
    expect([403, 404]).toContain(aliceOwnerDeny.status);

    const suAdminOwner = await stepUpService.mint(ADMIN.id, 'approval.decide', ownerApprovalId, 'password');
    const adminOwnerApprove = await reqJson(ADMIN.headers, 'POST', `/approvals/${ownerApprovalId}/approve`, {
      stepUpToken: suAdminOwner.token,
    });
    expect(adminOwnerApprove.status).toBe(200);
    const ownerApprRow = (await pool.query('SELECT status, decider_standing FROM approvals WHERE id = $1', [ownerApprovalId])).rows[0];
    expect(ownerApprRow.status).toBe('approved');
    expect(['administrator', 'root']).toContain(ownerApprRow.decider_standing);

    // GroupService.remove refuses deleting ownerGrpId with GROUP_OWNS_OBJECTS (even when empty)
    await reqJson(ADMIN.headers, 'DELETE', `/groups/${ownerGrpId}/members/${CAROL.id}`);
    const delOwnerGrp = await reqJson(ADMIN.headers, 'DELETE', `/groups/${ownerGrpId}`);
    expect(delOwnerGrp.status).toBe(409);
    expect(delOwnerGrp.json.code).toBe('GROUP_OWNS_OBJECTS');

    // Grant exact tool grant to ownerGrpId & check AccessExplorer + GrantListService 'tool' resolution
    const grpToolGrant = await reqJson(grantHeaders, 'POST', '/grants', {
      granteeType: 'group',
      granteeId: ownerGrpId,
      resourceType: 'tool',
      resourceId: connShared.serviceId,
      verb: 'use',
    });
    expect(grpToolGrant.status).toBe(201);

    const grantsList = await reqJson(grantHeaders, 'GET', '/grants?resourceType=tool');
    expect(grantsList.status).toBe(200);
    expect((grantsList.json.grants as any[]).some((g) => g.resourceType === 'tool' && g.resourceId === connShared.serviceId)).toBe(true);

    const expObj = await reqJson(ADMIN.headers, 'GET', `/access-explorer/objects/tool/${connShared.serviceId}`);
    expect(expObj.status).toBe(200);
    expect(expObj.json.explorer.object.id).toBe(connShared.serviceId);

    const expGrp = await reqJson(ADMIN.headers, 'GET', `/access-explorer/groups/${ownerGrpId}`);
    expect(expGrp.status).toBe(200);
  });

  it('supports skill-to-tool links (builtins without services:write; connectors with Skill write + Service read) & guards FeedEventService service events', async () => {
    const conn = await createConnector(
      ADMIN,
      'skill-link',
      [{ unitRef: 'workflow:deploy', kind: 'workflow', title: 'Deploy' }],
      { visibilityTier: 'assigned-only' },
    );
    const DAVE = await human('user', 'dave');
    const daveSkillId = String((await pool.query(
      `INSERT INTO skills(name, is_global, owner_principal_id) VALUES($1, FALSE, $2) RETURNING id`,
      [`dave-skill-${tag()}`, DAVE.id],
    )).rows[0].id);

    // DAVE owns daveSkillId and has NO services:write -> CAN link/unlink builtin tool!
    const linkBuiltin = await reqJson(DAVE.headers, 'POST', `/tools/builtins/relayhall_task_list/skills/${daveSkillId}`, {
      relationNote: 'Use task list for triage',
    });
    expect(linkBuiltin.status).toBe(201);
    expect(linkBuiltin.json.link.builtinName).toBe('relayhall_task_list');

    // Connector unit link requires BOTH Skill write AND Service read!
    // Without Service read, DAVE gets 404
    const linkUnitDenied = await reqJson(DAVE.headers, 'POST', `/tools/connectors/${conn.serviceId}/units/workflow:deploy/skills/${daveSkillId}`, {});
    expect(linkUnitDenied.status).toBe(404);

    // With Service read grant, DAVE links & unlinks cleanly (still without services:write)
    const gSvc = await reqJson(ROOT.headers, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: DAVE.id,
      resourceType: 'service',
      resourceId: conn.serviceId,
      verb: 'read',
    });
    expect(gSvc.status).toBe(201);

    const linkUnitOk = await reqJson(DAVE.headers, 'POST', `/tools/connectors/${conn.serviceId}/units/workflow:deploy/skills/${daveSkillId}`, {
      relationNote: 'Deploy unit',
    });
    expect(linkUnitOk.status).toBe(201);

    const delUnit = await reqJson(DAVE.headers, 'DELETE', `/tools/connectors/${conn.serviceId}/units/workflow:deploy/skills/${daveSkillId}`);
    expect(delUnit.status).toBe(200);
    const delBuiltin = await reqJson(DAVE.headers, 'DELETE', `/tools/builtins/relayhall_task_list/skills/${daveSkillId}`);
    expect(delBuiltin.status).toBe(200);

    // FeedEventService 'service' privacy guard (F9-B3): emitted ONLY to owner_principal_id, NEVER leaked to admin or other users!
    const beforeCursor = String((await pool.query('SELECT COALESCE(MAX(cursor), 0) AS c FROM feed_events')).rows[0].c);
    await feedEventService.emit(pool, {
      name: 'service.units_sync_requested',
      objectType: 'service',
      objectId: conn.serviceId,
      projectId: null,
      ownerPrincipalId: BOB.id,
      actorPrincipalId: ADMIN.id,
      actorHandle: ADMIN.handle,
      payload: { serviceId: conn.serviceId },
    });

    const bobFeed = await feedEventService.listSince({
      principalId: BOB.id,
      handle: BOB.handle,
      role: 'user',
      scopes: ['events:read'],
      authenticated: true,
    }, beforeCursor, 100);
    expect(bobFeed.events.some((e: any) => e.name === 'service.units_sync_requested' && e.objectId === conn.serviceId)).toBe(true);

    const adminFeed = await feedEventService.listSince({
      principalId: ADMIN.id,
      handle: ADMIN.handle,
      role: 'admin',
      scopes: ['events:read', 'projects:read', 'tasks:read', 'services:read'],
      authenticated: true,
    }, beforeCursor, 100);
    expect(adminFeed.events.some((e: any) => e.name === 'service.units_sync_requested' && e.objectId === conn.serviceId)).toBe(false);

    const carolFeed = await feedEventService.listSince({
      principalId: CAROL.id,
      handle: CAROL.handle,
      role: 'user',
      scopes: ['events:read'],
      authenticated: true,
    }, beforeCursor, 100);
    expect(carolFeed.events.some((e: any) => e.name === 'service.units_sync_requested' && e.objectId === conn.serviceId)).toBe(false);
  });
});
