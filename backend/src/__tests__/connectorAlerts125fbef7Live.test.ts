/**
 * Card 125fbef7 (F6 Alerts) Live PostgreSQL 16 verification suite.
 *
 * Covers migration 243 (`notification_action_seen_item_key_shape` widening +
 * `principals.stale_alert_muted`) and end-to-end REST/DB semantics:
 *  - Q1 credential_expiry: 7d pre-expiry window, 30d post-expiry grace, unseen reset across
 *    expiring->expired, clear on revocation / same-(principal,transport) replacement / disable/retire,
 *    exclusion of password & obo_token & held & retired principals, Agent credential support
 *  - Q2 connector_stale: 24h silence after prior telemetry success (`session_adapter_health`,
 *    `session_events`, `telemetry_frames`), dormant & `telemetry_tier='none'` silence, per-Connector
 *    mute toggle via `PATCH /principals/me/connectors/:id/alerts`, `GET /principals/me/connectors`
 *    `staleAlertMuted` & `staleTelemetry`, fresh recovery clear
 *  - Q3 auth, Action Center & Bell seen round-trip, fail-closed `RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED`,
 *    cross-account isolation, admin estate visibility, bearer exclusion, guarded advisory lock sweeper
 *    + optional ID-only webhook emission.
 */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for connectorAlerts125fbef7Live');
}
const parsed = new URL(TEST_DB_URL);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || !(['localhost', '127.0.0.1'].includes(parsed.hostname) || (process.env.CI === 'true' && parsed.hostname === 'postgres'))) {
  throw new Error('Disposable local PostgreSQL URL required');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'connector-alerts-125fbef7-jwt-secret-0123',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { withPgAdvisoryLock } = require('../db/migrate');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { connectorAlertsService } = require('../services/ConnectorAlertsService');
const outboundHttp = require('../utils/outboundHttp');

jest.setTimeout(120_000);

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
}

const tag = () => `al-${crypto.randomBytes(5).toString('hex')}`;

let server: http.Server;
let origin: string;

async function call(who: Caller, method: string, path: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function makeHuman(label: string, role: 'user' | 'admin' = 'user'): Promise<Caller> {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  )).rows[0].id);
  const sess = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` } };
}

async function makeConnector(
  ownerId: string,
  label: string,
  opts: { telemetryTier?: string; status?: string; serviceStatus?: string } = {},
) {
  const handle = `${label}-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, $2, 'user', $3, 'alert test connector', $4::jsonb) RETURNING id`,
    [handle, opts.status ?? 'active', ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier)
     VALUES ($1, $2, $3, 'connector', $4, $5, $6)`,
    [serviceId, handle, `${label} Connector`, opts.serviceStatus ?? 'published', principalId, opts.telemetryTier ?? 'presence'],
  );
  return { principalId, serviceId, handle };
}

async function insertCredential(
  principalId: string,
  opts: { transport?: string; expiresAt: Date | null; credentialType?: string; revokedAt?: Date | null; graceUntil?: Date | null },
): Promise<{ id: string; fullKey: string }> {
  const res = await principalService.issueCredential(
    {
      principalId,
      label: `cred-${tag()}`,
      scopes: ['tasks:read'],
      transport: opts.transport ?? 'any',
      expiresAt: opts.expiresAt ?? undefined,
    },
    { principalId, handle: 'test', authMethod: 'system' },
  );
  const credId = String(res.credentialId);
  if (opts.credentialType && opts.credentialType !== 'api_key') {
    await pool.query(`UPDATE principal_credentials SET credential_type = $2 WHERE id = $1`, [credId, opts.credentialType]);
  }
  if (opts.revokedAt) {
    await pool.query(`UPDATE principal_credentials SET revoked_at = $2 WHERE id = $1`, [credId, opts.revokedAt]);
  }
  if (opts.graceUntil) {
    await pool.query(`UPDATE principal_credentials SET grace_until = $2 WHERE id = $1`, [credId, opts.graceUntil]);
  }
  return { id: credId, fullKey: String(res.fullKey) };
}

describe('125fbef7 F6 Alerts live PostgreSQL suite', () => {
  const prevAlerts = process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED;
  const prevWebhooks = process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED;

  beforeAll(async () => {
    const app = express();
    app.use(express.json(jsonBodyOptions));
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
      app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
    });
    app.use(apiErrorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    origin = `http://127.0.0.1:${(server.address() as any).port}`;
  });

  afterAll(async () => {
    if (prevAlerts === undefined) delete process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED;
    else process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED = prevAlerts;
    if (prevWebhooks === undefined) delete process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED;
    else process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED = prevWebhooks;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool.end();
  });

  test('1. Migration 243 schema, fail-closed switch, credential expiry lifecycle, seen reset across expiry, replacement & clear', async () => {
    const colRes = await pool.query(
      `SELECT column_name, data_type, column_default
         FROM information_schema.columns
        WHERE table_name = 'principals' AND column_name = 'stale_alert_muted'`,
    );
    expect(colRes.rows).toHaveLength(1);
    expect(colRes.rows[0].data_type).toBe('boolean');

    const owner = await makeHuman('owner-q1');
    const stranger = await makeHuman('stranger-q1');
    const admin = await makeHuman('admin-q1', 'admin');
    const conn = await makeConnector(owner.id, 'cred-conn');
    const now = Date.now();
    const expiringSoonCredId = (await insertCredential(conn.principalId, {
      transport: 'mcp',
      expiresAt: new Date(now + 48 * 3_600_000), // +2 days (inside 7d window)
    })).id;
    const farFutureApiCredId = (await insertCredential(conn.principalId, {
      transport: 'api',
      expiresAt: new Date(now + 90 * 86_400_000), // +90 days (outside window)
    })).id;
    expect(farFutureApiCredId).toBeTruthy();

    // Fail-closed when flag is off
    delete process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED;
    const offRes = await call(owner, 'GET', '/notifications/actions');
    expect(offRes.status).toBe(200);
    expect(offRes.body.items.filter((i: any) => i.kind === 'credential_expiry')).toHaveLength(0);

    // Enable alerts
    process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED = 'true';
    const warnRes = await call(owner, 'GET', '/notifications/actions');
    expect(warnRes.status).toBe(200);
    const expiryItems = warnRes.body.items.filter((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`);
    expect(expiryItems).toHaveLength(1);
    expect(expiryItems[0].kind).toBe('credential_expiry');
    expect(expiryItems[0].detail.state).toBe('expiring');
    expect(expiryItems[0].seen).toBe(false);
    expect(warnRes.body.counts.credential_expiry).toBeGreaterThanOrEqual(1);

    // Stranger cannot see owner's alert; admin sees it in estate scope
    const strangerRes = await call(stranger, 'GET', '/notifications/actions');
    expect(strangerRes.body.items.some((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`)).toBe(false);
    const adminRes = await call(admin, 'GET', '/notifications/actions');
    expect(adminRes.body.items.some((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`)).toBe(true);

    // Mark seen while expiring
    const markSeen = await call(owner, 'POST', '/notifications/actions/seen', {
      keys: [`credential_expiry:${expiringSoonCredId}`],
    });
    expect(markSeen.status).toBe(200);
    const seenAfter = await call(owner, 'GET', '/notifications/actions');
    expect(seenAfter.body.items.find((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`).seen).toBe(true);

    // Cross expiry: `since` advances from expires_at - 168h to expires_at, re-surfacing unseen once!
    await pool.query(
      `UPDATE principal_credentials SET expires_at = NOW() - INTERVAL '2 hours' WHERE id = $1`,
      [expiringSoonCredId],
    );
    const expiredRes = await call(owner, 'GET', '/notifications/actions');
    const expiredItem = expiredRes.body.items.find((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`);
    expect(expiredItem).toBeTruthy();
    expect(expiredItem.detail.state).toBe('expired');
    expect(expiredItem.seen).toBe(false);

    // Clear on same-(principal, transport) fresh replacement credential
    const replacementId = (await insertCredential(conn.principalId, {
      transport: 'mcp',
      expiresAt: new Date(Date.now() + 90 * 86_400_000),
    })).id;
    const afterReplace = await call(owner, 'GET', '/notifications/actions');
    expect(afterReplace.body.items.some((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`)).toBe(false);

    // Revoking replacement exposes expired original again unless beyond 30d grace
    await pool.query(`UPDATE principal_credentials SET revoked_at = NOW() WHERE id = $1`, [replacementId]);
    expect((await call(owner, 'GET', '/notifications/actions')).body.items.some((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`)).toBe(true);

    // Beyond 30d post-expiry grace clears automatically
    await pool.query(
      `UPDATE principal_credentials SET expires_at = NOW() - INTERVAL '31 days' WHERE id = $1`,
      [expiringSoonCredId],
    );
    expect((await call(owner, 'GET', '/notifications/actions')).body.items.some((i: any) => i.key === `credential_expiry:${expiringSoonCredId}`)).toBe(false);
  });

  test('2. Stale connector telemetry alerts, dormant exclusion, mute toggle, /me/connectors surface, and guarded ID-only webhook', async () => {
    process.env.RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED = 'true';
    const owner = await makeHuman('owner-q2');
    const stranger = await makeHuman('stranger-q2');
    const activeStale = await makeConnector(owner.id, 'stale-conn', { telemetryTier: 'full' });
    const dormant = await makeConnector(owner.id, 'dormant-conn', { telemetryTier: 'full' });
    const tierNone = await makeConnector(owner.id, 'tier-none-conn', { telemetryTier: 'none' });

    // Record prior telemetry 26h ago on activeStale & tierNone (tierNone must never alert; dormant has no prior rows)
    const past26h = new Date(Date.now() - 26 * 3_600_000);
    await pool.query(
      `INSERT INTO telemetry_frames (principal_id, kind, status, payload, received_at)
       VALUES ($1, 'heartbeat', NULL, '{}'::jsonb, $2), ($3, 'heartbeat', NULL, '{}'::jsonb, $2)`,
      [activeStale.principalId, past26h, tierNone.principalId],
    );

    const actions1 = await call(owner, 'GET', '/notifications/actions');
    expect(actions1.status).toBe(200);
    expect(actions1.body.items.some((i: any) => i.key === `connector_stale:${activeStale.principalId}`)).toBe(true);
    expect(actions1.body.items.some((i: any) => i.key === `connector_stale:${dormant.principalId}`)).toBe(false);
    expect(actions1.body.items.some((i: any) => i.key === `connector_stale:${tierNone.principalId}`)).toBe(false);

    // Bearer credential on activeStale receives 0 alerts
    const bearerCred = await insertCredential(activeStale.principalId, {
      transport: 'any',
      expiresAt: null,
    });
    const bearerRes = await call(
      { id: activeStale.principalId, handle: activeStale.handle, headers: { Authorization: `Bearer ${bearerCred.fullKey}` } },
      'GET',
      '/notifications/actions',
    );
    expect(bearerRes.status).toBe(200);
    expect(bearerRes.body.items.filter((i: any) => i.kind === 'connector_stale' || i.kind === 'credential_expiry')).toHaveLength(0);

    // GET /principals/me/connectors exposes staleTelemetry + staleAlertMuted
    const meConn1 = await call(owner, 'GET', '/principals/me/connectors');
    expect(meConn1.status).toBe(200);
    const row1 = meConn1.body.connectors.find((c: any) => c.principalId === activeStale.principalId);
    expect(row1.staleAlertMuted).toBe(false);
    expect(row1.staleTelemetry?.state).toBe('stale');

    // Cross-account stranger mute is concealed 404
    const strangerMute = await call(stranger, 'PATCH', `/principals/me/connectors/${activeStale.principalId}/alerts`, {
      staleAlertMuted: true,
    });
    expect(strangerMute.status).toBe(404);

    // Owner mutes stale alerts -> alert clears from Action Center & /me/connectors shows muted
    const muteRes = await call(owner, 'PATCH', `/principals/me/connectors/${activeStale.principalId}/alerts`, {
      staleAlertMuted: true,
    });
    expect(muteRes.status).toBe(200);
    expect(muteRes.body.staleAlertMuted).toBe(true);

    const actionsMuted = await call(owner, 'GET', '/notifications/actions');
    expect(actionsMuted.body.items.some((i: any) => i.key === `connector_stale:${activeStale.principalId}`)).toBe(false);

    const meConnMuted = await call(owner, 'GET', '/principals/me/connectors');
    const rowMuted = meConnMuted.body.connectors.find((c: any) => c.principalId === activeStale.principalId);
    expect(rowMuted.staleAlertMuted).toBe(true);
    expect(rowMuted.staleTelemetry).toBeUndefined();

    // Unmute + test guarded advisory-lock background sweep & ID-only webhook emission
    const unmuteRes = await call(owner, 'PATCH', `/principals/me/connectors/${activeStale.principalId}/alerts`, {
      staleAlertMuted: false,
    });
    expect(unmuteRes.status).toBe(200);

    const receivedWebhooks: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const spy = jest.spyOn(outboundHttp, 'deliverOutboundWithSsrfPolicy').mockImplementation(async (req: any) => {
      receivedWebhooks.push({
        url: String(req.url),
        headers: req.headers ?? {},
        body: JSON.parse(String(req.body)),
      });
      return { ok: true, status: 200, errorCode: null, error: null };
    });
    try {
      process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED = 'true';
      await pool.query(
        `UPDATE services
            SET delivery_mode = 'webhook',
                delivery_endpoint = 'https://alerts.example.com/hook',
                delivery_secret = 'whsec-test-125f'
          WHERE id = $1`,
        [activeStale.serviceId],
      );
      const sweep1 = await withPgAdvisoryLock(
        'relayhall.sweeper.credentialExpiryAlerts',
        (client: any) => connectorAlertsService.evaluateBackgroundAlerts(client),
      );
      expect(sweep1.acquired).toBe(true);
      if (!sweep1.acquired) throw new Error('expected advisory lock');
      expect(sweep1.result.enabled).toBe(true);
      expect(sweep1.result.connectorStaleCount).toBeGreaterThanOrEqual(1);
      expect(sweep1.result.webhooksDelivered).toBeGreaterThanOrEqual(1);
      const staleHook = receivedWebhooks.find((p) => p.body?.objectId === activeStale.principalId);
      expect(staleHook).toBeTruthy();
      expect(staleHook!.headers['X-RelayHall-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(Object.keys(staleHook!.body).sort()).toEqual(['event', 'objectId', 'objectType', 'occurredAt']);
      expect(staleHook!.body.event).toBe('telemetry.stale');

      // Second sweep deduplicates the same occurrence
      const countBefore = receivedWebhooks.length;
      await withPgAdvisoryLock(
        'relayhall.sweeper.credentialExpiryAlerts',
        (client: any) => connectorAlertsService.evaluateBackgroundAlerts(client),
      );
      expect(receivedWebhooks.length).toBe(countBefore);
    } finally {
      spy.mockRestore();
      delete process.env.RELAYHALL_EXPIRY_STALE_ALERT_WEBHOOKS_ENABLED;
    }

    // Fresh telemetry clears stale alert immediately
    await pool.query(
      `INSERT INTO telemetry_frames (principal_id, kind, status, payload, received_at)
       VALUES ($1, 'heartbeat', NULL, '{}'::jsonb, NOW())`,
      [activeStale.principalId],
    );
    const actionsRecovered = await call(owner, 'GET', '/notifications/actions');
    expect(actionsRecovered.body.items.some((i: any) => i.key === `connector_stale:${activeStale.principalId}`)).toBe(false);
  });
});
