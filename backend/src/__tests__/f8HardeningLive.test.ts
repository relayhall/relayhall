/**
 * F8 v1.1 Live PG16 + Express Hardening Suite:
 * Verifies NC-2 (SQL CHECK), NC-3 (wrong gateway non-consumption), NC-4 (live rawBody mismatch),
 * NC-6 (Q2 B pre-use replacement & post-use reference-only), NC-7/NC-8 (broker audience + introspect),
 * NC-9 (watchdog auto-mute, epoch reset ack & override), NC-10 (Q9 confirmed attribution),
 * NC-11 (W129 gvb_installation_id), NC-12 (DLQ transition + replay), NC-13 (C2 triggers), NC-14 (kill switch).
 * Fails closed without RELAYHALL_TEST_DB_URL — never skips.
 */
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { expectSchemaUnchanged, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for f8HardeningLive; it never skips');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || (!local && !ci)) {
  throw new Error(`Refusing non-disposable DB ${parsed.hostname}/${database}`);
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_PUBLIC_APP_URL: 'https://app.relayhall.test',
  RELAYHALL_GATEWAY_BORDER_ENABLED: 'true',
  RELAYHALL_GATEWAY_ISOLATION_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD: 'true',
  RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST: 'true',
});

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const oauthRoutes = require('../routes/oauth').default;
const { OAUTH_ROUTE_PATH } = require('../utils/oauthMetadata');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { WebhookDeliveryWorker, DEFAULT_DELIVERY_CONFIG } = require('../services/WebhookDeliveryWorker');
const { gatewayOboService } = require('../services/gateway/GatewayOboService');
const { computeOperationDigest } = require('../services/gateway/GatewayConfirmationService');

const RUN = crypto.randomBytes(4).toString('hex');
const tag = () => crypto.randomBytes(4).toString('hex');

let server: http.Server;
let origin = '';

async function reqJson(headers: Record<string, string>, method: string, p: string, body?: unknown) {
  const res = await fetch(`${origin}${p}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function createHumanSession(label: string, role: 'admin' | 'user') {
  const handle = `f8h-${label}-${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (handle, display_name, kind, role, status, legacy_identity)
     VALUES ($1, $2, 'human', $3, 'active', false) RETURNING id, handle`,
    [handle, handle, role],
  );
  const id = String(pRes.rows[0].id);
  const sess = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` } };
}

async function mintServiceAndKey(ownerId: string, kind: 'gateway' | 'connector' | 'service', scopes: string[]) {
  const slug = `f8h-${kind}-${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (handle, display_name, kind, role, status, legacy_identity, parent_principal_id, own_expression)
     VALUES ($1, $2, 'service', NULL, 'active', false, $3, $4::jsonb) RETURNING id`,
    [slug, slug, ownerId, JSON.stringify({ scopes, objects: 'parent' })],
  );
  const principalId = String(pRes.rows[0].id);
  const svcRes = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $1, $1, $2, 'published', $3, 1) RETURNING id`,
    [slug, kind, principalId],
  );
  const serviceId = String(svcRes.rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId, scopes, transport: 'any', label: `k-${tag()}` },
    { principalId: ownerId, handle: 'root', authMethod: 'session' },
  );
  return { serviceId, slug, principalId, credentialId: issued.credentialId, token: issued.fullKey };
}

let ROOT: Awaited<ReturnType<typeof createHumanSession>>;
let SUBJ: Awaited<ReturnType<typeof createHumanSession>>;

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(OAUTH_ROUTE_PATH, oauthRoutes);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);

  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await createHumanSession('root', 'admin');
  SUBJ = await createHumanSession('subj', 'user');
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('F8 v1.1 Live Security Hardening & Lifecycle Suite', () => {
  it('SQL contract: 215 replays idempotently, rejects approval webhooks (NC-2) & group actors (NC-13)', async () => {
    const sql215 = fs.readFileSync(path.join(__dirname, '../migrations/215_f8_messaging_gateway_completion.sql'), 'utf8');
    await expectSchemaUnchanged(pool, 'the replay of migration 215', async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await setAsideRowsOnlyLaterMigrationsAdmit(c, '215_f8_messaging_gateway_completion.sql');
        await c.query(sql215);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    });

    await expect(pool.query(
      `INSERT INTO gateway_outbound_deliveries (channel_kind, target_id, idempotency_key, event_name, object_type, object_id)
       VALUES ('webhook_obs', gen_random_uuid(), 'k1', 'approval.decided', 'approval', 'a1')`,
    )).rejects.toThrow(/gateway_outbound_deliveries_no_approval_webhooks/);

    await expect(pool.query(
      `INSERT INTO webhook_dead_letters (channel_kind, target_id, event_name, object_type, object_id, attempts)
       VALUES ('webhook_obs', gen_random_uuid(), 'approval.requested', 'task', 't1', 10)`,
    )).rejects.toThrow(/webhook_dead_letters_no_approval_webhooks/);

    const grp = crypto.randomUUID();
    await pool.query(
      `INSERT INTO principals (id, handle, display_name, kind, status, legacy_identity)
       VALUES ($1, $2, $3, 'group', 'active', false)`,
      [grp, `group:${grp}`, `f8-grp-${tag()}`],
    );

    await expect(pool.query(
      `INSERT INTO gateway_confirmed_operations (gateway_service_id, subject_account_id, venue_ref, operation_kind, operation_digest, expires_at)
       VALUES (gen_random_uuid(), $1, 'dm:1', 'report.create', repeat('a', 64), NOW() + interval '5 minutes')`,
      [grp],
    )).rejects.toThrow(/group principal/i);
  });

  it('NC-3 & NC-4 & NC-6 (Q2 B): wrong-gateway/rawBody mismatch does not consume dedup; 5m pre-use retry replaces once', async () => {
    const gwA = await mintServiceAndKey(ROOT.id, 'gateway', ['services:invoke', 'projects:read', 'tasks:read', 'reports:write']);
    const gwB = await mintServiceAndKey(ROOT.id, 'gateway', ['services:invoke', 'tasks:read']);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const rawPubHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

    const suInst = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', gwA.serviceId, 'password');
    const wsId = `g-ed-${RUN}-${tag()}`;
    const extId = `du-${tag()}`;
    const bind = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: gwA.serviceId, platformProvider: 'discord', workspaceId: wsId,
      verificationMode: 'discord_ed25519', verifyConfigJson: { publicKeyHex: rawPubHex }, stepUpToken: suInst.token,
    });
    expect(bind.status).toBe(201);

    await pool.query(
      `INSERT INTO identity_links (account_principal_id, link_kind, state, platform_provider, workspace_id, external_user_id, promoted_at, last_seen_at, established_by)
       VALUES ($1, 'platform', 'proven', 'discord', $2, $3, NOW(), NOW(), $1)`,
      [SUBJ.id, wsId, extId],
    );

    const evtId = `ev-${tag()}`;
    const sigTs = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({
      id: evtId, guild_id: wsId, channel_id: 'dm-chan-1',
      user: { id: extId }, channel: { id: 'dm-chan-1', type: 1 },
    });
    const sig = crypto.sign(null, Buffer.from(`${sigTs}${rawBody}`, 'utf8'), privateKey).toString('hex');

    // NC-3: wrong gateway B gets 403 WITHOUT inserting dedup
    const wrongGw = await reqJson({ Authorization: `Bearer ${gwB.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'dm', venueExternalId: 'dm-chan-1', participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now(), rawBody, signature: sig, signatureTimestamp: sigTs },
    });
    expect(wrongGw.status).toBe(403);
    expect(wrongGw.json.code).toBe('GATEWAY_INSTALLATION_NOT_BOUND');

    // NC-4: spoofed caller body vs signed rawBody gets 403 GATEWAY_ATTESTATION_MISMATCH WITHOUT consuming dedup
    const mismatch = await reqJson({ Authorization: `Bearer ${gwA.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: wsId, externalUserId: 'spoofed-user',
      venue: { venueKind: 'dm', venueExternalId: 'dm-chan-1', participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now(), rawBody, signature: sig, signatureTimestamp: sigTs },
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.json.code).toBe('GATEWAY_ATTESTATION_MISMATCH');

    // Legitimate gateway A succeeds!
    const ok1 = await reqJson({ Authorization: `Bearer ${gwA.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'dm', venueExternalId: 'dm-chan-1', participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now(), rawBody, signature: sig, signatureTimestamp: sigTs },
    });
    expect(ok1.status).toBe(200);
    expect(ok1.json.verified).toBe(true);
    const tok1 = String(ok1.json.obo.token);

    // Q2 B: Retry BEFORE first_used_at within 5m replaces tok1 with tok2 cleanly (zero sealed token storage)
    const ok2 = await reqJson({ Authorization: `Bearer ${gwA.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'dm', venueExternalId: 'dm-chan-1', participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now(), rawBody, signature: sig, signatureTimestamp: sigTs },
    });
    expect(ok2.status).toBe(200);
    const tok2 = String(ok2.json.obo.token);
    expect(tok2).not.toBe(tok1);
    expect((await reqJson({ Authorization: `Bearer ${tok1}` }, 'GET', '/projects')).status).toBe(401);

    // Second retry refuses 409 (once-only replacement)
    const replayPre = await reqJson({ Authorization: `Bearer ${gwA.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'dm', venueExternalId: 'dm-chan-1', participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now(), rawBody, signature: sig, signatureTimestamp: sigTs },
    });
    expect(replayPre.status).toBe(409);
    expect(replayPre.json.code).toBe('GATEWAY_EVENT_REPLAYED');
    expect(replayPre.json.obo).toBeUndefined();

    // Use tok2 once -> first_used_at stamped -> replay reports alreadyUsed: true
    expect((await reqJson({ Authorization: `Bearer ${tok2}` }, 'GET', '/projects')).status).toBe(200);
    const replayPost = await reqJson({ Authorization: `Bearer ${gwA.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'dm', venueExternalId: 'dm-chan-1', participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now(), rawBody, signature: sig, signatureTimestamp: sigTs },
    });
    expect(replayPost.status).toBe(409);
    expect(replayPost.json.details?.alreadyUsed).toBe(true);
  });

  it('NC-7 & NC-8 & NC-14: Broker audience OBO exchange, RFC 7662 introspect, and kill switch', async () => {
    const gw = await mintServiceAndKey(ROOT.id, 'gateway', ['services:invoke', 'projects:read']);
    const broker = await mintServiceAndKey(ROOT.id, 'service', ['projects:read']);
    const unentitled = await mintServiceAndKey(ROOT.id, 'service', ['projects:read']);
    const introspector = await mintServiceAndKey(ROOT.id, 'connector', ['services:invoke']);
    const otherConn = await mintServiceAndKey(ROOT.id, 'connector', ['services:invoke']);

    const wsId = `ws-brk-${RUN}-${tag()}`;
    const extId = `u-brk-${tag()}`;
    const suInst = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', gw.serviceId, 'password');
    const inst = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: gw.serviceId, platformProvider: 'slack', workspaceId: wsId,
      verificationMode: 'gateway_attested', stepUpToken: suInst.token,
    });
    expect(inst.status).toBe(201);
    const instId = String(inst.json.installation.id);

    await pool.query(
      `INSERT INTO identity_links (account_principal_id, link_kind, state, platform_provider, workspace_id, external_user_id, promoted_at, last_seen_at, established_by)
       VALUES ($1, 'platform', 'proven', 'slack', $2, $3, NOW(), NOW(), $1)`,
      [SUBJ.id, wsId, extId],
    );

    const gRel = crypto.randomUUID();
    const gRelName = `g-rel-${tag()}`;
    await pool.query(
      `INSERT INTO principals (id, handle, display_name, kind, status, legacy_identity)
       VALUES ($1, $2, $3, 'group', 'active', false)`,
      [gRel, `group:${gRel}`, gRelName],
    );
    await pool.query('INSERT INTO groups (id, name) VALUES ($1, $2)', [gRel, gRelName]);
    await pool.query("INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')", [gRel, SUBJ.id]);

    const suAud = await stepUpService.mint(ROOT.id, 'gateway.broker_audience.bind', instId, 'password');
    const audBind = await reqJson(ROOT.headers, 'POST', '/gateway/audiences', {
      brokerServiceId: broker.serviceId,
      introspectorServiceId: introspector.serviceId,
      gatewayServiceId: gw.serviceId,
      installationId: instId,
      relevantGroupIds: [gRel],
      venueSelectorMap: { tier: 'dm' },
      gatewaySelectorMap: { adapter: 'slack' },
      stepUpToken: suAud.token,
    });
    expect(audBind.status).toBe(201);
    const audienceId = String(audBind.json.audience.id);

    const ver = await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'slack', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'dm', venueExternalId: `D-${tag()}`, participantCount: 1, isPublic: false },
      event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    const boardToken = String(ver.json.obo.token);

    // Unentitled broker refused at token-exchange
    const oauthRoot = `${origin}${OAUTH_ROUTE_PATH}/token`;
    const unentEx = await fetch(oauthRoot, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: boardToken,
        audience: unentitled.serviceId,
      }),
    });
    expect(unentEx.status).toBe(403);
    expect((await unentEx.json() as any).code).toBe('GATEWAY_AUDIENCE_NOT_ENTITLED');

    // Entitled broker succeeds
    const goodEx = await fetch(oauthRoot, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: boardToken,
        audience: broker.serviceId,
      }),
    });
    expect(goodEx.status).toBe(200);
    const brokerToken = String((await goodEx.json() as any).access_token);

    // NC-7: broker token refused on board REST
    const boardCall = await reqJson({ Authorization: `Bearer ${brokerToken}` }, 'GET', '/projects');
    expect(boardCall.status).toBe(403);
    expect(boardCall.json.error.code).toBe('GATEWAY_CLEARANCE_REFUSED');

    // NC-7: board token refused on introspect with { active: false }
    const boardIntro = await reqJson({ Authorization: `Bearer ${introspector.token}` }, 'POST', '/gateway/introspect', { token: boardToken });
    expect(boardIntro.status).toBe(200);
    expect(boardIntro.json).toEqual({ active: false });

    // NC-8: non-designated connector gets byte-identical { active: false }
    const wrongConn = await reqJson({ Authorization: `Bearer ${otherConn.token}` }, 'POST', '/gateway/introspect', { token: brokerToken });
    expect(wrongConn.status).toBe(200);
    expect(wrongConn.json).toEqual({ active: false });

    // Designated introspector gets minimized RFC 7662 payload
    const goodIntro = await reqJson({ Authorization: `Bearer ${introspector.token}` }, 'POST', '/gateway/introspect', { token: brokerToken });
    expect(goodIntro.status).toBe(200);
    expect(goodIntro.json.active).toBe(true);
    expect(goodIntro.json.subject_account_ref).toMatch(/^gw_sub_/);
    expect(goodIntro.json.group_ids).toEqual([gRel]);
    expect(goodIntro.json.selectors.venue).toEqual({ tier: 'dm' });

    // Revoke audience -> introspect immediately inactive
    const suRevAud = await stepUpService.mint(ROOT.id, 'gateway.broker_audience.revoke', audienceId, 'password');
    expect((await reqJson(ROOT.headers, 'DELETE', `/gateway/audiences/${audienceId}`, { stepUpToken: suRevAud.token })).status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${introspector.token}` }, 'POST', '/gateway/introspect', { token: brokerToken })).json).toEqual({ active: false });

    // NC-14: border kill switch (false or unset) returns 503 across verify & introspect
    const prevBorder = process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
    process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'false';
    try {
      expect((await reqJson({ Authorization: `Bearer ${introspector.token}` }, 'POST', '/gateway/introspect', { token: brokerToken })).status).toBe(503);
      expect((await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/verify', {})).status).toBe(503);
      delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
      expect((await reqJson({ Authorization: `Bearer ${introspector.token}` }, 'POST', '/gateway/introspect', { token: brokerToken })).status).toBe(503);
    } finally {
      if (prevBorder === undefined) delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
      else process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = prevBorder;
    }
  });

  it('NC-9, NC-10 (Q9), NC-11 (W129) & NC-12 (DLQ + Replay)', async () => {
    const gw = await mintServiceAndKey(ROOT.id, 'gateway', ['services:invoke', 'projects:read', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write']);
    const wsId = `ws-wd-${RUN}-${tag()}`;
    const extId = `u-wd-${tag()}`;
    const chanId = `C-wd-${tag()}`;
    const suInst = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', gw.serviceId, 'password');
    const inst = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: gw.serviceId, platformProvider: 'slack', workspaceId: wsId,
      verificationMode: 'gateway_attested', stepUpToken: suInst.token,
    });
    const instId = String(inst.json.installation.id);
    await pool.query(
      `INSERT INTO identity_links (account_principal_id, link_kind, state, platform_provider, workspace_id, external_user_id, promoted_at, last_seen_at, established_by)
       VALUES ($1, 'platform', 'proven', 'slack', $2, $3, NOW(), NOW(), $1)`,
      [SUBJ.id, wsId, extId],
    );
    const suVen = await stepUpService.mint(ROOT.id, 'gateway.venue.override', instId, 'password');
    const ven = await reqJson(ROOT.headers, 'POST', '/gateway/venues', {
      installationId: instId, venueKind: 'channel', venueExternalId: chanId,
      clearanceScopes: ['projects:read', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write'],
      stepUpToken: suVen.token,
    });
    const venueId = String(ven.json.venue.id);

    // NC-9: surplus membership auto-mutes venue
    const wdBad = await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/venues/watchdog-report', {
      venueBindingId: venueId, surplusMemberCount: 1,
    });
    expect(wdBad.status).toBe(200);
    expect(wdBad.json.watchdog.effectiveMuted).toBe(true);

    const mutedVerify = await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'slack', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'channel', venueExternalId: chanId },
      event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    expect(mutedVerify.status).toBe(200);
    expect(mutedVerify.json.state).toBe('VENUE_MUTED');

    // Override clears mute & bumps epoch; watchdog-report 0 clears surplus
    const suOv = await stepUpService.mint(ROOT.id, 'gateway.watchdog.override', venueId, 'password');
    const ov = await reqJson(ROOT.headers, 'POST', `/gateway/venues/${venueId}/watchdog-override`, {
      overrideUntil: new Date(Date.now() + 600_000).toISOString(),
      reason: 'temporary incident drill',
      stepUpToken: suOv.token,
    });
    expect(ov.status).toBe(200);
    expect(ov.json.watchdog.effectiveMuted).toBe(false);
    const ackRes = await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/venues/ack-reset', {
      venueBindingId: venueId, clearanceEpoch: ov.json.watchdog.clearanceEpoch,
    });
    expect(ackRes.status).toBe(200);

    const verified = await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/verify', {
      platformProvider: 'slack', workspaceId: wsId, externalUserId: extId,
      venue: { venueKind: 'channel', venueExternalId: chanId },
      event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    expect(verified.status).toBe(200);
    const oboToken = String(verified.json.obo.token);
    const credId = String(verified.json.obo.credentialId);

    // NC-10 (Q9): unconfirmed report create attributes created_by_principal_id to gatewayPrincipalId; confirmed -> SUBJ.id
    const unconfRpt = await reqJson({ Authorization: `Bearer ${oboToken}` }, 'POST', '/reports', {
      title: `Unconf-${tag()}`, content: 'Body without confirm', origin: 'gateway',
    });
    expect(unconfRpt.status).toBe(201);
    const rUnconf = (await pool.query(
      'SELECT created_by_principal_id, request_source_principal_id, operation_confirmation_id FROM reports WHERE id = $1',
      [unconfRpt.json.report.id],
    )).rows[0];
    expect(String(rUnconf.created_by_principal_id)).toBe(gw.principalId);
    expect(String(rUnconf.request_source_principal_id)).toBe(SUBJ.id);
    expect(rUnconf.operation_confirmation_id).toBeNull();

    const confTitle = `Conf-${tag()}`;
    const confContent = 'Confirmed report body';
    const digest = computeOperationDigest('report.create', { title: confTitle, content: confContent, project_id: null });
    const confPost = await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/confirmations', {
      subjectAccountId: SUBJ.id,
      venueRef: `slack:${wsId}:channel:${chanId}`,
      operationKind: 'report.create',
      operationDigest: digest,
      confirmedEventId: `ce-${tag()}`,
    });
    expect(confPost.status).toBe(201);

    const confRpt = await reqJson({ Authorization: `Bearer ${oboToken}` }, 'POST', '/reports', {
      title: confTitle, content: confContent, origin: 'gateway',
    });
    expect(confRpt.status).toBe(201);
    const rConf = (await pool.query(
      'SELECT created_by_principal_id, request_source_principal_id, operation_confirmation_id FROM reports WHERE id = $1',
      [confRpt.json.report.id],
    )).rows[0];
    expect(String(rConf.created_by_principal_id)).toBe(SUBJ.id);
    expect(String(rConf.operation_confirmation_id)).toBe(confPost.json.confirmation.confirmationId);

    // M1 (Q9): confirmed report.update stamps reports.operation_confirmation_id via COALESCE
    const updTitle = `ConfUpd-${tag()}`;
    const updContent = 'Confirmed updated report body';
    const updDigest = computeOperationDigest('report.update', {
      id: unconfRpt.json.report.id,
      title: updTitle,
      content: updContent,
      summary: undefined,
      project_id: undefined,
    });
    const updConfPost = await reqJson({ Authorization: `Bearer ${gw.token}` }, 'POST', '/gateway/confirmations', {
      subjectAccountId: SUBJ.id,
      venueRef: `slack:${wsId}:channel:${chanId}`,
      operationKind: 'report.update',
      operationDigest: updDigest,
      confirmedEventId: `ce-upd-${tag()}`,
    });
    expect(updConfPost.status).toBe(201);
    const updRpt = await reqJson({ Authorization: `Bearer ${oboToken}` }, 'PATCH', `/reports/${unconfRpt.json.report.id}`, {
      title: updTitle,
      content: updContent,
    });
    expect(updRpt.status).toBe(200);
    const rUpdConf = (await pool.query(
      'SELECT operation_confirmation_id FROM reports WHERE id = $1',
      [unconfRpt.json.report.id],
    )).rows[0];
    expect(String(rUpdConf.operation_confirmation_id)).toBe(updConfPost.json.confirmation.confirmationId);

    // Unconfirmed report.update preserves existing operation_confirmation_id via COALESCE
    const unconfUpd = await reqJson({ Authorization: `Bearer ${oboToken}` }, 'PATCH', `/reports/${unconfRpt.json.report.id}`, {
      content: 'Unconfirmed follow-up edit',
    });
    expect(unconfUpd.status).toBe(200);
    const rUpdPreserved = (await pool.query(
      'SELECT operation_confirmation_id FROM reports WHERE id = $1',
      [unconfRpt.json.report.id],
    )).rows[0];
    expect(String(rUpdPreserved.operation_confirmation_id)).toBe(updConfPost.json.confirmation.confirmationId);

    // NC-11 (W129): tampering gvb.installation_id is caught by oboBindingConsistent
    const fakeInst = await pool.query(
      `INSERT INTO gateway_installations (gateway_service_id, platform_provider, workspace_id, verification_mode, bound_by_principal_id)
       VALUES ($1, 'slack', $2, 'gateway_attested', $3) RETURNING id`,
      [gw.serviceId, `ws-other-${tag()}`, ROOT.id],
    );
    await pool.query('UPDATE gateway_obo_credentials SET installation_id = $2 WHERE credential_id = $1', [credId, fakeInst.rows[0].id]);
    await expect(gatewayOboService.acceptGatewayOboCredential(oboToken, 'api')).rejects.toThrow(/does not match/);

    // NC-12 (Q3 A): bounded failure transitions into webhook_dead_letters & root+step-up replays it
    const hookSvc = await mintServiceAndKey(ROOT.id, 'connector', ['tasks:read']);
    const failServer = http.createServer((_req, res) => { res.writeHead(502).end('bad gw'); });
    await new Promise<void>((resolve) => failServer.listen(0, '127.0.0.1', resolve));
    const failPort = (failServer.address() as { port: number }).port;
    try {
      const secretEnv = `TEST_DLQ_SEC_${tag()}`.toUpperCase();
      process.env[secretEnv] = 'dlq-secret-material';
      const curSvc = (await pool.query('SELECT revision FROM services WHERE id = $1', [hookSvc.serviceId])).rows[0];
      await serviceRegistry.updateOwnerPlane(hookSvc.serviceId, {
        deliveryMode: 'webhook',
        deliveryEndpoint: `http://127.0.0.1:${failPort}/fail`,
        deliverySecretEnv: secretEnv,
      }, String(curSvc.revision), ROOT.id);
      await pool.query(`UPDATE services SET status = 'published' WHERE id = $1`, [hookSvc.serviceId]);
      const tRes = await pool.query(
        `INSERT INTO tasks (title, description, status, owner_principal_id, creator_principal_id, shepherd_principal_id, execution_service_id, execution_descriptor_version, success_criteria)
         VALUES ($1, 'dlq test', 'in-progress', $2, $3, $3, $4, 1, '["done"]'::jsonb) RETURNING id`,
        [`dlq-task-${tag()}`, hookSvc.principalId, ROOT.id, hookSvc.serviceId],
      );
      await pool.query(
        `INSERT INTO connector_delivery_state (service_id, delivery_cursor, consecutive_failures, next_attempt_at)
         VALUES ($1, (SELECT COALESCE(MAX(cursor), 0) FROM feed_events), 9, NOW())
         ON CONFLICT (service_id) DO UPDATE SET delivery_cursor = (SELECT COALESCE(MAX(cursor), 0) FROM feed_events), consecutive_failures = 9, next_attempt_at = NOW()`,
        [hookSvc.serviceId],
      );
      await pool.query(
        `INSERT INTO feed_events (name, object_type, object_id, actor_principal_id, actor_handle, payload)
         VALUES ('task.ready', 'task', $1, $2, $3, '{}'::jsonb)`,
        [tRes.rows[0].id, ROOT.id, ROOT.handle],
      );
      const worker = new WebhookDeliveryWorker(pool, { ...DEFAULT_DELIVERY_CONFIG, claimLeaseSeconds: 0, maxAttempts: 10 });
      await worker.runPass();

      const dlqList = await reqJson(ROOT.headers, 'GET', '/gateway/dead-letters');
      expect(dlqList.status).toBe(200);
      const item = dlqList.json.deadLetters.find((d: any) => String(d.targetId) === hookSvc.serviceId);
      expect(item).toBeTruthy();

      const suReplay = await stepUpService.mint(ROOT.id, 'webhook.dead_letter.replay', String(item.id), 'password');
      const replayed = await reqJson(ROOT.headers, 'POST', `/gateway/dead-letters/${item.id}/replay`, { stepUpToken: suReplay.token });
      expect(replayed.status).toBe(200);
      expect(replayed.json.replayedAt).toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => failServer.close(() => resolve()));
    }
  });
});
