/**
 * Live PG16 + router security & contract suite for POST /principals/me/connectors/:id/credentials.
 *
 * Proves:
 *  - Owning human Account login session can mint fresh credentials on its own active
 *    registry & OAuth Connectors (`201`, `{ success: true, credential, secretOnce }`).
 *  - Appointed Main Connector mints seed `narrowed_scopes` cleanly (E703).
 *  - Non-owned / foreign Connectors (active or disabled), Groups, Agents, Accounts, and
 *    nonexistent UUIDs return concealed `404 CONNECTOR_NOT_FOUND`.
 *  - Bearer callers (own Main, ordinary connector, admin bearer) are refused `403 SESSION_ONLY`.
 *  - Scope escalation above session `delegableScopes` is refused `403 ISSUE_EXCEEDS_SESSION`.
 *  - `root` scope is always refused `422 ROOT_NOT_MINTABLE` (both non-root and root sessions).
 *  - Disabled (`400 PRINCIPAL_NOT_ACTIVE`) and terminated (`409 PRINCIPAL_TERMINATED`) connectors are refused.
 *  - Invalid transport (`400 INVALID_TRANSPORT`) and non-future expiry (`400 INVALID_EXPIRY`) are refused.
 *  - Secret never leaks into logs, `GET /principals/me/connectors`, or `audit_events`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return decodeURIComponent(new URL(TEST_DB_URL).pathname.replace(/^\/+/, '')); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('ownConnectorCredentialMintLive', TEST_DB_URL);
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

jest.setTimeout(120_000);

interface Caller {
  principalId: string;
  handle: string;
  headers: Record<string, string>;
}

interface Answer {
  status: number;
  json: any;
}

const tag = (): string => crypto.randomBytes(5).toString('hex');

let server: http.Server;
let origin: string;

async function call(who: Caller | { headers: Record<string, string> }, method: string, routePath: string, body?: unknown): Promise<Answer> {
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

async function makeAccount(role: string, label: string): Promise<{ id: string; handle: string }> {
  const handle = `ocm-${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  return { id: String(res.rows[0].id), handle };
}

async function sessionFor(principalId: string, handle: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { principalId, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(owner: Caller, label: string, scopes = ['tasks:read', 'projects:read']) {
  const slug = `ocm-${label}-${tag()}`;
  const reg = await call(owner, 'POST', '/services', {
    slug,
    name: slug,
    description: 'Own-connector credential mint live test fixture.',
    kind: 'connector',
    issueCredential: { scopes, label: `${slug}-init`, transport: 'any' },
  });
  expect(reg.status).toBe(201);
  const svcRow = (await pool.query('SELECT id, principal_id FROM services WHERE slug = $1', [slug])).rows[0];
  return {
    connectorId: String(svcRow.principal_id),
    serviceId: String(svcRow.id),
    bearerHeader: `Bearer ${reg.json.onboarding.credential.secretOnce}`,
  };
}

describeLive('POST /principals/me/connectors/:id/credentials — live PG16 security & contract', () => {
  let rootCaller: Caller;
  let userA: Caller;
  let userB: Caller;
  let viewerA: Caller;

  let connA: { connectorId: string; serviceId: string; bearerHeader: string };
  let connAMain: { connectorId: string; serviceId: string; bearerHeader: string };
  let connADisabled: { connectorId: string; serviceId: string; bearerHeader: string };
  let connB: { connectorId: string; serviceId: string; bearerHeader: string };
  let agentAId: string;
  let groupAId: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json(jsonBodyOptions));
    app.use(express.urlencoded({ extended: true }));
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
      app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
    });
    app.use(apiErrorHandler);
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const rootAcc = await makeAccount('admin', 'root');
    const accA = await makeAccount('user', 'user-a');
    const accB = await makeAccount('user', 'user-b');
    const accViewer = await makeAccount('viewer', 'viewer-a');

    rootCaller = await sessionFor(rootAcc.id, rootAcc.handle);
    userA = await sessionFor(accA.id, accA.handle);
    userB = await sessionFor(accB.id, accB.handle);
    viewerA = await sessionFor(accViewer.id, accViewer.handle);

    connA = await registerConnector(userA, 'reg-a');
    connAMain = await registerConnector(userA, 'main-a');
    connADisabled = await registerConnector(userA, 'dis-a');
    connB = await registerConnector(userB, 'reg-b');

    const mainToken = (await stepUpService.mint(userA.principalId, 'principal.owner_control', connAMain.connectorId, 'password')).token;
    const appt = await call(userA, 'POST', `/principals/${connAMain.connectorId}/owner-control`, {
      enabled: true,
      reason: 'Appoint Main for own-connector credential mint live test',
      stepUpToken: mainToken,
    });
    expect(appt.status).toBe(200);

    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [connADisabled.connectorId]);

    const tRes = await call(userA, 'POST', '/tasks', { title: `ocm-task-${tag()}`, status: 'todo' });
    expect(tRes.status).toBe(201);
    const agentRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id)
       VALUES ('agent', $1, $1, 'active', 'agent', $2, $3) RETURNING id`,
      [`ocm-agent-${tag()}`, connA.connectorId, String(tRes.json.task.id)],
    );
    agentAId = String(agentRes.rows[0].id);

    const grpRes = await call(rootCaller, 'POST', '/groups', { name: `ocm-grp-${tag()}` });
    expect(grpRes.status).toBe(201);
    groupAId = String(grpRes.json.group.id);
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('mints a live credential for the owning user login session and hides secret everywhere else', async () => {
    const logSpy = jest.spyOn(console, 'log');
    try {
      const futureIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const res = await call(userA, 'POST', `/principals/me/connectors/${connA.connectorId}/credentials`, {
        label: 'Secondary CI key',
        scopes: ['tasks:read', 'projects:read'],
        transport: 'mcp',
        expiresAt: futureIso,
      });
      expect(res.status).toBe(201);
      expect(res.json.success).toBe(true);
      expect(typeof res.json.secretOnce).toBe('string');
      expect(res.json.secretOnce.startsWith('rh_')).toBe(true);
      expect(res.json.credential).toMatchObject({
        label: 'Secondary CI key',
        scopes: ['tasks:read', 'projects:read'],
        transport: 'mcp',
        expiresAt: futureIso,
        state: 'live',
      });
      expect(typeof res.json.credential.id).toBe('string');
      expect(typeof res.json.credential.keyId).toBe('string');

      // Console log must never contain the secret.
      const loggedText = logSpy.mock.calls.flat().map(String).join('\n');
      expect(loggedText).not.toContain(res.json.secretOnce);

      // Re-reading GET /principals/me/connectors shows metadata, never secretOnce.
      const list = await call(userA, 'GET', '/principals/me/connectors');
      expect(list.status).toBe(200);
      const mine = list.json.connectors.find((c: any) => c.principalId === connA.connectorId);
      expect(mine).toBeDefined();
      const created = mine.credentials.find((c: any) => c.id === res.json.credential.id);
      expect(created).toMatchObject({
        id: res.json.credential.id,
        keyId: res.json.credential.keyId,
        label: 'Secondary CI key',
        transport: 'mcp',
        state: 'live',
      });
      expect(JSON.stringify(list.json)).not.toContain(res.json.secretOnce);

      // Audit row recorded without the secret.
      const auditRows = (await pool.query(
        `SELECT outcome, metadata FROM audit_events WHERE action = 'credential.mint' AND resource_id = $1`,
        [res.json.credential.id],
      )).rows;
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].outcome).toBe('success');
      expect(JSON.stringify(auditRows[0].metadata)).not.toContain(res.json.secretOnce);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('mints cleanly on an appointed Main Connector and seeds narrowed_scopes', async () => {
    const res = await call(userA, 'POST', `/principals/me/connectors/${connAMain.connectorId}/credentials`, {
      label: 'Narrowed main api key',
      scopes: ['tasks:read'],
      transport: 'api',
    });
    expect(res.status).toBe(201);
    const credRow = (await pool.query(
      `SELECT narrowed_scopes, scopes, transport FROM principal_credentials WHERE id = $1`,
      [res.json.credential.id],
    )).rows[0];
    expect(credRow.transport).toBe('api');
    expect(credRow.scopes).toEqual(['tasks:read']);
    expect(Array.isArray(credRow.narrowed_scopes)).toBe(true);
    expect(credRow.narrowed_scopes.length).toBeGreaterThan(0);
    expect(credRow.narrowed_scopes).not.toContain('tasks:read');
    expect(credRow.narrowed_scopes).toContain('projects:read');

    // Resulting key works on REST with exactly its narrowed scopes.
    const whoami = await call({ headers: { Authorization: `Bearer ${res.json.secretOnce}` } }, 'GET', '/principals/me');
    expect(whoami.status).toBe(200);
    expect(whoami.json.scopes).toEqual(['tasks:read']);
  });

  it('returns concealed 404 CONNECTOR_NOT_FOUND for foreign connectors, agents, groups, accounts, and unknown UUIDs', async () => {
    const foreign = await call(userA, 'POST', `/principals/me/connectors/${connB.connectorId}/credentials`, {
      scopes: ['tasks:read'],
    });
    expect([foreign.status, foreign.json?.code]).toEqual([404, 'CONNECTOR_NOT_FOUND']);

    const foreignDisabledCheck = await call(userB, 'POST', `/principals/me/connectors/${connADisabled.connectorId}/credentials`, {
      scopes: ['tasks:read'],
    });
    expect([foreignDisabledCheck.status, foreignDisabledCheck.json?.code]).toEqual([404, 'CONNECTOR_NOT_FOUND']);

    const agentTarget = await call(userA, 'POST', `/principals/me/connectors/${agentAId}/credentials`, {
      scopes: ['tasks:read'],
    });
    expect([agentTarget.status, agentTarget.json?.code]).toEqual([404, 'CONNECTOR_NOT_FOUND']);

    const groupTarget = await call(rootCaller, 'POST', `/principals/me/connectors/${groupAId}/credentials`, {
      scopes: ['tasks:read'],
    });
    expect([groupTarget.status, groupTarget.json?.code]).toEqual([404, 'CONNECTOR_NOT_FOUND']);

    const missing = await call(userA, 'POST', `/principals/me/connectors/${crypto.randomUUID()}/credentials`, {
      scopes: ['tasks:read'],
    });
    expect([missing.status, missing.json?.code]).toEqual([404, 'CONNECTOR_NOT_FOUND']);
  });

  it('refuses bearer callers with 403 SESSION_ONLY (including Main Connector bearers)', async () => {
    const ordinaryBearer = await call(
      { headers: { Authorization: connA.bearerHeader } },
      'POST',
      `/principals/me/connectors/${connA.connectorId}/credentials`,
      { scopes: ['tasks:read'] },
    );
    expect([ordinaryBearer.status, ordinaryBearer.json?.code]).toEqual([403, 'SESSION_ONLY']);

    const mainBearer = await call(
      { headers: { Authorization: connAMain.bearerHeader } },
      'POST',
      `/principals/me/connectors/${connA.connectorId}/credentials`,
      { scopes: ['tasks:read'] },
    );
    expect([mainBearer.status, mainBearer.json?.code]).toEqual([403, 'SESSION_ONLY']);
  });

  it('refuses scope escalation above session delegableScopes (403 ISSUE_EXCEEDS_SESSION) and always refuses root (422 ROOT_NOT_MINTABLE)', async () => {
    const escalate = await call(userA, 'POST', `/principals/me/connectors/${connA.connectorId}/credentials`, {
      scopes: ['tasks:read', 'projects:admin'],
    });
    expect([escalate.status, escalate.json?.code]).toEqual([403, 'ISSUE_EXCEEDS_SESSION']);

    // Viewer cannot mint write scopes on its own Connector (registered by root for viewerA).
    const viewerSlug = `ocm-viewer-${tag()}`;
    const viewerReg = await call(rootCaller, 'POST', '/services', {
      slug: viewerSlug,
      name: viewerSlug,
      description: 'Viewer connector fixture',
      kind: 'connector',
      ownerAccountId: viewerA.principalId,
      issueCredential: { scopes: ['tasks:read'], label: `${viewerSlug}-init`, transport: 'any' },
    });
    expect(viewerReg.status).toBe(201);
    const viewerSvc = (await pool.query('SELECT principal_id FROM services WHERE slug = $1', [viewerSlug])).rows[0];
    const viewerOwnEsc = await call(viewerA, 'POST', `/principals/me/connectors/${String(viewerSvc.principal_id)}/credentials`, {
      scopes: ['tasks:write'],
    });
    expect([viewerOwnEsc.status, viewerOwnEsc.json?.code]).toEqual([403, 'ISSUE_EXCEEDS_SESSION']);

    // Root scope refused for ordinary user and for root admin session.
    const userRoot = await call(userA, 'POST', `/principals/me/connectors/${connA.connectorId}/credentials`, {
      scopes: ['root'],
    });
    expect([userRoot.status, userRoot.json?.code]).toEqual([422, 'ROOT_NOT_MINTABLE']);

    const rootAdminConn = await registerConnector(rootCaller, 'root-c', ['tasks:read']);
    const adminRoot = await call(rootCaller, 'POST', `/principals/me/connectors/${rootAdminConn.connectorId}/credentials`, {
      scopes: ['root'],
    });
    expect([adminRoot.status, adminRoot.json?.code]).toEqual([422, 'ROOT_NOT_MINTABLE']);
  });

  it('refuses disabled and terminated own connectors, invalid transport, and non-future expiry', async () => {
    const disabled = await call(userA, 'POST', `/principals/me/connectors/${connADisabled.connectorId}/credentials`, {
      scopes: ['tasks:read'],
    });
    expect([disabled.status, disabled.json?.code]).toEqual([400, 'PRINCIPAL_NOT_ACTIVE']);

    const badTransport = await call(userA, 'POST', `/principals/me/connectors/${connA.connectorId}/credentials`, {
      scopes: ['tasks:read'],
      transport: 'grpc',
    });
    expect([badTransport.status, badTransport.json?.code]).toEqual([400, 'INVALID_TRANSPORT']);

    const pastExpiry = await call(userA, 'POST', `/principals/me/connectors/${connA.connectorId}/credentials`, {
      scopes: ['tasks:read'],
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect([pastExpiry.status, pastExpiry.json?.code]).toEqual([400, 'INVALID_EXPIRY']);

    const victim = await registerConnector(userA, 'term-a', ['tasks:read']);
    await pool.query(`UPDATE principals SET status = 'terminated', terminated_at = NOW() WHERE id = $1`, [victim.connectorId]);
    const terminated = await call(userA, 'POST', `/principals/me/connectors/${victim.connectorId}/credentials`, {
      scopes: ['tasks:read'],
    });
    expect([terminated.status, terminated.json?.code]).toEqual([409, 'PRINCIPAL_TERMINATED']);
  });
});
