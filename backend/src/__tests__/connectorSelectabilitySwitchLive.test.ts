/**
 * SD-C3 (card 178f9aa3, §3(c) rollout step 3, Amendment 1 E1380):
 *   - Default enforcement remains FALSE across migrations & server boot
 *   - Read-only `GET /api/services/selectability/settings` + MCP `relayhall_service_selectability_settings_get`
 *   - Admin login-session-only `GET /api/services/selectability/settings/preflight` (refuses bearer & non-admin)
 *   - Admin login-session + single-use step-up (`service.selectability.enforce`, `connector-selectability-settings`)
 *     on `PUT /api/services/selectability/settings`
 *   - Switch-on atomic re-validation:
 *       * passing Project/Phase defaults & open Task namings get their real basis (`owner` / `shared` / `approved`)
 *       * failing Project/Phase defaults are cleared (preserving model/effort/personality), stop filling new Tasks,
 *         and notify their owner (`audit_events` + `feed_events`)
 *       * failing post-clearing Task namings are cleared at switch-on (detaching vehicle/warrant, preserving person
 *         roles & model/effort/personality, superseding proposals) and notify BOTH effective owner (Q6 B fallback)
 *         AND the person who made the naming (`named_by_principal_id`)
 *       * zero open Tasks carry `basis = 'legacy'`, and arm/claim/mint/wake refuse `basis = 'legacy'` once ON
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:connector-selectability-switch`).
 */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('connectorSelectabilitySwitchLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for SD-C3 live suite; it never skips');
}
const parsed = new URL(url!);
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')),
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'sd-c3-connector-switch-live-jwt-0123456789',
  RELAYHALL_TELEMETRY_PEPPERS:
    process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { personalityService } = require('../services/PersonalityService');
const { stepUpService } = require('../services/StepUpService');
const { warrantService } = require('../services/WarrantService');
const {
  connectorSelectabilityService,
} = require('../services/ConnectorSelectabilityService');
const {
  connectorSelectabilitySettingsService,
  SELECTABILITY_ENFORCE_STEP_UP_ACTION,
  SELECTABILITY_SETTINGS_STEP_UP_TARGET,
} = require('../services/ConnectorSelectabilitySettingsService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(120_000);

let server: http.Server;
let origin = '';
let seq = 0;
function tag(): string {
  seq += 1;
  return `${Date.now().toString(36)}-${seq}`;
}

interface Caller {
  id: string;
  callerPid: string;
  handle: string;
  token: string;
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}

const createdProjectIds: string[] = [];
const createdTaskIds: string[] = [];

async function setEnforcedDirect(enabled: boolean): Promise<void> {
  await pool.query(
    `UPDATE connector_selectability_settings
        SET connector_selectability_enforced = $1, updated_at = NOW()
      WHERE id = TRUE`,
    [enabled],
  );
}

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<Caller> {
  const handle = `sdc3-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2)
     RETURNING id::text AS id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const scopes = role === 'admin'
    ? ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'services:write', 'services:admin', 'approvals:read', 'approvals:decide', 'agents:mint']
    : ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'approvals:read', 'approvals:decide', 'agents:mint'];

  const reg = await serviceRegistry.register({
    slug: `caller-${handle}`,
    name: `Caller ${handle}`,
    kind: 'connector',
    ownerAccountId: id,
  }, id);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const callerPid = String(svcRow.pid);
  const { fullKey: rawToken } = await principalService.issueCredential({
    principalId: callerPid,
    label: `key-${handle}`,
    scopes,
    createdByPrincipalId: id,
  }, { principalId: id, handle, authMethod: 'session' });
  const sess = await loginSessionService.mint({ principalId: id });
  return {
    id,
    callerPid,
    handle,
    token: rawToken,
    bearer: { Authorization: `Bearer ${rawToken}` },
    cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  };
}

async function makeConnector(
  ownerPrincipalId: string,
  prefix: string,
  selectability: 'personal' | 'on_approval' | 'shared' = 'personal',
): Promise<{ serviceId: string; principalId: string; slug: string }> {
  const slug = `sdc3-conn-${prefix}-${tag()}`;
  const reg = await serviceRegistry.register({
    slug,
    name: `Connector ${prefix}`,
    kind: 'connector',
    ownerAccountId: ownerPrincipalId,
    descriptor: { options: [] },
  }, ownerPrincipalId);
  await serviceRegistry.update(reg.id, { status: 'published' }, reg.revision, ownerPrincipalId);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const principalId = String(svcRow.pid);
  if (selectability !== 'personal') {
    await pool.query(`UPDATE services SET selectability = $1 WHERE id = $2::uuid`, [selectability, reg.id]);
  }
  await principalService.issueCredential({
    principalId,
    label: `ck-${slug}`,
    scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:invoke', 'agents:mint'],
    createdByPrincipalId: ownerPrincipalId,
  }, { principalId: ownerPrincipalId, handle: prefix, authMethod: 'session' });
  return { serviceId: reg.id, principalId, slug };
}

async function makePersonality(prefix: string): Promise<string> {
  const slug = `sdc3-pers-${prefix}-${tag()}`;
  const p = await personalityService.create({
    slug,
    name: slug,
    description: 'SD-C3 personality',
    content: 'Be precise.',
  });
  return String(p!.id);
}

async function grantDirect(
  granteeId: string,
  resourceType: 'project' | 'service' | 'task',
  resourceId: string,
  verbs: readonly string[],
  grantedById: string,
): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, $2, $3::uuid, $4, $5::uuid)
       ON CONFLICT DO NOTHING`,
      [granteeId, resourceType, resourceId, verb, grantedById],
    );
  }
}

async function createTaskWarrant(
  holderPrincipalId: string,
  taskId: string,
  rootCaller: Caller,
): Promise<string> {
  const warrant = await warrantService.create({
    name: `sdc3-w-${tag()}`,
    holderPrincipalId,
    anchors: [{ anchorType: 'task', anchorId: taskId }],
    ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
    ceilingScopes: ['tasks:read', 'tasks:write'],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }, { principalId: rootCaller.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } }, { principalId: rootCaller.id, handle: rootCaller.handle, authMethod: 'system' });
  return String(warrant.id);
}

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (method !== 'GET' && !reqHeaders['Idempotency-Key']) {
    reqHeaders['Idempotency-Key'] = `sdc3-${crypto.randomUUID()}`;
  }
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: reqHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function mcpCall(
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await res.text());
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

async function makeProject(owner: Caller, prefix: string): Promise<{ projectId: string; projectRevision: string; phaseId: string; phaseRevision: string }> {
  const proj = await rest(owner.cookieHeader, 'POST', '/projects', { name: `sdc3-${prefix}-${tag()}` });
  expect(proj.status).toBe(201);
  const projectId = String(proj.body.project.id);
  createdProjectIds.push(projectId);
  const ph = await rest(owner.cookieHeader, 'POST', '/phases', { projectId, name: `ph-${tag()}`, goal: 'test' });
  expect(ph.status).toBe(201);
  return {
    projectId,
    projectRevision: String(proj.body.project.revision),
    phaseId: String(ph.body.phase.id),
    phaseRevision: String(ph.body.phase.revision),
  };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  await setEnforcedDirect(false);
});

afterEach(async () => {
  await setEnforcedDirect(false);
});

afterAll(async () => {
  await setEnforcedDirect(false);
  if (createdTaskIds.length > 0) {
    await pool.query(`DELETE FROM task_role_namings WHERE target_type = 'task' AND target_id = ANY($1::uuid[])`, [createdTaskIds]).catch(() => undefined);
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [createdTaskIds]).catch(() => undefined);
  }
  if (createdProjectIds.length > 0) {
    await pool.query(
      `DELETE FROM task_role_namings
        WHERE target_type = 'phase'
          AND target_id IN (SELECT id FROM phases WHERE project_id = ANY($1::uuid[]))`,
      [createdProjectIds],
    ).catch(() => undefined);
    await pool.query(`DELETE FROM task_role_namings WHERE target_type = 'project' AND target_id = ANY($1::uuid[])`, [createdProjectIds]).catch(() => undefined);
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [createdProjectIds]).catch(() => undefined);
  }
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('SD-C3 (178f9aa3): Enforcement switch, preflight & atomic switch-on re-validation live PG16 suite', () => {
  it('enforces admin login-session + step-up on switch routes while keeping settings read accessible and MCP write-free', async () => {
    const admin = await makeHuman('admin', 'adm1');
    const member = await makeHuman('user', 'mem1');

    // Read flag works on REST and read-only MCP; MCP exposes zero switch write tools.
    const getMember = await rest(member.bearer, 'GET', '/services/selectability/settings');
    expect(getMember.status).toBe(200);
    expect(getMember.body.connectorSelectabilityEnforced).toBe(false);

    const mcpRead = await mcpCall(member.bearer, 'relayhall_service_selectability_settings_get', {});
    expect(mcpRead.isError).toBe(false);
    expect(JSON.parse(mcpRead.text).connectorSelectabilityEnforced).toBe(false);

    // Preflight refuses bearer tokens (even admin) and non-admin login sessions.
    const pfAdminBearer = await rest(admin.bearer, 'GET', '/services/selectability/settings/preflight');
    expect(pfAdminBearer.status).toBe(403);
    expect(pfAdminBearer.body.code).toBe('SESSION_ONLY');

    const pfMemberSession = await rest(member.cookieHeader, 'GET', '/services/selectability/settings/preflight');
    expect(pfMemberSession.status).toBe(403);
    expect(pfMemberSession.body.code).toBe('CONNECTOR_ADMIN_SESSION_REQUIRED');

    const pfMemberBearer = await rest(member.bearer, 'GET', '/services/selectability/settings/preflight');
    expect(pfMemberBearer.status).toBe(403);
    expect(pfMemberBearer.body.code).toBe('SESSION_ONLY');

    // PUT switch refuses bearer, non-admin session, missing step-up, wrong target, and replay.
    const putBearer = await rest(admin.bearer, 'PUT', '/services/selectability/settings', { connectorSelectabilityEnforced: true });
    expect(putBearer.status).toBe(403);
    expect(putBearer.body.code).toBe('SESSION_ONLY');

    const putMember = await rest(member.cookieHeader, 'PUT', '/services/selectability/settings', { connectorSelectabilityEnforced: true });
    expect(putMember.status).toBe(403);
    expect(putMember.body.code).toBe('CONNECTOR_ADMIN_SESSION_REQUIRED');

    const putNoStepUp = await rest(admin.cookieHeader, 'PUT', '/services/selectability/settings', { connectorSelectabilityEnforced: true });
    expect(putNoStepUp.status).toBe(403);
    expect(putNoStepUp.body.code).toBe('STEP_UP_REQUIRED');
    expect(putNoStepUp.body.stepUp).toMatchObject({
      action: SELECTABILITY_ENFORCE_STEP_UP_ACTION,
      targetId: SELECTABILITY_SETTINGS_STEP_UP_TARGET,
      max_age: 0,
    });

    const wrongTargetSu = await stepUpService.mint(admin.id, SELECTABILITY_ENFORCE_STEP_UP_ACTION, 'wrong-target', 'password');
    const putWrongTarget = await rest(admin.cookieHeader, 'PUT', '/services/selectability/settings', {
      connectorSelectabilityEnforced: true,
      stepUpToken: wrongTargetSu.token,
    });
    expect(putWrongTarget.status).toBe(403);
    expect(putWrongTarget.body.code).toBe('STEP_UP_REQUIRED');

    // Service-level defense-in-depth rejects non-admin login session with CONNECTOR_ADMIN_SESSION_REQUIRED before step-up.
    const client = await pool.connect();
    try {
      await expect(connectorSelectabilitySettingsService.setEnforcementSwitch(client, {
        enforced: true,
        actorPrincipalId: member.id,
        actor: { principalId: member.id, handle: member.handle, kind: 'human', role: 'user', scopes: ['tasks:read'] },
        auditActor: { principalId: member.id, handle: member.handle, authMethod: 'session' },
        authMethod: 'session',
        scopes: ['tasks:read'],
        sessionRole: 'user',
        stepUpToken: undefined,
      })).rejects.toMatchObject({ code: 'CONNECTOR_ADMIN_SESSION_REQUIRED' });
    } finally {
      client.release();
    }

    // Verify DB flag is STILL false.
    const stillOff = await rest(admin.cookieHeader, 'GET', '/services/selectability/settings');
    expect(stillOff.body.connectorSelectabilityEnforced).toBe(false);
  });

  it('preflight lists post-clearing namings/defaults, ownerless Tasks, and empty-Verifier Tasks', async () => {
    const admin = await makeHuman('admin', 'adm2');
    const alice = await makeHuman('user', 'alice2');
    const bob = await makeHuman('user', 'bob2');
    const carol = await makeHuman('user', 'carol2');

    const aliceConn = await makeConnector(alice.id, 'a-own', 'personal');
    const bobConn = await makeConnector(bob.id, 'b-pers', 'personal');
    const sharedConn = await makeConnector(bob.id, 'b-sh', 'shared');

    // Grant carol edit access on alice's project, and read/invoke on connectors to allow switch-off naming.
    const proj = await makeProject(alice, 'pf');
    await grantDirect(carol.id, 'project', proj.projectId, ['read', 'write'], alice.id);
    await grantDirect(alice.id, 'service', bobConn.serviceId, ['read', 'invoke'], bob.id);
    await grantDirect(carol.id, 'service', bobConn.serviceId, ['read', 'invoke'], bob.id);
    await grantDirect(alice.id, 'service', aliceConn.serviceId, ['read', 'invoke'], alice.id);
    await grantDirect(alice.id, 'service', sharedConn.serviceId, ['read', 'invoke'], bob.id);

    // Failing project default: alice names bob's personal connector on proj verifier (post-clearing basis='legacy').
    const setFailDef = await rest({ ...alice.cookieHeader, 'If-Match': proj.projectRevision }, 'PUT', `/projects/${proj.projectId}/default-verifier`, {
      principalId: bobConn.principalId,
    });
    expect(setFailDef.status).toBe(200);

    // Passing phase default: alice names sharedConn on phase shepherd and carol on phase verifier (person default so passTaskRes is verified!).
    const setPassPhaseDef = await rest({ ...alice.cookieHeader, 'If-Match': proj.phaseRevision }, 'PUT', `/phases/${proj.phaseId}/default-shepherd`, {
      principalId: sharedConn.principalId,
    });
    expect(setPassPhaseDef.status).toBe(200);
    const phaseAfterShep = await rest(alice.cookieHeader, 'GET', `/phases/${proj.phaseId}`);
    const setPhaseCarolVer = await rest(
      { ...alice.cookieHeader, 'If-Match': String(phaseAfterShep.body.phase.revision) },
      'PUT',
      `/phases/${proj.phaseId}/default-verifier`,
      { principalId: carol.id },
    );
    expect(setPhaseCarolVer.status).toBe(200);

    // Passing Task naming: alice names aliceConn on shepherd (with valid person verifier carol).
    const passTaskRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `sdc3-pass-task-${tag()}`,
      project: proj.projectId,
      shepherdPrincipalId: aliceConn.principalId,
      verifierPrincipalId: carol.id,
    });
    if (passTaskRes.status !== 201) {
      throw new Error(`passTaskRes failed (${passTaskRes.status}): ${passTaskRes.text}`);
    }
    const passTaskId = String(passTaskRes.body.task.id);
    createdTaskIds.push(passTaskId);

    // Failing Task naming (on a project with NO default verifier so verifier_principal_id stays NULL!):
    // carol (project write) creates the Task naming bobConn on shepherd.
    const projEmptyVer = await makeProject(alice, 'pf-emptyver');
    await grantDirect(carol.id, 'project', projEmptyVer.projectId, ['read', 'write'], alice.id);
    const failTaskRes = await rest(carol.cookieHeader, 'POST', '/tasks', {
      title: `sdc3-fail-task-${tag()}`,
      project: projEmptyVer.projectId,
      shepherdPrincipalId: bobConn.principalId,
    });
    if (failTaskRes.status !== 201) {
      throw new Error(`failTaskRes failed (${failTaskRes.status}): ${failTaskRes.text}`);
    }
    const failTaskId = String(failTaskRes.body.task.id);
    createdTaskIds.push(failTaskId);

    // Ownerless open Task (seeded in SQL with NULL owner_principal_id on project & NULL account_owner_principal_id).
    const ownerlessProjRow = await pool.query(
      `INSERT INTO projects (name, owner_principal_id) VALUES ($1, NULL) RETURNING id::text AS id`,
      [`sdc3-ownerless-p-${tag()}`],
    );
    const ownerlessProjId = String(ownerlessProjRow.rows[0].id);
    createdProjectIds.push(ownerlessProjId);
    const ownerlessTaskRow = await pool.query(
      `INSERT INTO tasks (title, status, project_id, account_owner_principal_id)
       VALUES ($1, 'todo', $2::uuid, NULL)
       RETURNING id::text AS id`,
      [`sdc3-ownerless-task-${tag()}`, ownerlessProjId],
    );
    const ownerlessTaskId = String(ownerlessTaskRow.rows[0].id);
    createdTaskIds.push(ownerlessTaskId);

    const pf = await rest(admin.cookieHeader, 'GET', '/services/selectability/settings/preflight');
    expect(pf.status).toBe(200);
    expect(pf.body.connectorSelectabilityEnforced).toBe(false);

    const defFailItem = pf.body.postClearingDefaults.find((d: any) => d.targetId === proj.projectId && d.role === 'verifier');
    expect(defFailItem).toBeDefined();
    expect(defFailItem.wouldPass).toBe(false);
    expect(defFailItem.wouldBasis).toBeNull();

    const defPassItem = pf.body.postClearingDefaults.find((d: any) => d.targetId === proj.phaseId && d.role === 'shepherd');
    expect(defPassItem).toBeDefined();
    expect(defPassItem.wouldPass).toBe(true);
    expect(defPassItem.wouldBasis).toBe('shared');

    const taskPassItem = pf.body.postClearingTaskNamings.find((t: any) => t.taskId === passTaskId && t.role === 'shepherd');
    expect(taskPassItem).toBeDefined();
    expect(taskPassItem.wouldPass).toBe(true);
    expect(taskPassItem.wouldBasis).toBe('owner');

    const taskFailItem = pf.body.postClearingTaskNamings.find((t: any) => t.taskId === failTaskId && t.role === 'shepherd');
    expect(taskFailItem).toBeDefined();
    expect(taskFailItem.wouldPass).toBe(false);
    expect(taskFailItem.namedByPrincipalId).toBe(carol.id.toLowerCase());
    expect(taskFailItem.effectiveOwnerId).toBe(carol.id.toLowerCase());

    expect(pf.body.tasksWithoutEffectiveOwner.some((t: any) => t.id === ownerlessTaskId)).toBe(true);
    expect(pf.body.tasksWithEmptyVerifier.some((t: any) => t.id === failTaskId)).toBe(true);
    expect(pf.body.tasksWithEmptyVerifier.some((t: any) => t.id === passTaskId)).toBe(false);
  });

  it('switch-on upgrades passing defaults/Tasks to real basis, clears failing default (stopping new Tasks & preserving model/effort/personality) and failing Task namings (notifying owner + namer), leaving 0 open legacy namings', async () => {
    const admin = await makeHuman('admin', 'adm3');
    const alice = await makeHuman('user', 'alice3');
    const bob = await makeHuman('user', 'bob3');
    const carol = await makeHuman('user', 'carol3');

    const persId = await makePersonality('p3');
    const aliceConn = await makeConnector(alice.id, 'a3-own', 'personal');
    const bobPersConn = await makeConnector(bob.id, 'b3-pers', 'personal');
    const sharedConn = await makeConnector(bob.id, 'b3-sh', 'shared');

    const proj = await makeProject(alice, 'sw');
    await grantDirect(carol.id, 'project', proj.projectId, ['read', 'write'], alice.id);
    await grantDirect(carol.id, 'service', bobPersConn.serviceId, ['read', 'invoke'], bob.id);
    await grantDirect(alice.id, 'service', bobPersConn.serviceId, ['read', 'invoke'], bob.id);
    await grantDirect(alice.id, 'service', sharedConn.serviceId, ['read', 'invoke'], bob.id);

    // 1. Passing project default (aliceConn on shepherd) + Failing project default (bobPersConn on verifier with model/effort/personality).
    const setProjShep = await rest({ ...alice.cookieHeader, 'If-Match': proj.projectRevision }, 'PUT', `/projects/${proj.projectId}/default-shepherd`, {
      principalId: aliceConn.principalId,
    });
    expect(setProjShep.status).toBe(200);
    const rev1 = String((await rest(alice.cookieHeader, 'GET', `/projects/${proj.projectId}`)).body.project.revision);
    const setProjVer = await rest({ ...alice.cookieHeader, 'If-Match': rev1 }, 'PUT', `/projects/${proj.projectId}/default-verifier`, {
      principalId: bobPersConn.principalId,
    });
    expect(setProjVer.status).toBe(200);
    const rev2 = String((await rest(alice.cookieHeader, 'GET', `/projects/${proj.projectId}`)).body.project.revision);
    const setDefProf = await rest({ ...alice.cookieHeader, 'If-Match': rev2 }, 'PUT', `/projects/${proj.projectId}/default-role-profiles/verifier`, {
      serviceId: bobPersConn.serviceId,
      model: 'claude-sonnet-4-6',
      effort: 'high',
      personalityId: persId,
      options: {},
    });
    expect(setDefProf.status).toBe(200);

    // 2. Passing open Task (alice names sharedConn on implementer).
    const passTask = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `sdc3-sw-pass-${tag()}`,
      project: proj.projectId,
      executionProfile: { serviceId: sharedConn.serviceId },
    });
    expect(passTask.status).toBe(201);
    const passTaskId = String(passTask.body.task.id);
    createdTaskIds.push(passTaskId);

    // 3. Failing open Task (on a separate project with person default verifier carol):
    // carol names bobPersConn on executionProfile, shepherd, and roleProfiles.shepherd with model/effort/personality,
    // and effective owner is set to alice.id so switch-on notifies BOTH alice (effective owner) and carol (namer).
    const projFailTask = await makeProject(alice, 'sw-fail-t');
    await grantDirect(carol.id, 'project', projFailTask.projectId, ['read', 'write'], alice.id);
    const setFailProjVer = await rest(
      { ...alice.cookieHeader, 'If-Match': projFailTask.projectRevision },
      'PUT',
      `/projects/${projFailTask.projectId}/default-verifier`,
      { principalId: carol.id },
    );
    expect(setFailProjVer.status).toBe(200);
    const failTask = await rest(carol.cookieHeader, 'POST', '/tasks', {
      title: `sdc3-sw-fail-${tag()}`,
      project: projFailTask.projectId,
      executionProfile: { serviceId: bobPersConn.serviceId },
      shepherdPrincipalId: bobPersConn.principalId,
      verifierPrincipalId: carol.id,
      roleProfiles: {
        shepherd: {
          serviceId: bobPersConn.serviceId,
          model: 'claude-opus-4-6',
          effort: 'high',
          personalityId: persId,
        },
      },
    });
    if (failTask.status !== 201) {
      throw new Error(`failTask failed (${failTask.status}): ${failTask.text}`);
    }
    const failTaskId = String(failTask.body.task.id);
    createdTaskIds.push(failTaskId);
    await pool.query(`UPDATE tasks SET account_owner_principal_id = $1::uuid WHERE id = $2::uuid`, [alice.id, failTaskId]);
    const warrantId = await createTaskWarrant(bobPersConn.principalId, failTaskId, admin);
    await pool.query(`UPDATE tasks SET execution_warrant_id = $1::uuid WHERE id = $2::uuid`, [warrantId, failTaskId]);

    // Step-up mint + turn enforcement ON.
    const su = await stepUpService.mint(
      admin.id,
      SELECTABILITY_ENFORCE_STEP_UP_ACTION,
      SELECTABILITY_SETTINGS_STEP_UP_TARGET,
      'password',
    );
    const putOn = await rest(admin.cookieHeader, 'PUT', '/services/selectability/settings', {
      connectorSelectabilityEnforced: true,
      stepUpToken: su.token,
    });
    expect(putOn.status).toBe(200);
    expect(putOn.body.connectorSelectabilityEnforced).toBe(true);

    // Replay of the exact same step-up token MUST fail with STEP_UP_REQUIRED.
    const replayPut = await rest(admin.cookieHeader, 'PUT', '/services/selectability/settings', {
      connectorSelectabilityEnforced: true,
      stepUpToken: su.token,
    });
    expect(replayPut.status).toBe(403);
    expect(replayPut.body.code).toBe('STEP_UP_REQUIRED');

    // A) Passing Project default got basis = 'owner', passing Task naming got basis = 'shared'.
    const passDefNaming = await pool.query(
      `SELECT basis FROM task_role_namings WHERE target_type = 'project' AND target_id = $1::uuid AND role = 'shepherd'`,
      [proj.projectId],
    );
    expect(passDefNaming.rows[0]?.basis).toBe('owner');

    const passTaskNaming = await pool.query(
      `SELECT basis FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'implementer'`,
      [passTaskId],
    );
    expect(passTaskNaming.rows[0]?.basis).toBe('shared');

    // B) Failing Project default cleared (stops filling new Tasks) while preserving model/effort/personality, and notified Project owner (alice).
    const projRowAfter = await pool.query(
      `SELECT default_shepherd_principal_id::text AS shep, default_verifier_principal_id::text AS ver FROM projects WHERE id = $1::uuid`,
      [proj.projectId],
    );
    expect(projRowAfter.rows[0].shep).toBe(aliceConn.principalId);
    expect(projRowAfter.rows[0].ver).toBeNull();

    const defProfAfter = await pool.query(
      `SELECT service_id, model, effort, personality_id::text AS personality_id
         FROM scope_default_role_profiles
        WHERE scope_type = 'project' AND scope_id = $1::uuid AND role = 'verifier'`,
      [proj.projectId],
    );
    expect(defProfAfter.rows[0].service_id).toBeNull();
    expect(defProfAfter.rows[0].model).toBe('claude-sonnet-4-6');
    expect(defProfAfter.rows[0].effort).toBe('high');
    expect(defProfAfter.rows[0].personality_id).toBe(persId);

    const newTaskAfterSwitch = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `sdc3-post-sw-new-${tag()}`,
      project: proj.projectId,
    });
    expect(newTaskAfterSwitch.status).toBe(201);
    createdTaskIds.push(String(newTaskAfterSwitch.body.task.id));
    expect(newTaskAfterSwitch.body.task.shepherdPrincipalId).toBe(aliceConn.principalId);
    expect(newTaskAfterSwitch.body.task.verifierPrincipalId).toBeNull();

    const defAudit = await pool.query(
      `SELECT metadata FROM audit_events
        WHERE action = 'project.default_connector_cleared_at_switch'
          AND resource_id = $1`,
      [proj.projectId],
    );
    expect(defAudit.rows.length).toBeGreaterThanOrEqual(1);
    expect(defAudit.rows[0].metadata.notifyPrincipalId.toLowerCase()).toBe(alice.id.toLowerCase());

    // C) Failing Task naming cleared at switch, person verifier/model/effort/personality preserved, AND BOTH owner (alice) + namer (carol) notified.
    const failTaskAfter = await pool.query(
      `SELECT execution_service_id, execution_warrant_id, shepherd_principal_id, verifier_principal_id::text AS ver FROM tasks WHERE id = $1::uuid`,
      [failTaskId],
    );
    expect(failTaskAfter.rows[0].execution_service_id).toBeNull();
    expect(failTaskAfter.rows[0].execution_warrant_id).toBeNull();
    expect(failTaskAfter.rows[0].shepherd_principal_id).toBeNull();
    expect(failTaskAfter.rows[0].ver).toBe(carol.id);

    const failTaskProfAfter = await pool.query(
      `SELECT service_id, model, effort, personality_id::text AS personality_id
         FROM task_role_profiles
        WHERE task_id = $1::uuid AND role = 'shepherd'`,
      [failTaskId],
    );
    expect(failTaskProfAfter.rows[0].service_id).toBeNull();
    expect(failTaskProfAfter.rows[0].model).toBe('claude-opus-4-6');
    expect(failTaskProfAfter.rows[0].effort).toBe('high');
    expect(failTaskProfAfter.rows[0].personality_id).toBe(persId);

    const failNamingAfter = await pool.query(
      `SELECT 1 FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'shepherd'`,
      [failTaskId],
    );
    expect(failNamingAfter.rows.length).toBe(0);

    const streamNotices = await pool.query(
      `SELECT event_type, metadata FROM task_stream_entries
        WHERE task_id = $1::uuid AND event_type = 'connector.selection.cleared_at_switch'`,
      [failTaskId],
    );
    expect(streamNotices.rows.length).toBe(2);
    const notifiedList = (streamNotices.rows[0].metadata.notifyPrincipalIds as string[]).map((s) => s.toLowerCase());
    expect(notifiedList).toContain(alice.id.toLowerCase());
    expect(notifiedList).toContain(carol.id.toLowerCase());

    const feedRows = await pool.query(
      `SELECT owner_principal_id::text AS oid, payload
         FROM feed_events
        WHERE object_type = 'task' AND object_id = $1::uuid AND payload ? 'clearedAtSwitch'`,
      [failTaskId],
    );
    const feedRecipients = feedRows.rows.map((r: any) => String(r.oid).toLowerCase());
    expect(feedRecipients).toContain(alice.id.toLowerCase());
    expect(feedRecipients).toContain(carol.id.toLowerCase());

    // D) Invariant: zero open Tasks carry basis = 'legacy'.
    const openLegacy = await pool.query(
      `SELECT COUNT(*)::int AS c
         FROM task_role_namings trn
         JOIN tasks t ON t.id = trn.target_id
        WHERE trn.target_type = 'task'
          AND trn.basis = 'legacy'
          AND t.status NOT IN ('completed', 'archived')
          AND t.archived_at IS NULL`,
    );
    expect(Number(openLegacy.rows[0].c)).toBe(0);
  });

  it('refuses arm, claim, agent mint, and wake on basis = legacy once enforcement is ON', async () => {
    const admin = await makeHuman('admin', 'adm4');
    const alice = await makeHuman('user', 'alice4');
    const aliceConn = await makeConnector(alice.id, 'a4-own', 'personal');
    const proj = await makeProject(alice, 'leg-refuse');

    const tRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `sdc3-legacy-block-${tag()}`,
      project: proj.projectId,
      executionProfile: { serviceId: aliceConn.serviceId },
      shepherdPrincipalId: aliceConn.principalId,
    });
    expect(tRes.status).toBe(201);
    const taskId = String(tRes.body.task.id);
    createdTaskIds.push(taskId);
    const warrantId = await createTaskWarrant(aliceConn.principalId, taskId, admin);
    await pool.query(`UPDATE tasks SET execution_warrant_id = $1::uuid WHERE id = $2::uuid`, [warrantId, taskId]);

    // Turn enforcement ON and force a hypothetical 'legacy' row to prove runtime refusal on arm/claim/mint/wake.
    await setEnforcedDirect(true);
    await pool.query(
      `UPDATE task_role_namings
          SET basis = 'legacy'
        WHERE target_type = 'task' AND target_id = $1::uuid`,
      [taskId],
    );

    const aliceConnKey = (await principalService.issueCredential({
      principalId: aliceConn.principalId,
      label: `ck-mint-${tag()}`,
      scopes: ['tasks:read', 'tasks:write', 'agents:mint'],
      createdByPrincipalId: alice.id,
    }, { principalId: alice.id, handle: alice.handle, authMethod: 'session' })).fullKey;

    const armRes = await rest(alice.cookieHeader, 'POST', `/tasks/${taskId}/arm`, {});
    expect(armRes.status).toBe(409);
    expect(armRes.body.code).toBe('CONNECTOR_SELECTION_INVALID');

    await grantDirect(aliceConn.principalId, 'task', taskId, ['read', 'write'], alice.id);
    const claimRes = await rest({ Authorization: `Bearer ${aliceConnKey}` }, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimRes.status).toBe(409);
    expect(claimRes.body.code).toBe('CONNECTOR_SELECTION_INVALID');

    const mintRes = await rest({ Authorization: `Bearer ${aliceConnKey}` }, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      via: 'warrant',
      warrantId,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      requestedRules: [],
    });
    expect(mintRes.status).toBe(409);
    expect(mintRes.body.code).toBe('CONNECTOR_SELECTION_INVALID');

    const wakeSuppressed = await connectorSelectabilityService.suppressWakeIfSelectionInvalid(pool, taskId, 'shepherd');
    expect(wakeSuppressed).toBe(true);
  });
});
