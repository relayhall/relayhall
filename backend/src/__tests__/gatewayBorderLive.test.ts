/**
 * Wave 10 F8 Messaging Gateway Core/Plugin Border Live Perimeter Suite (E944 A1-A3, A5-A8, E752).
 * Fails closed without RELAYHALL_TEST_DB_URL — never skips.
 */
import http from 'http';
import crypto from 'crypto';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for gatewayBorderLive; it never skips');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(database)
  || (!local && !ci)) {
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
  RELAYHALL_GATEWAY_ISOLATION_SECRET: 'live-f8-gateway-isolation-secret-key-0123456789',
  RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD: 'true',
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
const { resetReportsProjectAccessOverrides, setReportsProjectAccessEnabled } = require('../services/AuthorizationService');
const { delegationService } = require('../services/DelegationService');
const { accessSurfaceService } = require('../services/AccessSurfaceService');
const { OAUTH_ROUTE_PATH } = require('../utils/oauthMetadata');
const oauthRoutes = require('../routes/oauth').default;
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const WebSocket = require('ws');
const { ConnectorNotificationService } = require('../services/ConnectorNotificationService');
const { cliHandoffsRouter, CLI_HANDOFFS_MOUNT, resetCliHandoffThrottles } = require('../routes/cliHandoffs');
const { buildOtlpGrpcApp } = require('../services/otlp/OtlpGrpcIngress');
const { generateCrockfordConfirmCode, generateUrlSecret, sha256Hex } = require('../services/gateway/GatewaySecurity');

jest.setTimeout(180_000);

const RUN = crypto.randomBytes(4).toString('hex');
const tag = () => `gw-${RUN}-${crypto.randomBytes(4).toString('hex')}`;
const APP_ORIGIN = 'https://app.relayhall.test';

interface Caller { id: string; handle: string; headers: Record<string, string>; serviceId?: string; credentialId?: string; token?: string }

let server: http.Server;
let origin: string;
let ROOT: Caller;
let OPERATOR: Caller;
let ALICE_ADMIN: Caller;
let BOB: Caller;
let GW_SLUG: string;
let GW_SVC_ID: string;
let GW_PRINCIPAL_ID: string;
let GW_TOKEN: string;
let GW_CRED_ID: string;
let GW_REV: string;
let CONN_TOKEN: string;
let P1: string;
let P2: string;
let T_BOB_PRIV: string;
let T_ALICE_IN_P2: string;
let R_ALICE_IN_P2: string;
let INST_ID: string;
let CHANNEL_VENUE_ID: string;
let ALICE_LINK_ID: string;
let DM_OBO_TOKEN: string;
let CHAN_OBO_TOKEN: string;

async function reqJson(headers: Record<string, string>, method: string, p: string, body?: unknown) {
  const res = await fetch(`${origin}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function human(role: string, label: string): Promise<Caller> {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id`,
    [handle, role],
  )).rows[0].id);
  const sess = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` } };
}

async function linkHumanViaTwoSidedCeremony(user: Caller, extUserId: string, venueKind: string, venueExternalId: string) {
  const vRes = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
    platformProvider: 'discord',
    workspaceId: `guild-${RUN}`,
    externalUserId: extUserId,
    externalHandleHint: `${user.handle}#0001`,
    venue: { venueKind, venueExternalId, ...(venueKind === 'dm' ? { participantCount: 1, isPublic: false } : {}) },
    event: { eventId: `evt-${tag()}`, timestampMs: Date.now() },
  });
  expect(vRes.status).toBe(200);
  expect(vRes.json.state).toBe('UNLINKED');
  const chId = String(vRes.json.challengeId);
  const urlSecret = String(vRes.json.verificationUrl).split('#t=')[1];
  expect(urlSecret.length).toBeGreaterThanOrEqual(32);

  // A7: gateway bearer refused 403 GATEWAY_OBO_CREDENTIAL_REQUIRED; non-gateway bearer refused 403 BROWSER_SESSION_REQUIRED
  const gwInspect = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', `/gateway/verifications/${chId}/inspect`, { urlSecret });
  expect(gwInspect.status).toBe(403);
  expect(gwInspect.json.code).toBe('GATEWAY_OBO_CREDENTIAL_REQUIRED');
  const bearerInspect = await reqJson({ Authorization: `Bearer ${CONN_TOKEN}` }, 'POST', `/gateway/verifications/${chId}/inspect`, { urlSecret });
  expect(bearerInspect.status).toBe(403);
  expect(bearerInspect.json.code).toBe('BROWSER_SESSION_REQUIRED');

  const badSecretInspect = await reqJson(user.headers, 'POST', `/gateway/verifications/${chId}/inspect`, { urlSecret: 'wrong_secret_value_0123456789abcdef' });
  expect(badSecretInspect.status).toBe(403);

  const inspect = await reqJson(user.headers, 'POST', `/gateway/verifications/${chId}/inspect`, { urlSecret });
  expect(inspect.status).toBe(200);
  expect(inspect.json.verification.challengeId).toBe(chId);

  // R2 (review mutant M2): approve-browser BURNS a fresh step-up bound to this Account, this action
  // and this challenge. A forged token, a token for another challenge, another action or another
  // principal is refused, and the challenge stays pending_browser (nothing advanced, no code issued).
  const approveWith = (token: string) => reqJson({ ...user.headers, Origin: APP_ORIGIN }, 'POST',
    `/gateway/verifications/${chId}/approve-browser`, { urlSecret, stepUpToken: token });
  const otherHuman = user.id === OPERATOR.id ? ROOT : OPERATOR;
  const wrongTokens: Array<[string, string]> = [
    ['forged token', `su_${crypto.randomBytes(24).toString('hex')}`],
    ['token bound to another challenge', (await stepUpService.mint(user.id, 'gateway.identity.link', crypto.randomUUID(), 'password')).token],
    ['token for another action', (await stepUpService.mint(user.id, 'gateway.identity.unlink', chId, 'password')).token],
    ['token minted for another principal', (await stepUpService.mint(otherHuman.id, 'gateway.identity.link', chId, 'password')).token],
  ];
  for (const [label, token] of wrongTokens) {
    const refused = await approveWith(token);
    expect({ label, status: refused.status, confirmCode: refused.json?.confirmCode }).toEqual({ label, status: 403, confirmCode: undefined });
    expect(String(refused.json?.code)).toMatch(/STEP_UP/);
  }
  expect((await pool.query('SELECT state, confirm_code_sha256 FROM gateway_verification_challenges WHERE id = $1', [chId])).rows[0])
    .toEqual({ state: 'pending_browser', confirm_code_sha256: null });

  const su = await stepUpService.mint(user.id, 'gateway.identity.link', chId, 'password');
  const badOrigin = await reqJson({ ...user.headers, Origin: 'https://evil.example' }, 'POST', `/gateway/verifications/${chId}/approve-browser`, { urlSecret, stepUpToken: su.token });
  expect(badOrigin.status).toBe(403);

  const approve = await reqJson({ ...user.headers, Origin: APP_ORIGIN }, 'POST', `/gateway/verifications/${chId}/approve-browser`, { urlSecret, stepUpToken: su.token });
  expect(approve.status).toBe(200);
  const confirmCode = String(approve.json.confirmCode);
  expect(confirmCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);

  const badCode = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verifications/confirm', {
    challengeId: chId, confirmCode: 'ZZZZ9999', platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: extUserId,
  });
  expect(badCode.status).toBe(403);

  const confirm = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verifications/confirm', {
    challengeId: chId, confirmCode, platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: extUserId,
  });
  expect(confirm.status).toBe(200);
  expect(confirm.json.confirmed).toBe(true);
  return String(confirm.json.identityLinkId);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(OAUTH_ROUTE_PATH, oauthRoutes);
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  app.use(CLI_HANDOFFS_MOUNT, cliHandoffsRouter);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', r); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT = await human('admin', 'root');
  OPERATOR = await human('operator', 'op');
  ALICE_ADMIN = await human('admin', 'alice');
  BOB = await human('user', 'bob');

  // Non-gateway connector cannot call gateway control routes
  const cPId = String((await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,own_expression)
     VALUES('service',$1,$1,'active',$2,$3::jsonb) RETURNING id`,
    [`conn-${tag()}`, ROOT.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cSvcId = String((await pool.query(
    `INSERT INTO services(slug,name,kind,status,principal_id,current_descriptor_version) VALUES($1,$1,'connector','published',$2,1) RETURNING id`,
    [`conn-${tag()}`, cPId],
  )).rows[0].id);
  void cSvcId;
  CONN_TOKEN = (await principalService.issueCredential({ principalId: cPId, scopes: ['services:invoke', 'tasks:read'], transport: 'any' }, { principalId: ROOT.id, handle: ROOT.handle, authMethod: 'session' })).fullKey;

  // Register + publish gateway service via real REST routes
  GW_SLUG = `gw-${tag()}`;
  const gwReg = await reqJson(ROOT.headers, 'POST', '/services', {
    slug: GW_SLUG, name: 'Discord Test GW', kind: 'gateway',
    issueCredential: { scopes: ['services:invoke', 'projects:read', 'phases:read', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write'], transport: 'any', label: 'gw' },
  });
  expect(gwReg.status).toBe(201);
  GW_SVC_ID = String(gwReg.json.service.id);
  GW_PRINCIPAL_ID = String((await pool.query('SELECT principal_id FROM services WHERE id = $1', [GW_SVC_ID])).rows[0].principal_id);
  GW_TOKEN = String(gwReg.json.onboarding.credential.secretOnce);
  GW_CRED_ID = String(gwReg.json.onboarding.credential.credentialId);

  const desc = await reqJson({ ...ROOT.headers, 'If-Match': gwReg.json.service.revision }, 'PUT', `/services/${GW_SVC_ID}/descriptor`, {
    descriptor: { options: [], telemetry: { tier: 'presence', products: ['discord'] } },
  });
  expect([200, 201]).toContain(desc.status);
  const pub = await reqJson({ ...ROOT.headers, 'If-Match': desc.json.service.revision }, 'PATCH', `/services/${GW_SVC_ID}`, { status: 'published' });
  expect(pub.status).toBe(200);
  GW_REV = String(pub.json.service.revision);

  P1 = String((await pool.query(`INSERT INTO projects(name,visibility,owner_principal_id) VALUES($1,'shared',$2) RETURNING id`, [`P1-${tag()}`, ALICE_ADMIN.id])).rows[0].id);
  P2 = String((await pool.query(`INSERT INTO projects(name,visibility,owner_principal_id) VALUES($1,'private',$2) RETURNING id`, [`P2-${tag()}`, BOB.id])).rows[0].id);

  T_BOB_PRIV = String((await pool.query(
    `INSERT INTO tasks(title,description,status,visibility,project_id,creator_principal_id,owner_principal_id,account_owner_principal_id,success_criteria)
     VALUES($1,'Secret task','in-progress','private',$2,$3,$3,$3,'["done"]'::jsonb) RETURNING id`,
    [`BobPriv-${tag()}`, P2, BOB.id],
  )).rows[0].id);

  T_ALICE_IN_P2 = String((await pool.query(
    `INSERT INTO tasks(title,description,status,visibility,project_id,creator_principal_id,owner_principal_id,account_owner_principal_id,shepherd_principal_id,verifier_principal_id,success_criteria)
     VALUES($1,'Alice role task in P2','in-progress','shared',$2,$3,$3,$3,$3,$4,'["done"]'::jsonb) RETURNING id`,
    [`AliceP2-${tag()}`, P2, ALICE_ADMIN.id, BOB.id],
  )).rows[0].id);

  R_ALICE_IN_P2 = String((await pool.query(
    `INSERT INTO reports(title,content,author,author_principal_id,visibility,project_id,origin)
     VALUES($1,'Alice report in P2',$2,$3,'public',$4,'api') RETURNING id`,
    [`AliceRptP2-${tag()}`, ALICE_ADMIN.handle, ALICE_ADMIN.id, P2],
  )).rows[0].id);
});

afterAll(async () => {
  resetReportsProjectAccessOverrides();
  delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
});

describe('F8 Live Border Security Suite (A1-A3, A5-A8, E752)', () => {
  it('A5/A7: enforces root-only installation bind, rejects non-gateway/non-root, and links Alice via two-sided ceremony', async () => {
    // Non-gateway connector refused
    const notGw = await reqJson({ Authorization: `Bearer ${CONN_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: 'u-1',
      venue: { venueKind: 'dm', venueExternalId: 'dm-1', participantCount: 1, isPublic: false }, event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    expect(notGw.status).toBe(403);
    expect(notGw.json.code).toBe('NOT_A_GATEWAY_SERVICE');

    // Non-root operator refused on installation bind
    const suOp = await stepUpService.mint(OPERATOR.id, 'gateway.installation.bind', GW_SVC_ID, 'password');
    const opBind = await reqJson(OPERATOR.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: GW_SVC_ID, platformProvider: 'discord', workspaceId: `guild-${RUN}`, verificationMode: 'gateway_attested', stepUpToken: suOp.token,
    });
    expect(opBind.status).toBe(403);
    expect(['FORBIDDEN', 'ROOT_REQUIRED']).toContain(opBind.json.code);

    // Bearer refused with GW1 human-act guidance
    const bearerBind = await reqJson({ Authorization: `Bearer ${CONN_TOKEN}` }, 'POST', '/gateway/installations', {
      gatewayServiceId: GW_SVC_ID, platformProvider: 'discord', workspaceId: `guild-${RUN}`,
    });
    expect(bearerBind.status).toBe(403);
    expect(bearerBind.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(bearerBind.json.actId).toBe('GW1');
    expect(bearerBind.json.file?.targetType).toBe('gateway.installation_bind');

    // Root session binds installation
    const suRoot = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', GW_SVC_ID, 'password');
    const rBind = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: GW_SVC_ID, platformProvider: 'discord', workspaceId: `guild-${RUN}`, verificationMode: 'gateway_attested', stepUpToken: suRoot.token,
    });
    expect(rBind.status).toBe(201);
    INST_ID = String(rBind.json.installation.id);

    // Gateway can never be appointed Main (409 GATEWAY_CANNOT_BE_MAIN) + DB trigger rejects direct UPDATE
    const suMain = await stepUpService.mint(ROOT.id, 'principal.owner_control', GW_PRINCIPAL_ID, 'password');
    const mainApi = await reqJson(ROOT.headers, 'POST', `/principals/${GW_PRINCIPAL_ID}/owner-control`, {
      enabled: true, reason: 'attempt gateway as main', stepUpToken: suMain.token,
    });
    expect(mainApi.status).toBe(409);
    expect(mainApi.json.code).toBe('GATEWAY_CANNOT_BE_MAIN');
    await expect(pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [GW_PRINCIPAL_ID, ROOT.id])).rejects.toThrow(/gateway/i);

    ALICE_LINK_ID = await linkHumanViaTwoSidedCeremony(ALICE_ADMIN, `ext-alice-${RUN}`, 'dm', `dm-alice-${RUN}`);
    expect(ALICE_LINK_ID).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('A1/A2/A3/A8: DM verify mints 2-link OBO, suppresses admin arm, enforces project_filter_ids across REST flags & subtask status caps', async () => {
    const evtId = `dm-evt-${tag()}`;
    const v1 = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice-${RUN}`,
      venue: { venueKind: 'dm', venueExternalId: `dm-alice-${RUN}`, participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now() },
    });
    expect(v1.status).toBe(200);
    expect(v1.json.verified).toBe(true);
    // F8 v1.1 Q2 B: single pre-use retry within 5m replaces unused token; 3rd replay refuses with 409
    const v2 = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice-${RUN}`,
      venue: { venueKind: 'dm', venueExternalId: `dm-alice-${RUN}`, participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now() },
    });
    expect(v2.status).toBe(200);
    DM_OBO_TOKEN = String(v2.json.obo.token);

    const replay = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice-${RUN}`,
      venue: { venueKind: 'dm', venueExternalId: `dm-alice-${RUN}`, participantCount: 1, isPublic: false },
      event: { eventId: evtId, timestampMs: Date.now() },
    });
    expect(replay.status).toBe(409);

    // A1: Direct admin reads T_BOB_PRIV -> 200; same admin via DM OBO -> 403 GATEWAY_CLEARANCE_REFUSED byte-identical with absent UUID
    const directRead = await reqJson(ALICE_ADMIN.headers, 'GET', `/tasks/${T_BOB_PRIV}`);
    expect(directRead.status).toBe(200);
    const oboForeign = await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', `/tasks/${T_BOB_PRIV}`);
    const oboAbsent = await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/tasks/00000000-0000-4000-8000-000000000099');
    expect(oboForeign.status).toBe(403);
    expect(oboForeign.text).toBe(oboAbsent.text);
    expect(oboForeign.json.error.code).toBe('GATEWAY_CLEARANCE_REFUSED');

    // A1: dry-run & /audit & /grants & /principals refused; /me non-null; notifications { scope: 'own' }
    const dryRun = await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/reports/access-dry-run');
    expect(dryRun.status).toBe(403);
    expect(dryRun.json.error.code).toBe('GATEWAY_CLEARANCE_REFUSED');
    expect((await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/audit')).status).toBe(403);
    const me = await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/principals/me');
    expect(me.status).toBe(200);
    expect(me.json.authority.source).toBe('gateway-obo');
    expect(me.json.scopes).not.toContain('root');
    const eff = await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/principals/me/effective-access?resourceType=task&limit=10');
    expect(eff.status).toBe(200);
    const notif = await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/notifications/actions/owner');
    expect(notif.status).toBe(200);
    expect(notif.json.scope).toBe('own');

    // A2: Multi-party channel default-deny until bound, inherit_to_threads=false blocks threads
    const chDeny = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice-${RUN}`,
      venue: { venueKind: 'channel', venueExternalId: `chan-${RUN}` },
      event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    expect(chDeny.status).toBe(200);
    expect(chDeny.json.obo.scopes).toEqual([]);

    const suOpVenue = await stepUpService.mint(OPERATOR.id, 'gateway.venue.override', INST_ID, 'password');
    const opVenueBind = await reqJson(OPERATOR.headers, 'POST', '/gateway/venues', {
      installationId: INST_ID, venueKind: 'channel', venueExternalId: `chan-op-${RUN}`,
      clearanceScopes: ['tasks:read'], stepUpToken: suOpVenue.token,
    });
    expect(opVenueBind.status).toBe(403);
    expect(opVenueBind.json.code).toBe('FORBIDDEN');

    const suBindV = await stepUpService.mint(ROOT.id, 'gateway.venue.override', INST_ID, 'password');
    const bindV = await reqJson(ROOT.headers, 'POST', '/gateway/venues', {
      installationId: INST_ID, venueKind: 'channel', venueExternalId: `chan-${RUN}`,
      clearanceScopes: ['projects:read', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write'],
      projectFilterIds: [P1], inheritToThreads: false, stepUpToken: suBindV.token,
    });
    expect(bindV.status).toBe(201);
    CHANNEL_VENUE_ID = String(bindV.json.venue.id);

    const threadDeny = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice-${RUN}`,
      venue: { venueKind: 'thread', venueExternalId: `thr-${RUN}`, parentVenueExternalId: `chan-${RUN}` },
      event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    expect(threadDeny.json.obo.scopes).toEqual([]);

    // Raise inheritToThreads=true -> thread inherits clearance
    const suRaiseV = await stepUpService.mint(ROOT.id, 'gateway.venue.override', CHANNEL_VENUE_ID, 'password');
    const raised = await reqJson(ROOT.headers, 'POST', `/gateway/venues/${CHANNEL_VENUE_ID}/clearance`, {
      clearanceScopes: ['projects:read', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write'],
      projectFilterIds: [P1], inheritToThreads: true, stepUpToken: suRaiseV.token,
    });
    expect(raised.status).toBe(200);

    const chVerify = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice-${RUN}`,
      venue: { venueKind: 'thread', venueExternalId: `thr-${RUN}`, parentVenueExternalId: `chan-${RUN}` },
      event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    expect(chVerify.json.obo.scopes).toContain('tasks:write');
    CHAN_OBO_TOKEN = String(chVerify.json.obo.token);

    // A1: projectFilterIds=[P1] refuses T_ALICE_IN_P2 & R_ALICE_IN_P2 across BOTH REPORTS_PROJECT_ACCESS=false and true
    for (const flagVal of [false, true]) {
      setReportsProjectAccessEnabled(flagVal);
      expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'GET', `/tasks/${T_ALICE_IN_P2}`)).status).toBe(403);
      expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'GET', `/reports/${R_ALICE_IN_P2}`)).status).toBe(403);
      const createP2Rpt = await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'POST', '/reports', {
        title: 'cross-proj', content: 'blocked', project_id: P2,
      });
      expect(createP2Rpt.status).toBe(403);
      const listRpts = await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'GET', '/reports');
      expect((listRpts.json.reports ?? []).map((r: any) => r.id)).not.toContain(R_ALICE_IN_P2);
    }
    resetReportsProjectAccessOverrides();

    // A3: Subtask status caps under gateway_obo
    const tInP1 = String((await pool.query(
      `INSERT INTO tasks(title,description,status,visibility,project_id,creator_principal_id,owner_principal_id,account_owner_principal_id,success_criteria)
       VALUES($1,'in P1','in-progress','shared',$2,$3,$3,$3,'["done"]'::jsonb) RETURNING id`,
      [`SubP1-${tag()}`, P1, ALICE_ADMIN.id],
    )).rows[0].id);
    const subId = Number((await pool.query(
      `INSERT INTO subtasks(task_id,index,title,status) VALUES($1,0,'s0','empty') RETURNING id`,
      [tInP1],
    )).rows[0].id);

    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'PATCH', `/tasks/${tInP1}/subtasks/by-id/${subId}/status`, { status: 'in-progress' })).status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'PATCH', `/tasks/${tInP1}/subtasks/by-id/${subId}/status`, { status: 'review' })).status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'PATCH', `/tasks/${tInP1}/subtasks/by-id/${subId}/status`, { status: 'completed' })).status).toBe(403);
    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'PATCH', `/tasks/${tInP1}/subtasks/by-id/${subId}/status`, { status: 'skipped' })).status).toBe(403);
    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'PATCH', `/tasks/${tInP1}/subtasks/by-id/${subId}/status`, { status: 'completed', completionMode: 'owner' })).status).toBe(403);
    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'PATCH', `/tasks/${tInP1}/subtasks/by-id/${subId}/status`, { status: 'stuck', blockedReason: 'waiting' })).status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'PATCH', `/tasks/${tInP1}/subtasks/by-id/${subId}/status`, { status: 'in-progress' })).status).toBe(403);

    // A8: RFC 8693 token exchange narrows scope
    const ex = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/oauth/token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: CHAN_OBO_TOKEN,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      scope: 'tasks:read',
      ttl_seconds: 60,
    });
    expect(ex.status).toBe(200);
    expect(ex.json.access_token).toMatch(/^rhob_/);
    expect(ex.json.scope).toBe('tasks:read');
    expect((await reqJson({ Authorization: `Bearer ${ex.json.access_token}` }, 'GET', `/tasks/${tInP1}`)).status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${ex.json.access_token}` }, 'POST', `/tasks/${tInP1}/stream`, { body: 'no write' })).status).toBe(403);
  });

  it('A5/E752/A6/A8: proves Change Request apply parity, narrow-cannot-widen, 5 cascade revocations & kill switch', async () => {
    // Admin narrow cannot widen; valid narrow bumps clearanceEpoch & invalidates prior CHAN_OBO_TOKEN (cascade 2)
    const suNarFail = await stepUpService.mint(OPERATOR.id, 'gateway.venue.bind', CHANNEL_VENUE_ID, 'password');
    const widenFail = await reqJson(OPERATOR.headers, 'POST', `/gateway/venues/${CHANNEL_VENUE_ID}/narrow`, {
      clearanceScopes: ['projects:read', 'tasks:read', 'knowledge-contents:read'],
      projectFilterIds: [P1], inheritToThreads: true, stepUpToken: suNarFail.token,
    });
    expect(widenFail.status).toBe(403);
    expect(widenFail.json.code).toBe('VENUE_RAISE_REQUIRES_ROOT_OVERRIDE');

    const suNar = await stepUpService.mint(OPERATOR.id, 'gateway.venue.bind', CHANNEL_VENUE_ID, 'password');
    const narrowed = await reqJson(OPERATOR.headers, 'POST', `/gateway/venues/${CHANNEL_VENUE_ID}/narrow`, {
      clearanceScopes: ['projects:read', 'tasks:read'], projectFilterIds: [P1], inheritToThreads: true, stepUpToken: suNar.token,
    });
    expect(narrowed.status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${CHAN_OBO_TOKEN}` }, 'GET', '/projects')).status).toBe(401);

    // E752 Change Request gateway.venue_bind narrow -> approve -> apply via Root/Operator session
    const cr = await reqJson({ Authorization: `Bearer ${CONN_TOKEN}` }, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'gateway.venue_bind', targetId: CHANNEL_VENUE_ID,
      change: { operation: 'narrow', venueBindingId: CHANNEL_VENUE_ID, clearanceScopes: ['tasks:read'], projectFilterIds: [P1], inheritToThreads: false, reason: 'CR narrow test' },
      reason: 'E752 narrow parity check',
    });
    expect([200, 201, 202]).toContain(cr.status);
    const crId = String(cr.json.approval.id);
    const suDec = await stepUpService.mint(OPERATOR.id, 'approval.decide', crId, 'password');
    const dec = await reqJson(OPERATOR.headers, 'POST', `/approvals/${crId}/approve`, { stepUpToken: suDec.token });
    expect(dec.status).toBe(200);
    const afterCr = await pool.query('SELECT clearance_scopes, inherit_to_threads FROM gateway_venue_bindings WHERE id = $1', [CHANNEL_VENUE_ID]);
    expect(afterCr.rows[0].clearance_scopes).toEqual(['tasks:read']);
    expect(afterCr.rows[0].inherit_to_threads).toBe(false);

    // A6 cascade revocations:
    // 1) Self unlink revokes DM_OBO_TOKEN
    expect((await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/projects')).status).toBe(200);
    const suUnlink = await stepUpService.mint(ALICE_ADMIN.id, 'gateway.identity.unlink', ALICE_LINK_ID, 'password');
    const unlinked = await reqJson({ ...ALICE_ADMIN.headers, 'X-RelayHall-Step-Up': suUnlink.token }, 'DELETE', `/identity-links/platform/me/${ALICE_LINK_ID}`, { reason: 'bye', stepUpToken: suUnlink.token });
    expect(unlinked.status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${DM_OBO_TOKEN}` }, 'GET', '/projects')).status).toBe(401);

    // Re-link Alice & test installation revoke cascade (cascade 1) + retire cascade (cascade 5)
    const link2 = await linkHumanViaTwoSidedCeremony(ALICE_ADMIN, `ext-alice2-${RUN}`, 'dm', `dm-alice2-${RUN}`);
    const v2 = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice2-${RUN}`,
      venue: { venueKind: 'dm', venueExternalId: `dm-alice2-${RUN}`, participantCount: 1, isPublic: false }, event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    const obo2 = String(v2.json.obo.token);
    expect((await reqJson({ Authorization: `Bearer ${obo2}` }, 'GET', '/projects')).status).toBe(200);

    const suRevInst = await stepUpService.mint(ROOT.id, 'gateway.installation.revoke', INST_ID, 'password');
    expect((await reqJson({ ...ROOT.headers, 'X-RelayHall-Step-Up': suRevInst.token }, 'DELETE', `/gateway/installations/${INST_ID}`, { reason: 'decommission', stepUpToken: suRevInst.token })).status).toBe(200);
    expect((await reqJson({ Authorization: `Bearer ${obo2}` }, 'GET', '/projects')).status).toBe(401);
    void link2;

    // Cascade 3 + M-F8-7: unrevoked obo_token never keeps gw_p alive after its source api_key is revoked
    const v3 = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: `guild-${RUN}`, externalUserId: `ext-alice2-${RUN}`,
      venue: { venueKind: 'dm', venueExternalId: `dm-alice3-${RUN}`, participantCount: 1, isPublic: false }, event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    // INST_ID is revoked so bind fresh installation for Cascade 3 test
    void v3;
    const suInst3 = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', GW_SVC_ID, 'password');
    const rBind3 = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: GW_SVC_ID, platformProvider: 'slack', workspaceId: `ws3-${RUN}`, verificationMode: 'gateway_attested', stepUpToken: suInst3.token,
    });
    expect(rBind3.status).toBe(201);
    const link3Id = String((await pool.query(
      `INSERT INTO identity_links(account_principal_id,link_kind,state,platform_provider,workspace_id,external_user_id,promoted_at,last_seen_at,established_by)
       VALUES($1,'platform','proven','slack',$2,$3,NOW(),NOW(),$1) RETURNING id`,
      [ALICE_ADMIN.id, `ws3-${RUN}`, `u3-${RUN}`],
    )).rows[0].id);
    expect(link3Id).toMatch(/^[0-9a-f-]{36}$/);
    const v3b = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/verify', {
      platformProvider: 'slack', workspaceId: `ws3-${RUN}`, externalUserId: `u3-${RUN}`,
      venue: { venueKind: 'dm', venueExternalId: `dm3-${RUN}`, participantCount: 1, isPublic: false }, event: { eventId: `e-${tag()}`, timestampMs: Date.now() },
    });
    expect(v3b.status).toBe(200);
    const obo3 = String(v3b.json.obo.token);
    expect((await reqJson({ Authorization: `Bearer ${obo3}` }, 'GET', '/projects')).status).toBe(200);
    await pool.query('UPDATE principal_credentials SET revoked_at = NOW() WHERE id = $1', [GW_CRED_ID]);
    principalService.invalidatePrincipals([GW_PRINCIPAL_ID]);
    const chainAfterCredRevoke = await delegationService.resolveChain(GW_PRINCIPAL_ID);
    expect(chainAfterCredRevoke.links[0].liveCredentialCount).toBe(0);
    expect((await reqJson({ Authorization: `Bearer ${obo3}` }, 'GET', '/projects')).status).toBe(401);

    // B2: Omitting projectFilterIds / inheritToThreads on POST /venues/:id/clearance & gateway.venue_override CR preserves existing restrictions
    const suB2Inst = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', GW_SVC_ID, 'password');
    const b2Inst = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: GW_SVC_ID, platformProvider: 'discord', workspaceId: `b2-${RUN}`, verificationMode: 'gateway_attested', stepUpToken: suB2Inst.token,
    });
    expect(b2Inst.status).toBe(201);
    const b2InstId = String(b2Inst.json.installation.id);
    const suB2Bind = await stepUpService.mint(ROOT.id, 'gateway.venue.override', b2InstId, 'password');
    const b2Bind = await reqJson(ROOT.headers, 'POST', '/gateway/venues', {
      installationId: b2InstId, venueKind: 'channel', venueExternalId: `b2-chan-${RUN}`,
      clearanceScopes: ['tasks:read'], projectFilterIds: [P1], inheritToThreads: true, stepUpToken: suB2Bind.token,
    });
    expect(b2Bind.status).toBe(201);
    const b2VenueId = String(b2Bind.json.venue.id);

    const suB2Raise = await stepUpService.mint(ROOT.id, 'gateway.venue.override', b2VenueId, 'password');
    const b2Raise = await reqJson(ROOT.headers, 'POST', `/gateway/venues/${b2VenueId}/clearance`, {
      clearanceScopes: ['tasks:read', 'tasks:write'], stepUpToken: suB2Raise.token,
    });
    expect(b2Raise.status).toBe(200);
    expect(b2Raise.json.venue.projectFilterIds).toEqual([P1]);
    expect(b2Raise.json.venue.inheritToThreads).toBe(true);

    const b2Cr = await reqJson({ Authorization: `Bearer ${CONN_TOKEN}` }, 'POST', '/delegation/access-requests', {
      kind: 'change', targetType: 'gateway.venue_override', targetId: b2VenueId,
      change: { operation: 'override', venueBindingId: b2VenueId, clearanceScopes: ['tasks:read', 'reports:read'] },
      reason: 'B2 omitted projectFilterIds CR parity',
    });
    expect([200, 201, 202]).toContain(b2Cr.status);
    const b2CrId = String(b2Cr.json.approval.id);
    const suB2Dec = await stepUpService.mint(ROOT.id, 'approval.decide', b2CrId, 'password');
    expect((await reqJson(ROOT.headers, 'POST', `/approvals/${b2CrId}/approve`, { stepUpToken: suB2Dec.token })).status).toBe(200);
    const b2After = await pool.query('SELECT clearance_scopes, project_filter_ids, inherit_to_threads FROM gateway_venue_bindings WHERE id = $1', [b2VenueId]);
    expect(b2After.rows[0].project_filter_ids).toEqual([P1]);
    expect(b2After.rows[0].inherit_to_threads).toBe(true);

    // B3: Reject inline signingSecret on installation bind; redact any stored secret keys on GET /gateway/installations
    const suB3Bad = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', GW_SVC_ID, 'password');
    const b3Inline = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: GW_SVC_ID, platformProvider: 'slack', workspaceId: `b3-bad-${RUN}`,
      verificationMode: 'slack_hmac_sha256', verifyConfigJson: { signingSecret: 'inline_secret_refused' }, stepUpToken: suB3Bad.token,
    });
    expect(b3Inline.status).toBe(422);
    expect(b3Inline.json.code).toBe('INVALID_VERIFY_CONFIG');

    process.env.TEST_F8_LIVE_SLACK_SECRET = ['live', 'slack', 'hmac', 'env', RUN].join('_');
    try {
      const suB3Good = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', GW_SVC_ID, 'password');
      const b3Good = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
        gatewayServiceId: GW_SVC_ID, platformProvider: 'slack', workspaceId: `b3-good-${RUN}`,
        verificationMode: 'slack_hmac_sha256', verifyConfigJson: { signingSecretEnv: 'TEST_F8_LIVE_SLACK_SECRET' }, stepUpToken: suB3Good.token,
      });
      expect(b3Good.status).toBe(201);
      const b3GoodId = String(b3Good.json.installation.id);
      await pool.query(
        `UPDATE gateway_installations SET verify_config_json = verify_config_json || '{"signingSecret":"legacy_secret_value"}'::jsonb WHERE id = $1`,
        [b3GoodId],
      );
      const opList = await reqJson(OPERATOR.headers, 'GET', '/gateway/installations');
      expect(opList.status).toBe(200);
      expect(opList.text).not.toContain('legacy_secret_value');
      const rec = (opList.json.installations ?? []).find((x: any) => x.id === b3GoodId);
      expect(rec.verifyConfigJson).toEqual({ signingSecretEnv: 'TEST_F8_LIVE_SLACK_SECRET', signingSecret: '[REDACTED]' });

      // B1: Live MCP tools/call parity for relayhall_gateway_verify_identity (platformProvider + event.signature/signatureTimestamp) & confirm_link
      const gwMcpCred = await principalService.issueCredential(
        { principalId: GW_PRINCIPAL_ID, scopes: ['services:invoke', 'projects:read', 'tasks:read'], transport: 'any' },
        { principalId: ROOT.id, handle: ROOT.handle, authMethod: 'session' },
      );
      const mcpToken = gwMcpCred.fullKey;
      const sigTs = String(Math.floor(Date.now() / 1000));
      const mcpEvtId = `mcp-evt-${tag()}`;
      const rawBody = JSON.stringify({
        team_id: `b3-good-${RUN}`,
        event_id: mcpEvtId,
        event: {
          user: `mcp-u-${RUN}`,
          channel: `mcp-dm-${RUN}`,
          channel_type: 'im',
        },
      });
      const slackSig = 'v0=' + crypto.createHmac('sha256', process.env.TEST_F8_LIVE_SLACK_SECRET!).update(`v0:${sigTs}:${rawBody}`, 'utf8').digest('hex');

      const mcpToolsList = await reqJson(
        { Authorization: `Bearer ${mcpToken}`, Accept: 'application/json, text/event-stream' },
        'POST',
        MCP_ROUTE_PATH,
        { jsonrpc: '2.0', id: 100, method: 'tools/list', params: {} },
      );
      expect(mcpToolsList.status).toBe(200);
      const listedTools: any[] = mcpToolsList.json?.result?.tools ?? [];
      const verifyDef = listedTools.find((t) => t.name === 'relayhall_gateway_verify_identity');
      const confirmDef = listedTools.find((t) => t.name === 'relayhall_gateway_confirm_link');
      expect(verifyDef?.inputSchema?.required).toContain('platformProvider');
      expect(verifyDef?.inputSchema?.required).not.toContain('provider');
      expect(verifyDef?.inputSchema?.properties?.event?.properties?.signature).toBeDefined();
      expect(verifyDef?.inputSchema?.properties?.event?.properties?.signatureTimestamp).toBeDefined();
      expect(confirmDef?.inputSchema?.required).toContain('platformProvider');
      expect(confirmDef?.inputSchema?.required).not.toContain('provider');

      const mcpBoot = await reqJson(
        { Authorization: `Bearer ${mcpToken}`, Accept: 'application/json, text/event-stream' },
        'POST',
        MCP_ROUTE_PATH,
        { jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'relayhall_brief_compile', arguments: { session: true } } },
      );
      expect(mcpBoot.status).toBe(200);
      expect(mcpBoot.json?.result?.isError).not.toBe(true);

      const mcpVerify = await reqJson(
        { Authorization: `Bearer ${mcpToken}`, Accept: 'application/json, text/event-stream' },
        'POST',
        MCP_ROUTE_PATH,
        {
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: {
            name: 'relayhall_gateway_verify_identity',
            arguments: {
              platformProvider: 'slack',
              workspaceId: `b3-good-${RUN}`,
              externalUserId: `mcp-u-${RUN}`,
              venue: { venueKind: 'dm', venueExternalId: `mcp-dm-${RUN}`, participantCount: 1, isPublic: false },
              event: { eventId: mcpEvtId, timestampMs: Date.now(), rawBody, signature: slackSig, signatureTimestamp: sigTs },
            },
          },
        },
      );
      expect(mcpVerify.status).toBe(200);
      expect(mcpVerify.json?.result?.isError).not.toBe(true);
      const verifyPayload = JSON.parse(String(mcpVerify.json.result.content[0].text));
      expect(verifyPayload.state).toBe('UNLINKED');
      const mcpChId = String(verifyPayload.challengeId);
      const mcpUrlSecret = String(verifyPayload.verificationUrl).split('#t=')[1];
      expect((await reqJson(ALICE_ADMIN.headers, 'POST', `/gateway/verifications/${mcpChId}/inspect`, { urlSecret: mcpUrlSecret })).status).toBe(200);
      const suMcpApp = await stepUpService.mint(ALICE_ADMIN.id, 'gateway.identity.link', mcpChId, 'password');
      const mcpApp = await reqJson({ ...ALICE_ADMIN.headers, 'X-RelayHall-Step-Up': suMcpApp.token, Origin: APP_ORIGIN }, 'POST', `/gateway/verifications/${mcpChId}/approve-browser`, {
        urlSecret: mcpUrlSecret, stepUpToken: suMcpApp.token,
      });
      expect(mcpApp.status).toBe(200);
      const mcpConfirm = await reqJson(
        { Authorization: `Bearer ${mcpToken}`, Accept: 'application/json, text/event-stream' },
        'POST',
        MCP_ROUTE_PATH,
        {
          jsonrpc: '2.0', id: 2, method: 'tools/call',
          params: {
            name: 'relayhall_gateway_confirm_link',
            arguments: {
              challengeId: mcpChId,
              confirmCode: String(mcpApp.json.confirmCode),
              platformProvider: 'slack',
              workspaceId: `b3-good-${RUN}`,
              externalUserId: `mcp-u-${RUN}`,
            },
          },
        },
      );
      expect(mcpConfirm.status).toBe(200);
      expect(mcpConfirm.json.result.isError).not.toBe(true);
      const confirmPayload = JSON.parse(String(mcpConfirm.json.result.content[0].text));
      expect(confirmPayload.confirmed).toBe(true);
    } finally {
      delete process.env.TEST_F8_LIVE_SLACK_SECRET;
    }

    // Retire gateway service -> 200 and rejects subsequent control calls
    const ret = await reqJson({ ...ROOT.headers, 'If-Match': GW_REV }, 'POST', `/services/${GW_SVC_ID}/retire`, {});
    expect(ret.status).toBe(200);
    const postRet = await reqJson({ Authorization: `Bearer ${GW_TOKEN}` }, 'POST', '/gateway/access-check', { oboToken: obo2 });
    expect([401, 403]).toContain(postRet.status);

    // A8 Kill switch RELAYHALL_GATEWAY_BORDER_ENABLED=false or unset -> 503
    process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'false';
    const killed = await reqJson(ROOT.headers, 'GET', '/gateway/installations');
    expect(killed.status).toBe(503);
    expect(killed.json.code).toBe('GATEWAY_BORDER_DISABLED');
    delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
    const unsetKilled = await reqJson(ROOT.headers, 'GET', '/gateway/installations');
    expect(unsetKilled.status).toBe(503);
    expect(unsetKilled.json.code).toBe('GATEWAY_BORDER_DISABLED');
    process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'true';
  });

  it('passes live accessSurfaceService.auditCatalogue() with zero findings (E743/E944 boot census)', async () => {
    expect(await accessSurfaceService.auditCatalogue()).toEqual([]);
  });
});

/** A second gateway Service, registered and published through the real routes, its credential holding
 * tasks:read beside services:invoke — the shape the review used for its /events/ws proof. */
async function freshGateway(owner: Caller, label: string): Promise<string> {
  const reg = await reqJson(owner.headers, 'POST', '/services', {
    slug: `${label}-${tag()}`, name: `R2 ${label}`, kind: 'gateway',
    issueCredential: { scopes: ['services:invoke', 'projects:read', 'tasks:read', 'reports:read'], transport: 'any', label },
  });
  expect(reg.status).toBe(201);
  const id = String(reg.json.service.id);
  const desc = await reqJson({ ...owner.headers, 'If-Match': reg.json.service.revision }, 'PUT', `/services/${id}/descriptor`, {
    descriptor: { options: [], telemetry: { tier: 'presence', products: ['discord'] } },
  });
  expect([200, 201]).toContain(desc.status);
  const pub = await reqJson({ ...owner.headers, 'If-Match': desc.json.service.revision }, 'PATCH', `/services/${id}`, { status: 'published' });
  expect(pub.status).toBe(200);
  return String(reg.json.onboarding.credential.secretOnce);
}

/** The HTTP status the /events/ws upgrade answers (101 = the socket opened). */
function eventsSocketStatus(token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}/events/ws`, { headers: { Authorization: `Bearer ${token}` } });
    ws.on('open', () => { ws.terminate(); resolve(101); });
    ws.on('unexpected-response', (_req: unknown, res: http.IncomingMessage) => { resolve(res.statusCode ?? 0); ws.terminate(); });
    ws.on('error', (err: Error) => reject(err));
  });
}

describe('R2 B1: a gateway rh_ key reaches no door but the gateway control endpoints (design §2.0 A.1)', () => {
  let notifications: any;
  let otlpServer: http.Server;
  let otlpOrigin: string;
  let GW_ADMIN_OWNED: string;
  const REFUSAL = 'GATEWAY_OBO_CREDENTIAL_REQUIRED';

  beforeAll(async () => {
    notifications = new ConnectorNotificationService(server, 50, null);
    const otlpApp = buildOtlpGrpcApp();
    await new Promise<void>((r) => { otlpServer = otlpApp.listen(0, '127.0.0.1', r); });
    otlpOrigin = `http://127.0.0.1:${(otlpServer.address() as any).port}`;
    GW_ADMIN_OWNED = await freshGateway(ALICE_ADMIN, 'gwr2');
  });

  afterAll(async () => {
    notifications?.shutdown();
    if (otlpServer) await new Promise<void>((r) => otlpServer.close(() => r()));
  });

  it('REST control: GET /events refuses the gateway key 403 GATEWAY_OBO_CREDENTIAL_REQUIRED and admits a plain connector', async () => {
    const gw = await reqJson({ Authorization: `Bearer ${GW_ADMIN_OWNED}` }, 'GET', '/events');
    expect(gw.status).toBe(403);
    expect(gw.json.code).toBe(REFUSAL);
    expect((await reqJson({ Authorization: `Bearer ${CONN_TOKEN}` }, 'GET', '/events')).status).toBe(200);
  });

  it('/events/ws refuses an admin-owned gateway key at the upgrade (403), while a plain connector with the same scopes opens', async () => {
    expect(await eventsSocketStatus(CONN_TOKEN)).toBe(101);
    expect(await eventsSocketStatus(GW_ADMIN_OWNED)).toBe(403);
  });

  it('the CLI hand-off requester door refuses the gateway key with the REST body; a non-requester connector reaches its own refusal', async () => {
    resetCliHandoffThrottles();
    const gw = await reqJson({ Authorization: `Bearer ${GW_ADMIN_OWNED}` }, 'POST', CLI_HANDOFFS_MOUNT, {});
    expect(gw.status).toBe(403);
    expect(gw.json.code).toBe(REFUSAL);
    const conn = await reqJson({ Authorization: `Bearer ${CONN_TOKEN}` }, 'POST', CLI_HANDOFFS_MOUNT, {});
    expect(conn.json?.code).not.toBe(REFUSAL);
    expect(conn.status).not.toBe(401);
  });

  it('the OTLP/gRPC ingress app refuses the gateway key with the REST body; a plain connector passes authentication', async () => {
    const post = async (token: string) => {
      const res = await fetch(`${otlpOrigin}/telemetry/otlp/v1/metrics`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
      });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, json };
    };
    const gw = await post(GW_ADMIN_OWNED);
    expect(gw.status).toBe(403);
    expect(gw.json?.code).toBe(REFUSAL);
    const conn = await post(CONN_TOKEN);
    expect(conn.json?.code).not.toBe(REFUSAL);
    expect(conn.status).not.toBe(401);
  });

  it('concealment: the refusal is byte-identical for an existing and a non-existent object behind a non-control door', async () => {
    const real = await reqJson({ Authorization: `Bearer ${GW_ADMIN_OWNED}` }, 'GET', `/tasks/${T_BOB_PRIV}`);
    const ghost = await reqJson({ Authorization: `Bearer ${GW_ADMIN_OWNED}` }, 'GET', `/tasks/${crypto.randomUUID()}`);
    expect(real.status).toBe(403);
    expect(real.text).toBe(ghost.text);
    expect(real.json.code).toBe(REFUSAL);
  });
});

/**
 * Card 86508d90 pre-bind gaps (W129, E978 item 5): the four identity and attribution gaps that must be
 * closed before any production gateway is bound. Each test was red on the beta.166 source.
 *   1. confirm_link confirms exactly the named challenge;
 *   2. token acceptance refuses a token whose subject is not the linked Account;
 *   3. mint and confirm audit rows name the gateway as actor (the subject goes in metadata);
 *   4. the source credential caps the token live: `root` passes nothing, and the owning Account's
 *      authority bounds the gateway (own and parent), inside the work-plane ceiling.
 */
describe('W129 pre-bind: challenge binding, subject cross-check, gateway attribution, source cap', () => {
  const WS = `pb-${RUN}`;
  const GW: { svcId: string; principalId: string; token: string; credId: string; owner: Caller } = {} as any;
  let ALICE_EXT: string;
  let ALICE_LINK: string;
  const gwAuth = () => ({ Authorization: `Bearer ${GW.token}` });
  const confirmBody = (challengeId: string | undefined, confirmCode: string, externalUserId: string) => ({
    ...(challengeId === undefined ? {} : { challengeId }), confirmCode, platformProvider: 'discord', workspaceId: WS, externalUserId,
  });

  async function openApprovedChallenge(user: Caller, ext: string): Promise<{ chId: string; confirmCode: string }> {
    const v = await reqJson(gwAuth(), 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: WS, externalUserId: ext,
      venue: { venueKind: 'dm', venueExternalId: `dm-${ext}`, participantCount: 1, isPublic: false },
      event: { eventId: `evt-${tag()}`, timestampMs: Date.now() },
    });
    expect(v.status).toBe(200);
    expect(v.json.state).toBe('UNLINKED');
    const chId = String(v.json.challengeId);
    const urlSecret = String(v.json.verificationUrl).split('#t=')[1];
    const su = await stepUpService.mint(user.id, 'gateway.identity.link', chId, 'password');
    const app = await reqJson({ ...user.headers, Origin: APP_ORIGIN }, 'POST', `/gateway/verifications/${chId}/approve-browser`, { urlSecret, stepUpToken: su.token });
    expect(app.status).toBe(200);
    return { chId, confirmCode: String(app.json.confirmCode) };
  }

  async function mintDmObo(ext: string): Promise<{ token: string; credentialId: string; scopes: string[] }> {
    const v = await reqJson(gwAuth(), 'POST', '/gateway/verify', {
      platformProvider: 'discord', workspaceId: WS, externalUserId: ext,
      venue: { venueKind: 'dm', venueExternalId: `dm-${ext}`, participantCount: 1, isPublic: false },
      event: { eventId: `evt-${tag()}`, timestampMs: Date.now() },
    });
    expect(v.status).toBe(200);
    expect(v.json.verified).toBe(true);
    return { token: String(v.json.obo.token), credentialId: String(v.json.obo.credentialId), scopes: v.json.obo.scopes };
  }

  const accessCheck = (oboToken: string) => reqJson(gwAuth(), 'POST', '/gateway/access-check', { oboToken });

  beforeAll(async () => {
    GW.owner = await human('admin', 'gwowner');
    const reg = await reqJson(GW.owner.headers, 'POST', '/services', {
      slug: `gwpb-${tag()}`, name: 'W129 pre-bind gateway', kind: 'gateway',
      issueCredential: { scopes: ['services:invoke', 'projects:read', 'tasks:read', 'tasks:write', 'reports:read'], transport: 'any', label: 'pb' },
    });
    expect(reg.status).toBe(201);
    GW.svcId = String(reg.json.service.id);
    GW.principalId = String((await pool.query('SELECT principal_id FROM services WHERE id = $1', [GW.svcId])).rows[0].principal_id);
    GW.token = String(reg.json.onboarding.credential.secretOnce);
    GW.credId = String(reg.json.onboarding.credential.credentialId);
    const desc = await reqJson({ ...GW.owner.headers, 'If-Match': reg.json.service.revision }, 'PUT', `/services/${GW.svcId}/descriptor`, {
      descriptor: { options: [], telemetry: { tier: 'presence', products: ['discord'] } },
    });
    expect([200, 201]).toContain(desc.status);
    const pub = await reqJson({ ...GW.owner.headers, 'If-Match': desc.json.service.revision }, 'PATCH', `/services/${GW.svcId}`, { status: 'published' });
    expect(pub.status).toBe(200);
    const su = await stepUpService.mint(ROOT.id, 'gateway.installation.bind', GW.svcId, 'password');
    const bind = await reqJson(ROOT.headers, 'POST', '/gateway/installations', {
      gatewayServiceId: GW.svcId, platformProvider: 'discord', workspaceId: WS, verificationMode: 'gateway_attested', stepUpToken: su.token,
    });
    expect(bind.status).toBe(201);
    // The link gaps 2-4 use, made by a plain one-challenge ceremony so those tests stand on their own.
    ALICE_EXT = `pb-alice-${RUN}`;
    const c = await openApprovedChallenge(ALICE_ADMIN, ALICE_EXT);
    const ok = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody(c.chId, c.confirmCode, ALICE_EXT));
    expect(ok.status).toBe(200);
    ALICE_LINK = String(ok.json.identityLinkId);
  });

  it('gap 1: confirm_link confirms exactly the named challenge and refuses a missing, unknown, foreign, mismatched or expired one', async () => {
    const ext = `pb-alice1-${RUN}`;
    const a = await openApprovedChallenge(ALICE_ADMIN, ext);

    // A newer browser-approved challenge for the SAME chat user, approved by another Account. The old
    // code took "the newest pending challenge" and so compared Alice's code against Bob's.
    const decoyCode = generateCrockfordConfirmCode();
    const inst = String((await pool.query('SELECT installation_id FROM gateway_verification_challenges WHERE id = $1', [a.chId])).rows[0].installation_id);
    const decoyId = String((await pool.query(
      `INSERT INTO gateway_verification_challenges (
         gateway_service_id, installation_id, platform_provider, workspace_id, external_user_id,
         venue_kind, venue_external_id, url_secret_sha256, state, account_principal_id, confirm_code_sha256,
         browser_approved_at, expires_at, created_at)
       VALUES ($1,$2,'discord',$3,$4,'dm',$5,$6,'pending_chat_confirm',$7,$8,NOW(),NOW() + interval '10 minutes',NOW() + interval '1 minute')
       RETURNING id`,
      [GW.svcId, inst, WS, ext, `dm-${ext}`, sha256Hex(generateUrlSecret()), BOB.id, sha256Hex(decoyCode)],
    )).rows[0].id);

    const attempts = async (id: string) => Number((await pool.query('SELECT confirm_attempts FROM gateway_verification_challenges WHERE id = $1', [id])).rows[0].confirm_attempts);

    const missing = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody(undefined, a.confirmCode, ext));
    expect({ status: missing.status, code: missing.json?.code }).toEqual({ status: 422, code: 'INVALID_CONFIRM_INPUT' });
    const malformed = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody('not-a-uuid', a.confirmCode, ext));
    expect({ status: malformed.status, code: malformed.json?.code }).toEqual({ status: 422, code: 'INVALID_CONFIRM_INPUT' });

    const unknown = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody(crypto.randomUUID(), a.confirmCode, ext));
    expect({ status: unknown.status, code: unknown.json?.code }).toEqual({ status: 404, code: 'GATEWAY_CHALLENGE_NOT_FOUND' });

    // Another gateway's challenge reads as not found (no cross-gateway oracle).
    const foreign = (await pool.query('SELECT id FROM gateway_verification_challenges WHERE gateway_service_id = $1 LIMIT 1', [GW_SVC_ID])).rows[0];
    expect(foreign).toBeDefined();
    const foreignRes = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody(String(foreign.id), a.confirmCode, ext));
    expect({ status: foreignRes.status, code: foreignRes.json?.code }).toEqual({ status: 404, code: 'GATEWAY_CHALLENGE_NOT_FOUND' });

    // The named challenge belongs to a different chat user than the body names.
    const mismatched = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody(a.chId, a.confirmCode, `someone-else-${RUN}`));
    expect({ status: mismatched.status, code: mismatched.json?.code }).toEqual({ status: 409, code: 'GATEWAY_CHALLENGE_MISMATCH' });
    // A refusal of the binding never spends a code attempt on the named challenge.
    expect(await attempts(a.chId)).toBe(0);

    const ok = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody(a.chId, a.confirmCode, ext));
    expect({ status: ok.status, confirmed: ok.json?.confirmed, account: ok.json?.accountPrincipalId })
      .toEqual({ status: 200, confirmed: true, account: ALICE_ADMIN.id });
    const link = String(ok.json.identityLinkId);
    const rows = await pool.query('SELECT id, state, resulting_identity_link_id FROM gateway_verification_challenges WHERE id = ANY($1::uuid[])', [[a.chId, decoyId]]);
    const byId = Object.fromEntries(rows.rows.map((r: any) => [String(r.id), r]));
    expect(byId[a.chId].state).toBe('confirmed');
    expect(String(byId[a.chId].resulting_identity_link_id)).toBe(link);
    expect(byId[decoyId].state).toBe('pending_chat_confirm');
    expect(byId[decoyId].resulting_identity_link_id).toBeNull();
    expect(await attempts(decoyId)).toBe(0);

    // Expired: the named challenge is past its expiry -> 410, and nothing is linked.
    const bobExt = `pb-bob-${RUN}`;
    const b = await openApprovedChallenge(BOB, bobExt);
    await pool.query("UPDATE gateway_verification_challenges SET expires_at = NOW() - interval '1 second' WHERE id = $1", [b.chId]);
    const expired = await reqJson(gwAuth(), 'POST', '/gateway/verifications/confirm', confirmBody(b.chId, b.confirmCode, bobExt));
    expect({ status: expired.status, code: expired.json?.code }).toEqual({ status: 410, code: 'GATEWAY_CHALLENGE_EXPIRED' });
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM identity_links WHERE link_kind = 'platform' AND workspace_id = $1 AND external_user_id = $2",
      [WS, bobExt],
    )).rows[0].n).toBe(0);
  });

  it('gap 3: the mint and confirm audit rows name the gateway principal as actor, with the subject in metadata', async () => {
    const confirmed = (await pool.query(
      "SELECT actor_principal_id, credential_id, auth_method, metadata FROM audit_events WHERE action = 'gateway.identity_link.confirmed' AND resource_id = $1",
      [ALICE_LINK],
    )).rows;
    expect(confirmed).toHaveLength(1);
    expect(String(confirmed[0].actor_principal_id)).toBe(GW.principalId);
    expect(String(confirmed[0].credential_id)).toBe(GW.credId);
    expect(confirmed[0].auth_method).toBe('principal_api_key');
    expect(confirmed[0].metadata.subjectAccountId).toBe(ALICE_ADMIN.id);
    expect(confirmed[0].metadata.gatewayServiceId).toBe(GW.svcId);

    const obo = await mintDmObo(ALICE_EXT);
    const ex = await reqJson(gwAuth(), 'POST', '/oauth/token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: obo.token,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      scope: 'tasks:read',
      ttl_seconds: 60,
    });
    expect(ex.status).toBe(200);
    const exchangedCredId = String((await pool.query(
      "SELECT id FROM principal_credentials WHERE credential_type = 'obo_token' AND secret_hash = $1", [sha256Hex(String(ex.json.access_token))],
    )).rows[0].id);
    for (const credentialId of [obo.credentialId, exchangedCredId]) {
      const minted = (await pool.query(
        "SELECT actor_principal_id, actor_handle, credential_id, metadata FROM audit_events WHERE action = 'gateway.obo.mint' AND resource_id = $1",
        [credentialId],
      )).rows;
      expect(minted).toHaveLength(1);
      expect(String(minted[0].actor_principal_id)).toBe(GW.principalId);
      expect(String(minted[0].credential_id)).toBe(GW.credId);
      expect(minted[0].actor_handle).not.toBe(ALICE_ADMIN.handle);
      expect(minted[0].metadata.subjectAccountId).toBe(ALICE_ADMIN.id);
      expect(minted[0].metadata.subjectHandle).toBe(ALICE_ADMIN.handle);
    }
  });

  it('gap 2: token acceptance refuses a token whose subject is not the linked Account', async () => {
    const obo = await mintDmObo(ALICE_EXT);
    const before = await accessCheck(obo.token);
    expect(before.status).toBe(200);
    expect(before.json.subject.accountPrincipalId).toBe(ALICE_ADMIN.id);

    // Re-point the token row at another live human with the same clearance epoch: the link still
    // belongs to Alice, so the token must die rather than act as Bob.
    await pool.query('UPDATE principals SET clearance_epoch = (SELECT clearance_epoch FROM principals WHERE id = $2) WHERE id = $1', [BOB.id, ALICE_ADMIN.id]);
    await pool.query('UPDATE gateway_obo_credentials SET subject_account_id = $2 WHERE credential_id = $1', [obo.credentialId, BOB.id]);
    const after = await reqJson({ Authorization: `Bearer ${obo.token}` }, 'GET', '/principals/me');
    expect(after.status).toBe(401);
    const check = await accessCheck(obo.token);
    expect({ status: check.status, code: check.json?.code }).toEqual({ status: 401, code: 'GATEWAY_OBO_BINDING_MISMATCH' });
  });

  it('gap 4: the owning Account bounds the token live, and a root source credential passes no work-plane scope', async () => {
    const obo = await mintDmObo(ALICE_EXT);
    expect(obo.scopes).toEqual(expect.arrayContaining(['tasks:read', 'tasks:write']));
    expect((await accessCheck(obo.token)).json.scopes).toEqual(expect.arrayContaining(['tasks:read', 'tasks:write']));

    // own and parent: the owning Account drops to viewer, so the gateway can no longer write.
    await pool.query("UPDATE principals SET role = 'viewer' WHERE id = $1", [GW.owner.id]);
    try {
      const narrowed = await accessCheck(obo.token);
      expect(narrowed.status).toBe(200);
      expect(narrowed.json.scopes).toContain('tasks:read');
      expect(narrowed.json.scopes).not.toContain('tasks:write');
    } finally {
      await pool.query("UPDATE principals SET role = 'admin' WHERE id = $1", [GW.owner.id]);
    }

    // The source credential now holds root and nothing else on the work plane: root is never delegable,
    // so the token keeps no work-plane scope at all (it used to keep all of them).
    await pool.query(`UPDATE principal_credentials SET scopes = '["services:invoke","root"]'::jsonb WHERE id = $1`, [GW.credId]);
    principalService.invalidatePrincipals([GW.principalId]);
    const rooted = await accessCheck(obo.token);
    expect(rooted.status).toBe(200);
    expect(rooted.json.scopes).toEqual([]);
    expect((await reqJson({ Authorization: `Bearer ${obo.token}` }, 'GET', '/projects')).status).not.toBe(200);
    // A token minted from the root credential carries nothing either.
    const fresh = await mintDmObo(ALICE_EXT);
    expect(fresh.scopes).toEqual([]);
  });
});
