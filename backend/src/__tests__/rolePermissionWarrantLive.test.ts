/**
 * RB3 — Execution Options v3.8 §8.3, §8.2, §18 rows 16-17 (live PG16 suite):
 *   1. Migration 229 adds task_role_profiles.warrant_id, replays 3x idempotently,
 *      and NEVER inherits Warrants from scope defaults or Blueprints (new Tasks start Auto).
 *   2. Strict role-specific Warrant filtering & concealment (`GET /tasks/:id/role-warrants`,
 *      `PATCH /tasks/:id`, `PATCH /tasks/:id/roles`):
 *        - Shepherd: own Connector principal ONLY + `tasks:shepherd` scope ceiling + covers Task
 *        - Verifier: own Connector principal ONLY + `tasks:verify` / unbounded + covers Task
 *        - Worker: own Connector OR parent service Account + covers Task + R3 cap
 *        - Foreign/hidden Warrants return `404 WARRANT_NOT_FOUND`
 *   3. Who may pick a Warrant (`§8.3`):
 *        - Shepherd Warrant requires Account/Project Owner or Admin (`403 OWNER_OR_ADMIN_REQUIRED`)
 *        - Verifier Warrant allowed for Owner or Task's current Shepherd (`§8.3`), refused for Agents
 *   4. Mint honoring & no silent Auto fallback (`§18 row 17`) + strict §R.5 concealment:
 *        - Named Warrant used by unnamed warrant-mint even when 2+ Warrants cover the Task
 *        - Different Warrant refused `409 ROLE_WARRANT_MISMATCH`; approval mint refused `409 ROLE_WARRANT_REQUIRED`
 *        - Revoked/suspended/expired named Warrant still reads `{ mode: 'warrant', warrant: { status } }`
 *          for visible callers, `{ mode: 'warrant' }` only (and redacted `roleProfiles.*.warrantId`)
 *          for concealed readers on REST + MCP, and fails closed at mint (never falls back to Auto)
 *   5. Who-change reset to Auto (`§8.2`, `§18 row 16`):
 *        - Changing worker, Shepherd, or Verifier Connector or clearing to Person/null resets
 *          the named Warrant back to Auto and returns `WHO_CHANGED_PERMISSION_AUTO` cleared + warning.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:role-permission-warrant`).
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('rolePermissionWarrantLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for RB3 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'rb3-warrant-live-jwt-0123456789',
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
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { warrantService } = require('../services/WarrantService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(150_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const MIG_229_PATH = path.join(REPO, 'backend', 'src', 'migrations', '229_role_profile_warrants.sql');
const MIG_263_PATH = path.join(REPO, 'backend', 'src', 'migrations', '263_unified_role_groups_and_default_warrants.sql');

let server: http.Server;
let origin = '';
let seq = 0;
const tag = (): string => `${Date.now().toString(36)}-${++seq}`;
const key = (): string => `rb3-${crypto.randomUUID()}`;

interface HumanCaller {
  id: string;
  handle: string;
  cookieHeader: Record<string, string>;
}

interface ConnectorCaller {
  serviceId: string;
  principalId: string;
  bearer: Record<string, string>;
}

let rootOwner: HumanCaller;
let bobUser: HumanCaller;
let stranger: HumanCaller;

let serviceAcctId: string;
let implConnA: ConnectorCaller;
let implConnB: ConnectorCaller;
let shepConnA: ConnectorCaller;
let shepConnB: ConnectorCaller;
let verConnA: ConnectorCaller;
let foreignConn: ConnectorCaller;

let projectId: string;
let phaseId: string;

const SIMPLE_DESC = {
  schemaVersion: 1,
  options: [
    { key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'fast', label: 'Fast' }] },
  ],
  units: [],
};

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      ...headers,
      ...(method !== 'GET' ? { 'Idempotency-Key': key() } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json };
}

async function mcpCall(headers: Record<string, string>, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Connection: 'close',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  const line = text.split('\n').find((l) => l.startsWith('data: '));
  if (line) return JSON.parse(line.slice(6));
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<HumanCaller> {
  const handle = `rb3-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return { id, handle, cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}

async function makeConnector(
  prefix: string,
  parentId: string,
  scopes: string[],
  selectability: 'shared' | 'owner_only' = 'shared',
): Promise<ConnectorCaller> {
  const handle = `rb3-${prefix}-${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, $3::jsonb) RETURNING id`,
    [handle, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(pRes.rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version, selectability)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 1, $4)`,
    [serviceId, handle, principalId, selectability],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify(SIMPLE_DESC), crypto.createHash('sha256').update(JSON.stringify(SIMPLE_DESC)).digest('hex')],
  );
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, $2, $3, $3)`,
    [serviceId, selectability === 'shared' ? 'everyone' : 'restricted', rootOwner.id],
  );
  const cred = await principalService.issueCredential(
    { principalId, scopes, label: `rb3-cred-${tag()}`, transport: 'any' },
    { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'system' as const },
  );
  return { serviceId, principalId, bearer: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function createWarrant(opts: {
  name: string;
  holderPrincipalId: string;
  ceilingScopes: string[] | null;
  anchorType?: 'project' | 'phase' | 'task';
  anchorId?: string;
  ceilingRules?: Array<{ resourceType: string; selectorForm: string; selectorIds: string[]; verbs: string[] }>;
}): Promise<string> {
  const anchorType = opts.anchorType ?? 'project';
  const anchorId = opts.anchorId ?? projectId;
  const w = await warrantService.create(
    {
      name: opts.name,
      holderPrincipalId: opts.holderPrincipalId,
      ceilingRules: opts.ceilingRules ?? (
        anchorType === 'project'
          ? [
              { resourceType: 'project', selectorForm: 'exact', selectorIds: [anchorId], verbs: ['read', 'write'] },
              { resourceType: 'phase', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read', 'write'] },
              { resourceType: 'task', selectorForm: 'all-of-type', selectorIds: [], verbs: ['read', 'write'] },
            ]
          : [{ resourceType: anchorType, selectorForm: 'exact', selectorIds: [anchorId], verbs: ['read', 'write'] }]
      ),
      ceilingScopes: opts.ceilingScopes,
      anchors: [{ anchorType, anchorId }],
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
    { principalId: rootOwner.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
    { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'system' },
  );
  return String(w.id);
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

  rootOwner = await makeHuman('admin', 'root');
  bobUser = await makeHuman('user', 'bob');
  stranger = await makeHuman('user', 'stranger');

  const acctRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('service', $1, $1, 'active', 'user') RETURNING id`,
    [`rb3-acct-${tag()}`],
  );
  serviceAcctId = String(acctRes.rows[0].id);

  const ALL_SCOPES = [
    'projects:read', 'projects:write', 'tasks:read', 'tasks:write', 'tasks:claim',
    'tasks:finish', 'tasks:shepherd', 'tasks:verify', 'services:read', 'services:invoke',
    'reports:read', 'reports:write', 'agents:mint', 'approval.request',
  ];
  implConnA = await makeConnector('impl-a', serviceAcctId, ALL_SCOPES);
  implConnB = await makeConnector('impl-b', rootOwner.id, ALL_SCOPES);
  shepConnA = await makeConnector('shep-a', rootOwner.id, ALL_SCOPES);
  shepConnB = await makeConnector('shep-b', rootOwner.id, ALL_SCOPES);
  verConnA = await makeConnector('ver-a', rootOwner.id, ALL_SCOPES);
  foreignConn = await makeConnector('foreign', stranger.id, ALL_SCOPES);

  const projRes = await pool.query(
    `INSERT INTO projects (name, description, owner_principal_id, default_verifier_principal_id)
     VALUES ($1, 'RB3', $2, $3) RETURNING id`,
    [`RB3 Project ${tag()}`, rootOwner.id, verConnA.principalId],
  );
  projectId = String(projRes.rows[0].id);
  const phRes = await pool.query(
    `INSERT INTO phases (project_id, name) VALUES ($1, $2) RETURNING id`,
    [projectId, `RB3 Phase ${tag()}`],
  );
  phaseId = String(phRes.rows[0].id);

  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1, 'project', $2, 'read', $3),
            ('principal', $1, 'project', $2, 'write', $3),
            ('principal', $4, 'project', $2, 'read', $3),
            ('principal', $4, 'project', $2, 'write', $3)`,
    [bobUser.id, projectId, rootOwner.id, stranger.id],
  );
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Execution Options v3.8 RB3 — Live PostgreSQL 16 Suite (§8.3, §8.2, §18 rows 16-17)', () => {
  test('1. Migrations 229+263 replay idempotently, and Project/Phase defaults persist Warrants, enforce holder/scope/anchor/concealment, and inherit to new Tasks', async () => {
    const sql229 = fs.readFileSync(MIG_229_PATH, 'utf8');
    const sql263 = fs.readFileSync(MIG_263_PATH, 'utf8');
    const colRes = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'task_role_profiles' AND column_name = 'warrant_id'`,
    );
    expect(colRes.rows).toHaveLength(1);
    const scopeColRes = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'scope_default_role_profiles' AND column_name = 'warrant_id'`,
    );
    expect(scopeColRes.rows).toHaveLength(1);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql229);
      await client.query(sql263);
      await client.query(sql263);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    const wShep = await createWarrant({
      name: 'Shep Default Warrant',
      holderPrincipalId: shepConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:shepherd'],
    });
    const wWrongRole = await createWarrant({
      name: 'Worker Only Warrant',
      holderPrincipalId: shepConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
    });
    const wImpl = await createWarrant({
      name: 'Impl Phase Warrant',
      holderPrincipalId: implConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
      anchorType: 'phase',
      anchorId: phaseId,
    });

    let projRev = String((await pool.query('SELECT revision FROM projects WHERE id = $1', [projectId])).rows[0].revision);
    const setDefaultShep = await rest(
      { ...rootOwner.cookieHeader, 'If-Match': projRev },
      'PUT',
      `/projects/${projectId}/default-shepherd`,
      { principalId: shepConnA.principalId },
    );
    expect(setDefaultShep.status).toBe(200);
    projRev = String(setDefaultShep.body.project.revision);

    // Wrong-scope warrant for Shepherd is refused 403
    const badScope = await rest(
      { ...rootOwner.cookieHeader, 'If-Match': projRev },
      'PUT',
      `/projects/${projectId}/default-role-profiles/shepherd`,
      { serviceId: shepConnA.serviceId, warrantId: wWrongRole },
    );
    expect(badScope.status).toBe(403);
    expect(badScope.body?.code).toBe('SHEPHERD_WARRANT_SCOPE_REQUIRED');

    // Valid Shepherd Warrant on Project default persists & reloads with metadata
    const okProjDefault = await rest(
      { ...rootOwner.cookieHeader, 'If-Match': projRev },
      'PUT',
      `/projects/${projectId}/default-role-profiles/shepherd`,
      { serviceId: shepConnA.serviceId, warrantId: wShep },
    );
    expect(okProjDefault.status).toBe(200);
    expect(okProjDefault.body.profile?.warrantId).toBe(wShep);
    expect(okProjDefault.body.profile?.warrant?.name).toBe('Shep Default Warrant');

    // Phase Default Worker Connector + Phase-anchored Warrant
    let phaseRev = String((await pool.query('SELECT revision FROM phases WHERE id = $1', [phaseId])).rows[0].revision);
    const setPhaseWorker = await rest(
      { ...rootOwner.cookieHeader, 'If-Match': phaseRev },
      'PUT',
      `/phases/${phaseId}/default-worker`,
      { principalId: implConnA.principalId },
    );
    expect(setPhaseWorker.status).toBe(200);
    phaseRev = String(setPhaseWorker.body.phase.revision);

    const okPhaseDefault = await rest(
      { ...rootOwner.cookieHeader, 'If-Match': phaseRev },
      'PUT',
      `/phases/${phaseId}/default-role-profiles/implementer`,
      { serviceId: implConnA.serviceId, warrantId: wImpl },
    );
    expect(okPhaseDefault.status).toBe(200);
    expect(okPhaseDefault.body.profile?.warrantId).toBe(wImpl);

    const readProjDefaults = await rest(rootOwner.cookieHeader, 'GET', `/projects/${projectId}/default-role-profiles`);
    expect(readProjDefaults.status).toBe(200);
    expect(readProjDefaults.body.profiles?.shepherd?.warrantId).toBe(wShep);
    const readPhaseDefaults = await rest(rootOwner.cookieHeader, 'GET', `/phases/${phaseId}/default-role-profiles`);
    expect(readPhaseDefaults.status).toBe(200);
    expect(readPhaseDefaults.body.profiles?.implementer?.warrantId).toBe(wImpl);

    // New Task created in Phase inherits BOTH the Phase Worker Warrant and Project Shepherd Warrant
    const created = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 Inherit Warrants ${tag()}`,
      project: projectId,
      phaseId,
    });
    expect(created.status).toBe(201);
    expect(created.body.task.rolePermissions?.implementer?.mode).toBe('warrant');
    expect(created.body.task.rolePermissions?.implementer?.warrant?.id).toBe(wImpl);
    expect(created.body.task.rolePermissions?.shepherd?.mode).toBe('warrant');
    expect(created.body.task.rolePermissions?.shepherd?.warrant?.id).toBe(wShep);
    expect(created.body.task.roleProfiles?.shepherd?.warrantId).toBe(wShep);

    // Clean up Test 1 defaults so subsequent tests start with a clean Project/Phase.
    await pool.query(`DELETE FROM scope_default_role_profiles WHERE (scope_type = 'project' AND scope_id = $1) OR (scope_type = 'phase' AND scope_id = $2)`, [projectId, phaseId]);
    await pool.query(`UPDATE projects SET default_shepherd_principal_id = NULL WHERE id = $1`, [projectId]);
    await pool.query(`UPDATE phases SET default_worker_principal_id = NULL WHERE id = $1`, [phaseId]);
  });

  test('2. Strict Shepherd & Verifier Warrant filtering, concealment (404), and role-warrants endpoint', async () => {
    const otherProjId = String((await pool.query(
      `INSERT INTO projects (name, description, owner_principal_id) VALUES ($1, 'Other', $2) RETURNING id`,
      [`RB3 Other ${tag()}`, rootOwner.id],
    )).rows[0].id);

    const taskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 Filters ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConnA.principalId,
      verifierPrincipalId: verConnA.principalId,
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);

    const wImplOwn = await createWarrant({
      name: 'Impl Own', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'],
    });
    const wImplParentAcct = await createWarrant({
      name: 'Impl ParentAcct', holderPrincipalId: serviceAcctId, ceilingScopes: ['tasks:read', 'tasks:write'],
    });
    const wShepValid = await createWarrant({
      name: 'Shep Valid', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd'],
    });
    const wShepNoScope = await createWarrant({
      name: 'Shep Missing Scope', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read'],
    });
    const wShepOutOfAnchor = await createWarrant({
      name: 'Shep Outside Anchor', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd'],
      anchorType: 'project', anchorId: otherProjId,
    });
    const wVerValid = await createWarrant({
      name: 'Ver Valid', holderPrincipalId: verConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:verify'],
    });
    const wVerNoScope = await createWarrant({
      name: 'Ver Missing Scope', holderPrincipalId: verConnA.principalId, ceilingScopes: ['tasks:read'],
    });
    const wForeign = await createWarrant({
      name: 'Foreign Warrant', holderPrincipalId: foreignConn.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd', 'tasks:verify'],
    });

    // Eligible warrants list obeys strict per-role filters.
    const rwRoot = await rest(rootOwner.cookieHeader, 'GET', `/tasks/${taskId}/role-warrants`);
    expect(rwRoot.status).toBe(200);
    expect(rwRoot.body.warrants.implementer.map((w: any) => w.id)).toEqual(expect.arrayContaining([wImplOwn, wImplParentAcct]));
    const shepWarrantIds = rwRoot.body.warrants.shepherd.map((w: any) => w.id);
    expect(shepWarrantIds).toContain(wShepValid);
    for (const excluded of [wShepNoScope, wShepOutOfAnchor, wImplOwn, wImplParentAcct, wVerValid, wVerNoScope, wForeign]) {
      expect(shepWarrantIds).not.toContain(excluded);
    }
    expect(rwRoot.body.warrants.verifier.map((w: any) => w.id)).toEqual([wVerValid]);

    // Concealed caller sees empty eligible lists (never leaks existence).
    const rwStranger = await rest(stranger.cookieHeader, 'GET', `/tasks/${taskId}/role-warrants`);
    expect(rwStranger.status).toBe(200);
    expect(rwStranger.body.warrants).toEqual({ implementer: [], shepherd: [], verifier: [] });

    // Refusals on invalid Shepherd / Verifier Warrant selections:
    const badShepScope = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { shepherd: { warrantId: wShepNoScope } },
    });
    expect(badShepScope.status).toBe(403);
    expect(badShepScope.body?.code).toBe('SHEPHERD_WARRANT_SCOPE_REQUIRED');

    const badShepAnchor = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { shepherd: { warrantId: wShepOutOfAnchor } },
    });
    expect(badShepAnchor.status).toBe(409);
    expect(badShepAnchor.body?.code).toBe('WARRANT_DOES_NOT_CONTAIN_TASK');

    const badShepHolder = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { shepherd: { warrantId: wImplParentAcct } },
    });
    expect(badShepHolder.status).toBe(409);
    expect(badShepHolder.body?.code).toBe('WARRANT_HOLDER_MISMATCH');

    const badVerScope = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { verifier: { warrantId: wVerNoScope } },
    });
    expect(badVerScope.status).toBe(403);
    expect(badVerScope.body?.code).toBe('VERIFIER_WARRANT_SCOPE_REQUIRED');

    // Foreign warrant concealed as 404 WARRANT_NOT_FOUND to bobUser.
    const foreignPick = await rest(bobUser.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { verifier: { warrantId: wForeign } },
    });
    expect(foreignPick.status).toBe(404);
    expect(foreignPick.body?.code).toBe('WARRANT_NOT_FOUND');

    // Valid Shepherd & Verifier Warrant selections succeed.
    const okBoth = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: {
        shepherd: { warrantId: wShepValid },
        verifier: { warrantId: wVerValid },
      },
    });
    expect(okBoth.status).toBe(200);
    expect(okBoth.body.task.rolePermissions.shepherd).toEqual({
      mode: 'warrant',
      warrant: expect.objectContaining({ id: wShepValid, status: 'active' }),
    });
    expect(okBoth.body.task.rolePermissions.verifier).toEqual({
      mode: 'warrant',
      warrant: expect.objectContaining({ id: wVerValid, status: 'active' }),
    });
  });

  test('3. §8.3 Who may pick a Warrant: Shepherd requires Owner/Admin; Verifier allowed for Owner & current Shepherd', async () => {
    const taskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 WhoPicks ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConnA.principalId,
      verifierPrincipalId: verConnA.principalId,
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);

    const wShep = await createWarrant({
      name: 'Shep Pick', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd'],
    });
    const wVer = await createWarrant({
      name: 'Ver Pick', holderPrincipalId: verConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:verify'],
    });

    // Non-owner task-writer (bobUser) cannot pick Shepherd Warrant.
    const bobShepPick = await rest(bobUser.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { shepherd: { warrantId: wShep } },
    });
    expect(bobShepPick.status).toBe(403);
    expect(bobShepPick.body?.code).toBe('OWNER_OR_ADMIN_REQUIRED');

    const bobRolesShepPick = await rest(bobUser.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdWarrantId: wShep,
    });
    expect(bobRolesShepPick.status).toBe(403);

    // Task's current Shepherd Connector cannot pick its own Shepherd Warrant
    // (reaches handler through tasks:shepherd and is refused OWNER_OR_ADMIN_REQUIRED),
    // but CAN pick Verifier's Warrant on PATCH /tasks/:id/roles (§8.3).
    const shepSelfPick = await rest(shepConnA.bearer, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdWarrantId: wShep,
    });
    expect(shepSelfPick.status).toBe(403);
    expect(shepSelfPick.body?.code).toBe('OWNER_OR_ADMIN_REQUIRED');

    // Sibling Connector Shepherd cannot see Verifier's Warrant under v2.2 §R.5 (concealed 404).
    const shepBlindVerPick = await rest(shepConnA.bearer, 'PATCH', `/tasks/${taskId}/roles`, {
      verifierWarrantId: wVer,
    });
    expect(shepBlindVerPick.status).toBe(404);
    expect(shepBlindVerPick.body?.code).toBe('WARRANT_NOT_FOUND');

    // A Task's current non-owner Shepherd (bobUser) who CAN see the Verifier's Warrant
    // still cannot pick Shepherd's Warrant (403 OWNER_OR_ADMIN_REQUIRED),
    // but CAN pick Verifier's Warrant on PATCH /tasks/:id/roles (§8.3).
    const verConnBob = await makeConnector('ver-bob', bobUser.id, [
      'projects:read', 'tasks:read', 'tasks:verify', 'agents:mint',
    ]);
    const wVerBob = await createWarrant({
      name: 'Ver Bob Pick',
      holderPrincipalId: verConnBob.principalId,
      ceilingScopes: ['tasks:read', 'tasks:verify'],
    });
    const bobPhaseId = String((await pool.query(
      `INSERT INTO phases (project_id, name, default_verifier_principal_id) VALUES ($1, $2, $3) RETURNING id`,
      [projectId, `RB3 Bob Phase ${tag()}`, verConnBob.principalId],
    )).rows[0].id);
    const bobTask = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 Bob Shepherd ${tag()}`,
      project: projectId,
      phaseId: bobPhaseId,
      shepherdPrincipalId: bobUser.id,
      verifierPrincipalId: verConnBob.principalId,
    });
    expect(bobTask.status).toBe(201);
    const bobTaskId = String(bobTask.body.task.id);

    const bobAsShepPickShep = await rest(bobUser.cookieHeader, 'PATCH', `/tasks/${bobTaskId}/roles`, {
      shepherdWarrantId: wShep,
    });
    expect(bobAsShepPickShep.status).toBe(403);
    expect(bobAsShepPickShep.body?.code).toBe('OWNER_OR_ADMIN_REQUIRED');

    const shepVerPick = await rest(bobUser.cookieHeader, 'PATCH', `/tasks/${bobTaskId}/roles`, {
      verifierWarrantId: wVerBob,
    });
    expect(shepVerPick.status).toBe(200);
    expect(shepVerPick.body.task.rolePermissions.verifier.mode).toBe('warrant');
  });

  test('4. §18 row 17: mint honors named Warrant, refuses different Warrant & approval fallback, keeps revoked/expired visible (concealed to others) and fails closed', async () => {
    const wShep1 = await createWarrant({
      name: 'Shep Mint W1', holderPrincipalId: shepConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:shepherd'],
    });
    const wShep2 = await createWarrant({
      name: 'Shep Mint W2', holderPrincipalId: shepConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:shepherd'],
    });
    const wImpl1 = await createWarrant({
      name: 'Impl Mint W1', holderPrincipalId: implConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
    });
    const wImpl2 = await createWarrant({
      name: 'Impl Mint W2', holderPrincipalId: implConnA.principalId,
      ceilingScopes: ['tasks:read', 'tasks:write'],
    });

    const taskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 MintHonor ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConnA.principalId,
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
      executionWarrantId: wImpl1,
      roleProfiles: { shepherd: { warrantId: wShep1 } },
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);

    // Unnamed warrant-mint for shepherd MUST pick wShep1 (even though wShep2 also covers Task!).
    const shepMint = await rest(shepConnA.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'shepherd',
      requestedScopes: ['tasks:read', 'tasks:shepherd'],
    });
    expect(shepMint.status).toBe(201);
    expect(shepMint.body.selectedWarrantId).toBe(wShep1);

    const diffShepMint = await rest(shepConnA.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      warrantId: wShep2,
      role: 'shepherd',
      requestedScopes: ['tasks:read', 'tasks:shepherd'],
    });
    expect(diffShepMint.status).toBe(409);
    expect(diffShepMint.body?.code).toBe('ROLE_WARRANT_MISMATCH');

    // Different Warrant wImpl2 refused 409 ROLE_WARRANT_MISMATCH.
    const diffMint = await rest(implConnA.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      warrantId: wImpl2,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect(diffMint.status).toBe(409);
    expect(diffMint.body?.code).toBe('ROLE_WARRANT_MISMATCH');

    // Approval path fallback refused 409 ROLE_WARRANT_REQUIRED when role names a Warrant.
    const approvalFallback = await rest(implConnA.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      via: 'approval',
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect(approvalFallback.status).toBe(409);
    expect(approvalFallback.body?.code).toBe('ROLE_WARRANT_REQUIRED');

    // Concealment check (§18 row 17 / v2.2 §R.5):
    // - rootOwner (visible) sees mode:'warrant' + warrant identity.
    // - shepConnA (holder of wShep1, NOT wImpl1) sees wShep1 identity and ONLY { mode:'warrant' } for implementer + redacted warrantId.
    // - bobUser (cannot see root-owned Warrants in registry) sees ONLY { mode:'warrant' } and roleProfiles.*.warrantId === null on REST & MCP!
    const getShep = await rest(shepConnA.bearer, 'GET', `/tasks/${taskId}`);
    expect(getShep.status).toBe(200);
    expect(getShep.body.task.rolePermissions.shepherd).toEqual({
      mode: 'warrant',
      warrant: expect.objectContaining({ id: wShep1 }),
    });
    expect(getShep.body.task.rolePermissions.implementer).toEqual({ mode: 'warrant' });
    expect(getShep.body.task.roleProfiles?.implementer?.warrantId ?? null).toBeNull();

    const getBob = await rest(bobUser.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(getBob.status).toBe(200);
    expect(getBob.body.task.rolePermissions.shepherd).toEqual({ mode: 'warrant' });
    expect(getBob.body.task.roleProfiles?.shepherd?.warrantId ?? null).toBeNull();

    const listBob = await rest(bobUser.cookieHeader, 'GET', `/tasks?project=${projectId}`);
    expect(listBob.status).toBe(200);
    const listed = listBob.body.tasks.find((t: any) => t.id === taskId);
    expect(listed.rolePermissions.shepherd).toEqual({ mode: 'warrant' });
    expect(listed.roleProfiles?.shepherd?.warrantId ?? null).toBeNull();

    const mcpShepConcise = await mcpCall(shepConnA.bearer, 'relayhall_task_get', { task: taskId, response_format: 'concise' });
    const mcpShepText = String(mcpShepConcise?.result?.content?.[0]?.text ?? '');
    expect(mcpShepText).toContain(`shepherd: Warrant (warrant ${wShep1}, status active)`);
    expect(mcpShepText).toContain('implementer: Warrant');
    expect(mcpShepText).not.toContain(wImpl1);

    const mcpImplConcise = await mcpCall(implConnA.bearer, 'relayhall_task_get', { task: taskId, response_format: 'concise' });
    const mcpImplText = String(mcpImplConcise?.result?.content?.[0]?.text ?? '');
    expect(mcpImplText).toContain('shepherd: Warrant');
    expect(mcpImplText).not.toContain(wShep1);

    const mcpImplDetailed = await mcpCall(implConnA.bearer, 'relayhall_task_get', { task: taskId, response_format: 'detailed' });
    const mcpImplJson = JSON.parse(String(mcpImplDetailed?.result?.content?.[0]?.text ?? '{}'));
    expect(mcpImplJson?.task?.rolePermissions?.shepherd).toEqual({ mode: 'warrant' });
    expect(mcpImplJson?.task?.roleProfiles?.shepherd?.warrantId ?? null).toBeNull();

    // Revoke wShep1 & expire wImpl1: read STILL shows { mode: 'warrant', warrant: { status: 'revoked' | 'expired' } },
    // NEVER falls back to Auto, and mint FAILS CLOSED (409 WARRANT_REVOKED / WARRANT_EXPIRED)!
    await warrantService.revoke(
      wShep1,
      'rb3 revoke check',
      { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'session' },
      async (rows: any[]) => rows,
      { acknowledgeDependents: true },
    );
    await pool.query(`UPDATE warrants SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [wImpl1]);

    const afterDead = await rest(rootOwner.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(afterDead.status).toBe(200);
    expect(afterDead.body.task.rolePermissions.shepherd).toEqual({
      mode: 'warrant',
      warrant: expect.objectContaining({ id: wShep1, status: 'revoked' }),
    });
    expect(afterDead.body.task.rolePermissions.implementer).toEqual({
      mode: 'warrant',
      warrant: expect.objectContaining({ id: wImpl1, status: 'expired' }),
    });

    const mintRevokedShep = await rest(shepConnA.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'shepherd',
      requestedScopes: ['tasks:read', 'tasks:shepherd'],
    });
    expect(mintRevokedShep.status).toBe(409);
    expect(mintRevokedShep.body?.code).toBe('WARRANT_REVOKED');

    const mintExpiredImpl = await rest(implConnA.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect(mintExpiredImpl.status).toBe(409);
    expect(mintExpiredImpl.body?.code).toBe('WARRANT_EXPIRED');
  });

  test('5. §8.2 / §18 row 16: changing Who to another Connector or Person/null resets named Warrant to Auto with cleared + warning', async () => {
    const wImpl = await createWarrant({
      name: 'Reset Impl', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'],
    });
    const wShep = await createWarrant({
      name: 'Reset Shep', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd'],
    });
    const wVer = await createWarrant({
      name: 'Reset Ver', holderPrincipalId: verConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:verify'],
    });

    const taskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 Reset ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConnA.principalId,
      verifierPrincipalId: verConnA.principalId,
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
      executionWarrantId: wImpl,
      roleProfiles: {
        shepherd: { warrantId: wShep },
        verifier: { serviceId: verConnA.serviceId, warrantId: wVer },
      },
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);

    // Swap Worker Connector A -> B without executionWarrantId: resets worker permission to Auto!
    const swapImpl = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: implConnB.serviceId, options: { mode: 'fast' } },
    });
    expect(swapImpl.status).toBe(200);
    expect(swapImpl.body.task.rolePermissions.implementer.mode).toBe('auto');
    expect(swapImpl.body.task.roleProfiles?.implementer?.warrantId ?? null).toBeNull();
    expect(swapImpl.body.cleared).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'implementer', field: 'executionWarrantId', reason: 'WHO_CHANGED_PERMISSION_AUTO' }),
      ]),
    );

    // Swap Shepherd Connector A -> B: resets shepherd permission to Auto!
    const swapShep = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: shepConnB.principalId,
    });
    expect(swapShep.status).toBe(200);
    expect(swapShep.body.task.rolePermissions.shepherd.mode).toBe('auto');
    expect(swapShep.body.task.roleProfiles?.shepherd?.warrantId ?? null).toBeNull();
    expect(swapShep.body.cleared).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'shepherd', field: 'executionWarrantId', reason: 'WHO_CHANGED_PERMISSION_AUTO' }),
      ]),
    );

    // Swap Verifier Connector A -> Person (follow=true): resets verifier permission to Auto!
    const swapVer = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles?follow=true`, {
      verifierPrincipalId: bobUser.id,
    });
    expect(swapVer.status).toBe(200);
    expect(swapVer.body.task.roleProfiles?.verifier?.warrantId ?? null).toBeNull();
    expect(swapVer.body.cleared).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'verifier', field: 'executionWarrantId', reason: 'WHO_CHANGED_PERMISSION_AUTO' }),
      ]),
    );
  });

  // ---- Card ad038133 round 2 (Verifier Report 5b3e1c2c): B2, B3, B4 ----
  const implTrpWarrant = async (taskId: string, role = 'implementer'): Promise<string | null> => {
    const r = await pool.query(
      `SELECT warrant_id::text AS w FROM task_role_profiles WHERE task_id = $1::uuid AND role = $2`,
      [taskId, role],
    );
    return r.rows[0]?.w ? String(r.rows[0].w) : null;
  };

  test('6. ad038133 B2: an implementer Warrant sent without serviceId is validated like the Shepherd and Verifier picks; a refused pick writes nothing', async () => {
    const wImpl = await createWarrant({ name: 'B2 Impl', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'] });
    const wImpl2 = await createWarrant({ name: 'B2 Impl 2', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'] });
    const wDead = await createWarrant({ name: 'B2 Dead', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'] });
    const wOtherHolder = await createWarrant({ name: 'B2 Shep held', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd'] });
    const otherProject = String((await pool.query(
      `INSERT INTO projects (name, description, owner_principal_id) VALUES ($1, 'B2', $2) RETURNING id`,
      [`B2 Other ${tag()}`, rootOwner.id],
    )).rows[0].id);
    const wOutside = await createWarrant({
      name: 'B2 Outside', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'],
      anchorType: 'project', anchorId: otherProject,
    });
    await warrantService.revoke(
      wDead, 'b2 dead', { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'session' },
      async (rows: any[]) => rows, { acknowledgeDependents: true },
    );

    const taskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 B2 ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
      executionWarrantId: wImpl,
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    expect(await implTrpWarrant(taskId)).toBe(wImpl);

    // The hole the Verifier found: a role-profile Warrant beside an assignment that carries no (or another)
    // Warrant was stored as sent. On create:
    const createWith = (body: Record<string, unknown>) => rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 B2 create ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
      ...body,
    });
    const tasksBefore = Number((await pool.query('SELECT count(*)::int AS n FROM tasks WHERE project_id = $1', [projectId])).rows[0].n);
    const twoWarrants = await createWith({ executionWarrantId: wImpl, roleProfiles: { implementer: { warrantId: wImpl2 } } });
    expect(twoWarrants.status).toBe(422);
    expect(twoWarrants.body?.code).toBe('ROLE_PROFILE_ASSIGNMENT_CONFLICT');
    for (const [w, status, code] of [
      [crypto.randomUUID(), 404, 'WARRANT_NOT_FOUND'],
      [wOtherHolder, 409, 'WARRANT_HOLDER_MISMATCH'],
      [wDead, 409, 'WARRANT_NOT_LIVE'],
      [wOutside, 409, 'WARRANT_DOES_NOT_CONTAIN_TASK'],
    ] as const) {
      const refused = await createWith({ roleProfiles: { implementer: { warrantId: w } } });
      expect({ w, status: refused.status, code: refused.body?.code }).toEqual({ w, status, code });
    }
    expect(Number((await pool.query('SELECT count(*)::int AS n FROM tasks WHERE project_id = $1', [projectId])).rows[0].n)).toBe(tasksBefore);
    const createdOk = await createWith({ roleProfiles: { implementer: { warrantId: wImpl2 } } });
    expect(createdOk.status).toBe(201);
    expect(await implTrpWarrant(String(createdOk.body.task.id))).toBe(wImpl2);

    // And on update, beside an explicit executionWarrantId:
    const patchTwo = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
      executionWarrantId: wImpl,
      roleProfiles: { implementer: { warrantId: wOtherHolder } },
    });
    expect(patchTwo.status).toBe(422);
    expect(patchTwo.body?.code).toBe('ROLE_PROFILE_ASSIGNMENT_CONFLICT');
    expect(await implTrpWarrant(taskId)).toBe(wImpl);

    const pick = (warrantId: string) => rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { implementer: { warrantId } },
    });

    const unknown = await pick(crypto.randomUUID());
    expect(unknown.status).toBe(404);
    expect(unknown.body?.code).toBe('WARRANT_NOT_FOUND');
    expect(await implTrpWarrant(taskId)).toBe(wImpl);

    const wrongHolder = await pick(wOtherHolder);
    expect(wrongHolder.status).toBe(409);
    expect(wrongHolder.body?.code).toBe('WARRANT_HOLDER_MISMATCH');
    expect(await implTrpWarrant(taskId)).toBe(wImpl);

    const dead = await pick(wDead);
    expect(dead.status).toBe(409);
    expect(dead.body?.code).toBe('WARRANT_NOT_LIVE');
    expect(await implTrpWarrant(taskId)).toBe(wImpl);

    const outside = await pick(wOutside);
    expect(outside.status).toBe(409);
    expect(outside.body?.code).toBe('WARRANT_DOES_NOT_CONTAIN_TASK');
    expect(await implTrpWarrant(taskId)).toBe(wImpl);

    // A stranger cannot see a root-held Warrant: concealed exactly like a missing one.
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'task', $2, 'write', $3) ON CONFLICT DO NOTHING`,
      [stranger.id, taskId, rootOwner.id],
    );
    const strangerPick = await rest(stranger.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      roleProfiles: { implementer: { warrantId: wImpl2 } },
    });
    expect([403, 404]).toContain(strangerPick.status);
    expect(await implTrpWarrant(taskId)).toBe(wImpl);

    // The valid pick (held by the implementer's Connector, live, covering the Task) is stored.
    const ok = await pick(wImpl2);
    expect(ok.status).toBe(200);
    expect(await implTrpWarrant(taskId)).toBe(wImpl2);
  });

  test('7. ad038133 B3: a Who change never writes the previous Warrant id into the timeline, the feed or the PATCH answer', async () => {
    const wImpl = await createWarrant({ name: 'B3 Impl', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'] });
    const wShep = await createWarrant({ name: 'B3 Shep', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd'] });
    const taskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 B3 ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConnA.principalId,
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
      executionWarrantId: wImpl,
      roleProfiles: { shepherd: { warrantId: wShep } },
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);

    const swapImpl = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: implConnB.serviceId, options: { mode: 'fast' } },
    });
    expect(swapImpl.status).toBe(200);
    const implItem = (swapImpl.body.cleared ?? []).find((c: any) => c.role === 'implementer' && c.field === 'executionWarrantId');
    expect(implItem).toEqual({ role: 'implementer', field: 'executionWarrantId', reason: 'WHO_CHANGED_PERMISSION_AUTO' });
    expect(JSON.stringify(swapImpl.body.cleared)).not.toContain(wImpl);

    const swapShep = await rest(rootOwner.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: shepConnB.principalId,
    });
    expect(swapShep.status).toBe(200);
    const shepItem = (swapShep.body.cleared ?? []).find((c: any) => c.role === 'shepherd' && c.field === 'executionWarrantId');
    expect(shepItem).toEqual({ role: 'shepherd', field: 'executionWarrantId', reason: 'WHO_CHANGED_PERMISSION_AUTO' });
    expect(JSON.stringify(swapShep.body.cleared)).not.toContain(wShep);

    const stream = await pool.query(
      `SELECT event_type, metadata FROM task_stream_entries WHERE task_id = $1::uuid ORDER BY created_at`,
      [taskId],
    );
    const clearedEntries = stream.rows.filter((r: any) => Array.isArray(r.metadata?.cleared)
      && r.metadata.cleared.some((c: any) => c.field === 'executionWarrantId'));
    expect(clearedEntries.length).toBeGreaterThan(0);
    const streamText = JSON.stringify(stream.rows);
    expect(streamText).not.toContain(wImpl);
    expect(streamText).not.toContain(wShep);
  });

  test('8. ad038133 B4: revoking the Warrant and clearing the Connector also clear task_role_profiles.warrant_id and unit_inputs', async () => {
    // (a) Revoke: the auto-unassign clears the implementer row's Warrant with the Connector fields.
    const wRev = await createWarrant({ name: 'B4 Rev', holderPrincipalId: implConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:write'] });
    const taskRes = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 B4 revoke ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: implConnA.serviceId, options: { mode: 'fast' } },
      executionWarrantId: wRev,
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    await pool.query(
      `UPDATE task_role_profiles SET unit_inputs = '{"k":"v"}'::jsonb WHERE task_id = $1::uuid AND role = 'implementer'`,
      [taskId],
    );
    expect(await implTrpWarrant(taskId)).toBe(wRev);
    await warrantService.revoke(
      wRev, 'b4 revoke', { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'session' },
      async (rows: any[]) => rows, { acknowledgeDependents: true },
    );
    const afterRevoke = (await pool.query(
      `SELECT service_id, warrant_id, unit_inputs FROM task_role_profiles WHERE task_id = $1::uuid AND role = 'implementer'`,
      [taskId],
    )).rows[0];
    expect(afterRevoke.service_id).toBeNull();
    expect(afterRevoke.warrant_id).toBeNull();
    expect(afterRevoke.unit_inputs).toEqual({});

    // (b) Selectability clearing (reopen rule): the Shepherd's Connector is cleared, and its Warrant with it.
    const { connectorSelectabilityClearingService } = require('../services/ConnectorSelectabilityClearingService');
    const wShep = await createWarrant({ name: 'B4 Shep', holderPrincipalId: shepConnA.principalId, ceilingScopes: ['tasks:read', 'tasks:shepherd'] });
    const shepTask = await rest(rootOwner.cookieHeader, 'POST', '/tasks', {
      title: `RB3 B4 clear ${tag()}`,
      project: projectId,
      phaseId,
      shepherdPrincipalId: shepConnA.principalId,
      roleProfiles: { shepherd: { warrantId: wShep } },
    });
    expect(shepTask.status).toBe(201);
    const shepTaskId = String(shepTask.body.task.id);
    expect(await implTrpWarrant(shepTaskId, 'shepherd')).toBe(wShep);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await connectorSelectabilityClearingService.clearTaskConnectorNamingsOnReopen(client, shepTaskId, {
        actor: { principalId: rootOwner.id, handle: rootOwner.handle, authMethod: 'system' },
      });
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    const shepRow = (await pool.query(
      `SELECT t.shepherd_principal_id, trp.warrant_id
         FROM tasks t LEFT JOIN task_role_profiles trp ON trp.task_id = t.id AND trp.role = 'shepherd'
        WHERE t.id = $1::uuid`,
      [shepTaskId],
    )).rows[0];
    expect(shepRow.shepherd_principal_id).toBeNull();
    expect(shepRow.warrant_id ?? null).toBeNull();
  });
});
