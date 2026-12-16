/**
 * RB2 — Execution Options v3.8 §8.3 & §18 row 17 (live PG16 suite):
 *   - Pre-run resolution of `Auto` permission per Task role (`implementer`,
 *     `shepherd`, `verifier`) on `GET /tasks/:id`, `GET /tasks`, and MCP
 *     `relayhall_task_get` (concise + detailed):
 *       * `'under a Warrant'`, `'will ask for approval'`,
 *         `'cannot run: no Warrant covers this Task'`,
 *         `'two Warrants cover this Task: pick one'`
 *   - Role-specific strictness:
 *       * `implementer` matches Warrants held by the Connector OR its parent
 *         `service` Account; 0 matches -> `'will ask for approval'`
 *       * `shepherd` matches ONLY active unexpired Warrants held by the
 *         Shepherd's own principal with `tasks:shepherd` ceiling; 0 matches ->
 *         `'cannot run: no Warrant covers this Task'`
 *       * `verifier` matches ONLY active unexpired Warrants held by the
 *         Verifier's own principal with `tasks:verify` (or grandfathered
 *         pre-214 `tasks:write`) / unbounded ceiling; 0 matches ->
 *         `'cannot run: no Warrant covers this Task'`
 *   - Strict §18 row 17 / v2.2 §R.5 (V-127 B4) identity & state concealment:
 *       * Login session seeing the holder in the registry & holding Connector
 *         see state + Warrant identity; parent-Account Warrants are concealed
 *         from child Connectors; foreign login sessions, other Connectors,
 *         human bearers, and Agents receive ONLY `{ mode: 'auto' }` (no state,
 *         no Warrant id/name, no count).
 *       * `404` Task concealment preserved.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:role-permission-auto`).
 */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('rolePermissionLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for RB2 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'rb2-role-permission-live-jwt-0123456789',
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

interface HumanCaller {
  id: string;
  callerPid: string;
  handle: string;
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}

interface ConnectorCaller {
  serviceId: string;
  principalId: string;
  slug: string;
  bearer: Record<string, string>;
}

const createdProjectIds: string[] = [];
const createdTaskIds: string[] = [];

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<HumanCaller> {
  const handle = `rb2-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2)
     RETURNING id::text AS id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const scopes = role === 'admin'
    ? ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'services:write', 'services:admin', 'agents:mint']
    : ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'agents:mint'];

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

async function makeConnector(
  ownerPrincipalId: string,
  prefix: string,
  parentAccountId?: string,
): Promise<ConnectorCaller> {
  const slug = `rb2-conn-${prefix}-${tag()}`;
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
  if (parentAccountId) {
    await pool.query(`UPDATE principals SET parent_principal_id = $1::uuid WHERE id = $2::uuid`, [parentAccountId, principalId]);
    await pool.query(`UPDATE services SET selectability = 'shared' WHERE id = $1::uuid`, [reg.id]);
  }
  const { fullKey } = await principalService.issueCredential({
    principalId,
    label: `ck-${slug}`,
    scopes: ['tasks:read', 'tasks:write', 'tasks:verify', 'tasks:shepherd', 'projects:read', 'services:invoke', 'agents:mint'],
    createdByPrincipalId: ownerPrincipalId,
  }, { principalId: ownerPrincipalId, handle: prefix, authMethod: 'session' });
  return {
    serviceId: reg.id,
    principalId,
    slug,
    bearer: { Authorization: `Bearer ${fullKey}` },
  };
}

async function makeServiceAccount(prefix: string): Promise<string> {
  const handle = `rb2-acct-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
     VALUES ('service', $1, $1, 'active', 'user', NULL)
     RETURNING id::text AS id`,
    [handle],
  );
  return String(res.rows[0].id);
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

async function createWarrant(input: {
  name: string;
  holderPrincipalId: string;
  anchorType: 'task' | 'phase' | 'project';
  anchorId: string;
  ceilingScopes: string[];
  ceilingRules?: Array<{ resourceType: 'task' | 'phase' | 'project'; selectorForm: 'exact'; selectorIds: string[]; verbs: string[] }>;
  expiresAt?: string;
  rootCaller: HumanCaller;
}): Promise<string> {
  const warrant = await warrantService.create({
    name: input.name,
    holderPrincipalId: input.holderPrincipalId,
    anchors: [{ anchorType: input.anchorType, anchorId: input.anchorId }],
    ceilingRules: input.ceilingRules ?? [{
      resourceType: input.anchorType,
      selectorForm: 'exact',
      selectorIds: [input.anchorId],
      verbs: ['read', 'write'],
    }],
    ceilingScopes: input.ceilingScopes,
    expiresAt: input.expiresAt ?? new Date(Date.now() + 3600_000).toISOString(),
  }, {
    principalId: input.rootCaller.id,
    isRoot: true,
    stepUp: { tokenId: 'fixture', method: 'password' },
  }, {
    principalId: input.rootCaller.id,
    handle: input.rootCaller.handle,
    authMethod: 'system',
  });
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
    reqHeaders['Idempotency-Key'] = `rb2-${crypto.randomUUID()}`;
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
});

afterAll(async () => {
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

describe('RB2 — pre-run Auto permission resolution & V-127 B4 concealment (live PG16)', () => {
  test('resolves all four Auto states, enforces Shepherd/Verifier strictness, and conceals identity and state across REST & MCP', async () => {
    const adminRoot = await makeHuman('admin', 'root');
    const owner = await makeHuman('user', 'owner');
    const stranger = await makeHuman('user', 'stranger');

    const implConn = await makeConnector(owner.id, 'impl');
    const shepConn = await makeConnector(owner.id, 'shep');
    const verConn = await makeConnector(owner.id, 'ver');
    const otherConn = await makeConnector(stranger.id, 'other');

    const projRes = await rest(owner.cookieHeader, 'POST', '/projects', { name: `rb2-proj-${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.body.project.id);
    const projRev = String(projRes.body.project.revision);
    createdProjectIds.push(projectId);

    const setDv = await rest({ ...owner.cookieHeader, 'If-Match': projRev }, 'PUT', `/projects/${projectId}/default-verifier`, {
      principalId: verConn.principalId,
    });
    expect(setDv.status).toBe(200);

    const phaseRes = await rest(owner.cookieHeader, 'POST', '/phases', { projectId, name: `rb2-ph-${tag()}`, goal: 'verify' });
    expect(phaseRes.status).toBe(201);
    const phaseId = String(phaseRes.body.phase.id);

    const taskRes = await rest(owner.cookieHeader, 'POST', '/tasks', {
      title: `RB2 Task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: implConn.serviceId, options: {} },
      shepherdPrincipalId: shepConn.principalId,
      verifierPrincipalId: verConn.principalId,
    });
    if (taskRes.status !== 201) throw new Error(`Create task failed (${taskRes.status}): ${taskRes.text}`);
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    createdTaskIds.push(taskId);

    // Grant read access on the Task to every test reader so 404 doesn't mask projection tests
    for (const readerPid of [implConn.principalId, shepConn.principalId, verConn.principalId, otherConn.principalId, stranger.id]) {
      await grantDirect(readerPid, 'task', taskId, ['read'], owner.id);
    }

    // 1) Auto-Warrant initial state: Connectors with role scopes receive narrow auto-warrants ->
    //    'under auto task access' for the owning session, while remaining concealed to strangers.
    const initialOwner = await rest(owner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(initialOwner.status).toBe(200);
    expect(initialOwner.body.task.rolePermissions).toEqual({
      implementer: {
        mode: 'auto',
        state: 'under auto task access',
        warrant: { id: expect.any(String), name: expect.stringContaining('Auto Worker access'), status: 'active', expiresAt: null, autoManaged: true },
      },
      shepherd: {
        mode: 'auto',
        state: 'under auto task access',
        warrant: { id: expect.any(String), name: expect.stringContaining('Auto Shepherd access'), status: 'active', expiresAt: null, autoManaged: true },
      },
      verifier: {
        mode: 'auto',
        state: 'under auto task access',
        warrant: { id: expect.any(String), name: expect.stringContaining('Auto Verifier access'), status: 'active', expiresAt: null, autoManaged: true },
      },
    });

    const initialStranger = await rest(stranger.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(initialStranger.status).toBe(200);
    expect(initialStranger.body.task.rolePermissions).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: { mode: 'auto' },
    });

    // Unreadable Task still answers 404 identically
    const ungrantedStranger = await makeHuman('user', 'ungranted');
    expect((await rest(ungrantedStranger.cookieHeader, 'GET', `/tasks/${taskId}`)).status).toBe(404);

    // 2) Shepherd/Verifier missing-scope Warrants & expired/revoked Warrants are ignored
    await createWarrant({
      name: 'Shepherd Missing Scope',
      holderPrincipalId: shepConn.principalId,
      anchorType: 'task',
      anchorId: taskId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
      rootCaller: adminRoot,
    });
    await createWarrant({
      name: 'Verifier Missing Scope',
      holderPrincipalId: verConn.principalId,
      anchorType: 'task',
      anchorId: taskId,
      ceilingScopes: ['tasks:read'],
      rootCaller: adminRoot,
    });
    const wRevoked = await createWarrant({
      name: 'Revoked Impl Warrant',
      holderPrincipalId: implConn.principalId,
      anchorType: 'task',
      anchorId: taskId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
      rootCaller: adminRoot,
    });
    await pool.query(`UPDATE warrants SET status = 'revoked', revoked_at = NOW(), updated_at = NOW() WHERE id = $1::uuid`, [wRevoked]);
    const wExpired = await createWarrant({
      name: 'Expired Impl Warrant',
      holderPrincipalId: implConn.principalId,
      anchorType: 'task',
      anchorId: taskId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
      rootCaller: adminRoot,
    });
    await pool.query(`UPDATE warrants SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1::uuid`, [wExpired]);

    const afterIgnored = await rest(owner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(afterIgnored.body.task.rolePermissions).toEqual({
      implementer: { mode: 'auto', state: 'will ask for approval' },
      shepherd: {
        mode: 'auto',
        state: 'under auto task access',
        warrant: { id: expect.any(String), name: expect.stringContaining('Auto Shepherd access'), status: 'active', expiresAt: null, autoManaged: true },
      },
      verifier: {
        mode: 'auto',
        state: 'under auto task access',
        warrant: { id: expect.any(String), name: expect.stringContaining('Auto Verifier access'), status: 'active', expiresAt: null, autoManaged: true },
      },
    });

    // 3) Valid Warrants: 2 for implementer, 1 valid for shepherd (tasks:shepherd), 1 valid for verifier (tasks:verify)
    const wImpl1 = await createWarrant({
      name: 'Impl Task Warrant',
      holderPrincipalId: implConn.principalId,
      anchorType: 'task',
      anchorId: taskId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
      rootCaller: adminRoot,
    });
    const wImpl2 = await createWarrant({
      name: 'Impl Project Warrant',
      holderPrincipalId: implConn.principalId,
      anchorType: 'project',
      anchorId: projectId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
      ceilingRules: [
        { resourceType: 'project', selectorForm: 'exact', selectorIds: [projectId], verbs: ['read', 'write'] },
        { resourceType: 'phase', selectorForm: 'exact', selectorIds: [phaseId], verbs: ['read'] },
        { resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] },
      ],
      rootCaller: adminRoot,
    });
    await grantDirect(implConn.principalId, 'phase', phaseId, ['read'], owner.id);
    await grantDirect(implConn.principalId, 'task', taskId, ['read', 'write'], owner.id);
    const wShep = await createWarrant({
      name: 'Shepherd Phase Warrant',
      holderPrincipalId: shepConn.principalId,
      anchorType: 'phase',
      anchorId: phaseId,
      ceilingScopes: ['tasks:read', 'tasks:shepherd'],
      rootCaller: adminRoot,
    });
    const wVer = await createWarrant({
      name: 'Verifier Task Warrant',
      holderPrincipalId: verConn.principalId,
      anchorType: 'task',
      anchorId: taskId,
      ceilingScopes: ['tasks:read', 'tasks:verify'],
      rootCaller: adminRoot,
    });

    const ownerRead = await rest(owner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.body.task.rolePermissions.implementer).toMatchObject({
      mode: 'auto',
      state: 'two Warrants cover this Task: pick one',
      candidateCount: 2,
    });
    expect(ownerRead.body.task.rolePermissions.implementer.warrants.map((w: any) => w.id)).toEqual([wImpl1, wImpl2]);
    expect(ownerRead.body.task.rolePermissions.shepherd).toMatchObject({
      mode: 'auto',
      state: 'under a Warrant',
      warrant: { id: wShep, name: 'Shepherd Phase Warrant', status: 'active' },
    });
    expect(ownerRead.body.task.rolePermissions.verifier).toMatchObject({
      mode: 'auto',
      state: 'under a Warrant',
      warrant: { id: wVer, name: 'Verifier Task Warrant', status: 'active' },
    });

    // GET /tasks (list) projects the exact same resolution for owner and conceals for stranger
    const listOwner = await rest(owner.cookieHeader, 'GET', `/tasks?projectId=${projectId}`);
    expect(listOwner.status).toBe(200);
    const listedOwner = listOwner.body.tasks.find((t: any) => t.id === taskId);
    expect(listedOwner.rolePermissions).toEqual(ownerRead.body.task.rolePermissions);

    const listStranger = await rest(stranger.cookieHeader, 'GET', `/tasks?projectId=${projectId}`);
    expect(listStranger.status).toBe(200);
    const listedStranger = listStranger.body.tasks.find((t: any) => t.id === taskId);
    expect(listedStranger.rolePermissions).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: { mode: 'auto' },
    });

    // 4) Holding Connector sees ONLY its own role; other roles remain strictly { mode: 'auto' }
    const shepRead = await rest(shepConn.bearer, 'GET', `/tasks/${taskId}`);
    expect(shepRead.body.task.rolePermissions).toEqual({
      implementer: { mode: 'auto' },
      shepherd: {
        mode: 'auto',
        state: 'under a Warrant',
        warrant: { id: wShep, name: 'Shepherd Phase Warrant', status: 'active', expiresAt: expect.any(String) },
      },
      verifier: { mode: 'auto' },
    });

    // Foreign Connector, owner's human bearer token (not login session / not holder), and foreign login session see ZERO Warrant info
    const otherRead = await rest(otherConn.bearer, 'GET', `/tasks/${taskId}`);
    expect(otherRead.body.task.rolePermissions).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: { mode: 'auto' },
    });
    const callerBearerRead = await rest(owner.bearer, 'GET', `/tasks/${taskId}`);
    expect(callerBearerRead.body.task.rolePermissions).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: { mode: 'auto' },
    });

    // 5) Minted Agent sees ONLY { mode: 'auto' } across all roles
    const mintPack = await warrantService.mintUnderWarrant({
      actingPrincipalId: implConn.principalId,
      actingCredentialScopes: ['tasks:read', 'tasks:write', 'agents:mint'],
      targetTaskId: taskId,
      warrantId: wImpl2,
      authority: {
        scopes: ['tasks:read', 'tasks:write'],
        rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
      },
      role: 'implementer',
    }, { principalId: implConn.principalId, handle: implConn.slug, authMethod: 'principal_api_key' });
    const agentRead = await rest({ Authorization: `Bearer ${mintPack.secretOnce}` }, 'GET', `/tasks/${taskId}`);
    expect(agentRead.status).toBe(200);
    expect(agentRead.body.task.rolePermissions).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: { mode: 'auto' },
    });

    // 6) MCP relayhall_task_get (concise & detailed) preserves concealment
    const mcpShepConcise = await mcpCall(shepConn.bearer, 'relayhall_task_get', { task: taskId, response_format: 'concise' });
    expect(mcpShepConcise.isError).toBe(false);
    expect(mcpShepConcise.text).toContain(`shepherd: Auto — under a Warrant (warrant ${wShep})`);
    expect(mcpShepConcise.text).toContain('implementer: Auto\n');
    expect(mcpShepConcise.text).not.toContain(wImpl1);
    expect(mcpShepConcise.text).not.toContain(wVer);

    const mcpOtherDetailed = await mcpCall(otherConn.bearer, 'relayhall_task_get', { task: taskId, response_format: 'detailed' });
    expect(mcpOtherDetailed.isError).toBe(false);
    expect(mcpOtherDetailed.text).not.toContain(wImpl1);
    expect(mcpOtherDetailed.text).not.toContain(wShep);
    expect(mcpOtherDetailed.text).not.toContain(wVer);
    expect(mcpOtherDetailed.text).not.toContain('under a Warrant');
    expect(mcpOtherDetailed.text).not.toContain('two Warrants cover this Task');
  });

  test('parent service Account Warrant satisfies implementer ONLY (not shepherd/verifier) and stays concealed from child Connector', async () => {
    const adminRoot = await makeHuman('admin', 'acct-root');
    const owner = await makeHuman('user', 'acct-owner');
    const parentAcctId = await makeServiceAccount('parent');

    const childImpl = await makeConnector(owner.id, 'child-impl', parentAcctId);
    const childShep = await makeConnector(owner.id, 'child-shep', parentAcctId);
    const childVer = await makeConnector(owner.id, 'child-ver', parentAcctId);

    const projRes = await rest(owner.cookieHeader, 'POST', '/projects', { name: `rb2-acct-proj-${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.body.project.id);
    const projRev = String(projRes.body.project.revision);
    createdProjectIds.push(projectId);

    const setDv = await rest({ ...owner.cookieHeader, 'If-Match': projRev }, 'PUT', `/projects/${projectId}/default-verifier`, {
      principalId: childVer.principalId,
    });
    expect(setDv.status).toBe(200);

    const taskRes = await rest(owner.cookieHeader, 'POST', '/tasks', {
      title: `RB2 Account Warrant Task ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: childImpl.serviceId, options: {} },
      shepherdPrincipalId: childShep.principalId,
      verifierPrincipalId: childVer.principalId,
    });
    if (taskRes.status !== 201) throw new Error(`Create task 2 failed (${taskRes.status}): ${taskRes.text}`);
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    createdTaskIds.push(taskId);
    await grantDirect(childImpl.principalId, 'task', taskId, ['read'], owner.id);

    const wParent = await createWarrant({
      name: 'Parent Service Account Warrant',
      holderPrincipalId: parentAcctId,
      anchorType: 'project',
      anchorId: projectId,
      ceilingScopes: ['tasks:read', 'tasks:write', 'tasks:shepherd', 'tasks:verify'],
      rootCaller: adminRoot,
    });

    // Root session owns/sees parentAcctId -> implementer matches wParent ('under a Warrant'),
    // while shepherd & verifier NEVER inherit wParent (each stays on its own auto-warrant).
    const rootRead = await rest(adminRoot.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(rootRead.status).toBe(200);
    expect(rootRead.body.task.rolePermissions).toEqual({
      implementer: {
        mode: 'auto',
        state: 'under a Warrant',
        warrant: { id: wParent, name: 'Parent Service Account Warrant', status: 'active', expiresAt: expect.any(String) },
      },
      shepherd: {
        mode: 'auto',
        state: 'under auto task access',
        warrant: { id: expect.any(String), name: expect.stringContaining('Auto Shepherd access'), status: 'active', expiresAt: null, autoManaged: true },
      },
      verifier: {
        mode: 'auto',
        state: 'under auto task access',
        warrant: { id: expect.any(String), name: expect.stringContaining('Auto Verifier access'), status: 'active', expiresAt: null, autoManaged: true },
      },
    });
    expect(rootRead.body.task.rolePermissions.shepherd.warrant.id).not.toBe(wParent);
    expect(rootRead.body.task.rolePermissions.verifier.warrant.id).not.toBe(wParent);

    // childImpl is NOT the holding Connector of parentAcctId's Warrant -> concealed to { mode: 'auto' }
    const childImplRead = await rest(childImpl.bearer, 'GET', `/tasks/${taskId}`);
    expect(childImplRead.status).toBe(200);
    expect(childImplRead.body.task.rolePermissions).toEqual({
      implementer: { mode: 'auto' },
      shepherd: { mode: 'auto' },
      verifier: { mode: 'auto' },
    });
  });
});
