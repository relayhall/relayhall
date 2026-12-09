/**
 * CC-3 (card a4226e05): Holds at every door through which a run starts while any
 * sealed field on a protected Connector differs from its consent record, claim-time
 * run fingerprints + Brief gate (inside-run vs outside-run), and concealment of
 * Connector/owner/fields in 409 TASK_CONTENT_UNCONFIRMED.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:content-consent-holds`).
 */
import crypto from 'crypto';
import http from 'http';
import { WebSocket } from 'ws';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('contentConsentHoldsLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for CC-3 live suite; it never skips');
}
const parsed = new URL(url!);
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')),
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'cc3-content-consent-holds-jwt-0123456789',
  RELAYHALL_DEPLOYMENT_ID: process.env.RELAYHALL_DEPLOYMENT_ID || crypto.randomUUID(),
  TASK_STREAM_REDACTION_HMAC_KEY:
    process.env.TASK_STREAM_REDACTION_HMAC_KEY || 'cc3-stream-redaction-hmac-test-key-0123456789abcdef',
  RELAYHALL_TELEMETRY_PEPPERS:
    process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { ingressTransportMiddleware } = require('../utils/auditTransportContext');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { feedEventService } = require('../services/FeedEventService');
const { ConnectorNotificationService } = require('../services/ConnectorNotificationService');
const { ConnectorWakeService, DEFAULT_WAKE_CONFIG } = require('../services/ConnectorWakeService');
const { reviewDigest } = require('../utils/nativeReview');
const { taskOrchestrationService } = require('../services/TaskOrchestrationService');
const { stepUpService } = require('../services/StepUpService');
const {
  taskContentConsentService,
  TASK_RUN_CHANGED_BRIEF_NOTICE,
  TASK_OUTSIDE_RUN_UNCONFIRMED_BRIEF_NOTICE,
} = require('../services/TaskContentConsentService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(180_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');

interface Caller {
  id: string;
  headers: Record<string, string>;
}

let server: http.Server;
let origin: string;
let port: number;
let wake: any;
let notifications: any;
const sockets: WebSocket[] = [];
const inbox = new Map<WebSocket, any[]>();
const FAST_WAKE = { ...DEFAULT_WAKE_CONFIG, intervalMs: 50, backoffBaseMs: 600, backoffMaxMs: 1200 };

async function rest(
  who: Caller | Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: any; text: string }> {
  const auth = 'headers' in who ? (who as Caller).headers : (who as Record<string, string>);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...auth,
    ...(extraHeaders ?? {}),
  };
  if (method !== 'GET' && !headers['Idempotency-Key']) {
    headers['Idempotency-Key'] = `cc3-${crypto.randomUUID()}`;
  }
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

async function mcpCall(
  bearerHeader: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; raw: any }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...bearerHeader,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const parsedBody = JSON.parse(text);
  const contentText = (parsedBody?.result?.content ?? [])
    .map((c: any) => String(c.text ?? ''))
    .join('\n');
  return {
    isError: Boolean(parsedBody?.result?.isError || parsedBody?.error),
    text: contentText || text,
    raw: parsedBody,
  };
}

async function makeHuman(label: string, role: 'user' | 'operator' | 'admin' = 'user'): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`cc3-${label}-${tag()}`, role],
  );
  const id = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: id });
  return { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function grantServiceInvoke(granteeId: string, serviceId: string, grantedBy: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'service', $2::uuid, 'invoke', $3::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, serviceId, grantedBy],
  );
}

async function grantProject(granteeId: string, projectId: string, grantedBy: string, verb: 'read' | 'write' | 'admin'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, projectId, verb, grantedBy],
  );
}

async function grantTask(granteeId: string, taskId: string, grantedBy: string, verb: 'read' | 'write' | 'admin'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'task', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, taskId, verb, grantedBy],
  );
}

async function makeConnector(
  label: string,
  ownerId: string,
  selectability: 'personal' | 'on_approval' | 'shared',
  options?: { taskLifecycleRole?: 'agent' | 'reviewer' | 'qa' | 'orchestrator'; native?: boolean },
): Promise<{ serviceId: string; servicePrincipalId: string; bearer: Caller; fullKey: string }> {
  const lifecycleRole = options?.taskLifecycleRole ?? 'user';
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $4, $2, 'cc3 connector', $3::jsonb)
     RETURNING id`,
    [`cc3-conn-${label}-${tag()}`, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' }), lifecycleRole],
  );
  const servicePrincipalId = String(pRes.rows[0].id);
  const descriptor = options?.native
    ? {
        schemaVersion: 1,
        options: [],
        telemetry: { tier: 'presence', products: ['claude-code'] },
        nativeExecution: { protocolVersion: 1, sourceProduct: 'claude-code' },
      }
    : { schemaVersion: 1, units: [{ ref: 'default', options: [] }] };
  const sRes = await pool.query(
    `INSERT INTO services (slug, name, kind, status, principal_id, current_descriptor_version, selectability, telemetry_tier)
     VALUES ($1, $1, 'connector', 'published', $2, 1, $3, $4)
     RETURNING id`,
    [`cc3-svc-${label}-${tag()}`, servicePrincipalId, selectability, options?.native ? 'presence' : 'none'],
  );
  const serviceId = String(sRes.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify(descriptor), reviewDigest(descriptor)],
  );
  const cred = await principalService.issueCredential({
    principalId: servicePrincipalId,
    label: `cc3-conn-cred-${label}`,
    scopes: ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:shepherd', 'tasks:verify', 'projects:read', 'projects:write', 'services:read', 'services:invoke', 'reports:read', 'reports:write', 'telemetry:write', 'approval.request'],
    transport: 'any',
  });
  return {
    serviceId,
    servicePrincipalId,
    fullKey: cred.fullKey,
    bearer: { id: servicePrincipalId, headers: { Authorization: `Bearer ${cred.fullKey}` } },
  };
}

async function makeAgentUnder(
  label: string,
  connectorPrincipalId: string,
  boundTaskId: string,
  boundTaskRole: 'implementer' | 'shepherd' = 'implementer',
): Promise<Caller> {
  const aRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4, 'cc3 bound agent', $5::jsonb)
     RETURNING id`,
    [
      `cc3-agent-${label}-${tag()}`,
      connectorPrincipalId,
      boundTaskId,
      boundTaskRole,
      JSON.stringify({ scopes: 'parent', objects: 'parent' }),
    ],
  );
  const agentId = String(aRes.rows[0].id);
  const cred = await principalService.issueCredential({
    principalId: agentId,
    label: `cc3-agent-cred-${label}`,
    scopes: ['tasks:read', 'tasks:write', 'projects:read'],
    expiresAt: new Date(Date.now() + 3600_000),
    transport: 'any',
  });
  return { id: agentId, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function setEnforced(value: boolean): Promise<void> {
  await pool.query(
    `UPDATE connector_selectability_settings
        SET connector_selectability_enforced = $1, updated_at = NOW()
      WHERE id = TRUE`,
    [value],
  );
}

async function createProject(ownerId: string, name: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2::uuid, 'shared') RETURNING id`,
    [`${name}-${tag()}`, ownerId],
  );
  return String(res.rows[0].id);
}

async function createPhase(projectId: string, name: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO phases (project_id, name, position) VALUES ($1::uuid, $2, 1) RETURNING id`,
    [projectId, `${name}-${tag()}`],
  );
  return String(res.rows[0].id);
}

async function confirmAllForRole(actor: Caller, taskId: string, role: 'implementer' | 'shepherd' | 'verifier'): Promise<void> {
  const snap = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
  expect(snap).not.toBeNull();
  const res = await rest(actor, 'POST', `/tasks/${taskId}/content-confirm`, {
    role,
    consentDigests: snap!.fingerprints,
  });
  expect(res.status).toBe(200);
}

async function connectWs(authorization: string, query = '?wake=2'): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events/ws${query}`, { headers: { Authorization: authorization } });
    sockets.push(ws);
    inbox.set(ws, []);
    ws.on('message', (data) => inbox.get(ws)!.push(JSON.parse(data.toString())));
    ws.on('error', () => undefined);
    const timer = setTimeout(() => reject(new Error('WS upgrade timed out')), 10_000);
    ws.once('open', () => { clearTimeout(timer); resolve(ws); });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      res.resume();
      reject(new Error(`WS refused ${res.statusCode}`));
    });
  });
}

async function until<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out polling live state');
}

async function wsEnabled(ws: WebSocket): Promise<void> {
  expect(await until(() => inbox.get(ws)!.find((f) => f.type === 'wake.status'))).toEqual({
    type: 'wake.status',
    enabled: true,
  });
}

async function wakeEvaluated(principalId: string, taskId: string): Promise<void> {
  const lastRes = await pool.query('SELECT MAX(cursor)::text AS cursor FROM feed_events WHERE object_id = $1', [taskId]);
  const targetCursor = Number(lastRes.rows[0]?.cursor ?? 0);
  await until(() => (Number(wake.endpoints.get(principalId)?.cursor ?? 0) >= targetCursor ? true : undefined));
}

function assertConcealed409(res: { status: number; body: any; text: string }, taskId: string, expectedRole: string, forbiddenTokens: string[]): void {
  expect(res.status).toBe(409);
  expect(res.body?.code).toBe('TASK_CONTENT_UNCONFIRMED');
  expect(res.body?.details).toEqual({ taskId: taskId.toLowerCase(), role: expectedRole });
  for (const tok of forbiddenTokens) {
    expect(res.text).not.toContain(tok);
  }
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(ingressTransportMiddleware('api'));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  app.use(apiErrorHandler);
  server = http.createServer(app);
  wake = new ConnectorWakeService(pool, FAST_WAKE);
  notifications = new ConnectorNotificationService(server, 50, wake);
  wake.start();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as any).port;
  origin = `http://127.0.0.1:${port}`;
  await setEnforced(true);
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  inbox.clear();
  await setEnforced(true);
});

afterAll(async () => {
  try {
    await setEnforced(false).catch(() => undefined);
    wake?.stop();
    notifications?.shutdown();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    await pool.end();
  }
});

describe('CC-3 Holds at every run-start door (a4226e05)', () => {
  test('CC-3 claim, orchestration lease, and Agent mint doors refuse 409 TASK_CONTENT_UNCONFIRMED across all 3 roles with concealment, while arm/rearm, shared, and enforced=false stay unheld', async () => {
    const creator = await makeHuman('d1-creator', 'admin');
    const alice = await makeHuman('d1-alice', 'user');
    const bob = await makeHuman('d1-bob', 'user');
    const verHuman = await makeHuman('d1-ver', 'user');
    const orchOwner = await makeHuman('d1-orch', 'user');

    const svcImp = await makeConnector('d1-imp', alice.id, 'personal');
    const svcShep = await makeConnector('d1-shep', bob.id, 'on_approval');
    const svcVer = await makeConnector('d1-ver', verHuman.id, 'on_approval');
    const svcShared = await makeConnector('d1-shared', alice.id, 'shared');
    const svcOrch = await makeConnector('d1-orch', orchOwner.id, 'shared', { taskLifecycleRole: 'reviewer' });

    const projId = await createProject(creator.id, 'cc3-doors');
    await grantProject(alice.id, projId, creator.id, 'admin');
    await grantProject(bob.id, projId, creator.id, 'write');
    await grantProject(verHuman.id, projId, creator.id, 'admin');
    await grantProject(orchOwner.id, projId, creator.id, 'admin');
    await grantServiceInvoke(creator.id, svcImp.serviceId, alice.id);
    await grantServiceInvoke(creator.id, svcShep.serviceId, bob.id);
    await grantServiceInvoke(creator.id, svcVer.serviceId, verHuman.id);
    await grantServiceInvoke(creator.id, svcShared.serviceId, creator.id);

    // Build valid role namings (personal implementer + personal verifier + on_approval shepherd) under enforced=true,
    // then creator edits description so all 3 roles are selectability-valid (arm/rearm stay allowed) yet content-unconfirmed!
    const created = await rest(alice, 'POST', '/tasks', {
      title: 'Hold Door Baseline',
      description: 'Initial safe specification',
      project: projId,
      executionProfile: { serviceId: svcImp.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    const proposeShep = await rest(alice, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: svcShep.servicePrincipalId,
    });
    expect(proposeShep.status).toBe(202);
    const shepApprovalId = String(proposeShep.body.pendingApproval.approvalId);
    const suBob = await stepUpService.mint(bob.id, 'approval.decide', shepApprovalId, 'password');
    const snapForShep = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
    expect((await rest(bob, 'POST', `/approvals/${shepApprovalId}/approve`, {
      stepUpToken: suBob.token,
      consentDigests: snapForShep!.fingerprints,
    })).status).toBe(200);

    const proposeVer = await rest(alice, 'PATCH', `/tasks/${taskId}/roles`, {
      verifierPrincipalId: svcVer.servicePrincipalId,
    });
    expect(proposeVer.status).toBe(202);
    const verApprovalId = String(proposeVer.body.pendingApproval.approvalId);
    const suVer = await stepUpService.mint(verHuman.id, 'approval.decide', verApprovalId, 'password');
    const snapForVer = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
    expect((await rest(verHuman, 'POST', `/approvals/${verApprovalId}/approve`, {
      stepUpToken: suVer.token,
      consentDigests: snapForVer!.fingerprints,
    })).status).toBe(200);
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { description: 'Edited after role consents' })).status).toBe(200);
    await grantTask(svcOrch.servicePrincipalId, taskId, creator.id, 'write');
    await grantTask(svcImp.servicePrincipalId, taskId, creator.id, 'write');

    // CC-3 §3.3: Arm & re-arm stay allowed even when all 3 roles are unconfirmed!
    expect((await rest(creator, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { autoStart: false })).status).toBe(200);
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { autoStart: true })).status).toBe(200);
    expect((await rest(creator, 'POST', `/tasks/${taskId}/rearm`, {})).status).toBe(200);

    // Fetch live epoch for expectedAssignmentEpoch claim check.
    const taskRead = await rest(svcImp.bearer, 'GET', `/tasks/${taskId}`);
    expect(taskRead.status).toBe(200);
    const epochRes = await pool.query(`SELECT epoch::text AS epoch FROM task_native_assignment_epochs WHERE task_id = $1`, [taskId]);
    const assignmentEpoch = String(epochRes.rows[0].epoch);
    const snapUpdated = String(taskRead.body.task.updated);

    const forbiddenSecrets = [svcImp.serviceId, svcShep.serviceId, svcVer.serviceId, alice.id, bob.id, verHuman.id, 'title', 'description'];

    // 1. Direct claim (empty body + expectedAssignmentEpoch) + MCP claim refuse 409 TASK_CONTENT_UNCONFIRMED.
    const claimEmpty = await rest(svcImp.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    assertConcealed409(claimEmpty, taskId, 'implementer', [svcShep.serviceId, svcVer.serviceId, bob.id, verHuman.id, 'description']);

    const claimEpoch = await rest(svcImp.bearer, 'POST', `/tasks/${taskId}/claim`, { expectedAssignmentEpoch: assignmentEpoch });
    assertConcealed409(claimEpoch, taskId, 'implementer', [svcShep.serviceId, svcVer.serviceId]);

    const bootImp = await mcpCall(svcImp.bearer.headers, 'relayhall_brief_compile', { session: true });
    expect(bootImp.isError).toBe(false);
    const mcpClaim = await mcpCall(svcImp.bearer.headers, 'relayhall_task_claim', { task: taskId });
    expect(mcpClaim.isError).toBe(true);
    expect(mcpClaim.text).toContain('TASK_CONTENT_UNCONFIRMED');

    // 2. Orchestration lease claim refuses 409 TASK_CONTENT_UNCONFIRMED (conceals connector & owner to orchestrator).
    const orchClaim = await rest(svcOrch.bearer, 'POST', `/tasks/orchestration/${taskId}/claim`, {
      snapshotUpdatedAt: snapUpdated,
      harness: 'hermes',
      resourceKey: `worker-${tag()}`,
    });
    assertConcealed409(orchClaim, taskId, 'implementer', forbiddenSecrets);

    // 3. Agent mint (ApprovalService.request via Connector bearer) refuses 409 TASK_CONTENT_UNCONFIRMED.
    const mintReq = await rest(svcImp.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: taskId,
      requestedScopes: ['tasks:read', 'tasks:write'],
    });
    assertConcealed409(mintReq, taskId, 'implementer', [svcShep.serviceId, svcVer.serviceId, bob.id, verHuman.id]);

    // Per CC-3 §3.8 ("holds only that Connector's runs"), confirming implementer re-announces readiness
    // and unblocks implementer's claim, while shepherd & verifier still hold their own role's Agent mints!
    await confirmAllForRole(alice, taskId, 'implementer');
    const readiness = await pool.query(`SELECT task_id FROM task_readiness WHERE task_id = $1`, [taskId]);
    expect(readiness.rows.length).toBeGreaterThanOrEqual(1);

    const { agentMintService } = require('../services/AgentMintService');
    await expect(
      agentMintService.assertTaskMintable(pool, taskId, { role: 'shepherd' }),
    ).rejects.toMatchObject({ status: 409, code: 'TASK_CONTENT_UNCONFIRMED', details: { taskId, role: 'shepherd' } });

    // Confirm shepherd -> shepherd mint passes, while verifier HTTP & sessionMint still hold 409 for 'verifier'!
    await confirmAllForRole(bob, taskId, 'shepherd');
    await expect(agentMintService.assertTaskMintable(pool, taskId, { role: 'shepherd' })).resolves.toBeUndefined();

    const verMintHeld = await rest(svcVer.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: taskId,
      requestedScopes: ['tasks:read', 'tasks:verify'],
      role: 'verifier',
    });
    assertConcealed409(verMintHeld, taskId, 'verifier', [svcVer.serviceId, verHuman.id]);

    const stepUp = await stepUpService.mint(creator.id, 'agent.mint', taskId, 'password');
    const sessionMintHeld = await rest(creator, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      requestedScopes: ['tasks:read', 'tasks:verify'],
      role: 'verifier',
      stepUpToken: stepUp.token,
    });
    assertConcealed409(sessionMintHeld, taskId, 'verifier', [svcVer.serviceId, verHuman.id]);

    // Confirm verifier -> all 3 roles confirmed and claim + release + verifier mint succeed!
    await confirmAllForRole(verHuman, taskId, 'verifier');
    const verMintOk = await rest(svcVer.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval',
      targetTaskId: taskId,
      requestedScopes: ['tasks:read', 'tasks:verify'],
      role: 'verifier',
    });
    expect(verMintOk.status).toBe(202);
    const claimOk = await rest(svcImp.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimOk.status).toBe(200);
    expect((await rest(svcImp.bearer, 'POST', `/tasks/${taskId}/release`, {})).status).toBe(200);

    // Switch-off parity (`connectorSelectabilityEnforced = FALSE`): unconfirmed edit does NOT hold claim.
    await setEnforced(false);
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { title: 'Unconfirmed under enforced=false' })).status).toBe(200);
    expect((await rest(svcImp.bearer, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
    expect((await rest(svcImp.bearer, 'POST', `/tasks/${taskId}/release`, {})).status).toBe(200);

    // Shared Connector under `enforced = TRUE`: never held even without consent.
    try {
      await setEnforced(true);
      const sharedTask = await rest(creator, 'POST', '/tasks', {
        title: 'Shared Connector Task',
        project: projId,
        executionProfile: { serviceId: svcShared.serviceId, options: {} },
      });
      expect(sharedTask.status).toBe(201);
      const sharedId = String(sharedTask.body.task.id);
      expect((await rest(creator, 'POST', `/tasks/${sharedId}/arm`, {})).status).toBe(200);
      expect((await rest(svcShared.bearer, 'POST', `/tasks/${sharedId}/claim`, {})).status).toBe(200);
    } finally {
      await setEnforced(false);
    }
  });

  test('CC-3 native execution doors (open, authorize-launch, reserveGeneration, consumeGeneration) hold 409 TASK_CONTENT_UNCONFIRMED while mid-run heartbeat and close stay unheld', async () => {
    const alice = await makeHuman('ne-alice', 'admin');
    const creator = await makeHuman('ne-creator', 'operator');
    const svc = await makeConnector('ne-svc', alice.id, 'personal', { native: true });
    const projId = await createProject(creator.id, 'cc3-native');
    await grantProject(alice.id, projId, creator.id, 'admin');
    await grantServiceInvoke(creator.id, svc.serviceId, alice.id);

    const created = await rest(alice, 'POST', '/tasks', {
      title: 'Native Door Task',
      description: 'Native run spec',
      project: projId,
      executionProfile: { serviceId: svc.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { description: 'Creator unconfirmed change' })).status).toBe(200);
    expect((await rest(creator, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);

    const taskInfo = await rest(svc.bearer, 'GET', `/tasks/${taskId}/native-executions`);
    expect(taskInfo.status).toBe(200);
    const epoch = String(taskInfo.body.result.assignmentEpoch);

    // 1. reserveGeneration while unconfirmed -> 409 TASK_CONTENT_UNCONFIRMED.
    const workerId = crypto.randomUUID();
    const workerToken = crypto.randomBytes(32).toString('hex');
    const reserveHeld = await rest(svc.bearer, 'POST', `/tasks/${taskId}/native-executions/generations`, {
      schemaVersion: 2,
      deploymentId: process.env.RELAYHALL_DEPLOYMENT_ID,
      requestKey: crypto.randomUUID(),
      assignmentEpoch: epoch,
      serviceId: svc.serviceId,
      descriptorVersion: 1,
      workerInstanceId: workerId,
      workerToken,
      sourceSha256: 'a'.repeat(64),
      inputSha256: 'b'.repeat(64),
      budgetSeconds: 300,
      predecessorExecutionId: null,
      reviewAttemptId: null,
    });
    assertConcealed409(reserveHeld, taskId, 'implementer', [alice.id, svc.serviceId]);

    // 2. Confirm, claim & open while confirmed, then creator edits description -> authorize-launch refuses 409!
    await confirmAllForRole(alice, taskId, 'implementer');
    const claimRes = await rest(svc.bearer, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimRes.status).toBe(200);
    expect((await rest(svc.bearer, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);

    const afterClaimInfo = await rest(svc.bearer, 'GET', `/tasks/${taskId}/native-executions`);
    const claimedEpoch = String(afterClaimInfo.body.result.assignmentEpoch);
    const leaseToken = crypto.randomBytes(32).toString('hex');

    // Under CC-4, outsider `creator` is refused 409 while claimed; apply out-of-band description change to prove CC-3 open hold still fires.
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { description: 'Edited before open' })).status).toBe(409);
    await pool.query(`UPDATE tasks SET description = 'Edited before open', updated_at = NOW() WHERE id = $1::uuid`, [taskId]);
    const openHeld = await rest(svc.bearer, 'POST', `/tasks/${taskId}/native-executions`, {
      dispatchKey: crypto.randomUUID(),
      assignmentEpoch: claimedEpoch,
      serviceId: svc.serviceId,
      descriptorVersion: 1,
      leaseToken,
      budgetSeconds: 300,
    });
    assertConcealed409(openHeld, taskId, 'implementer', [alice.id, svc.serviceId]);

    // Confirm edit -> open succeeds; then creator edits BEFORE authorize-launch -> authorize-launch refuses 409!
    await confirmAllForRole(alice, taskId, 'implementer');
    const opened = await rest(svc.bearer, 'POST', `/tasks/${taskId}/native-executions`, {
      dispatchKey: crypto.randomUUID(),
      assignmentEpoch: claimedEpoch,
      serviceId: svc.serviceId,
      descriptorVersion: 1,
      leaseToken,
      budgetSeconds: 300,
    });
    expect(opened.status).toBe(200);
    const execId = String(opened.body.result.id);

    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { description: 'Edited before launch' })).status).toBe(409);
    await pool.query(`UPDATE tasks SET description = 'Edited before launch', updated_at = NOW() WHERE id = $1::uuid`, [taskId]);
    const launchHeld = await rest(svc.bearer, 'POST', `/tasks/${taskId}/native-executions/${execId}/authorize-launch`, {
      leaseToken,
      launchKey: crypto.randomUUID(),
    });
    assertConcealed409(launchHeld, taskId, 'implementer', [alice.id, svc.serviceId]);

    // Confirm -> authorize-launch succeeds; subsequent creator edit does NOT block mid-run heartbeat or close!
    await confirmAllForRole(alice, taskId, 'implementer');
    const launchKey = crypto.randomUUID();
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/native-executions/${execId}/authorize-launch`, {
      leaseToken,
      launchKey,
    })).status).toBe(200);

    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { notes: 'Blocked outsider note' })).status).toBe(409);
    expect((await rest(alice, 'PATCH', `/tasks/${taskId}`, { notes: 'Mid-run owner note' })).status).toBe(200);
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/native-executions/${execId}/heartbeat`, { leaseToken })).status).toBe(200);
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/native-executions/${execId}/close`, { leaseToken, outcome: 'completed' })).status).toBe(200);

    // 3. On a clean armed Task: reserveGeneration (after confirm) -> claim & open -> creator edit -> consumeGeneration held 409!
    const created2 = await rest(alice, 'POST', '/tasks', {
      title: 'Native Gen Door Task',
      description: 'Native gen spec',
      project: projId,
      executionProfile: { serviceId: svc.serviceId, options: {} },
    });
    expect(created2.status).toBe(201);
    const taskId2 = String(created2.body.task.id);
    expect((await rest(creator, 'POST', `/tasks/${taskId2}/arm`, {})).status).toBe(200);
    const preGenInfo = await rest(svc.bearer, 'GET', `/tasks/${taskId2}/native-executions`);
    const reservedEpoch = String(preGenInfo.body.result.assignmentEpoch);
    const genClean = await rest(svc.bearer, 'POST', `/tasks/${taskId2}/native-executions/generations`, {
      schemaVersion: 2,
      deploymentId: process.env.RELAYHALL_DEPLOYMENT_ID,
      requestKey: crypto.randomUUID(),
      assignmentEpoch: reservedEpoch,
      serviceId: svc.serviceId,
      descriptorVersion: 1,
      workerInstanceId: workerId,
      workerToken,
      sourceSha256: 'c'.repeat(64),
      inputSha256: 'd'.repeat(64),
      budgetSeconds: 300,
      predecessorExecutionId: null,
      reviewAttemptId: null,
    });
    expect(genClean.status).toBe(200);
    const genId = String(genClean.body.result.id);

    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId2}/claim`, {})).status).toBe(200);
    expect((await rest(svc.bearer, 'PATCH', `/tasks/${taskId2}`, { status: 'in-progress' })).status).toBe(200);
    const claimed2 = await rest(svc.bearer, 'GET', `/tasks/${taskId2}/native-executions`);
    const exec2 = await rest(svc.bearer, 'POST', `/tasks/${taskId2}/native-executions`, {
      dispatchKey: crypto.randomUUID(),
      assignmentEpoch: String(claimed2.body.result.assignmentEpoch),
      serviceId: svc.serviceId,
      descriptorVersion: 1,
      leaseToken: crypto.randomBytes(32).toString('hex'),
      budgetSeconds: 300,
    });
    expect(exec2.status).toBe(200);

    expect((await rest(creator, 'PATCH', `/tasks/${taskId2}`, { description: 'Edited before consume' })).status).toBe(409);
    await pool.query(`UPDATE tasks SET description = 'Edited before consume', updated_at = NOW() WHERE id = $1::uuid`, [taskId2]);
    const consumeHeld = await rest(svc.bearer, 'POST', `/tasks/${taskId2}/native-executions/generations/${genId}/consume`, {
      schemaVersion: 2,
      executionId: String(exec2.body.result.id),
      workerInstanceId: workerId,
      workerToken,
      launchKey: crypto.randomUUID(),
    });
    assertConcealed409(consumeHeld, taskId2, 'implementer', [alice.id, svc.serviceId]);
  });

  test('CC-3 Connector wakes suppress all 8 task wake kinds while unconfirmed, ring once confirmed, and leave decision wakes unheld', async () => {
    const creator = await makeHuman('wk-creator', 'operator');
    const alice = await makeHuman('wk-alice', 'user');
    const svc = await makeConnector('wk-svc', alice.id, 'personal');
    const projId = await createProject(creator.id, 'cc3-wakes');
    await grantProject(alice.id, projId, creator.id, 'admin');
    await grantServiceInvoke(creator.id, svc.serviceId, alice.id);

    const created = await rest(alice, 'POST', '/tasks', {
      title: 'Wake Suppressed Task',
      description: 'Original wake task spec',
      project: projId,
      executionProfile: { serviceId: svc.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    expect((await rest(alice, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: svc.servicePrincipalId,
      verifierPrincipalId: svc.servicePrincipalId,
    })).status).toBe(200);
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { description: 'Unconfirmed creator wake change' })).status).toBe(200);

    const ws = await connectWs(svc.bearer.headers.Authorization, '?wake=3');
    await wsEnabled(ws);

    // 1. Arm while unconfirmed -> feed receives task.ready, dispatcher evaluates, NO implement wake sent!
    expect((await rest(creator, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);
    await wakeEvaluated(svc.servicePrincipalId, taskId);
    expect(wake.pendingWakes().filter((w: any) => w.taskId === taskId)).toHaveLength(0);
    expect(inbox.get(ws)!.filter((f) => f.type === 'wake' && f.taskId === taskId)).toHaveLength(0);

    // 2. Pending decision wake on approvals STILL rings on ?wake=3 even though the Task is unconfirmed!
    await pool.query(`UPDATE services SET decision_wake_enabled = TRUE WHERE id = $1`, [svc.serviceId]);
    const reqHuman = await makeHuman('wk-req-hum', 'user');
    const svcReq = await makeConnector('wk-req', reqHuman.id, 'shared');
    await pool.query(`UPDATE services SET decision_wake_enabled = TRUE WHERE id = $1`, [svcReq.serviceId]);
    const privProjRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2::uuid, 'private') RETURNING id`,
      [`cc3-wk-priv-${tag()}`, alice.id],
    );
    const aliceOwnedProj = String(privProjRes.rows[0].id);
    const aliceTask = await rest(alice, 'POST', '/tasks', { title: 'Alice Decision Target', project: aliceOwnedProj });
    expect(aliceTask.status).toBe(201);
    const filedDec = await rest(svcReq.bearer, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'grant.rows',
      granteePrincipalId: reqHuman.id,
      change: { rules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [String(aliceTask.body.task.id)], verbs: ['read'] }] },
      reason: 'CC-3 decision wake test while task content is unconfirmed.',
    });
    expect(filedDec.status).toBe(202);
    const approvalId = String(filedDec.body.approval.id);
    const decisionFrame = await until(() =>
      inbox.get(ws)!.find((f) => f.kind === 'decision' && f.id === approvalId),
    );
    expect(decisionFrame).toEqual({ kind: 'decision', id: approvalId });

    // 3. Verify openKinds returns NULL for all 7 secondary task wake kinds while Task is unconfirmed:
    //    verify, stuck, armable, possibly_stalled, review_waiting, orchestrate, guidance.
    const all7SecondaryEvents = [
      { kind: 'verify', event: { name: 'task.updated', objectType: 'task', objectId: taskId, payload: { status: 'review', previousStatus: 'in-progress', fields: ['status'] } } },
      { kind: 'stuck', event: { name: 'task.updated', objectType: 'task', objectId: taskId, payload: { status: 'stuck', previousStatus: 'in-progress', fields: ['status'] } } },
      { kind: 'armable', event: { name: 'task.updated', objectType: 'task', objectId: taskId, payload: { status: 'todo', previousStatus: 'todo', fields: ['status'] } } },
      { kind: 'possibly_stalled', event: { name: 'task.possibly_stalled', objectType: 'task', objectId: taskId, payload: {} } },
      { kind: 'review_waiting', event: { name: 'task.review_waiting', objectType: 'task', objectId: taskId, payload: {} } },
      { kind: 'orchestrate', event: { name: 'task.updated', objectType: 'task', objectId: taskId, payload: { status: 'todo', fields: ['auto_start'] } } },
      { kind: 'guidance', event: { name: 'task.guidance', objectType: 'task', objectId: taskId, payload: {} } },
    ];
    const actorRes = await wake.deps.subscribers.actorForConnector(svc.serviceId);
    expect(actorRes.ok).toBe(true);
    const connActor = actorRes.actor;
    // Even if Task enters 'review', unconfirmed holds block verify wake on WS + openKinds!
    await pool.query(`UPDATE tasks SET status = 'review', owner_principal_id = $2 WHERE id = $1`, [taskId, creator.id]);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await feedEventService.emit(c, { name: 'task.updated', objectType: 'task', objectId: taskId, payload: { status: 'review', previousStatus: 'in-progress', fields: ['status'] } });
      await c.query('COMMIT');
    } finally { c.release(); }
    await wakeEvaluated(svc.servicePrincipalId, taskId);
    expect(inbox.get(ws)!.filter((f) => f.type === 'wake' && f.taskId === taskId)).toHaveLength(0);

    const openWhileUnconfirmed = await wake.openKinds(
      { serviceId: svc.serviceId, principalId: svc.servicePrincipalId },
      connActor,
      all7SecondaryEvents.map((e) => e.event),
      3,
    );
    for (const item of all7SecondaryEvents) {
      expect(openWhileUnconfirmed.occurrence(item.kind, taskId)).toBeNull();
    }

    // 4. Confirm all roles -> implement/verify wakes ring cleanly!
    await pool.query(`UPDATE tasks SET status = 'todo', owner_principal_id = NULL WHERE id = $1`, [taskId]);
    await confirmAllForRole(alice, taskId, 'implementer');
    await confirmAllForRole(alice, taskId, 'shepherd');
    await confirmAllForRole(alice, taskId, 'verifier');
    const implementFrame = await until(() =>
      inbox.get(ws)!.find((f) => f.type === 'wake' && f.taskId === taskId && f.kind === 'implement'),
    );
    expect(implementFrame.kind).toBe('implement');
  });

  test('CC-3 Brief gate serves compiled brief while run matches claim fingerprints (+ claimant self-edits), returns 1-line notice on stranger edit or Project/Phase move without stopping mid-run work', async () => {
    const creator = await makeHuman('br-creator', 'operator');
    const alice = await makeHuman('br-alice', 'user');
    const svc = await makeConnector('br-svc', alice.id, 'personal');
    const projA = await createProject(creator.id, 'cc3-projA');
    const projB = await createProject(creator.id, 'cc3-projB');
    const phaseB = await createPhase(projB, 'cc3-phaseB');
    await grantProject(alice.id, projA, creator.id, 'admin');
    await grantProject(alice.id, projB, creator.id, 'admin');
    await grantServiceInvoke(creator.id, svc.serviceId, alice.id);

    const created = await rest(alice, 'POST', '/tasks', {
      title: 'Brief Fingerprints Task',
      description: 'Run specification v1',
      project: projA,
      executionProfile: { serviceId: svc.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    await confirmAllForRole(alice, taskId, 'implementer');
    expect((await rest(creator, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
    expect((await rest(svc.bearer, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);

    // 1. Fresh claim: POST /tasks/:id/brief + MCP relayhall_brief_compile compile real Brief.
    const brief1 = await rest(svc.bearer, 'POST', `/tasks/${taskId}/brief`, {});
    expect(brief1.status).toBe(200);
    expect(brief1.body.brief).toContain('Brief Fingerprints Task');
    expect(brief1.body.brief).not.toBe(TASK_RUN_CHANGED_BRIEF_NOTICE);

    await mcpCall(svc.bearer.headers, 'relayhall_brief_compile', { session: true });
    const mcpBrief1 = await mcpCall(svc.bearer.headers, 'relayhall_brief_compile', { taskId });
    expect(mcpBrief1.isError).toBe(false);
    expect(mcpBrief1.text).toContain('Brief Fingerprints Task');

    // 2. Claimant self-edit: Brief STILL compiles real Brief (syncActiveRunSelfEditsWithin).
    expect((await rest(svc.bearer, 'PATCH', `/tasks/${taskId}`, { description: 'Claimant refined detail' })).status).toBe(200);
    const briefAfterSelfEdit = await rest(svc.bearer, 'POST', `/tasks/${taskId}/brief`, {});
    expect(briefAfterSelfEdit.status).toBe(200);
    expect(briefAfterSelfEdit.body.brief).toContain('Claimant refined detail');
    expect(briefAfterSelfEdit.body.brief).not.toBe(TASK_RUN_CHANGED_BRIEF_NOTICE);

    // 3. Outsider `creator` is locked out (CC-4); owning human `alice` (!= claimant svc) edits notes -> 1-line Brief notice over REST & MCP, while GET /tasks/:id still reads Task.
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { notes: 'Blocked outsider note' })).status).toBe(409);
    expect((await rest(alice, 'PATCH', `/tasks/${taskId}`, { notes: 'Creator added unexpected note' })).status).toBe(200);
    const briefAfterStranger = await rest(svc.bearer, 'POST', `/tasks/${taskId}/brief`, {});
    expect(briefAfterStranger.status).toBe(200);
    expect(briefAfterStranger.body.brief).toBe(TASK_RUN_CHANGED_BRIEF_NOTICE);

    const mcpBriefNotice = await mcpCall(svc.bearer.headers, 'relayhall_brief_compile', { taskId });
    expect(mcpBriefNotice.isError).toBe(false);
    expect(mcpBriefNotice.text).toContain(TASK_RUN_CHANGED_BRIEF_NOTICE);
    expect(mcpBriefNotice.text).not.toContain('Creator added unexpected note');

    // Task reads remain available (do NOT withhold Task reads or stop running work).
    const readMidRun = await rest(svc.bearer, 'GET', `/tasks/${taskId}`);
    expect(readMidRun.status).toBe(200);
    expect(readMidRun.body.task.status).toBe('in-progress');

    // 4. Release + confirm + re-claim starts a clean run; then moving Task to another Project/Phase triggers the 1-line Brief notice too.
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/release`, {})).status).toBe(200);
    await confirmAllForRole(alice, taskId, 'implementer');
    expect((await rest(creator, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
    const briefFreshClaim2 = await rest(svc.bearer, 'POST', `/tasks/${taskId}/brief`, {});
    expect(briefFreshClaim2.status).toBe(200);
    expect(briefFreshClaim2.body.brief).toContain('Creator added unexpected note');

    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { project: projB, phase: phaseB })).status).toBe(409);
    expect((await rest(alice, 'PATCH', `/tasks/${taskId}`, { project: projB, phase: phaseB })).status).toBe(200);
    const briefAfterMove = await rest(svc.bearer, 'POST', `/tasks/${taskId}/brief`, {});
    expect(briefAfterMove.status).toBe(200);
    expect(briefAfterMove.body.brief).toBe(TASK_RUN_CHANGED_BRIEF_NOTICE);
  });

  test('CC-3 outside a run (between finish/release/lease-expiry and next claim, and unrevoked bound Agents) serves Brief only if matching consent record, else 1-line notice, and re-claim stays gated', async () => {
    const creator = await makeHuman('out-creator', 'operator');
    const alice = await makeHuman('out-alice', 'user');
    const verHuman = await makeHuman('out-ver', 'admin');
    const svc = await makeConnector('out-svc', alice.id, 'personal');
    const svcOrch = await makeConnector('out-orch', creator.id, 'shared', { taskLifecycleRole: 'reviewer' });
    const projId = await createProject(creator.id, 'cc3-outside');
    await grantProject(alice.id, projId, creator.id, 'admin');
    await grantProject(verHuman.id, projId, creator.id, 'write');
    await grantServiceInvoke(creator.id, svc.serviceId, alice.id);

    const created = await rest(alice, 'POST', '/tasks', {
      title: 'Outside Run Brief & Reclaim',
      description: 'Outside run baseline',
      project: projId,
      executionProfile: { serviceId: svc.serviceId, options: {} },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}/roles`, {
      verifierPrincipalId: verHuman.id,
    })).status).toBe(200);
    await confirmAllForRole(alice, taskId, 'implementer');
    expect((await rest(creator, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
    expect((await rest(svc.bearer, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);

    // Spawn an unrevoked bound Agent for the implementer Connector.
    const agent = await makeAgentUnder('out-ag', svc.servicePrincipalId, taskId, 'implementer');

    // Finish -> Task moves to 'review' (owner_principal_id stays svc.servicePrincipalId, run ended_at set!).
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/finish`, { report: { title: 'Handback Report', content: 'Completed outside-run baseline cleanly.' } })).status).toBe(200);
    const fpAfterFinish = await pool.query(
      `SELECT COUNT(*)::int AS open_cnt FROM task_run_content_fingerprints WHERE task_id = $1 AND ended_at IS NULL`,
      [taskId],
    );
    expect(fpAfterFinish.rows[0].open_cnt).toBe(0);

    // Between finish and next claim: sealed fields match consent record -> Agent gets real compiled Brief!
    const agentBriefOk = await rest(agent, 'POST', `/tasks/${taskId}/brief`, {});
    expect(agentBriefOk.status).toBe(200);
    expect(agentBriefOk.body.brief).toContain('Outside Run Brief & Reclaim');

    // Creator makes an unconfirmed edit while in review -> Agent gets outside-run 1-line notice; human owner still compiles!
    expect((await rest(creator, 'PATCH', `/tasks/${taskId}`, { description: 'Unconfirmed review edit' })).status).toBe(200);
    const agentBriefNotice = await rest(agent, 'POST', `/tasks/${taskId}/brief`, {});
    expect(agentBriefNotice.status).toBe(200);
    expect(agentBriefNotice.body.brief).toBe(TASK_OUTSIDE_RUN_UNCONFIRMED_BRIEF_NOTICE);

    const humanBriefStillOk = await rest(alice, 'POST', `/tasks/${taskId}/brief`, {});
    expect(humanBriefStillOk.status).toBe(200);
    expect(humanBriefStillOk.body.brief).toContain('Unconfirmed review edit');

    // Reject review back to 'todo' (keeping owner_principal_id = svc.servicePrincipalId) -> expectedAssignmentEpoch re-claim MUST NOT bypass via already_assignee!
    expect((await rest(verHuman, 'POST', `/tasks/reviewer/${taskId}/reject`, { reason: 'needs changes' })).status).toBe(200);
    const rejEpochRow = await pool.query(`SELECT epoch::text AS epoch FROM task_native_assignment_epochs WHERE task_id = $1`, [taskId]);
    const epochAfterReject = String(rejEpochRow.rows[0].epoch);
    expect(epochAfterReject).toMatch(/^[1-9][0-9]*$/);

    const reclaimBlocked = await rest(svc.bearer, 'POST', `/tasks/${taskId}/claim`, {
      expectedAssignmentEpoch: epochAfterReject,
    });
    assertConcealed409(reclaimBlocked, taskId, 'implementer', [alice.id, svc.serviceId]);

    // Confirm -> re-claim succeeds, then test orchestration lease expiry clears open run fingerprints.
    await confirmAllForRole(alice, taskId, 'implementer');
    await grantTask(svcOrch.servicePrincipalId, taskId, creator.id, 'write');
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/claim`, { expectedAssignmentEpoch: epochAfterReject })).status).toBe(200);
    expect((await rest(svc.bearer, 'POST', `/tasks/${taskId}/release`, {})).status).toBe(200);
    expect((await rest(creator, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);
    const taskFresh = await rest(creator, 'GET', `/tasks/${taskId}`);
    const orchRes = await rest(svcOrch.bearer, 'POST', `/tasks/orchestration/${taskId}/claim`, {
      snapshotUpdatedAt: String(taskFresh.body.task.updated),
      harness: 'hermes',
      resourceKey: `worker-${tag()}`,
      ttlSeconds: 30,
    });
    expect([200, 201]).toContain(orchRes.status);
    const leaseId = String(orchRes.body.lease.id);
    await pool.query(`UPDATE task_execution_leases SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`, [leaseId]);
    await taskOrchestrationService.expireActiveLeases();
    const fpAfterExpiry = await pool.query(
      `SELECT COUNT(*)::int AS open_cnt FROM task_run_content_fingerprints WHERE task_id = $1 AND ended_at IS NULL`,
      [taskId],
    );
    expect(fpAfterExpiry.rows[0].open_cnt).toBe(0);
  });
});
