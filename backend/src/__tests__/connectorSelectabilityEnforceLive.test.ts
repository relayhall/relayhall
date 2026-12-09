/**
 * SD-C2 (card 5069f32e): Connector selectability naming enforcement (T8),
 * concealment parity (T8c), claim/arm/mint/lease/wake/auth re-checks (T9),
 * on_approval & shared lifecycle (T10/T15), switch-OFF T11 parity + Amendment 1,
 * and §6 four-plane + write-census checks on live PostgreSQL 16.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:connector-selectability-enforce`).
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('connectorSelectabilityEnforceLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for SD-C2 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'sd-c2-connector-selectability-live-jwt-0123456789',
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
const { approvalService } = require('../services/ApprovalService');
const { warrantService } = require('../services/WarrantService');
const { ConnectorWakeService, DEFAULT_WAKE_CONFIG } = require('../services/ConnectorWakeService');
const { taskManagerDB } = require('../services/TaskManagerDB');
const { authorizationRepository } = require('../services/AuthorizationRepository');
const { delegationService } = require('../services/DelegationService');
const { actorFromRequest } = require('../middleware/sharedAuthorization');
const { scopesForRole } = require('../utils/identityScopes');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(240_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const CLI_PATH = path.join(REPO, 'cli', 'relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const NONEXISTENT_UUID = '00000000-0000-4000-8000-00000000dead';

interface Caller {
  id: string;
  handle: string;
  token: string;
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}

let server: http.Server;
let origin: string;

async function setEnforced(enabled: boolean): Promise<void> {
  await pool.query(
    `UPDATE connector_selectability_settings
        SET connector_selectability_enforced = $1, updated_at = NOW()
      WHERE id = TRUE`,
    [enabled],
  );
}

async function makeHuman(role: 'admin' | 'user', prefix: string, scopes?: string[]): Promise<Caller> {
  const handle = `sdc2-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2)
     RETURNING id::text AS id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const defaultScopes = role === 'admin'
    ? ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'services:write', 'services:admin', 'blueprints:read', 'blueprints:write', 'approvals:read', 'approvals:decide', 'agents:mint']
    : ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'blueprints:read', 'blueprints:write', 'approvals:read', 'approvals:decide', 'agents:mint'];
  // Register a child Connector principal for bearer (MCP/CLI/API) calls per A17.1/§7.1
  const callerSlug = `caller-${handle}`;
  const reg = await serviceRegistry.register({
    slug: callerSlug,
    name: `Caller ${handle}`,
    kind: 'connector',
    ownerAccountId: id,
  }, id);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const callerPid = String(svcRow.pid);
  const { fullKey: rawToken } = await principalService.issueCredential({
    principalId: callerPid,
    label: `key-${handle}`,
    scopes: scopes ?? defaultScopes,
    createdByPrincipalId: id,
  }, { principalId: id, handle, authMethod: 'session' });
  const sess = await loginSessionService.mint({ principalId: id });
  return {
    id,
    handle,
    token: rawToken,
    bearer: { Authorization: `Bearer ${rawToken}` },
    cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  };
}

async function makeConnector(
  ownerPrincipalId: string,
  prefix: string,
  options?: { selectability?: 'personal' | 'on_approval' | 'shared'; scopes?: string[]; unowned?: boolean },
): Promise<{
  serviceId: string;
  principalId: string;
  slug: string;
  revision: string;
  token: string;
  bearer: Record<string, string>;
}> {
  const slug = `sdc2-conn-${prefix}-${tag()}`;
  const reg = await serviceRegistry.register({
    slug,
    name: `Connector ${prefix}`,
    kind: 'connector',
    ownerAccountId: ownerPrincipalId,
    descriptor: { options: [] },
  }, ownerPrincipalId);
  const pub = await serviceRegistry.update(reg.id, { status: 'published' }, reg.revision, ownerPrincipalId);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const principalId = String(svcRow.pid);
  const revision = pub.revision;
  if (options?.selectability && options.selectability !== 'personal') {
    await pool.query(
      `UPDATE services SET selectability = $1 WHERE id = $2::uuid`,
      [options.selectability, reg.id],
    );
  }
  const { fullKey: rawToken } = await principalService.issueCredential({
    principalId,
    label: `ck-${slug}`,
    scopes: options?.scopes ?? ['tasks:read', 'tasks:write', 'projects:read', 'blueprints:read', 'blueprints:write', 'services:invoke'],
    createdByPrincipalId: ownerPrincipalId,
  }, { principalId: ownerPrincipalId, handle: prefix, authMethod: 'session' });
  if (options?.unowned) {
    await pool.query(`UPDATE principals SET parent_principal_id = NULL WHERE id = $1::uuid`, [principalId]);
  }
  return {
    serviceId: reg.id,
    principalId,
    slug,
    revision,
    token: rawToken,
    bearer: { Authorization: `Bearer ${rawToken}` },
  };
}

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (method !== 'GET' && !reqHeaders['Idempotency-Key']) {
    reqHeaders['Idempotency-Key'] = `sdc2-${crypto.randomUUID()}`;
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

async function mcpCall(headers: Record<string, string>, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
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

async function cliRun(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, '--token', token, '--yes', ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: token, RELAYHALL_API_URL: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function makeProject(owner: Caller, namePrefix: string): Promise<{ projectId: string; projectRevision: string; phaseId: string; phaseRevision: string }> {
  const proj = await rest(owner.cookieHeader, 'POST', '/projects', { name: `sdc2-${namePrefix}-${tag()}` });
  expect(proj.status).toBe(201);
  const projectId = String(proj.body.project.id);
  const projectRevision = String(proj.body.project.revision);
  const ph = await rest(owner.cookieHeader, 'POST', '/phases', { projectId, name: `phase-${tag()}`, goal: 'test' });
  expect(ph.status).toBe(201);
  return { projectId, projectRevision, phaseId: String(ph.body.phase.id), phaseRevision: String(ph.body.phase.revision) };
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
  await setEnforced(false);
});

afterEach(async () => {
  await setEnforced(false);
});

afterAll(async () => {
  await setEnforced(false);
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite', () => {
  it('SD-C2 (T8) enforces selectability across all 3 roles and all naming paths (REST, MCP, CLI) including Blueprint instantiator vs author & admin non-person exception', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'alice');
    const bob = await makeHuman('user', 'bob');
    const admin = await makeHuman('admin', 'admin');
    // Non-person-owned Connector created with unowned service root

    const connA = await makeConnector(alice.id, 'alice-pers', { selectability: 'personal' });
    const connB = await makeConnector(bob.id, 'bob-pers', { selectability: 'personal' });
    const connS = await makeConnector(alice.id, 'shared', { selectability: 'shared' });
    const connG = await makeConnector(alice.id, 'unowned-pers', { selectability: 'personal', unowned: true });

    const { projectId: bobProj, projectRevision: bobProjRev, phaseId: bobPhase, phaseRevision: bobPhaseRev } = await makeProject(bob, 'bob');

    // Bob cannot name Alice's personal Connector A in any of the 3 roles on POST /tasks
    for (const [label, payload] of [
      ['implementer executionProfile', { title: 't1', project: bobProj, executionProfile: { serviceId: connA.serviceId, options: {} } }],
      ['implementer roleProfile', { title: 't2', project: bobProj, roleProfiles: { implementer: { serviceId: connA.serviceId, options: {} } } }],
      ['shepherdPrincipalId', { title: 't3', project: bobProj, shepherdPrincipalId: connA.principalId }],
      ['roleProfiles.shepherd', { title: 't4', project: bobProj, roleProfiles: { shepherd: { serviceId: connA.serviceId, options: {} } } }],
      ['verifierPrincipalId', { title: 't5', project: bobProj, verifierPrincipalId: connA.principalId }],
      ['roleProfiles.verifier', { title: 't6', project: bobProj, roleProfiles: { verifier: { serviceId: connA.serviceId, options: {} } } }],
    ] as const) {
      const r = await rest(bob.cookieHeader, 'POST', '/tasks', payload);
      expect({ label, status: r.status, code: r.body?.code }).toEqual({ label, status: 403, code: 'CONNECTOR_NOT_SELECTABLE' });
    }

    // Bob cannot name Alice's personal Connector via MCP or CLI either
    await mcpCall(bob.bearer, 'relayhall_brief_compile', { session: true });
    const mcpCreate = await mcpCall(bob.bearer, 'relayhall_task_create', {
      idempotencyKey: `mcp-${crypto.randomUUID()}`,
      title: 'mcp-cross',
      project: bobProj,
      executionProfile: { serviceId: connA.serviceId, options: {} },
    });
    expect(mcpCreate.isError).toBe(true);
    expect(mcpCreate.text).toContain('CONNECTOR_NOT_SELECTABLE');

    const cliCreate = await cliRun(bob.token, ['create', 'cli-cross', '--no-subtasks', '--project', bobProj, '--service', connA.serviceId]);
    expect(cliCreate.code).not.toBe(0);
    expect(cliCreate.stderr + cliCreate.stdout).toMatch(/CONNECTOR_NOT_SELECTABLE|personal|cannot/i);

    // Own Connector works (basis owner_chain)
    const connB2 = await makeConnector(bob.id, 'bob-ver', { selectability: 'personal' });
    const setBobDv = await rest({ ...bob.cookieHeader, 'If-Match': bobProjRev }, 'PUT', `/projects/${bobProj}/default-verifier`, {
      principalId: connB2.principalId,
    });
    expect(setBobDv.status).toBe(200);
    const bobTask = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'bob-own',
      project: bobProj,
      executionProfile: { serviceId: connB.serviceId, options: {} },
      shepherdPrincipalId: bob.id,
      verifierPrincipalId: connB2.principalId,
    });
    expect(bobTask.status).toBe(201);
    const tid = String(bobTask.body.task.id);
    expect(bobTask.body.task.roleNamings?.implementer?.basis).toBe('owner');
    expect(bobTask.body.task.roleNamings?.verifier?.basis).toBe('owner');

    // PATCH /tasks/:id & PATCH /tasks/:id/roles refuse cross-owner personal
    const p1 = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}`, {
      roleProfiles: { shepherd: { serviceId: connA.serviceId, options: {} } },
    });
    expect(p1.status).toBe(403);
    expect(p1.body.code).toBe('CONNECTOR_NOT_SELECTABLE');

    const p2 = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}/roles`, {
      shepherdPrincipalId: connA.principalId,
    });
    expect(p2.status).toBe(403);
    expect(p2.body.code).toBe('CONNECTOR_NOT_SELECTABLE');

    const p3 = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}/roles`, {
      verifierPrincipalId: connA.principalId,
    });
    expect(p3.status).toBe(403);
    expect(p3.body.code).toBe('CONNECTOR_NOT_SELECTABLE');

    // Project/Phase defaults & default role profiles refuse cross-owner personal
    const latestBobProj = await rest(bob.cookieHeader, 'GET', `/projects/${bobProj}`);
    const latestProjRev = String(latestBobProj.body.project.revision);
    expect((await rest({ ...bob.cookieHeader, 'If-Match': latestProjRev }, 'PUT', `/projects/${bobProj}/default-shepherd`, { principalId: connA.principalId })).status).toBe(403);
    expect((await rest({ ...bob.cookieHeader, 'If-Match': bobPhaseRev }, 'PUT', `/phases/${bobPhase}/default-verifier`, { principalId: connA.principalId })).status).toBe(403);
    expect((await rest({ ...bob.cookieHeader, 'If-Match': latestProjRev }, 'PUT', `/projects/${bobProj}/default-role-profiles/verifier`, {
      serviceId: connA.serviceId, options: {},
    })).status).toBe(403);

    // Blueprint instantiation evaluates against INSTANTIATING caller (not author):
    const bpDoc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: `bp-${tag()}`, name: `BP ${tag()}`, version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [],
      target: { mode: 'new-project', project: { name: 'BP Target Project' }, allowExisting: true },
      phases: [],
      tasks: [{ key: 'step1', title: 'Step 1', roleProfiles: { implementer: { service: connA.slug, executionProfile: { service: connA.slug, options: {} } } } }],
      dependencies: [],
      references: [{ kind: 'service', name: connA.slug, requirement: 'required' }],
      humanGates: [],
      reports: [],
    };
    const bp = await rest(alice.cookieHeader, 'POST', '/blueprints', bpDoc);
    expect(bp.status).toBe(201);
    const bpId = String(bp.body.blueprint.id);
    expect((await rest(alice.cookieHeader, 'POST', `/blueprints/${bpId}/versions/1/submit`, {})).status).toBe(200);
    expect((await rest(admin.cookieHeader, 'POST', `/blueprints/${bpId}/versions/1/publish`, {})).status).toBe(200);

    for (const verb of ['read', 'use']) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1::uuid, 'blueprint', $2::uuid, $3, $4::uuid) ON CONFLICT DO NOTHING`,
        [bob.id, bpId, verb, admin.id],
      );
    }
    for (const targetUid of [alice.id, bob.id]) {
      for (const verb of ['read', 'invoke']) {
        await pool.query(
          `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
           VALUES ('principal', $1::uuid, 'service', $2::uuid, $3, $4::uuid) ON CONFLICT DO NOTHING`,
          [targetUid, connA.serviceId, verb, admin.id],
        );
      }
    }
    const instBob = await rest({ ...bob.cookieHeader, 'Idempotency-Key': `sdc2-inst-${tag()}-0123456789` }, 'POST', `/blueprints/${bpId}/instantiations`, { target: { mode: 'existing-project', project: bobProj }, parameterValues: {} });
    expect(instBob.status).toBe(403);
    expect(instBob.body.code).toBe('CONNECTOR_NOT_SELECTABLE');
    // Alice (owner of connA) CAN instantiate a connA Blueprint into her own project:
    const { projectId: aliceProj } = await makeProject(alice, 'alice-bp');
    const instAlice = await rest({ ...alice.cookieHeader, 'Idempotency-Key': `sdc2-inst-${tag()}-0123456789` }, 'POST', `/blueprints/${bpId}/instantiations`, { target: { mode: 'existing-project', project: aliceProj }, parameterValues: {} });
    if (instAlice.status !== 201) throw new Error('instAlice ' + instAlice.status + ': ' + instAlice.text);
    expect(instAlice.status).toBe(201);

    // Shared Connector S works for Bob ONLY if Bob has services:invoke
    const sharedOk = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'shared-ok',
      project: bobProj,
      executionProfile: { serviceId: connS.serviceId, options: {} },
    });
    expect(sharedOk.status).toBe(201);
    expect(sharedOk.body.task.roleNamings?.implementer?.basis).toBe('shared');

    const bobNoInvoke = await makeHuman('user', 'bob-noinv', ['tasks:read', 'tasks:write', 'projects:read', 'services:read']);
    for (const verb of ['read', 'write']) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid) ON CONFLICT DO NOTHING`,
        [bobNoInvoke.id, bobProj, verb, admin.id],
      );
    }
    const sharedNoInvoke = await rest(bobNoInvoke.bearer, 'POST', '/tasks', {
      title: 'shared-noinvoke',
      project: bobProj,
      executionProfile: { serviceId: connS.serviceId, options: {} },
    });
    expect(sharedNoInvoke.status).toBe(403);

    // Non-person Group Connector G: admin API key denied, admin login session ALLOWED (basis='admin')
    const grpAdminKey = await rest(admin.bearer, 'POST', '/tasks', {
      title: 'grp-key',
      project: bobProj,
      executionProfile: { serviceId: connG.serviceId, options: {} },
    });
    expect(grpAdminKey.status).toBe(403);
    const grpAdminSess = await rest(admin.cookieHeader, 'POST', '/tasks', {
      title: 'grp-sess',
      project: bobProj,
      executionProfile: { serviceId: connG.serviceId, options: {} },
    });
    expect(grpAdminSess.status).toBe(201);
    expect(grpAdminSess.body.task.roleNamings?.implementer?.basis).toBe('admin');

    // visibility_tier = 'unrestricted' NEVER makes a personal Connector shared:
    const connUnr = await makeConnector(alice.id, 'unr', { selectability: 'personal' });
    await pool.query(`UPDATE services SET visibility_tier = 'unrestricted' WHERE id = $1::uuid`, [connUnr.serviceId]);
    const unrDenied = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'unrestricted-still-personal',
      project: bobProj,
      executionProfile: { serviceId: connUnr.serviceId, options: {} },
    });
    expect(unrDenied.status).toBe(403);
    expect(unrDenied.body.code).toBe('CONNECTOR_NOT_SELECTABLE');
  });

  it('SD-C2 (T8c) concealment parity: unreadable personal/on_approval Connector matches nonexistent UUID byte-for-byte on every path', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'alice8c');
    const bob = await makeHuman('user', 'bob8c');
    const { projectId: bobProj, phaseId: bobPhase } = await makeProject(bob, 'bob8c');
    const connAlice = await makeConnector(alice.id, 'a8c', { selectability: 'personal' });
    const connAliceOA = await makeConnector(alice.id, 'aoa8c', { selectability: 'on_approval' });
    const bobConn = await makeConnector(bob.id, 'bob8c', {
      scopes: ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'services:invoke', 'blueprints:read', 'blueprints:write'],
    });
    for (const verb of ['read', 'write']) {
      await pool.query(
        `INSERT INTO grants (grantee_id, resource_type, resource_id, verb)
         VALUES ($1::uuid, 'project', $2::uuid, $3) ON CONFLICT DO NOTHING`,
        [bobConn.principalId, bobProj, verb],
      );
    }

    const tBase = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 't8c-base',
      project: bobProj,
      shepherdPrincipalId: bobConn.principalId,
    });
    expect(tBase.status).toBe(201);
    const tid = String(tBase.body.task.id);

    const normalize = (r: { status: number; body: any }) => ({
      status: r.status,
      code: r.body?.code ?? null,
      error: r.body?.error ?? null,
      message: r.body?.message ?? null,
    });

    const pairs: Array<[string, () => Promise<{ status: number; body: any }>, () => Promise<{ status: number; body: any }>]> = [
      [
        'POST /tasks executionProfile',
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c1', project: bobProj, executionProfile: { serviceId: connAlice.serviceId, options: {} } }),
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c1', project: bobProj, executionProfile: { serviceId: NONEXISTENT_UUID, options: {} } }),
      ],
      [
        'POST /tasks on_approval executionProfile',
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c2', project: bobProj, executionProfile: { serviceId: connAliceOA.serviceId, options: {} } }),
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c2', project: bobProj, executionProfile: { serviceId: NONEXISTENT_UUID, options: {} } }),
      ],
      [
        'POST /tasks shepherdPrincipalId',
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c3', project: bobProj, shepherdPrincipalId: connAlice.principalId }),
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c3', project: bobProj, shepherdPrincipalId: NONEXISTENT_UUID }),
      ],
      [
        'POST /tasks verifierPrincipalId',
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c4', project: bobProj, verifierPrincipalId: connAlice.principalId }),
        () => rest(bobConn.bearer, 'POST', '/tasks', { title: 'c4', project: bobProj, verifierPrincipalId: NONEXISTENT_UUID }),
      ],
      [
        'PATCH /tasks/:id executionProfile',
        () => rest(bobConn.bearer, 'PATCH', `/tasks/${tid}`, { executionProfile: { serviceId: connAlice.serviceId, options: {} } }),
        () => rest(bobConn.bearer, 'PATCH', `/tasks/${tid}`, { executionProfile: { serviceId: NONEXISTENT_UUID, options: {} } }),
      ],
      [
        'PATCH /tasks/:id/roles shepherdPrincipalId',
        () => rest(bobConn.bearer, 'PATCH', `/tasks/${tid}/roles`, { shepherdPrincipalId: connAlice.principalId }),
        () => rest(bobConn.bearer, 'PATCH', `/tasks/${tid}/roles`, { shepherdPrincipalId: NONEXISTENT_UUID }),
      ],
      [
        'PATCH /tasks/:id/roles verifierPrincipalId',
        () => rest(bobConn.bearer, 'PATCH', `/tasks/${tid}/roles`, { verifierPrincipalId: connAlice.principalId }),
        () => rest(bobConn.bearer, 'PATCH', `/tasks/${tid}/roles`, { verifierPrincipalId: NONEXISTENT_UUID }),
      ],
      [
        'PUT /phases/:id/default-shepherd',
        () => rest(bobConn.bearer, 'PUT', `/phases/${bobPhase}/default-shepherd`, { shepherdPrincipalId: connAlice.principalId }),
        () => rest(bobConn.bearer, 'PUT', `/phases/${bobPhase}/default-shepherd`, { shepherdPrincipalId: NONEXISTENT_UUID }),
      ],
      [
        'PUT /projects/:id/default-verifier',
        () => rest(bobConn.bearer, 'PUT', `/projects/${bobProj}/default-verifier`, { principalId: connAlice.principalId }),
        () => rest(bobConn.bearer, 'PUT', `/projects/${bobProj}/default-verifier`, { principalId: NONEXISTENT_UUID }),
      ],
    ];

    for (const [name, runReal, runGhost] of pairs) {
      const a = normalize(await runReal());
      const b = normalize(await runGhost());
      expect({ name, ...a }).toEqual({ name, ...b });
      if (name.startsWith('PUT /') || name === 'PATCH /tasks/:id/roles shepherdPrincipalId') {
        expect(a.status).toBe(403);
      } else {
        expect({ name, ...a }).toMatchObject({ name, status: 422 });
      }
    }

    await pool.query(`UPDATE services SET selectability = 'shared' WHERE id = $1::uuid`, [connAlice.serviceId]);
    const sharedNamed = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'read-conceal',
      project: bobProj,
      executionProfile: { serviceId: connAlice.serviceId, options: {} },
    });
    expect(sharedNamed.status).toBe(201);
    const rtid = String(sharedNamed.body.task.id);
    await pool.query(`UPDATE services SET selectability = 'personal' WHERE id = $1::uuid`, [connAlice.serviceId]);
    const readByBobConn = await rest(bobConn.bearer, 'GET', `/tasks/${rtid}`);
    expect(readByBobConn.status).toBe(200);
    expect(readByBobConn.body.task.roleNamings?.implementer?.serviceId ?? null).toBeNull();
    expect(readByBobConn.body.task.roleNamings?.implementer?.serviceName ?? null).toBeNull();
  });

  it('SD-C2 (T9) downgrade/revoke re-check blocks arm, rearm, claim, lease renewal, all 5 Agent mint doors (without lapsing), wakes, and authorization', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'alice9');
    const bob = await makeHuman('user', 'bob9');
    const admin9 = await makeHuman('admin', 'admin9');
    const { projectId: bobProj, projectRevision: bobProjRev } = await makeProject(bob, 'bob9');
    const connA = await makeConnector(alice.id, 'a9', { selectability: 'shared' });
    const connV = await makeConnector(alice.id, 'v9', { selectability: 'shared' });
    const dv = await rest({ ...bob.cookieHeader, 'If-Match': bobProjRev }, 'PUT', `/projects/${bobProj}/default-verifier`, { principalId: connV.principalId });
    expect(dv.status).toBe(200);

    const created = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 't9-recheck',
      project: bobProj,
      autoStart: true,
      executionProfile: { serviceId: connA.serviceId, options: {} },
      shepherdPrincipalId: connA.principalId,
      verifierPrincipalId: connV.principalId,
    });
    if (created.status !== 201) throw new Error(`T9 create failed (${created.status}): ${created.text}`);
    expect(created.status).toBe(201);
    const tid = String(created.body.task.id);

    const mintReq = await rest(connA.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: tid,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect([201, 202]).toContain(mintReq.status);
    const mintApId = String(mintReq.body.approval?.id ?? '');
    if (mintApId && mintReq.body.approval?.status === 'pending') {
      const su = await stepUpService.mint(admin9.id, 'approval.decide', mintApId, 'password');
      const dec = await rest(admin9.cookieHeader, 'POST', `/approvals/${mintApId}/approve`, {
        stepUpToken: su.token,
      });
      expect(dec.status).toBe(200);
    }

    const suDowngrade = await stepUpService.mint(alice.id, 'service.selectability.set', connA.serviceId, 'password');
    const dg = await rest(alice.cookieHeader, 'PUT', `/services/${connA.serviceId}/selectability`, {
      selectability: 'personal',
      stepUpToken: suDowngrade.token,
    });
    expect(dg.status).toBe(200);
    const suDowngradeV = await stepUpService.mint(alice.id, 'service.selectability.set', connV.serviceId, 'password');
    const dgV = await rest(alice.cookieHeader, 'PUT', `/services/${connV.serviceId}/selectability`, {
      selectability: 'personal',
      stepUpToken: suDowngradeV.token,
    });
    expect(dgV.status).toBe(200);

    const getT = await rest(bob.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(getT.status).toBe(200);
    expect(getT.body.task.selectionInvalid).toBe(true);
    expect(getT.body.task.invalidRoles).toEqual(expect.arrayContaining(['implementer', 'shepherd', 'verifier']));

    const claimRes = await rest(connA.bearer, 'POST', `/tasks/${tid}/claim`, {});
    expect(claimRes.status).toBe(409);
    expect(claimRes.body.code).toBe('CONNECTOR_SELECTION_INVALID');

    await expect(taskManagerDB.rearmTask(tid, { actorPrincipalId: bob.id })).rejects.toThrow(/select/i);

    await pool.query(
      `UPDATE tasks SET status = 'in-progress', owner_principal_id = $1::uuid WHERE id = $2::uuid`,
      [connA.principalId, tid],
    );
    const leaseRow = await pool.query(
      `INSERT INTO task_execution_leases (task_id, resource_key, harness, status, claimed_task_updated_at, expires_at)
       VALUES ($1::uuid, $2, 'hermes', 'active', NOW(), NOW() + interval '5 minutes')
       RETURNING id::text AS id`,
      [tid, `res-${tag()}`],
    );
    const leaseId = String(leaseRow.rows[0].id);
    const hb = await rest(connA.bearer, 'POST', `/tasks/orchestration/${tid}/lease/${leaseId}/heartbeat`, { sessionKey: 's1', ttlSeconds: 300 });
    expect(hb.status).toBe(409);
    expect(hb.body.code).toBe('CONNECTOR_SELECTION_INVALID');

    const mintNew = await rest(connA.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: tid,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect(mintNew.status).toBe(409);
    expect(mintNew.body.code).toBe('CONNECTOR_SELECTION_INVALID');

    if (mintApId) {
      const col = await rest(connA.bearer, 'POST', `/delegation/agent-mints/${mintApId}/collect`, {});
      expect(col.status).toBe(409);
      const apAfter = (await pool.query(`SELECT status FROM approvals WHERE id = $1::uuid`, [mintApId])).rows[0];
      expect(apAfter.status).toBe('approved');
    }

    const warrant = await warrantService.create({
      name: `t9-war-${tag()}`,
      holderPrincipalId: connA.principalId,
      anchors: [{ anchorType: 'task', anchorId: tid }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [tid], verbs: ['read', 'write'] }],
      ceilingScopes: ['tasks:read', 'tasks:write'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: admin9.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } }, { principalId: admin9.id, handle: admin9.handle, authMethod: 'system' });
    const wMint = await rest(connA.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: tid,
      via: 'warrant',
      warrantId: warrant.id,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      requestedRules: [],
    });
    expect(wMint.status).toBe(409);
    expect(wMint.body.code).toBe('CONNECTOR_SELECTION_INVALID');

    const sent: any[] = [];
    const wakeSvc = new ConnectorWakeService(
      { ...DEFAULT_WAKE_CONFIG, intervalMs: 50 },
      { sendToPrincipal: async (pid: string, msg: any) => { sent.push({ pid, msg }); return true; } } as any,
    );
    await pool.query(`UPDATE tasks SET status = 'todo', owner_principal_id = NULL WHERE id = $1::uuid`, [tid]);
    await wakeSvc.runPass();
    expect(sent.filter((s) => s.msg?.taskId === tid)).toHaveLength(0);

    // Verifier Connector loses its verifier arm on that Task once downgraded:
    const getByVer = await rest(connV.bearer, 'GET', `/tasks/${tid}`);
    expect(getByVer.status).toBe(404);

    // Shepherd Connector loses its shepherd arm on a Task once downgraded:
    const connS9 = await makeConnector(alice.id, 's9', { selectability: 'shared' });
    const shepTask = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 't9-shep-only',
      project: bobProj,
      shepherdPrincipalId: connS9.principalId,
    });
    expect(shepTask.status).toBe(201);
    const shepTid = String(shepTask.body.task.id);
    expect((await rest(connS9.bearer, 'GET', `/tasks/${shepTid}`)).status).toBe(200);
    const suDgS9 = await stepUpService.mint(alice.id, 'service.selectability.set', connS9.serviceId, 'password');
    expect((await rest(alice.cookieHeader, 'PUT', `/services/${connS9.serviceId}/selectability`, {
      selectability: 'personal',
      stepUpToken: suDgS9.token,
    })).status).toBe(200);
    expect((await rest(connS9.bearer, 'GET', `/tasks/${shepTid}`)).status).toBe(404);
  });

  it('SD-C2 (T9b) a verifier-bound and a shepherd-bound Agent lose their arm with the naming of their Connector, point and list alike', async () => {
    // The `verifier-agent` and `shepherd-agent` arms carry the same re-check as
    // the Connector they are minted under, decided once on the bound Task
    // (card 9b761f09). An Agent READS its bound Task through its bound-task
    // arm too, so each arm is measured on the act it alone grants here: `verify`
    // for the verifier-bound Agent, `shepherd` for the shepherd-bound one,
    // through the authorization predicate itself (the point decision and the
    // list scope `listScope().render`).
    await setEnforced(true);
    const alice = await makeHuman('user', 'alice9b');
    // The Task belongs to another Account: the Agents' chains end at alice, and the Account-owner arm
    // admits every act on alice's own Tasks, which would hide both arms under test.
    const bob = await makeHuman('user', 'bob9b');
    const connV = await makeConnector(alice.id, 'v9b', { selectability: 'shared' });
    const connS = await makeConnector(alice.id, 's9b', { selectability: 'shared' });
    const warrantFor = async (holder: string, scopes: string[]): Promise<string> => (await pool.query(
      `WITH profile AS (INSERT INTO access_profiles(name) VALUES ($1) RETURNING id),
            version AS (INSERT INTO access_profile_versions(profile_id, version_number) SELECT id, 1 FROM profile RETURNING id)
       INSERT INTO warrants(name, holder_principal_id, ceiling_profile_version_id, created_by_principal_id, ceiling_scopes)
       SELECT $1, $2::uuid, version.id, $2::uuid, $3::jsonb FROM version RETURNING id::text AS id`,
      [`t9b-${tag()}`, holder, JSON.stringify(scopes)])).rows[0].id;
    const warrantV = await warrantFor(connV.principalId, ['tasks:read', 'tasks:verify']);
    const warrantS = await warrantFor(connS.principalId, ['tasks:read', 'tasks:shepherd']);
    const tid = String((await pool.query(
      `INSERT INTO tasks(title, status, visibility, creator_principal_id, verifier_principal_id, shepherd_principal_id,
                         account_owner_principal_id, started_at)
       VALUES ($1, 'review', 'private', $2::uuid, $3::uuid, $4::uuid, $2::uuid, NOW()) RETURNING id::text AS id`,
      [`t9b-${tag()}`, bob.id, connV.principalId, connS.principalId])).rows[0].id);
    for (const [role, serviceId] of [['verifier', connV.serviceId], ['shepherd', connS.serviceId]]) {
      await pool.query(
        `INSERT INTO task_role_namings(target_type, target_id, role, service_id, named_by_principal_id, basis)
         VALUES ('task', $1::uuid, $2, $3::uuid, $4::uuid, 'shared')`, [tid, role, serviceId, alice.id]);
    }
    const agentUnder = async (parent: string, role: string, warrantId: string): Promise<string> => {
      const id = String((await pool.query(
        `INSERT INTO principals(kind, handle, display_name, status, parent_principal_id, bound_task_id, bound_task_role,
                                minted_under_warrant_id, purpose, own_expression)
         VALUES ('agent', $1, $1, 'active', $2::uuid, $3::uuid, $4, $5::uuid, 'T9b fixture agent',
                 '{"scopes":"parent","objects":"parent"}'::jsonb) RETURNING id::text AS id`,
        [`sdc2-t9b-${role}-${tag()}`, parent, tid, role, warrantId])).rows[0].id);
      await pool.query(
        `INSERT INTO principal_credentials(principal_id, credential_type, key_id, secret_hash, label, scopes, transport)
         VALUES ($1::uuid, 'api_key', $2, $3, 'T9b fixture', $4, 'api')`,
        [id, `t9b${crypto.randomBytes(8).toString('hex')}`, crypto.randomBytes(32).toString('hex'),
          JSON.stringify(['tasks:read', 'tasks:write'])]);
      return id;
    };
    const verifierAgent = await agentUnder(connV.principalId, 'verifier', warrantV);
    const shepherdAgent = await agentUnder(connS.principalId, 'shepherd', warrantS);
    const actorFor = async (principalId: string): Promise<any> => {
      const row = (await pool.query('SELECT handle, role FROM principals WHERE id = $1::uuid', [principalId])).rows[0];
      const chain = await delegationService.resolveChain(principalId, pool);
      expect(chain.alive).toBe(true);
      const account = chain.links[chain.links.length - 1];
      return actorFromRequest({
        principal: { id: principalId, role: row.role }, userId: row.handle,
        scopes: delegationService.effectiveScopes(chain, ['tasks:read', 'tasks:write'], scopesForRole(account.role)),
        delegationLinks: chain.links.map((link: any) => ({
          principalId: link.principalId, kind: link.kind, role: link.role, parentPrincipalId: link.parentPrincipalId,
          boundTaskId: link.boundTaskId, boundTaskRole: link.boundTaskRole, legacyIdentity: link.legacyIdentity,
          ownExpression: link.ownExpression,
        })),
      } as any);
    };
    const decide = async (principalId: string, action: string): Promise<{ point: string[]; list: string[] }> => {
      const actor = await actorFor(principalId);
      const point = [...await authorizationRepository.authorizedIds(actor, 'task', [tid], action, pool)].map(String);
      const scope = authorizationRepository.listScope(actor, 'task', action);
      const rendered = scope.render(1);
      const list = (await pool.query(
        `SELECT ${scope.id}::text AS id FROM ${scope.from} WHERE ${rendered.sql} AND ${scope.id} = $${rendered.params.length + 1}::uuid`,
        [...rendered.params, tid])).rows.map((r: any) => r.id);
      return { point, list };
    };
    const both = { point: [tid], list: [tid] };
    const none = { point: [], list: [] };
    const downgrade = (serviceId: string) => pool.query(`UPDATE services SET selectability = 'personal' WHERE id = $1::uuid`, [serviceId]);

    // Valid namings: each Agent acts through its own arm.
    expect(await decide(verifierAgent, 'verify')).toEqual(both);
    expect(await decide(shepherdAgent, 'shepherd')).toEqual(both);
    // The Verifier Connector's naming turns invalid: its Agent loses the arm; the Shepherd's Agent keeps its own.
    await downgrade(connV.serviceId);
    expect(await decide(verifierAgent, 'verify')).toEqual(none);
    expect(await decide(shepherdAgent, 'shepherd')).toEqual(both);
    // The Shepherd Connector's naming turns invalid too.
    await downgrade(connS.serviceId);
    expect(await decide(shepherdAgent, 'shepherd')).toEqual(none);
    // Enforcement off: nothing is refused (rollout step 1), both arms answer again.
    await setEnforced(false);
    expect(await decide(verifierAgent, 'verify')).toEqual(both);
    expect(await decide(shepherdAgent, 'shepherd')).toEqual(both);
  });

  it('SD-C2 (T10 & T15) covers on_approval lifecycle, dedupe, withdraw, expiry, supersession, revoke, shared workflow, and T15 task.roles approver', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'alice10');
    const bob = await makeHuman('user', 'bob10');
    const carol = await makeHuman('user', 'carol10');
    const admin = await makeHuman('admin', 'admin10');
    const { projectId: bobProj } = await makeProject(bob, 'bob10');

    const connOA = await makeConnector(alice.id, 'a10-oa', { selectability: 'personal' });
    const connOA2 = await makeConnector(alice.id, 'a10-oa2', { selectability: 'on_approval' });

    const badBearer = await rest(alice.bearer, 'PUT', `/services/${connOA.serviceId}/selectability`, { selectability: 'on_approval' });
    expect(badBearer.status).toBe(403);
    const suSel = await stepUpService.mint(alice.id, 'service.selectability.set', connOA.serviceId, 'password');
    const badShare = await rest(alice.cookieHeader, 'PUT', `/services/${connOA.serviceId}/selectability`, {
      selectability: 'shared',
      stepUpToken: suSel.token,
    });
    expect(badShare.status).toBe(403);
    expect(badShare.body.code).toBe('SERVICE_SHARE_REQUIRES_ADMIN');

    const suSel2 = await stepUpService.mint(alice.id, 'service.selectability.set', connOA.serviceId, 'password');
    const okSel = await rest(alice.cookieHeader, 'PUT', `/services/${connOA.serviceId}/selectability`, {
      selectability: 'on_approval',
      stepUpToken: suSel2.token,
    });
    expect(okSel.status).toBe(200);
    expect(okSel.body.service.selectability).toBe('on_approval');

    const shareReq = await rest(alice.cookieHeader, 'POST', `/services/${connOA2.serviceId}/selectability/share-request`, {
      reason: 'Please share this verified team connector with everyone',
    });
    if (![200, 201, 202].includes(shareReq.status)) throw new Error(`shareReq (${shareReq.status}): ${shareReq.text}`);
    expect([200, 201, 202]).toContain(shareReq.status);
    const shareApId = String(shareReq.body.approval.id);
    const suAdmin = await stepUpService.mint(admin.id, 'approval.decide', shareApId, 'password');
    const shareApprove = await rest(admin.cookieHeader, 'POST', `/approvals/${shareApId}/approve`, {
      stepUpToken: suAdmin.token,
    });
    if (shareApprove.status !== 200) throw new Error(`shareApprove (${shareApprove.status}) for ${shareApId}: ${shareApprove.text}`);
    expect(shareApprove.status).toBe(200);
    expect((await pool.query(`SELECT selectability FROM services WHERE id = $1::uuid`, [connOA2.serviceId])).rows[0].selectability).toBe('shared');

    const suReset = await stepUpService.mint(alice.id, 'service.selectability.set', connOA2.serviceId, 'password');
    expect((await rest(alice.cookieHeader, 'PUT', `/services/${connOA2.serviceId}/selectability`, {
      selectability: 'on_approval',
      stepUpToken: suReset.token,
    })).status).toBe(200);

    const created = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 't10-create',
      project: bobProj,
      executionProfile: { serviceId: connOA.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const tid = String(created.body.task.id);
    expect(created.body.task.executionServiceId ?? null).toBeNull();
    expect(created.body.pendingApprovals).toHaveLength(1);
    const ap1 = String(created.body.pendingApprovals[0].approvalId);

    const dupPatch = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}`, {
      executionProfile: { serviceId: connOA.serviceId, options: {} },
    });
    expect(dupPatch.status).toBe(202);
    expect(dupPatch.body.pendingApproval.approvalId).toBe(ap1);

    const patch2 = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}`, {
      executionProfile: { serviceId: connOA2.serviceId, options: {} },
    });
    expect(patch2.status).toBe(202);
    const ap2 = String(patch2.body.pendingApproval.approvalId);
    expect(ap2).not.toBe(ap1);
    expect((await pool.query(`SELECT status, lapse_reason FROM approvals WHERE id = $1::uuid`, [ap1])).rows[0]).toEqual({ status: 'lapsed', lapse_reason: 'SUPERSEDED' });

    const wd2 = await rest(bob.cookieHeader, 'POST', `/approvals/${ap2}/withdraw`, {});
    expect(wd2.status).toBe(200);
    expect((await pool.query(`SELECT status, lapse_reason FROM approvals WHERE id = $1::uuid`, [ap2])).rows[0]).toEqual({ status: 'lapsed', lapse_reason: 'WITHDRAWN' });

    const roleProp = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}/roles`, {
      shepherdPrincipalId: connOA.principalId,
    });
    expect(roleProp.status).toBe(202);
    const apExp = String(roleProp.body.pendingApproval.approvalId);
    await (approvalService as any).lapse(pool, apExp, 'PENDING_EXPIRED', { handle: 'system', authMethod: 'system' }, 'change');
    expect((await pool.query(`SELECT status FROM approvals WHERE id = $1::uuid`, [apExp])).rows[0].status).toBe('lapsed');

    const propLive = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}`, {
      executionProfile: { serviceId: connOA.serviceId, options: {} },
    });
    expect(propLive.status).toBe(202);
    const apLive = String(propLive.body.pendingApproval.approvalId);
    const apRead = await rest(alice.cookieHeader, 'GET', `/approvals/${apLive}`);
    expect(apRead.status).toBe(200);
    const approvalConsentDigests = apRead.body.decision?.contentConsentSnapshot?.consentDigests;
    expect(approvalConsentDigests).toBeTruthy();
    const suApprove = await stepUpService.mint(alice.id, 'approval.decide', apLive, 'password');
    const decOk = await rest(alice.cookieHeader, 'POST', `/approvals/${apLive}/approve`, {
      stepUpToken: suApprove.token,
      consentDigests: approvalConsentDigests,
    });
    expect(decOk.status).toBe(200);
    const afterApp = await rest(bob.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(afterApp.body.task.executionServiceId).toBe(connOA.serviceId);
    expect(afterApp.body.task.roleNamings?.implementer?.basis).toBe('approved');

    const suRevoke = await stepUpService.mint(alice.id, 'task.connector_selection.revoke', apLive, 'password');
    const revOk = await rest(alice.cookieHeader, 'POST', `/approvals/${apLive}/revoke`, {
      stepUpToken: suRevoke.token,
      reason: 'Revoked by Connector owner',
    });
    expect(revOk.status).toBe(200);
    const afterRev = await rest(bob.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(afterRev.body.task.selectionInvalid).toBe(true);

    const connPers = await makeConnector(alice.id, 'a10-pers', { selectability: 'personal' });
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, 'project', $2::uuid, 'read', $3::uuid) ON CONFLICT DO NOTHING`,
      [carol.id, bobProj, bob.id],
    );
    const cr = await rest(carol.cookieHeader, 'POST', '/approvals/requests', {
      kind: 'change',
      targetType: 'task.roles',
      targetId: tid,
      reason: 'Requesting to assign personal connector as shepherd via CR',
      change: { shepherdPrincipalId: connPers.principalId },
    });
    if (cr.status === 201) {
      const crId = String(cr.body.approval.id);
      const suBob = await stepUpService.mint(bob.id, 'approval.decide', crId, 'password');
      const decBob = await rest(bob.cookieHeader, 'POST', `/approvals/${crId}/approve`, {
        stepUpToken: suBob.token,
      });
      expect([403, 409, 422]).toContain(decBob.status);
    }
  });

  it('SD-C2 (T11) when connectorSelectabilityEnforced = FALSE nothing refuses, legacy basis recorded, would_refuse audit + Amendment 1 note surfaced', async () => {
    await setEnforced(false);
    const alice = await makeHuman('user', 'alice11');
    const bob = await makeHuman('user', 'bob11');
    const { projectId: bobProj } = await makeProject(bob, 'bob11');
    const connA = await makeConnector(alice.id, 'a11', { selectability: 'personal' });

    const created = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 't11-legacy',
      project: bobProj,
      executionProfile: { serviceId: connA.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const tid = String(created.body.task.id);
    expect(created.body.task.roleNamings?.implementer?.basis).toBe('legacy');

    const audit = await pool.query(
      `SELECT action, metadata FROM audit_events
        WHERE action = 'task.connector_selection.would_refuse'
          AND (resource_id = $1 OR metadata->>'serviceId' = $2)
        ORDER BY occurred_at DESC LIMIT 1`,
      [tid, connA.serviceId],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);

    const getT = await rest(bob.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(getT.status).toBe(200);
    expect(Array.isArray(getT.body.task.wouldBeRefusedHints)).toBe(true);
    expect(getT.body.task.wouldBeRefusedHints.length).toBeGreaterThanOrEqual(1);
    expect(getT.body.task.wouldBeRefusedHints[0].amendment1Note).toMatch(/clear/i);
  });

  it('SD-C2 write census and §6 four-plane parity (settings, selectability, share-request, revoke)', async () => {
    const alice = await makeHuman('user', 'alicep');
    const admin = await makeHuman('admin', 'adminp');
    const connA = await makeConnector(alice.id, 'ap', { selectability: 'personal' });

    const mcpSel = await mcpCall(admin.bearer, 'relayhall_service_set_selectability', { serviceId: connA.serviceId, selectability: 'shared' });
    expect(mcpSel.isError).toBe(true);

    const settingsRes = await rest(admin.cookieHeader, 'GET', '/services/selectability/settings');
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.body.connectorSelectabilityEnforced).toBe(false);

    const backendSrc = path.join(REPO, 'backend', 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'migrations') continue;
          walk(full);
        } else if (entry.name.endsWith('.ts')) {
          files.push(full);
        }
      }
    };
    walk(backendSrc);

    const writePatterns = [
      /UPDATE\s+tasks\b[\s\S]{0,400}\b(execution_service_id|shepherd_principal_id|verifier_principal_id)\s*=/i,
      /INSERT\s+INTO\s+(tasks|task_role_profiles|scope_default_role_profiles)\b/i,
      /UPDATE\s+(task_role_profiles|scope_default_role_profiles|projects|phases)\b[\s\S]{0,400}\b(default_shepherd_principal_id|default_verifier_principal_id|service_id)\s*=/i,
    ];
    const discovered = new Set<string>();
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (writePatterns.some((re) => re.test(content))) {
        discovered.add(path.relative(backendSrc, file).split(path.sep).join('/'));
      }
    }
    const EXPECTED_WRITERS = new Set([
      'routes/defaultRoleDefaultsRoute.ts',
      'services/AccessVehicleService.ts',
      'services/ConnectorSelectabilityChangeTargets.ts',
      'services/ConnectorSelectabilityClearingService.ts',
      'routes/defaultVerifierRoute.ts',
      'services/BlueprintInstantiationService.ts',
      'services/ChangeRequestService.ts',
      'services/ConnectorSelectabilityService.ts',
      'services/TaskManagerDB.ts',
      'services/TaskRoleProfileService.ts',
      'services/VerifierProfileConnector.ts',
    ]);
    for (const f of discovered) {
      expect(EXPECTED_WRITERS.has(f)).toBe(true);
    }
  });

  it('SD-C2 Round 2 (1): PATCH { executionProfile/roleProfiles, autoStart: true } validates selections AFTER writing them and rolls back atomically on invalid', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'r2-1a');
    const bob = await makeHuman('user', 'r2-1b');
    const { projectId: bobProj } = await makeProject(bob, 'r2-1');
    const connOld = await makeConnector(alice.id, 'r2old', { selectability: 'shared' });
    const connGood = await makeConnector(bob.id, 'r2good', { selectability: 'personal' });
    const connShepOld = await makeConnector(alice.id, 'r2sold', { selectability: 'shared' });
    const connShepGood = await makeConnector(bob.id, 'r2sg', { selectability: 'personal' });
    // Grant bob invoke on alice's connectors so roleProfiles validateRoleProfileInput admits them while shared
    for (const sid of [connOld.serviceId, connShepOld.serviceId, connShepGood.serviceId]) {
      await pool.query(
        `INSERT INTO grants (grantee_id, resource_type, resource_id, verb)
         VALUES ($1::uuid, 'service', $2::uuid, 'invoke') ON CONFLICT DO NOTHING`,
        [bob.id, sid],
      );
    }

    // 1) Task has connOld as implementer (valid when created, parked autoStart: false)
    const created = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'r2-1-patch-arm',
      project: bobProj,
      autoStart: false,
      executionProfile: { serviceId: connOld.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const tid = String(created.body.task.id);

    // Downgrade connOld -> personal so stored implementer becomes invalid
    const suDg = await stepUpService.mint(alice.id, 'service.selectability.set', connOld.serviceId, 'password');
    expect((await rest(alice.cookieHeader, 'PUT', `/services/${connOld.serviceId}/selectability`, {
      selectability: 'personal',
      stepUpToken: suDg.token,
    })).status).toBe(200);

    // Replacing invalid implementer with connGood AND setting autoStart: true in ONE PATCH must SUCCEED
    const fixAndArm = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}`, {
      executionProfile: { serviceId: connGood.serviceId, options: {} },
      autoStart: true,
    });
    expect(fixAndArm.status).toBe(200);
    expect(fixAndArm.body.task.autoStart).toBe(true);
    expect(fixAndArm.body.task.executionServiceId).toBe(connGood.serviceId);

    // 2) Create tid3 with valid implementer connGood + shared roleProfiles.shepherd connShepOld, then downgrade connShepOld
    const t3 = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'r2-1-rp-arm-2',
      project: bobProj,
      autoStart: false,
      executionProfile: { serviceId: connGood.serviceId, options: {} },
      roleProfiles: { shepherd: { serviceId: connShepOld.serviceId, options: {} } },
    });
    expect(t3.status).toBe(201);
    const tid3 = String(t3.body.task.id);
    expect((await rest(alice.cookieHeader, 'PUT', `/services/${connShepOld.serviceId}/selectability`, {
      selectability: 'personal',
      stepUpToken: (await stepUpService.mint(alice.id, 'service.selectability.set', connShepOld.serviceId, 'password')).token,
    })).status).toBe(200);

    // Replacing invalid roleProfiles.shepherd with connShepGood AND arming in ONE PATCH must SUCCEED
    const arm3 = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid3}`, {
      roleProfiles: { shepherd: { serviceId: connShepGood.serviceId, options: {} } },
      autoStart: true,
    });
    expect(arm3.status).toBe(200);
    expect(arm3.body.task.autoStart).toBe(true);

    // Meanwhile on tid3 if we set implementer back to invalid connOld via DB (legacy state), updating roleProfiles.shepherd + autoStart: true must refuse 409 & roll back
    await rest(bob.cookieHeader, 'POST', `/tasks/${tid3}/park`, {});
    await pool.query(`UPDATE tasks SET execution_service_id = $1::uuid WHERE id = $2::uuid`, [connOld.serviceId, tid3]);
    await pool.query(`UPDATE task_role_namings SET service_id = $1::uuid WHERE target_type = 'task' AND target_id = $2::uuid AND role = 'implementer'`, [connOld.serviceId, tid3]);
    const armFail = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid3}`, {
      roleProfiles: { shepherd: { serviceId: connShepGood.serviceId, effort: 'high', options: {} } },
      autoStart: true,
    });
    expect(armFail.status).toBe(409);
    expect(armFail.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    const checkT3 = await rest(bob.cookieHeader, 'GET', `/tasks/${tid3}`);
    expect(checkT3.body.task.autoStart).toBe(false);
    expect(checkT3.body.task.roleProfiles?.shepherd?.effort ?? null).toBeNull();
  });

  it('SD-C2 Round 2 (2): on_approval replacement preserves beforeServiceId and applies roleProfiles & scope_default_role_profiles without false staleness', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'r2-2a');
    const bob = await makeHuman('user', 'r2-2b');
    const scope = await makeProject(bob, 'r2-2');
    const conn1 = await makeConnector(alice.id, 'r2c1', { selectability: 'shared' });
    const conn2 = await makeConnector(alice.id, 'r2c2', { selectability: 'on_approval' });
    for (const sid of [conn1.serviceId, conn2.serviceId]) {
      await pool.query(
        `INSERT INTO grants (grantee_id, resource_type, resource_id, verb)
         VALUES ($1::uuid, 'service', $2::uuid, 'invoke') ON CONFLICT DO NOTHING`,
        [bob.id, sid],
      );
    }

    // 1) Task implementer replacement (conn1 -> conn2) + Task roleProfiles.shepherd replacement (conn1 -> conn2)
    const tCreate = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'r2-2-replace',
      project: scope.projectId,
      executionProfile: { serviceId: conn1.serviceId, options: {} },
      roleProfiles: { shepherd: { serviceId: conn1.serviceId, model: 'claude-3-7-sonnet', effort: 'medium', options: {} } },
    });
    expect(tCreate.status).toBe(201);
    const tid = String(tCreate.body.task.id);

    const repImp = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}`, {
      executionProfile: { serviceId: conn2.serviceId, options: {} },
    });
    expect(repImp.status).toBe(202);
    const apDigests = async (apId: string) => {
      const r = await rest(alice.cookieHeader, 'GET', `/approvals/${apId}`);
      expect(r.status).toBe(200);
      const digests = r.body.decision?.contentConsentSnapshot?.consentDigests;
      expect(digests).toBeTruthy();
      return digests;
    };

    const apImp = String(repImp.body.pendingApproval.approvalId);
    const decImp = await rest(alice.cookieHeader, 'POST', `/approvals/${apImp}/approve`, {
      stepUpToken: (await stepUpService.mint(alice.id, 'approval.decide', apImp, 'password')).token,
      consentDigests: await apDigests(apImp),
    });
    expect(decImp.status).toBe(200);
    const afterImp = await rest(bob.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(afterImp.body.task.executionServiceId).toBe(conn2.serviceId);
    expect(afterImp.body.task.roleNamings?.implementer?.basis).toBe('approved');

    // Task roleProfiles.shepherd replacement (conn1 -> conn2)
    const repRp = await rest(bob.cookieHeader, 'PATCH', `/tasks/${tid}`, {
      roleProfiles: { shepherd: { serviceId: conn2.serviceId, model: 'claude-3-7-sonnet', effort: 'high', options: {} } },
    });
    expect(repRp.status).toBe(202);
    const apRp = String(repRp.body.pendingApproval.approvalId);
    const decRp = await rest(alice.cookieHeader, 'POST', `/approvals/${apRp}/approve`, {
      stepUpToken: (await stepUpService.mint(alice.id, 'approval.decide', apRp, 'password')).token,
      consentDigests: await apDigests(apRp),
    });
    expect(decRp.status).toBe(200);
    const afterRp = await rest(bob.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(afterRp.body.task.roleProfiles?.shepherd?.serviceId).toBe(conn2.serviceId);
    expect(afterRp.body.task.roleProfiles?.shepherd?.model).toBe('claude-3-7-sonnet');
    expect(afterRp.body.task.roleProfiles?.shepherd?.effort).toBe('high');
    expect(afterRp.body.task.roleNamings?.shepherd?.basis).toBe('approved');

    // POST /tasks with on_approval roleProfiles.shepherd clears profile serviceId at creation and populates on approval
    const cRpOa = await rest(bob.cookieHeader, 'POST', '/tasks', {
      title: 'r2-2-create-rp-oa',
      project: scope.projectId,
      roleProfiles: { shepherd: { serviceId: conn2.serviceId, effort: 'high', options: {} } },
    });
    expect(cRpOa.status).toBe(201);
    const tidOa = String(cRpOa.body.task.id);
    const apCreateRp = String(cRpOa.body.pendingApprovals.find((p: any) => p.role === 'shepherd')?.approvalId ?? '');
    expect(apCreateRp).toBeTruthy();
    expect(cRpOa.body.task.roleProfiles?.shepherd?.serviceId ?? null).toBeNull();
    const decCreateRp = await rest(alice.cookieHeader, 'POST', `/approvals/${apCreateRp}/approve`, {
      stepUpToken: (await stepUpService.mint(alice.id, 'approval.decide', apCreateRp, 'password')).token,
      consentDigests: await apDigests(apCreateRp),
    });
    expect(decCreateRp.status).toBe(200);
    const afterCreateRp = await rest(bob.cookieHeader, 'GET', `/tasks/${tidOa}`);
    expect(afterCreateRp.body.task.roleProfiles?.shepherd?.serviceId).toBe(conn2.serviceId);
    expect(afterCreateRp.body.task.roleProfiles?.shepherd?.effort).toBe('high');

    // 2) defaultVerifierRoute replacement (conn1 -> conn2) on Project without false staleness
    const dv1 = await rest({ ...bob.cookieHeader, 'If-Match': scope.projectRevision }, 'PUT', `/projects/${scope.projectId}/default-verifier`, {
      principalId: conn1.principalId,
    });
    expect(dv1.status).toBe(200);
    const rev1 = String(dv1.body.project.revision);
    const dv2 = await rest({ ...bob.cookieHeader, 'If-Match': rev1 }, 'PUT', `/projects/${scope.projectId}/default-verifier`, {
      principalId: conn2.principalId,
    });
    expect(dv2.status).toBe(202);
    const apDv = String(dv2.body.pendingApproval.approvalId);
    const decDv = await rest(alice.cookieHeader, 'POST', `/approvals/${apDv}/approve`, {
      stepUpToken: (await stepUpService.mint(alice.id, 'approval.decide', apDv, 'password')).token,
    });
    expect(decDv.status).toBe(200);
    const projRow = (await pool.query(`SELECT default_verifier_principal_id::text AS v, revision::text AS rev FROM projects WHERE id = $1`, [scope.projectId])).rows[0];
    expect(projRow.v).toBe(conn2.principalId);
    expect(String(projRow.rev)).not.toBe(rev1);

    // 3) defaultRoleDefaultsRoute replacement (conn1 -> conn2) on Project -> scope_default_role_profiles
    const dr1 = await rest({ ...bob.cookieHeader, 'If-Match': String(projRow.rev) }, 'PUT', `/projects/${scope.projectId}/default-role-profiles/shepherd`, {
      serviceId: conn1.serviceId,
      model: 'claude-3-7-sonnet',
      options: {},
    });
    expect(dr1.status).toBe(200);
    const dr2 = await rest({ ...bob.cookieHeader, 'If-Match': String(dr1.body.revision) }, 'PUT', `/projects/${scope.projectId}/default-role-profiles/shepherd`, {
      serviceId: conn2.serviceId,
      model: 'claude-3-7-sonnet',
      effort: 'high',
      options: {},
    });
    expect(dr2.status).toBe(202);
    const apDr = String(dr2.body.pendingApproval.approvalId);
    const decDr = await rest(alice.cookieHeader, 'POST', `/approvals/${apDr}/approve`, {
      stepUpToken: (await stepUpService.mint(alice.id, 'approval.decide', apDr, 'password')).token,
    });
    expect(decDr.status).toBe(200);
    const defProfRow = (await pool.query(
      `SELECT service_id::text AS sid, model, effort FROM scope_default_role_profiles WHERE scope_type = 'project' AND scope_id = $1 AND role = 'shepherd'`,
      [scope.projectId],
    )).rows[0];
    expect(defProfRow.sid).toBe(conn2.serviceId);
    expect(defProfRow.model).toBe('claude-3-7-sonnet');
    expect(defProfRow.effort).toBe('high');
  });

  it('SD-C2 Round 2 (3): CONNECTOR_SELECTION_INVALID details & message concealment parity across arm, rearm, claim, orchestration, mint & roles', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'r2-3a');
    // bobNoRead bearer credential omits services:read so private Alice Connectors are concealed to bobNoRead.bearer
    const bobNoRead = await makeHuman('user', 'r2-3b', [
      'tasks:read', 'tasks:write', 'projects:read', 'projects:write',
      'principals:read', 'services:invoke', 'approvals:read', 'approvals:decide', 'agents:mint',
    ]);
    const admin = await makeHuman('admin', 'r2-3adm');
    const { projectId: bobProj } = await makeProject(bobNoRead, 'r2-3');
    const connA = await makeConnector(alice.id, 'r2-3a', { selectability: 'shared', scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:read', 'services:invoke', 'agents:mint'] });
    const connB = await makeConnector(bobNoRead.id, 'r2-3b', {
      selectability: 'personal',
      scopes: ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'services:invoke', 'agents:mint'],
    });
    for (const verb of ['read', 'write']) {
      await pool.query(
        `INSERT INTO grants (grantee_id, resource_type, resource_id, verb)
         VALUES ($1::uuid, 'project', $2::uuid, $3) ON CONFLICT DO NOTHING`,
        [connB.principalId, bobProj, verb],
      );
    }

    const created = await rest(bobNoRead.cookieHeader, 'POST', '/tasks', {
      title: 'r2-3-conceal',
      project: bobProj,
      autoStart: true,
      executionProfile: { serviceId: connA.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const tid = String(created.body.task.id);

    // Request an agent mint while connA is shared (so approval sits ready for collect / decide checks)
    const mintApReq = await rest(connB.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: tid,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect([201, 202]).toContain(mintApReq.status);
    const mintApId = String(mintApReq.body.approval?.id ?? '');

    // Downgrade connA -> personal (bearer callers without services:read cannot read connA; admin & alice can)
    expect((await rest(alice.cookieHeader, 'PUT', `/services/${connA.serviceId}/selectability`, {
      selectability: 'personal',
      stepUpToken: (await stepUpService.mint(alice.id, 'service.selectability.set', connA.serviceId, 'password')).token,
    })).status).toBe(200);

    // 1) POST /tasks/:id/arm & /rearm: bearer without services:read omits serviceId; admin includes serviceId
    expect((await rest(bobNoRead.bearer, 'POST', `/tasks/${tid}/park`, {})).status).toBe(200);

    const armNonReader = await rest(bobNoRead.bearer, 'POST', `/tasks/${tid}/arm`, {});
    expect(armNonReader.status).toBe(409);
    expect(armNonReader.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    expect(armNonReader.body.details).toEqual({ role: 'implementer' });
    expect(armNonReader.text).not.toContain(connA.serviceId);

    const rearmNonReader = await rest(bobNoRead.bearer, 'POST', `/tasks/${tid}/rearm`, {});
    expect(rearmNonReader.status).toBe(409);
    expect(rearmNonReader.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    expect(rearmNonReader.body.details).toEqual({ role: 'implementer' });
    expect(rearmNonReader.text).not.toContain(connA.serviceId);

    const armReader = await rest(admin.cookieHeader, 'POST', `/tasks/${tid}/arm`, {});
    expect(armReader.status).toBe(409);
    expect(armReader.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    expect(armReader.body.details).toEqual({ role: 'implementer', serviceId: connA.serviceId });
    expect(armReader.body.error).toContain(connA.serviceId);

    // 2) POST /tasks/orchestration/:id/claim & heartbeat: orchestrator non-reader bearer vs reader admin bearer
    const orchNoRead = await makeHuman('user', 'r2-3orch', [
      'tasks:read', 'tasks:write', 'projects:read', 'services:invoke',
    ]);
    await pool.query(
      `UPDATE principals SET role = 'qa' WHERE id = (SELECT principal_id FROM services WHERE slug = $1 LIMIT 1)`,
      [`caller-${orchNoRead.handle}`],
    );
    const orchBearer = orchNoRead.bearer;
    await pool.query(
      `INSERT INTO grants (grantee_id, resource_type, resource_id, verb)
       VALUES ($1::uuid, 'project', $2::uuid, 'write') ON CONFLICT DO NOTHING`,
      [orchNoRead.id, bobProj],
    );
    await pool.query(`UPDATE tasks SET auto_start = TRUE WHERE id = $1::uuid`, [tid]);
    const tRow = (await pool.query(`SELECT updated_at FROM tasks WHERE id = $1::uuid`, [tid])).rows[0];
    const orchNonReader = await rest(orchBearer, 'POST', `/tasks/orchestration/${tid}/claim`, {
      snapshotUpdatedAt: new Date(tRow.updated_at).toISOString(),
      harness: 'hermes',
      resourceKey: `rk-${tag()}`,
    });
    expect(orchNonReader.status).toBe(409);
    expect(orchNonReader.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    expect(orchNonReader.body.details).toEqual({ role: 'implementer' });
    expect(orchNonReader.text).not.toContain(connA.serviceId);

    const orchReader = await rest(admin.cookieHeader, 'POST', `/tasks/orchestration/${tid}/claim`, {
      snapshotUpdatedAt: new Date(tRow.updated_at).toISOString(),
      harness: 'hermes',
      resourceKey: `rk-${tag()}`,
    });
    expect(orchReader.status).toBe(409);
    expect(orchReader.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    expect(orchReader.body.details).toEqual({ role: 'implementer', serviceId: connA.serviceId });
    expect(orchReader.body.error).toContain(connA.serviceId);

    // Heartbeat parity
    const lease = (await pool.query(
      `INSERT INTO task_execution_leases (task_id, resource_key, harness, status, claimed_task_updated_at, expires_at)
       VALUES ($1::uuid, $2, 'hermes', 'active', NOW(), NOW() + interval '5 minutes') RETURNING id::text AS id`,
      [tid, `rk-hb-${tag()}`],
    )).rows[0];
    const hbNonReader = await rest(orchBearer, 'POST', `/tasks/orchestration/${tid}/lease/${lease.id}/heartbeat`, { sessionKey: 's1' });
    expect(hbNonReader.status).toBe(409);
    expect(hbNonReader.body.details).toEqual({ role: 'implementer' });
    expect(hbNonReader.text).not.toContain(connA.serviceId);

    const hbReader = await rest(admin.cookieHeader, 'POST', `/tasks/orchestration/${tid}/lease/${lease.id}/heartbeat`, { sessionKey: 's1' });
    expect(hbReader.status).toBe(409);
    expect(hbReader.body.details).toEqual({ role: 'implementer', serviceId: connA.serviceId });

    // 3) Agent mint request / decide / collect / warrant parity
    const mReqNonReader = await rest(connB.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: tid,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect(mReqNonReader.status).toBe(409);
    expect(mReqNonReader.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    expect(mReqNonReader.body.details).toEqual({ role: 'implementer' });
    expect(mReqNonReader.text).not.toContain(connA.serviceId);

    const mReqReader = await rest(connA.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: tid,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect(mReqReader.status).toBe(409);
    expect(mReqReader.body.code).toBe('CONNECTOR_SELECTION_INVALID');
    expect(mReqReader.body.details).toEqual({ role: 'implementer', serviceId: connA.serviceId });

    // Warrant mint parity
    const warrantB = await warrantService.create({
      name: `r2-war-${tag()}`,
      holderPrincipalId: connB.principalId,
      anchors: [{ anchorType: 'task', anchorId: tid }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [tid], verbs: ['read', 'write'] }],
      ceilingScopes: ['tasks:read', 'tasks:write'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: admin.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } }, { principalId: admin.id, handle: admin.handle, authMethod: 'system' });
    const wMintNonReader = await rest(connB.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: tid,
      via: 'warrant',
      warrantId: warrantB.id,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      requestedRules: [],
    });
    expect(wMintNonReader.status).toBe(409);
    expect(wMintNonReader.body.details).toEqual({ role: 'implementer' });
    expect(wMintNonReader.text).not.toContain(connA.serviceId);

    if (mintApId) {
      const decAdmin = await rest(admin.cookieHeader, 'POST', `/approvals/${mintApId}/approve`, {
        stepUpToken: (await stepUpService.mint(admin.id, 'approval.decide', mintApId, 'password')).token,
      });
      expect(decAdmin.status).toBe(409);
      expect(decAdmin.body.code).toBe('CONNECTOR_SELECTION_INVALID');
      expect(decAdmin.body.details).toEqual({ role: 'implementer', serviceId: connA.serviceId });

      await pool.query(`UPDATE approvals SET status = 'approved', approved_scopes = '["tasks:read","tasks:write"]'::jsonb, decided_at = NOW(), collect_expires_at = NOW() + interval '1 day' WHERE id = $1::uuid`, [mintApId]);
      const colNonReader = await rest(connB.bearer, 'POST', `/delegation/agent-mints/${mintApId}/collect`, {});
      expect(colNonReader.status).toBe(409);
      expect(colNonReader.body.details).toEqual({ role: 'implementer' });
      expect(colNonReader.text).not.toContain(connA.serviceId);
    }

    // 4) POST /tasks/:id/roles with Task writer lacking services:read -> identical 422 TASK_ROLE_PRINCIPAL_UNAVAILABLE vs nonexistent
    const rolePrivate = await rest(connB.bearer, 'PATCH', `/tasks/${tid}/roles`, { verifierPrincipalId: connA.principalId });
    const roleMissing = await rest(connB.bearer, 'PATCH', `/tasks/${tid}/roles`, { verifierPrincipalId: NONEXISTENT_UUID });
    expect(rolePrivate.status).toBe(422);
    expect(roleMissing.status).toBe(422);
    expect(rolePrivate.body).toEqual(roleMissing.body);
  });

  it('SD-C2 Round 2 (4): admin session naming non-person-owned Connector via roleProfiles.shepherd & roleProfiles field concealment parity', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'r2-4a');
    const bobNoRead = await makeHuman('user', 'r2-4b', [
      'tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:invoke',
    ]);
    const admin = await makeHuman('admin', 'r2-4adm');
    const { projectId: bobProj } = await makeProject(bobNoRead, 'r2-4');
    const { projectId: admProj } = await makeProject(admin, 'r2-4adm');
    const unowned = await makeConnector(alice.id, 'r2-4un', { selectability: 'personal', unowned: true });
    const priv = await makeConnector(alice.id, 'r2-4pr', { selectability: 'personal' });

    const admCreate = await rest(admin.cookieHeader, 'POST', '/tasks', {
      title: 'r2-4-admin-rp',
      project: admProj,
      roleProfiles: { shepherd: { serviceId: unowned.serviceId, options: {} } },
    });
    expect(admCreate.status).toBe(201);
    expect(admCreate.body.task.roleNamings?.shepherd?.basis).toBe('admin');

    const auditAdm = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.connector_selection.admin_named' AND metadata->>'serviceId' = $1 ORDER BY occurred_at DESC LIMIT 1`,
      [unowned.serviceId],
    );
    expect(auditAdm.rows.length).toBeGreaterThanOrEqual(1);

    // Concealment parity on POST /tasks & PATCH /tasks/:id for roleProfiles.shepherd.serviceId via non-reader bearer
    const cPriv = await rest(bobNoRead.bearer, 'POST', '/tasks', {
      title: 'r2-4-conceal',
      project: bobProj,
      roleProfiles: { shepherd: { serviceId: priv.serviceId, options: {} } },
    });
    const cMiss = await rest(bobNoRead.bearer, 'POST', '/tasks', {
      title: 'r2-4-conceal',
      project: bobProj,
      roleProfiles: { shepherd: { serviceId: NONEXISTENT_UUID, options: {} } },
    });
    expect(cPriv.status).toBe(422);
    expect(cMiss.status).toBe(422);
    expect(cPriv.body.code).toBe('PROFILE_SERVICE_NOT_FOUND');
    expect(cPriv.body.field).toBe('roleProfiles.shepherd.serviceId');
    expect(cPriv.body.field).toBe(cMiss.body.field);

    const baseTask = await rest(bobNoRead.cookieHeader, 'POST', '/tasks', { title: 'r2-4-patch', project: bobProj });
    expect(baseTask.status).toBe(201);
    const tid = String(baseTask.body.task.id);
    const pPriv = await rest(bobNoRead.bearer, 'PATCH', `/tasks/${tid}`, {
      roleProfiles: { shepherd: { serviceId: priv.serviceId, options: {} } },
    });
    const pMiss = await rest(bobNoRead.bearer, 'PATCH', `/tasks/${tid}`, {
      roleProfiles: { shepherd: { serviceId: NONEXISTENT_UUID, options: {} } },
    });
    expect(pPriv.status).toBe(422);
    expect(pMiss.status).toBe(422);
    expect(pPriv.body.field).toBe('roleProfiles.shepherd.serviceId');
    expect(pPriv.body.field).toBe(pMiss.body.field);
  });

  it('SD-C2 Round 2 (5): MCP relayhall_task_create & relayhall_task_update surface pendingApprovals & pendingApproval', async () => {
    await setEnforced(true);
    const alice = await makeHuman('user', 'r2-5a');
    const bob = await makeHuman('user', 'r2-5b');
    const { projectId: bobProj } = await makeProject(bob, 'r2-5');
    const connOA = await makeConnector(alice.id, 'r2-5oa', { selectability: 'on_approval' });

    await mcpCall(bob.bearer, 'relayhall_brief_compile', { session: true });
    const mcpCreate = await mcpCall(bob.bearer, 'relayhall_task_create', {
      title: 'r2-5-mcp-create-oa',
      project: bobProj,
      executionProfile: { serviceId: connOA.serviceId, options: {} },
      idempotencyKey: `sdc2-mcp-${crypto.randomUUID()}`,
    });
    expect(mcpCreate.isError).toBe(false);
    expect(mcpCreate.text).toContain('pendingApprovals');
    expect(mcpCreate.text).toContain('implementer');

    const base = await rest(bob.cookieHeader, 'POST', '/tasks', { title: 'r2-5-mcp-upd', project: bobProj });
    expect(base.status).toBe(201);
    const tid = String(base.body.task.id);

    const mcpUpd = await mcpCall(bob.bearer, 'relayhall_task_update', {
      task: tid,
      executionProfile: { serviceId: connOA.serviceId, options: {} },
      idempotencyKey: `sdc2-mcp-${crypto.randomUUID()}`,
    });
    expect(mcpUpd.isError).toBe(false);
    expect(mcpUpd.text).toContain('Pending approval');
    expect(mcpUpd.text).toContain('approvalId');
  });
});
