/**
 * F7-QUOTA S2 (card 5908f92c; design v1.1 sections 2.2, 3.1, 4, 5, 6 and 7): per-principal quota
 * overrides over a REAL PostgreSQL and the PRODUCTION router.
 *
 *   (M) migration 232: the table's CHECKs, primary key and ON DELETE CASCADE, warrants.agent_quota and its
 *       object CHECK, and the live approvals_target_type_check equal to the file's list (228's plus
 *       principal.quota);
 *   (D) the three request-quota doors, each the SAME sequence: the owning Account LOWERS the requester's
 *       request_pending to 1, the second filing is refused 429 naming quota, limit, used, window and source
 *       override; an administrator RAISES it to 6 under step-up and the sixth filing passes, the seventh is
 *       refused; a clear returns the limit to the deployment default (5). The doors: the mint request
 *       (POST /delegation/agent-mints), a grant access request and a principal.quota change request (POST
 *       /delegation/access-requests);
 *   (N) the AZ-A13 N14 one-act exclusion survives the fold: one-act authority-edit rows are not counted;
 *   (A) who reads and who writes: a bearer is refused SESSION_ONLY; the owning Account lowers, stops (0) and
 *       clears but a raise is QUOTA_RAISE_NEEDS_ADMINISTRATOR; an administrator raise needs its step-up;
 *       bounds and not-enforced quotas refuse by name; a principal the caller may not read answers with the
 *       SAME bytes as an unknown id; every set and clear writes its audit row with before and after;
 *   (Q) principal.quota: filed by a Connector for a principal of its own Account, refused for another
 *       Account's principal exactly as an absent one, refused to a non-administrator decider, applied by an
 *       administrator through the direct act's own write;
 *   (P) the MCP read relayhall_quota_get answers the REST body, and a foreign principal as not-found;
 *   (S) the metric families carry totals by quota and source, never a principal id.
 *
 * DESTRUCTIVE: writes principals, credentials, services, approvals, tasks, overrides, step-up tokens and audit
 * rows. It refuses any deployment database and any non-local host, and FAILS, never skips, without a
 * disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the quota-override drill measures stored override, approval '
    + 'and audit rows, so it never skips. Load database/init.sql into a disposable database, run npm run migrate, '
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
  throw new Error('Quota-override drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_METRICS_LABEL_KEY: crypto.randomBytes(32).toString('hex'),
});
delete process.env.RELAYHALL_APPROVAL_QUOTA_PENDING;
delete process.env.RELAYHALL_APPROVAL_QUOTA_DAILY;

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
const { ProductMetricsService, metricsConfig } = require('../services/ProductMetricsService');
const { QUOTA_WINDOWS } = require('../services/QuotaResolver');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

// ──────────────────────────────── the app ────────────────────────────────────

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

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return JSON.parse(await response.text());
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (label: string): string => `f7q-${label}-${crypto.randomUUID()}`;
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const REASON = 'F7-QUOTA S2 drill: the run asks for this to finish its handover.';
const FOUR_SCOPES = ['tasks:read', 'tasks:write', 'reports:read', 'reports:write'];

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`f7q-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(owner: Caller, transport: 'api' | 'any' = 'api'): Promise<Bearer> {
  const slug = `f7q-connector-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug, name: slug, description: 'Quota-override drill connector.', kind: 'connector',
    issueCredential: { scopes: FOUR_SCOPES, label: slug, transport },
  });
  expect(registered.status).toBe(201);
  const row = await pool.query('SELECT principal_id FROM services WHERE slug = $1', [slug]);
  return {
    label: slug, principalId: String(row.rows[0].principal_id),
    credentialId: String(registered.json.onboarding.credential.credentialId),
    headers: { Authorization: `Bearer ${registered.json.onboarding.credential.secretOnce}` },
  };
}

async function ownerTask(owner: Caller, title: string): Promise<string> {
  const created = await call(owner, 'POST', '/tasks', { title, description: 'quota drill', status: 'todo', project: PROJECT_ID });
  expect(created.status).toBe(201);
  return String(created.json?.task?.id);
}

async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny'): Promise<Answer> {
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
  return call(decider, 'POST', `/approvals/${approvalId}/${decision}`, { stepUpToken: stepUp.token });
}

const putLimit = (who: Caller, principalId: string, quota: string, body: Record<string, unknown>): Promise<Answer> =>
  call(who, 'PUT', `/principals/${principalId}/quotas/${quota}`, body);

async function adminRaise(admin: Caller, principalId: string, quota: string, limit: number): Promise<Answer> {
  const stepUp = await stepUpService.mint(admin.principalId, 'quota.override.set', `${principalId}:${quota}`, 'password');
  return putLimit(admin, principalId, quota, { limit, reason: 'burst for the release', stepUpToken: stepUp.token });
}

async function limitsOf(who: Caller, principalId: string): Promise<Record<string, any>> {
  const answer = await call(who, 'GET', `/principals/${principalId}/quotas`);
  expect(answer.status).toBe(200);
  return Object.fromEntries(answer.json.quotas.map((q: any) => [q.quota, q]));
}

// ─────────────────────────────── fixtures ────────────────────────────────────

let OWNER: Caller;     // Account A, role user
let OTHER: Caller;     // Account B, role user
let STRANGER: Caller;  // an unrelated Account
let OPERATOR: Caller;  // an administrator Account (role operator), not root
let ROOT: Caller;      // role admin
let PROJECT_ID: string;
let X: string;         // a task of Account B the grant door asks about

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  OWNER = await sessionFor('owner', await makeAccount('user', 'owner'));
  OTHER = await sessionFor('other', await makeAccount('user', 'other'));
  STRANGER = await sessionFor('stranger', await makeAccount('user', 'stranger'));
  OPERATOR = await sessionFor('operator', await makeAccount('operator', 'operator'));
  ROOT = await sessionFor('root', await makeAccount('admin', 'root'));
  const project = await call(OWNER, 'POST', '/projects', { name: `F7Q drill ${tag()}` });
  expect(project.status).toBe(201);
  PROJECT_ID = String(project.json.project.id);
  const otherTask = await call(OTHER, 'POST', '/tasks', { title: `F7Q X ${tag()}`, description: 'quota drill', status: 'todo' });
  expect(otherTask.status).toBe(201);
  X = String(otherTask.json.task.id);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ─────────────────────────────── (M) the migration ───────────────────────────

describe('(M) migration 232', () => {
  const MIGRATION = fs.readFileSync(path.join(__dirname, '..', 'migrations', '232_principal_quota_overrides.sql'), 'utf8');

  async function constraintDefs(table: string): Promise<Record<string, { type: string; def: string; deltype: string }>> {
    const rows = (await pool.query(
      `SELECT conname, contype, confdeltype, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass`, [table])).rows;
    return Object.fromEntries(rows.map((r: any) => [r.conname, { type: r.contype, def: r.def, deltype: r.confdeltype }]));
  }

  it('the table: primary key (principal_id, quota), the principal FK cascades, set_by sets null', async () => {
    const defs = Object.values(await constraintDefs('principal_quota_overrides'));
    expect(defs.find((d) => d.type === 'p')?.def).toBe('PRIMARY KEY (principal_id, quota)');
    const fks = defs.filter((d) => d.type === 'f').map((d) => [d.def.replace(/\s+/g, ' '), d.deltype]).sort();
    expect(fks).toEqual([
      ['FOREIGN KEY (principal_id) REFERENCES principals(id) ON DELETE CASCADE', 'c'],
      ['FOREIGN KEY (set_by) REFERENCES principals(id) ON DELETE SET NULL', 'n'],
    ]);
  });

  it('the CHECKs refuse an unknown quota, a negative limit, an unknown source and an empty or long reason', async () => {
    const victim = (await pool.query(
      `INSERT INTO principals (kind, handle, status, parent_principal_id) VALUES ('service', $1, 'active', $2) RETURNING id`,
      [`f7q-victim-${tag()}`, OWNER.principalId])).rows[0].id;
    const insert = (quota: string, limit: number, source: string, reason: string) => pool.query(
      `INSERT INTO principal_quota_overrides (principal_id, quota, limit_value, source, reason) VALUES ($1, $2, $3, $4, $5)`,
      [victim, quota, limit, source, reason]);
    for (const bad of [
      ['tokens', 1, 'manual', 'r'], ['request_pending', -1, 'manual', 'r'], ['request_pending', 1, 'agent', 'r'],
      ['request_pending', 1, 'manual', ''], ['request_pending', 1, 'manual', 'x'.repeat(501)],
    ] as Array<[string, number, string, string]>) {
      await expect(insert(...bad)).rejects.toMatchObject({ code: '23514' });
    }
    await insert('request_pending', 0, 'manual', 'a stop is admitted');
    await expect(insert('request_pending', 2, 'manual', 'second row')).rejects.toMatchObject({ code: '23505' });
    // ON DELETE CASCADE, measured: the principal goes and its override with it.
    await pool.query('DELETE FROM principals WHERE id = $1', [victim]);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM principal_quota_overrides WHERE principal_id = $1', [victim])).rows[0].n).toBe(0);
  });

  it('warrants.agent_quota: jsonb, NOT NULL, default {}, and an object CHECK', async () => {
    const column = (await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'warrants' AND column_name = 'agent_quota'`)).rows[0];
    expect([column.data_type, column.is_nullable, column.column_default]).toEqual(['jsonb', 'NO', "'{}'::jsonb"]);
    expect((await constraintDefs('warrants')).warrants_agent_quota_object?.def).toBe("CHECK ((jsonb_typeof(agent_quota) = 'object'::text))");
  });

  it('the live target vocabulary is the file\'s list, which is 228\'s plus principal.quota', async () => {
    const listOf = (text: string): string[] => {
      const start = text.lastIndexOf('ADD CONSTRAINT approvals_target_type_check');
      return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
    };
    const file232 = listOf(MIGRATION);
    const file228 = listOf(fs.readFileSync(path.join(__dirname, '..', 'migrations', '228_execution_setting_change_requests.sql'), 'utf8'));
    expect(file232).toEqual([...file228, 'principal.quota']);
    expect(file232).toHaveLength(88);
    const live = (await constraintDefs('approvals')).approvals_target_type_check.def;
    // Runner identity S1 (card 7ad3f3f0): migration 234 appends connector.invoker_disclosure after 232; the one named exemption.
    expect([...live.matchAll(/'([a-z_.]+)'::text/g)].map((m) => m[1]).filter((type) => type !== 'connector.invoker_disclosure').sort()).toEqual([...file232].sort());
  });
});

// ─────────────────────────────── (D) the three doors ─────────────────────────

type Filed = { ok: true } | { ok: false; status: number; body: any };

interface Door {
  name: string;
  /** The refusal code this door answers when the quota is reached. */
  code: string;
  prepare: (requester: Bearer) => Promise<void>;
  file: (requester: Bearer, i: number) => Promise<Filed>;
}

const asFiled = (answer: Answer, accepted: number): Filed =>
  (answer.status === accepted ? { ok: true } : { ok: false, status: answer.status, body: answer.json });

let changeTargets: string[] = [];

const DOORS: Door[] = [
  {
    name: 'the mint request (POST /delegation/agent-mints)',
    code: 'MINT_QUOTA_EXCEEDED',
    prepare: async () => undefined,
    file: async (requester) => {
      const target = await ownerTask(OWNER, `F7Q mint target ${tag()}`);
      return asFiled(await call(requester, 'POST', '/delegation/agent-mints',
        { targetTaskId: target, requestedScopes: ['tasks:read'], via: 'approval' }, { 'Idempotency-Key': key('mint') }), 202);
    },
  },
  {
    name: 'a grant access request (POST /delegation/access-requests, kind grant)',
    code: 'REQUEST_QUOTA_EXCEEDED',
    prepare: async () => undefined,
    file: async (requester) => {
      const related = await ownerTask(OWNER, `F7Q related ${tag()}`);
      return asFiled(await call(requester, 'POST', '/delegation/access-requests', {
        kind: 'grant', reason: REASON, relatedTaskId: related,
        requestedRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [X], verbs: ['read'] }],
      }), 202);
    },
  },
  {
    name: 'a principal.quota change request (POST /delegation/access-requests, kind change)',
    code: 'REQUEST_QUOTA_EXCEEDED',
    prepare: async (requester) => {
      // Eight distinct (principal, quota) pairs: the requester and three more Connectors of its Account.
      const others = [];
      for (let i = 0; i < 3; i += 1) others.push((await registerConnector(OWNER)).principalId);
      changeTargets = [requester.principalId, ...others];
    },
    file: async (requester, i) => asFiled(await call(requester, 'POST', '/delegation/access-requests', {
      kind: 'change', reason: REASON, targetType: 'principal.quota', targetId: changeTargets[i % 4],
      change: { quota: i < 4 ? 'request_pending' : 'request_daily', limit: 3 },
    }), 202),
  },
];

describe.each(DOORS)('(D) $name: lower, refuse, raise, refuse, clear', (door) => {
  let R: Bearer;
  let filed = 0;

  const fileOk = async () => {
    const out = await door.file(R, filed);
    if (!out.ok) throw new Error(`filing ${filed} refused ${out.status}: ${JSON.stringify(out.body)}`);
    filed += 1;
  };
  const refused = async () => {
    const out = await door.file(R, filed);
    if (out.ok) throw new Error(`filing ${filed} was admitted`);
    return out;
  };

  beforeAll(async () => {
    R = await registerConnector(OWNER);
    await door.prepare(R);
  });

  it('the owning Account lowers request_pending to 1: the second filing is refused 429 naming the override', async () => {
    const lowered = await putLimit(OWNER, R.principalId, 'request_pending', { limit: 1, reason: 'brake' });
    expect([lowered.status, lowered.json?.limit]).toEqual([200, { limit: 1, source: 'override', expiresAt: null }]);
    await fileOk();
    const out = await refused();
    expect([out.status, out.body.code]).toEqual([429, door.code]);
    expect(out.body).toMatchObject({
      quota: 'request_pending', limit: 1, used: 1, window: QUOTA_WINDOWS.request_pending, source: 'override',
      pending: 1, quotaPending: 1, quotaDaily: 20,
    });
  });

  it('an administrator raises it to 6 under step-up: the sixth filing passes and the seventh is refused', async () => {
    const challenged = await putLimit(OPERATOR, R.principalId, 'request_pending', { limit: 6, reason: 'burst' });
    expect([challenged.status, challenged.json?.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    const raised = await adminRaise(OPERATOR, R.principalId, 'request_pending', 6);
    expect([raised.status, raised.json?.before?.limit, raised.json?.limit?.limit]).toEqual([200, 1, 6]);
    while (filed < 6) await fileOk();
    const out = await refused();
    expect([out.status, out.body.code, out.body.limit, out.body.used, out.body.source]).toEqual([429, door.code, 6, 6, 'override']);
  });

  it('a clear returns the limit to the deployment default: 6 pending is over 5', async () => {
    const cleared = await call(OWNER, 'DELETE', `/principals/${R.principalId}/quotas/request_pending`);
    expect([cleared.status, cleared.json?.cleared, cleared.json?.limit]).toEqual([200, true, { limit: 5, source: 'default', expiresAt: null }]);
    const out = await refused();
    expect([out.status, out.body.code, out.body.limit, out.body.used, out.body.source]).toEqual([429, door.code, 5, 6, 'default']);
    const own = await call(R, 'GET', '/principals/me/quotas');
    expect(own.json.quotas.find((q: any) => q.quota === 'request_pending')).toMatchObject({ limit: 5, source: 'default', used: 6, headroom: 0, override: null });
  });
});

// ─────────────────────────────── (N) the one-act exclusion ───────────────────

describe('(N) the N14 one-act exclusion is kept by the one count', () => {
  it('pending one-act authority-edit rows are not counted; another authority-edit row is', async () => {
    // One pending edit per object (ux_approvals_authority_edit_pending): each row names its own object id.
    const R = await registerConnector(OWNER);
    const insert = (door: string | null) => pool.query(
      `INSERT INTO approvals (kind, status, requester_principal_id, session_evidence, requested_scopes, pending_expires_at,
         edit_object_type, edit_object_id, edit_before, edit_requested, reason)
       VALUES ('authority-edit', 'pending', $1, $2::jsonb, '[]'::jsonb, NOW() + INTERVAL '1 day', 'credential', $3, '{}'::jsonb, '{}'::jsonb, $4)`,
      [R.principalId, JSON.stringify(door ? { door } : {}), crypto.randomUUID(), REASON]);
    for (let i = 0; i < 3; i += 1) await insert('one-act');
    await insert(null);
    const own = await call(R, 'GET', '/principals/me/quotas');
    const byQuota = Object.fromEntries(own.json.quotas.map((q: any) => [q.quota, q]));
    expect([byQuota.request_pending.used, byQuota.request_daily.used]).toEqual([1, 1]);
  });
});

// ─────────────────────────────── (A) authority ───────────────────────────────

describe('(A) who reads and who writes a limit', () => {
  let P: Bearer;
  let FOREIGN: Bearer;

  beforeAll(async () => {
    P = await registerConnector(OWNER);
    FOREIGN = await registerConnector(OTHER);
  });

  it('reads: the principal itself, its Account and an administrator; the rows carry source, window and headroom', async () => {
    const own = await call(P, 'GET', '/principals/me/quotas');
    expect([own.status, own.json.schemaVersion, own.json.principalId, own.json.kind]).toEqual([200, 'rh.principal-quotas/1', P.principalId, 'service']);
    expect(own.json.quotas.map((q: any) => q.quota)).toEqual(['request_pending', 'request_daily', 'run_daily', 'knowledge_proposals_daily', 'knowledge_commits_daily']);
    expect(own.json.quotas[0]).toEqual({
      quota: 'request_pending', limit: 5, source: 'default', expiresAt: null, window: 'open now', enforced: true,
      default: 5, max: 50, used: 0, headroom: 5, override: null,
    });
    // F7-QUOTA S3: run_daily is counted (unlimited by default); the knowledge ceilings wait for S4.
    expect(own.json.quotas[2]).toMatchObject({ quota: 'run_daily', limit: null, enforced: true, used: 0, headroom: null });
    expect(own.json.quotas[3]).toMatchObject({ quota: 'knowledge_proposals_daily', limit: null, enforced: false, used: null, headroom: null });
    for (const who of [P, OWNER, OPERATOR, ROOT]) expect((await call(who, 'GET', `/principals/${P.principalId}/quotas`)).status).toBe(200);
  });

  it('a principal the caller may not read answers with the SAME bytes as an unknown id', async () => {
    const unknown = await call(STRANGER, 'GET', `/principals/${crypto.randomUUID()}/quotas`);
    expect([unknown.status, unknown.json?.code]).toEqual([404, 'PRINCIPAL_NOT_FOUND']);
    for (const who of [STRANGER, OTHER, FOREIGN] as Caller[]) {
      const concealed = await call(who, 'GET', `/principals/${P.principalId}/quotas`);
      expect([concealed.status, concealed.text]).toEqual([404, unknown.text]);
    }
    const write = await putLimit(STRANGER, P.principalId, 'request_pending', { limit: 1, reason: 'not mine' });
    expect([write.status, write.text]).toEqual([404, unknown.text]);
    const clear = await call(STRANGER, 'DELETE', `/principals/${P.principalId}/quotas/request_pending`);
    expect([clear.status, clear.text]).toEqual([404, unknown.text]);
  });

  it('a bearer never writes a limit, not even its own: SESSION_ONLY, audited', async () => {
    const own = await putLimit(P, P.principalId, 'request_pending', { limit: 50, reason: 'lift myself' });
    expect([own.status, own.json?.code]).toEqual([403, 'SESSION_ONLY']);
    const cleared = await call(P, 'DELETE', `/principals/${P.principalId}/quotas/request_pending`);
    expect([cleared.status, cleared.json?.code]).toEqual([403, 'SESSION_ONLY']);
    const audit = await pool.query(
      `SELECT action FROM audit_events WHERE resource_id = $1 AND outcome = 'denied' AND metadata->>'refusal' = 'SESSION_ONLY' ORDER BY action`,
      [P.principalId]);
    expect(audit.rows.map((r: any) => r.action)).toEqual(['quota.override.clear', 'quota.override.set']);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM principal_quota_overrides WHERE principal_id = $1', [P.principalId])).rows[0].n).toBe(0);
  });

  it('the owning Account may not raise: QUOTA_RAISE_NEEDS_ADMINISTRATOR, nothing written', async () => {
    const raise = await putLimit(OWNER, P.principalId, 'request_daily', { limit: 21, reason: 'more please' });
    expect([raise.status, raise.json?.code, raise.json?.default]).toEqual([403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR', 20]);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM principal_quota_overrides WHERE principal_id = $1', [P.principalId])).rows[0].n).toBe(0);
  });

  it('the owning Account stops (0) and clears with no step-up; each act writes its audit with before and after', async () => {
    const stop = await putLimit(OWNER, P.principalId, 'request_daily', { limit: 0, reason: 'stop now' });
    expect([stop.status, stop.json?.limit?.limit, stop.json?.before]).toEqual([200, 0, { limit: 20, source: 'default', expiresAt: null }]);
    const read = await limitsOf(OWNER, P.principalId);
    expect(read.request_daily).toMatchObject({ limit: 0, source: 'override', headroom: 0, override: { limit: 0, reason: 'stop now', live: true, setBy: OWNER.principalId } });
    const filed = await call(P, 'POST', '/delegation/access-requests', {
      kind: 'change', reason: REASON, targetType: 'principal.quota', targetId: P.principalId, change: { quota: 'request_daily', limit: 20 },
    });
    expect([filed.status, filed.json?.code, filed.json?.quota, filed.json?.limit]).toEqual([429, 'REQUEST_QUOTA_EXCEEDED', 'request_daily', 0]);
    const cleared = await call(OWNER, 'DELETE', `/principals/${P.principalId}/quotas/request_daily`);
    expect([cleared.status, cleared.json?.cleared]).toEqual([200, true]);
    const again = await call(OWNER, 'DELETE', `/principals/${P.principalId}/quotas/request_daily`);
    expect([again.status, again.json?.cleared]).toEqual([200, false]);
    const audit = (await pool.query(
      `SELECT action, metadata FROM audit_events WHERE resource_id = $1 AND outcome = 'success' AND action LIKE 'quota.override.%' ORDER BY occurred_at, id`,
      [P.principalId])).rows.map((r: any) => [r.action, parseJson(r.metadata)]);
    expect(audit).toHaveLength(2);
    expect(audit[0][0]).toBe('quota.override.set');
    expect(audit[0][1]).toMatchObject({ quota: 'request_daily', before: { limit: 20, source: 'default' }, after: { limit: 0, source: 'override' }, raise: false, standing: 'owner' });
    expect(audit[1][0]).toBe('quota.override.clear');
    expect(audit[1][1]).toMatchObject({ quota: 'request_daily', before: { limit: 0, source: 'override' }, after: { limit: 20, source: 'default' } });
  });

  it('an administrator raise needs the step-up bound to (quota.override.set, <principal>:<quota>)', async () => {
    const wrongTarget = await stepUpService.mint(OPERATOR.principalId, 'quota.override.set', `${P.principalId}:request_pending`, 'password');
    const refused = await putLimit(OPERATOR, P.principalId, 'request_daily', { limit: 40, reason: 'burst', stepUpToken: wrongTarget.token });
    expect(refused.status).toBe(403);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM principal_quota_overrides WHERE principal_id = $1', [P.principalId])).rows[0].n).toBe(0);
    const raised = await adminRaise(ROOT, P.principalId, 'request_daily', 40);
    expect([raised.status, raised.json?.limit?.limit]).toEqual([200, 40]);
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'quota.override.set' AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [P.principalId])).rows[0];
    expect(parseJson(audit.metadata)).toMatchObject({ raise: true, standing: 'administrator', stepUpMethod: 'password' });
  });

  it('bounds and vocabulary refuse by name: above the maximum, a quota not enforced yet, an unknown quota, an unknown field', async () => {
    const above = await putLimit(OPERATOR, P.principalId, 'request_pending', { limit: 51, reason: 'too much' });
    expect([above.status, above.json?.code, above.json?.max]).toEqual([422, 'QUOTA_OVERRIDE_OUT_OF_BOUNDS', 50]);
    const notYet = await putLimit(OWNER, P.principalId, 'knowledge_proposals_daily', { limit: 1, reason: 'later' });
    expect([notYet.status, notYet.json?.code]).toEqual([422, 'QUOTA_NOT_ENFORCED']);
    const unknown = await putLimit(OWNER, P.principalId, 'tokens', { limit: 1, reason: 'no such' });
    expect([unknown.status, unknown.json?.code]).toEqual([422, 'QUOTA_UNKNOWN']);
    const extra = await putLimit(OWNER, P.principalId, 'request_pending', { limit: 1, reason: 'r', principalId: OWNER.principalId });
    expect([extra.status, extra.json?.code]).toEqual([422, 'UNKNOWN_FIELD']);
    const past = await putLimit(OWNER, P.principalId, 'request_pending', { limit: 1, reason: 'r', expiresAt: '2020-01-01T00:00:00Z' });
    expect([past.status, past.json?.code]).toEqual([422, 'QUOTA_OVERRIDE_INVALID']);
  });

  it('an expired override reads as absent: the default rules, the row is still reported', async () => {
    await pool.query(
      `INSERT INTO principal_quota_overrides (principal_id, quota, limit_value, source, reason, expires_at)
       VALUES ($1, 'request_pending', 1, 'manual', 'expired brake', NOW() - INTERVAL '1 minute')
       ON CONFLICT (principal_id, quota) DO UPDATE SET limit_value = 1, expires_at = NOW() - INTERVAL '1 minute'`, [P.principalId]);
    const read = await limitsOf(P, P.principalId);
    expect(read.request_pending).toMatchObject({ limit: 5, source: 'default', override: { limit: 1, live: false } });
  });
});

// ─────────────────────────────── (Q) principal.quota ─────────────────────────

describe('(Q) the principal.quota change request', () => {
  let FILER: Bearer;
  let SUBJECT: Bearer;

  beforeAll(async () => {
    FILER = await registerConnector(OWNER);
    SUBJECT = await registerConnector(OWNER);
  });

  const fileFor = (target: string, change: Record<string, unknown>) => call(FILER, 'POST', '/delegation/access-requests', {
    kind: 'change', reason: REASON, targetType: 'principal.quota', targetId: target, change,
  });

  it('another Account\'s principal answers exactly as an absent one', async () => {
    const foreign = (await registerConnector(OTHER)).principalId;
    const a = await fileFor(foreign, { quota: 'request_pending', limit: 9 });
    const b = await fileFor(crypto.randomUUID(), { quota: 'request_pending', limit: 9 });
    expect([a.status, a.json?.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(a.text).toBe(b.text);
  });

  it('the spec is { quota, limit, expiresAt? } within the deployment bounds', async () => {
    const extra = await fileFor(SUBJECT.principalId, { quota: 'request_pending', limit: 9, grantee: OWNER.principalId });
    expect([extra.status, extra.json?.code]).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    const above = await fileFor(SUBJECT.principalId, { quota: 'request_pending', limit: 51 });
    expect([above.status, above.json?.code]).toEqual([422, 'QUOTA_OVERRIDE_OUT_OF_BOUNDS']);
  });

  it('a non-administrator Account cannot decide it; an administrator applies it through the direct act\'s write', async () => {
    const filed = await fileFor(SUBJECT.principalId, { quota: 'request_pending', limit: 9 });
    expect(filed.status).toBe(202);
    const id = String(filed.json.approval.id);
    const row = (await pool.query('SELECT kind, target_type, target_id FROM approvals WHERE id = $1', [id])).rows[0];
    expect([row.kind, row.target_type, String(row.target_id)]).toEqual(['change', 'principal.quota', SUBJECT.principalId]);
    const byOwner = await decide(OWNER, id, 'approve');
    expect([byOwner.status, byOwner.json?.code]).toEqual([403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR']);
    expect((await pool.query('SELECT status FROM approvals WHERE id = $1', [id])).rows[0].status).toBe('pending');
    const byAdmin = await decide(OPERATOR, id, 'approve');
    expect(byAdmin.status).toBe(200);
    const read = await limitsOf(OWNER, SUBJECT.principalId);
    expect(read.request_pending).toMatchObject({ limit: 9, source: 'override', override: { setBy: OPERATOR.principalId, source: 'manual' } });
    expect(read.request_pending.override.reason).toContain(`approved request ${id}`);
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'quota.override.set' AND outcome = 'success'`, [SUBJECT.principalId])).rows;
    expect(audit).toHaveLength(1);
    expect(parseJson(audit[0].metadata)).toMatchObject({ approvalId: id, before: { limit: 5, source: 'default' }, after: { limit: 9, source: 'override' } });
  });
});

// ─────────────────────────────── (P) the MCP read ────────────────────────────

describe('(P) relayhall_quota_get', () => {
  it('answers the REST body for its own principal, and another Account\'s principal as not-found', async () => {
    const C = await registerConnector(OWNER, 'any');
    await putLimit(OWNER, C.principalId, 'request_daily', { limit: 7, reason: 'mcp drill' });
    const rest = await call(C, 'GET', '/principals/me/quotas');
    const answer = await mcpCall(C, 'relayhall_quota_get', { response_format: 'detailed' });
    expect(answer.result?.isError).not.toBe(true);
    const body = JSON.parse(String(answer.result.content[0].text));
    delete body.__relayhall_untrusted_fields;
    expect(body).toEqual(rest.json);
    const concise = await mcpCall(C, 'relayhall_quota_get', {});
    expect(String(concise.result.content[0].text)).toContain('request_daily: 7 (override; rolling 24 hours)');
    const foreign = (await registerConnector(OTHER)).principalId;
    const refused = await mcpCall(C, 'relayhall_quota_get', { principalId: foreign });
    expect(refused.result?.isError).toBe(true);
    expect(JSON.stringify(refused.result)).toContain('PRINCIPAL_NOT_FOUND');
  });
});

// ─────────────────────────────── (S) the metric families ─────────────────────

describe('(S) the metric families', () => {
  async function collector(account: string) {
    const row = (await pool.query(
      `INSERT INTO principals (kind, handle, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, 'active', $2, 'Disposable metrics proof', $3) RETURNING id`,
      [`f7q-metrics-${tag()}`, account, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0];
    const credential = await principalService.issueCredential(
      { principalId: row.id, scopes: ['metrics:read'], transport: 'api', expiresAt: new Date(Date.now() + 3600000) },
      { handle: 'f7q-metrics-fixture', authMethod: 'system' });
    return { principalId: String(row.id), credentialId: credential.credentialId };
  }

  it('the Account\'s pending requests and live overrides are totals by quota and source; no principal id is named', async () => {
    const c = await collector(OWNER.principalId);
    const text: string = await new ProductMetricsService().scrape(c, metricsConfig());
    const subtree = `WITH RECURSIVE sub AS (SELECT id FROM principals WHERE id = $1 UNION ALL SELECT p.id FROM principals p JOIN sub ON p.parent_principal_id = sub.id)`;
    const pending = (await pool.query(`${subtree} SELECT COUNT(*)::int AS n FROM approvals WHERE status = 'pending' AND requester_principal_id IN (SELECT id FROM sub)`, [OWNER.principalId])).rows[0].n;
    const live = (await pool.query(`${subtree} SELECT COUNT(*)::int AS n FROM principal_quota_overrides WHERE quota = 'request_pending' AND source = 'manual'
      AND (expires_at IS NULL OR expires_at > NOW()) AND principal_id IN (SELECT id FROM sub)`, [OWNER.principalId])).rows[0].n;
    expect(pending).toBeGreaterThan(0);
    expect(live).toBeGreaterThan(0);
    expect(text).toContain(`\nrelayhall_approvals_pending ${pending}\n`);
    expect(text).toContain(`\nrelayhall_quota_overrides{quota="request_pending",source="manual"} ${live}\n`);
    expect(text).toContain('relayhall_quota_overrides{quota="knowledge_commits_daily",source="blueprint"} 0');
    const ids = (await pool.query(`${subtree} SELECT id::text AS id FROM sub`, [OWNER.principalId])).rows.map((r: any) => r.id);
    for (const id of ids) expect(text).not.toContain(id);
    expect(text).not.toContain('relayhall_quota_refusals_total');
  });

  it('the refusal counter goes to a root collector only, by quota and code', async () => {
    const c = await collector(ROOT.principalId);
    const text: string = await new ProductMetricsService().scrape(c, metricsConfig());
    const line = text.split('\n').find((l) => l.startsWith('relayhall_quota_refusals_total{quota="request_pending",code="MINT_QUOTA_EXCEEDED"} '));
    expect(line).toBeDefined();
    expect(Number(String(line).split(' ')[1])).toBeGreaterThanOrEqual(3);
  });
});
