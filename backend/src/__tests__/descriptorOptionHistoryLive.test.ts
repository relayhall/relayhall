/**
 * Connector option lifecycle, slice OL-1 (card e8abb985) — live PG16 + REST + MCP:
 *   - PUT /services/:id/descriptor (and ?dryRun=true) answers `diff` and
 *     `impact`; the dry run writes nothing (no version, no audit row).
 *   - impact counts ONLY holders the publisher may read (design §11 Q9): the
 *     same dry run measured under a reader of one Task counts one Task role.
 *   - every Connector publish writes `service.descriptor_publish` with diff
 *     counts and no held value (C3).
 *   - GET /services/:id/descriptor/history and /diff, and the MCP tools
 *     relayhall_service_descriptor_history / _diff: the withdrawn model keeps
 *     its label and names the version that withdrew it; concealment equals
 *     relayhall_service_descriptor_get's (a non-Connector and an absent id
 *     answer identically on MCP; a reader's history status equals their
 *     descriptor status).
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:option-history`).
 */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('descriptorOptionHistoryLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for descriptorOptionHistoryLive; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'ol1-option-history-live-jwt-0123456789',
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
  handle: string;
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}

const createdPrincipalIds: string[] = [];
const createdServiceIds: string[] = [];
const createdTaskIds: string[] = [];
const createdProjectIds: string[] = [];

async function makeHuman(role: 'admin' | 'user', prefix: string, scopes: string[]): Promise<Caller> {
  const handle = `ol1-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2)
     RETURNING id::text AS id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  createdPrincipalIds.push(id);
  const reg = await serviceRegistry.register({
    slug: `caller-${handle}`,
    name: `Caller ${handle}`,
    kind: 'connector',
    ownerAccountId: id,
  }, id);
  createdServiceIds.push(reg.id);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const { fullKey: rawToken } = await principalService.issueCredential({
    principalId: String(svcRow.pid),
    label: `key-${handle}`,
    scopes,
    createdByPrincipalId: id,
  }, { principalId: id, handle, authMethod: 'session' });
  const sess = await loginSessionService.mint({ principalId: id });
  return {
    id,
    handle,
    bearer: { Authorization: `Bearer ${rawToken}` },
    cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  };
}

async function reqJson(
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${origin}${reqPath}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsedBody: any = null;
  try { parsedBody = JSON.parse(text); } catch { parsedBody = text; }
  return { status: res.status, json: parsedBody };
}

async function mcpCall(
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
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

async function privateTask(creator: string, status = 'todo'): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO tasks (title, status, visibility, creator_principal_id)
     VALUES ($1, $2, 'private', $3) RETURNING id`,
    [`ol1 task ${tag()}`, status, creator],
  )).rows[0].id);
  createdTaskIds.push(id);
  return id;
}

async function pinWorker(taskId: string, serviceId: string, model: string): Promise<void> {
  await pool.query(
    `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, model)
     VALUES ($1, 'implementer', $2, 1, $3)`,
    [taskId, serviceId, model],
  );
}

const V1 = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [
      { value: 'ol1-opus', label: 'Opus (legacy)' },
      { value: 'ol1-sonnet', label: 'Sonnet' },
    ] },
  ],
  units: [{ unitRef: 'flow:review', kind: 'workflow', title: 'Review flow', roles: ['implementer', 'shepherd'] }],
};
const V2 = { options: [{ key: 'model', label: 'Model', type: 'enum', values: [{ value: 'ol1-sonnet', label: 'Sonnet' }] }] };

describe('Connector option lifecycle OL-1 live: publish diff + impact, audit row, history and diff reads', () => {
  let admin: Caller;
  let bob: Caller;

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
    admin = await makeHuman('admin', 'admin', ['services:read', 'services:write', 'services:admin', 'tasks:read']);
    bob = await makeHuman('user', 'bob', ['services:read', 'tasks:read']);
  });

  afterAll(async () => {
    for (const tid of createdTaskIds) {
      await pool.query('DELETE FROM task_role_profiles WHERE task_id = $1::uuid', [tid]).catch(() => {});
      await pool.query('DELETE FROM tasks WHERE id = $1::uuid', [tid]).catch(() => {});
    }
    for (const pid of createdProjectIds) {
      await pool.query("DELETE FROM scope_default_role_profiles WHERE scope_type = 'project' AND scope_id = $1::uuid", [pid]).catch(() => {});
      await pool.query('DELETE FROM projects WHERE id = $1::uuid', [pid]).catch(() => {});
    }
    for (const sid of createdServiceIds) {
      await pool.query('DELETE FROM service_descriptor_versions WHERE service_id = $1::uuid', [sid]).catch(() => {});
      await pool.query('DELETE FROM services WHERE id = $1::uuid', [sid]).catch(() => {});
    }
    for (const pid of createdPrincipalIds) {
      await pool.query('DELETE FROM auth_sessions WHERE principal_id = $1::uuid', [pid]).catch(() => {});
      await pool.query('DELETE FROM principal_credentials WHERE principal_id = $1::uuid', [pid]).catch(() => {});
      await pool.query('DELETE FROM principals WHERE id = $1::uuid', [pid]).catch(() => {});
    }
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('dry run answers diff + impact over readable holders and writes nothing; the publish writes one audit row; history, diff and MCP agree', async () => {
    const slug = `ol1-conn-${tag()}`;
    const created = await reqJson('POST', '/services', admin.cookieHeader, { slug, name: 'OL-1 Connector', kind: 'connector', descriptor: V1 });
    expect(created.status).toBe(201);
    const serviceId = created.json.service.id as string;
    createdServiceIds.push(serviceId);
    if (created.json.service.principalId) createdPrincipalIds.push(created.json.service.principalId);

    // Holders: two open worker roles on the withdrawn model (one created by Bob), one on the
    // surviving model, one closed Task (never counted), one Project default on the unit v2 drops.
    const tAdmin = await privateTask(admin.id);
    const tBob = await privateTask(bob.id);
    const tKept = await privateTask(admin.id);
    const tDone = await privateTask(admin.id, 'completed');
    await pinWorker(tAdmin, serviceId, 'ol1-opus');
    await pinWorker(tBob, serviceId, 'ol1-opus');
    await pinWorker(tKept, serviceId, 'ol1-sonnet');
    await pinWorker(tDone, serviceId, 'ol1-opus');
    const projectId = String((await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
      [`ol1 project ${tag()}`, admin.id])).rows[0].id);
    createdProjectIds.push(projectId);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, unit_ref)
       VALUES ('project', $1, 'shepherd', $2, 1, 'flow:review')`,
      [projectId, serviceId],
    );

    const auditCount = async () => Number((await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'service.descriptor_publish' AND resource_id = $1`,
      [serviceId])).rows[0].n);
    const auditBefore = await auditCount();
    // The registration published v1 through the same writer, so it left the first row.
    expect(auditBefore).toBe(1);

    const revision = (await reqJson('GET', `/services/${serviceId}`, admin.cookieHeader)).json.service.revision;
    const dry = await reqJson('PUT', `/services/${serviceId}/descriptor?dryRun=true`, { ...admin.cookieHeader, 'If-Match': revision }, { descriptor: V2 });
    expect(dry.status).toBe(201);
    expect(dry.json.dryRun).toBe(true);
    expect(dry.json.previousVersion).toBe(1);
    expect(dry.json.diff.withdrawn.map((w: any) => [w.address, w.label])).toEqual([
      ['model=ol1-opus', 'Opus (legacy)'],
      ['unit:flow:review', 'Review flow'],
    ]);
    expect(dry.json.impact).toMatchObject({
      countedOver: 'readable_holders',
      previousVersion: 1,
      classes: {
        CHOICE_WITHDRAWN: { taskRoles: 2, projectDefaults: 0, phaseDefaults: 0, total: 2 },
        UNIT_WITHDRAWN: { taskRoles: 0, projectDefaults: 1, total: 1 },
        REQUIRED_MISSING: { total: 0 },
      },
      holders: { taskRoles: 2, projectDefaults: 1, total: 3 },
    });
    // The dry run wrote nothing.
    const versionsAfterDry = await reqJson('GET', `/services/${serviceId}/descriptor/versions`, admin.cookieHeader);
    expect(versionsAfterDry.json.versions.map((v: any) => v.version)).toEqual([1]);
    expect(await auditCount()).toBe(auditBefore);

    // §11 Q9: the same measurement under Bob's read authority counts only the Task he can read.
    const bobActor = { principalId: bob.id, handle: bob.handle, role: 'user', scopes: ['services:read', 'tasks:read'], authenticated: true };
    const bobDry = await serviceRegistry.publishDescriptor(serviceId, V2, revision, bob.id, { dryRun: true, impactActor: bobActor });
    expect(bobDry.impact.classes.CHOICE_WITHDRAWN).toMatchObject({ taskRoles: 1, total: 1 });
    expect(bobDry.impact.holders).toMatchObject({ taskRoles: 1, projectDefaults: 0, total: 1 });

    // The real publish writes v2 and exactly one audit row with counts only.
    const pub = await reqJson('PUT', `/services/${serviceId}/descriptor`, { ...admin.cookieHeader, 'If-Match': revision }, { descriptor: V2 });
    expect(pub.status).toBe(201);
    expect(pub.json.descriptorVersion.version).toBe(2);
    expect(pub.json.impact.holders.total).toBe(3);
    expect(await auditCount()).toBe(auditBefore + 1);
    const audit = (await pool.query(
      `SELECT actor_principal_id::text AS actor, metadata FROM audit_events
        WHERE action = 'service.descriptor_publish' AND resource_id = $1 AND metadata->>'version' = '2'`,
      [serviceId])).rows[0];
    expect(audit.actor).toBe(admin.id);
    expect(audit.metadata).toMatchObject({ slug, previousVersion: 1, version: 2, diff: { added: 0, withdrawn: 2, changed: 0 } });
    expect(JSON.stringify(audit.metadata)).not.toContain('ol1-opus');

    // History (REST): the withdrawn model keeps its label and names v2.
    const history = await reqJson('GET', `/services/${serviceId}/descriptor/history?status=withdrawn`, admin.cookieHeader);
    expect(history.status).toBe(200);
    expect(history.json.currentVersion).toBe(2);
    expect(history.json.withdrawnCount).toBe(2);
    const opus = history.json.choices.find((c: any) => c.address === 'model=ol1-opus');
    expect(opus).toMatchObject({ status: 'withdrawn', label: 'Opus (legacy)', convention: 'model' });
    expect(opus.intervals).toEqual([expect.objectContaining({ fromVersion: 1, toVersion: 1, retiredInVersion: 2, retiredByPrincipalId: admin.id })]);
    expect(history.json.versions.map((v: any) => [v.version, v.withdrawn, v.current])).toEqual([[2, 2, true], [1, 0, false]]);

    // Diff (REST) defaults to v1 -> v2; a bad query value is 400.
    const diff = await reqJson('GET', `/services/${serviceId}/descriptor/diff`, admin.cookieHeader);
    expect(diff.status).toBe(200);
    expect([diff.json.from, diff.json.to]).toEqual([1, 2]);
    expect(diff.json.diff.withdrawn.map((w: any) => w.address)).toEqual(['model=ol1-opus', 'unit:flow:review']);
    expect((await reqJson('GET', `/services/${serviceId}/descriptor/diff?from=0`, admin.cookieHeader)).status).toBe(400);
    expect((await reqJson('GET', `/services/${serviceId}/descriptor/diff?from=9`, admin.cookieHeader)).status).toBe(404);

    // MCP: concise and detailed answers carry the same facts.
    const mcpHist = await mcpCall(admin.bearer, 'relayhall_service_descriptor_history', { serviceId: slug });
    expect(mcpHist.isError).toBe(false);
    expect(mcpHist.text).toContain('model=ol1-opus "Opus (legacy)" withdrawn in v2');
    const mcpDiff = await mcpCall(admin.bearer, 'relayhall_service_descriptor_diff', { serviceId, from: 1, to: 2, response_format: 'detailed' });
    expect(mcpDiff.isError).toBe(false);
    expect(JSON.parse(mcpDiff.text).diff.withdrawn.map((w: any) => w.address)).toEqual(['model=ol1-opus', 'unit:flow:review']);

    // Concealment equals relayhall_service_descriptor_get's.
    const absentId = '00000000-0000-4000-8000-999999999999';
    for (const tool of ['relayhall_service_descriptor_history', 'relayhall_service_descriptor_diff']) {
      const absent = await mcpCall(bob.bearer, tool, { serviceId: absentId, response_format: 'detailed' });
      expect(absent.isError).toBe(true);
      const bobGet = await mcpCall(bob.bearer, 'relayhall_service_descriptor_get', { serviceId, response_format: 'detailed' });
      const bobTool = await mcpCall(bob.bearer, tool, { serviceId, response_format: 'detailed' });
      expect(bobTool.isError).toBe(bobGet.isError);
      if (bobGet.isError) expect(bobTool.text).toBe(absent.text);
    }
    const bobRestDesc = await reqJson('GET', `/services/${serviceId}/descriptor`, bob.bearer);
    const bobRestHist = await reqJson('GET', `/services/${serviceId}/descriptor/history`, bob.bearer);
    expect(bobRestHist.status).toBe(bobRestDesc.status);

    // A non-Connector Service answers on MCP exactly as an absent id.
    const plain = await reqJson('POST', '/services', admin.cookieHeader, { slug: `ol1-plain-${tag()}`, name: 'Plain', kind: 'service' });
    expect(plain.status).toBe(201);
    createdServiceIds.push(plain.json.service.id);
    const pubPlain = await reqJson('PUT', `/services/${plain.json.service.id}/descriptor`, {
      ...admin.cookieHeader, 'If-Match': plain.json.service.revision,
    }, { descriptor: { options: [{ key: 'mode', type: 'string' }] } });
    expect(pubPlain.status).toBe(201);
    for (const tool of ['relayhall_service_descriptor_history', 'relayhall_service_descriptor_diff']) {
      const adminAbsent = await mcpCall(admin.bearer, tool, { serviceId: absentId, response_format: 'detailed' });
      const nonConnector = await mcpCall(admin.bearer, tool, { serviceId: plain.json.service.id, response_format: 'detailed' });
      expect(nonConnector.isError).toBe(true);
      expect(nonConnector.text).toBe(adminAbsent.text);
    }
  });

  // Verifier OL-1 nice-to-have (Report 9c27cd54), folded in by OL-2: concealment is
  // asserted UNCONDITIONALLY, on a Connector the second Account cannot read.
  it('an Account that cannot read the Connector gets the absent-id answer on REST history and diff and on MCP (unconditional)', async () => {
    const slug = `ol1-hidden-${tag()}`;
    const created = await reqJson('POST', '/services', admin.cookieHeader, { slug, name: 'OL-1 hidden Connector', kind: 'connector', descriptor: V1 });
    expect(created.status).toBe(201);
    const serviceId = created.json.service.id as string;
    createdServiceIds.push(serviceId);
    if (created.json.service.principalId) createdPrincipalIds.push(created.json.service.principalId);
    const revision = (await reqJson('GET', `/services/${serviceId}`, admin.cookieHeader)).json.service.revision;
    expect((await reqJson('PUT', `/services/${serviceId}/descriptor`, { ...admin.cookieHeader, 'If-Match': revision }, { descriptor: V2 })).status).toBe(201);

    // Services are 'shared' objects (AuthorizationRepository): with services:read an Account
    // reads every Connector, so Bob CAN read it (asserted, not assumed) and the Account that
    // cannot is one without that scope. The precondition is asserted for both.
    expect((await reqJson('GET', `/services/${serviceId}/descriptor`, bob.bearer)).status).toBe(200);
    const carol = await makeHuman('user', 'carol', ['tasks:read']);
    const carolDescriptor = await reqJson('GET', `/services/${serviceId}/descriptor`, carol.bearer);
    expect(carolDescriptor.status).not.toBe(200);
    const absentId = '00000000-0000-4000-8000-999999999998';
    for (const suffix of ['history', 'diff']) {
      const hidden = await reqJson('GET', `/services/${serviceId}/descriptor/${suffix}`, carol.bearer);
      const absent = await reqJson('GET', `/services/${absentId}/descriptor/${suffix}`, carol.bearer);
      expect(hidden.status).toBe(carolDescriptor.status);
      expect(hidden.status).toBe(absent.status);
      expect(hidden.json).toEqual(absent.json);
      expect(JSON.stringify(hidden.json)).not.toContain('Opus (legacy)');
    }
    for (const tool of ['relayhall_service_descriptor_history', 'relayhall_service_descriptor_diff']) {
      const hidden = await mcpCall(carol.bearer, tool, { serviceId, response_format: 'detailed' });
      const absent = await mcpCall(carol.bearer, tool, { serviceId: absentId, response_format: 'detailed' });
      expect(hidden.isError).toBe(true);
      expect(hidden.text).toBe(absent.text);
    }
  });

  // Verifier OL-1 nice-to-have (Report 9c27cd54), folded in by OL-2: a pinned Shepherd or
  // Verifier profile on a Task that has no holder at all is counted (IS DISTINCT FROM 'human').
  it('impact counts a pinned Shepherd/Verifier profile on a Task with no holder; a Person holder is still skipped', async () => {
    const slug = `ol1-noholder-${tag()}`;
    const created = await reqJson('POST', '/services', admin.cookieHeader, { slug, name: 'OL-1 holderless', kind: 'connector', descriptor: V1 });
    expect(created.status).toBe(201);
    const serviceId = created.json.service.id as string;
    createdServiceIds.push(serviceId);
    if (created.json.service.principalId) createdPrincipalIds.push(created.json.service.principalId);
    const noHolder = await privateTask(admin.id);
    const personHeld = await privateTask(admin.id);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [personHeld, bob.id]);
    for (const t of [noHolder, personHeld]) {
      await pool.query(
        `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, model) VALUES ($1, 'shepherd', $2, 1, 'ol1-opus')`,
        [t, serviceId],
      );
    }
    const revision = (await reqJson('GET', `/services/${serviceId}`, admin.cookieHeader)).json.service.revision;
    const dry = await reqJson('PUT', `/services/${serviceId}/descriptor?dryRun=true`, { ...admin.cookieHeader, 'If-Match': revision }, { descriptor: V2 });
    expect(dry.status).toBe(201);
    expect(dry.json.impact.classes.CHOICE_WITHDRAWN).toMatchObject({ taskRoles: 1, total: 1 });
  });
});
