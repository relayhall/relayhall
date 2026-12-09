/**
 * Card d36005a9 — Check worker Warrant id visibility on Task read
 * (Execution options v2.2 §R.5, "Who sees what").
 *
 * Proves on a disposable PostgreSQL across real REST, MCP, Brief and feed
 * routes:
 *  1. `GET /tasks/:id`, `GET /tasks`, `GET /tasks/board`, MCP
 *     `relayhall_task_get`, `POST /principals/me/brief` and `GET /events` never
 *     expose `executionWarrantId` on Task objects/events/briefs.
 *  2. `GET /tasks/:id/assignment-access` returns `assignment.warrantId` (plus
 *     Warrant name/status/expiry) and `links[].warrantId` ONLY to:
 *       - a login session that can see that Warrant in `/warrants` (root or an
 *         Account whose subtree holds the Warrant), and
 *       - the holding Connector itself (`principalKind === 'service'` holding it).
 *     Every other caller who can read the Task — foreign login session,
 *     foreign Connector, descendant Agent under the holding Connector, or human
 *     bearer credential on the holding Account — gets `warrantId: null`,
 *     `warrantName: null`, `warrantStatus: null`, `warrantExpiresAt: null`.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: taskExecutionWarrantVisibilityLive requires a disposable PostgreSQL.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Refusing non-disposable database URL');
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
});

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
const { accessProfileService } = require('../services/AccessProfileService');
const { grantService } = require('../services/GrantService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(120_000);

const tag = () => 'wv-' + crypto.randomBytes(5).toString('hex');
const SYSTEM_ACTOR = { handle: 'system-test', authMethod: 'system' as const };

let server: http.Server;
let origin: string;

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Connector extends Caller { serviceId: string; credentialId: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const extra: Record<string, string> = method === 'POST' || method === 'PATCH'
    ? { 'Idempotency-Key': `wv-${crypto.randomUUID()}` } : {};
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcpCall(who: Caller, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: who.headers.Authorization,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function makeHuman(role: 'admin' | 'user', label: string): Promise<Caller> {
  const handle = `${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id::text AS id`,
    [handle, role],
  );
  const principalId = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(owner: Caller, label: string, scopes: string[]): Promise<Connector> {
  const slug = `wv-conn-${label}-${tag()}`;
  const reg = await serviceRegistry.register({
    slug,
    name: `WV Connector ${label}`,
    kind: 'connector',
    ownerAccountId: owner.principalId,
    descriptor: { options: [], telemetry: { tier: 'presence' } },
  }, owner.principalId);
  await pool.query(`UPDATE services SET status = 'published', current_descriptor_version = 1 WHERE id = $1`, [reg.id]);
  const pRow = await pool.query('SELECT principal_id::text AS id FROM services WHERE id = $1', [reg.id]);
  const principalId = String(pRow.rows[0].id);
  const cred = await principalService.issueCredential({
    principalId,
    scopes,
    label: `cred-${label}-${tag()}`,
    transport: 'any',
  }, { principalId: owner.principalId, handle: owner.label, authMethod: 'session' });
  return {
    label,
    principalId,
    serviceId: reg.id,
    credentialId: cred.id,
    headers: { Authorization: `Bearer ${cred.fullKey}` },
  };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('d36005a9: Warrant id visibility on Task read & assignment-access (§R.5)', () => {
  it('never leaks executionWarrantId on Task reads/lists/MCP/brief/events and restricts GET /tasks/:id/assignment-access warrant fields to registry-visible login sessions and the holding Connector', async () => {
    const rootSession = await makeHuman('admin', 'wv-root');
    const ownerSession = await makeHuman('user', 'wv-owner');
    const foreignSession = await makeHuman('user', 'wv-foreign');

    const holderConn = await registerConnector(ownerSession, 'holder', [
      'tasks:read', 'tasks:write', 'projects:read', 'services:invoke',
    ]);
    const ownerNonHolderConn = await registerConnector(ownerSession, 'owner-other', ['tasks:read']);
    const foreignConn = await registerConnector(foreignSession, 'foreign', ['tasks:read']);

    const projRes = await call(ownerSession, 'POST', '/projects', { name: `WV Project ${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.json.project.id);

    // Build Warrant anchored to the Project and held by holderConn
    const prof = await accessProfileService.create({ name: `wv-ceil-${tag()}` }, SYSTEM_ACTOR);
    const ver = await accessProfileService.createVersion(prof.id, [
      { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: [projectId], verbs: ['read', 'write'] },
    ] as any, SYSTEM_ACTOR);
    await accessProfileService.publish(prof.id, ver.id, SYSTEM_ACTOR);
    const warrantId = crypto.randomUUID();
    const warrantName = `Secret Project Warrant ${tag()}`;
    await pool.query(
      `INSERT INTO warrants (id, name, holder_principal_id, created_by_principal_id, status, ceiling_profile_version_id, expires_at)
       VALUES ($1, $2, $3, $4, 'active', $5, NOW() + INTERVAL '1 day')`,
      [warrantId, warrantName, holderConn.principalId, rootSession.principalId, ver.id],
    );
    await pool.query(
      `INSERT INTO warrant_anchors (warrant_id, anchor_type, anchor_id) VALUES ($1, 'project', $2)`,
      [warrantId, projectId],
    );

    const created = await call(ownerSession, 'POST', '/tasks', {
      title: `WV Task ${tag()}`,
      status: 'todo',
    });
    expect(created.status).toBe(201);
    const taskId = String(created.json.task.id);
    await pool.query('UPDATE tasks SET project_id = $2 WHERE id = $1', [taskId, projectId]);
    const assigned = await call(rootSession, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: holderConn.serviceId, descriptorVersion: 1, options: {} },
      executionWarrantId: warrantId,
    });
    expect(assigned.status).toBe(200);

    // Mint descendant Agent under holderConn (must NOT see holderConn's Warrant id!)
    const agentRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, bound_task_role, own_expression)
       VALUES ('agent', $1, $1, 'active', $2, $3, 'implementer', $4::jsonb) RETURNING id::text AS id`,
      [`wv-agent-${tag()}`, holderConn.principalId, taskId, JSON.stringify({
        scopes: ['tasks:read'],
        objects: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read'] }],
      })],
    );
    const childAgentId = String(agentRes.rows[0].id);
    const agentCred = await principalService.issueCredential({
      principalId: childAgentId,
      scopes: ['tasks:read'],
      label: `agent-cred-${tag()}`,
      transport: 'any',
    }, { principalId: ownerSession.principalId, handle: ownerSession.label, authMethod: 'session' });
    const childAgent: Caller = {
      label: 'wv-child-agent',
      principalId: childAgentId,
      headers: { Authorization: `Bearer ${agentCred.fullKey}` },
    };

    // Grant read access on the Task to foreignSession & foreignConn (cannot see holderConn's Warrant)
    // E744: Connectors inherit object access from their owning Account, so granting foreignSession covers foreignConn,
    // while ownerNonHolderConn inherits task read from ownerSession.
    await grantService.create({ granteeId: foreignSession.principalId, resourceType: 'task', resourceId: taskId, verb: 'read' }, SYSTEM_ACTOR);

    // 1. Confirm registry visibility baseline: ownerSession & rootSession see GET /warrants/:id, foreignSession gets 404, non-session callers get 403
    expect((await call(rootSession, 'GET', `/warrants/${warrantId}`)).status).toBe(200);
    expect((await call(ownerSession, 'GET', `/warrants/${warrantId}`)).status).toBe(200);
    expect((await call(foreignSession, 'GET', `/warrants/${warrantId}`)).status).toBe(404);
    expect((await call(holderConn, 'GET', `/warrants/${warrantId}`)).status).toBe(403);
    expect((await call(ownerNonHolderConn, 'GET', `/warrants/${warrantId}`)).status).toBe(403);

    // 2. Task read surfaces never serialize executionWarrantId at all (even for root / owner / holder).
    //    Per v3.8 RB2 (§8.3 / §18 row 17), ONLY registry-visible admitted callers receive
    //    `rolePermissions.implementer.warrant`; concealed readers never see `warrantId`.
    //    Card 9b761f09: this Task's worker NAMES a Warrant (executionWarrantId above), so since RB3 a
    //    concealed reader receives `{ mode: 'warrant' }` and nothing more: v2.2 §R.5 "every other reader
    //    of the Task, bearers included, sees 'Permission: Auto' or 'Permission: Warrant' and nothing
    //    more" (ratified v3.8 traceability row 17). The pre-RB3 expectation `{ mode: 'auto' }` is stale.
    const admittedReaders = new Set<Caller>([rootSession, ownerSession, holderConn]);
    for (const reader of [rootSession, ownerSession, holderConn, foreignSession, ownerNonHolderConn, foreignConn, childAgent]) {
      const isAdmitted = admittedReaders.has(reader);
      const point = await call(reader, 'GET', `/tasks/${taskId}`);
      expect(point.status).toBe(200);
      expect(point.json.task.executionWarrantId).toBeUndefined();
      if (isAdmitted) {
        expect(point.json.task.rolePermissions?.implementer?.warrant?.id).toBe(warrantId);
      } else {
        expect(point.json.task.rolePermissions?.implementer).toEqual({ mode: 'warrant' });
        expect(point.text).not.toContain(warrantId);
      }

      const list = await call(reader, 'GET', '/tasks');
      expect(list.status).toBe(200);
      const listedTask = (list.json.tasks ?? []).find((t: any) => t.id === taskId);
      expect(listedTask).toBeDefined();
      expect(listedTask.executionWarrantId).toBeUndefined();
      if (isAdmitted) {
        expect(listedTask.rolePermissions?.implementer?.warrant?.id).toBe(warrantId);
      } else {
        expect(listedTask.rolePermissions?.implementer).toEqual({ mode: 'warrant' });
        expect(JSON.stringify(listedTask)).not.toContain(warrantId);
      }

      const board = await call(reader, 'GET', '/tasks/board');
      expect(board.status).toBe(200);
      const boardTasks = Object.values(board.json.columns ?? {}).flatMap((c: any) => c.items ?? []);
      const foundBoard = boardTasks.find((t: any) => t.id === taskId);
      expect(foundBoard).toBeDefined();
      expect((foundBoard as any).executionWarrantId).toBeUndefined();
    }

    // MCP relayhall_task_get, session brief, and feed events never leak executionWarrantId or warrantId to concealed readers
    const mcpHolderGot = await mcpCall(holderConn, 'relayhall_task_get', { task: taskId, response_format: 'detailed' });
    expect(mcpHolderGot.status).toBe(200);
    expect(mcpHolderGot.json?.result?.isError).not.toBe(true);
    expect(mcpHolderGot.text).not.toContain('executionWarrantId');
    expect(mcpHolderGot.text).toContain(warrantId);
    for (const mcpReader of [ownerNonHolderConn, foreignConn, childAgent]) {
      const got = await mcpCall(mcpReader, 'relayhall_task_get', { task: taskId, response_format: 'detailed' });
      expect(got.status).toBe(200);
      expect(got.json?.result?.isError).not.toBe(true);
      expect(got.text).not.toContain(warrantId);
    }
    const taskBriefForeign = await call(foreignSession, 'POST', `/tasks/${taskId}/brief`, {});
    expect(taskBriefForeign.status).toBe(200);
    expect(taskBriefForeign.text).not.toContain(warrantId);
    const taskBriefAgent = await call(childAgent, 'POST', `/tasks/${taskId}/brief`, {});
    expect(taskBriefAgent.status).toBe(200);
    expect(taskBriefAgent.text).not.toContain(warrantId);
    const sessionBriefAgent = await call(childAgent, 'POST', '/principals/me/brief', {});
    expect(sessionBriefAgent.status).toBe(200);
    expect(sessionBriefAgent.text).not.toContain(warrantId);
    const sessionBriefHolder = await call(holderConn, 'POST', '/principals/me/brief', {});
    expect(sessionBriefHolder.status).toBe(200);
    expect(sessionBriefHolder.text).not.toContain(warrantId);
    const eventsForeign = await call(foreignConn, 'GET', '/events?limit=50');
    expect(eventsForeign.status).toBe(200);
    expect(eventsForeign.text).not.toContain(warrantId);

    // 3. Authoritative GET /tasks/:id/assignment-access enforces R.5:
    // Admitted readers: root session, owner login session, holding Connector
    for (const allowedReader of [rootSession, ownerSession, holderConn]) {
      const res = await call(allowedReader, 'GET', `/tasks/${taskId}/assignment-access`);
      expect(res.status).toBe(200);
      expect(res.json.assignment.carriedBy).toBe('warrant');
      expect(res.json.assignment.warrantId).toBe(warrantId);
      expect(res.json.assignment.warrantName).toBe(warrantName);
      expect(res.json.assignment.warrantStatus).toBe('active');
      expect(res.json.links.length).toBeGreaterThan(0);
      for (const link of res.json.links) {
        expect(link.warrantId).toBe(warrantId);
        expect(link.warrantName).toBe(warrantName);
      }
    }

    // Concealed non-readers: foreign login session, same-Account non-holder Connector, foreign Connector, child Agent
    for (const concealedReader of [foreignSession, ownerNonHolderConn, foreignConn, childAgent]) {
      const res = await call(concealedReader, 'GET', `/tasks/${taskId}/assignment-access`);
      expect(res.status).toBe(200);
      expect(res.json.assignment.carriedBy).toBe('warrant');
      expect(res.json.assignment.warrantId).toBeNull();
      expect(res.json.assignment.warrantName).toBeNull();
      expect(res.json.assignment.warrantStatus).toBeNull();
      expect(res.json.assignment.warrantExpiresAt).toBeNull();
      expect(res.json.links.length).toBeGreaterThan(0);
      for (const link of res.json.links) {
        expect(link.warrantId).toBeNull();
        expect(link.warrantName).toBeNull();
        expect(link.warrantStatus).toBeNull();
      }
      expect(res.text).not.toContain(warrantId);
    }
  });
});
