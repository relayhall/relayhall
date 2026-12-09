/**
 * Decision Wake Kind v1.1 (E1049, E1058, E1085) — LIVE PostgreSQL 16 integration suite.
 */
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { WebSocket } from 'ws';
import { replayInRolledBackTransaction } from './support/migrationReplay';

const databaseUrl = process.env.RELAYHALL_TEST_DB_URL;
if (!databaseUrl) throw new Error('RELAYHALL_TEST_DB_URL required; this live suite never skips');
const parsed = new URL(databaseUrl);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(database)
  || (!local && !ci)) {
  throw new Error('Refusing a non-disposable database');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_SESSIONS: 'on',
});

const express = require('express');
const { pool } = require('../db/connection');
const routeRegistry = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { taskManagerDB } = require('../services/TaskManagerDB');
const { ConnectorNotificationService } = require('../services/ConnectorNotificationService');
const { ConnectorWakeService, DEFAULT_WAKE_CONFIG } = require('../services/ConnectorWakeService');
const { notificationActionsService } = require('../services/NotificationActionsService');
const { owningAccountViewer } = require('../routes/notifications');

jest.setTimeout(120_000);

const tag = () => 'dw-' + crypto.randomBytes(5).toString('hex');
const FAST = { ...DEFAULT_WAKE_CONFIG, intervalMs: 50, backoffBaseMs: 600, backoffMaxMs: 1200 };
const QUIET_MS = 600;
const MIGRATION_209 = path.join(__dirname, '..', 'migrations', '209_decision_wake.sql');
const MIGRATION_211 = path.join(__dirname, '..', 'migrations', '211_connector_decision_wake_unflag_retire.sql');

let server: http.Server;
let origin: string;
let wake: any;
let notifications: any;
let webhookServer: http.Server;
let webhookOrigin: string;
const receivedWebhooks: Array<{ path: string; body: any }> = [];
const sockets: WebSocket[] = [];
const inbox = new Map<WebSocket, any[]>();

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface ConnPack {
  principalId: string;
  serviceId: string;
  slug: string;
  revision: string;
  authorization: string;
  headers: Record<string, string>;
}

async function makeHuman(role: 'admin' | 'user', label: string): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id::text AS id`,
    [`dw-${label}-${tag()}`, role],
  );
  const principalId = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerPublishedConnector(owner: Caller, label: string, scopes = ['tasks:read', 'tasks:write', 'projects:read', 'principals:read', 'services:read']): Promise<ConnPack> {
  const slug = `dw-conn-${label}-${tag()}`;
  const reg = await serviceRegistry.register({
    slug,
    name: `DW Connector ${label}`,
    kind: 'connector',
    ownerAccountId: owner.principalId,
    descriptor: {
      options: [],
      telemetry: { tier: 'full', products: ['claude-code'] },
    },
  }, owner.principalId);
  const row = await pool.query('SELECT principal_id::text AS principal_id FROM services WHERE id = $1', [reg.id]);
  const principalId = String(row.rows[0].principal_id);
  const cred = await principalService.issueCredential({
    principalId,
    scopes,
    label: `cred-${label}-${tag()}`,
    transport: 'any',
  }, { principalId: owner.principalId, handle: owner.label, authMethod: 'session' });
  const authorization = `Bearer ${cred.fullKey}`;
  return {
    principalId,
    serviceId: reg.id,
    slug,
    revision: reg.revision,
    authorization,
    headers: { Authorization: authorization },
  };
}

async function api(who: { headers: Record<string, string> }, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json };
}

async function openWs(authorization: string, query: string): Promise<WebSocket> {
  const wsUrl = origin.replace('http://', 'ws://') + `/events/ws?${query}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Authorization: authorization } });
    sockets.push(ws);
    inbox.set(ws, []);
    ws.on('message', (data) => {
      inbox.get(ws)!.push(JSON.parse(data.toString()));
    });
    ws.on('error', () => undefined);
    const t = setTimeout(() => reject(new Error('WS upgrade timed out')), 10000);
    ws.once('open', () => { clearTimeout(t); resolve(ws); });
    ws.once('unexpected-response', (_req, res) => { clearTimeout(t); res.resume(); reject(new Error(`WS refused ${res.statusCode}`)); });
  });
}

async function until<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 15000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The CI database is shared by every live gate step of a job, and earlier steps leave pending
// approvals behind (127 on ci-full 9439). A deciding Account that is an admin has all of them in
// its owner queue, so a newly flagged Connector would be rung for each one: they fill its wake
// slots (maxPendingPerEndpoint) and the frame for this test's own approval waits behind them,
// for longer the more there are. Record those approvals as already rung for the test's own
// fresh Connector before its socket opens - the state a Connector is in after it has been rung
// and has acknowledged - so every frame the test waits for is about its own approval. Only rows
// for the test's new Connector are written; nothing else in the shared database is touched.
async function settlePreexistingDecisions(conn: ConnPack, decidingAccountId: string): Promise<number> {
  const r = await pool.query(
    `INSERT INTO decision_wake_deliveries (
       approval_id, recipient_service_id, recipient_principal_id, deciding_account_principal_id,
       wake_id, status, acknowledged_at, settled_at)
     SELECT a.id, $1, $2, $3, gen_random_uuid(), 'acknowledged', NOW(), NOW()
       FROM approvals a
      WHERE a.status = 'pending'
     ON CONFLICT (approval_id, recipient_principal_id) DO NOTHING`,
    [conn.serviceId, conn.principalId, decidingAccountId],
  );
  return r.rowCount ?? 0;
}
const decisionFrames = (ws: WebSocket, approvalId?: string) =>
  (inbox.get(ws) ?? []).filter((f) => f.kind === 'decision' && (!approvalId || f.id === approvalId));

function mountServer(customWake?: any): Promise<{ server: http.Server; origin: string; wake: any; notifications: any }> {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  routeRegistry.registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  const srv = http.createServer(app);
  const w = customWake ?? new ConnectorWakeService(pool, FAST);
  const n = new ConnectorNotificationService(srv, 50, w);
  w.start();
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as any).port;
      resolve({ server: srv, origin: `http://127.0.0.1:${p}`, wake: w, notifications: n });
    });
  });
}

beforeAll(async () => {
  const wbApp = express();
  wbApp.use(express.json());
  wbApp.post('/hook', (req: any, res: any) => {
    receivedWebhooks.push({ path: req.path, body: req.body });
    res.json({ ok: true });
  });
  webhookServer = http.createServer(wbApp);
  await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
  webhookOrigin = `http://127.0.0.1:${(webhookServer.address() as any).port}`;

  const started = await mountServer();
  server = started.server;
  origin = started.origin;
  wake = started.wake;
  notifications = started.notifications;
});

afterEach(() => {
  for (const ws of sockets.splice(0)) ws.terminate();
  inbox.clear();
});

afterAll(async () => {
  await wake?.stopAndDrain();
  notifications?.shutdown();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (webhookServer) await new Promise<void>((r) => webhookServer.close(() => r()));
  await pool.end();
});

describe('1. Migration 209 idempotency & F9 constraint coordination', () => {
  test('209_decision_wake.sql replays cleanly twice and admits both service and approval in feed_events', async () => {
    const sql = fs.readFileSync(MIGRATION_209, 'utf8');
    await replayInRolledBackTransaction(pool, 'decisionWakeLive 209_decision_wake.sql twice', async (client) => {
      await client.query(sql);
      await client.query(sql);

      const con = await client.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'feed_events'::regclass AND conname = 'feed_events_object_type_check'`,
      );
      expect(con.rows[0].def).toContain("'service'");
      expect(con.rows[0].def).toContain("'approval'");

      await client.query(
        `INSERT INTO feed_events (name, object_type, object_id, payload)
         VALUES ('service.updated', 'service', gen_random_uuid(), '{}'::jsonb),
                ('approval.requested', 'approval', gen_random_uuid(), '{}'::jsonb)`,
      );
      await client.query('SAVEPOINT bogus_check');
      await expect(client.query(
        `INSERT INTO feed_events (name, object_type, object_id, payload)
         VALUES ('bogus.event', 'bogus', gen_random_uuid(), '{}'::jsonb)`,
      )).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT bogus_check');
    });
  });
});

describe('2. Owner-plane flag custody & transactional single-flag enforcement', () => {
  test('strictly root login session + single-use step-up, max 1 flagged Connector per Account sequentially and concurrently', async () => {
    const rootOwner = await makeHuman('admin', 'root-custody');
    const regularUser = await makeHuman('user', 'user-custody');
    const c1 = await registerPublishedConnector(rootOwner, 'c1');
    const c2 = await registerPublishedConnector(rootOwner, 'c2');
    const connBearerRes = await api(c1, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: 'any',
    }, { 'If-Match': c1.revision });
    expect(connBearerRes.status).toBe(403);

    const userStepUp = await stepUpService.mint(regularUser.principalId, 'service.decision_wake.set', c1.serviceId, 'password');
    const userRes = await api(regularUser, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: userStepUp.token,
    }, { 'If-Match': c1.revision });
    expect([403, 404]).toContain(userRes.status);

    const noStepUp = await api(rootOwner, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
    }, { 'If-Match': c1.revision });
    expect(noStepUp.status).toBe(403);
    expect(noStepUp.json.code).toBe('STEP_UP_REQUIRED');
    expect(noStepUp.json.stepUp).toMatchObject({
      action: 'service.decision_wake.set',
      targetId: c1.serviceId.toLowerCase(),
    });

    const plainSvc = await serviceRegistry.register({
      slug: `plain-svc-${tag()}`, name: 'Plain', kind: 'service',
    }, rootOwner.principalId);
    const plainStepUp = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', plainSvc.id, 'password');
    const plainRes = await api(rootOwner, 'PATCH', `/services/${plainSvc.id}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: plainStepUp.token,
    }, { 'If-Match': plainSvc.revision });
    expect(plainRes.status).toBe(422);

    const su1 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c1.serviceId, 'password');
    const ok1 = await api(rootOwner, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: su1.token,
    }, { 'If-Match': c1.revision });
    expect(ok1.status).toBe(200);
    expect(ok1.json.service.decisionWakeEnabled).toBe(true);

    const replay = await api(rootOwner, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: false,
      stepUpToken: su1.token,
    }, { 'If-Match': ok1.json.service.revision });
    expect(replay.status).toBe(403);
    expect(replay.json.code).toBe('STEP_UP_REQUIRED');

    const su2 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c2.serviceId, 'password');
    const conflict = await api(rootOwner, 'PATCH', `/services/${c2.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: su2.token,
    }, { 'If-Match': c2.revision });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe('DECISION_WAKE_CONNECTOR_ALREADY_FLAGGED');

    const suOff = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c1.serviceId, 'password');
    const offRes = await api(rootOwner, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: false,
      stepUpToken: suOff.token,
    }, { 'If-Match': ok1.json.service.revision });
    expect(offRes.status).toBe(200);

    const suRace1 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c1.serviceId, 'password');
    const suRace2 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c2.serviceId, 'password');
    const [r1, r2] = await Promise.all([
      api(rootOwner, 'PATCH', `/services/${c1.serviceId}/owner-plane`, { decisionWakeEnabled: true, stepUpToken: suRace1.token }, { 'If-Match': offRes.json.service.revision }),
      api(rootOwner, 'PATCH', `/services/${c2.serviceId}/owner-plane`, { decisionWakeEnabled: true, stepUpToken: suRace2.token }, { 'If-Match': c2.revision }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
  });
});

describe('3. One recipient rule, subtree exclusion, zero approval webhooks, receipt audit & restart dedup', () => {
  test('proves positive wake, subtree self-decider negative, unflagged/wake2 exclusion, 0 webhooks, audit receipt & restart dedup', async () => {
    const rootDecider = await makeHuman('admin', 'decider');
    const requesterAccount = await makeHuman('user', 'requester');

    const decFlagged = await registerPublishedConnector(rootDecider, 'dec-flagged');
    const decUnflagged = await registerPublishedConnector(rootDecider, 'dec-unflagged');
    const reqFlagged = await registerPublishedConnector(requesterAccount, 'req-flagged');

    const suDec = await stepUpService.mint(rootDecider.principalId, 'service.decision_wake.set', decFlagged.serviceId, 'password');
    const flagDec = await api(rootDecider, 'PATCH', `/services/${decFlagged.serviceId}/owner-plane`, {
      decisionWakeEnabled: true, stepUpToken: suDec.token,
    }, { 'If-Match': decFlagged.revision });
    expect(flagDec.status).toBe(200);
    await settlePreexistingDecisions(decFlagged, rootDecider.principalId);

    const reqConnectorMintOwner = await makeHuman('admin', 'req-flag-setter');
    const suReq = await stepUpService.mint(reqConnectorMintOwner.principalId, 'service.decision_wake.set', reqFlagged.serviceId, 'password');
    const flagReq = await api(reqConnectorMintOwner, 'PATCH', `/services/${reqFlagged.serviceId}/owner-plane`, {
      decisionWakeEnabled: true, stepUpToken: suReq.token,
    }, { 'If-Match': reqFlagged.revision });
    expect(flagReq.status).toBe(200);

    await pool.query(`INSERT INTO notification_endpoints (principal_id, kind, target, enabled) VALUES ($1, 'webhook', $2, TRUE), ($3, 'webhook', $2, TRUE)`,
      [rootDecider.principalId, `${webhookOrigin}/hook`, requesterAccount.principalId]);

    const rootProj = await pool.query(
      `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2, 'private') RETURNING id::text AS id`,
      [`dw-root-proj-${tag()}`, rootDecider.principalId],
    );
    const rootTask = await taskManagerDB.createTask({
      title: `dw-root-task-${tag()}`,
      projectId: String(rootProj.rows[0].id),
      ownerPrincipalId: rootDecider.principalId,
    }, { principalId: rootDecider.principalId, handle: rootDecider.label, authMethod: 'session' });
    const rootTask2 = await taskManagerDB.createTask({
      title: `dw-root-task2-${tag()}`,
      projectId: String(rootProj.rows[0].id),
      ownerPrincipalId: rootDecider.principalId,
    }, { principalId: rootDecider.principalId, handle: rootDecider.label, authMethod: 'session' });

    const wsDec3 = await openWs(decFlagged.authorization, 'cursor=0&wake=3');
    const wsDec2 = await openWs(decFlagged.authorization, 'cursor=0&wake=2');
    const wsUnflagged3 = await openWs(decUnflagged.authorization, 'cursor=0&wake=3');
    const wsReq3 = await openWs(reqFlagged.authorization, 'cursor=0&wake=3');
    for (const ws of [wsDec3, wsDec2, wsUnflagged3, wsReq3]) {
      await until(() => (inbox.get(ws) ?? []).find((f) => f.type === 'wake.status' && f.enabled === true));
    }

    const filedExt = await api(reqFlagged, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'grant.rows',
      granteePrincipalId: requesterAccount.principalId,
      change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [rootTask.id], verbs: ['read'] }] },
      reason: 'Decision wake live test: request read access on task for decider verification.',
    });
    expect(filedExt.status).toBe(202);
    const extApprovalId = String(filedExt.json.approval.id);

    const frame = await until(() => decisionFrames(wsDec3, extApprovalId)[0]);
    expect(frame).toEqual({ kind: 'decision', id: extApprovalId });
    expect(Object.keys(frame).sort()).toEqual(['id', 'kind']);

    const feedHeadBefore = await pool.query(`SELECT COALESCE(MAX(cursor), 0)::text AS c FROM feed_events`);
    const feedCursorBefore = String(feedHeadBefore.rows[0].c);
    await pool.query(
      `INSERT INTO feed_events (name, object_type, object_id, actor_principal_id, payload)
       VALUES ('approval.requested', 'approval', $1, $2, '{}'::jsonb)`,
      [extApprovalId, reqFlagged.principalId],
    );
    const bearerFeed = await api(decFlagged, 'GET', `/events?cursor=${feedCursorBefore}&limit=200`);
    expect(bearerFeed.status).toBe(200);
    expect(bearerFeed.json.events.some((e: any) => e.objectType === 'approval')).toBe(false);
    const sessionFeed = await api(rootDecider, 'GET', `/events?cursor=${feedCursorBefore}&limit=200`);
    expect(sessionFeed.status).toBe(200);
    expect(sessionFeed.json.events.some((e: any) => e.objectType === 'approval' && e.objectId === extApprovalId)).toBe(true);

    wsDec3.send(JSON.stringify({ type: 'wake.ack', kind: 'decision', id: extApprovalId }));
    const ackAudit = await until(async () => {
      const r = await pool.query(
        `SELECT * FROM audit_events WHERE resource_type = 'approval' AND resource_id = $1 AND action = 'connector.wake.acknowledged'`,
        [extApprovalId],
      );
      return r.rows[0];
    });
    expect(ackAudit.outcome).toBe('success');
    expect(ackAudit.metadata).toMatchObject({
      wakeKind: 'decision',
      approvalId: extApprovalId,
      serviceId: decFlagged.serviceId,
      connectorPrincipalId: decFlagged.principalId,
      decidingAccountPrincipalId: rootDecider.principalId,
      outcome: 'acknowledged',
      fallback: null,
    });
    const streamRows = await pool.query(`SELECT count(*)::int AS n FROM task_stream_entries WHERE metadata->>'approvalId' = $1`, [extApprovalId]);
    expect(streamRows.rows[0].n).toBe(0);

    // Same-Account self-decider NEGATIVE test (Connector itself & child Agent)
    const selfMint = await api(decFlagged, 'POST', '/delegation/agent-mints', {
      targetTaskId: rootTask.id,
      requestedScopes: ['tasks:read'],
      reason: 'Self-decider negative test: flagged connector itself is the requester.',
    });
    expect(selfMint.status).toBe(202);
    const selfApprovalId = String(selfMint.json.approval.id);

    const childAgentRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, bound_task_role, own_expression)
       VALUES ('agent', $1, $1, 'active', $2, $3, 'implementer', $4::jsonb) RETURNING id::text AS id`,
      [`dw-agent-${tag()}`, decFlagged.principalId, rootTask.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    );
    const childAgentId = String(childAgentRes.rows[0].id);
    const childCred = await principalService.issueCredential({
      principalId: childAgentId,
      scopes: ['tasks:read', 'projects:read', 'principals:read'],
      label: `agent-cred-${tag()}`,
      transport: 'any',
    }, { principalId: rootDecider.principalId, handle: rootDecider.label, authMethod: 'session' });
    const childCaller = { headers: { Authorization: `Bearer ${childCred.fullKey}` } };
    const agentFiled = await api(childCaller, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'grant.rows',
      granteePrincipalId: requesterAccount.principalId,
      change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [rootTask.id], verbs: ['read'] }] },
      reason: 'Self-decider subtree negative test: child agent under flagged connector is the requester.',
    });
    expect(agentFiled.status).toBe(202);
    const agentApprovalId = String(agentFiled.json.approval.id);

    const ownerQueueRes = await api(decFlagged, 'GET', '/notifications/actions/owner');
    expect(ownerQueueRes.status).toBe(200);
    const queuedApprovalIds = ownerQueueRes.json.items
      .filter((i: any) => i.kind === 'decision')
      .map((i: any) => i.object.id);
    expect(queuedApprovalIds).toContain(selfApprovalId);
    expect(queuedApprovalIds).toContain(agentApprovalId);

    // Unflagged sibling Connector under rootDecider files -> decFlagged SHOULD ring
    const siblingFiled = await api(decUnflagged, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'grant.rows',
      granteePrincipalId: requesterAccount.principalId,
      change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [rootTask2.id], verbs: ['read'] }] },
      reason: 'Sibling unflagged connector files request: deciding Account flagged workstation connector should ring.',
    });
    expect(siblingFiled.status).toBe(202);
    const siblingApprovalId = String(siblingFiled.json.approval.id);
    await until(() => decisionFrames(wsDec3, siblingApprovalId)[0]);

    await pause(QUIET_MS);
    expect(decisionFrames(wsDec2)).toEqual([]);
    expect(decisionFrames(wsUnflagged3)).toEqual([]);
    expect(decisionFrames(wsReq3)).toEqual([]);
    expect(decisionFrames(wsDec3, selfApprovalId)).toEqual([]);
    expect(decisionFrames(wsDec3, agentApprovalId)).toEqual([]);

    const excludedDeliveries = await pool.query(
      `SELECT count(*)::int AS n FROM decision_wake_deliveries WHERE approval_id = ANY($1::uuid[])`,
      [[selfApprovalId, agentApprovalId]],
    );
    expect(excludedDeliveries.rows[0].n).toBe(0);

    const decideSu = await stepUpService.mint(rootDecider.principalId, 'approval.decide', extApprovalId, 'password');
    const approved = await api(rootDecider, 'POST', `/approvals/${extApprovalId}/approve`, { stepUpToken: decideSu.token });
    expect(approved.status).toBe(200);
    await pause(150);
    expect(receivedWebhooks).toEqual([]);

    // Restart deduplication proof
    for (const ws of sockets.splice(0)) ws.terminate();
    inbox.clear();
    await wake.stopAndDrain();
    notifications.shutdown();
    await new Promise<void>((r) => server.close(() => r()));

    const restarted = await mountServer();
    server = restarted.server;
    origin = restarted.origin;
    wake = restarted.wake;
    notifications = restarted.notifications;

    const wsAfterRestart = await openWs(decFlagged.authorization, 'cursor=0&wake=3');
    await until(() => (inbox.get(wsAfterRestart) ?? []).find((f) => f.type === 'wake.status' && f.enabled === true));
    await pause(QUIET_MS);

    expect(decisionFrames(wsAfterRestart, extApprovalId)).toEqual([]);
    expect(decisionFrames(wsAfterRestart, siblingApprovalId)).toEqual([]);

    const afterRestartFiled = await api(reqFlagged, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'grant.rows',
      granteePrincipalId: requesterAccount.principalId,
      change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [rootTask.id], verbs: ['write'] }] },
      reason: 'Post-restart decision wake check: brand-new pending approval should ring once.',
    });
    expect(afterRestartFiled.status).toBe(202);
    const afterId = String(afterRestartFiled.json.approval.id);
    expect(await until(() => decisionFrames(wsAfterRestart, afterId)[0])).toEqual({ kind: 'decision', id: afterId });
  });

  test('unacknowledged in-flight decision wake settles as superseded when approved before ack, and review Tasks keep verify wakes only (Q1=B)', async () => {
    const rootDecider = await makeHuman('admin', 'sup-decider');
    const requesterAccount = await makeHuman('user', 'sup-requester');
    const decFlagged = await registerPublishedConnector(rootDecider, 'sup-dec-flagged');
    const reqConn = await registerPublishedConnector(requesterAccount, 'sup-req');

    const su = await stepUpService.mint(rootDecider.principalId, 'service.decision_wake.set', decFlagged.serviceId, 'password');
    expect((await api(rootDecider, 'PATCH', `/services/${decFlagged.serviceId}/owner-plane`, {
      decisionWakeEnabled: true, stepUpToken: su.token,
    }, { 'If-Match': decFlagged.revision })).status).toBe(200);
    await settlePreexistingDecisions(decFlagged, rootDecider.principalId);

    const proj = await pool.query(
      `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2, 'private') RETURNING id::text AS id`,
      [`dw-sup-proj-${tag()}`, rootDecider.principalId],
    );
    const task = await taskManagerDB.createTask({
      title: `dw-sup-task-${tag()}`,
      projectId: String(proj.rows[0].id),
      ownerPrincipalId: rootDecider.principalId,
    }, { principalId: rootDecider.principalId, handle: rootDecider.label, authMethod: 'session' });

    const ws = await openWs(decFlagged.authorization, 'cursor=0&wake=3');
    await until(() => (inbox.get(ws) ?? []).find((f) => f.type === 'wake.status' && f.enabled === true));

    const filed = await api(reqConn, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'grant.rows',
      granteePrincipalId: requesterAccount.principalId,
      change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [task.id], verbs: ['read'] }] },
      reason: 'Superseded withdrawal test: approve before connector sends wake.ack.',
    });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.json.approval.id);

    // Wait for frame to arrive, do NOT ack it; approve immediately
    await until(() => decisionFrames(ws, approvalId)[0]);
    const decideSu = await stepUpService.mint(rootDecider.principalId, 'approval.decide', approvalId, 'password');
    expect((await api(rootDecider, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken: decideSu.token })).status).toBe(200);

    const supAudit = await until(async () => {
      const r = await pool.query(
        `SELECT * FROM audit_events WHERE resource_type = 'approval' AND resource_id = $1 AND action = 'connector.wake.superseded'`,
        [approvalId],
      );
      return r.rows[0];
    });
    expect(supAudit.metadata).toMatchObject({ wakeKind: 'decision', approvalId, outcome: 'superseded', fallback: 'owner-queue-poll' });

    // Q1=B: moving a Task to 'review' emits zero kind:'decision' frames on ?wake=3
    await pool.query(`UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1`, [task.id, rootDecider.principalId]);
    await pause(QUIET_MS);
    expect(decisionFrames(ws, task.id)).toEqual([]);
  });

  test('paired >200 pending decisions (a72cdc30): rings the newest request at 199, 200 and 201 pending decisions while dashboard owner list keeps 200 oldest-first cap', async () => {
    const rootDecider = await makeHuman('admin', 'cap200-decider');
    const requesterAccount = await makeHuman('user', 'cap200-requester');
    const decFlagged = await registerPublishedConnector(rootDecider, 'cap200-dec-flagged');
    const reqConn = await registerPublishedConnector(requesterAccount, 'cap200-req');
    const histReqConn = await registerPublishedConnector(requesterAccount, 'cap200-hist-req');

    const su = await stepUpService.mint(rootDecider.principalId, 'service.decision_wake.set', decFlagged.serviceId, 'password');
    expect((await api(rootDecider, 'PATCH', `/services/${decFlagged.serviceId}/owner-plane`, {
      decisionWakeEnabled: true, stepUpToken: su.token,
    }, { 'If-Match': decFlagged.revision })).status).toBe(200);

    const proj = await pool.query(
      `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2, 'private') RETURNING id::text AS id`,
      [`dw-cap-proj-${tag()}`, rootDecider.principalId],
    );
    const mkCapTask = async (n: number) => taskManagerDB.createTask({
      title: `dw-cap-task-${n}-${tag()}`,
      projectId: String(proj.rows[0].id),
      ownerPrincipalId: rootDecider.principalId,
    }, { principalId: rootDecider.principalId, handle: rootDecider.label, authMethod: 'session' });
    const task = await mkCapTask(199);
    const task200 = await mkCapTask(200);
    const task201 = await mkCapTask(201);

    const credRow = await pool.query(
      `SELECT id::text AS id FROM principal_credentials WHERE principal_id = $1 AND revoked_at IS NULL LIMIT 1`,
      [histReqConn.principalId],
    );
    const histCredId = String(credRow.rows[0].id);

    const seededIds: string[] = [];
    const createdApprovalIds: string[] = [];
    try {
      const rootAccountViewer = await owningAccountViewer({
        delegationLinks: [
          { principalId: decFlagged.principalId, kind: 'service', parentPrincipalId: rootDecider.principalId, legacyIdentity: false },
          { principalId: rootDecider.principalId, kind: 'human', parentPrincipalId: null, legacyIdentity: false },
        ],
      });
      const preexisting = (await notificationActionsService.openOwnerDecisionIds(rootAccountViewer)).length;
      const seedCount = Math.max(0, 198 - preexisting);
      if (seedCount > 0) {
        const seeded = await pool.query(
          `INSERT INTO approvals (
             kind, requester_principal_id, requesting_credential_id, target_task_id,
             requested_scopes, requested_rules, requested_role, pending_expires_at, requested_at
           )
           SELECT 'agent-mint', $1::uuid, $2::uuid, $3::uuid,
                  '["tasks:read"]'::jsonb, '[]'::jsonb, 'implementer',
                  NOW() + interval '1 day',
                  NOW() - ((n + 60) * interval '1 second')
             FROM generate_series(1, $4) AS n
           RETURNING id::text AS id`,
          [histReqConn.principalId, histCredId, task.id, seedCount],
        );
        seededIds.push(...seeded.rows.map((r: any) => String(r.id)));
      }
      await settlePreexistingDecisions(decFlagged, rootDecider.principalId);

      const ws = await openWs(decFlagged.authorization, 'cursor=0&wake=3');
      await until(() => (inbox.get(ws) ?? []).find((f) => f.type === 'wake.status' && f.enabled === true));

      const fileAndAssert = async (expectedCountAtOrAbove: number, targetTaskId: string, expectCapped: boolean) => {
        const filed = await api(reqConn, 'POST', '/delegation/access-requests', {
          kind: 'change',
          targetType: 'grant.rows',
          granteePrincipalId: requesterAccount.principalId,
          change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [targetTaskId], verbs: ['read'] }] },
          reason: `Decision wake cap test (${expectedCountAtOrAbove} pending decisions): newest request must ring.`,
        });
        expect(filed.status).toBe(202);
        const approvalId = String(filed.json.approval.id);
        createdApprovalIds.push(approvalId);

        // Dashboard owner queue preserves oldest-first ACTIONS_KIND_CAP = 200 and flags capped above 200.
        const ownerQueueRes = await api(decFlagged, 'GET', '/notifications/actions/owner');
        expect(ownerQueueRes.status).toBe(200);
        const queuedDecisionIds = ownerQueueRes.json.items
          .filter((i: any) => i.kind === 'decision')
          .map((i: any) => i.object.id);
        if (expectCapped) {
          expect(ownerQueueRes.json.capped.decision).toBe(true);
          expect(queuedDecisionIds).not.toContain(approvalId);
        } else {
          expect(ownerQueueRes.json.capped.decision).toBe(false);
          expect(queuedDecisionIds).toContain(approvalId);
        }

        // Decision wake rings the Connector regardless of the 200-item dashboard cap (199, 200, and 201).
        const frame = await until(() => decisionFrames(ws, approvalId)[0]);
        expect(frame).toEqual({ kind: 'decision', id: approvalId });
        return approvalId;
      };

      // 199 pending decisions
      const id199 = await fileAndAssert(199, task.id, preexisting >= 199);
      // 200 pending decisions
      const id200 = await fileAndAssert(200, task200.id, preexisting >= 200);
      // 201 pending decisions (strictly > 200)
      const id201 = await fileAndAssert(201, task201.id, true);

      expect([id199, id200, id201].every(Boolean)).toBe(true);
      const approve201 = await stepUpService.mint(rootDecider.principalId, 'approval.decide', id201, 'password');
      expect((await api(rootDecider, 'POST', `/approvals/${id201}/approve`, { stepUpToken: approve201.token })).status).toBe(200);
    } finally {
      if (seededIds.length > 0) {
        await pool.query(`DELETE FROM decision_wake_deliveries WHERE approval_id = ANY($1::uuid[])`, [seededIds]);
        await pool.query(`DELETE FROM approvals WHERE id = ANY($1::uuid[])`, [seededIds]);
      }
    }
  });

  test('head-of-line fix (973d4fa9): >64 un-acked decisions on a silent Connector never block a new decision past maxPendingPerEndpoint', async () => {
    const customWake = new ConnectorWakeService(pool, {
      ...DEFAULT_WAKE_CONFIG,
      intervalMs: 50,
      backoffBaseMs: 10_000,
      backoffMaxMs: 10_000,
    });
    const custom = await mountServer(customWake);
    const localApi = async (who: { headers: Record<string, string> }, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}) => {
      const res = await fetch(`${custom.origin}${routePath}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, json };
    };
    const localOpenWs = (authorization: string, query: string): Promise<WebSocket> => {
      const wsUrl = custom.origin.replace('http://', 'ws://') + `/events/ws?${query}`;
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { Authorization: authorization } });
        sockets.push(ws);
        inbox.set(ws, []);
        ws.on('message', (data) => {
          inbox.get(ws)!.push(JSON.parse(data.toString()));
        });
        ws.on('error', () => undefined);
        const t = setTimeout(() => reject(new Error('WS upgrade timed out')), 10000);
        ws.once('open', () => { clearTimeout(t); resolve(ws); });
        ws.once('unexpected-response', (_req, res) => { clearTimeout(t); res.resume(); reject(new Error(`WS refused ${res.statusCode}`)); });
      });
    };

    const seededIds: string[] = [];
    const createdApprovalIds: string[] = [];
    try {
      const rootDecider = await makeHuman('admin', 'hol-decider');
      const requesterAccount = await makeHuman('user', 'hol-requester');
      const decFlagged = await registerPublishedConnector(rootDecider, 'hol-dec-flagged');
      const reqConn = await registerPublishedConnector(requesterAccount, 'hol-req');
      const histReqConn = await registerPublishedConnector(requesterAccount, 'hol-hist-req');

      const su = await stepUpService.mint(rootDecider.principalId, 'service.decision_wake.set', decFlagged.serviceId, 'password');
      expect((await localApi(rootDecider, 'PATCH', `/services/${decFlagged.serviceId}/owner-plane`, {
        decisionWakeEnabled: true, stepUpToken: su.token,
      }, { 'If-Match': decFlagged.revision })).status).toBe(200);

      await settlePreexistingDecisions(decFlagged, rootDecider.principalId);

      const proj = await pool.query(
        `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2, 'private') RETURNING id::text AS id`,
        [`dw-hol-proj-${tag()}`, rootDecider.principalId],
      );
      const task = await taskManagerDB.createTask({
        title: `dw-hol-task-${tag()}`,
        projectId: String(proj.rows[0].id),
        ownerPrincipalId: rootDecider.principalId,
      }, { principalId: rootDecider.principalId, handle: rootDecider.label, authMethod: 'session' });

      const credRow = await pool.query(
        `SELECT id::text AS id FROM principal_credentials WHERE principal_id = $1 AND revoked_at IS NULL LIMIT 1`,
        [histReqConn.principalId],
      );
      const histCredId = String(credRow.rows[0].id);

      // Seed 70 (> 64 maxPendingPerEndpoint) old pending approvals and never send wake.ack from decFlagged.
      const seeded = await pool.query(
        `INSERT INTO approvals (
           kind, requester_principal_id, requesting_credential_id, target_task_id,
           requested_scopes, requested_rules, requested_role, pending_expires_at, requested_at
         )
         SELECT 'agent-mint', $1::uuid, $2::uuid, $3::uuid,
                '["tasks:read"]'::jsonb, '[]'::jsonb, 'implementer',
                NOW() + interval '1 day',
                NOW() - ((n + 10) * interval '1 second')
           FROM generate_series(1, 70) AS n
         RETURNING id::text AS id`,
        [histReqConn.principalId, histCredId, task.id],
      );
      seededIds.push(...seeded.rows.map((r: any) => String(r.id)));

      const silentWs = await localOpenWs(decFlagged.authorization, 'cursor=0&wake=3');
      await until(() => (inbox.get(silentWs) ?? []).find((f) => f.type === 'wake.status' && f.enabled === true));

      // Silent Connector receives the newest 64 frames, holds all 64 slots un-acked, and never exceeds 64.
      await until(() => {
        const distinctIds = new Set(decisionFrames(silentWs).map((f) => f.id));
        return distinctIds.size >= 64 ? distinctIds : undefined;
      }, 10_000);
      const inFlightBefore = customWake.pendingDecisionWakes().filter((w: any) => w.serviceId === decFlagged.serviceId);
      expect(inFlightBefore).toHaveLength(64);

      // While all 64 slots are filled with un-acked frames (10s backoff!), file brand-new approval #71.
      const filedNew = await localApi(reqConn, 'POST', '/delegation/access-requests', {
        kind: 'change',
        targetType: 'grant.rows',
        granteePrincipalId: requesterAccount.principalId,
        change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [task.id], verbs: ['read'] }] },
        reason: '973d4fa9 head-of-line fix: new decision arrives immediately despite 64 un-acked silent frames.',
      });
      expect(filedNew.status).toBe(202);
      const newApprovalId = String(filedNew.json.approval.id);
      createdApprovalIds.push(newApprovalId);

      // Must arrive well before the 10s retry backoff (proving immediate preemption, not 4-attempt drain).
      const newFrame = await until(() => decisionFrames(silentWs, newApprovalId)[0], 3000);
      expect(newFrame).toEqual({ kind: 'decision', id: newApprovalId });
      expect(customWake.pendingDecisionWakes().filter((w: any) => w.serviceId === decFlagged.serviceId).length).toBeLessThanOrEqual(64);

      // The preempted oldest un-acked wake settled cleanly as 'unanswered' in audit_events + decision_wake_deliveries.
      const unansweredAudit = await until(async () => {
        const r = await pool.query(
          `SELECT resource_id, metadata FROM audit_events
            WHERE resource_type = 'approval'
              AND resource_id = ANY($1::text[])
              AND action = 'connector.wake.unanswered'
            LIMIT 1`,
          [seededIds],
        );
        return r.rows[0];
      }, 3000);
      expect(unansweredAudit.metadata).toMatchObject({
        wakeKind: 'decision',
        outcome: 'unanswered',
        fallback: 'owner-queue-poll',
      });
      const settledRow = await pool.query(
        `SELECT status FROM decision_wake_deliveries WHERE approval_id = $1::uuid AND recipient_principal_id = $2::uuid`,
        [unansweredAudit.resource_id, decFlagged.principalId],
      );
      expect(settledRow.rows[0]?.status).toBe('unanswered');
    } finally {
      for (const ws of sockets.splice(0)) ws.terminate();
      inbox.clear();
      await custom.wake.stopAndDrain();
      custom.notifications.shutdown();
      await new Promise<void>((r) => custom.server.close(() => r()));
      const cleanIds = [...seededIds, ...createdApprovalIds];
      if (cleanIds.length > 0) {
        await pool.query(`DELETE FROM decision_wake_deliveries WHERE approval_id = ANY($1::uuid[])`, [cleanIds]);
        await pool.query(`DELETE FROM approvals WHERE id = ANY($1::uuid[])`, [cleanIds]);
      }
    }
  });
});


describe('4. E1112 Connector Unflag & Retire Follow-Up (migration 211 + routes + change requests)', () => {
  test('migration 211 is idempotent, backfills stray retired flags, enforces retired CHECK, and auto-unflags on status=retired even with disabled parent Account', async () => {
    const sql211 = fs.readFileSync(MIGRATION_211, 'utf8');
    await replayInRolledBackTransaction(pool, 'decisionWakeLive 211_connector_decision_wake_unflag_retire.sql', async (client) => {
      await client.query(sql211);
      await client.query(sql211);

      const ownerRes = await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, $1, 'active', 'admin') RETURNING id::text AS id`,
        [`dw-211-owner-${tag()}`],
      );
      const ownerId = String(ownerRes.rows[0].id);
      const connRes = await client.query(
        `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id)
         VALUES ('service', $1, $1, 'active', $2) RETURNING id::text AS id`,
        [`dw-211-conn-${tag()}`, ownerId],
      );
      const connId = String(connRes.rows[0].id);
      const svcRes = await client.query(
        `INSERT INTO services (slug, name, kind, status, principal_id, decision_wake_enabled)
         VALUES ($1, $1, 'connector', 'published', $2, TRUE) RETURNING id::text AS id, decision_wake_account_principal_id::text AS acct`,
        [`dw-211-svc-${tag()}`, connId],
      );
      expect(svcRes.rows[0].acct).toBe(ownerId);

      // Disable the parent Account, then retire the service directly via SQL -> trigger must auto-unflag instead of throwing!
      await client.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [ownerId]);
      const retRes = await client.query(
        `UPDATE services SET status = 'retired' WHERE id = $1 RETURNING status, decision_wake_enabled, decision_wake_account_principal_id`,
        [svcRes.rows[0].id],
      );
      expect(retRes.rows[0]).toEqual({
        status: 'retired',
        decision_wake_enabled: false,
        decision_wake_account_principal_id: null,
      });

      // Negative: enabling decision_wake_enabled on an already-retired service is rejected by trigger/CHECK.
      await client.query('SAVEPOINT retired_flag_neg');
      await expect(client.query(
        `UPDATE services SET decision_wake_enabled = TRUE WHERE id = $1`,
        [svcRes.rows[0].id],
      )).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT retired_flag_neg');
    });
  });

  test('flagged Connector can ALWAYS be unflagged and retired directly, when principal/Account disabled, and via service.lifecycle change request', async () => {
    const rootOwner = await makeHuman('admin', 'e1112-owner');
    const c1 = await registerPublishedConnector(rootOwner, 'e1112-c1');
    const c2 = await registerPublishedConnector(rootOwner, 'e1112-c2');
    const c3 = await registerPublishedConnector(rootOwner, 'e1112-c3');

    // Flag c1
    const suFlag1 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c1.serviceId, 'password');
    const flagged1 = await api(rootOwner, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: suFlag1.token,
    }, { 'If-Match': c1.revision });
    expect(flagged1.status).toBe(200);
    expect(flagged1.json.service.decisionWakeEnabled).toBe(true);

    // Disable c1's Connector principal AND unflag via PATCH /owner-plane -> MUST succeed!
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [c1.principalId]);
    const suUnflag1 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c1.serviceId, 'password');
    const unflagged1 = await api(rootOwner, 'PATCH', `/services/${c1.serviceId}/owner-plane`, {
      decisionWakeEnabled: false,
      stepUpToken: suUnflag1.token,
    }, { 'If-Match': flagged1.json.service.revision });
    expect(unflagged1.status).toBe(200);
    expect(unflagged1.json.service.decisionWakeEnabled).toBe(false);

    // Re-flag c2, then retire c2 directly via POST /services/:id/retire without unflagging first -> MUST succeed and clear flag!
    const suFlag2 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c2.serviceId, 'password');
    const flagged2 = await api(rootOwner, 'PATCH', `/services/${c2.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: suFlag2.token,
    }, { 'If-Match': c2.revision });
    expect(flagged2.status).toBe(200);
    expect(flagged2.json.service.decisionWakeEnabled).toBe(true);

    const retired2 = await api(rootOwner, 'POST', `/services/${c2.serviceId}/retire`, {}, {
      'If-Match': flagged2.json.service.revision,
    });
    expect(retired2.status).toBe(200);
    expect(retired2.json.service.status).toBe('retired');
    expect(retired2.json.service.decisionWakeEnabled).toBe(false);
    const dbRow2 = await pool.query(
      `SELECT status, decision_wake_enabled, decision_wake_account_principal_id FROM services WHERE id = $1`,
      [c2.serviceId],
    );
    expect(dbRow2.rows[0]).toEqual({
      status: 'retired',
      decision_wake_enabled: false,
      decision_wake_account_principal_id: null,
    });

    // Sibling c3 can now immediately be flagged without 409 conflict!
    const suFlag3 = await stepUpService.mint(rootOwner.principalId, 'service.decision_wake.set', c3.serviceId, 'password');
    const flagged3 = await api(rootOwner, 'PATCH', `/services/${c3.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: suFlag3.token,
    }, { 'If-Match': c3.revision });
    expect(flagged3.status).toBe(200);
    expect(flagged3.json.service.decisionWakeEnabled).toBe(true);

    // Retire flagged c3 via service.lifecycle change request -> MUST succeed and clear flag!
    const opAdmin = await registerPublishedConnector(rootOwner, 'e1112-op-admin', ['services:read', 'services:write', 'services:admin']);
    await pool.query(`UPDATE principals SET owner_control_account_id = $1 WHERE id = $2`, [rootOwner.principalId, opAdmin.principalId]);
    const filed = await api(opAdmin, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'service.lifecycle',
      targetId: c3.serviceId,
      change: { operation: 'retire', expectedRevision: flagged3.json.service.revision },
      reason: 'E1112 test: retire flagged Connector through service.lifecycle approval',
    });
    expect(filed.status).toBe(202);
    const apprId = String(filed.json.approval.id);
    const decideSu = await stepUpService.mint(rootOwner.principalId, 'approval.decide', apprId, 'password');
    const approved = await api(rootOwner, 'POST', `/approvals/${apprId}/approve`, { stepUpToken: decideSu.token });
    expect(approved.status).toBe(200);
    const dbRow3 = await pool.query(
      `SELECT status, decision_wake_enabled, decision_wake_account_principal_id FROM services WHERE id = $1`,
      [c3.serviceId],
    );
    expect(dbRow3.rows[0]).toEqual({
      status: 'retired',
      decision_wake_enabled: false,
      decision_wake_account_principal_id: null,
    });
  });

  test('flagged Connector can still be unflagged and retired even after its parent Account becomes disabled', async () => {
    const tempOwner = await makeHuman('admin', 'e1112-temp-acc');
    const cDisabledAcc = await registerPublishedConnector(tempOwner, 'c-disabled-acc');
    const cDisabledRet = await registerPublishedConnector(tempOwner, 'c-disabled-ret');
    const rootCaller = await makeHuman('admin', 'e1112-root-actor');

    const suFlagA = await stepUpService.mint(tempOwner.principalId, 'service.decision_wake.set', cDisabledAcc.serviceId, 'password');
    const fA = await api(tempOwner, 'PATCH', `/services/${cDisabledAcc.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: suFlagA.token,
    }, { 'If-Match': cDisabledAcc.revision });
    expect(fA.status).toBe(200);

    // Disable tempOwner Account
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [tempOwner.principalId]);

    // Root actor CAN unflag cDisabledAcc even though its parent Account is disabled!
    const suUnflagA = await stepUpService.mint(rootCaller.principalId, 'service.decision_wake.set', cDisabledAcc.serviceId, 'password');
    const uA = await api(rootCaller, 'PATCH', `/services/${cDisabledAcc.serviceId}/owner-plane`, {
      decisionWakeEnabled: false,
      stepUpToken: suUnflagA.token,
    }, { 'If-Match': fA.json.service.revision });
    expect(uA.status).toBe(200);
    expect(uA.json.service.decisionWakeEnabled).toBe(false);

    // Re-enable tempOwner briefly to flag cDisabledRet, disable tempOwner again, then retire cDisabledRet!
    await pool.query(`UPDATE principals SET status = 'active' WHERE id = $1`, [tempOwner.principalId]);
    const suFlagB = await stepUpService.mint(tempOwner.principalId, 'service.decision_wake.set', cDisabledRet.serviceId, 'password');
    const fB = await api(tempOwner, 'PATCH', `/services/${cDisabledRet.serviceId}/owner-plane`, {
      decisionWakeEnabled: true,
      stepUpToken: suFlagB.token,
    }, { 'If-Match': cDisabledRet.revision });
    expect(fB.status).toBe(200);

    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [tempOwner.principalId]);
    const rB = await api(rootCaller, 'POST', `/services/${cDisabledRet.serviceId}/retire`, {}, {
      'If-Match': fB.json.service.revision,
    });
    expect(rB.status).toBe(200);
    expect(rB.json.service.status).toBe('retired');
    expect(rB.json.service.decisionWakeEnabled).toBe(false);
  });
});
