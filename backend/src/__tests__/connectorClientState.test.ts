import http from 'node:http';
import express from 'express';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'abcd1234'.repeat(8);

const mockQuery = jest.fn();

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: unknown[]) => mockQuery(...args),
    connect: jest.fn(async () => ({
      query: (...args: unknown[]) => mockQuery(...args),
      release: jest.fn(),
    })),
  },
  checkDatabaseHealth: jest.fn(async () => true),
}));

import { authMiddleware } from '../middleware/auth';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import { registerProtectedRoutes } from '../routeRegistry';
import { principalService } from '../services/PrincipalService';
import { toolRegistryService } from '../services/ToolRegistryService';
import { apiErrorHandler } from '../utils/apiErrors';
import { readTelemetrySetupForConnector } from '../services/ConnectorClientStateService';

const CONNECTOR_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const FOREIGN_ID = '33333333-3333-4333-8333-333333333333';

const VALID_REPORT = {
  schemaVersion: 'rh.connector-client-state/1',
  connectorName: 'laptop-claude',
  board: 'https://board.example',
  boardId: 'board-abc123',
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
    mcpProxy: { status: 'on', reason: null, installedVersion: '1.9.0', sourceDigest: 'a'.repeat(64), runtimeName: 'python-build-standalone', runtimeVersion: '3.12.7', runtimeDigest: 'b'.repeat(64), platform: 'windows', architecture: 'x64' },
    harnessMcpEntry: { status: 'on', reason: null, installedVersion: '1.9.0', sourceDigest: 'a'.repeat(64), runtimeName: 'python-build-standalone', runtimeVersion: '3.12.7', runtimeDigest: 'b'.repeat(64), platform: 'windows', architecture: 'x64' },
    connectionSkill: { status: 'on', reason: null, version: '3', digest: 'c'.repeat(64), installedVersion: '1.9.0', sourceDigest: 'a'.repeat(64), runtimeName: 'python-build-standalone', runtimeVersion: '3.12.7', runtimeDigest: 'b'.repeat(64), platform: 'windows', architecture: 'x64' },
    sessionHook: { status: 'on', reason: null, installedVersion: '1.9.0', sourceDigest: 'a'.repeat(64), runtimeName: 'python-build-standalone', runtimeVersion: '3.12.7', runtimeDigest: 'b'.repeat(64), platform: 'windows', architecture: 'x64' },
    collector: { status: 'on', reason: null, installedVersion: '1.9.0', sourceDigest: 'a'.repeat(64), runtimeName: 'python-build-standalone', runtimeVersion: '3.12.7', runtimeDigest: 'b'.repeat(64), platform: 'windows', architecture: 'x64' },
    otlpRelay: { status: 'on', reason: null, installedVersion: '1.9.0', sourceDigest: 'a'.repeat(64), runtimeName: 'python-build-standalone', runtimeVersion: '3.12.7', runtimeDigest: 'b'.repeat(64), platform: 'windows', architecture: 'x64' },
    wakeRing: { status: 'on', reason: null, installedVersion: '1.9.0', sourceDigest: 'a'.repeat(64), runtimeName: 'python-build-standalone', runtimeVersion: '3.12.7', runtimeDigest: 'b'.repeat(64), platform: 'windows', architecture: 'x64' },
  },
};

describe('LC-L5 connector setup & client-state full app mount', () => {
  let server: http.Server;
  let baseUrl = '';

  const authSpy = jest.spyOn(principalService, 'authenticatePrincipalKey');
  const bumpSpy = jest.spyOn(principalService, 'bumpLastSeen').mockImplementation(() => undefined as any);
  const areaSpy = jest.spyOn(toolRegistryService, 'isAreaAllowedForActor').mockResolvedValue(true);

  beforeAll(async () => {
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
  });

  afterAll(async () => {
    authSpy.mockRestore();
    bumpSpy.mockRestore();
    areaSpy.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    authSpy.mockReset();
    mockQuery.mockReset();
  });

  function mockActor(actor: { id: string; kind: 'human' | 'service'; role: string; scopes: string[] }) {
    authSpy.mockResolvedValue({
      principal: {
        id: actor.id,
        kind: actor.kind,
        handle: actor.kind === 'service' ? 'laptop-claude' : 'owner',
        displayName: actor.kind === 'service' ? 'Laptop Claude' : 'Owner',
        role: actor.role,
        status: 'active',
        legacyIdentity: null,
        parentPrincipalId: null,
        boundTaskId: null,
        mintedUnderWarrantId: null,
      } as any,
      credential: {
        id: '22222222-2222-4222-8222-222222222222',
        scopes: actor.scopes,
        transport: 'any',
        narrowedScopes: [],
      } as any,
    });
  }

  it('rejects unauthenticated requests and enforces scopes through real server middleware', async () => {
    const res1 = await fetch(`${baseUrl}/connectors/setup`);
    expect(res1.status).toBe(401);

    const res2 = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(VALID_REPORT),
    });
    expect(res2.status).toBe(401);

    mockActor({ id: CONNECTOR_ID, kind: 'service', role: 'user', scopes: ['services:read'] });
    const res3 = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(VALID_REPORT),
    });
    expect(res3.status).toBe(403);
  });

  it('returns descriptor/policy setup defaults for connector bearer and refuses human principals', async () => {
    mockActor({ id: CONNECTOR_ID, kind: 'service', role: 'user', scopes: ['services:read'] });
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{
        id: 'svc-1',
        status: 'published',
        telemetry_tier: 'full',
        decision_wake_enabled: true,
        descriptor: { telemetry: { tier: 'full', products: ['claude-code'] } },
      }],
    });
    const res = await fetch(`${baseUrl}/connectors/setup`, {
      headers: { Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000' },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { telemetrySetup?: unknown };
    expect(body.telemetrySetup).toBeUndefined();
    expect(body).toMatchObject({
      success: true,
      schemaVersion: 'rh.connector-setup/1',
      connectorPrincipalId: CONNECTOR_ID,
      telemetryTier: 'full',
      decisionWakeEnabled: true,
      reporting: { mode: 'on_by_default', allowed: true, defaultOn: true, products: ['claude-code'] },
      wake: { supported: true, defaultAction: 'notify', unattendedRunsDefault: false },
      hooks: { claudeSessionStart: true },
    });

    mockActor({ id: OWNER_ID, kind: 'human', role: 'user', scopes: ['services:read'] });
    const resHuman = await fetch(`${baseUrl}/connectors/setup`, {
      headers: { Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000' },
    });
    expect(resHuman.status).toBe(403);
    expect(((await resHuman.json()) as any).code).toBe('CONNECTOR_PRINCIPAL_REQUIRED');
  });

  it.each([
    ['presence', 'off_by_default', true, false],
    ['none', 'disabled_by_policy', false, false],
    ['full', 'on_by_default', true, true],
  ] as const)('keeps %s reporting mode and policy flags consistent', async (tier, mode, allowed, defaultOn) => {
    mockActor({ id: CONNECTOR_ID, kind: 'service', role: 'user', scopes: ['services:read'] });
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{
        id: 'svc-1',
        status: 'published',
        telemetry_tier: 'full',
        decision_wake_enabled: false,
        descriptor: { telemetry: { tier, products: ['vscode'] } },
      }],
    });
    const res = await fetch(`${baseUrl}/connectors/setup`, {
      headers: { Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000' },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { telemetrySetup?: unknown };
    expect(body.telemetrySetup).toEqual(allowed ? {
      transport: 'loopback', signal: 'metrics', temporality: 'delta',
      requiresConsent: true, command: 'relayhall connector telemetry on',
    } : undefined);
    expect(body).toMatchObject({
      telemetryTier: tier,
      reporting: { mode, allowed, defaultOn, products: ['vscode'] },
    });
  });

  it('readTelemetrySetupForConnector emits telemetrySetup only for published vscode connectors with reporting allowed', async () => {
    const queryFn = jest.fn();
    queryFn.mockResolvedValueOnce({
      rows: [{ id: 'svc-1', status: 'published', telemetry_tier: 'presence', decision_wake_enabled: false, descriptor: { telemetry: { tier: 'presence', products: ['vscode'] } } }],
    });
    await expect(readTelemetrySetupForConnector({ query: queryFn }, CONNECTOR_ID)).resolves.toEqual({
      transport: 'loopback',
      signal: 'metrics',
      temporality: 'delta',
      requiresConsent: true,
      command: 'relayhall connector telemetry on',
    });

    for (const row of [
      { id: 'svc-1', status: 'draft', telemetry_tier: 'full', decision_wake_enabled: false, descriptor: { telemetry: { tier: 'full', products: ['vscode'] } } },
      { id: 'svc-1', status: 'published', telemetry_tier: 'none', decision_wake_enabled: false, descriptor: { telemetry: { tier: 'none', products: ['vscode'] } } },
      { id: 'svc-1', status: 'published', telemetry_tier: 'full', decision_wake_enabled: false, descriptor: { telemetry: { tier: 'full', products: ['claude-code'] } } },
    ]) {
      queryFn.mockResolvedValueOnce({ rows: [row] });
      await expect(readTelemetrySetupForConnector({ query: queryFn }, CONNECTOR_ID)).resolves.toBeUndefined();
    }
  });

  it('stores validated client-state report and rejects secret tokens or unknown components', async () => {
    // Human principal holding telemetry:write cannot post connector client-state
    mockActor({ id: OWNER_ID, kind: 'human', role: 'user', scopes: ['telemetry:write', 'services:read'] });
    const humanPost = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(VALID_REPORT),
    });
    expect(humanPost.status).toBe(403);
    expect(((await humanPost.json()) as any).code).toBe('CONNECTOR_PRINCIPAL_REQUIRED');

    mockActor({ id: CONNECTOR_ID, kind: 'service', role: 'user', scopes: ['telemetry:write', 'services:read'] });

    const badSecret = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...VALID_REPORT,
        components: {
          mcpProxy: {
            ...VALID_REPORT.components.mcpProxy,
            reason: 'rh_live_abcdef123456.SuperSecretLeakMustReject000',
          },
        },
      }),
    });
    expect(badSecret.status).toBe(400);
    expect(((await badSecret.json()) as any).code).toBe('SECRET_NOT_ALLOWED');

    const badComp = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...VALID_REPORT,
        components: { evilComp: VALID_REPORT.components.mcpProxy },
      }),
    });
    expect(badComp.status).toBe(400);
    expect(((await badComp.json()) as any).code).toBe('UNKNOWN_COMPONENT');

    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // BEGIN
    mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: CONNECTOR_ID, kind: 'service' }] });
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // prior installed_version
    for (let i = 0; i < 7; i++) {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ reported_at: '2026-12-02T05:00:00.000Z' }] });
    }
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // COMMIT
    const ok = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(VALID_REPORT),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      success: true,
      advisory: true,
      componentCount: 7,
      connectorPrincipalId: CONNECTOR_ID,
    });
  });

  it('conceals GET /connectors/:id/client-state from unrelated users and returns state to owner', async () => {
    mockActor({ id: FOREIGN_ID, kind: 'human', role: 'user', scopes: ['services:read'] });
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{ id: CONNECTOR_ID, kind: 'service', parent_principal_id: OWNER_ID }],
    });
    const denied = await fetch(`${baseUrl}/connectors/${CONNECTOR_ID}/client-state`, {
      headers: { Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000' },
    });
    expect(denied.status).toBe(404);
    expect(((await denied.json()) as any).code).toBe('CONNECTOR_NOT_FOUND');

    mockActor({ id: OWNER_ID, kind: 'human', role: 'user', scopes: ['services:read'] });
    mockQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: CONNECTOR_ID, kind: 'service', parent_principal_id: OWNER_ID }],
      })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{
          component: 'mcpProxy',
          harness: 'claude-code',
          installed_version: '1.9.0',
          source_digest: 'a'.repeat(64),
          runtime_name: 'python-build-standalone',
          runtime_version: '3.12.7',
          runtime_digest: 'b'.repeat(64),
          platform: 'windows',
          architecture: 'x64',
          state: 'on',
          reason: null,
          skill_version: null,
          skill_digest: null,
          trust_root: 'publisher',
          board_id: 'board-abc123',
          reported_at: new Date('2026-12-02T05:00:00.000Z'),
        }],
      })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ current_descriptor_version: 2, head_published_at: new Date('2026-12-01T00:00:00.000Z'), updated_version: null }],
      });
    const ownerRes = await fetch(`${baseUrl}/connectors/${CONNECTOR_ID}/client-state`, {
      headers: { Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000' },
    });
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as any;
    expect(ownerBody.advisory).toBe(true);
    expect(ownerBody.components.mcpProxy).toMatchObject({
      status: 'on',
      installedVersion: '1.9.0',
      platform: 'windows',
      architecture: 'x64',
    });
  });

  it('rejects malformed or secret-carrying discoveredCapabilities payloads cleanly', async () => {
    mockActor({ id: CONNECTOR_ID, kind: 'service', role: 'agent', scopes: ['telemetry:write'] });

    const badField = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...VALID_REPORT,
        discoveredCapabilities: { models: ['gpt-5.4'], adminOverride: true },
      }),
    });
    expect(badField.status).toBe(400);
    expect(((await badField.json()) as any).code).toBe('UNKNOWN_FIELD');

    const badModel = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...VALID_REPORT,
        discoveredCapabilities: { models: ['bad model with spaces!'] },
      }),
    });
    expect(badModel.status).toBe(400);
    expect(((await badModel.json()) as any).code).toBe('INVALID_CLIENT_STATE');

    const badEffort = await fetch(`${baseUrl}/connectors/client-state`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer rh_dev_conn00000001.0000000000000000000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...VALID_REPORT,
        discoveredCapabilities: { models: ['gpt-5.4'], efforts: ['invalid-level'] },
      }),
    });
    expect(badEffort.status).toBe(400);
    expect(((await badEffort.json()) as any).code).toBe('INVALID_CLIENT_STATE');
  });
});
