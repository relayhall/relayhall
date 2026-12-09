/**
 * Execution Options v3.8 X2 — Live PG16 + REST + MCP descriptor read & publish warnings:
 *   - Publish shape checks & warnings[] on POST /api/services & PUT /api/services/:id/descriptor
 *   - Non-refusal / warnings[] surfaced on GET /api/services/:id/descriptor
 *   - New read-only MCP tool `relayhall_service_descriptor_get` (E1370):
 *       * requires services:read (403 without)
 *       * returns readable Connector's current & historical descriptor (options, availableWhen, units, personality: 'ignored', warnings)
 *       * conceals unreadable private Connectors AND non-Connector Services identically to absent UUID/slug (404 RESOURCE_NOT_FOUND)
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:mcp-descriptor-read`).
 */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('mcpDescriptorReadLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for mcpDescriptorReadLive; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'x2-mcp-descriptor-read-live-jwt-0123456789',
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

async function makeHuman(role: 'admin' | 'user', prefix: string, scopes: string[]): Promise<Caller> {
  const handle = `x2-${prefix}-${tag()}`;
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
  try {
    parsedBody = JSON.parse(text);
  } catch {
    parsedBody = text;
  }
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

describe('Execution Options v3.8 X2 — publish warnings & MCP descriptor read live', () => {
  let admin: Caller;
  let bob: Caller;
  let noSvcRead: Caller;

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
    noSvcRead = await makeHuman('user', 'nosvcread', ['tasks:read']);
  });

  afterAll(async () => {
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

  it('publishes X2 descriptor with availableWhen, personality: ignored, units, and warnings[] on REST & MCP', async () => {
    const slug = `x2-conn-${tag()}`;
    const v1Desc = {
      personality: 'ignored',
      options: [
        {
          key: 'model',
          type: 'enum',
          required: true,
          values: [{ value: 'claude-opus-4-5' }, { value: 'claude-sonnet-4-5' }],
        },
        {
          key: 'effort',
          type: 'enum',
          values: [
            { value: 'medium' },
            { value: 'high', availableWhen: [{ setting: 'model', in: ['claude-opus-4-5'] }] },
            {
              value: 'max',
              availableWhen: [
                { setting: 'model', in: ['claude-opus-4-5'] },
                { setting: 'model', in: ['claude-sonnet-4-5'] },
              ],
            },
          ],
        },
      ],
      units: [
        {
          unitRef: 'workflow:review-assist',
          kind: 'workflow',
          title: 'Review Assist',
          roles: ['shepherd'],
          inputs: [
            {
              key: 'depth',
              type: 'enum',
              values: [{ value: 'shallow' }, { value: 'deep' }],
              availableWhen: [{ setting: 'effort', in: ['high'] }],
            },
          ],
        },
      ],
    };

    const created = await reqJson('POST', '/services', admin.cookieHeader, {
      slug,
      name: 'X2 Test Connector',
      kind: 'connector',
      descriptor: v1Desc,
    });
    expect(created.status).toBe(201);
    const serviceId = created.json.service.id as string;
    createdServiceIds.push(serviceId);
    if (created.json.service.principalId) createdPrincipalIds.push(created.json.service.principalId);
    expect(created.json.warnings).toEqual([
      expect.objectContaining({
        code: 'DESCRIPTOR_CHOICE_NEVER_AVAILABLE',
        field: 'descriptor.options[1].values[2]',
      }),
    ]);

    // Publish v2 without warnings, then check v1 and v2 via REST and MCP.
    const v2Desc = {
      personality: 'ignored',
      options: [
        { key: 'model', type: 'enum', required: true, values: [{ value: 'claude-opus-4-5' }] },
        { key: 'effort', type: 'enum', values: [{ value: 'high' }] },
      ],
    };
    const pub2 = await reqJson('PUT', `/services/${serviceId}/descriptor`, {
      ...admin.cookieHeader,
      'If-Match': created.json.service.revision,
    }, { descriptor: v2Desc });
    expect(pub2.status).toBe(201);
    expect(pub2.json.descriptorVersion.version).toBe(2);
    expect(pub2.json.warnings).toBeUndefined();

    // REST GET /descriptor/versions/1 still surfaces v1 warnings for Connector page.
    const getV1 = await reqJson('GET', `/services/${serviceId}/descriptor/versions/1`, admin.cookieHeader);
    expect(getV1.status).toBe(200);
    expect(getV1.json.warnings).toEqual(created.json.warnings);

    // MCP detailed read (current v2) and historical (v1) as Alice (creator/readable).
    const mcpV2 = await mcpCall(admin.bearer, 'relayhall_service_descriptor_get', {
      serviceId: slug,
      response_format: 'detailed',
    });
    expect(mcpV2.isError).toBe(false);
    const parsedV2 = JSON.parse(mcpV2.text);
    expect(parsedV2.descriptorVersion.version).toBe(2);
    expect(parsedV2.descriptorVersion.descriptor.personality).toBe('ignored');

    const mcpV1Concise = await mcpCall(admin.bearer, 'relayhall_service_descriptor_get', {
      serviceId,
      version: 1,
      response_format: 'concise',
    });
    expect(mcpV1Concise.isError).toBe(false);
    expect(mcpV1Concise.text).toContain('descriptorVersion=1');
    expect(mcpV1Concise.text).toContain('personality=ignored');
    expect(mcpV1Concise.text).toContain('workflow:review-assist');
    expect(mcpV1Concise.text).toContain('DESCRIPTOR_CHOICE_NEVER_AVAILABLE');

    // Concealment parity (§3.7): the MCP tool answers Bob exactly as the existing REST read does. Where the
    // REST route conceals the Connector from Bob, MCP's answer is byte-identical to the one for an absent id.
    const absent = await mcpCall(bob.bearer, 'relayhall_service_descriptor_get', {
      serviceId: '00000000-0000-4000-8000-999999999999',
      response_format: 'detailed',
    });
    expect(absent.isError).toBe(true);
    const bobRest = await reqJson('GET', `/services/${serviceId}/descriptor`, bob.bearer);
    const bobMcp = await mcpCall(bob.bearer, 'relayhall_service_descriptor_get', {
      serviceId,
      response_format: 'detailed',
    });
    if (bobRest.status === 404) {
      expect(bobMcp.isError).toBe(true);
      expect(bobMcp.text).toBe(absent.text);
    } else {
      expect(bobRest.status).toBe(200);
      expect(bobMcp.isError).toBe(false);
      expect(JSON.parse(bobMcp.text).descriptorVersion.version).toBe(bobRest.json.descriptorVersion.version);
    }

    // Non-connector Service (readable by Admin) ALSO answers identically to absent UUID on MCP tool (§3.7).
    const plainSlug = `x2-plain-${tag()}`;
    const plainCreated = await reqJson('POST', '/services', admin.cookieHeader, {
      slug: plainSlug,
      name: 'Plain Service',
      kind: 'service',
    });
    expect(plainCreated.status).toBe(201);
    const plainId = plainCreated.json.service.id as string;
    createdServiceIds.push(plainId);
    const pubPlain = await reqJson('PUT', `/services/${plainId}/descriptor`, {
      ...admin.cookieHeader,
      'If-Match': plainCreated.json.service.revision,
    }, { descriptor: { options: [{ key: 'endpointMode', type: 'string' }] } });
    expect(pubPlain.status).toBe(201);

    const adminAbsent = await mcpCall(admin.bearer, 'relayhall_service_descriptor_get', {
      serviceId: '00000000-0000-4000-8000-999999999999',
      response_format: 'detailed',
    });
    const adminNonConnector = await mcpCall(admin.bearer, 'relayhall_service_descriptor_get', {
      serviceId: plainId,
      response_format: 'detailed',
    });
    expect(adminNonConnector.isError).toBe(true);
    expect(adminNonConnector.text).toBe(adminAbsent.text);

    // Caller without services:read is refused at route ceiling.
    const noScope = await mcpCall(noSvcRead.bearer, 'relayhall_service_descriptor_get', {
      serviceId,
    });
    expect(noScope.isError).toBe(true);
    expect(noScope.text).toContain('services:read');
  });

  it('refuses malformed §3.4 descriptor on PUT /api/services/:id/descriptor with 422', async () => {
    const slug = `x2-bad-${tag()}`;
    const created = await reqJson('POST', '/services', admin.cookieHeader, {
      slug,
      name: 'Bad Desc Test',
      kind: 'connector',
    });
    expect(created.status).toBe(201);
    const sid = created.json.service.id as string;
    createdServiceIds.push(sid);
    if (created.json.service.principalId) createdPrincipalIds.push(created.json.service.principalId);

    const badEffort = await reqJson('PUT', `/services/${sid}/descriptor`, {
      ...admin.cookieHeader,
      'If-Match': created.json.service.revision,
    }, {
      descriptor: {
        options: [{ key: 'effort', type: 'enum', values: [{ value: 'custom-level' }] }],
      },
    });
    expect(badEffort.status).toBe(422);
    expect(badEffort.json.code).toBe('DESCRIPTOR_INVALID_EFFORT_LEVEL');
  });
});
