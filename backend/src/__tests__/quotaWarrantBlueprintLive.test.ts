/**
 * F7-QUOTA S3 (card 5908f92c; design v1.1 sections 1.2, 3.2, 4 and 7): the Warrant and Blueprint slice over a
 * REAL PostgreSQL and the PRODUCTION router.
 *
 *   (W) the Warrant rung, live: an Agent minted under a Warrant whose agentQuota sets request_pending 1 reads
 *       source 'warrant', and its second filing is refused 429 naming quota, limit, used, window and source;
 *       its Connector, with no rung, keeps the deployment default;
 *   (C) creation (C1): POST /warrants takes agentQuota within the override bounds and keys; above the deployment
 *       default it is QUOTA_RAISE_NEEDS_ADMINISTRATOR for a non-administrator and passes for root;
 *   (E) the AZ-A13 field: the owning Account narrows agentQuota in place with no step-up, a raise above the
 *       default by the owning Account is QUOTA_RAISE_NEEDS_ADMINISTRATOR even with its step-up, an
 *       administrator's raise applies; the holder reads the value on its warrant list;
 *   (R) run_daily (3.2, C2): an override on the Connector refuses the next mint 429 RUN_RATE_EXCEEDED naming
 *       quota, limit, used, window and source, across two Warrants; two mints racing for the last slot under
 *       two Warrants of one Connector pass exactly once (the Connector row lock), and with no limit no lock is
 *       taken and every mint passes;
 *   (B) Blueprint setup: the caps and agentQuota land on the new Warrant and the cap refuses the mint above it;
 *       a non-administrator's setup above the default is refused at preview; a 1.3 document's quota
 *       suggestion is in the preview and never in the Warrant unless it is sent.
 *
 * DESTRUCTIVE: writes principals, credentials, services, blueprints, warrants, approvals, overrides, step-up
 * tokens and audit rows. It refuses any deployment database and any non-local host, and FAILS, never skips,
 * without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the Warrant and Blueprint quota drill measures stored warrants, '
    + 'agents and approvals, so it never skips. Load database/init.sql into a disposable database, run npm run migrate, '
    + 'and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Warrant and Blueprint quota drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
delete process.env.RELAYHALL_APPROVAL_QUOTA_PENDING;
delete process.env.RELAYHALL_APPROVAL_QUOTA_DAILY;
delete process.env.RELAYHALL_QUOTA_RUN_DAILY_DEFAULT;

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { principalService } = require('../services/PrincipalService');
const { accessProfileService } = require('../services/AccessProfileService');
const QuotaResolverModule = require('../services/QuotaResolver');

jest.setTimeout(240_000);

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Bearer extends Caller { credentialId: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method, headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const REASON = 'F7-QUOTA S3 drill: the run asks for this to finish its handover.';
const SCOPES = ['tasks:read', 'tasks:write', 'reports:read', 'reports:write'];
const KEEP = { choice: 'keep' };

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`f7q3-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(owner: Caller): Promise<Bearer> {
  const slug = `f7q3-connector-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug, name: slug, description: 'Warrant quota drill connector.', kind: 'connector',
    issueCredential: { scopes: SCOPES, label: slug, transport: 'any' },
  });
  expect(registered.status).toBe(201);
  const row = await pool.query('SELECT principal_id FROM services WHERE slug = $1', [slug]);
  return {
    label: slug, principalId: String(row.rows[0].principal_id),
    credentialId: String(registered.json.onboarding.credential.credentialId),
    headers: { Authorization: `Bearer ${registered.json.onboarding.credential.secretOnce}` },
  };
}

async function stepUp(who: Caller, action: string, id: string): Promise<string> {
  return (await stepUpService.mint(who.principalId, action, id.toLowerCase(), 'password')).token;
}

async function ownerTask(owner: Caller): Promise<string> {
  const created = await call(owner, 'POST', '/tasks', { title: `F7Q3 task ${tag()}`, description: 'quota drill', status: 'todo', project: PROJECT_ID });
  expect(created.status).toBe(201);
  return String(created.json?.task?.id);
}

function warrantBody(holder: Bearer, task: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: `F7Q3 warrant ${tag()}`, holderPrincipalId: holder.principalId,
    anchors: [{ anchorType: 'task', anchorId: task }],
    ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [task], verbs: ['read', 'write'] }],
    ...extra,
  };
}

async function createWarrant(creator: Caller, holder: Bearer, task: string, extra: Record<string, unknown> = {}): Promise<Answer> {
  return call(creator, 'POST', '/warrants', { ...warrantBody(holder, task, extra), stepUpToken: await stepUp(creator, 'warrant.create', holder.principalId) });
}

async function warrantFor(holder: Bearer, task: string, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await createWarrant(ROOT, holder, task, extra);
  expect([created.status, created.json?.code]).toEqual([201, undefined]);
  return String(created.json.warrant.id);
}

const mintBody = (warrant: string, task: string) => ({
  targetTaskId: task, via: 'warrant', warrantId: warrant, requestedScopes: ['tasks:read'], requestedRules: [],
});

async function mintAgent(connector: Bearer, warrant: string, task: string): Promise<Bearer> {
  const minted = await call(connector, 'POST', '/delegation/agent-mints', mintBody(warrant, task));
  expect([minted.status, minted.json?.code]).toEqual([201, undefined]);
  const pack = minted.json.pack;
  const principal = (await pool.query('SELECT principal_id FROM principal_credentials WHERE id = $1', [pack.credentialId])).rows[0];
  return {
    label: `agent-${tag()}`, principalId: String(principal.principal_id), credentialId: String(pack.credentialId),
    headers: { Authorization: `Bearer ${pack.secretOnce}` },
  };
}

async function limitsOf(who: Caller, principalId: string): Promise<Record<string, any>> {
  const answer = await call(who, 'GET', `/principals/${principalId}/quotas`);
  expect(answer.status).toBe(200);
  return Object.fromEntries(answer.json.quotas.map((q: any) => [q.quota, q]));
}

async function agentQuotaOf(warrant: string): Promise<unknown> {
  return (await pool.query('SELECT agent_quota FROM warrants WHERE id = $1', [warrant])).rows[0].agent_quota;
}

async function agentsOf(connector: Bearer): Promise<number> {
  return (await pool.query(`SELECT COUNT(*)::int AS n FROM principals WHERE parent_principal_id = $1 AND kind = 'agent'`,
    [connector.principalId])).rows[0].n;
}

let OWNER: Caller;     // a non-administrator owning Account (role user)
let OPERATOR: Caller;  // an administrator Account (role operator), not root
let ROOT: Caller;      // role admin
let PROJECT_ID: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  OWNER = await sessionFor('owner', await makeAccount('user', 'owner'));
  OPERATOR = await sessionFor('operator', await makeAccount('operator', 'operator'));
  ROOT = await sessionFor('root', await makeAccount('admin', 'root'));
  const project = await call(OWNER, 'POST', '/projects', { name: `F7Q3 drill ${tag()}` });
  expect(project.status).toBe(201);
  PROJECT_ID = String(project.json.project.id);
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ─────────────────────────────── (W) the Warrant rung ────────────────────────

describe('(W) the Warrant rung, live (design 1.2)', () => {
  it('an Agent under a Warrant with agentQuota request_pending 1 reads source warrant and its second filing is refused 429', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const warrant = await warrantFor(connector, task, { agentQuota: { request_pending: 1 } });
    expect(await agentQuotaOf(warrant)).toEqual({ request_pending: 1 });
    const agent = await mintAgent(connector, warrant, task);

    const agentLimits = await limitsOf(OWNER, agent.principalId);
    expect([agentLimits.request_pending.limit, agentLimits.request_pending.source]).toEqual([1, 'warrant']);
    expect([agentLimits.request_daily.limit, agentLimits.request_daily.source]).toEqual([20, 'default']);
    const connectorLimits = await limitsOf(OWNER, connector.principalId);
    expect([connectorLimits.request_pending.limit, connectorLimits.request_pending.source]).toEqual([5, 'default']);

    // A Task of another Account: the grant asked for (to the Agent's Account) is not already held.
    const other = await sessionFor('other', await makeAccount('user', 'other'));
    const elsewhereTask = await call(other, 'POST', '/tasks', { title: `F7Q3 elsewhere ${tag()}`, description: 'quota drill', status: 'todo' });
    expect(elsewhereTask.status).toBe(201);
    const elsewhere = String(elsewhereTask.json.task.id);
    const file = () => call(agent, 'POST', '/delegation/access-requests', {
      kind: 'grant', reason: REASON, relatedTaskId: task,
      requestedRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [elsewhere], verbs: ['read'] }],
    });
    const first = await file();
    expect([first.status, first.json?.code]).toEqual([202, undefined]);
    const second = await file();
    expect(second.status).toBe(429);
    expect(second.json).toMatchObject({
      code: 'REQUEST_QUOTA_EXCEEDED', quota: 'request_pending', limit: 1, used: 1, window: 'open now', source: 'warrant',
    });
  });

  it('an own override outranks the Warrant rung (override, then Warrant, then default)', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const warrant = await warrantFor(connector, task, { agentQuota: { request_pending: 1 } });
    const agent = await mintAgent(connector, warrant, task);
    const lowered = await call(OWNER, 'PUT', `/principals/${agent.principalId}/quotas/request_pending`, { limit: 0, reason: 'stop the agent' });
    expect(lowered.status).toBe(200);
    const limits = await limitsOf(OWNER, agent.principalId);
    expect([limits.request_pending.limit, limits.request_pending.source]).toEqual([0, 'override']);
  });
});

// ─────────────────────────────── (C) creation ────────────────────────────────

describe('(C) agentQuota at creation (C1)', () => {
  it('bounds, keys and not-enforced quotas refuse by name; nothing is written', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const before = (await pool.query('SELECT COUNT(*)::int AS n FROM warrants WHERE holder_principal_id = $1', [connector.principalId])).rows[0].n;
    const cases: Array<[unknown, number, string]> = [
      [{ tokens: 1 }, 422, 'UNKNOWN_FIELD'],
      [{ request_pending: 51 }, 422, 'QUOTA_OVERRIDE_OUT_OF_BOUNDS'],
      [{ request_pending: -1 }, 422, 'QUOTA_OVERRIDE_INVALID'],
      [[1], 422, 'QUOTA_OVERRIDE_INVALID'],
      [{ knowledge_commits_daily: 1 }, 422, 'QUOTA_NOT_ENFORCED'],
    ];
    for (const [agentQuota, status, code] of cases) {
      const refused = await createWarrant(ROOT, connector, task, { agentQuota });
      expect([agentQuota, refused.status, refused.json?.code]).toEqual([agentQuota, status, code]);
    }
    const unknown = await createWarrant(ROOT, connector, task, { agentQuota: { tokens: 1 } });
    expect(unknown.json?.field).toBe('agentQuota.tokens');
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM warrants WHERE holder_principal_id = $1', [connector.principalId])).rows[0].n).toBe(before);
  });

  it('a non-administrator above the default is QUOTA_RAISE_NEEDS_ADMINISTRATOR; at or below it passes; an administrator raises', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const raised = await createWarrant(OWNER, connector, task, { agentQuota: { request_pending: 6 } });
    expect([raised.status, raised.json?.code, raised.json?.quotas]).toEqual([403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR', ['request_pending']]);
    const within = await createWarrant(OWNER, connector, task, { agentQuota: { request_pending: 5, request_daily: 3, run_daily: 400 } });
    expect([within.status, within.json?.warrant?.agentQuota]).toEqual([201, { request_pending: 5, request_daily: 3, run_daily: 400 }]);
    // Root creates for any holder; an administrator's raise in place is measured in (E).
    const byRoot = await createWarrant(ROOT, connector, task, { agentQuota: { request_pending: 9 } });
    expect([byRoot.status, byRoot.json?.warrant?.agentQuota]).toEqual([201, { request_pending: 9 }]);
    const plain = await createWarrant(OWNER, connector, task);
    expect([plain.status, plain.json?.warrant?.agentQuota]).toEqual([201, {}]);
    expect(await agentQuotaOf(String(plain.json.warrant.id))).toEqual({});
  });
});

// ─────────────────────────────── (E) the AZ-A13 field ────────────────────────

describe('(E) agentQuota edited in place (AZ-A13)', () => {
  it('the owning Account narrows with no step-up; a raise above the default is the administrator\'s; the holder reads it', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const warrant = await warrantFor(connector, task);

    const narrowed = await call(OWNER, 'PATCH', `/warrants/${warrant}`, { agentQuota: { request_pending: 2 } });
    expect([narrowed.status, narrowed.json?.edit?.direction, narrowed.json?.edit?.changed]).toEqual([200, 'narrowing', ['agentQuota']]);
    expect(await agentQuotaOf(warrant)).toEqual({ request_pending: 2 });

    // Back to the default is a widening (2 -> 5) but never a raise: the owner may make it with its step-up.
    const back = await call(OWNER, 'PATCH', `/warrants/${warrant}`,
      { agentQuota: {}, lifetime: KEEP, stepUpToken: await stepUp(OWNER, 'warrant.edit', warrant) });
    expect([back.status, back.json?.edit?.direction]).toEqual([200, 'widening']);
    expect(await agentQuotaOf(warrant)).toEqual({});

    const ownerRaise = await call(OWNER, 'PATCH', `/warrants/${warrant}`,
      { agentQuota: { request_pending: 7 }, lifetime: KEEP, stepUpToken: await stepUp(OWNER, 'warrant.edit', warrant) });
    expect([ownerRaise.status, ownerRaise.json?.code, ownerRaise.json?.quotas]).toEqual([403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR', ['request_pending']]);
    expect(await agentQuotaOf(warrant)).toEqual({});

    const adminRaise = await call(OPERATOR, 'PATCH', `/warrants/${warrant}`,
      { agentQuota: { request_pending: 7 }, lifetime: KEEP, stepUpToken: await stepUp(OPERATOR, 'warrant.edit', warrant) });
    expect([adminRaise.status, adminRaise.json?.edit?.direction]).toEqual([200, 'widening']);
    expect(await agentQuotaOf(warrant)).toEqual({ request_pending: 7 });

    const invalid = await call(OWNER, 'PATCH', `/warrants/${warrant}`, { agentQuota: { request_pending: 900 } });
    expect([invalid.status, invalid.json?.code]).toEqual([422, 'QUOTA_OVERRIDE_OUT_OF_BOUNDS']);

    const listed = await call(connector, 'GET', '/delegation/warrants');
    expect(listed.status).toBe(200);
    const mine = (listed.json.warrants ?? listed.json.items ?? []).find((w: any) => w.id === warrant);
    expect(mine?.agentQuota).toEqual({ request_pending: 7 });
  });

  it('a filed warrant.edit change request for an agentQuota raise is refused to a non-administrator decider and applied by an administrator', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const warrant = await warrantFor(connector, task);
    const filed = await call(connector, 'POST', '/delegation/access-requests', {
      kind: 'change', reason: REASON, targetType: 'warrant.edit', targetId: warrant, change: { agentQuota: { request_pending: 8 } },
    });
    expect([filed.status, filed.json?.code]).toEqual([202, undefined]);
    const approvalId = String(filed.json.approval.id);
    const decide = async (who: Caller) => call(who, 'POST', `/approvals/${approvalId}/approve`,
      { stepUpToken: await stepUp(who, 'approval.decide', approvalId), lifetime: KEEP });
    const byOwner = await decide(OWNER);
    expect(byOwner.status).toBeGreaterThanOrEqual(400);
    expect(await agentQuotaOf(warrant)).toEqual({});
    const byOperator = await decide(OPERATOR);
    expect(byOperator.status).toBe(200);
    expect(await agentQuotaOf(warrant)).toEqual({ request_pending: 8 });
  });
});

// ─────────────────────────────── (R) run_daily ───────────────────────────────

describe('(R) run_daily under the Connector lock (3.2, C2)', () => {
  it('with no limit every mint passes; with an override the next mint is RUN_RATE_EXCEEDED across two Warrants', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const first = await warrantFor(connector, task);
    const second = await warrantFor(connector, task);
    for (let i = 0; i < 3; i += 1) await mintAgent(connector, i % 2 ? second : first, task);
    expect(await agentsOf(connector)).toBe(3);

    const set = await call(OWNER, 'PUT', `/principals/${connector.principalId}/quotas/run_daily`, { limit: 4, reason: 'cap the runs' });
    expect(set.status).toBe(200);
    expect((await limitsOf(OWNER, connector.principalId)).run_daily).toMatchObject({ limit: 4, used: 3, source: 'override', enforced: true });
    await mintAgent(connector, second, task);
    const refused = await call(connector, 'POST', '/delegation/agent-mints', mintBody(first, task));
    expect(refused.status).toBe(429);
    expect(refused.json).toMatchObject({
      code: 'RUN_RATE_EXCEEDED', quota: 'run_daily', limit: 4, used: 4, window: 'rolling 24 hours', source: 'override',
    });
    expect(await agentsOf(connector)).toBe(4);
  });

  it('two mints racing for the last slot under two Warrants of one Connector: exactly one passes', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const first = await warrantFor(connector, task);
    const second = await warrantFor(connector, task);
    await mintAgent(connector, first, task);
    expect((await call(OWNER, 'PUT', `/principals/${connector.principalId}/quotas/run_daily`, { limit: 2, reason: 'one slot left' })).status).toBe(200);

    // Hold each mint between its count and its write, so two mints without the Connector lock would both count 1.
    const original = QuotaResolverModule.runDailyStanding;
    jest.spyOn(QuotaResolverModule, 'runDailyStanding').mockImplementation(async (...args: any[]) => {
      const standing = await original(...args);
      await sleep(700);
      return standing;
    });
    const [a, b] = await Promise.all([
      call(connector, 'POST', '/delegation/agent-mints', mintBody(first, task)),
      call(connector, 'POST', '/delegation/agent-mints', mintBody(second, task)),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 429]);
    expect([a, b].find((r) => r.status === 429)?.json?.code).toBe('RUN_RATE_EXCEEDED');
    expect(await agentsOf(connector)).toBe(2);
  });

  it('a concurrent run_daily override write serializes before mintUnderWarrant reads the limit (V-200 lock order)', async () => {
    const connector = await registerConnector(OWNER);
    const task = await ownerTask(OWNER);
    const warrant = await warrantFor(connector, task);
    await mintAgent(connector, warrant, task);

    // Pause QuotaOverrideService inside its principals FOR UPDATE lock (after writing the override, before COMMIT);
    // mintUnderWarrant must block on principals FOR NO KEY UPDATE before calling quotaResolver.limit.
    const { auditService } = require('../services/AuditService');
    const origRecord = auditService.record.bind(auditService);
    let overrideWriteReached = false;
    let overrideCommitted = false;
    jest.spyOn(auditService, 'record').mockImplementation(async (entry: any, client?: any) => {
      if (entry?.action === 'quota.override.set') {
        overrideWriteReached = true;
        await sleep(350);
      }
      return origRecord(entry, client);
    });

    const origLimit = QuotaResolverModule.QuotaResolver.prototype.limit;
    let limitReadAfterCommit = false;
    jest.spyOn(QuotaResolverModule.QuotaResolver.prototype, 'limit').mockImplementation(async function (this: any, ...args: any[]) {
      if (args[1] === 'run_daily' && String(args[0]) === connector.principalId) {
        limitReadAfterCommit = overrideCommitted;
      }
      return origLimit.apply(this, args as [string, any, any?]);
    });

    const overrideReq = call(OWNER, 'PUT', `/principals/${connector.principalId}/quotas/run_daily`, {
      limit: 1, reason: 'tighten during race',
    }).then((res) => {
      overrideCommitted = true;
      return res;
    });
    while (!overrideWriteReached) await sleep(10);

    const mint = await call(connector, 'POST', '/delegation/agent-mints', mintBody(warrant, task));
    const overrideRes = await overrideReq;
    expect(overrideRes.status).toBe(200);
    expect(limitReadAfterCommit).toBe(true);
    expect(mint.status).toBe(429);
    expect(mint.json?.code).toBe('RUN_RATE_EXCEEDED');
    expect(await agentsOf(connector)).toBe(1);
  });
});

// ─────────────────────────────── (B) Blueprint setup ─────────────────────────

let AUTHOR: Caller;
let REVIEWER: Caller;

async function workflowConnector(owner: Caller): Promise<{ id: string; slug: string; principalId: string; bearer: Bearer }> {
  let service = await serviceRegistry.register({ slug: `f7q3-wf-${tag()}`, name: 'Quota workflow fixture', kind: 'connector' }, owner.principalId);
  const first = await serviceRegistry.publishDescriptor(service.id, { options: [{ key: 'command', type: 'string' }] }, String(service.revision), owner.principalId);
  service = await serviceRegistry.update(service.id, { status: 'published' }, String(first.service.revision), owner.principalId);
  const principalId = String((await pool.query('SELECT principal_id FROM services WHERE id = $1', [service.id])).rows[0].principal_id);
  const issued = await principalService.issueCredential({ principalId, scopes: ['tasks:read', 'tasks:write'], transport: 'any' },
    { principalId: owner.principalId, handle: 'f7q3-fixture', authMethod: 'system' });
  const credentialId = String(issued.credentialId);
  const secret = String(issued.fullKey);
  return { id: service.id, slug: service.slug, principalId, bearer: { label: service.slug, principalId, credentialId, headers: { Authorization: `Bearer ${secret}` } } };
}

function blueprintDocument(service: string, schemaVersion = 'rh.blueprint/1.0', quota?: Record<string, number>): any {
  return {
    schemaVersion,
    blueprint: { key: `f7q3-${tag()}`, name: 'Quota setup proof', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
    parameters: [], references: [{ kind: 'service', name: service, requirement: 'required', minVersion: 1 }],
    target: { mode: 'new-project', project: { name: `Quota ${tag()}` } }, phases: [],
    tasks: [{
      key: 'work', title: 'Work', defaults: { executionProfile: { service, options: { command: 'Run' } } },
      ...(quota ? { roleProfiles: { implementer: { quota } } } : {}),
    }],
    humanGates: [], reports: [], dependencies: [],
  };
}

async function instantiated(who: Caller, doc: any): Promise<{ instantiationId: string; projectId: string; tasks: string[] }> {
  const createdBlueprint = await call(AUTHOR, 'POST', '/blueprints', doc);
  expect([createdBlueprint.status, createdBlueprint.json?.code]).toEqual([201, undefined]);
  const id = String(createdBlueprint.json.blueprint.id);
  expect((await call(AUTHOR, 'POST', `/blueprints/${id}/versions/1/submit`, {})).status).toBe(200);
  expect((await call(REVIEWER, 'POST', `/blueprints/${id}/versions/1/publish`, {})).status).toBe(200);
  if (who !== AUTHOR) {
    // The instantiating Account reads and uses the published Blueprint through its own grants (as blueprintCreatorAccessLive does).
    for (const verb of ['read', 'use']) {
      await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
        VALUES ('principal', $1, 'blueprint', $2, $3, $4)`, [who.principalId, id, verb, AUTHOR.principalId]);
    }
  }
  const result = await call(who, 'POST', `/blueprints/${id}/instantiations`, { target: { mode: 'new-project' }, parameterValues: {} }, { 'Idempotency-Key': crypto.randomUUID() });
  expect([result.status, result.json?.code]).toEqual([201, undefined]);
  // C4: a 1.3 suggestion is kept on the instantiation receipt (setup reads it there); an older document's receipt carries none.
  const quotas = (doc.tasks as any[]).map((t) => t.roleProfiles?.implementer?.quota).filter(Boolean);
  if (doc.schemaVersion === 'rh.blueprint/1.3' && quotas.length > 0) expect(result.json.quotaSuggestion).toBeDefined();
  else expect(result.json).not.toHaveProperty('quotaSuggestion');
  return { instantiationId: String(result.json.instantiationId), projectId: String(result.json.projectId), tasks: Object.values(result.json.tasks).map(String) };
}

async function ceilingProfile(who: Caller, tasks: string[]): Promise<string> {
  const actor = { principalId: who.principalId, handle: 'f7q3-fixture', authMethod: 'session' };
  const profile = await accessProfileService.create({ name: `F7Q3 setup access ${tag()}` }, actor);
  const version = await accessProfileService.createVersion(profile.id,
    [{ resourceType: 'task', selectorForm: 'exact', selectorIds: tasks, verbs: ['read'] }], actor);
  await accessProfileService.publish(profile.id, version.id, actor);
  return String(profile.id);
}

describe('(B) Blueprint setup: the caps, agentQuota and the 1.3 suggestion', () => {
  beforeAll(async () => {
    AUTHOR = await sessionFor('author', await makeAccount('admin', 'author'));
    REVIEWER = await sessionFor('reviewer', await makeAccount('admin', 'reviewer'));
  });

  it('the caps and agentQuota land on the new Warrant, the cap refuses the mint above it, and the 1.3 suggestion is shown, not applied', async () => {
    const service = await workflowConnector(AUTHOR);
    const flow = await instantiated(AUTHOR, blueprintDocument(service.slug, 'rh.blueprint/1.3', { request_pending: 2, run_daily: 3 }));
    const createWarrant = {
      holderPrincipalId: service.principalId, ceilingProfileId: await ceilingProfile(AUTHOR, flow.tasks),
      expiresAt: new Date(Date.now() + 3600000).toISOString(), maxConcurrent: 1, maxTotal: 1, agentQuota: { request_pending: 3 },
    };
    const path = `/instantiations/${flow.instantiationId}/setup`;
    const preview = await call(AUTHOR, 'POST', `${path}/preview`, { createWarrant });
    expect([preview.status, preview.json?.code]).toEqual([200, undefined]);
    expect(preview.json.plan.quotaSuggestion).toEqual({ request_pending: 2, run_daily: 3 });
    expect(preview.json.plan.createWarrant).toMatchObject({ maxConcurrent: 1, maxTotal: 1, agentQuota: { request_pending: 3 } });
    const plan = preview.json.plan;
    const applied = await call(AUTHOR, 'POST', path, {
      createWarrant, tasks: plan.tasks.map((t: any) => ({ id: t.id, revision: t.revision })), confirmationHash: plan.confirmationHash,
      stepUpToken: await stepUp(AUTHOR, 'warrant.create', service.principalId),
    }, { 'Idempotency-Key': crypto.randomUUID() });
    expect([applied.status, applied.json?.code]).toEqual([200, undefined]);
    const warrant = String(applied.json.warrantId);
    const row = (await pool.query('SELECT max_concurrent, max_total, agent_quota FROM warrants WHERE id = $1', [warrant])).rows[0];
    expect(row).toEqual({ max_concurrent: 1, max_total: 1, agent_quota: { request_pending: 3 } });

    const agent = await mintAgent(service.bearer, warrant, flow.tasks[0]);
    expect((await limitsOf(AUTHOR, agent.principalId)).request_pending).toMatchObject({ limit: 3, source: 'warrant' });
    const over = await call(service.bearer, 'POST', '/delegation/agent-mints', mintBody(warrant, flow.tasks[0]));
    expect([over.status, over.json?.code]).toEqual([409, 'WARRANT_CAP_EXHAUSTED']);
  });

  it('without the fields the setup Warrant carries no caps and no agentQuota, whatever the suggestion says', async () => {
    const service = await workflowConnector(AUTHOR);
    const flow = await instantiated(AUTHOR, blueprintDocument(service.slug, 'rh.blueprint/1.3', { request_pending: 1 }));
    const createWarrant = {
      holderPrincipalId: service.principalId, ceilingProfileId: await ceilingProfile(AUTHOR, flow.tasks),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    const path = `/instantiations/${flow.instantiationId}/setup`;
    const plan = (await call(AUTHOR, 'POST', `${path}/preview`, { createWarrant })).json.plan;
    expect(plan.quotaSuggestion).toEqual({ request_pending: 1 });
    const applied = await call(AUTHOR, 'POST', path, {
      createWarrant, tasks: plan.tasks.map((t: any) => ({ id: t.id, revision: t.revision })), confirmationHash: plan.confirmationHash,
      stepUpToken: await stepUp(AUTHOR, 'warrant.create', service.principalId),
    }, { 'Idempotency-Key': crypto.randomUUID() });
    expect(applied.status).toBe(200);
    const row = (await pool.query('SELECT max_concurrent, max_total, agent_quota FROM warrants WHERE id = $1', [applied.json.warrantId])).rows[0];
    expect(row).toEqual({ max_concurrent: null, max_total: null, agent_quota: {} });
  });

  it('a non-administrator\'s setup above the default is QUOTA_RAISE_NEEDS_ADMINISTRATOR at preview; at the default it previews', async () => {
    const user = await sessionFor('setup-user', await makeAccount('user', 'setup-user'));
    const service = await workflowConnector(user);
    // The Account reads and invokes its own workflow Connector through grants (the reference binding needs both).
    for (const verb of ['read', 'invoke']) {
      await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
        VALUES ('principal', $1, 'service', $2, $3, $4)`, [user.principalId, service.id, verb, AUTHOR.principalId]);
    }
    const flow = await instantiated(user, blueprintDocument(service.slug));
    // The ceiling (read on the workflow's Tasks) lies within the Account's own authority, so only the quota rule refuses.
    for (const taskId of flow.tasks) {
      await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
        VALUES ('principal', $1, 'task', $2, 'read', $3) ON CONFLICT DO NOTHING`, [user.principalId, taskId, AUTHOR.principalId]);
    }
    const base = {
      holderPrincipalId: service.principalId, ceilingProfileId: await ceilingProfile(AUTHOR, flow.tasks),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    const path = `/instantiations/${flow.instantiationId}/setup/preview`;
    const raised = await call(user, 'POST', path, { createWarrant: { ...base, agentQuota: { request_daily: 21 } } });
    expect([raised.status, raised.json?.code]).toEqual([403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR']);
    const within = await call(user, 'POST', path, { createWarrant: { ...base, agentQuota: { request_daily: 20 } } });
    expect([within.status, within.json?.code]).toEqual([200, undefined]);
    const unknown = await call(user, 'POST', path, { createWarrant: { ...base, tokens: 3 } });
    expect(unknown.status).toBe(422);
  });

  it('a 1.2 document carrying a quota suggestion is refused at create', async () => {
    const service = await workflowConnector(AUTHOR);
    const refused = await call(AUTHOR, 'POST', '/blueprints', blueprintDocument(service.slug, 'rh.blueprint/1.2', { request_pending: 1 }));
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.json)).toContain('roleProfiles.implementer.quota');
  });
});
