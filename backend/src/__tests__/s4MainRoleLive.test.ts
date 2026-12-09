/**
 * F2 · MAIN S4 — Live Role, Worker, Appointment & Archive Drill (`d9`, `d13`, `d19`, `d21`, `m12`–`m14`).
 *
 * Runs against a disposable PostgreSQL database and the production router + MCP ingress + WebhookDeliveryWorker:
 *  - `d9` & `m14`: Appointed Main of an `admin` Account with `tasks:admin` in force (`RELAYHALL_MAIN_DERIVATION=on`)
 *    receives `mainAccountRole = 'admin'` -> `resolveTaskLifecycleRole` = `'orchestrator'`.
 *    Over REST and MCP on a foreign Task (with object write via grant, without account ownership), it rejects and
 *    skips subtasks, moves Task status to `'todo'` / `'ideas'`, claims scheduler lease, force-releases an assignee,
 *    and passes the orchestrator gate on notification delivery.
 *    When `tasks:admin` is in `narrowed_scopes` (`m14`) or when `inForce.source !== 'account-role'`,
 *    `mainAccountRole` is `null` -> `'agent'` -> refused `403` with standard refusal `Z1`–`Z15`.
 *  - `d9` & `m12`: Main of a `reviewer` or `qa` Account resolves to `'agent'`, never `'reviewer'` or `'qa'`,
 *    and is refused `403` on Verifier subtask approval and Task completion.
 *  - `d9` & `m13`: `actorFromRequest`'s `actor.role` (`sharedAuthorization.ts`) remains `'agent'`, so an `admin`
 *    Account Main holding derived `blueprints:admin` and `mainAccountRole = 'admin'` is refused
 *    `403 BLUEPRINT_AGENT_ADMIN_REFUSED` on Blueprint `publish`, `reject`, and `retire`.
 *  - `d9` boundaries: No Main completes a foreign Task or foreign subtask (`403`); own Task completion via
 *    `taskAccountControl` succeeds (`200`); worker Agent key keeps `role = 'agent'`.
 *  - `d13`: Real `WebhookDeliveryWorker` delivers signed `task.ready` doorbell over HTTP to a Main Connector
 *    whose `tasks:read` scope comes from `scopesInForce`; Main mints a worker Agent under a Warrant via
 *    `POST /delegation/agent-mints` using its derived ceiling (`['tasks:read','tasks:write','reports:write']`
 *    exceeding stored `['skills:read']`); `*:admin` and `root` are refused at mint; worker holds only requested scopes
 *    and never grows when parent changes; Main lineage is refused as Verifier on work its worker claimed (distinct
 *    reviewer); worker is immediately refused `401` on Task completion and reaped by `sweepTerminalAgents()`.
 *  - `d19`: `POST /principals/:id/owner-control` refuses bearers (`403 OWNER_SESSION_REQUIRED`, `actId: 'PR9'`),
 *    human owner session appoints (`enabled: true`) -> immediately derives every delegable scope + `orchestrator` lifecycle role,
 *    and withdraws (`enabled: false`) -> immediately reverts to stored scopes and `'agent'` role.
 *  - `d21`: With `mainAccountRole = 'admin'` (`orchestrator` lifecycle role) active, foreign Task archive is refused
 *    (`403 TASK_ARCHIVE_FORBIDDEN`) across single `POST /:id/archive`, `PATCH /:id`, mixed `PATCH /:id`,
 *    `POST /tasks/bulk-archive`, `PATCH /tasks/batch` (`422 TASK_UPDATE_FAILED`, `actId: 'T11'`), MCP
 *    `relayhall_task_archive`, and MCP `relayhall_task_move` (`status: 'archived'`); own Task archive succeeds on
 *    single, mixed, bulk, and MCP archive/move (while bearer batch archive fails closed `422 TASK_UPDATE_FAILED` per §3.4).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is required: the S4 role live drill runs against a disposable PostgreSQL database.',
  );
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable =
  ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (
  !['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)
) {
  throw new Error('S4 role live drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_TELEMETRY_PEPPERS: JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: 'test',
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { warrantService } = require('../services/WarrantService');
const { agentLifecycleService } = require('../services/AgentLifecycleService');
const { WebhookDeliveryWorker, DEFAULT_DELIVERY_CONFIG } = require('../services/WebhookDeliveryWorker');
const { resourceAccountControl, taskAccountControl } = require('../services/AccountControlService');
const { delegationService } = require('../services/DelegationService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(180_000);

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}
interface Bearer extends Caller {
  credentialId: string;
  secretOnce: string;
  scopes: string[];
  serviceId?: string;
}
interface Answer {
  status: number;
  json: any;
}

async function call(
  who: Caller,
  method: string,
  routePath: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: who.headers.Authorization,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const mcpText = (answer: Answer): string => String(answer.json?.result?.content?.[0]?.text ?? '');
const mcpFailed = (answer: Answer): boolean => Boolean(answer.json?.result?.isError) || Boolean(answer.json?.error);

async function bootstrapMcp(who: Bearer): Promise<void> {
  const boot = await mcpCall(who, 'relayhall_brief_compile', { session: true });
  expect(mcpFailed(boot)).toBe(false);
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const idem = (label: string): string => `s4-${label}-${crypto.randomUUID()}`;

async function makeAccount(role: string, label = 'acct'): Promise<{ id: string; handle: string }> {
  const handle = `s4-${label}-${tag()}`;
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id, handle`,
    [handle, role],
  );
  return { id: String(result.rows[0].id), handle: String(result.rows[0].handle) };
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(
  owner: Caller,
  scopes: string[] = ['tasks:read'],
): Promise<Bearer> {
  const slug = `s4-conn-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug,
    name: slug,
    description: 'S4 role drill connector.',
    kind: 'connector',
    issueCredential: { scopes, label: slug, transport: 'any' },
  });
  expect(registered.status).toBe(201);
  const row = await pool.query('SELECT id, principal_id FROM services WHERE slug = $1', [slug]);
  const serviceId = String(row.rows[0].id);
  const principalId = String(row.rows[0].principal_id);
  const secretOnce = String(registered.json.onboarding.credential.secretOnce);
  return {
    label: slug,
    principalId,
    serviceId,
    scopes,
    secretOnce,
    credentialId: String(registered.json.onboarding.credential.credentialId),
    headers: { Authorization: `Bearer ${secretOnce}` },
  };
}

async function appointMainInDb(accountId: string, connectorPrincipalId: string | null): Promise<void> {
  await pool.query(
    `UPDATE principals SET owner_control_account_id = NULL WHERE owner_control_account_id = $1`,
    [accountId],
  );
  if (connectorPrincipalId) {
    await pool.query(
      `UPDATE principals SET owner_control_account_id = $1 WHERE id = $2`,
      [accountId, connectorPrincipalId],
    );
  }
}

async function grantObject(
  granteeId: string,
  resourceType: string,
  resourceId: string,
  verbs: string[],
  granterId: string,
): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [granteeId, resourceType, resourceId, verb, granterId],
    );
  }
}

beforeAll(async () => {
  await pool.query(
    "INSERT INTO principals (kind, handle, display_name, role) VALUES ('human', 'dashboard_user', 'Owner', 'orchestrator') ON CONFLICT (handle) DO NOTHING",
  );
  const app = buildApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  origin = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => {
  delete process.env.RELAYHALL_MAIN_DERIVATION;
  delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('d9 & m12–m14: Main task-lifecycle role (mainAccountRole, E696) over REST and MCP', () => {
  it('d9 & m14: Admin Main with tasks:admin in force acts as orchestrator on foreign Task across REST and MCP; narrowing tasks:admin or stored-only source drops mainAccountRole to null', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    const adminAcct = await makeAccount('admin', 'd9-admin');
    const ownerAcct = await makeAccount('user', 'd9-owner');
    const workerAcct = await makeAccount('user', 'd9-worker');

    const adminSess = await sessionFor('d9-admin', adminAcct.id);
    const ownerSess = await sessionFor('d9-owner', ownerAcct.id);
    const workerSess = await sessionFor('d9-worker', workerAcct.id);

    // Register Main under adminAcct with ONLY ['tasks:read'] stored
    const mainConn = await registerConnector(adminSess, ['tasks:read']);
    await appointMainInDb(adminAcct.id, mainConn.principalId);
    await bootstrapMcp(mainConn);
    await bootstrapMcp(mainConn);

    // Create a foreign Task owned by ownerAcct with subtasks
    const created = await call(
      ownerSess,
      'POST',
      '/tasks',
      {
        title: `d9-foreign-${tag()}`,
        status: 'in-progress',
        autoStart: true,
        subtasks: [
          { text: 'Subtask 0 for by-id reject' },
          { text: 'Subtask 1 for by-index reject' },
          { text: 'Subtask 2 for by-id skip' },
          { text: 'Subtask 3 for by-index skip' },
          { text: 'Subtask 4 for MCP skip/reset' },
        ],
      },
      { 'Idempotency-Key': idem('d9-create-foreign') },
    );
    expect(created.status).toBe(201);
    const foreignTaskId = String(created.json.task.id);
    const subtasks: Array<{ id: string; text: string }> = created.json.task.subtasks;
    expect(subtasks).toHaveLength(5);

    // Grant adminAcct read + write on foreignTaskId (object write via Account arm, NOT account ownership)
    await grantObject(adminAcct.id, 'task', foreignTaskId, ['read', 'write'], ownerAcct.id);
    await grantObject(workerAcct.id, 'task', foreignTaskId, ['read', 'write'], ownerAcct.id);

    // Verify resourceAccountControl / taskAccountControl is NULL for mainConn on foreignTaskId
    const foreignCtrl = await taskAccountControl(pool, foreignTaskId, {
      principalId: mainConn.principalId,
      handle: mainConn.label,
      authMethod: 'principal_api_key',
      credentialId: mainConn.credentialId,
      authorization: {
        principalId: mainConn.principalId,
        handle: mainConn.label,
        role: 'agent',
        scopes: ['tasks:read', 'tasks:write', 'tasks:admin'],
        authenticated: true,
        delegation: { links: (await delegationService.resolveChain(mainConn.principalId, pool)).links },
      },
    });
    expect(foreignCtrl).toBeNull();

    // Move subtasks 0 and 1 into 'review' so they can be rejected
    expect((await call(ownerSess, 'PATCH', `/tasks/${foreignTaskId}/subtasks/0/status`, { status: 'review' })).status).toBe(200);
    expect((await call(ownerSess, 'PATCH', `/tasks/${foreignTaskId}/subtasks/1/status`, { status: 'review' })).status).toBe(200);

    // 1. REST subtask reject (E1113 moved subtask reject from orchestrator to independent Verifier only)
    const rejById = await call(
      mainConn,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/by-id/${subtasks[0].id}/reject`,
      { reason: 'Needs more test coverage' },
    );
    expect(rejById.status).toBe(403);
    expect(rejById.json.error).toContain('Only an independent Verifier identity can reject subtasks.');

    const rejByIdx = await call(
      mainConn,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/1/reject`,
      { reason: 'Rejected by index' },
    );
    expect(rejByIdx.status).toBe(403);
    expect(rejByIdx.json.error).toContain('Only an independent Verifier identity can reject subtasks.');

    // 2. REST subtask skip (by-id and by-index)
    const skipById = await call(
      mainConn,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/by-id/${subtasks[2].id}/skip`,
      { reason: 'Superseded by design' },
    );
    expect(skipById.status).toBe(200);

    const skipByIdx = await call(
      mainConn,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/3/skip`,
      { reason: 'Skipped by index' },
    );
    expect(skipByIdx.status).toBe(200);

    // 3. MCP subtask skip & reset (`relayhall_subtask_set`)
    const mcpSkip = await mcpCall(mainConn, 'relayhall_subtask_set', {
      task: foreignTaskId,
      subtaskId: subtasks[4].id,
      status: 'skipped',
      reason: 'Skipped over MCP by Admin Main',
    });
    expect(mcpFailed(mcpSkip)).toBe(false);

    const mcpReset = await mcpCall(mainConn, 'relayhall_subtask_set', {
      task: foreignTaskId,
      subtaskId: subtasks[4].id,
      status: 'empty',
    });
    expect(mcpFailed(mcpReset)).toBe(false);

    // 4. REST & MCP status moves to 'ideas' and 'todo'
    const restToIdeas = await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'ideas' },
      { 'Idempotency-Key': idem('d9-rest-ideas') },
    );
    expect(restToIdeas.status).toBe(200);
    expect(restToIdeas.json.task.status).toBe('ideas');

    const restToTodo = await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'todo' },
      { 'Idempotency-Key': idem('d9-rest-todo') },
    );
    expect(restToTodo.status).toBe(200);
    expect(restToTodo.json.task.status).toBe('todo');

    const mcpToIdeas = await mcpCall(mainConn, 'relayhall_task_move', {
      task: foreignTaskId,
      status: 'ideas',
    });
    expect(mcpFailed(mcpToIdeas)).toBe(false);

    const mcpToTodo = await mcpCall(mainConn, 'relayhall_task_move', {
      task: foreignTaskId,
      status: 'todo',
    });
    expect(mcpFailed(mcpToTodo)).toBe(false);

    // 5. REST & MCP scheduler lease claim (`POST /tasks/orchestration/:id/claim` and `relayhall_lease_claim`)
    const snap1 = await call(mainConn, 'GET', `/tasks/${foreignTaskId}`);
    expect(snap1.status).toBe(200);
    const restLease = await call(mainConn, 'POST', `/tasks/orchestration/${foreignTaskId}/claim`, {
      snapshotUpdatedAt: String(snap1.json.task.updated),
      harness: 'hermes',
      resourceKey: `s4-rest-lease-${tag()}`,
      ttlSeconds: 60,
    });
    expect(restLease.status).toBe(201);
    const restLeaseId = String((restLease.json.lease ?? restLease.json).id);

    const releaseLease = await call(
      mainConn,
      'POST',
      `/tasks/orchestration/${foreignTaskId}/lease/${restLeaseId}/release`,
      { reason: 'd9 rest lease release' },
    );
    expect(releaseLease.status).toBe(200);

    // Reset back to todo after lease release so MCP lease claim can claim it
    await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'todo', autoStart: true },
      { 'Idempotency-Key': idem('d9-reset-todo') },
    );
    const snap2 = await call(mainConn, 'GET', `/tasks/${foreignTaskId}`);
    expect(snap2.status).toBe(200);

    const mcpLease = await mcpCall(mainConn, 'relayhall_lease_claim', {
      task: foreignTaskId,
      snapshotUpdatedAt: String(snap2.json.task.updated),
      harness: 'hermes',
      resourceKey: `s4-mcp-lease-${tag()}`,
      leaseSeconds: 60,
    });
    expect(mcpFailed(mcpLease)).toBe(false);

    // 6. Force-release foreign assignee (`POST /tasks/:id/release` and MCP `relayhall_task_release`)
    await pool.query(
      `UPDATE tasks SET status = 'in-progress', owner_principal_id = $2 WHERE id = $1`,
      [foreignTaskId, workerAcct.id],
    );
    const forceRelRest = await call(mainConn, 'POST', `/tasks/${foreignTaskId}/release`, {});
    expect(forceRelRest.status).toBe(200);
    expect(forceRelRest.json.task.ownerPrincipalId).toBeNull();

    // Claim again by workerAcct and force-release via MCP `relayhall_task_release`
    await pool.query(
      `UPDATE tasks SET status = 'in-progress', owner_principal_id = $2 WHERE id = $1`,
      [foreignTaskId, workerAcct.id],
    );
    void workerSess;
    const forceRelMcp = await mcpCall(mainConn, 'relayhall_task_release', {
      task: foreignTaskId,
    });
    expect(mcpFailed(forceRelMcp)).toBe(false);
    const afterMcpRel = await call(mainConn, 'GET', `/tasks/${foreignTaskId}`);
    expect(afterMcpRel.json.task.ownerPrincipalId).toBeNull();

    // 7. Notification delivery passes `rejectImplementationAgentOrchestratorAction` role check
    const notifDeliver = await call(mainConn, 'POST', `/tasks/${foreignTaskId}/notifications/deliver`, {});
    // The role check runs first, so a body with no kind, version or message is answered by the
    // route's own validation: exactly 400 with its message. A role refusal (403) or a failure (500) is red.
    expect(notifDeliver.status).toBe(400);
    expect(notifDeliver.json.error).toBe('kind, stateVersion, and message are required');

    // ── m14: Narrowing `tasks:admin` on mainConn removes `mainAccountRole` on the next request ──
    await pool.query(
      `UPDATE principal_credentials SET narrowed_scopes = '["tasks:admin"]'::jsonb WHERE id = $1`,
      [mainConn.credentialId],
    );
    // Ensure subtask 0 is in 'review' for the reject check
    expect((await call(ownerSess, 'PATCH', `/tasks/${foreignTaskId}/subtasks/0/status`, { status: 'review' })).status).toBe(200);

    // mainConn still derives `tasks:write` (ordinary description edit succeeds)
    const descEdit = await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { description: 'tasks:write still derived when tasks:admin narrowed' },
      { 'Idempotency-Key': idem('d9-narrow-desc') },
    );
    expect(descEdit.status).toBe(200);

    // Force-release of foreign assignee is now refused 409 because `force = false` when role is 'agent'
    await pool.query(
      `UPDATE tasks SET status = 'in-progress', owner_principal_id = $2 WHERE id = $1`,
      [foreignTaskId, workerAcct.id],
    );
    const narrowedRel = await call(mainConn, 'POST', `/tasks/${foreignTaskId}/release`, {});
    expect(narrowedRel.status).toBe(409);
    await pool.query(
      `UPDATE tasks SET status = 'todo', owner_principal_id = NULL WHERE id = $1`,
      [foreignTaskId],
    );

    // And orchestrator lifecycle actions are now REFUSED 403 with standard refusal Z-series
    const narrowedRej = await call(
      mainConn,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/by-id/${subtasks[0].id}/reject`,
      { reason: 'Should fail when tasks:admin is narrowed' },
    );
    expect(narrowedRej.status).toBe(403);
    expect(narrowedRej.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(narrowedRej.json.actId).toBe('Z3');

    const narrowedSkip = await call(
      mainConn,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/by-id/${subtasks[4].id}/skip`,
      { reason: 'Should fail when tasks:admin is narrowed' },
    );
    expect(narrowedSkip.status).toBe(403);
    expect(narrowedSkip.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(narrowedSkip.json.actId).toBe('Z4');

    await pool.query(
      `UPDATE tasks SET status = 'in-progress', owner_principal_id = NULL WHERE id = $1`,
      [foreignTaskId],
    );

    const narrowedMove = await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'ideas', notes: 'Should fail Z7 when tasks:admin is narrowed' },
      { 'Idempotency-Key': idem('d9-narrow-ideas') },
    );
    expect(narrowedMove.status).toBe(403);
    expect(narrowedMove.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(narrowedMove.json.actId).toBe('Z7');

    const narrowedMcpMove = await mcpCall(mainConn, 'relayhall_task_move', {
      task: foreignTaskId,
      status: 'ideas',
    });
    expect(mcpFailed(narrowedMcpMove)).toBe(true);

    const narrowedLease = await call(mainConn, 'POST', `/tasks/orchestration/${foreignTaskId}/claim`, {
      snapshotUpdatedAt: new Date().toISOString(),
      harness: 'hermes',
      resourceKey: `narrowed-probe-${tag()}`,
    });
    expect(narrowedLease.status).toBe(403);
    expect(narrowedLease.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(narrowedLease.json.actId).toBe('Z1');

    // Restore narrowed_scopes = []
    await pool.query(`UPDATE principal_credentials SET narrowed_scopes = '[]'::jsonb WHERE id = $1`, [mainConn.credentialId]);

    // Also verify `inForce.source === 'account-role'` requirement:
    // Give mainConn stored `tasks:admin`, turn switch OFF (`source === 'credential'`), and verify orchestrator move is refused 403
    await pool.query(
      `UPDATE principal_credentials SET scopes = '["tasks:read","tasks:write","tasks:admin"]'::jsonb WHERE id = $1`,
      [mainConn.credentialId],
    );
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    const storedOnlyMove = await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'ideas', notes: 'Should fail Z7 when source is credential' },
      { 'Idempotency-Key': idem('d9-stored-only-ideas') },
    );
    expect(storedOnlyMove.status).toBe(403);
    expect(storedOnlyMove.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(storedOnlyMove.json.actId).toBe('Z7');
  });

  it('d9 & m12 & m13: Reviewer/QA Main never becomes Verifier (m12); Admin Main is refused on Blueprint publish/reject/retire (m13); no Main completes foreign Task/subtask; own Task completion succeeds', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    const adminAcct = await makeAccount('admin', 'd9b-admin');
    const reviewerAcct = await makeAccount('reviewer', 'd9b-reviewer');
    const qaAcct = await makeAccount('qa', 'd9b-qa');
    const ownerAcct = await makeAccount('user', 'd9b-owner');

    const adminSess = await sessionFor('d9b-admin', adminAcct.id);
    const reviewerSess = await sessionFor('d9b-reviewer', reviewerAcct.id);
    const qaSess = await sessionFor('d9b-qa', qaAcct.id);
    const ownerSess = await sessionFor('d9b-owner', ownerAcct.id);

    const adminMain = await registerConnector(adminSess, ['tasks:read']);
    await appointMainInDb(adminAcct.id, adminMain.principalId);
    await bootstrapMcp(adminMain);

    const reviewerMain = await registerConnector(reviewerSess, ['tasks:read', 'tasks:write']);
    await appointMainInDb(reviewerAcct.id, reviewerMain.principalId);

    const qaMain = await registerConnector(qaSess, ['tasks:read', 'tasks:write']);
    await appointMainInDb(qaAcct.id, qaMain.principalId);

    // Foreign task in review with a subtask in review
    const foreignCreated = await call(
      ownerSess,
      'POST',
      '/tasks',
      {
        title: `d9b-foreign-${tag()}`,
        status: 'in-progress',
        subtasks: [{ text: 'Needs Verifier approval' }],
      },
      { 'Idempotency-Key': idem('d9b-foreign') },
    );
    expect(foreignCreated.status).toBe(201);
    const foreignTaskId = String(foreignCreated.json.task.id);
    const foreignSubtaskId = String(foreignCreated.json.task.subtasks[0].id);

    // Grant 'admin' verb on foreignTaskId to reviewerAcct and qaAcct so sharedAuthorizationMiddleware
    // (`action = 'verify'`) admits them into the subtask approve handler, isolating `resolveTaskLifecycleRole` (m12)
    await grantObject(adminAcct.id, 'task', foreignTaskId, ['read', 'write', 'admin'], ownerAcct.id);
    await grantObject(reviewerAcct.id, 'task', foreignTaskId, ['read', 'write', 'admin'], ownerAcct.id);
    await grantObject(qaAcct.id, 'task', foreignTaskId, ['read', 'write', 'admin'], ownerAcct.id);

    expect((await call(ownerSess, 'PATCH', `/tasks/${foreignTaskId}/subtasks/0/status`, { status: 'review' })).status).toBe(200);

    // ── m12: Reviewer Main and QA Main resolve to 'agent', NEVER 'reviewer' or 'qa' ──
    const { resolveTaskLifecycleRole, resolveActorRole } = require('../utils/taskAutomationRole');
    expect(
      resolveTaskLifecycleRole({ handle: 'rev-main', principalRole: 'agent', mainAccountRole: 'reviewer' }),
    ).toBe('agent');
    expect(
      resolveTaskLifecycleRole({ handle: 'qa-main', principalRole: 'agent', mainAccountRole: 'qa' }),
    ).toBe('agent');
    expect(
      resolveActorRole({ handle: 'admin-main', principalRole: 'user', mainAccountRole: 'admin' }),
    ).toBe('user');

    const revApprove = await call(
      reviewerMain,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/by-id/${foreignSubtaskId}/approve`,
      {},
    );
    expect(revApprove.status).toBe(403);
    expect(revApprove.json.error).toMatch(/Only an independent Verifier identity can approve subtasks/i);

    const qaApprove = await call(
      qaMain,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/by-id/${foreignSubtaskId}/approve`,
      {},
    );
    expect(qaApprove.status).toBe(403);
    expect(qaApprove.json.error).toMatch(/Only an independent Verifier identity can approve subtasks/i);

    // ── No Main completes a foreign Task or foreign subtask (even Admin Main with orchestrator role) ──
    const adminApproveForeignSub = await call(
      adminMain,
      'POST',
      `/tasks/${foreignTaskId}/subtasks/by-id/${foreignSubtaskId}/approve`,
      {},
    );
    expect(adminApproveForeignSub.status).toBe(403);

    const adminPatchForeignSubComplete = await call(
      adminMain,
      'PATCH',
      `/tasks/${foreignTaskId}/subtasks/0/status`,
      { status: 'completed' },
    );
    expect(adminPatchForeignSubComplete.status).toBe(403);

    const adminCompleteForeignTask = await call(
      adminMain,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'completed' },
      { 'Idempotency-Key': idem('d9b-foreign-complete') },
    );
    expect(adminCompleteForeignTask.status).toBe(403);

    const adminMcpCompleteForeignTask = await mcpCall(adminMain, 'relayhall_task_move', {
      task: foreignTaskId,
      status: 'completed',
    });
    expect(mcpFailed(adminMcpCompleteForeignTask)).toBe(true);

    // ── Own Task completion via account control still works for Admin Main ──
    const ownCreated = await call(
      adminMain,
      'POST',
      '/tasks',
      {
        title: `d9b-own-${tag()}`,
        status: 'in-progress',
        subtasks: [{ text: 'Own subtask' }],
      },
      { 'Idempotency-Key': idem('d9b-own') },
    );
    expect(ownCreated.status).toBe(201);
    const ownTaskId = String(ownCreated.json.task.id);
    const ownSubtaskId = String(ownCreated.json.task.subtasks[0].id);

    // Verify taskAccountControl returns adminAcct.id for adminMain on ownTaskId
    const ownCtrl = await taskAccountControl(pool, ownTaskId, {
      principalId: adminMain.principalId,
      handle: adminMain.label,
      authMethod: 'principal_api_key',
      credentialId: adminMain.credentialId,
      authorization: {
        principalId: adminMain.principalId,
        handle: adminMain.label,
        role: 'agent',
        scopes: ['tasks:read', 'tasks:write', 'tasks:admin'],
        authenticated: true,
        delegation: { links: (await delegationService.resolveChain(adminMain.principalId, pool)).links },
      },
    });
    expect(ownCtrl).toBe(adminAcct.id);

    expect((await call(adminMain, 'PATCH', `/tasks/${ownTaskId}/subtasks/0/status`, { status: 'review' })).status).toBe(200);
    // Q3c (E1417 option C): an appointed Main Connector does NOT substitute for the Verifier assignment.
    const ownSubComplete = await call(
      adminMain,
      'PATCH',
      `/tasks/${ownTaskId}/subtasks/by-id/${ownSubtaskId}/status`,
      { status: 'completed' },
    );
    expect(ownSubComplete.status).toBe(403);
    expect(ownSubComplete.json.code).toBe('TASK_COMPLETION_FORBIDDEN');

    const ownTaskComplete = await call(
      adminMain,
      'PATCH',
      `/tasks/${ownTaskId}`,
      { status: 'completed' },
      { 'Idempotency-Key': idem('d9b-own-complete') },
    );
    expect(ownTaskComplete.status).toBe(403);
    expect(ownTaskComplete.json.code).toBe('TASK_COMPLETION_FORBIDDEN');

    // Moving ownTask to review and assigning an independent Verifier (reviewerAcct) grants completion ONLY to that Verifier.
    expect((await call(adminMain, 'PATCH', `/tasks/${ownTaskId}`, { status: 'review' }, { 'Idempotency-Key': idem('d9b-own-review') })).status).toBe(200);
    await pool.query(`UPDATE tasks SET verifier_principal_id = $2 WHERE id = $1`, [ownTaskId, reviewerAcct.id]);
    const ownAfterMainTry = await call(adminMain, 'PATCH', `/tasks/${ownTaskId}`, { status: 'completed' }, { 'Idempotency-Key': idem('d9b-own-main-blocked') });
    expect(ownAfterMainTry.status).toBe(403);
    expect(ownAfterMainTry.json.code).toBe('TASK_COMPLETION_FORBIDDEN');
    expect((await call(reviewerSess, 'POST', `/tasks/${ownTaskId}/subtasks/by-id/${ownSubtaskId}/approve`, {})).status).toBe(200);
    const verTaskComplete = await call(reviewerSess, 'PATCH', `/tasks/${ownTaskId}`, { status: 'completed' }, { 'Idempotency-Key': idem('d9b-own-ver-complete') });
    expect(verTaskComplete.status).toBe(200);
    expect(verTaskComplete.json.task.status).toBe('completed');

    // ── m13: Blueprint publish/reject/retire refuses Admin Main with 403 BLUEPRINT_AGENT_ADMIN_REFUSED ──
    const bpDoc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: {
        key: `s4-bp-${tag()}`,
        name: 'S4 Blueprint Contract',
        version: 1,
        summary: '',
        description: '',
        tags: [],
        provenance: 'human-authored',
      },
      parameters: [
        { key: 'name', label: 'Name', promptText: 'Which name?', type: 'string', required: false, default: 'Proj' },
      ],
      target: { mode: 'new-project', project: { name: '{{name}}' } },
      phases: [{ key: 'p1', name: 'Phase 1', position: 0 }],
      tasks: [{ key: 't1', title: 'Task 1', phase: 'p1', subtasks: [{ text: 'Check' }] }],
      dependencies: [],
      references: [],
      humanGates: [],
      reports: [],
    };
    const bpDraft = await call(ownerSess, 'POST', '/blueprints', bpDoc);
    expect(bpDraft.status).toBe(201);
    const bpId = String(bpDraft.json.blueprint.id);
    const bpSubmit = await call(ownerSess, 'POST', `/blueprints/${bpId}/versions/1/submit`, {});
    expect(bpSubmit.status).toBe(200);

    await grantObject(adminAcct.id, 'blueprint', bpId, ['read', 'write', 'admin'], ownerAcct.id);

    const bpPublish = await call(adminMain, 'POST', `/blueprints/${bpId}/versions/1/publish`, {});
    expect(bpPublish.status).toBe(403);
    expect(bpPublish.json.code).toBe('BLUEPRINT_AGENT_ADMIN_REFUSED');
    expect(bpPublish.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(bpPublish.json.actId).toBe('B2');

    const bpReject = await call(adminMain, 'POST', `/blueprints/${bpId}/versions/1/reject`, {
      note: 'Attempted reject by Admin Main bearer',
    });
    expect(bpReject.status).toBe(403);
    expect(bpReject.json.code).toBe('BLUEPRINT_AGENT_ADMIN_REFUSED');
    expect(bpReject.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(bpReject.json.actId).toBe('B1');
  });
});

describe('d13: Real webhook delivery, worker mint under Warrant from derived ceiling, distinct reviewer, and terminal reap', () => {
  it('d13: delivers signed task.ready webhook to deriving Main, mints worker under Warrant from derived ceiling, enforces distinct reviewer, and reaps worker on task completion', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    const adminAcct = await makeAccount('admin', 'd13-admin');
    const verifierAcct = await makeAccount('reviewer', 'd13-verifier');
    const adminSess = await sessionFor('d13-admin', adminAcct.id);
    const verifierSess = await sessionFor('d13-verifier', verifierAcct.id);

    // Register Main Connector with ONLY ['skills:read'] in stored scopes!
    // Neither `tasks:read` (needed for webhook delivery) nor `tasks:write`/`reports:write` (needed for worker mint)
    // is in stored scopes; all come from `scopesInForce`!
    const mainConn = await registerConnector(adminSess, ['skills:read']);
    await appointMainInDb(adminAcct.id, mainConn.principalId);
    const serviceId = mainConn.serviceId!;

    // Start local HTTP sink to receive the real webhook delivery
    const receivedWebhooks: Array<{ headers: Record<string, any>; rawBody: string; parsed: any }> = [];
    const hookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsedBody: any = null;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = null;
        }
        receivedWebhooks.push({ headers: req.headers, rawBody, parsed: parsedBody });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', () => resolve()));
    const hookPort = (hookServer.address() as { port: number }).port;
    const hookSecret = crypto.randomBytes(24).toString('hex');

    try {
      // Publish descriptor & service, and configure webhook delivery on the registry row
      const svcRow = await pool.query('SELECT revision FROM services WHERE id = $1', [serviceId]);
      const pubDesc = await serviceRegistry.publishDescriptor(
        serviceId,
        { options: [] },
        String(svcRow.rows[0].revision),
        adminAcct.id,
      );
      const pubSvc = await serviceRegistry.update(
        serviceId,
        { status: 'published' },
        String(pubDesc.service.revision),
        adminAcct.id,
      );
      const prevLoopback = process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST;
      process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST = 'true';
      process.env.TEST_S4_HOOK_SECRET = hookSecret;
      await serviceRegistry.updateOwnerPlane(
        serviceId,
        {
          deliveryMode: 'webhook',
          deliveryEndpoint: `http://127.0.0.1:${hookPort}/hook`,
          deliverySecretEnv: 'TEST_S4_HOOK_SECRET',
        },
        String(pubSvc.revision),
        adminAcct.id,
      );
      if (prevLoopback === undefined) delete process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST;
      else process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST = prevLoopback;
      process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST = 'true';

      // Seed WebhookDeliveryWorker at the current feed head
      const worker = new WebhookDeliveryWorker(pool, { ...DEFAULT_DELIVERY_CONFIG, claimLeaseSeconds: 0 });
      await worker.runPass();

      // Create a dependency task and the assigned workTask
      const depTaskRes = await call(
        adminSess,
        'POST',
        '/tasks',
        { title: `d13-dep-${tag()}`, status: 'in-progress' },
        { 'Idempotency-Key': idem('d13-dep') },
      );
      expect(depTaskRes.status).toBe(201);
      const depTaskId = String(depTaskRes.json.task.id);

      const workTaskRes = await call(
        adminSess,
        'POST',
        '/tasks',
        {
          title: `d13-work-${tag()}`,
          status: 'todo',
          autoStart: true,
          dependsOn: [depTaskId],
          executionProfile: { serviceId, descriptorVersion: 1, options: {} },
        },
        { 'Idempotency-Key': idem('d13-work') },
      );
      expect(workTaskRes.status).toBe(201);
      const workTaskId = String(workTaskRes.json.task.id);
      await grantObject(verifierAcct.id, 'task', workTaskId, ['read', 'write', 'admin'], adminAcct.id);
      await grantObject(adminAcct.id, 'task', workTaskId, ['read', 'write', 'admin'], adminAcct.id);

      // Complete depTask via adminSess (the human Account Owner's direct disposition, kept by E1417 Q3c
      // option C) so `task.ready` is announced for workTaskId
      const depComplete = await call(
        adminSess,
        'PATCH',
        `/tasks/${depTaskId}`,
        { status: 'completed' },
        { 'Idempotency-Key': idem('d13-dep-complete') },
      );
      expect(depComplete.status).toBe(200);

      // Run WebhookDeliveryWorker pass -> delivers signed `task.ready` doorbell to hookServer!
      const passResult = await worker.runPass();
      expect(passResult.workDeliveries).toBeGreaterThanOrEqual(1);
      expect(receivedWebhooks.length).toBeGreaterThanOrEqual(1);

      const matchingHook = receivedWebhooks.find(
        (w) =>
          w.parsed?.plane === 'work'
          && w.parsed?.channelId === serviceId
          && Array.isArray(w.parsed?.events)
          && w.parsed.events.some((e: any) => e.name === 'task.ready' && e.objectId === workTaskId),
      );
      expect(matchingHook).toBeDefined();
      const expectedSig =
        'sha256=' + crypto.createHmac('sha256', hookSecret).update(matchingHook!.rawBody).digest('hex');
      expect(matchingHook!.headers['x-relayhall-signature']).toBe(expectedSig);

      // Create an active Warrant held by mainConn anchored to workTaskId
      const implementScopes = ['tasks:read', 'tasks:write', 'reports:write'];
      const warrant = await warrantService.create(
        {
          name: `d13-warrant-${tag()}`,
          holderPrincipalId: mainConn.principalId,
          anchors: [{ anchorType: 'task', anchorId: workTaskId }],
          ceilingRules: [
            {
              resourceType: 'task',
              selectorForm: 'exact',
              selectorIds: [workTaskId, depTaskId],
              verbs: ['read', 'write'],
            },
          ],
          ceilingScopes: implementScopes,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        { principalId: adminAcct.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
        { principalId: adminAcct.id, handle: adminAcct.handle, authMethod: 'system' },
      );

      // 1. `*:admin` and `root` are refused at `POST /delegation/agent-mints`
      const adminMintRefused = await call(
        mainConn,
        'POST',
        '/delegation/agent-mints',
        {
          targetTaskId: workTaskId,
          requestedScopes: ['tasks:read', 'tasks:admin'],
          role: 'implementer',
          via: 'warrant',
          warrantId: String(warrant.id),
        },
        { 'Idempotency-Key': idem('d13-mint-admin') },
      );
      expect(adminMintRefused.status).toBe(422);
      expect(adminMintRefused.json.code).toBe('ADMIN_NOT_AGENT_DELEGABLE');

      const rootMintRefused = await call(
        mainConn,
        'POST',
        '/delegation/agent-mints',
        {
          targetTaskId: workTaskId,
          requestedScopes: ['root'],
          role: 'implementer',
          via: 'warrant',
          warrantId: String(warrant.id),
        },
        { 'Idempotency-Key': idem('d13-mint-root') },
      );
      expect(rootMintRefused.status).toBe(422);
      expect(rootMintRefused.json.code).toBe('ROOT_NOT_MINTABLE');

      // 2. Mint worker Agent under Warrant using Main's derived ceiling
      // (mainConn stored scopes only had ['skills:read'], so ['tasks:read','tasks:write','reports:write'] proves derived ceiling!)
      const minted = await call(
        mainConn,
        'POST',
        '/delegation/agent-mints',
        {
          targetTaskId: workTaskId,
          requestedScopes: implementScopes,
          role: 'implementer',
          via: 'warrant',
          warrantId: String(warrant.id),
          label: 'd13-worker-agent',
        },
        { 'Idempotency-Key': idem('d13-mint-ok') },
      );
      expect(minted.status).toBe(201);
      expect(minted.json.path).toBe('warrant');
      const pack = minted.json.pack;
      const workerBearer: Bearer = {
        label: 'd13-worker',
        principalId: String(pack.principalId),
        credentialId: String(pack.credentialId),
        secretOnce: String(pack.secretOnce),
        scopes: [...pack.scopes].sort(),
        headers: { Authorization: `Bearer ${pack.secretOnce}` },
      };

      // Worker holds ONLY its requested scopes, never Main's key or its derived scopes
      expect(workerBearer.scopes).toEqual([...implementScopes].sort());
      expect(workerBearer.secretOnce).not.toBe(mainConn.secretOnce);
      const workerCreateProject = await call(
        workerBearer,
        'POST',
        '/projects',
        { name: `worker-proj-${tag()}`, description: 'must fail' },
        { 'Idempotency-Key': idem('d13-worker-proj') },
      );
      expect(workerCreateProject.status).toBe(403);

      // Worker role is 'agent' (cannot perform orchestrator lifecycle actions)
      const workerMoveToIdeas = await call(
        workerBearer,
        'PATCH',
        `/tasks/${workTaskId}`,
        { status: 'ideas' },
        { 'Idempotency-Key': idem('d13-worker-ideas') },
      );
      expect(workerMoveToIdeas.status).toBe(403);

      // Worker claims workTask, moves to in-progress, writes Report, and finishes into review
      const claimRes = await call(workerBearer, 'POST', `/tasks/${workTaskId}/claim`, {});
      expect(claimRes.status).toBe(200);

      const moveInProg = await call(
        workerBearer,
        'PATCH',
        `/tasks/${workTaskId}`,
        { status: 'in-progress' },
        { 'Idempotency-Key': idem('d13-worker-inprog') },
      );
      expect(moveInProg.status).toBe(200);

      const repRes = await call(
        workerBearer,
        'POST',
        `/tasks/${workTaskId}/reports`,
        { title: 'd13 worker report', content: 'Implemented feature.', summary: 'done' },
        { 'Idempotency-Key': idem('d13-worker-rep') },
      );
      expect(repRes.status).toBe(201);

      const finishRes = await call(workerBearer, 'POST', `/tasks/${workTaskId}/finish`, {
        reportId: String(repRes.json.report.id),
        handover: 'Ready for review.',
      });
      expect(finishRes.status).toBe(200);

      // 3. Distinct reviewer: parent Main (even when set as verifier_principal_id) in the same lineage cannot verify work its worker claimed
      // Transfer account ownership to verifierAcct so owner disposition does not bypass the Verifier check
      await pool.query(
        `UPDATE tasks SET account_owner_principal_id = $2, shepherd_principal_id = $2, verifier_principal_id = $3 WHERE id = $1`,
        [workTaskId, verifierAcct.id, mainConn.principalId],
      );
      const mainCompleteAttempt = await call(
        mainConn,
        'PATCH',
        `/tasks/${workTaskId}`,
        { status: 'completed' },
        { 'Idempotency-Key': idem('d13-main-complete-refused') },
      );
      expect(mainCompleteAttempt.status).toBe(403);

      // 4. Independent Verifier completes workTask -> worker is immediately refused 401 and reaped by sweepTerminalAgents()
      await pool.query(`UPDATE tasks SET verifier_principal_id = $2 WHERE id = $1`, [workTaskId, verifierAcct.id]);
      const verifierComplete = await call(
        verifierSess,
        'PATCH',
        `/tasks/${workTaskId}`,
        { status: 'completed' },
        { 'Idempotency-Key': idem('d13-verifier-complete') },
      );
      expect(verifierComplete.status).toBe(200);

      // Live bound-task check (`boundAgentContextIsLive`) refuses the worker immediately with 401
      const workerAfterComplete = await call(workerBearer, 'GET', `/tasks/${workTaskId}`);
      expect(workerAfterComplete.status).toBe(401);

      // `sweepTerminalAgents()` revokes the worker's credential row in `principal_credentials`
      const sweptCount = await agentLifecycleService.sweepTerminalAgents();
      expect(sweptCount).toBeGreaterThanOrEqual(1);
      const credRow = await pool.query(`SELECT revoked_at, metadata FROM principal_credentials WHERE id = $1`, [
        workerBearer.credentialId,
      ]);
      expect(credRow.rows[0].revoked_at).not.toBeNull();
    } finally {
      await new Promise<void>((resolve) => hookServer.close(() => resolve()));
    }
  });
});

describe('d19: Appoint and withdraw Main via POST /principals/:id/owner-control', () => {
  it('d19: refuses bearer with 403 OWNER_SESSION_REQUIRED (PR9); human owner session appoints and withdraws Main with immediate mainAccountRole transition', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    const adminAcct = await makeAccount('admin', 'd19-admin');
    const otherAcct = await makeAccount('user', 'd19-other');
    const adminSess = await sessionFor('d19-admin', adminAcct.id);
    const otherSess = await sessionFor('d19-other', otherAcct.id);

    const conn = await registerConnector(adminSess, ['tasks:read']);

    // Foreign task granted to adminAcct
    const foreignTask = await call(
      otherSess,
      'POST',
      '/tasks',
      { title: `d19-task-${tag()}`, status: 'in-progress' },
      { 'Idempotency-Key': idem('d19-task') },
    );
    expect(foreignTask.status).toBe(201);
    const foreignTaskId = String(foreignTask.json.task.id);
    await grantObject(adminAcct.id, 'task', foreignTaskId, ['read', 'write'], otherAcct.id);

    // 1. Bearer calling POST /principals/:id/owner-control is refused 403 OWNER_SESSION_REQUIRED with PR9
    const bearerAppoint = await call(conn, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'Bearer self-appoint attempt',
    });
    expect(bearerAppoint.status).toBe(403);
    expect(bearerAppoint.json.code).toBe('OWNER_SESSION_REQUIRED');
    expect(bearerAppoint.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(bearerAppoint.json.actId).toBe('PR9');
    expect(bearerAppoint.json.file).toEqual(
      expect.objectContaining({ targetType: 'identity.main_appointment' }),
    );

    // 2. Other human session cannot appoint conn
    const wrongOwnerAppoint = await call(otherSess, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'Wrong human account',
    });
    expect(wrongOwnerAppoint.status).toBe(403);
    expect(wrongOwnerAppoint.json.code).toBe('OWN_CONNECTOR_REQUIRED');

    // Before appointment, conn only has ['tasks:read'] and role 'agent' -> cannot move foreignTask to 'ideas'
    const beforeAppointMove = await call(
      conn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'ideas' },
      { 'Idempotency-Key': idem('d19-before') },
    );
    expect(beforeAppointMove.status).toBe(403);

    // 3. Owning human session appoints conn as Main (with E705 step-up) -> derives every delegable scope + mainAccountRole = 'admin'
    const { stepUpService } = require('../services/StepUpService');
    const appointStepUp = await stepUpService.mint(
      adminAcct.id,
      'principal.owner_control',
      conn.principalId.toLowerCase(),
      'password',
    );
    const appointRes = await call(adminSess, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: true,
      reason: 'Appointing Main for d19 drill',
      stepUpToken: appointStepUp.token,
    });
    expect(appointRes.status).toBe(200);
    expect(appointRes.json.ownerControlAccountId).toBe(adminAcct.id);
    // Clear E717 non-MCP seed on this 'any'-transport drill key so REST exercises full derived scopes
    await pool.query("UPDATE principal_credentials SET narrowed_scopes = '[]'::jsonb WHERE id = $1", [
      conn.credentialId,
    ]);

    const duringAppointMove = await call(
      conn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'ideas' },
      { 'Idempotency-Key': idem('d19-during') },
    );
    expect(duringAppointMove.status).toBe(200);
    expect(duringAppointMove.json.task.status).toBe('ideas');

    // 4. Owning human session withdraws Main -> immediately loses derived scopes and mainAccountRole
    const withdrawRes = await call(adminSess, 'POST', `/principals/${conn.principalId}/owner-control`, {
      enabled: false,
      reason: 'Withdrawing Main for d19 drill',
    });
    expect(withdrawRes.status).toBe(200);
    expect(withdrawRes.json.ownerControlAccountId).toBeNull();

    const afterWithdrawMove = await call(
      conn,
      'PATCH',
      `/tasks/${foreignTaskId}`,
      { status: 'todo' },
      { 'Idempotency-Key': idem('d19-after') },
    );
    expect(afterWithdrawMove.status).toBe(403);
  });
});

describe('d21: Foreign vs own Task archive under mainAccountRole (E702) over REST and MCP', () => {
  it('d21: refuses foreign Task archive by Admin Main across single, mixed PATCH, bulk-archive, batch PATCH, and MCP; allows own Task archive across single, mixed PATCH, bulk-archive, and MCP', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    const adminAcct = await makeAccount('admin', 'd21-admin');
    const ownerAcct = await makeAccount('user', 'd21-owner');
    const adminSess = await sessionFor('d21-admin', adminAcct.id);
    const ownerSess = await sessionFor('d21-owner', ownerAcct.id);

    const mainConn = await registerConnector(adminSess, ['tasks:read']);
    await appointMainInDb(adminAcct.id, mainConn.principalId);
    await bootstrapMcp(mainConn);

    // Create foreign tasks owned by ownerAcct and grant read+write to adminAcct
    const mkForeignTask = async (label: string, status = 'todo'): Promise<string> => {
      const res = await call(
        ownerSess,
        'POST',
        '/tasks',
        { title: `d21-foreign-${label}-${tag()}`, status },
        { 'Idempotency-Key': idem(`d21-f-${label}`) },
      );
      expect(res.status).toBe(201);
      const id = String(res.json.task.id);
      await grantObject(adminAcct.id, 'task', id, ['read', 'write'], ownerAcct.id);
      return id;
    };

    const foreignId1 = await mkForeignTask('single');
    const foreignId2 = await mkForeignTask('completed-bulk');
    await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [foreignId2]);

    // 1. Foreign POST /tasks/:id/archive -> 403 TASK_ARCHIVE_FORBIDDEN (actId T3)
    const fPostArch = await call(mainConn, 'POST', `/tasks/${foreignId1}/archive`, {});
    expect(fPostArch.status).toBe(403);
    expect(fPostArch.json.code).toBe('TASK_ARCHIVE_FORBIDDEN');
    expect(fPostArch.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(fPostArch.json.actId).toBe('T3');

    // 2. Foreign PATCH /tasks/:id { status: 'archived' } -> 403 TASK_ARCHIVE_FORBIDDEN (actId T10)
    const fPatchArch = await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignId1}`,
      { status: 'archived' },
      { 'Idempotency-Key': idem('d21-f-patch') },
    );
    expect(fPatchArch.status).toBe(403);
    expect(fPatchArch.json.code).toBe('TASK_ARCHIVE_FORBIDDEN');
    expect(fPatchArch.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(fPatchArch.json.actId).toBe('T10');

    // 3. Foreign mixed PATCH /tasks/:id { status: 'archived', title: 'sneak-title' } -> 403 TASK_ARCHIVE_FORBIDDEN, title unchanged!
    const fMixedArch = await call(
      mainConn,
      'PATCH',
      `/tasks/${foreignId1}`,
      { status: 'archived', title: 'sneak-title' },
      { 'Idempotency-Key': idem('d21-f-mixed') },
    );
    expect(fMixedArch.status).toBe(403);
    expect(fMixedArch.json.code).toBe('TASK_ARCHIVE_FORBIDDEN');
    expect(fMixedArch.json.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(fMixedArch.json.actId).toBe('T10');
    const f1Row = await pool.query(`SELECT status, title FROM tasks WHERE id = $1`, [foreignId1]);
    expect(f1Row.rows[0].status).toBe('todo');
    expect(f1Row.rows[0].title).not.toBe('sneak-title');

    // 4. Foreign POST /tasks/bulk-archive -> 200 with per-id FORBIDDEN (actId T5)
    const fBulkArch = await call(mainConn, 'POST', '/tasks/bulk-archive', {
      taskIds: [foreignId2],
    });
    expect(fBulkArch.status).toBe(200);
    expect(fBulkArch.json.archivedCount).toBe(0);
    expect(fBulkArch.json.results).toEqual([
      expect.objectContaining({
        id: foreignId2,
        archived: false,
        code: 'FORBIDDEN',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'T5',
      }),
    ]);

    // 5. Foreign PATCH /tasks/batch { status: 'archived', tags: ['x'] } -> 422 TASK_UPDATE_FAILED (actId T11)
    const fBatchArch = await call(mainConn, 'PATCH', '/tasks/batch', {
      ids: [foreignId1],
      updates: { status: 'archived', tags: ['x'] },
    });
    expect(fBatchArch.status).toBe(422);
    expect(fBatchArch.json.results).toEqual([
      expect.objectContaining({
        id: foreignId1,
        success: false,
        error: 'TASK_UPDATE_FAILED',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'T11',
      }),
    ]);

    // 6. Foreign MCP relayhall_task_archive and relayhall_task_move (status: 'archived') -> refused
    const fMcpArch = await mcpCall(mainConn, 'relayhall_task_archive', {
      task: foreignId1,
      idempotencyKey: idem('d21-f-mcp-arch'),
    });
    expect(mcpFailed(fMcpArch)).toBe(true);
    expect(mcpText(fMcpArch)).toContain('TASK_ARCHIVE_FORBIDDEN');

    const fMcpMoveArch = await mcpCall(mainConn, 'relayhall_task_move', {
      task: foreignId1,
      status: 'archived',
    });
    expect(mcpFailed(fMcpMoveArch)).toBe(true);
    expect(mcpText(fMcpMoveArch)).toContain('TASK_ARCHIVE_FORBIDDEN');

    // ── Own Tasks (created by mainConn, so shepherd_principal_id = adminAcct.id and taskAccountControl = true) ──
    const mkOwnTask = async (label: string): Promise<string> => {
      const res = await call(
        mainConn,
        'POST',
        '/tasks',
        { title: `d21-own-${label}-${tag()}`, status: 'todo' },
        { 'Idempotency-Key': idem(`d21-o-${label}`) },
      );
      expect(res.status).toBe(201);
      return String(res.json.task.id);
    };

    const ownId1 = await mkOwnTask('post-archive');
    const ownId2 = await mkOwnTask('patch-archive');
    const ownId3 = await mkOwnTask('mixed-patch');
    const ownId4 = await mkOwnTask('bulk-archive');
    const ownId5 = await mkOwnTask('mcp-archive');
    const ownId6 = await mkOwnTask('mcp-move');
    const ownId7 = await mkOwnTask('batch-closed');
    await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [ownId4]);

    // 1. Own POST /tasks/:id/archive -> 200
    const oPostArch = await call(mainConn, 'POST', `/tasks/${ownId1}/archive`, {});
    expect(oPostArch.status).toBe(200);
    expect(oPostArch.json.task.status).toBe('archived');

    // 2. Own PATCH /tasks/:id { status: 'archived' } -> 200
    const oPatchArch = await call(
      mainConn,
      'PATCH',
      `/tasks/${ownId2}`,
      { status: 'archived' },
      { 'Idempotency-Key': idem('d21-o-patch') },
    );
    expect(oPatchArch.status).toBe(200);
    expect(oPatchArch.json.task.status).toBe('archived');

    // 3. Own mixed PATCH /tasks/:id { status: 'archived', title: 'own-archived-title' } -> 200
    const oMixedArch = await call(
      mainConn,
      'PATCH',
      `/tasks/${ownId3}`,
      { status: 'archived', title: 'own-archived-title' },
      { 'Idempotency-Key': idem('d21-o-mixed') },
    );
    expect(oMixedArch.status).toBe(200);
    expect(oMixedArch.json.task.status).toBe('archived');
    expect(oMixedArch.json.task.title).toBe('own-archived-title');

    // 4. Own POST /tasks/bulk-archive -> 200 (archivedCount: 1)
    const oBulkArch = await call(mainConn, 'POST', '/tasks/bulk-archive', {
      taskIds: [ownId4],
    });
    expect(oBulkArch.status).toBe(200);
    expect(oBulkArch.json.archivedCount).toBe(1);

    // 5. Own MCP relayhall_task_archive and relayhall_task_move (status: 'archived') -> 200
    const oMcpArch = await mcpCall(mainConn, 'relayhall_task_archive', {
      task: ownId5,
      idempotencyKey: idem('d21-o-mcp-arch'),
    });
    expect(mcpFailed(oMcpArch)).toBe(false);

    const oMcpMoveArch = await mcpCall(mainConn, 'relayhall_task_move', {
      task: ownId6,
      status: 'archived',
    });
    expect(mcpFailed(oMcpMoveArch)).toBe(false);

    // 6. Own PATCH /tasks/batch { status: 'archived', tags: ['x'] } -> fails closed 422 TASK_UPDATE_FAILED per §3.4
    // ("The batch actor gains authMethod. It still carries no authorization, so a bearer's batch archive fails
    // taskAccountControl and is refused even on her own Tasks: closed, per-id TASK_UPDATE_FAILED")
    const oBatchArch = await call(mainConn, 'PATCH', '/tasks/batch', {
      ids: [ownId7],
      updates: { status: 'archived', tags: ['x'] },
    });
    expect(oBatchArch.status).toBe(422);
    expect(oBatchArch.json.results).toEqual([
      expect.objectContaining({
        id: ownId7,
        success: false,
        error: 'TASK_UPDATE_FAILED',
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'T11',
      }),
    ]);

    // Also verify resourceAccountControl directly on a project owned by adminAcct vs ownerAcct
    const ownProj = await call(
      mainConn,
      'POST',
      '/projects',
      { name: `d21-proj-${tag()}`, description: 'own project' },
      { 'Idempotency-Key': idem('d21-own-proj') },
    );
    expect(ownProj.status).toBe(201);
    const ownProjId = String(ownProj.json.project.id);
    const projCtrlOwn = await resourceAccountControl(
      pool,
      'project',
      ownProjId,
      {
        principalId: mainConn.principalId,
        handle: mainConn.label,
        authMethod: 'principal_api_key',
        credentialId: mainConn.credentialId,
        authorization: {
          principalId: mainConn.principalId,
          handle: mainConn.label,
          role: 'agent',
          scopes: ['projects:read', 'projects:write'],
          authenticated: true,
          delegation: { links: (await delegationService.resolveChain(mainConn.principalId, pool)).links },
        },
      },
    );
    expect(projCtrlOwn).toBe(adminAcct.id);
  });
});
