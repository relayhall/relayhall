/**
 * D1 - Option A2 Connector Per-Object Cap + Standalone OAuth Default (OQ-OAuth Option OAuth-A)
 * Card 33329326, Owner Ruling E945, DQ1-DQ4 Option A, R3-N1 & R3-N2, Rider ab85d103.
 *
 * DESTRUCTIVE: runs against a local PostgreSQL 16 database (`RELAYHALL_TEST_DB_URL`).
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return decodeURIComponent(new URL(TEST_DB_URL).pathname.replace(/^\/+/, '')); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('connectorObjectCapLive', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsedUrl = new URL(TEST_DB_URL);
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DB_HOST = parsedUrl.hostname || '127.0.0.1';
  process.env.DB_PORT = parsedUrl.port || '5432';
  process.env.DB_NAME = TEST_DB_NAME;
  process.env.DB_USER = decodeURIComponent(parsedUrl.username || 'postgres');
  process.env.DB_PASSWORD = decodeURIComponent(parsedUrl.password || 'postgres');
}
process.env.AUTH_DEV_STUB = 'false';
process.env.RELAYHALL_SESSIONS = 'on';
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

const describeLive = HAS_LIVE_DB ? describe : describe.skip;

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { oauthAuthorizationService } = require('../services/OAuthAuthorizationService');
const { oauthClientMetadataService } = require('../services/OAuthClientMetadataService');
const oauthRoutes = require('../routes/oauth').default;
const { OAUTH_ROUTE_PATH } = require('../utils/oauthMetadata');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { resetReportsProjectAccessOverrides } = require('../services/AuthorizationService');
const { CHANGE_TARGET_TYPES } = require('../utils/changeTargets');
const { accessVehicleService } = require('../services/AccessVehicleService');

jest.setTimeout(180_000);

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}

interface PublishedConnector extends Caller {
  serviceId: string;
  credentialId: string;
  profile: { serviceId: string; descriptorVersion: number; options: Record<string, unknown> };
}

interface Answer {
  status: number;
  json: any;
}

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const FILE_190 = path.join(MIGRATIONS, '190_knowledge_document_erase_target.sql');
const FILE_198 = path.join(MIGRATIONS, '198_connector_object_cap_target.sql');
const FILE_200 = path.join(MIGRATIONS, '200_gateway_change_targets.sql');
// CodeMap v2 RM-1b (E961(b)): 202 restates 200's vocabulary plus knowledge.repository_rebuild; it is now the newest.
const FILE_202 = path.join(MIGRATIONS, '202_codemap_cq2_cq3_contract.sql');
// F9 Tool Registry Slice 1 (E1053): 207 restates 202's vocabulary plus 4 tool.* targets.
const FILE_207 = path.join(MIGRATIONS, '207_tool_registry.sql');
// F8 v1.1 (E1116): 215 restates 202 plus 2 gateway.* targets; 216 unions 207 + 215.
const FILE_215 = path.join(MIGRATIONS, '215_f8_messaging_gateway_completion.sql');
const FILE_216 = path.join(MIGRATIONS, '216_rc_approvals_target_type_union.sql');
const FILE_219 = path.join(MIGRATIONS, '219_connector_selectability.sql');
const FILE_228 = path.join(MIGRATIONS, '228_execution_setting_change_requests.sql');
// F7-QUOTA S2 (card 5908f92c) - reserved slot 232 (230-231 held in RESERVED): principal.quota appended.
const FILE_232 = path.join(MIGRATIONS, '232_principal_quota_overrides.sql');
// Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): connector.invoker_disclosure appended.
const FILE_234 = path.join(MIGRATIONS, '234_invoker_provenance_and_disclosure.sql');

function vocabularyOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const FULL_CONNECTOR_SCOPES = [
  'projects:read', 'projects:write',
  'phases:read', 'phases:write',
  'tasks:read', 'tasks:write',
  'reports:read', 'reports:write',
  'services:read', 'services:invoke',
  'principals:read',
];

let server: http.Server;
let origin: string;

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

async function mcpCall(bearerHeader: string, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: bearerHeader,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

async function makeAccount(role: string, label: string): Promise<{ id: string; handle: string; role: string }> {
  const handle = `d1a2-${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  return { id: String(res.rows[0].id), handle, role };
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function stepUp(who: Caller, action: string, targetId: string): Promise<string> {
  return (await stepUpService.mint(who.principalId, action, targetId.toLowerCase(), 'password')).token;
}

async function registerPublishedConnector(owner: Caller, label: string, scopes = FULL_CONNECTOR_SCOPES): Promise<PublishedConnector> {
  const slug = `d1a2-${label}-${tag()}`;
  const reg = await call(owner, 'POST', '/services', {
    slug,
    name: slug,
    description: 'D1 A2 live connector fixture.',
    kind: 'connector',
    issueCredential: { scopes, label: slug, transport: 'any' },
  });
  expect(reg.status).toBe(201);
  const svcRow = (await pool.query('SELECT id, principal_id FROM services WHERE slug = $1', [slug])).rows[0];
  const serviceId = String(svcRow.id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, '{"options":[]}'::jsonb, $2)`,
    [serviceId, 'c'.repeat(64)],
  );
  await pool.query(`UPDATE services SET status = 'published', current_descriptor_version = 1 WHERE id = $1`, [serviceId]);
  return {
    label: slug,
    principalId: String(svcRow.principal_id),
    serviceId,
    credentialId: String(reg.json.onboarding.credential.credentialId),
    headers: { Authorization: `Bearer ${reg.json.onboarding.credential.secretOnce}` },
    profile: { serviceId, descriptorVersion: 1, options: {} },
  };
}

async function authorizeAndExchangeOAuth(
  account: { id: string; handle: string; role: string },
  clientId: string,
  grantedScopes: string[],
): Promise<{ connectorId: string; bearerHeader: string }> {
  const redirectUri = 'http://127.0.0.1:43211/oauth/callback';
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');

  await pool.query(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, document, document_sha256)
     VALUES ($1, $2, $3::jsonb, '{}'::jsonb, $4)
     ON CONFLICT (client_id) DO NOTHING`,
    [clientId, `OAuth Client ${clientId}`, JSON.stringify([redirectUri]), '0'.repeat(64)],
  );

  const resolveSpy = jest.spyOn(oauthClientMetadataService, 'resolve').mockResolvedValue({
    clientId,
    clientName: `OAuth Client ${clientId}`,
    clientUri: clientId,
    redirectUris: [redirectUri],
    grantTypes: ['authorization_code'],
    responseTypes: ['code'],
    tokenEndpointAuthMethod: 'none',
  });

  try {
    const pending = await oauthAuthorizationService.beginAuthorization({
      clientId,
      redirectUri,
      responseType: 'code',
      codeChallenge,
      codeChallengeMethod: 'S256',
      scope: grantedScopes.join(' '),
      state: `st-${tag()}`,
      resource: null,
      boardEndpoint: `${origin}/api`,
    });
    const decided = await oauthAuthorizationService.decide(
      {
        requestId: pending.id,
        accountPrincipalId: account.id,
        accountRole: account.role,
        approve: true,
        grantedScopes,
      },
      { principalId: account.id, handle: account.handle, authMethod: 'session' },
    );
    const code = new URL(decided.redirectTo).searchParams.get('code');
    const tokenRes = await fetch(`${origin}${OAUTH_ROUTE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson: any = await tokenRes.json();
    const reqRow = (await pool.query(
      'SELECT connector_principal_id FROM oauth_authorization_requests WHERE id = $1',
      [pending.id],
    )).rows[0];
    return {
      connectorId: String(reqRow.connector_principal_id),
      bearerHeader: `Bearer ${tokenJson.access_token}`,
    };
  } finally {
    resolveSpy.mockRestore();
  }
}

describeLive('D1 Option A2 + OAuth-A Live Contract Suite (33329326, E945)', () => {
  let ROOT: Caller;
  let OPERATOR: Caller;
  let USER_A_INFO: { id: string; handle: string; role: string };
  let USER_A: Caller;
  let USER_B: Caller;
  let USER_A_CONN: PublishedConnector;
  let USER_A_MAIN_CONN: PublishedConnector;

  let projA1: string;
  let projA2: string;
  let projB: string;
  let taskA1: string;
  let taskA2: string;
  let taskB: string;
  let phaseA1: string;
  let phaseA2: string;
  let reportA1: string;
  let reportA2: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json(jsonBodyOptions));
    app.use(express.urlencoded({ extended: true }));
    app.use(OAUTH_ROUTE_PATH, oauthRoutes);
    app.use(MCP_ROUTE_PATH, mcpRoutes);
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
      app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
    });
    app.use(apiErrorHandler);
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const rootAcc = await makeAccount('admin', 'root');
    const opAcc = await makeAccount('operator', 'op');
    USER_A_INFO = await makeAccount('user', 'user-a');
    const userBAcc = await makeAccount('user', 'user-b');

    ROOT = await sessionFor('root', rootAcc.id);
    OPERATOR = await sessionFor('operator', opAcc.id);
    USER_A = await sessionFor('user-a', USER_A_INFO.id);
    USER_B = await sessionFor('user-b', userBAcc.id);

    USER_A_CONN = await registerPublishedConnector(USER_A, 'reg-cap');
    USER_A_MAIN_CONN = await registerPublishedConnector(USER_A, 'reg-main');

    // Appoint USER_A_MAIN_CONN as Main
    const mainToken = await stepUp(USER_A, 'principal.owner_control', USER_A_MAIN_CONN.principalId);
    const appt = await call(USER_A, 'POST', `/principals/${USER_A_MAIN_CONN.principalId}/owner-control`, {
      enabled: true,
      reason: 'Appoint Main for D1 A2 tests',
      stepUpToken: mainToken,
    });
    expect(appt.status).toBe(200);

    // Seed Projects, Tasks, Phases, Reports
    const p1 = await call(USER_A, 'POST', '/projects', { name: `d1a2-projA1-${tag()}` });
    const p2 = await call(USER_A, 'POST', '/projects', { name: `d1a2-projA2-${tag()}` });
    const pB = await call(USER_B, 'POST', '/projects', { name: `d1a2-projB-${tag()}` });
    expect([p1.status, p2.status, pB.status]).toEqual([201, 201, 201]);
    projA1 = String(p1.json.project.id);
    projA2 = String(p2.json.project.id);
    projB = String(pB.json.project.id);

    const t1 = await call(USER_A, 'POST', '/tasks', { title: `d1a2-taskA1-${tag()}`, status: 'todo' });
    const t2 = await call(USER_A, 'POST', '/tasks', { title: `d1a2-taskA2-${tag()}`, status: 'todo' });
    const tB = await call(USER_B, 'POST', '/tasks', { title: `d1a2-taskB-${tag()}`, status: 'todo' });
    expect([t1.status, t2.status, tB.status]).toEqual([201, 201, 201]);
    taskA1 = String(t1.json.task.id);
    taskA2 = String(t2.json.task.id);
    taskB = String(tB.json.task.id);
    await pool.query('UPDATE tasks SET project_id = $2 WHERE id = $1', [taskA1, projA1]);
    await pool.query('UPDATE tasks SET project_id = $2 WHERE id = $1', [taskA2, projA2]);
    await pool.query('UPDATE tasks SET project_id = $2 WHERE id = $1', [taskB, projB]);

    const ph1 = await call(USER_A, 'POST', '/phases', { name: `d1a2-phaseA1-${tag()}`, projectId: projA1 });
    const ph2 = await call(USER_A, 'POST', '/phases', { name: `d1a2-phaseA2-${tag()}`, projectId: projA2 });
    expect([ph1.status, ph2.status]).toEqual([201, 201]);
    phaseA1 = String(ph1.json.phase.id);
    phaseA2 = String(ph2.json.phase.id);

    const r1 = await call(USER_A, 'POST', '/reports', { title: `d1a2-repA1-${tag()}`, content: 'Report A1', projectId: projA1 });
    const r2 = await call(USER_A, 'POST', '/reports', { title: `d1a2-repA2-${tag()}`, content: 'Report A2', projectId: projA2 });
    expect([r1.status, r2.status]).toEqual([201, 201]);
    reportA1 = String(r1.json.report.id);
    reportA2 = String(r2.json.report.id);
  });

  afterEach(() => {
    delete process.env.RELAYHALL_REPORTS_PROJECT_ACCESS;
    resetReportsProjectAccessOverrides();
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('M198: migration 198 widens 190 by connector.object_cap (73 total), matches CHANGE_TARGET_TYPES, and replays 3x idempotently', async () => {
    expect(vocabularyOf(FILE_198)).toEqual([...vocabularyOf(FILE_190), 'connector.object_cap']);
    expect(vocabularyOf(FILE_198)).toHaveLength(73);
    expect(vocabularyOf(FILE_200)).toEqual([
      ...vocabularyOf(FILE_198),
      'gateway.installation_bind',
      'gateway.venue_override',
      'gateway.venue_bind',
      'identity.platform_link_revoke',
    ]);
    expect(vocabularyOf(FILE_200)).toHaveLength(77);
    expect([...CHANGE_TARGET_TYPES]).toEqual(vocabularyOf(FILE_234));
    expect(vocabularyOf(FILE_216)).toEqual([...vocabularyOf(FILE_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(FILE_228)).toEqual([...vocabularyOf(FILE_219), 'task.execution_settings']);
    expect(vocabularyOf(FILE_232)).toEqual([...vocabularyOf(FILE_228), 'principal.quota']);
    expect(vocabularyOf(FILE_234)).toEqual([...vocabularyOf(FILE_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(FILE_207)).toEqual([...vocabularyOf(FILE_202), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(vocabularyOf(FILE_215)).toEqual([...vocabularyOf(FILE_202), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(FILE_202)).toEqual([...vocabularyOf(FILE_200), 'knowledge.repository_rebuild']);
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`,
    )).rows[0].def);
    const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
    expect(live).toEqual(vocabularyOf(FILE_234));
    expect(vocabularyOf(FILE_219)).toEqual([...vocabularyOf(FILE_216), 'task.connector_selection', 'service.selectability_share']);

    const sql198 = fs.readFileSync(FILE_198, 'utf8');
    expect(sql198.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
    await replayInRolledBackTransaction(pool, '198 3x replay', async (client) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, '198_connector_object_cap_target.sql');
      await client.query(sql198);
      await client.query(sql198);
      await client.query(sql198);
    });
  });

  it('§4.1 #1 + DQ1/DQ2 + R3-N1 + ab85d103: narrows without step-up, blocks unreadable targets (case/dup), requires step-up on widen, checks Main lock & ab85d103 task assignment', async () => {
    // DQ2 Option A: no /api/my/connections alias exists
    expect((await call(USER_A, 'PATCH', `/my/connections/${USER_A_CONN.principalId}`, { objects: 'parent' })).status).toBe(404);

    // Non-UUID -> 400 INVALID_PRINCIPAL_ID; foreign/group -> 403 OWN_CONNECTOR_REQUIRED
    expect((await call(USER_A, 'PATCH', '/principals/me/connectors/not-a-uuid', { objects: [] })).json.code).toBe('INVALID_PRINCIPAL_ID');
    expect((await call(USER_B, 'PATCH', `/principals/me/connectors/${USER_A_CONN.principalId}`, { objects: [] })).json.code).toBe('OWN_CONNECTOR_REQUIRED');

    // R3-N1: Account unreadable Project (with uppercase/dup) fails 403 OBJECT_CAP_TARGET_NOT_READABLE
    const unreadable = await call(USER_A, 'PATCH', `/principals/me/connectors/${USER_A_CONN.principalId}`, {
      objects: { projectIds: [projB.toUpperCase(), projB.toLowerCase()] },
    });
    expect([unreadable.status, unreadable.json.code]).toEqual([403, 'OBJECT_CAP_TARGET_NOT_READABLE']);

    // R3-N1 positive: duplicate case-mixed readable projA1 deduplicates & narrows WITHOUT step-up (M-D1A2-1 / R3-N1)
    const narrowed = await call(USER_A, 'PATCH', `/principals/me/connectors/${USER_A_CONN.principalId}`, {
      objects: { projectIds: [projA1.toUpperCase(), projA1.toLowerCase()] },
      reason: 'Narrow to projA1 only',
    });
    expect(narrowed.status).toBe(200);
    expect(narrowed.json.widened).toBe(false);
    expect(narrowed.json.objectCap).toMatchObject({ mode: 'projects', projectIds: [projA1] });

    // Point reads: projA1/taskA1/phaseA1 -> 200, projA2/taskA2/phaseA2 -> 404 (both report switch false and true);
    // Project-attached Reports follow PAK-R1 (`project: exact [projA1]`) when ON (reportA1=200, reportA2=404) and fail closed (404) when OFF.
    for (const reportFlag of ['false', 'true']) {
      process.env.RELAYHALL_REPORTS_PROJECT_ACCESS = reportFlag;
      resetReportsProjectAccessOverrides();
      expect((await call(USER_A_CONN, 'GET', `/projects/${projA1}`)).status).toBe(200);
      expect((await call(USER_A_CONN, 'GET', `/projects/${projA2}`)).status).toBe(404);
      expect((await call(USER_A_CONN, 'GET', `/tasks/${taskA1}`)).status).toBe(200);
      expect((await call(USER_A_CONN, 'GET', `/tasks/${taskA2}`)).status).toBe(404);
      expect((await call(USER_A_CONN, 'GET', `/phases/${phaseA1}`)).status).toBe(200);
      expect((await call(USER_A_CONN, 'GET', `/phases/${phaseA2}`)).status).toBe(404);
      expect((await call(USER_A_CONN, 'GET', `/reports/${reportA1}`)).status).toBe(reportFlag === 'true' ? 200 : 404);
      expect((await call(USER_A_CONN, 'GET', `/reports/${reportA2}`)).status).toBe(404);
    }

    // Rider ab85d103 (M-D1A2-5): AccessVehicleService.resolveChainForTask checks SQL project coordinates
    // S1: uppercase taskId matches lowercase PostgreSQL coordinates in AccessVehicleService.resolveChainForTask
    const upperResolved = await (accessVehicleService as any).resolveChainForTask(
      USER_A_CONN.principalId,
      taskA1.toUpperCase(),
      pool,
    );
    expect(upperResolved.assignee.principalId).toBe(USER_A_CONN.principalId);
    const assignAllowed = await call(ROOT, 'PATCH', `/tasks/${taskA1}`, { executionProfile: USER_A_CONN.profile });
    expect(assignAllowed.status).toBe(200);
    const assignDenied = await call(ROOT, 'PATCH', `/tasks/${taskA2}`, { executionProfile: USER_A_CONN.profile });
    expect([assignDenied.status, assignDenied.json?.code]).toEqual([409, 'ASSIGNEE_AUTHORITY_EXCLUDES_TASK']);

    // Appointed Main lock (M-D1A2-4): subset cap refused 409 MAIN_CONNECTOR_REQUIRES_PARENT_OBJECTS
    const mainCap = await call(USER_A, 'PATCH', `/principals/me/connectors/${USER_A_MAIN_CONN.principalId}`, {
      objects: { projectIds: [projA1] },
    });
    expect([mainCap.status, mainCap.json.code]).toEqual([409, 'MAIN_CONNECTOR_REQUIRES_PARENT_OBJECTS']);

    // Widening from [projA1] -> [projA1, projA2] WITHOUT stepUpToken fails 403 STEP_UP_REQUIRED (M-D1A2-1)
    const noStepUp = await call(USER_A, 'PATCH', `/principals/me/connectors/${USER_A_CONN.principalId}`, {
      objects: { projectIds: [projA1, projA2] },
    });
    expect(noStepUp.status).toBe(403);
    expect(noStepUp.json.code).toBe('STEP_UP_REQUIRED');
    expect(noStepUp.json.stepUp?.action).toBe('connector.object_cap.widen');

    // Valid single-use stepUpToken widens to [projA1, projA2]; replay fails
    const widenToken = await stepUp(USER_A, 'connector.object_cap.widen', USER_A_CONN.principalId);
    const widened = await call(USER_A, 'PATCH', `/principals/me/connectors/${USER_A_CONN.principalId}`, {
      objects: { projectIds: [projA1, projA2] },
      stepUpToken: widenToken,
    });
    expect(widened.status).toBe(200);
    expect(widened.json.widened).toBe(true);
    expect((await call(USER_A_CONN, 'GET', `/tasks/${taskA2}`)).status).toBe(200);

    const replay = await call(USER_A, 'PATCH', `/principals/me/connectors/${USER_A_CONN.principalId}`, {
      objects: 'parent',
      stepUpToken: widenToken,
    });
    expect([replay.status, replay.json.code]).toEqual([403, 'STEP_UP_REQUIRED']);
  });

  it('§4.1 #2 + DQ4 Option A: appointing a capped Connector as Main atomically restores objects=parent and audits previousObjectCap', async () => {
    const cappedConn = await registerPublishedConnector(USER_A, 'capped-for-main');
    const narrow = await call(USER_A, 'PATCH', `/principals/me/connectors/${cappedConn.principalId}`, {
      objects: { projectIds: [projA1] },
    });
    expect(narrow.status).toBe(200);
    expect((await call(cappedConn, 'GET', `/tasks/${taskA2}`)).status).toBe(404);

    // Appoint as Main via POST /principals/:id/owner-control (M-D1A2-8)
    const su = await stepUp(USER_A, 'principal.owner_control', cappedConn.principalId);
    const appt = await call(USER_A, 'POST', `/principals/${cappedConn.principalId}/owner-control`, {
      enabled: true,
      reason: 'Promote capped connector to Main',
      stepUpToken: su,
    });
    expect(appt.status).toBe(200);

    // Verify own_expression.objects === 'parent' AND scopes untouched AND taskA2 readable now!
    const pRow = (await pool.query('SELECT own_expression, owner_control_account_id FROM principals WHERE id = $1', [cappedConn.principalId])).rows[0];
    expect(pRow.owner_control_account_id).toBe(USER_A_INFO.id);
    expect(pRow.own_expression).toEqual({ scopes: 'parent', objects: 'parent' });
    expect((await call(cappedConn, 'GET', `/tasks/${taskA2}`)).status).toBe(200);

    // Audit metadata records previousObjectCap
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'principal.owner_control' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [cappedConn.principalId],
    )).rows[0];
    expect(Array.isArray(audit.metadata.previousObjectCap)).toBe(true);
    expect(audit.metadata.previousObjectCap.length).toBe(3);
  });

  it('OQ-OAuth Option OAuth-A + §4.1 #5 + M-D1A2-7/9/10: OAuth starts fail-closed objects=[], lists in /me/connectors, unlocks via step-up, preserves cap across re-consent, and rider blocks assignment when objects=[]', async () => {
    const clientId = `https://oauth-a2-${tag()}.example/client.json`;
    const first = await authorizeAndExchangeOAuth(USER_A_INFO, clientId, ['tasks:read', 'projects:read']);
    const oauthId = first.connectorId;

    // Fresh OAuth Connector starts fail-closed with objects: [] (M-D1A2-7)
    const initialRow = (await pool.query('SELECT own_expression FROM principals WHERE id = $1', [oauthId])).rows[0];
    expect(initialRow.own_expression).toEqual({ scopes: ['tasks:read', 'projects:read'], objects: [] });

    // Listed in GET /principals/me/connectors with connectorOrigin: 'oauth', objectCap.mode: 'none' (M-D1A2-10)
    const list1 = await call(USER_A, 'GET', '/principals/me/connectors');
    expect(list1.status).toBe(200);
    const listedOauth = list1.json.connectors.find((c: any) => c.principalId === oauthId);
    expect(listedOauth).toBeDefined();
    expect(listedOauth.connectorOrigin).toBe('oauth');
    expect(listedOauth.objectCap).toEqual({ mode: 'none', rules: [], projectIds: [] });

    // MCP read with objects: [] cannot read projA1 / taskA1
    const deniedTask = await mcpCall(first.bearerHeader, 'relayhall_task_get', { task: taskA1 });
    expect(deniedTask.json?.result?.isError).toBe(true);

    // Rider ab85d103 refuses task assignment onto an empty-cap Connector (objects: []) with 409 ASSIGNEE_AUTHORITY_EXCLUDES_TASK
    const emptyCapConn = await registerPublishedConnector(USER_A, 'empty-cap-assign');
    const clearCap = await call(USER_A, 'PATCH', `/principals/me/connectors/${emptyCapConn.principalId}`, { objects: [] });
    expect(clearCap.status).toBe(200);
    const assignEmpty = await call(ROOT, 'PATCH', `/tasks/${taskA1}`, { executionProfile: emptyCapConn.profile });
    expect([assignEmpty.status, assignEmpty.json?.code]).toEqual([409, 'ASSIGNEE_AUTHORITY_EXCLUDES_TASK']);

    // Unlocking objects: [] -> [projA1] requires step-up (M-D1A2-1 / OAuth-A)
    const unlockNoSu = await call(USER_A, 'PATCH', `/principals/me/connectors/${oauthId}`, {
      objects: { projectIds: [projA1] },
    });
    expect([unlockNoSu.status, unlockNoSu.json.code]).toEqual([403, 'STEP_UP_REQUIRED']);

    const unlockSu = await stepUp(USER_A, 'connector.object_cap.widen', oauthId);
    const unlocked = await call(USER_A, 'PATCH', `/principals/me/connectors/${oauthId}`, {
      objects: { projectIds: [projA1] },
      stepUpToken: unlockSu,
    });
    expect(unlocked.status).toBe(200);
    expect(unlocked.json.objectCap).toMatchObject({ mode: 'projects', projectIds: [projA1] });

    // Now MCP read succeeds for taskA1 in projA1, refuses taskA2 in projA2
    const okTask1 = await mcpCall(first.bearerHeader, 'relayhall_task_get', { task: taskA1 });
    expect(okTask1.json?.result?.isError).not.toBe(true);
    expect(JSON.stringify(okTask1.json)).toContain(taskA1);
    const deniedTask2 = await mcpCall(first.bearerHeader, 'relayhall_task_get', { task: taskA2 });
    expect(deniedTask2.json?.result?.isError).toBe(true);

    // Re-consent with expanded scopes updates scopes AND PRESERVES configured objects cap! (M-D1A2-9)
    const second = await authorizeAndExchangeOAuth(USER_A_INFO, clientId, ['tasks:read', 'tasks:write', 'projects:read']);
    expect(second.connectorId).toBe(oauthId);
    const afterReconsent = (await pool.query('SELECT own_expression FROM principals WHERE id = $1', [oauthId])).rows[0];
    expect(afterReconsent.own_expression.scopes).toEqual(['tasks:read', 'tasks:write', 'projects:read']);
    expect(Array.isArray(afterReconsent.own_expression.objects)).toBe(true);
    expect(afterReconsent.own_expression.objects.length).toBe(3);

    // MCP read still works on taskA1 & stays denied on taskA2 with new OAuth token
    const okAfterReconsent = await mcpCall(second.bearerHeader, 'relayhall_task_get', { task: taskA1 });
    expect(okAfterReconsent.json?.result?.isError).not.toBe(true);
    expect(JSON.stringify(okAfterReconsent.json)).toContain(taskA1);
    const deniedAfterReconsent = await mcpCall(second.bearerHeader, 'relayhall_task_get', { task: taskA2 });
    expect(deniedAfterReconsent.json?.result?.isError).toBe(true);
  });

  it('DQ3 Option A + CN1 + M-D1A2-3/6: connector.object_cap change request lifecycle (CN1 refusal, grantee block, account-tier only decider, staleness, single-core apply)', async () => {
    const capTarget = await registerPublishedConnector(USER_A, 'cr-target');

    // Bearer calling PATCH /me/connectors/:id -> 403 BEARER_ACT_REQUIRES_SESSION CN1
    const bearerRefusal = await call(USER_A_CONN, 'PATCH', `/principals/me/connectors/${capTarget.principalId}`, {
      objects: { projectIds: [projA1] },
      reason: 'Bearer requests project A1 cap',
    });
    expect(bearerRefusal.status).toBe(403);
    expect(bearerRefusal.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(bearerRefusal.json.actId).toBe('CN1');
    expect(bearerRefusal.json.file?.targetType).toBe('connector.object_cap');
    expect(bearerRefusal.json.file?.targetId).toBe(capTarget.principalId);

    // Grantee refused (object-only target)
    const badGrantee = await call(USER_A_CONN, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'connector.object_cap',
      targetId: capTarget.principalId,
      granteePrincipalId: USER_A_INFO.id,
      reason: 'should reject grantee',
      change: { objects: { projectIds: [projA1] } },
    });
    expect([badGrantee.status, badGrantee.json?.code]).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);

    // Foreign user bearer standing denied
    const userBConn = await registerPublishedConnector(USER_B, 'user-b-conn');
    const foreignFile = await call(userBConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'connector.object_cap',
      targetId: capTarget.principalId,
      reason: 'foreign request',
      change: { objects: { projectIds: [projA1] } },
    });
    expect([foreignFile.status, foreignFile.json?.code]).toEqual([403, 'REQUEST_STANDING_NONE']);

    // Operator (admin) files connector.object_cap for USER_A's Connector -> 202
    const opConn = await registerPublishedConnector(OPERATOR, 'op-filer');
    const opFile = await call(opConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'connector.object_cap',
      targetId: capTarget.principalId,
      reason: 'Admin proposes narrowing to projA1',
      change: { objects: { projectIds: [projA1] } },
    });
    expect(opFile.status).toBe(202);
    const approvalId = String(opFile.json.approval.id);

    // Root/Operator CANNOT decide on USER_A's Connector (decider tier is account! M-D1A2-6)
    const rootSu = await stepUp(ROOT, 'approval.decide', approvalId);
    const rootDecide = await call(ROOT, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken: rootSu });
    expect([rootDecide.status, rootDecide.json?.code]).toEqual([403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR']);

    // USER_A non-admin bearer cannot file & self-approve
    const userSelfFile = await call(USER_A_CONN, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'connector.object_cap',
      targetId: capTarget.principalId,
      reason: 'User own bearer file',
      change: { objects: { projectIds: [projA2] } },
    });
    expect(userSelfFile.status).toBe(202);
    const userSelfId = String(userSelfFile.json.approval.id);
    const selfSu = await stepUp(USER_A, 'approval.decide', userSelfId);
    const selfAttempt = await call(USER_A, 'POST', `/approvals/${userSelfId}/approve`, { stepUpToken: selfSu });
    expect([selfAttempt.status, selfAttempt.json?.code]).toEqual([403, 'SELF_DECISION_REFUSED']);

    // USER_A on stored session approves operator-filed approvalId -> 200 & single core applies!
    const approveSu = await stepUp(USER_A, 'approval.decide', approvalId);
    const approved = await call(USER_A, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken: approveSu });
    expect(approved.status).toBe(200);
    expect(approved.json.approval.status).toBe('approved');
    expect((await call(capTarget, 'GET', `/tasks/${taskA1}`)).status).toBe(200);
    expect((await call(capTarget, 'GET', `/tasks/${taskA2}`)).status).toBe(404);

    // Staleness check: file second request, mutate cap directly before decide -> 409 EDIT_STALE
    const staleFile = await call(opConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'connector.object_cap',
      targetId: capTarget.principalId,
      reason: 'Staleness probe for connector object cap',
      change: { objects: [] },
    });
    expect(staleFile.status).toBe(202);
    const staleId = String(staleFile.json.approval.id);

    const directNarrow = await call(USER_A, 'PATCH', `/principals/me/connectors/${capTarget.principalId}`, {
      objects: [],
    });
    expect(directNarrow.status).toBe(200);

    const staleSu = await stepUp(USER_A, 'approval.decide', staleId);
    const staleRes = await call(USER_A, 'POST', `/approvals/${staleId}/approve`, { stepUpToken: staleSu });
    expect([staleRes.status, staleRes.json?.code]).toEqual([409, 'EDIT_STALE']);
    const staleRow = (await pool.query('SELECT status, lapse_reason FROM approvals WHERE id = $1', [staleId])).rows[0];
    expect(staleRow).toEqual({ status: 'lapsed', lapse_reason: 'TARGET_CHANGED' });
  });

  it('B1a + B1b + S2: skips all-except exclusions & non-live surface/plugin rules in visibility probe, and classifies §2.2 [read,write] as mode projects', async () => {
    const connAllExcept = await registerPublishedConnector(USER_A, 'b1a-all-except');
    // B1a: all-except excluding foreign unreadable projB AND a nonexistent UUID succeeds (200)
    const missingUuid = '00000000-0000-4000-8000-000000000099';
    const patchAllExcept = await call(USER_A, 'PATCH', `/principals/me/connectors/${connAllExcept.principalId}`, {
      objects: [{ resourceType: 'project', selectorForm: 'all-except', selectorIds: [projB, missingUuid], verbs: ['read'] }],
    });
    expect(patchAllExcept.status).toBe(200);
    expect((await call(connAllExcept, 'GET', `/projects/${projA1}`)).status).toBe(200);
    expect((await call(connAllExcept, 'GET', `/projects/${projB}`)).status).toBe(404);

    // B1a via connector.object_cap CR filing also admits all-except with unreadable projB
    const opConn = await registerPublishedConnector(OPERATOR, 'b1-op-filer');
    const crAllExcept = await call(opConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'connector.object_cap',
      targetId: connAllExcept.principalId,
      reason: 'Exclude foreign project safely via all-except rule',
      change: { objects: [{ resourceType: 'project', selectorForm: 'all-except', selectorIds: [projB], verbs: ['read'] }] },
    });
    expect(crAllExcept.status).toBe(202);

    // B1b: valid exact surface and plugin rules do not crash 500 in assertAccountReadsReferencedObjects
    const connNonLive = await registerPublishedConnector(USER_A, 'b1b-surface-plugin');
    const nonLiveRules = [
      { resourceType: 'surface', selectorForm: 'exact', selectorIds: ['00000000-0000-4000-8000-000000000777'], verbs: ['read'] },
      { resourceType: 'plugin', selectorForm: 'exact', selectorIds: ['00000000-0000-4000-8000-000000000888'], verbs: ['read'] },
    ];
    const patchNonLive = await call(USER_A, 'PATCH', `/principals/me/connectors/${connNonLive.principalId}`, {
      objects: nonLiveRules,
    });
    expect(patchNonLive.status).toBe(200);
    expect(patchNonLive.json.objectCap).toMatchObject({ mode: 'custom', projectIds: [] });

    const crNonLive = await call(opConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'connector.object_cap',
      targetId: connNonLive.principalId,
      reason: 'Apply non-live surface and plugin exact object rules',
      change: { objects: nonLiveRules },
    });
    expect(crNonLive.status).toBe(202);

    // S2: §2.2 item 1 canonical 3-rule vector with ['read', 'write'] classifies as mode 'projects'
    const connS2 = await registerPublishedConnector(USER_A, 's2-canonical-rw');
    const rwRules = [
      { resourceType: 'project', selectorForm: 'exact', selectorIds: [projA1], verbs: ['read', 'write'] },
      { resourceType: 'phase', selectorForm: 'all-in-project', selectorIds: [projA1], verbs: ['read', 'write'] },
      { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: [projA1], verbs: ['read', 'write'] },
    ];
    const patchS2 = await call(USER_A, 'PATCH', `/principals/me/connectors/${connS2.principalId}`, {
      objects: rwRules,
    });
    expect(patchS2.status).toBe(200);
    expect(patchS2.json.objectCap).toMatchObject({ mode: 'projects', projectIds: [projA1] });
    const listRes = await call(USER_A, 'GET', '/principals/me/connectors');
    const listed = listRes.json.connectors.find((c: any) => c.principalId === connS2.principalId);
    expect(listed?.objectCap).toMatchObject({ mode: 'projects', projectIds: [projA1] });
  });

  it('RELAYHAL-44: PATCH /principals/me/connectors/:id/device allows only active owner session and refuses unrelated non-admin, administrator, revoked ownership, and bearer with exact refusal text', async () => {
    const devConn = await registerPublishedConnector(USER_A, 'relayhal44-device');

    // 1. Non-admin owner login session is allowed and persists device settings in PostgreSQL
    const ownerOk = await call(USER_A, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'Owner Desk',
      shareOsHostname: false,
    });
    expect(ownerOk.status).toBe(200);
    expect(ownerOk.json).toEqual({
      success: true,
      connectorId: devConn.principalId,
      deviceName: 'Owner Desk',
      shareOsHostname: false,
    });
    const afterOwner = (await pool.query(
      'SELECT device_name, share_os_hostname FROM principals WHERE id = $1',
      [devConn.principalId],
    )).rows[0];
    expect(afterOwner).toEqual({ device_name: 'Owner Desk', share_os_hostname: false });

    // 2. Unrelated non-admin is refused with 404 CONNECTOR_NOT_FOUND + exact refusal text
    const nonAdminForeign = await call(USER_B, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'Foreign Write',
    });
    expect(nonAdminForeign.status).toBe(404);
    expect(nonAdminForeign.json.code).toBe('CONNECTOR_NOT_FOUND');
    expect(nonAdminForeign.json.error).toBe('Connector was not found under this Account');

    // 3. Administrators (ROOT and OPERATOR) without ownership are refused -> admin status confers no edit rights
    const rootForeign = await call(ROOT, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'Root Override',
    });
    expect(rootForeign.status).toBe(404);
    expect(rootForeign.json.code).toBe('CONNECTOR_NOT_FOUND');
    expect(rootForeign.json.error).toBe('Connector was not found under this Account');

    const opForeign = await call(OPERATOR, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'Operator Override',
    });
    expect(opForeign.status).toBe(404);
    expect(opForeign.json.code).toBe('CONNECTOR_NOT_FOUND');
    expect(opForeign.json.error).toBe('Connector was not found under this Account');

    // 4. Bearer token (even belonging to the owner's connector) is refused OWNER_SESSION_REQUIRED
    const bearerRefused = await call(USER_A_CONN, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'Bearer Write',
    });
    expect(bearerRefused.status).toBe(403);
    expect(bearerRefused.json.code).toBe('OWNER_SESSION_REQUIRED');
    expect(bearerRefused.json.error).toBe('A current stored login session of the owning human Account is required to update Connector device settings');

    // 5. Revoked ownership (reassigned to USER_B): former owner USER_A is now refused with exact text
    await pool.query('UPDATE principals SET parent_principal_id = $2 WHERE id = $1', [devConn.principalId, USER_B.principalId]);
    const formerOwnerRefused = await call(USER_A, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'Former Owner Write',
    });
    expect(formerOwnerRefused.status).toBe(404);
    expect(formerOwnerRefused.json.code).toBe('CONNECTOR_NOT_FOUND');
    expect(formerOwnerRefused.json.error).toBe('Connector was not found under this Account');

    // New owner succeeds, while disabled connector refuses CONNECTOR_NOT_ACTIVE
    const newOwnerOk = await call(USER_B, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'New Owner Desk',
      shareOsHostname: true,
    });
    expect(newOwnerOk.status).toBe(200);
    expect(newOwnerOk.json.deviceName).toBe('New Owner Desk');

    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [devConn.principalId]);
    const disabledRefused = await call(USER_B, 'PATCH', `/principals/me/connectors/${devConn.principalId}/device`, {
      deviceName: 'Disabled Write',
    });
    expect(disabledRefused.status).toBe(409);
    expect(disabledRefused.json.code).toBe('CONNECTOR_NOT_ACTIVE');
    expect(disabledRefused.json.error).toBe('Device settings can only be changed on an active Connector');
  });
});
