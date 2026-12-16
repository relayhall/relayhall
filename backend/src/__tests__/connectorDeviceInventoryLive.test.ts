/**
 * Beta.277 Hotfix (`DEVICE_INVENTORY_FAILED`): Live PostgreSQL 16 verification for
 * `connectorDeviceBindingService.listInventory` and `GET /connectors/device-inventory`.
 *
 * Proves that `principal_credentials.scopes` (`JSONB` array) and `pc.transport`
 * aggregate cleanly on real PostgreSQL 16 (no `unnest(jsonb)` failure), API-only /
 * `metrics:read` connectors classify as `isApiOnly: true` without false blockers,
 * and normal unbound `mcp` connectors classify as `isApiOnly: false` and
 * `isUnboundLiveRegistration: true`.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('connectorDeviceInventoryLive', TEST_DB_URL, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for connectorDeviceInventoryLive; it never skips');
}
const parsed = new URL(TEST_DB_URL!);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'dev-inv-hotfix-jwt-0123456789abcdef',
  RELAYHALL_CREDENTIAL_KEYS:
    process.env.RELAYHALL_CREDENTIAL_KEYS || JSON.stringify({ k1: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_CREDENTIAL_ACTIVE_KEY: process.env.RELAYHALL_CREDENTIAL_ACTIVE_KEY || 'k1',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { registerProtectedRoutes } = require('../routeRegistry');
const { connectorDeviceBindingService } = require('../services/ConnectorDeviceBindingService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { apiErrorHandler } = require('../utils/apiErrors');

jest.setTimeout(60_000);

describe('connectorDeviceBindingService.listInventory (live PostgreSQL 16)', () => {
  let server: http.Server;
  let baseUrl = '';
  let ownerId = '';
  let ownerCookie = '';
  let apiOnlyConnectorId = '';
  let apiObjectScopesConnectorId = '';
  let mcpConnectorId = '';

  beforeAll(async () => {
    const tag = crypto.randomBytes(4).toString('hex');
    ownerId = (
      await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, 'Device Inventory Owner', 'active', 'user')
         RETURNING id::text AS id`,
        [`inv-owner-${tag}`],
      )
    ).rows[0].id;

    const ownerSess = await loginSessionService.mint({ principalId: ownerId });
    ownerCookie = `${SESSION_COOKIE_NAME}=${ownerSess.token}`;

    // 1. Draft API-only / metrics:read connector with real JSONB scopes + api transport
    const apiSvc = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `Prometheus Scraper ${tag}`,
        slug: `inv-prom-${tag}`,
        description: 'API-only metrics scraper',
        telemetryTier: 'none',
        ownerAccountId: ownerId,
      },
      ownerId,
    );
    apiOnlyConnectorId = String(
      (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1`, [apiSvc.id])).rows[0].pid,
    );
    await principalService.issueCredential(
      {
        principalId: apiOnlyConnectorId,
        scopes: ['metrics:read'],
        transport: 'api',
        label: 'prometheus-api-key',
      },
      { handle: 'test', authMethod: 'system' },
    );

    // 2. Draft API connector with non-array JSONB scopes edge case
    const apiObjSvc = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `API Object Scopes ${tag}`,
        slug: `inv-apiobj-${tag}`,
        description: 'Edge-case non-array JSONB scopes',
        telemetryTier: 'none',
        ownerAccountId: ownerId,
      },
      ownerId,
    );
    apiObjectScopesConnectorId = String(
      (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1`, [apiObjSvc.id])).rows[0].pid,
    );
    await pool.query(
      `INSERT INTO principal_credentials (principal_id, credential_type, key_id, secret_hash, scopes, transport, label)
       VALUES ($1::uuid, 'api_key', $2, $3, '{}'::jsonb, 'api', 'non-array-scopes')`,
      [
        apiObjectScopesConnectorId,
        `k_${tag}obj`,
        crypto.createHash('sha256').update(`secret-${tag}`).digest('hex'),
      ],
    );

    // 3. Normal unbound MCP connector (published, delivery_mode = 'poll', full telemetry)
    const mcpSvc = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `MCP Runner ${tag}`,
        slug: `inv-mcp-${tag}`,
        description: 'Standard MCP connector',
        telemetryTier: 'full',
        ownerAccountId: ownerId,
        descriptor: { options: [], telemetry: { tier: 'full', products: ['claude-code'] } },
      },
      ownerId,
    );
    await pool.query(`UPDATE services SET status = 'published', delivery_mode = 'poll' WHERE id = $1`, [mcpSvc.id]);
    mcpConnectorId = String(
      (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1`, [mcpSvc.id])).rows[0].pid,
    );
    await principalService.issueCredential(
      {
        principalId: mcpConnectorId,
        scopes: ['tasks:read', 'tasks:write', 'reports:read'],
        transport: 'mcp',
        label: 'mcp-connector-key',
      },
      { handle: 'test', authMethod: 'system' },
    );

    const app = express();
    app.use(express.json());
    const protectedRouter = express.Router();
    protectedRouter.use(authMiddleware, sharedAuthorizationMiddleware);
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => protectedRouter.use(mountPath, ...handlers));
    app.use('/', protectedRouter);
    app.use(apiErrorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 30_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('aggregates JSONB credential scopes and transport without SQL error and classifies API-only vs unbound MCP connectors', async () => {
    const result = await connectorDeviceBindingService.listInventory({
      viewerAccountId: ownerId,
      accountId: ownerId,
      includeDraft: true,
    });

    const apiItem = result.items.find((i: any) => i.connectorPrincipalId === apiOnlyConnectorId);
    const apiObjItem = result.items.find((i: any) => i.connectorPrincipalId === apiObjectScopesConnectorId);
    const mcpItem = result.items.find((i: any) => i.connectorPrincipalId === mcpConnectorId);

    expect(apiItem).toBeDefined();
    expect(apiItem!.isApiOnly).toBe(true);
    expect(apiItem!.isUnboundLiveRegistration).toBe(false);
    expect(apiItem!.launchReadiness).toBe('ready');
    expect(apiItem!.launchBlockers).toEqual([]);
    for (const falseBlocker of ['connector_draft', 'binding_unknown', 'device_unknown', 'manual_start_only']) {
      expect(apiItem!.launchBlockers).not.toContain(falseBlocker);
    }

    expect(apiObjItem).toBeDefined();
    expect(apiObjItem!.isApiOnly).toBe(true);
    expect(apiObjItem!.launchBlockers).toEqual([]);

    expect(mcpItem).toBeDefined();
    expect(mcpItem!.isApiOnly).toBe(false);
    expect(mcpItem!.isUnboundLiveRegistration).toBe(true);
    expect(mcpItem!.launchBlockers).toEqual(
      expect.arrayContaining(['binding_unknown', 'device_unknown', 'manual_start_only']),
    );
  });

  it('serves GET /connectors/device-inventory?scope=own&includeDraft=true with HTTP 200', async () => {
    const res = await fetch(`${baseUrl}/connectors/device-inventory?scope=own&includeDraft=true`, {
      headers: { Cookie: ownerCookie },
    });
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.items)).toBe(true);

    const apiItem = body.items.find((i: any) => i.connectorPrincipalId === apiOnlyConnectorId);
    const mcpItem = body.items.find((i: any) => i.connectorPrincipalId === mcpConnectorId);
    expect(apiItem?.isApiOnly).toBe(true);
    expect(apiItem?.launchBlockers).toEqual([]);
    expect(mcpItem?.isApiOnly).toBe(false);
    expect(mcpItem?.isUnboundLiveRegistration).toBe(true);
  });
});
