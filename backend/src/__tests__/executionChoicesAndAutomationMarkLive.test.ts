/**
 * X3 — Execution Options v3.8 §2, §2.1, §9, §10 row 24, §18 row 13 & Q10a (live PG16):
 *   - Migration 226_execution_choices_and_automation_mark.sql replay/idempotency
 *   - Automation mark property on Connectors:
 *       * existing/default human-owned Connectors start unmarked (false)
 *       * non-person-owned Connectors are always treated as marked without storing
 *         automation_marked = TRUE, and removal is refused even for admin
 *       * creation wizard defaults (token -> proposes unattended; pairing -> proposes person)
 *       * login-session-only set (owner or admin) & step-up removal (owner with step-up; admin)
 *       * omitted from MCP write tools; read on REST, CLI, MCP
 *       * takes effect on Connector credential's NEXT request; already-minted Agents unchanged
 *       * marked Connector enforces agent-only limits (§5.4 effort direction, §5.5 role changes,
 *         §5.6 invoke on foreign Connector, v2.2 §8.4 cross-role profile edit)
 *   - executionChoicesEnforced singleton settings table:
 *       * defaults FALSE; readable on REST/CLI/MCP; writable ON/OFF ONLY by admin login
 *         session with single-use step-up (`service.execution_choices.enforce`)
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:execution-choices-x3`).
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { replayInRolledBackTransaction } from './support/migrationReplay';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('executionChoicesAndAutomationMarkLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for X3 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'x3-execution-choices-live-jwt-0123456789',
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
const { stepUpService } = require('../services/StepUpService');
const { warrantService } = require('../services/WarrantService');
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
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}

const createdProjectIds: string[] = [];
const createdTaskIds: string[] = [];

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<Caller> {
  const handle = `x3-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2)
     RETURNING id::text AS id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const scopes = role === 'admin'
    ? ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'services:write', 'services:admin', 'agents:mint']
    : ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'services:write', 'agents:mint'];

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
    bearer: { Authorization: `Bearer ${rawToken}` },
    cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  };
}

async function grantDirect(
  granteeId: string,
  resourceType: 'project' | 'phase' | 'service' | 'task',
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

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (method !== 'GET' && !reqHeaders['Idempotency-Key']) {
    reqHeaders['Idempotency-Key'] = `x3-${crypto.randomUUID()}`;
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
  await pool.query(`UPDATE execution_choices_settings SET execution_choices_enforced = FALSE WHERE id = TRUE`);
});

afterAll(async () => {
  await pool.query(`UPDATE execution_choices_settings SET execution_choices_enforced = FALSE WHERE id = TRUE`).catch(() => undefined);
  for (const tid of createdTaskIds) {
    await pool.query('DELETE FROM tasks WHERE id = $1::uuid', [tid]).catch(() => undefined);
  }
  for (const pid of createdProjectIds) {
    await pool.query('DELETE FROM projects WHERE id = $1::uuid', [pid]).catch(() => undefined);
  }
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('X3 — Connector automation mark, agent-only limits, and executionChoicesEnforced toggle (live PG16)', () => {
  test('migration 226 replays cleanly & executionChoicesEnforced switch requires admin login session + single-use step-up (Q10a)', async () => {
    const migSql = fs.readFileSync(
      path.join(process.cwd(), 'src/migrations/226_execution_choices_and_automation_mark.sql'),
      'utf8',
    );
    expect(migSql.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
    await replayInRolledBackTransaction(pool, 'migration-226-replay', async (client) => {
      await client.query(migSql);
    });

    const admin = await makeHuman('admin', 'ec-adm');
    const member = await makeHuman('user', 'ec-mem');

    const getRest = await rest(member.bearer, 'GET', '/services/execution-choices/settings');
    expect(getRest.status).toBe(200);
    expect(getRest.body.executionChoicesEnforced).toBe(false);

    const getMcp = await mcpCall(member.bearer, 'relayhall_service_execution_choices_settings_get', {});
    expect(getMcp.isError).toBe(false);
    expect(JSON.parse(getMcp.text).executionChoicesEnforced).toBe(false);

    // Bearer token refused (SESSION_ONLY)
    const putBearer = await rest(admin.bearer, 'PUT', '/services/execution-choices/settings', { executionChoicesEnforced: true });
    expect(putBearer.status).toBe(403);
    expect(putBearer.body.code).toBe('SESSION_ONLY');

    // Non-admin login session refused
    const putMember = await rest(member.cookieHeader, 'PUT', '/services/execution-choices/settings', { executionChoicesEnforced: true });
    expect(putMember.status).toBe(403);
    expect(putMember.body.code).toBe('EXECUTION_CHOICES_ADMIN_SESSION_REQUIRED');

    // Admin without step-up refused with challenge
    const putNoSu = await rest(admin.cookieHeader, 'PUT', '/services/execution-choices/settings', { executionChoicesEnforced: true });
    expect(putNoSu.status).toBe(403);
    expect(putNoSu.body.code).toBe('STEP_UP_REQUIRED');
    expect(putNoSu.body.stepUp).toMatchObject({
      action: 'service.execution_choices.enforce',
      targetId: 'execution-choices-settings',
    });

    // Wrong target step-up refused
    const wrongSu = await stepUpService.mint(admin.id, 'service.execution_choices.enforce', 'wrong-target', 'password');
    const putWrongSu = await rest(admin.cookieHeader, 'PUT', '/services/execution-choices/settings', {
      executionChoicesEnforced: true,
      stepUpToken: wrongSu.token,
    });
    expect(putWrongSu.status).toBe(403);
    expect(putWrongSu.body.code).toBe('STEP_UP_REQUIRED');

    // Valid step-up flips ON; replay refuses; valid step-up flips OFF
    const suOn = await stepUpService.mint(admin.id, 'service.execution_choices.enforce', 'execution-choices-settings', 'password');
    const putOn = await rest(admin.cookieHeader, 'PUT', '/services/execution-choices/settings', {
      executionChoicesEnforced: true,
      stepUpToken: suOn.token,
    });
    expect(putOn.status).toBe(200);
    expect(putOn.body.executionChoicesEnforced).toBe(true);

    const replay = await rest(admin.cookieHeader, 'PUT', '/services/execution-choices/settings', {
      executionChoicesEnforced: false,
      stepUpToken: suOn.token,
    });
    expect(replay.status).toBe(403);

    const readOn = await mcpCall(member.bearer, 'relayhall_service_execution_choices_settings_get', {});
    expect(JSON.parse(readOn.text).executionChoicesEnforced).toBe(true);

    const suOff = await stepUpService.mint(admin.id, 'service.execution_choices.enforce', 'execution-choices-settings', 'password');
    const putOff = await rest(admin.cookieHeader, 'PUT', '/services/execution-choices/settings', {
      executionChoicesEnforced: false,
      stepUpToken: suOff.token,
    });
    expect(putOff.status).toBe(200);
    expect(putOff.body.executionChoicesEnforced).toBe(false);
  });

  test('automation mark creation flows, non-person immutability, owner step-up removal, next-request enforcement & agent invariance', async () => {
    const admin = await makeHuman('admin', 'am-adm');
    const alice = await makeHuman('user', 'am-alice');
    const bob = await makeHuman('user', 'am-bob');

    // 1) Token flow proposes unattended (automationMarked=true); owner can also choose person-like (false)
    const tokReg = await rest(alice.cookieHeader, 'POST', '/services', {
      slug: `x3-tok-${tag()}`,
      name: 'Alice Token Connector',
      kind: 'connector',
      creationFlow: 'token',
      descriptor: { options: [] },
      issueCredential: { scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:invoke'] },
    });
    expect(tokReg.status).toBe(201);
    expect(tokReg.body.proposedAutomationMarked).toBe(true);
    expect(tokReg.body.service.automationMarked).toBe(true);
    expect(tokReg.body.service.automationMarkStored).toBe(true);
    expect(tokReg.body.service.isPersonOwned).toBe(true);

    const tokChosenPerson = await rest(alice.cookieHeader, 'POST', '/services', {
      slug: `x3-tokp-${tag()}`,
      name: 'Alice Person Token Connector',
      kind: 'connector',
      creationFlow: 'token',
      automationMarked: false,
      descriptor: { options: [] },
      issueCredential: { scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:invoke'] },
    });
    expect(tokChosenPerson.status).toBe(201);
    expect(tokChosenPerson.body.service.automationMarked).toBe(false);
    expect(tokChosenPerson.body.service.automationMarkStored).toBe(false);

    // Bearer cannot choose automation mark at creation
    const bearerReg = await rest(alice.bearer, 'POST', '/services', {
      slug: `x3-br-${tag()}`,
      name: 'Bearer Denied',
      kind: 'connector',
      automationMarked: false,
    });
    expect(bearerReg.status).toBe(403);
    expect(bearerReg.body.code).toBe('SESSION_ONLY');

    // 2) Pairing flow proposes person (proposedAutomationMarked: false), owner can mark at pairing or via PUT /automation-mark
    const pairConn = await rest(alice.cookieHeader, 'POST', '/services', {
      slug: `x3-pair-${tag()}`,
      name: 'Alice Paired Connector',
      kind: 'connector',
      descriptor: { options: [] },
    });
    expect(pairConn.status).toBe(201);
    expect(pairConn.body.service.automationMarked).toBe(false);
    const pairSvcId = String(pairConn.body.service.id);
    const pairSvcPid = String(pairConn.body.connectorPrincipalId);
    const { fullKey: pairSvcKey } = await principalService.issueCredential({
      principalId: pairSvcPid,
      label: 'pair-key',
      scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:invoke', 'agents:mint'],
      createdByPrincipalId: alice.id,
    }, { principalId: alice.id, handle: alice.handle, authMethod: 'session' });
    const pairSvcBearer = { Authorization: `Bearer ${pairSvcKey}` };

    const pairingRes = await rest(alice.cookieHeader, 'POST', `/connectors/${pairSvcPid}/pairing`, {
      scopes: ['tasks:read', 'tasks:write'],
      transport: 'api',
    });
    expect(pairingRes.status).toBe(201);
    expect(pairingRes.body.reservation.proposedAutomationMarked).toBe(false);

    // 3) Non-person-owned Connector: treated as marked WITHOUT storing flag; removal refused even for admin
    const svcAcctRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
       VALUES ('service', $1, $1, 'active', 'user', NULL)
       RETURNING id::text AS id`,
      [`x3-nonperson-${tag()}`],
    );
    const nonPersonAcctId = String(svcAcctRes.rows[0].id);
    const nonPersonConn = await serviceRegistry.register({
      slug: `x3-np-${tag()}`,
      name: 'Non-Person Connector',
      kind: 'connector',
      ownerAccountId: nonPersonAcctId,
      descriptor: { options: [] },
    }, admin.id);
    expect(nonPersonConn.automationMarked).toBe(true);
    expect(nonPersonConn.automationMarkStored).toBe(false);
    expect(nonPersonConn.automationMarkDerived).toBe(true);
    expect(nonPersonConn.isPersonOwned).toBe(false);

    const dbNonPerson = (await pool.query(`SELECT automation_marked FROM services WHERE id = $1::uuid`, [nonPersonConn.id])).rows[0];
    expect(dbNonPerson.automation_marked).toBe(false);

    const removeNonPerson = await rest(admin.cookieHeader, 'PUT', `/services/${nonPersonConn.id}/automation-mark`, {
      automationMarked: false,
    });
    expect(removeNonPerson.status).toBe(422);
    expect(removeNonPerson.body.code).toBe('AUTOMATION_MARK_NON_PERSON_IMMUTABLE');

    // 4) Foreign session & bearer cannot toggle Alice's Connector mark; Alice sets without step-up, removes WITH step-up
    expect((await rest(alice.bearer, 'PUT', `/services/${pairSvcId}/automation-mark`, { automationMarked: true })).status).toBe(403);
    const bobAttempt = await rest(bob.cookieHeader, 'PUT', `/services/${pairSvcId}/automation-mark`, { automationMarked: true });
    expect(bobAttempt.status).toBe(403);
    expect(bobAttempt.body.code).toBe('SERVICE_AUTOMATION_MARK_OWNER_ONLY');

    // Setup Project + Task where pairSvc is Shepherd, Alice's another Connector is Verifier, and Bob's shared Connector is a foreign target
    const verConn = await rest(alice.cookieHeader, 'POST', '/services', {
      slug: `x3-ver-${tag()}`,
      name: 'Alice Verifier Connector',
      kind: 'connector',
      descriptor: { options: [] },
    });
    const verPid = String(verConn.body.connectorPrincipalId);
    const verSvcId = String(verConn.body.service.id);
    await principalService.issueCredential({
      principalId: verPid,
      label: 'ver-key',
      scopes: ['tasks:read', 'tasks:write', 'tasks:verify'],
      createdByPrincipalId: alice.id,
    }, { principalId: alice.id, handle: alice.handle, authMethod: 'session' });

    const bobShared = await serviceRegistry.register({
      slug: `x3-bobsh-${tag()}`,
      name: 'Bob Shared Connector',
      kind: 'connector',
      ownerAccountId: bob.id,
      descriptor: { options: [] },
    }, bob.id);
    await serviceRegistry.update(bobShared.id, { status: 'published' }, bobShared.revision, bob.id);
    await pool.query(`UPDATE services SET selectability = 'shared' WHERE id = $1::uuid`, [bobShared.id]);
    const bobSharedPid = String((await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [bobShared.id])).rows[0].pid);
    await principalService.issueCredential({
      principalId: bobSharedPid,
      label: 'bob-shared-key',
      scopes: ['tasks:read', 'tasks:write'],
      createdByPrincipalId: bob.id,
    }, { principalId: bob.id, handle: bob.handle, authMethod: 'session' });

    const projRes = await rest(alice.cookieHeader, 'POST', '/projects', { name: `x3-proj-${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.body.project.id);
    const projRev = String(projRes.body.project.revision);
    createdProjectIds.push(projectId);

    expect((await rest({ ...alice.cookieHeader, 'If-Match': projRev }, 'PUT', `/projects/${projectId}/default-verifier`, {
      principalId: verPid,
    })).status).toBe(200);

    const taskRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `X3 Limits Task ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: tokChosenPerson.body.service.id, options: {} },
      shepherdPrincipalId: pairSvcPid,
      verifierPrincipalId: verPid,
      thinking: 'high',
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    createdTaskIds.push(taskId);
    await grantDirect(pairSvcPid, 'task', taskId, ['read', 'write'], alice.id);
    await grantDirect(pairSvcPid, 'project', projectId, ['read', 'write'], alice.id);
    await grantDirect(bob.id, 'project', projectId, ['read'], alice.id);
    await grantDirect(bobSharedPid, 'project', projectId, ['read'], alice.id);

    // Mint an Agent BEFORE marking the Connector (to prove already-minted Agents remain Agents regardless of mark changes)
    const implSvcPid = String(tokChosenPerson.body.connectorPrincipalId);
    const implSvcId = String(tokChosenPerson.body.service.id);
    const wImpl = await warrantService.create({
      name: `x3-w-${tag()}`,
      holderPrincipalId: implSvcPid,
      anchors: [{ anchorType: 'project', anchorId: projectId }],
      ceilingRules: [
        { resourceType: 'project', selectorForm: 'exact', selectorIds: [projectId], verbs: ['read', 'write'] },
        { resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] },
      ],
      ceilingScopes: ['tasks:read', 'tasks:write'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: admin.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } }, { principalId: admin.id, handle: admin.handle, authMethod: 'system' });
    await grantDirect(implSvcPid, 'project', projectId, ['read', 'write'], alice.id);
    await grantDirect(implSvcPid, 'task', taskId, ['read', 'write'], alice.id);
    const agentPack = await warrantService.mintUnderWarrant({
      actingPrincipalId: implSvcPid,
      actingCredentialScopes: ['tasks:read', 'tasks:write', 'agents:mint'],
      targetTaskId: taskId,
      warrantId: String(wImpl.id),
      authority: {
        scopes: ['tasks:read', 'tasks:write'],
        rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
      },
      role: 'implementer',
    }, { principalId: implSvcPid, handle: 'impl', authMethod: 'principal_api_key' });

    // While UNMARKED: pairSvc (owned by Alice) can lower effort as Shepherd and name Bob's shared Connector as worker (people not newly refused §5.6)
    const unmarkedLower = await rest(pairSvcBearer, 'PATCH', `/tasks/${taskId}`, { thinking: 'low' });
    expect(unmarkedLower.status).toBe(200);
    expect((await rest(pairSvcBearer, 'PATCH', `/tasks/${taskId}`, { thinking: 'high' })).status).toBe(200);
    const unmarkedForeignConn = await rest(pairSvcBearer, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: bobShared.id, options: {} },
    });
    expect(unmarkedForeignConn.status).toBe(200);
    // Restore implSvcId so roleNamings shows pairSvc as shepherd and implSvcId as implementer
    expect((await rest(alice.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: implSvcId, options: {} },
    })).status).toBe(200);

    // 5) Alice marks pairSvc -> takes effect on NEXT request & surfaces on Service + roleNamings + MCP read
    const markOn = await rest(alice.cookieHeader, 'PUT', `/services/${pairSvcId}/automation-mark`, {
      automationMarked: true,
    });
    expect(markOn.status).toBe(200);
    expect(markOn.body.service.automationMarked).toBe(true);
    expect(markOn.body.service.automationMarkedByPrincipalId).toBe(alice.id);
    expect(markOn.body.service.automationMarkedAt).toBeTruthy();

    const myConnectorsAfterMark = await rest(alice.cookieHeader, 'GET', '/principals/me/connectors');
    expect(myConnectorsAfterMark.status).toBe(200);
    const listedAfterMark = (myConnectorsAfterMark.body.connectors as any[]).find((c) => c.service?.id === pairSvcId);
    expect(listedAfterMark?.service).toMatchObject({
      automationMarked: true,
      automationMarkStored: true,
      automationMarkDerived: false,
      automationMarkedByPrincipalId: alice.id,
    });
    expect(listedAfterMark?.service?.automationMarkedAt).toBeTruthy();

    const mcpSvcGet = await mcpCall(alice.bearer, 'relayhall_service_get', { serviceId: pairSvcId });
    expect(mcpSvcGet.isError).toBe(false);
    expect(JSON.parse(mcpSvcGet.text).service.automationMarked).toBe(true);

    const taskRead = await rest(alice.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(taskRead.status).toBe(200);
    expect(taskRead.body.task.roleNamings?.shepherd?.automationMarked).toBe(true);
    expect(taskRead.body.task.roleNamings?.shepherd?.automationLabel).toBe('Automation Connector');

    // Marked Connector NEXT request obeys ALL agent-only limits:
    // (§5.4) Shepherd lowering effort refused
    const markedLower = await rest(pairSvcBearer, 'PATCH', `/tasks/${taskId}`, { thinking: 'low' });
    expect(markedLower.status).toBe(403);
    expect(markedLower.body.code).toBe('SHEPHERD_EFFORT_LOWER_REFUSED');

    // (v2.2 §8.4) Shepherd editing verifier profile refused
    const markedOtherRole = await rest(pairSvcBearer, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { verifier: { serviceId: verSvcId } },
    });
    expect(markedOtherRole.status).toBe(403);
    expect(markedOtherRole.body.code).toBe('ROLE_PROFILE_OTHER_ROLE');

    // (§5.5) Shepherd/Verifier role change refused
    const markedRoleChange = await rest(pairSvcBearer, 'PATCH', `/tasks/${taskId}/roles`, {
      verifierPrincipalId: verPid,
    });
    expect(markedRoleChange.status).toBe(403);
    expect(markedRoleChange.body.code).toBe('OWNER_OR_ADMIN_REQUIRED');

    // (§5.6) Naming another Account's Connector as worker without invoke grant refused -> passes once granted!
    // Create task2 where pairSvc is implementer (not Shepherd) so §5.6 is exercised cleanly without §8.4 Shepherd cross-role firing first.
    const task2Res = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `X3 Invoke Task ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: pairSvcId, options: {} },
    });
    expect(task2Res.status).toBe(201);
    const task2Id = String(task2Res.body.task.id);
    createdTaskIds.push(task2Id);
    await grantDirect(pairSvcPid, 'task', task2Id, ['read', 'write'], alice.id);

    const markedNoInvoke = await rest(pairSvcBearer, 'PATCH', `/tasks/${task2Id}`, {
      executionProfile: { serviceId: bobShared.id, options: {} },
    });
    expect(markedNoInvoke.status).toBe(403);
    expect(markedNoInvoke.body.code).toBe('SERVICE_INVOKE_REQUIRED');

    await grantDirect(alice.id, 'service', bobShared.id, ['invoke'], bob.id);
    await grantDirect(pairSvcPid, 'service', bobShared.id, ['invoke'], bob.id);
    const markedWithInvoke = await rest(pairSvcBearer, 'PATCH', `/tasks/${task2Id}`, {
      executionProfile: { serviceId: bobShared.id, options: {} },
    });
    expect(markedWithInvoke.status).toBe(200);

    // 6) Removing the mark requires owner step-up; once removed, next request acts person-like again, while already-minted Agent stays restricted!
    const removeNoSu = await rest(alice.cookieHeader, 'PUT', `/services/${pairSvcId}/automation-mark`, {
      automationMarked: false,
    });
    expect(removeNoSu.status).toBe(403);
    expect(removeNoSu.body.code).toBe('STEP_UP_REQUIRED');
    expect(removeNoSu.body.stepUp).toMatchObject({
      action: 'service.automation_mark.remove',
      targetId: pairSvcId.toLowerCase(),
    });

    const suRemove = await stepUpService.mint(alice.id, 'service.automation_mark.remove', pairSvcId.toLowerCase(), 'password');
    const removeOk = await rest(alice.cookieHeader, 'PUT', `/services/${pairSvcId}/automation-mark`, {
      automationMarked: false,
      stepUpToken: suRemove.token,
    });
    expect(removeOk.status).toBe(200);
    expect(removeOk.body.service.automationMarked).toBe(false);

    const myConnectorsAfterRemove = await rest(alice.cookieHeader, 'GET', '/principals/me/connectors');
    expect(myConnectorsAfterRemove.status).toBe(200);
    const listedAfterRemove = (myConnectorsAfterRemove.body.connectors as any[]).find((c) => c.service?.id === pairSvcId);
    expect(listedAfterRemove?.service).toMatchObject({
      automationMarked: false,
      automationMarkStored: false,
      automationMarkDerived: false,
    });

    // Next request: Alice's unmarked Connector can lower effort again
    expect((await rest(pairSvcBearer, 'PATCH', `/tasks/${taskId}`, { thinking: 'low' })).status).toBe(200);

    // Already-minted implementer Agent remains restricted (cannot edit verifier profile!)
    const agentAttempt = await rest({ Authorization: `Bearer ${agentPack.secretOnce}` }, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { verifier: { serviceId: verSvcId } },
    });
    expect(agentAttempt.status).toBe(403);
    expect(agentAttempt.body.code).toBe('ROLE_PROFILE_OTHER_ROLE');
  });
});

describe('Card ad038133 round 2 B1 — the Automation mark on POST /connectors/:id/pairing takes the pairing owner rule', () => {
  const markState = async (svcId: string) => {
    const row = (await pool.query(
      `SELECT automation_marked, automation_marked_by_principal_id::text AS by FROM services WHERE id = $1::uuid`,
      [svcId],
    )).rows[0];
    const audits = Number((await pool.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'service.automation_mark.set' AND resource_id = $1`,
      [svcId],
    )).rows[0].n);
    const reservations = Number((await pool.query(
      `SELECT count(*)::int AS n FROM connector_pairing_reservations r
         JOIN services s ON s.principal_id = r.connector_principal_id WHERE s.id = $1::uuid`,
      [svcId],
    )).rows[0].n);
    return { marked: Boolean(row.automation_marked), by: row.by as string | null, audits, reservations };
  };

  it('owner marks while pairing; another Account and a non-owner administrator are concealed 404 with nothing written; a refused pairing writes no mark', async () => {
    const owner = await makeHuman('user', 'b1-owner');
    const other = await makeHuman('user', 'b1-other');
    const adminB1 = await makeHuman('admin', 'b1-admin');
    const conn = await rest(owner.cookieHeader, 'POST', '/services', {
      slug: `b1-pair-${tag()}`,
      name: 'B1 Owner Connector',
      kind: 'connector',
      descriptor: { options: [] },
    });
    expect(conn.status).toBe(201);
    const svcId = String(conn.body.service.id);
    const pid = String(conn.body.connectorPrincipalId);
    expect(await markState(svcId)).toEqual({ marked: false, by: null, audits: 0, reservations: 0 });

    // Another signed-in Account: the pairing route family's concealment, nothing written.
    const foreign = await rest(other.cookieHeader, 'POST', `/connectors/${pid}/pairing`, {
      scopes: ['tasks:read'],
      automationMarked: true,
    });
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('CONNECTOR_NOT_FOUND');
    expect(await markState(svcId)).toEqual({ marked: false, by: null, audits: 0, reservations: 0 });

    // An administrator who does not own the Connector cannot pair it, so cannot mark it here either
    // (the administrator path is PUT /services/:id/automation-mark).
    const adminTry = await rest(adminB1.cookieHeader, 'POST', `/connectors/${pid}/pairing`, {
      scopes: ['tasks:read'],
      automationMarked: true,
    });
    expect(adminTry.status).toBe(404);
    expect(adminTry.body.code).toBe('CONNECTOR_NOT_FOUND');
    expect(await markState(svcId)).toEqual({ marked: false, by: null, audits: 0, reservations: 0 });

    // The owner, but a pairing the route refuses (scopes beyond what the Account may delegate): no mark.
    const refused = await rest(owner.cookieHeader, 'POST', `/connectors/${pid}/pairing`, {
      scopes: ['root'],
      automationMarked: true,
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('PAIRING_EXCEEDS_AUTHORITY');
    expect(await markState(svcId)).toEqual({ marked: false, by: null, audits: 0, reservations: 0 });

    // A non-UUID id is a 400, not a 500.
    const badId = await rest(owner.cookieHeader, 'POST', '/connectors/not-a-uuid/pairing', {
      scopes: ['tasks:read'],
      automationMarked: true,
    });
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe('INVALID_CONNECTOR_ID');

    // The owner: the mark and the reservation are written together.
    const ok = await rest(owner.cookieHeader, 'POST', `/connectors/${pid}/pairing`, {
      scopes: ['tasks:read'],
      automationMarked: true,
    });
    expect(ok.status).toBe(201);
    expect(await markState(svcId)).toEqual({ marked: true, by: owner.id, audits: 1, reservations: 1 });

    // Removing the mark is never done here: refused, and the refused pairing adds no reservation.
    const unmark = await rest(owner.cookieHeader, 'POST', `/connectors/${pid}/pairing`, {
      scopes: ['tasks:read'],
      automationMarked: false,
    });
    expect(unmark.status).toBe(422);
    expect(unmark.body.code).toBe('AUTOMATION_MARK_STEP_UP_REQUIRED');
    expect(await markState(svcId)).toEqual({ marked: true, by: owner.id, audits: 1, reservations: 1 });
  });
});

describe('E1543 Gap EC-1 — GET /services/execution-choices/settings/preflight (live PG16)', () => {
  const createdBpIds: string[] = [];

  afterAll(async () => {
    for (const bpId of createdBpIds) {
      await pool.query('UPDATE blueprints SET published_version_id = NULL WHERE id = $1::uuid', [bpId]).catch(() => undefined);
      await pool.query('DELETE FROM blueprint_versions WHERE blueprint_id = $1::uuid', [bpId]).catch(() => undefined);
      await pool.query('DELETE FROM blueprints WHERE id = $1::uuid', [bpId]).catch(() => undefined);
    }
  });

  it('refuses bearer and non-admin callers (403) and returns audit, open Task, Project default, and published Blueprint findings to admin session', async () => {
    const admin = await makeHuman('admin', 'ec-pf-admin');
    const member = await makeHuman('user', 'ec-pf-member');

    // Non-session bearer & non-admin login session both refused 403
    const bearerAttempt = await rest(admin.bearer, 'GET', '/services/execution-choices/settings/preflight');
    expect(bearerAttempt.status).toBe(403);
    expect(bearerAttempt.body.code).toBe('SESSION_ONLY');

    const memberAttempt = await rest(member.cookieHeader, 'GET', '/services/execution-choices/settings/preflight');
    expect(memberAttempt.status).toBe(403);
    expect(memberAttempt.body.code).toBe('EXECUTION_CHOICES_ADMIN_SESSION_REQUIRED');

    // Register a Connector that starts with model=gpt-preflight-old and effort=high
    const slug = `ec-pf-${tag()}`;
    const conn = await rest(admin.cookieHeader, 'POST', '/services', {
      slug,
      name: 'Preflight Test Connector',
      kind: 'connector',
      descriptor: {
        options: [
          { key: 'model', type: 'enum', values: [{ value: 'gpt-preflight-old' }] },
          { key: 'effort', type: 'enum', values: [{ value: 'high' }] },
        ],
      },
    });
    expect(conn.status).toBe(201);
    const svcId = String(conn.body.service.id);
    const svcPid = String(conn.body.connectorPrincipalId);
    await principalService.issueCredential({
      principalId: svcPid,
      label: `ec-pf-key-${tag()}`,
      scopes: ['tasks:read', 'tasks:write'],
      createdByPrincipalId: admin.id,
    }, { principalId: admin.id, handle: admin.handle, authMethod: 'session' });

    const projRes = await rest(admin.cookieHeader, 'POST', '/projects', { name: `ec-pf-proj-${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.body.project.id);
    const projRev = String(projRes.body.project.revision);
    createdProjectIds.push(projectId);

    await grantDirect(svcPid, 'project', projectId, ['read', 'write'], admin.id);
    expect((await rest({ ...admin.cookieHeader, 'If-Match': projRev }, 'PUT', `/projects/${projectId}/default-verifier`, {
      principalId: admin.id,
    })).status).toBe(200);

    // Open Task holding model=gpt-preflight-old while descriptor still offers it
    const taskRes = await rest(admin.cookieHeader, 'POST', '/tasks', {
      title: `EC Preflight Drifted Task ${tag()}`,
      project: projectId,
      model: 'gpt-preflight-old',
      executionProfile: { serviceId: svcId, options: {} },
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    createdTaskIds.push(taskId);

    // Project default Shepherd role profile holding effort='max' (never offered by connector)
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, effort, updated_by_principal_id)
       VALUES ('project', $1::uuid, 'shepherd', $2::uuid, 1, 'max', $3::uuid)`,
      [projectId, svcId, admin.id],
    );

    // Bump connector descriptor so gpt-preflight-old is no longer offered
    const bump = await rest({ ...admin.cookieHeader, 'If-Match': String(conn.body.service.revision) }, 'PUT', `/services/${svcId}/descriptor`, {
      descriptor: {
        options: [
          { key: 'model', type: 'enum', values: [{ value: 'gpt-preflight-new' }] },
          { key: 'effort', type: 'enum', values: [{ value: 'medium' }] },
        ],
      },
    });
    expect(bump.status).toBe(201);

    // Published Blueprint referencing old model on this Connector
    const bpKey = `ec-pf-bp-${tag().replace(/[^a-z0-9-]/g, '-')}`;
    const bpDoc = {
      schemaVersion: 1,
      key: bpKey,
      name: 'Preflight Blueprint',
      tasks: [{
        key: 'implement',
        title: 'Implement step',
        defaults: {
          model: 'gpt-preflight-old',
          executionProfile: { service: slug },
        },
      }],
    };
    const digest = crypto.createHash('sha256').update(JSON.stringify(bpDoc)).digest('hex');
    const bpIns = await pool.query(
      `INSERT INTO blueprints (key, created_by_principal_id) VALUES ($1, $2::uuid) RETURNING id::text AS id`,
      [bpKey, admin.id],
    );
    const bpId = String(bpIns.rows[0].id);
    createdBpIds.push(bpId);
    const bpVerIns = await pool.query(
      `INSERT INTO blueprint_versions (blueprint_id, version, status, document, content_sha256, identity_sha256, author_principal_id)
       VALUES ($1::uuid, 1, 'published', $2::jsonb, $3, $3, $4::uuid) RETURNING id::text AS id`,
      [bpId, JSON.stringify(bpDoc), digest, admin.id],
    );
    await pool.query(`UPDATE blueprints SET published_version_id = $1::uuid WHERE id = $2::uuid`, [bpVerIns.rows[0].id, bpId]);

    // Recent would-refuse audit event with secret value that must never surface
    await pool.query(
      `INSERT INTO audit_events (action, outcome, actor_principal_id, actor_handle, auth_method, resource_type, resource_id, metadata)
       VALUES ('task.execution_choices.would_refuse', 'success', $1::uuid, $2, 'session', 'task', $3, $4::jsonb)`,
      [
        admin.id,
        admin.handle,
        taskId,
        JSON.stringify({
          enforced: false,
          role: 'implementer',
          serviceId: svcId,
          findings: [{ code: 'MODEL_UNOFFERED', field: 'model', value: 'DO_NOT_DISCLOSE_LIVE_VALUE' }],
        }),
      ],
    );

    const res = await rest(admin.cookieHeader, 'GET', '/services/execution-choices/settings/preflight');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.executionChoicesEnforced).toBe(false);
    expect(res.body.windowDays).toBe(30);
    expect(res.body.counts.wouldRefuseAuditCount).toBeGreaterThanOrEqual(1);
    expect(res.body.counts.wouldRefuseByReason.MODEL_UNOFFERED).toBeGreaterThanOrEqual(1);
    expect(res.body.counts.affectedOpenTaskCount).toBeGreaterThanOrEqual(1);
    expect(res.body.counts.affectedDefaultCount).toBeGreaterThanOrEqual(1);
    expect(res.body.counts.affectedBlueprintCount).toBeGreaterThanOrEqual(1);
    expect(res.body.affectedOpenTasks.some((t: any) => t.targetId === taskId && t.role === 'implementer')).toBe(true);
    expect(res.body.affectedDefaults.some((d: any) => d.targetId === projectId && d.role === 'shepherd')).toBe(true);
    expect(res.body.affectedBlueprints.some((b: any) => b.targetId === bpId && b.taskKey === 'implement')).toBe(true);
    expect(res.text).not.toContain('DO_NOT_DISCLOSE_LIVE_VALUE');
  });
});
