/**
 * Card 125fbef7 (F6 Alerts) unit tests:
 *  - Fail-closed feature switch (`RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED`) & Q1/Q2/Q3 defaults
 *  - Optional ID-only webhook guard (`RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED`)
 *  - `NotificationActionsService` fail-closed & bearer exclusion
 *  - `PATCH /principals/me/connectors/:id/alerts` route + scopeMap + OwnConnectorsService validation
 */
import http from 'http';
import express from 'express';

jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(),
    connect: jest.fn(),
  },
}));

import { pool } from '../db/connection';
import principalsRouter from '../routes/principals';
import {
  ConnectorAlertsService,
  connectorAlertsService,
  DEFAULT_CREDENTIAL_EXPIRED_GRACE_DAYS,
  DEFAULT_CREDENTIAL_EXPIRY_WARN_HOURS,
  DEFAULT_TELEMETRY_CONNECTOR_ALERT_STALE_MS,
  credentialExpiredGraceDays,
  credentialExpiryWarnHours,
  isExpiryStaleAlertsEnabled,
  isExpiryStaleAlertWebhooksEnabled,
  telemetryConnectorAlertStaleMs,
} from '../services/ConnectorAlertsService';
import { ACTION_KEY, ACTION_KINDS, NotificationActionsService } from '../services/NotificationActionsService';
import { approvalHubService } from '../services/ApprovalHubService';
import { connectorDriftQueueService } from '../services/ConnectorDriftQueueService';
import { requiredScopeFor } from '../utils/scopeMap';

const ALICE = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '22222222-2222-4222-8222-222222222222';

describe('125fbef7 F6 Alerts unit tests', () => {
  const prevAlerts = process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED;
  const prevWebhooks = process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED;
  const prevWarn = process.env.RELAYHALL_CREDENTIAL_EXPIRY_WARN_HOURS;
  const prevGrace = process.env.RELAYHALL_CREDENTIAL_EXPIRED_GRACE_DAYS;
  const prevStale = process.env.TELEMETRY_CONNECTOR_ALERT_STALE_MS;

  afterEach(() => {
    for (const [k, v] of [
      ['RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED', prevAlerts],
      ['RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED', prevWebhooks],
      ['RELAYHALL_CREDENTIAL_EXPIRY_WARN_HOURS', prevWarn],
      ['RELAYHALL_CREDENTIAL_EXPIRED_GRACE_DAYS', prevGrace],
      ['TELEMETRY_CONNECTOR_ALERT_STALE_MS', prevStale],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  test('Q1/Q2/Q3 defaults and fail-closed runtime switches', () => {
    delete process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED;
    delete process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED;
    delete process.env.RELAYHALL_CREDENTIAL_EXPIRY_WARN_HOURS;
    delete process.env.RELAYHALL_CREDENTIAL_EXPIRED_GRACE_DAYS;
    delete process.env.TELEMETRY_CONNECTOR_ALERT_STALE_MS;

    expect(isExpiryStaleAlertsEnabled()).toBe(false);
    expect(isExpiryStaleAlertWebhooksEnabled()).toBe(false);
    expect(credentialExpiryWarnHours()).toBe(DEFAULT_CREDENTIAL_EXPIRY_WARN_HOURS);
    expect(credentialExpiryWarnHours()).toBe(168);
    expect(credentialExpiredGraceDays()).toBe(DEFAULT_CREDENTIAL_EXPIRED_GRACE_DAYS);
    expect(credentialExpiredGraceDays()).toBe(30);
    expect(telemetryConnectorAlertStaleMs()).toBe(DEFAULT_TELEMETRY_CONNECTOR_ALERT_STALE_MS);
    expect(telemetryConnectorAlertStaleMs()).toBe(86_400_000);

    process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED = 'true';
    expect(isExpiryStaleAlertsEnabled()).toBe(true);
    process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED = '1';
    expect(isExpiryStaleAlertsEnabled()).toBe(true);
    process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED = 'false';
    expect(isExpiryStaleAlertsEnabled()).toBe(false);
  });

  test('ACTION_KINDS and ACTION_KEY validate credential_expiry and connector_stale keys', () => {
    expect(ACTION_KINDS).toContain('credential_expiry');
    expect(ACTION_KINDS).toContain('connector_stale');
    expect(ACTION_KEY.test(`credential_expiry:${CONNECTOR}`)).toBe(true);
    expect(ACTION_KEY.test(`connector_stale:${CONNECTOR}`)).toBe(true);
    expect(ACTION_KEY.test('credential_expiry:bad/key')).toBe(false);
  });

  test('ConnectorAlertsService queries nothing when RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED is off', async () => {
    delete process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED;
    const mockQuery = jest.fn();
    const svc = new ConnectorAlertsService({ query: mockQuery } as any);
    expect(await svc.listCredentialExpiryAlerts({ principalId: ALICE, includeEstate: false })).toEqual([]);
    expect(await svc.listConnectorStaleAlerts({ principalId: ALICE, includeEstate: false })).toEqual([]);
    expect(await svc.staleConnectorAlertMap([CONNECTOR])).toEqual(new Map());
    expect(await svc.evaluateBackgroundAlerts()).toEqual({
      enabled: false,
      credentialExpiryCount: 0,
      connectorStaleCount: 0,
      webhooksAttempted: 0,
      webhooksDelivered: 0,
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('NotificationActionsService excludes expiry/stale alerts for bearer callers even when flag is on', async () => {
    process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED = 'true';
    const credSpy = jest.spyOn(connectorAlertsService, 'listCredentialExpiryAlerts').mockResolvedValue([{
      itemKey: `credential_expiry:${CONNECTOR}`,
      kind: 'credential_expiry' as const,
      credentialId: CONNECTOR,
      principalId: CONNECTOR,
      principalHandle: 'svc-1',
      principalKind: 'service' as const,
      accountPrincipalId: ALICE,
      serviceId: CONNECTOR,
      subjectTitle: 'Codex',
      transport: 'any',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      since: new Date().toISOString(),
      sinceUs: '1000',
      state: 'expiring' as const,
    }]);
    jest.spyOn(connectorAlertsService, 'listConnectorStaleAlerts').mockResolvedValue([]);
    jest.spyOn(approvalHubService, 'list').mockResolvedValue([]);
    jest.spyOn(connectorDriftQueueService, 'adjustSummaries').mockResolvedValue([]);

    const qStub = {
      query: jest.fn(async () => ({ rows: [] })),
    };
    const svc = new NotificationActionsService(qStub as any);
    const allScope = {
      kind: 'all',
      type: 'task',
      from: () => ({ sql: 'TRUE', params: [] }),
      id: 't.id',
      render: () => ({ sql: 'TRUE', params: [] }),
    } as any;
    const viewer = {
      principalId: ALICE,
      isSession: false,
      taskScope: allScope,
      projectScope: allScope,
      hub: { principalId: ALICE, principalKind: 'human', scopes: [], actor: { principalId: ALICE, handle: 'alice', authMethod: 'session' }, isRoot: false, permissions: [], grants: [], administratorOk: false } as any,
      skills: { principalId: ALICE, isRoot: false, readOk: false, manageOk: false, read: { kind: 'none', render: () => ({ sql: 'FALSE', params: [] }) } } as any,
    };
    const bearerResult = await svc.list(viewer);
    expect(credSpy).not.toHaveBeenCalled();
    expect(bearerResult.counts.credential_expiry).toBe(0);
    expect(bearerResult.counts.connector_stale).toBe(0);

    const sessionResult = await svc.list({ ...viewer, isSession: true });
    expect(credSpy).toHaveBeenCalledTimes(1);
    expect(sessionResult.counts.credential_expiry).toBe(1);
    expect(sessionResult.items[0].kind).toBe('credential_expiry');
  });

  test('scopeMap routes PATCH /principals/me/connectors/:id/alerts to authenticated above /principals admin', () => {
    expect(requiredScopeFor('PATCH', `/principals/me/connectors/${CONNECTOR}/alerts`)).toBe('authenticated');
  });

  describe('PATCH /principals/me/connectors/:id/alerts route handler', () => {
    let server: http.Server;
    let baseUrl: string;
    let authMethod = 'session';
    let sessionId: string | undefined = 'sess-1';
    let principalKind = 'human';
    let parentPrincipalId: string | null = null;
    let clientQueryMock: jest.Mock;

    beforeAll(async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).principal = {
          id: ALICE,
          handle: 'alice',
          kind: principalKind,
          parentPrincipalId,
          role: 'user',
        };
        (req as any).userId = 'alice';
        (req as any).scopes = ['principals:read', 'services:write'];
        (req as any).authMethod = authMethod;
        (req as any).sessionId = sessionId;
        next();
      });
      app.use('/principals', principalsRouter);
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
      authMethod = 'session';
      sessionId = 'sess-1';
      principalKind = 'human';
      parentPrincipalId = null;
      clientQueryMock = jest.fn(async (text: string, params?: unknown[]) => {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.includes('FROM principals WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [{
              id: CONNECTOR,
              kind: 'service',
              parent_principal_id: ALICE,
              status: 'active',
              legacy_identity: false,
              bound_task_id: null,
              stale_alert_muted: false,
            }],
          };
        }
        if (sql.includes('UPDATE principals SET stale_alert_muted = $2')) {
          return { rows: [{ stale_alert_muted: Boolean(params?.[1]) }] };
        }
        if (sql.includes('INSERT INTO audit_logs') || sql.includes('audit_log')) return { rows: [] };
        return { rows: [] };
      });
      (pool.connect as jest.Mock).mockResolvedValue({
        query: clientQueryMock,
        release: jest.fn(),
      });
    });

    it('rejects bearer calls, non-UUIDs, unknown fields, and non-booleans, and updates staleAlertMuted for owner session', async () => {
      authMethod = 'principal_api_key';
      const bearerRes = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/alerts`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ staleAlertMuted: true }),
      });
      expect(bearerRes.status).toBe(403);
      expect((await bearerRes.json() as any).code).toBe('OWNER_SESSION_REQUIRED');

      authMethod = 'session';
      const badUuid = await fetch(`${baseUrl}/principals/me/connectors/not-a-uuid/alerts`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ staleAlertMuted: true }),
      });
      expect(badUuid.status).toBe(400);

      const unknownField = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/alerts`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ staleAlertMuted: true, extra: 1 }),
      });
      expect(unknownField.status).toBe(422);

      const badType = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/alerts`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ staleAlertMuted: 'yes' }),
      });
      expect(badType.status).toBe(422);

      const okRes = await fetch(`${baseUrl}/principals/me/connectors/${CONNECTOR}/alerts`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ staleAlertMuted: true }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({
        success: true,
        connectorId: CONNECTOR,
        staleAlertMuted: true,
      });
    });
  });
});
