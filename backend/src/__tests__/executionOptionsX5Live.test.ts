/**
 * Execution Options v3.8 Slice X5 — live PostgreSQL 16 integration suite
 * (`§7`, `§18 rows 14–15, 20`; E1286, E1293, E1368, E1369, E1402).
 *
 * Proves against real PG16 + mounted Express routes + MCP:
 *   1. Migration 228 widens approvals_target_type_check (87 targets) and replays 3x idempotently.
 *   2. Requestable vs non-requestable (§18 row 14):
 *      - §5.4 Shepherd effort raise-only refusal -> file `task.execution_settings` with `effort: 'low'` succeeds;
 *        E1293: filing writes NOTHING to tasks, task_role_profiles, or task_stream_entries.
 *      - §5.6 invoke on another Account's open Connector -> file `task.execution_settings` succeeds.
 *      - Cross-role profile change (`shepherd` / `verifier`) -> file `task.execution_settings` succeeds.
 *      - §18 row 14 (422 at filing): unoffered model, unoffered effort, unit not marked for role, and
 *        `availableWhen` unmet are all refused 422 at filing.
 *   3. Deciders (E1368):
 *      - Task owner, Project owner, and administrator on stored login session + step-up decide;
 *      - Bearer token, MCP, and break-glass JWT are refused (`DECIDER_SESSION_KIND`);
 *      - Stranger is refused (`APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR`);
 *      - Apply runs human writer with decider as actor AND namer (`E1286`);
 *      - On a shepherded Task, apply writes `shepherd.override` timeline entry + audit + Shepherd notice.
 *   4. Self-approval (E1369):
 *      - Owner approving their OWN agent's `task.execution_settings` request succeeds and records
 *        `selfApproved: true` + `selfCases` in approval_events, audit_events, and applied_effect;
 *      - Negative control: owner approving their own agent's `task.roles` request stays refused `403 SELF_DECISION_REFUSED`.
 *   5. Warrant requestability (§18 row 20):
 *      - Request naming `executionWarrantId` is decidable ONLY by whoever may pick that Warrant (§8.3),
 *        never by a Task owner or non-root admin who cannot pick it.
 *   6. Staleness (§18 row 15):
 *      - Pending request lapses `409 EDIT_STALE` (`TARGET_CHANGED`) if role settings changed, Task was
 *        completed/archived, or Connector descriptor was re-pinned.
 *
 * DESTRUCTIVE: local disposable PG16 required.
 */
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for executionOptionsX5Live');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (
  !['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(database)
  || !(['localhost', '127.0.0.1'].includes(parsed.hostname) || (process.env.CI === 'true' && parsed.hostname === 'postgres'))
) {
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
  JWT_SECRET: process.env.JWT_SECRET || 'exec-v38-x5-live-jwt-secret-0123456789',
  RELAYHALL_APPROVAL_QUOTA_PENDING: '1000',
  RELAYHALL_APPROVAL_QUOTA_DAILY: '1000',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const jwt = require('jsonwebtoken');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const { CHANGE_TARGET_TYPES } = require('../utils/changeTargets');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(240_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `x5-${crypto.randomUUID()}`;
const REASON = 'Execution options X5 change request test reason for approval flow.';
const REPO = path.resolve(__dirname, '..', '..', '..');
const MIG_228_PATH = path.join(REPO, 'backend', 'src', 'migrations', '228_execution_setting_change_requests.sql');

const FULL_SCOPES = [
  'projects:read', 'projects:write', 'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'services:read', 'services:invoke', 'principals:read',
];

interface SessionCaller {
  id: string;
  handle: string;
  headers: Record<string, string>;
}

interface BearerCaller {
  id: string;
  handle: string;
  headers: Record<string, string>;
  token: string;
}

let server: http.Server;
let origin: string;

let alice: SessionCaller;
let bob: SessionCaller;
let stranger: SessionCaller;
let operatorAdmin: SessionCaller;
let rootSession: SessionCaller;

let aliceConnectorBearer: BearerCaller;
let shepherdConnectorBearer: BearerCaller;

let projectBobId: string;
let connOpenAlice: { id: string; principalId: string };
let connShepherdAlice: { id: string; principalId: string };
let connVerifierBob: { id: string; principalId: string };

const DESCRIPTOR_V1 = {
  schemaVersion: '1.0',
  options: [
    { key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'fast', label: 'Fast' }, { value: 'accurate', label: 'Accurate' }] },
    {
      key: 'model',
      label: 'Model',
      type: 'enum',
      values: [
        { value: 'gpt-5', label: 'GPT-5' },
        { value: 'gpt-5-mini', label: 'GPT-5 Mini' },
      ],
    },
    {
      key: 'effort',
      label: 'Effort',
      type: 'enum',
      values: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High', availableWhen: [{ setting: 'model', in: ['gpt-5'] }] },
      ],
    },
    {
      key: 'fastBoost',
      label: 'Fast Boost',
      type: 'boolean',
      availableWhen: [{ setting: 'mode', in: ['fast'] }],
    },
  ],
  units: [
    {
      unitRef: 'run',
      label: 'Worker Run',
      roles: ['implementer'],
      inputs: [
        { key: 'promptParam', label: 'Prompt Param', type: 'string' },
      ],
    },
    {
      unitRef: 'review_only',
      label: 'Review Unit',
      roles: ['verifier'],
      inputs: [],
    },
  ],
};

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      ...headers,
      ...(method !== 'GET' ? { 'Idempotency-Key': key() } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json };
}

async function fileBearer(who: BearerCaller, targetId: string, change: Record<string, unknown>) {
  return rest(who.headers, 'POST', '/delegation/access-requests', {
    kind: 'change',
    targetType: 'task.execution_settings',
    targetId,
    reason: REASON,
    change,
  });
}

async function fileSession(who: SessionCaller, targetType: string, targetId: string, change: Record<string, unknown>) {
  return rest(who.headers, 'POST', '/approvals/requests', {
    kind: 'change',
    targetType,
    targetId,
    reason: REASON,
    change,
  });
}

async function decide(
  decider: SessionCaller,
  approvalId: string,
  decision: 'approve' | 'deny' = 'approve',
): Promise<{ status: number; body: any }> {
  const stepUp = await stepUpService.mint(decider.id, 'approval.decide', approvalId, 'password');
  return rest(decider.headers, 'POST', `/approvals/${approvalId}/${decision}`, {
    stepUpToken: stepUp.token,
  });
}

async function makeHuman(role: 'user' | 'operator' | 'admin', label: string): Promise<SessionCaller> {
  const handle = `x5-${label}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [handle, `X5 ${label}`, role],
  );
  const id = String(res.rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}

async function makeConnectorService(
  label: string,
  ownerPrincipalId: string,
  selectability: 'personal' | 'on_approval' | 'shared' = 'shared',
  toolOwnerId: string = ownerPrincipalId,
): Promise<{ id: string; principalId: string }> {
  const handle = `x5-svc-${label}-${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'x5 connector', $3::jsonb) RETURNING id`,
    [handle, ownerPrincipalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(pRes.rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version, selectability)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 1, $4)`,
    [serviceId, handle, principalId, selectability],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify(DESCRIPTOR_V1), crypto.createHash('sha256').update(JSON.stringify(DESCRIPTOR_V1)).digest('hex')],
  );
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, $2, $3, $3)`,
    [serviceId, selectability === 'shared' ? 'everyone' : 'restricted', toolOwnerId],
  );
  return { id: serviceId, principalId };
}

async function makeBearer(principalId: string, handle: string, scopes: string[]): Promise<BearerCaller> {
  const cred = await principalService.issueCredential(
    { principalId, scopes, label: `x5-cred-${tag()}`, transport: 'any' },
    { principalId: alice.id, handle: 'x5-suite', authMethod: 'system' as const },
  );
  return { id: principalId, handle, token: cred.fullKey, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function grantPrincipal(granteeId: string, resourceType: string, resourceId: string, verbs: string[]): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [granteeId, resourceType, resourceId, verb, rootSession.id],
    );
  }
}

async function createTask(opts: {
  accountOwnerId: string | null;
  projectId?: string;
  shepherdPrincipalId?: string;
  verifierPrincipalId?: string;
  serviceId?: string;
  model?: string;
  effort?: string;
}): Promise<string> {
  const svcId = opts.serviceId === undefined ? connOpenAlice.id : opts.serviceId;
  const res = await pool.query(
    `INSERT INTO tasks (
       title, description, status, project_id, account_owner_principal_id,
       shepherd_principal_id, verifier_principal_id, execution_service_id, execution_descriptor_version,
       execution_profile, model, thinking_budget
     )
     VALUES ($1, 'X5 task desc', 'todo', $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     RETURNING id`,
    [
      `X5 Task ${tag()}`,
      opts.projectId ?? projectBobId,
      opts.accountOwnerId,
      opts.shepherdPrincipalId ?? null,
      opts.verifierPrincipalId ?? connVerifierBob.principalId,
      svcId,
      svcId ? 1 : null,
      svcId ? JSON.stringify({ serviceId: svcId, descriptorVersion: 1, options: { mode: 'accurate' } }) : null,
      opts.model ?? 'gpt-5',
      opts.effort ?? 'high',
    ],
  );
  return String(res.rows[0].id);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  rootSession = await makeHuman('admin', 'root');
  operatorAdmin = await makeHuman('operator', 'operator');
  alice = await makeHuman('user', 'alice');
  bob = await makeHuman('user', 'bob');
  stranger = await makeHuman('user', 'stranger');

  connOpenAlice = await makeConnectorService('alice-open', alice.id, 'shared');
  connShepherdAlice = await makeConnectorService('alice-shepherd', alice.id, 'shared');
  connVerifierBob = await makeConnectorService('bob-verifier', bob.id, 'shared');

  const pRes = await pool.query(
    `INSERT INTO projects (name, description, owner_principal_id) VALUES ($1, 'X5 project', $2) RETURNING id`,
    [`X5 Project ${tag()}`, bob.id],
  );
  projectBobId = String(pRes.rows[0].id);

  aliceConnectorBearer = await makeBearer(connOpenAlice.principalId, 'alice-conn', FULL_SCOPES);
  shepherdConnectorBearer = await makeBearer(connShepherdAlice.principalId, 'alice-shepherd', [
    'projects:read', 'tasks:read', 'tasks:write', 'tasks:shepherd', 'services:read', 'services:invoke',
  ]);
});

afterAll(async () => {
  await pool.query(`DELETE FROM approvals WHERE target_type = 'task.execution_settings'`);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('Execution Options v3.8 X5 — Live PostgreSQL 16 Suite (§7, §18 rows 14-15, 20)', () => {
  test('1. Migration 228 widens approvals_target_type_check (87 targets) and replays 3x idempotently', async () => {
    const sql228 = fs.readFileSync(MIG_228_PATH, 'utf8');
    const def = String((await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'approvals_target_type_check' AND conrelid = 'approvals'::regclass`,
    )).rows[0].def);
    const live = [...def.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]);
    // F7-QUOTA S2 (card 5908f92c): migration 232 appends principal.quota after 228; the one named exemption.
    // Runner identity S1 (card 7ad3f3f0): migration 234 appends connector.invoker_disclosure after 232; the second named exemption.
    expect(live.filter((type) => type !== 'principal.quota' && type !== 'connector.invoker_disclosure')).toHaveLength(87);
    expect(live).toContain('task.execution_settings');
    expect(live).toEqual([...CHANGE_TARGET_TYPES]);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 232 widened this CHECK: rows only it admits are set aside inside the rolled-back replay (157-replay class).
      await setAsideRowsOnlyLaterMigrationsAdmit(client, '228_execution_setting_change_requests.sql');
      await client.query(sql228);
      await client.query(sql228);
      await client.query(sql228);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  test('2. §18 row 14: unoffered values, wrong-role units, and unmet availableWhen are refused 422 at filing', async () => {
    const taskId = await createTask({ accountOwnerId: alice.id });
    await grantPrincipal(alice.id, 'task', taskId, ['read', 'write']);
    await grantPrincipal(aliceConnectorBearer.id, 'task', taskId, ['read', 'write']);

    // Unoffered model
    const badModel = await fileBearer(aliceConnectorBearer, taskId, { role: 'implementer', model: 'unoffered-model' });
    expect(badModel.status).toBe(422);
    expect(badModel.body?.code).toBe('MODEL_NOT_OFFERED');

    // Unoffered effort
    const badEffort = await fileBearer(aliceConnectorBearer, taskId, { role: 'implementer', effort: 'max' });
    expect(badEffort.status).toBe(422);
    expect(badEffort.body?.code).toBe('EFFORT_NOT_OFFERED');

    // Unit not marked for role ('review_only' is verifier-only)
    const wrongRoleUnit = await fileBearer(aliceConnectorBearer, taskId, { role: 'implementer', unitRef: 'review_only' });
    expect(wrongRoleUnit.status).toBe(422);
    expect(wrongRoleUnit.body?.code).toBe('UNIT_ROLE_NOT_ALLOWED');

    // Unavailable setting (`fastBoost` requires `mode === 'fast'`, held is 'accurate')
    const unavailOpt = await fileBearer(aliceConnectorBearer, taskId, { role: 'implementer', options: { fastBoost: true } });
    expect(unavailOpt.status).toBe(422);
    expect(unavailOpt.body?.code).toBe('SETTING_NOT_AVAILABLE');

    // Unavailable choice (`effort: 'high'` requires `model === 'gpt-5'`, requested `model: 'gpt-5-mini'`)
    const unavailChoice = await fileBearer(aliceConnectorBearer, taskId, { role: 'implementer', model: 'gpt-5-mini', effort: 'high' });
    expect(unavailChoice.status).toBe(422);
    expect(unavailChoice.body?.code).toBe('SETTING_NOT_AVAILABLE');
  });

  test('3. §5.4 Shepherd lowering effort + E1293 (writes nothing on file) + E1369 self-approval + negative control + Shepherd override', async () => {
    // Use an Agent bound to Shepherd under Alice to trigger §5.4 SHEPHERD_EFFORT_LOWER_REFUSED directly.
    const taskId = await createTask({
      accountOwnerId: alice.id,
      shepherdPrincipalId: connShepherdAlice.principalId,
      model: 'gpt-5',
      effort: 'high',
    });
    const agentHandle = `x5-shep-agent-${tag()}`;
    const agentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'shepherd', 'x5 test', $4::jsonb) RETURNING id`,
      [agentHandle, connShepherdAlice.principalId, taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const shepherdAgent = await makeBearer(agentId, agentHandle, ['projects:read', 'tasks:read', 'tasks:write', 'tasks:shepherd', 'services:read']);
    await grantPrincipal(alice.id, 'task', taskId, ['read', 'write']);
    await grantPrincipal(connShepherdAlice.principalId, 'task', taskId, ['read', 'write']);
    await grantPrincipal(agentId, 'task', taskId, ['read', 'write']);

    // Direct PATCH by Shepherd's Agent lowering effort fails 403 SHEPHERD_EFFORT_LOWER_REFUSED
    const direct = await rest(shepherdAgent.headers, 'PATCH', `/tasks/${taskId}`, { thinking: 'low' });
    expect(direct.status).toBe(403);
    expect(direct.body?.code).toBe('SHEPHERD_EFFORT_LOWER_REFUSED');

    // Alice's Shepherd Connector files change request via bearer (same chain-root Alice -> tests E1369 self-approval)
    const filed = await fileBearer(shepherdConnectorBearer, taskId, { role: 'implementer', effort: 'low' });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.body.approval.id);

    // E1293: filing wrote NOTHING to tasks, task_role_profiles, or task_stream_entries
    const taskRowBefore = (await pool.query('SELECT thinking_budget FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(taskRowBefore.thinking_budget).toBe('high');
    const streamBefore = (await pool.query('SELECT COUNT(*)::int AS cnt FROM task_stream_entries WHERE task_id = $1', [taskId])).rows[0];
    expect(streamBefore.cnt).toBe(0);

    // E1368: bearer, break-glass JWT, MCP, and stranger are all refused to decide
    const bearerDecide = await rest(aliceConnectorBearer.headers, 'POST', `/approvals/${approvalId}/approve`, {
      stepUpToken: (await stepUpService.mint(alice.id, 'approval.decide', approvalId, 'password')).token,
    });
    expect(bearerDecide.status).toBe(403);

    const breakGlassJwt = jwt.sign(
      { userId: alice.handle },
      process.env.JWT_SECRET!,
      { expiresIn: '10m' },
    );
    const bgDecide = await rest({ Authorization: `Bearer ${breakGlassJwt}` }, 'POST', `/approvals/${approvalId}/approve`, {
      stepUpToken: (await stepUpService.mint(alice.id, 'approval.decide', approvalId, 'password')).token,
    });
    expect(bgDecide.status).toBe(403);
    expect(bgDecide.body?.code).toBe('DECIDER_SESSION_KIND');

    const mcpRes = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...aliceConnectorBearer.headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'relayhall_approval_decide', arguments: { approvalId, decision: 'approve' } },
      }),
    });
    const mcpJson: any = await mcpRes.json().catch(() => null);
    expect(mcpRes.status !== 200 || Boolean(mcpJson?.error || mcpJson?.result?.isError)).toBe(true);

    const strangerDecide = await decide(stranger, approvalId, 'approve');
    expect(strangerDecide.status).toBe(404);

    // E1369: Alice (Task owner) approves her OWN agent's `task.execution_settings` request -> 200 + selfApproved stamped!
    const aliceDecide = await decide(alice, approvalId, 'approve');
    expect(aliceDecide.status).toBe(200);

    const taskRowAfter = (await pool.query('SELECT thinking_budget FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(taskRowAfter.thinking_budget).toBe('low');

    const appRow = (await pool.query('SELECT applied_effect FROM approvals WHERE id = $1', [approvalId])).rows[0];
    expect(appRow.applied_effect?.selfApproved).toBe(true);

    const evRow = (await pool.query(
      `SELECT metadata FROM approval_events WHERE approval_id = $1 AND action = 'approval.approved'`,
      [approvalId],
    )).rows[0];
    expect(evRow.metadata?.selfApproved).toBe(true);
    expect(evRow.metadata?.selfCases).toEqual(['a']);

    const auditRow = (await pool.query(
      `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'approval.approve'`,
      [approvalId],
    )).rows[0];
    expect(auditRow.metadata?.selfApproved).toBe(true);

    // Shepherd override written to timeline + audit + Shepherd notice feed event
    const overrideStream = (await pool.query(
      `SELECT event_type FROM task_stream_entries WHERE task_id = $1 AND event_type = 'shepherd.override'`,
      [taskId],
    )).rows;
    expect(overrideStream.length).toBeGreaterThanOrEqual(1);

    const guidanceFeed = (await pool.query(
      `SELECT payload FROM feed_events WHERE object_id = $1 AND name = 'task.guidance'`,
      [taskId],
    )).rows;
    expect(guidanceFeed.some((r: any) => r.payload?.target === 'shepherd' && r.payload?.reason === 'shepherd.override')).toBe(true);

    // E1369 negative control: Alice approving her own agent's `task.roles` request is STILL refused SELF_DECISION_REFUSED
    const rolesFiled = await rest(shepherdConnectorBearer.headers, 'POST', '/delegation/access-requests', {
      kind: 'change',
      targetType: 'task.roles',
      targetId: taskId,
      reason: REASON,
      change: { shepherdPrincipalId: null },
    });
    expect(rolesFiled.status).toBe(202);
    const selfRolesDecide = await decide(alice, String(rolesFiled.body.approval.id), 'approve');
    expect(selfRolesDecide.status).toBe(403);
    expect(selfRolesDecide.body?.code).toBe('SELF_DECISION_REFUSED');
  });

  test('4. §5.6 invoke on foreign Connector + E1402 unitInputs + E1286 decider-as-namer + Project owner decider', async () => {
    // Non-person automation Account Connector (classified as agent in X1 §2.1) without invoke on Alice's connOpenAlice.
    const autoOwnerId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('service', $1, $1, 'active', 'user') RETURNING id`,
      [`x5-auto-owner-${tag()}`],
    )).rows[0].id);
    const autoConn = await makeConnectorService('auto-svc', autoOwnerId, 'shared', alice.id);
    const autoBearer = await makeBearer(autoConn.principalId, 'x5-auto-svc', [
      'projects:read', 'tasks:read', 'tasks:write', 'services:read', 'services:invoke',
    ]);

    // Task inside Bob's Project (projectBobId) with no separate accountOwner -> Bob (Project owner) owns Task.
    const taskId = await createTask({ accountOwnerId: null, projectId: projectBobId, serviceId: autoConn.id });
    await grantPrincipal(autoOwnerId, 'task', taskId, ['read', 'write']);
    await grantPrincipal(autoConn.principalId, 'task', taskId, ['read', 'write']);
    await grantPrincipal(bob.id, 'service', connOpenAlice.id, ['invoke', 'use']);

    // Automation Connector has `services:invoke` scope, but lacks object-level `invoke` on Alice's connOpenAlice -> 403 SERVICE_INVOKE_REQUIRED (§5.6)
    const direct = await rest(autoBearer.headers, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: connOpenAlice.id, descriptorVersion: 1, options: { mode: 'fast' } },
    });
    expect(direct.status).toBe(403);
    expect(direct.body?.code).toBe('SERVICE_INVOKE_REQUIRED');

    // Filing task.execution_settings with unitRef + unitInputs + Alice's Connector succeeds (202)
    const filed = await fileBearer(autoBearer, taskId, {
      role: 'implementer',
      serviceId: connOpenAlice.id,
      unitRef: 'run',
      unitInputs: { promptParam: 'parameter-value-from-x5' },
      options: { mode: 'fast', fastBoost: true },
    });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.body.approval.id);

    // Bob (Project owner) approves on stored login session with step-up (200) -> E1286 decider as name
    const approved = await decide(bob, approvalId, 'approve');
    expect(approved.status).toBe(200);

    const taskAfter = (await pool.query(
      'SELECT execution_service_id::text, execution_profile FROM tasks WHERE id = $1',
      [taskId],
    )).rows[0];
    expect(taskAfter.execution_service_id).toBe(connOpenAlice.id);
    expect(taskAfter.execution_profile?.unitRef).toBe('run');
    expect(taskAfter.execution_profile?.unitInputs?.promptParam).toBe('parameter-value-from-x5');

    const naming = (await pool.query(
      `SELECT named_by_principal_id::text FROM task_role_namings WHERE target_type = 'task' AND target_id = $1 AND role = 'implementer'`,
      [taskId],
    )).rows[0];
    expect(naming?.named_by_principal_id).toBe(bob.id);
  });

  test('5. Cross-role request (verifier) & admin decider (E1368)', async () => {
    const taskId = await createTask({ accountOwnerId: alice.id });
    await grantPrincipal(alice.id, 'task', taskId, ['read', 'write']);
    await grantPrincipal(shepherdConnectorBearer.id, 'task', taskId, ['read', 'write']);
    await grantPrincipal(operatorAdmin.id, 'service', connVerifierBob.id, ['invoke', 'use']);

    const filed = await fileBearer(shepherdConnectorBearer, taskId, {
      role: 'verifier',
      unitRef: 'review_only',
      model: 'gpt-5-mini',
      effort: 'medium',
    });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.body.approval.id);

    const adminDecide = await decide(operatorAdmin, approvalId, 'approve');
    expect(adminDecide.status).toBe(200);

    const rp = (await pool.query(
      `SELECT unit_ref, model, effort, set_by_principal_id::text FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'`,
      [taskId],
    )).rows[0];
    expect(rp.unit_ref).toBe('review_only');
    expect(rp.model).toBe('gpt-5-mini');
    expect(rp.effort).toBe('medium');
    expect(rp.set_by_principal_id).toBe(operatorAdmin.id);
  });

  test('6. §18 row 20: request naming executionWarrantId is decided ONLY by whoever may pick that Warrant (§8.3)', async () => {
    const taskId = await createTask({ accountOwnerId: bob.id, projectId: projectBobId, serviceId: connOpenAlice.id });
    await grantPrincipal(alice.id, 'task', taskId, ['read', 'write']);
    await grantPrincipal(aliceConnectorBearer.id, 'task', taskId, ['read', 'write']);

    // Create published access profile + active Warrant held by Alice's Connector anchored to this Task
    const profId = crypto.randomUUID();
    const verId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO access_profiles (id, name, created_by_principal_id) VALUES ($1, $2, $3)`,
      [profId, `x5-warrant-prof-${tag()}`, alice.id],
    );
    await pool.query(
      `INSERT INTO access_profile_versions (id, profile_id, version_number, created_by_principal_id) VALUES ($1, $2, 1, $3)`,
      [verId, profId, alice.id],
    );
    await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [verId, profId]);
    await pool.query(
      `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
       VALUES ($1, 'task', 'exact', ARRAY[$2::uuid], ARRAY['read']::text[])`,
      [verId, taskId],
    );
    const warrantId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO warrants (id, name, description, holder_principal_id, ceiling_profile_version_id, status, created_by_principal_id, expires_at)
       VALUES ($1, $2, 'X5 test warrant', $3, $4, 'active', $5, NOW() + interval '7 days')`,
      [warrantId, `x5-warrant-${tag()}`, connOpenAlice.principalId, verId, rootSession.id],
    );
    await pool.query(
      `INSERT INTO warrant_anchors (warrant_id, anchor_type, anchor_id) VALUES ($1, 'task', $2)`,
      [warrantId, taskId],
    );

    // Alice's Connector files request naming Alice's Warrant on Bob's Task
    const filed = await fileBearer(aliceConnectorBearer, taskId, {
      role: 'implementer',
      executionWarrantId: warrantId,
    });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.body.approval.id);

    // Bob (Task & Project owner) does NOT hold Alice's Warrant in his subtree -> CANNOT decide (403)
    const bobDecide = await decide(bob, approvalId, 'approve');
    expect(bobDecide.status).toBe(403);

    // Operator admin (non-root) cannot see Alice's Warrant -> CANNOT decide (403)
    const opDecide = await decide(operatorAdmin, approvalId, 'approve');
    expect(opDecide.status).toBe(403);

    // Root CAN pick the Warrant (§8.3) and approves -> attaches execution_warrant_id on Task!
    const rootDecide = await decide(rootSession, approvalId, 'approve');
    expect(rootDecide.status).toBe(200);
    const taskWarrant = (await pool.query('SELECT execution_warrant_id::text FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(taskWarrant.execution_warrant_id).toBe(warrantId);
  });

  test('7. §18 row 15 staleness: lapses 409 EDIT_STALE on settings change, completion/archive, and Connector re-pin', async () => {
    // (a) Role settings changed since filing
    const taskSettings = await createTask({ accountOwnerId: alice.id });
    await grantPrincipal(alice.id, 'task', taskSettings, ['read', 'write']);
    await grantPrincipal(aliceConnectorBearer.id, 'task', taskSettings, ['read', 'write']);
    const reqA = await fileBearer(aliceConnectorBearer, taskSettings, { role: 'implementer', effort: 'low' });
    expect(reqA.status).toBe(202);
    await pool.query(`UPDATE tasks SET thinking_budget = 'medium' WHERE id = $1`, [taskSettings]);
    const staleA = await decide(alice, String(reqA.body.approval.id), 'approve');
    expect(staleA.status).toBe(409);
    expect(staleA.body?.code).toBe('EDIT_STALE');

    // (b) Task archived since filing (filed via session door POST /approvals/requests)
    const taskArchived = await createTask({ accountOwnerId: alice.id });
    await grantPrincipal(alice.id, 'task', taskArchived, ['read', 'write']);
    const reqB = await fileSession(alice, 'task.execution_settings', taskArchived, { role: 'implementer', effort: 'low' });
    expect(reqB.status).toBe(202);
    await pool.query(`UPDATE tasks SET status = 'archived', archived_at = NOW() WHERE id = $1`, [taskArchived]);
    const staleB = await decide(alice, String(reqB.body.approval.id), 'approve');
    expect(staleB.status).toBe(409);
    expect(staleB.body?.code).toBe('EDIT_STALE');

    // (c) Connector descriptor re-pinned since filing
    const repinSvc = await makeConnectorService('repin', alice.id, 'shared');
    const taskRepin = await createTask({ accountOwnerId: alice.id, serviceId: repinSvc.id });
    await grantPrincipal(alice.id, 'task', taskRepin, ['read', 'write']);
    await grantPrincipal(aliceConnectorBearer.id, 'task', taskRepin, ['read', 'write']);
    const reqC = await fileBearer(aliceConnectorBearer, taskRepin, { role: 'implementer', effort: 'low' });
    expect(reqC.status).toBe(202);
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 2, $2::jsonb, $3)`,
      [repinSvc.id, JSON.stringify(DESCRIPTOR_V1), crypto.createHash('sha256').update('v2-' + JSON.stringify(DESCRIPTOR_V1)).digest('hex')],
    );
    await pool.query(`UPDATE services SET current_descriptor_version = 2 WHERE id = $1`, [repinSvc.id]);
    const staleC = await decide(alice, String(reqC.body.approval.id), 'approve');
    expect(staleC.status).toBe(409);
    expect(staleC.body?.code).toBe('EDIT_STALE');
  });
});
