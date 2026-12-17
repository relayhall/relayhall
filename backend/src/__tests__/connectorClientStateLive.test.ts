/**
 * LC-L5 (`94840bad`): Live PostgreSQL 16 proof for migration 222_connector_client_state.sql,
 * GET /connectors/setup, POST /connectors/client-state, and GET /connectors/:id/client-state
 * through the real Express authMiddleware -> sharedAuthorizationMiddleware -> connectorsRouter stack.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for connectorClientStateLive.test.ts');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture|l5/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('connectorClientStateLive refuses non-disposable database');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'abcd1234'.repeat(8),
  RELAYHALL_CREDENTIAL_KEYS: process.env.RELAYHALL_CREDENTIAL_KEYS || JSON.stringify({ k1: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_CREDENTIAL_ACTIVE_KEY: process.env.RELAYHALL_CREDENTIAL_ACTIVE_KEY || 'k1',
});

import { pool } from '../db/connection';
import { authMiddleware } from '../middleware/auth';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import { registerProtectedRoutes } from '../routeRegistry';
import { loginSessionService, SESSION_COOKIE_NAME } from '../services/LoginSessionService';
import { principalService } from '../services/PrincipalService';
import { serviceRegistry } from '../services/ServiceRegistry';
import { apiErrorHandler } from '../utils/apiErrors';
import { replayInRolledBackTransaction } from './support/migrationReplay';

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

describe('LC-L5 connector client state & setup (live PG16)', () => {
  let server: http.Server;
  let baseUrl = '';
  let ownerId = '';
  let foreignId = '';
  let connectorId = '';
  let serviceId = '';
  let ownerToken = '';
  let foreignToken = '';
  let connectorToken = '';

  beforeAll(async () => {
    const sql222 = fs.readFileSync(path.join(MIGRATIONS_DIR, '222_connector_client_state.sql'), 'utf8');
    expect(sql222.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
    // Verify 222 is idempotent on double replay inside a rolled-back transaction (157-replay class)
    await replayInRolledBackTransaction(pool, 'the replay of migration 222', async (client) => {
      await client.query(sql222);
      await client.query(sql222);
    });

    const tag = crypto.randomBytes(4).toString('hex');
    ownerId = (await pool.query<{ id: string }>(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, 'L5 Owner', 'active', 'user') RETURNING id`,
      [`l5-owner-${tag}`],
    )).rows[0].id;
    foreignId = (await pool.query<{ id: string }>(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, 'L5 Foreign', 'active', 'user') RETURNING id`,
      [`l5-foreign-${tag}`],
    )).rows[0].id;

    const ownerSess = await loginSessionService.mint({ principalId: ownerId });
    ownerToken = ownerSess.token;

    const foreignSess = await loginSessionService.mint({ principalId: foreignId });
    foreignToken = foreignSess.token;

    const registered = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `L5 Connector ${tag}`,
        slug: `l5-conn-${tag}`,
        description: 'LC-L5 live test connector',
        telemetryTier: 'full',
        ownerAccountId: ownerId,
        descriptor: { options: [], telemetry: { tier: 'full', products: ['claude-code'] } },
      },
      ownerId,
    );
    serviceId = registered.id;
    connectorId = (await pool.query<{ principal_id: string }>(
      `SELECT principal_id FROM services WHERE id = $1`,
      [serviceId],
    )).rows[0].principal_id;
    const connCred = await principalService.issueCredential({
      principalId: connectorId,
      scopes: ['tasks:read', 'services:read', 'telemetry:write', 'principals:read'],
      transport: 'any',
      label: 'connector-test',
    }, { handle: 'test', authMethod: 'system' });
    connectorToken = connCred.fullKey;

    const app = express();
    app.use(express.json());
    const protectedRouter = express.Router();
    protectedRouter.use(authMiddleware, sharedAuthorizationMiddleware);
    registerProtectedRoutes((mountPath, ...handlers) => protectedRouter.use(mountPath, ...handlers));
    app.use('/', protectedRouter);
    app.use(apiErrorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 30000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('serves GET /connectors/setup from real services + descriptor and persists POST /connectors/client-state cleanly', async () => {
    const setupRes = await fetch(`${baseUrl}/connectors/setup`, {
      headers: { Authorization: `Bearer ${connectorToken}` },
    });
    expect(setupRes.status).toBe(200);
    const setupBody = await setupRes.json() as any;
    expect(setupBody).toMatchObject({
      success: true,
      schemaVersion: 'rh.connector-setup/1',
      connectorPrincipalId: connectorId,
      serviceId,
      telemetryTier: 'full',
      decisionWakeEnabled: false,
      reporting: { mode: 'on_by_default', allowed: true, defaultOn: true, products: ['claude-code'] },
      wake: { supported: true, defaultAction: 'notify', unattendedRunsDefault: false },
      hooks: { claudeSessionStart: true },
    });

    const report = {
      schemaVersion: 'rh.connector-client-state/1',
      connectorName: 'l5-laptop',
      board: 'https://board.example',
      boardId: 'board-1234',
      trustRoot: 'publisher',
      harness: 'claude-code',
      installedVersion: '1.9.0',
      sourceDigest: 'a'.repeat(64),
      runtimeName: 'python-build-standalone',
      runtimeVersion: '3.12.7',
      runtimeDigest: 'b'.repeat(64),
      platform: 'windows',
      architecture: 'x64',
      components: {
        mcpProxy: { status: 'on', reason: null },
        harnessMcpEntry: { status: 'on', reason: null },
        connectionSkill: { status: 'on', reason: null, version: '3', digest: 'c'.repeat(64) },
        sessionHook: { status: 'on', reason: null },
        collector: { status: 'on', reason: null },
        otlpRelay: { status: 'on', reason: null },
        wakeRing: { status: 'on', reason: null },
      },
    };
    const postRes = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    });
    expect(postRes.status).toBe(200);
    const postBody = await postRes.json() as any;
    expect(postBody).toMatchObject({
      success: true,
      advisory: true,
      componentCount: 7,
      connectorPrincipalId: connectorId,
    });

    // Upsert idempotently updates existing rows cleanly
    const postRes2 = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...report,
        components: { ...report.components, collector: { status: 'off', reason: 'off by your choice' } },
      }),
    });
    expect(postRes2.status).toBe(200);

    // Foreign user (real login session) is 404-concealed
    const foreignRes = await fetch(`${baseUrl}/connectors/${connectorId}/client-state`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${foreignToken}` },
    });
    expect(foreignRes.status).toBe(404);
    expect(((await foreignRes.json()) as any).code).toBe('CONNECTOR_NOT_FOUND');

    // Owner (real login session) reads updated advisory component map
    const ownerRes = await fetch(`${baseUrl}/connectors/${connectorId}/client-state`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ownerToken}` },
    });
    expect(ownerRes.status).toBe(200);
    const ownerBody = await ownerRes.json() as any;
    expect(ownerBody.advisory).toBe(true);
    expect(Object.keys(ownerBody.components)).toHaveLength(7);
    expect(ownerBody.components.collector).toMatchObject({
      status: 'off',
      reason: 'off by your choice',
      installedVersion: '1.9.0',
      platform: 'windows',
      architecture: 'x64',
    });
  });

  it('OL-5: raises one owner Timeline notice per changed client version after head descriptor publish and clears updated hint on republish', async () => {
    const baseReport = {
      schemaVersion: 'rh.connector-client-state/1',
      connectorName: 'laptop-claude',
      board: 'https://board.example',
      boardId: 'board-abc123',
      trustRoot: 'publisher',
      harness: 'claude-code',
      installedVersion: '2.0.0',
      sourceDigest: 'a'.repeat(64),
      runtimeName: 'python-build-standalone',
      runtimeVersion: '3.12.7',
      runtimeDigest: 'b'.repeat(64),
      platform: 'windows',
      architecture: 'x64',
      components: {
        mcpProxy: { status: 'on', reason: null },
        harnessMcpEntry: { status: 'on', reason: null },
        connectionSkill: { status: 'on', reason: null, version: '3', digest: 'c'.repeat(64) },
        sessionHook: { status: 'on', reason: null },
        collector: { status: 'on', reason: null },
        otlpRelay: { status: 'on', reason: null },
        wakeRing: { status: 'on', reason: null },
      },
    };

    // Changed from 1.9.0 -> 2.0.0 after v1 was published: one owner notice + updated flag true
    const up1 = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(baseReport),
    });
    expect(up1.status).toBe(200);

    // Repeat report for the same version 2.0.0 does not duplicate the owner notice
    const upRepeat = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(baseReport),
    });
    expect(upRepeat.status).toBe(200);

    const ownerTimelineRes = await fetch(`${baseUrl}/notifications/timeline?type=service`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ownerToken}` },
    });
    expect(ownerTimelineRes.status).toBe(200);
    const ownerTimeline = (await ownerTimelineRes.json()) as any;
    const v2Items = (ownerTimeline.items ?? []).filter(
      (item: any) => item.detail?.name === 'service.client_updated' && item.detail?.installedVersion === '2.0.0',
    );
    expect(v2Items).toHaveLength(1);
    expect(v2Items[0].object?.id).toBe(serviceId);

    // Foreign user never sees the owner's service.client_updated notice
    const foreignTimelineRes = await fetch(`${baseUrl}/notifications/timeline?type=service`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${foreignToken}` },
    });
    expect(foreignTimelineRes.status).toBe(200);
    const foreignTimeline = (await foreignTimelineRes.json()) as any;
    expect((foreignTimeline.items ?? []).some((item: any) => item.object?.id === serviceId)).toBe(false);

    const stateBeforeRepublish = await fetch(`${baseUrl}/connectors/${connectorId}/client-state`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ownerToken}` },
    });
    expect(stateBeforeRepublish.status).toBe(200);
    expect(await stateBeforeRepublish.json()).toMatchObject({
      headDescriptorVersion: 1,
      clientUpdatedAfterPublish: true,
    });

    // Owner publishes descriptor v2 after 2.0.0 was reported: clientUpdatedAfterPublish clears to false
    const current = await serviceRegistry.getByIdOrSlug(serviceId);
    await serviceRegistry.publishDescriptor(
      serviceId,
      { options: [{ key: 'effort', type: 'enum', values: [{ value: 'low' }] }], telemetry: { tier: 'full', products: ['claude-code'] } },
      current.revision,
      ownerId,
    );
    const stateAfterRepublish = await fetch(`${baseUrl}/connectors/${connectorId}/client-state`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ownerToken}` },
    });
    expect(stateAfterRepublish.status).toBe(200);
    expect(await stateAfterRepublish.json()).toMatchObject({
      headDescriptorVersion: 2,
      clientUpdatedAfterPublish: false,
    });
  });

  it('syncs discovered live models and efforts via POST /connectors/client-state without requiring services:write', async () => {
    const svcRes = await fetch(`${baseUrl}/services/${serviceId}`, {
      headers: { Authorization: `Bearer ${connectorToken}` },
    });
    expect(svcRes.status).toBe(200);
    const svcJson = await svcRes.json() as any;

    // Harness connector tokens intentionally omit services:write -> direct PUT /services/:id/descriptor is refused 403
    const directPut = await fetch(`${baseUrl}/services/${serviceId}/descriptor`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${connectorToken}`,
        'Content-Type': 'application/json',
        'If-Match': String(svcJson.service.revision),
      },
      body: JSON.stringify({
        descriptor: {
          options: [{ key: 'model', type: 'enum', values: [{ value: 'claude-opus-4-6', label: 'claude-opus-4-6' }] }],
          telemetry: { tier: 'full', products: ['claude-code'] },
        },
      }),
    });
    expect(directPut.status).toBe(403);

    const reportWithCapabilities = {
      schemaVersion: 'rh.connector-client-state/1',
      connectorName: 'l5-laptop',
      board: 'https://board.example',
      boardId: 'board-1234',
      trustRoot: 'publisher',
      harness: 'claude-code',
      installedVersion: '2.0.0',
      sourceDigest: 'a'.repeat(64),
      runtimeName: 'python-build-standalone',
      runtimeVersion: '3.12.7',
      runtimeDigest: 'b'.repeat(64),
      platform: 'windows',
      architecture: 'x64',
      components: {
        mcpProxy: { status: 'on', reason: null },
        harnessMcpEntry: { status: 'on', reason: null },
        connectionSkill: { status: 'on', reason: null, version: '3', digest: 'c'.repeat(64) },
        sessionHook: { status: 'on', reason: null },
        collector: { status: 'on', reason: null },
        otlpRelay: { status: 'on', reason: null },
        wakeRing: { status: 'on', reason: null },
      },
      discoveredCapabilities: {
        harness: 'claude-code',
        models: ['claude-opus-4-6', 'claude-sonnet-4-6'],
        efforts: ['low', 'medium', 'high', 'max'],
      },
    };

    const syncRes = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(reportWithCapabilities),
    });
    expect(syncRes.status).toBe(200);
    const syncBody = await syncRes.json() as any;
    expect(syncBody).toMatchObject({
      success: true,
      descriptorSynced: true,
      descriptorVersion: 3,
    });

    const repeatRes = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(reportWithCapabilities),
    });
    expect(repeatRes.status).toBe(200);
    expect(await repeatRes.json()).toMatchObject({
      success: true,
      descriptorUnchanged: true,
      descriptorVersion: 3,
    });

    const descRes = await fetch(`${baseUrl}/services/${serviceId}/descriptor`, {
      headers: { Authorization: `Bearer ${connectorToken}` },
    });
    expect(descRes.status).toBe(200);
    const descBody = await descRes.json() as any;
    const desc = descBody.descriptorVersion.descriptor;
    expect(desc.telemetry).toEqual({ tier: 'full', products: ['claude-code'] });
    const modelOpt = desc.options.find((o: any) => o.key === 'model');
    const effortOpt = desc.options.find((o: any) => o.key === 'effort');
    expect(modelOpt.values.map((v: any) => v.value)).toEqual(['claude-opus-4-6', 'claude-sonnet-4-6']);
    expect(effortOpt.values.map((v: any) => v.value)).toEqual(['low', 'medium', 'high', 'max']);
  });
});
