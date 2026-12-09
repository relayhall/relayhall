/**
 * cliHandoffsLive.test.ts — the CLI step-up hand-off (owner ruling E560,
 * design sections 4-9, slice CS-2) over a REAL PostgreSQL and the PRODUCTION
 * /auth router, REST ingress, route ceiling and MCP endpoint.
 *
 * Groups: (S) start and the requester; (A) the approver, the page model and
 * the arm; (E) the exchange; (X) the act session; (R) the read hand-off;
 * (F) the requester flag; (W) the sweeper; (M) MCP carries none of it;
 * (C) the `relayhall` CLI (slice CS-4) as a separate process, end to end.
 * `scripts/cli-handoff-mutations.py` reddens each control at its declared
 * tests by title, so titles are part of the contract.
 *
 * DESTRUCTIVE: writes principals, credentials, sessions, grants, step-up
 * tokens, hand-offs and audit rows. Disposable database only: a local
 * database whose name contains test, contract or fixture, or the CI job's own
 * `relayhall_ci` service. It FAILS - never skips - without one.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) throw new Error('RELAYHALL_TEST_DB_URL is required: the hand-off drill measures stored rows, so it never skips');
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The hand-off drill refuses a non-disposable database target');
}
const DEPLOYMENT_PASSWORD = `deployment-${crypto.randomBytes(8).toString('hex')}`;
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_LOCAL_ADMIN_HANDLE: `cs2-localadmin-${crypto.randomBytes(3).toString('hex')}`,
  // eslint-disable-next-line global-require
  DASHBOARD_PASSWORD_HASH: require('bcrypt').hashSync(DEPLOYMENT_PASSWORD, 4),
});
delete process.env.CORS_ORIGIN;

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
const { accountPasswordService } = require('../services/AccountPasswordService');
const { loginThrottle } = require('../middleware/loginRateLimit');
const stepUpMethodsModule = require('../services/stepUpMethods');
const authRoutes = require('../routes/auth').default;
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { bulkRevokeIdSetHash } = require('../services/GrantBulkRevokeService');
const { auditService } = require('../services/AuditService');
const { dispatchInProcess } = require('../mcp/inProcess');
let ingressTransportMiddleware: (t: string) => any = () => (_req: any, _res: any, next: any) => next();
let runWithIngressTransport: (t: string, fn: () => any) => any = (_t, fn) => fn();
try {
  ({ ingressTransportMiddleware, runWithIngressTransport } = require('../utils/auditTransportContext'));
} catch (e) {
  if ((e as { code?: string })?.code !== 'MODULE_NOT_FOUND') throw e;
}
// Loaded tolerantly so the suite RUNS on a tree without the slice (the
// red-first proof): each test then fails by its own assertion.
let cliHandoffService: any = { sweep: async () => ({}) };
let resetCliHandoffThrottles: () => void = () => undefined;
try {
  ({ cliHandoffService } = require('../services/CliHandoffService'));
  ({ resetCliHandoffThrottles } = require('../routes/cliHandoffs'));
} catch (e) {
  if ((e as { code?: string })?.code !== 'MODULE_NOT_FOUND') throw e;
}

jest.setTimeout(300_000);

let server: http.Server;
let origin: string;
interface Caller { label: string; principalId: string; handle: string; headers: Record<string, string>; sessionId?: string; credentialId?: string }
interface Answer { status: number; json: any; text: string }

async function call(headers: Record<string, string>, method: string, path: string, body?: unknown): Promise<Answer> {
  const response = await fetch(origin + path, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
// Built per run, so no credential-shaped literal sits in the tree (the publish gate's secret scan).
const PASSWORD = ['cs2', 'account', crypto.randomBytes(12).toString('hex')].join('-');
async function account(role: string, label: string, handle?: string): Promise<Caller> {
  const h = handle ?? `cs2-${label}-${tag()}`;
  const id = String((await pool.query(
    "INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id",
    [h, role])).rows[0].id);
  await accountPasswordService.set(id, PASSWORD, { handle: 'system', authMethod: 'system' });
  const minted = await loginSessionService.mint({ principalId: id });
  return { label, principalId: id, handle: h, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` }, sessionId: minted.sessionId };
}
async function connectorOf(owner: Caller, options: { flag?: boolean; transport?: 'any' | 'mcp' | 'api' } = {}): Promise<Caller> {
  const handle = `cs2-connector-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'CS-2 drill connector', $3::jsonb) RETURNING id`,
    [handle, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes: ['tasks:read'], label: `cs2-${tag()}`, transport: options.transport ?? 'any' });
  if (options.flag !== false) {
    await pool.query('UPDATE principal_credentials SET cli_handoff_requester_at = NOW() WHERE id = $1', [issued.credentialId]);
  }
  return { label: 'connector', principalId: id, handle, headers: { Authorization: `Bearer ${issued.fullKey}` }, credentialId: issued.credentialId };
}
async function grantRow(granteeId: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', $2, 'read') RETURNING id`,
    [granteeId, crypto.randomUUID()])).rows[0].id);
}
const grantExists = async (id: string): Promise<boolean> => (await pool.query('SELECT 1 FROM grants WHERE id = $1', [id])).rows.length === 1;
const handoffRow = async (id: string): Promise<any> => (await pool.query('SELECT * FROM cli_handoffs WHERE id = $1', [id])).rows[0];

function pkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

interface Started { id: string; verifier: string; answer: Answer }
async function start(requester: Caller, request: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Started> {
  const { verifier, challenge } = pkce();
  const answer = await call(requester.headers, 'POST', '/auth/cli-handoffs',
    { ...request, codeChallenge: challenge, codeChallengeMethod: 'S256', clientVersion: 'cs2-test', ...extra });
  return { id: answer.json?.id, verifier, answer };
}
const revokeRequest = (grantId: string): Record<string, unknown> => ({ act: 'grant.revoke', method: 'DELETE', route: `/grants/${grantId}`, body: {} });
function browser(who: Caller): Record<string, string> {
  return { ...who.headers, Origin: origin };
}
async function approve(who: Caller, id: string, body: Record<string, unknown> = { password: PASSWORD }): Promise<Answer> {
  return call(browser(who), 'POST', `/auth/cli-handoffs/${id}/approve`, body);
}
async function exchange(requester: Caller, id: string, code: string, verifier: string): Promise<Answer> {
  return call(requester.headers, 'POST', `/auth/cli-handoffs/${id}/exchange`, { code, codeVerifier: verifier });
}
async function status(requester: Caller, id: string, verifier: string): Promise<Answer> {
  return call({ ...requester.headers, 'X-RelayHall-Code-Verifier': verifier }, 'GET', `/auth/cli-handoffs/${id}/status`);
}
/** Start, approve with the password arm, exchange: the act session in hand. */
async function actSession(requester: Caller, approver: Caller, request: Record<string, unknown>, approveBody?: Record<string, unknown>): Promise<{ id: string; verifier: string; ex: Answer }> {
  const started = await start(requester, request);
  expect(started.answer.status).toBe(201);
  const approved = await approve(approver, started.id, approveBody);
  expect(approved.status).toBe(200);
  const ex = await exchange(requester, started.id, approved.json.code, started.verifier);
  expect(ex.status).toBe(200);
  return { id: started.id, verifier: started.verifier, ex };
}
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
const unauthenticated = async (method: string, path: string, body?: unknown): Promise<Answer> => call({}, method, path, body);

let ROOT: Caller;      // role admin: derives root
let USER: Caller;      // role user: low privilege
let OTHER: Caller;     // another Account
let REQ_ROOT: Caller;  // ROOT's enabled requester Connector
let REQ_USER: Caller;  // USER's enabled requester Connector

beforeAll(async () => {
  await pool.query("INSERT INTO principals(kind,handle,display_name,role) VALUES('human','dashboard_user','Owner','orchestrator') ON CONFLICT(handle) DO NOTHING");
  const app = express();
  app.use(express.json(jsonBodyOptions));
  // As server.ts registers it: every request audits under the REST ingress.
  app.use(ingressTransportMiddleware('api'));
  app.use('/auth', authRoutes);
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.RELAYHALL_PUBLIC_APP_URL = origin;
  ROOT = await account('admin', 'root');
  USER = await account('user', 'user');
  OTHER = await account('admin', 'other');
  REQ_ROOT = await connectorOf(ROOT);
  REQ_USER = await connectorOf(USER);
});
const clearThrottles = (): void => {
  resetCliHandoffThrottles();
  (loginThrottle as any).attempts?.clear?.();
};
beforeEach(async () => {
  clearThrottles();
  process.env.RELAYHALL_PUBLIC_APP_URL = origin;
  // Every caller of this suite shares one source address and the fixtures
  // reuse their Accounts: start each test with no pending hand-off, so the
  // per-Account cap (S_CAPACITY) is measured only where it is meant to be.
  await pool.query("UPDATE cli_handoffs SET state = 'closed', closed_at = NOW() WHERE state = 'pending'");
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ── (S) start and the requester (§4.2, §5, §7.2) ────────────────────────────
export const S_NO_REQUESTER = 'S a start without a requester credential is refused HANDOFF_REQUESTER_REQUIRED';
export const S_AGENT = 'S an Agent credential is refused HANDOFF_REQUESTER_AGENT and the refusal is audited';
export const S_NOT_ENABLED = "S a Connector credential its Account did not enable is refused HANDOFF_REQUESTER_NOT_ENABLED";
export const S_MCP_PIN = 'S a requester credential pinned to mcp is refused TRANSPORT_MISMATCH';
export const S_REGISTRY = 'S a request outside the act registry is refused HANDOFF_ACT_UNKNOWN, a not-row act included';
export const S_SHAPE = 'S reserved fields, a missing PKCE challenge and a non-loopback redirect are refused by name';
export const S_UNIFORM = 'S start reads no target: an absent and a present grant answer the same shape';
export const S_CAPACITY = 'S at most five pending hand-offs per Account (HANDOFF_CAPACITY)';
export const S_AUDIT = 'S the start row names the requester, the hand-off and transport api, and no secret';
export const S_HELD = 'S a held requester Connector is refused USAGE_HOLD at start and exchange with the gate body; unheld it starts and exchanges';

describe('(S) start and the requester', () => {
  test(S_NO_REQUESTER, async () => {
    const answer = await call({}, 'POST', '/auth/cli-handoffs', { act: 'grant.revoke' });
    expect(answer.status).toBe(401);
    expect(answer.json.code).toBe('HANDOFF_REQUESTER_REQUIRED');
  });
  test(S_AGENT, async () => {
    const task = String((await pool.query(
      "INSERT INTO tasks (title, status) VALUES ('cs2 agent task', 'in-progress') RETURNING id")).rows[0].id);
    const handle = `cs2-agent-${tag()}`;
    const agentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression, source_tag)
       VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb, $1) RETURNING id`,
      [handle, REQ_ROOT.principalId, task, JSON.stringify({ scopes: ['tasks:read'], objects: [] })])).rows[0].id);
    const issued = await principalService.issueCredential({ principalId: agentId, scopes: ['tasks:read'], expiresAt: new Date(Date.now() + 3600_000), transport: 'any' });
    await pool.query('UPDATE principal_credentials SET cli_handoff_requester_at = NOW() WHERE id = $1', [issued.credentialId])
      .catch(() => undefined);
    const agent: Caller = { label: 'agent', principalId: agentId, handle, headers: bearer(issued.fullKey) };
    const started = await start(agent, revokeRequest(crypto.randomUUID()));
    expect(started.answer.status).toBe(403);
    expect(started.answer.json.code).toBe('HANDOFF_REQUESTER_AGENT');
    const audit = await pool.query(
      "SELECT outcome, metadata FROM audit_events WHERE action = 'auth.cli_handoff.refused' AND actor_principal_id = $1", [agentId]);
    expect(audit.rows.map((r: any) => r.metadata.refusal)).toContain('HANDOFF_REQUESTER_AGENT');
  });
  test(S_NOT_ENABLED, async () => {
    const plain = await connectorOf(ROOT, { flag: false });
    const started = await start(plain, revokeRequest(crypto.randomUUID()));
    expect(started.answer.status).toBe(403);
    expect(started.answer.json.code).toBe('HANDOFF_REQUESTER_NOT_ENABLED');
    expect(started.answer.json.id).toBeUndefined();
  });
  test(S_MCP_PIN, async () => {
    const pinned = await connectorOf(ROOT, { transport: 'mcp' });
    const started = await start(pinned, revokeRequest(crypto.randomUUID()));
    expect(started.answer.status).toBe(403);
    expect(started.answer.json.code).toBe('TRANSPORT_MISMATCH');
  });
  test(S_REGISTRY, async () => {
    for (const request of [
      { act: 'warrant.create', method: 'POST', route: '/warrants', body: {} },
      { act: 'credential.reveal', method: 'POST', route: `/credentials/${crypto.randomUUID()}/reveal`, body: {} },
      { act: 'grant.revoke', method: 'POST', route: `/grants/${crypto.randomUUID()}`, body: {} },
      { act: 'grant.revoke', method: 'DELETE', route: `/tasks/${crypto.randomUUID()}`, body: {} },
      { act: 'grant.revoke', method: 'DELETE', route: '/grants/not-a-uuid', body: {} },
    ]) {
      const started = await start(REQ_ROOT, request);
      expect([started.answer.status, started.answer.json.code]).toEqual([422, 'HANDOFF_ACT_UNKNOWN']);
    }
  });
  test(S_SHAPE, async () => {
    const reserved = await start(REQ_ROOT, { act: 'knowledge.source.register', method: 'POST', route: '/knowledge-source-registrations',
      body: { bundle: { certificateSha256: 'a'.repeat(64) }, confirmedFingerprint: 'a'.repeat(64) } });
    expect([reserved.answer.status, reserved.answer.json.code]).toEqual([422, 'HANDOFF_FIELD_RESERVED']);
    const token = await start(REQ_ROOT, { ...revokeRequest(crypto.randomUUID()), body: { stepUpToken: 'rhsu_x' } });
    expect(token.answer.json.code).toBe('HANDOFF_FIELD_RESERVED');
    const noPkce = await call(REQ_ROOT.headers, 'POST', '/auth/cli-handoffs', revokeRequest(crypto.randomUUID()));
    expect([noPkce.status, noPkce.json.code]).toEqual([400, 'HANDOFF_PKCE_REQUIRED']);
    const localhost = await start(REQ_ROOT, revokeRequest(crypto.randomUUID()), { redirectUri: 'http://localhost:4000/relayhall-cli/callback' });
    expect([localhost.answer.status, localhost.answer.json.code]).toEqual([400, 'HANDOFF_REDIRECT_INVALID']);
    const form = await fetch(`${origin}/auth/cli-handoffs`, { method: 'POST', headers: { ...REQ_ROOT.headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'act=grant.revoke' });
    expect(form.status).toBe(415);
  });
  test(S_UNIFORM, async () => {
    const present = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const absent = await start(REQ_ROOT, revokeRequest(crypto.randomUUID()));
    expect([present.answer.status, absent.answer.status]).toEqual([201, 201]);
    expect(Object.keys(present.answer.json).sort()).toEqual(Object.keys(absent.answer.json).sort());
    expect(Object.keys(present.answer.json).sort()).toEqual(['expiresAt', 'id', 'pairingPhrase', 'success', 'url']);
    expect(present.answer.json.url).toBe(`${origin}/dashboard/cli-handoff/${present.id}`);
    expect(present.answer.json.pairingPhrase).toMatch(/^[a-z]{4}-[a-z]{4}-[a-z]{4}$/);
  });
  test(S_CAPACITY, async () => {
    const owner = await account('admin', 'capacity');
    const requester = await connectorOf(owner);
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) codes.push((await start(requester, revokeRequest(crypto.randomUUID()))).answer.status);
    expect(codes).toEqual([201, 201, 201, 201, 201, 429]);
  });
  test(S_AUDIT, async () => {
    const started = await start(REQ_ROOT, revokeRequest(crypto.randomUUID()));
    const row = (await pool.query("SELECT * FROM audit_events WHERE action = 'auth.cli_handoff.start' AND handoff_id = $1", [started.id])).rows[0];
    expect(row.transport).toBe('api');
    expect(row.requested_by_principal_id).toBe(REQ_ROOT.principalId);
    expect(row.credential_id).toBe(REQ_ROOT.credentialId);
    const stored = await handoffRow(started.id);
    const text = JSON.stringify(row);
    expect(text).not.toContain(started.verifier);
    expect(text).not.toContain(started.answer.json.pairingPhrase);
    expect(text).not.toContain(stored.code_challenge);
  });
});

// ── (A) the approver, the page model and the arm (§4.2, §4.5, B2) ───────────
export const A_OTHER_ACCOUNT = "A another Account's session sees the one not-found, identical to an absent hand-off";
export const A_STORED_SESSION = 'A a break-glass JWT and a bearer are refused HANDOFF_STORED_SESSION_REQUIRED';
export const A_ORIGIN = 'A approve and deny refuse a foreign Origin and fail closed without a configured origin';
export const A_CONCEALED = 'A B2: a low-privilege approver on a root-only grant and an absent grant render and refuse byte-identically';
export const A_PASSWORD = 'A the password arm: a wrong password and a dashboard password token are refused, and nothing is spent';
export const A_DEPLOYMENT_HASH = 'A the local administrator with its own password typing the deployment password is refused';
export const A_SSO = 'A the SSO arm: where SSO is offered a password is refused and an oidc step-up approves';
export const A_DENY = 'A deny closes the hand-off and the requester reads closed, as for a target not found';
export const A_PAGE = 'A the page names the act, the requester, the digest and the pairing phrase, and reads the target under her';

describe('(S) start and the requester, under a connector hold', () => {
  test(S_HELD, async () => {
    const requester = await connectorOf(ROOT);
    // Started and approved before the hold: the exchange is measured on its own.
    const before = await start(requester, revokeRequest(await grantRow(USER.principalId)));
    expect(before.answer.status).toBe(201);
    const approved = await approve(ROOT, before.id);
    expect(approved.status).toBe(200);
    const holdId = String((await pool.query(
      `INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
       VALUES ($1, $2, $2, 'account', 'cs2-held', 'held for the hand-off drill') RETURNING id`,
      [requester.principalId, ROOT.principalId])).rows[0].id);
    // The gate's own answer for the same Connector, on a route it refuses while held.
    const gate = await call(requester.headers, 'GET', '/tasks/next');
    expect([gate.status, gate.json?.code]).toEqual([423, 'USAGE_HOLD']);
    const heldStart = await start(requester, revokeRequest(await grantRow(USER.principalId)));
    expect([heldStart.answer.status, heldStart.answer.json?.code]).toEqual([423, 'USAGE_HOLD']);
    expect(heldStart.answer.json).toEqual(gate.json);
    expect(heldStart.answer.json.details.holds.map((hold: { id: string }) => hold.id)).toEqual([holdId]);
    const heldExchange = await exchange(requester, before.id, approved.json.code, before.verifier);
    expect([heldExchange.status, heldExchange.json?.code]).toEqual([423, 'USAGE_HOLD']);
    expect(heldExchange.json).toEqual(gate.json);
    expect((await handoffRow(before.id)).state).toBe('approved');
    // Status is a read and stays open while held.
    expect((await status(requester, before.id, before.verifier)).status).toBe(200);
    const refused = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'auth.cli_handoff.refused' AND actor_principal_id = $1
        AND metadata->>'refusal' = 'USAGE_HOLD' ORDER BY occurred_at`, [requester.principalId]);
    expect(refused.rows.map((row: { metadata: { door: string } }) => row.metadata.door)).toEqual(['start', 'exchange']);
    await pool.query("UPDATE connector_holds SET closed_at = NOW(), closed_how = 'released' WHERE id = $1", [holdId]);
    const unheldExchange = await exchange(requester, before.id, approved.json.code, before.verifier);
    expect(unheldExchange.status).toBe(200);
    expect(unheldExchange.json.actToken).toMatch(/^rhca_/);
    expect((await start(requester, revokeRequest(await grantRow(USER.principalId)))).answer.status).toBe(201);
  });
});

describe('(A) the approver', () => {
  test(A_OTHER_ACCOUNT, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const foreign = await call(OTHER.headers, 'GET', `/auth/cli-handoffs/${started.id}`);
    const absent = await call(OTHER.headers, 'GET', `/auth/cli-handoffs/${crypto.randomUUID()}`);
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(absent.text);
    clearThrottles();
    const approved = await approve(OTHER, started.id);
    expect(approved.status).toBe(404);
    expect((await handoffRow(started.id)).state).toBe('pending');
  });
  test(A_STORED_SESSION, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const token = jwt.sign({ v: 2, sub: ROOT.principalId, handle: ROOT.handle, kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const viaJwt = await call({ Authorization: `Bearer ${token}`, Origin: origin }, 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: PASSWORD });
    expect([viaJwt.status, viaJwt.json.code]).toEqual([403, 'HANDOFF_STORED_SESSION_REQUIRED']);
    const page = await call({ Authorization: `Bearer ${token}` }, 'GET', `/auth/cli-handoffs/${started.id}`);
    expect([page.status, page.json.code]).toEqual([403, 'HANDOFF_STORED_SESSION_REQUIRED']);
    const mixed = await call({ ...REQ_ROOT.headers, ...ROOT.headers, Origin: origin }, 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: PASSWORD });
    expect([mixed.status, mixed.json.code]).toEqual([403, 'HANDOFF_STORED_SESSION_REQUIRED']);
    expect((await handoffRow(started.id)).state).toBe('pending');
  });
  test(A_ORIGIN, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const foreign = await call({ ...ROOT.headers, Origin: 'http://127.0.0.1:1' }, 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: PASSWORD });
    expect([foreign.status, foreign.json.code]).toEqual([403, 'HANDOFF_ORIGIN_MISMATCH']);
    const none = await call(ROOT.headers, 'POST', `/auth/cli-handoffs/${started.id}/deny`, {});
    expect([none.status, none.json.code]).toEqual([403, 'HANDOFF_ORIGIN_MISMATCH']);
    delete process.env.RELAYHALL_PUBLIC_APP_URL;
    const unconfigured = await approve(ROOT, started.id);
    expect([unconfigured.status, unconfigured.json.code]).toEqual([503, 'HANDOFF_ORIGIN_UNCONFIGURED']);
    process.env.RELAYHALL_PUBLIC_APP_URL = origin;
    expect((await handoffRow(started.id)).state).toBe('pending');
  });
  test(A_CONCEALED, async () => {
    const rootOnly = await grantRow(ROOT.principalId);
    const onGrant = await start(REQ_USER, revokeRequest(rootOnly));
    const onAbsent = await start(REQ_USER, revokeRequest(crypto.randomUUID()));
    const rootOnAbsent = await start(REQ_ROOT, revokeRequest(crypto.randomUUID()));
    const pageGrant = await call(USER.headers, 'GET', `/auth/cli-handoffs/${onGrant.id}`);
    const pageAbsent = await call(USER.headers, 'GET', `/auth/cli-handoffs/${onAbsent.id}`);
    const pageRootAbsent = await call(ROOT.headers, 'GET', `/auth/cli-handoffs/${rootOnAbsent.id}`);
    expect([pageGrant.status, pageAbsent.status, pageRootAbsent.status]).toEqual([200, 200, 200]);
    expect(JSON.stringify(pageGrant.json.target)).toBe('{"status":"not_found"}');
    expect(JSON.stringify(pageAbsent.json.target)).toBe(JSON.stringify(pageGrant.json.target));
    expect(JSON.stringify(pageRootAbsent.json.target)).toBe(JSON.stringify(pageGrant.json.target));
    const approveGrant = await approve(USER, onGrant.id);
    const approveAbsent = await approve(USER, onAbsent.id);
    expect(approveGrant.status).toBe(404);
    expect(approveGrant.text).toBe(approveAbsent.text);
    expect(approveGrant.json.code).toBe('HANDOFF_TARGET_NOT_FOUND');
    expect(await grantExists(rootOnly)).toBe(true);
    expect((await status(REQ_USER, onGrant.id, onGrant.verifier)).json).toEqual({ success: true, state: 'closed' });
    expect((await status(REQ_USER, onAbsent.id, onAbsent.verifier)).json).toEqual({ success: true, state: 'closed' });
    expect(await pool.query('SELECT 1 FROM step_up_tokens WHERE handoff_id = $1', [onGrant.id]).then((r: any) => r.rows.length)).toBe(0);
  });
  test(A_PASSWORD, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const wrong = await approve(ROOT, started.id, { password: 'not-the-password' });
    expect([wrong.status, wrong.json.code]).toEqual([403, 'HANDOFF_PASSWORD_INVALID']);
    const row = await handoffRow(started.id);
    const dashboardToken = (await stepUpService.mint(ROOT.principalId, row.action, row.target_id, 'password')).token;
    clearThrottles();
    const token = await approve(ROOT, started.id, { stepUpToken: dashboardToken });
    expect([token.status, token.json.code]).toEqual([403, 'HANDOFF_STEP_UP_ARM']);
    const both = await approve(ROOT, started.id, { stepUpToken: dashboardToken, password: PASSWORD });
    expect([both.status, both.json.code]).toEqual([403, 'HANDOFF_STEP_UP_ARM']);
    expect((await handoffRow(started.id)).state).toBe('pending');
    expect((await pool.query('SELECT consumed_at FROM step_up_tokens WHERE principal_id = $1 AND target_id = $2', [ROOT.principalId, row.target_id])).rows[0].consumed_at).toBeNull();
    const right = await approve(ROOT, started.id);
    expect(right.status).toBe(200);
    expect(right.json.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
  });
  test(A_DEPLOYMENT_HASH, async () => {
    const admin = await account('admin', 'localadmin', process.env.RELAYHALL_LOCAL_ADMIN_HANDLE);
    const requester = await connectorOf(admin);
    const started = await start(requester, revokeRequest(await grantRow(USER.principalId)));
    const refused = await approve(admin, started.id, { password: DEPLOYMENT_PASSWORD });
    expect([refused.status, refused.json.code]).toEqual([403, 'HANDOFF_PASSWORD_INVALID']);
    expect((await handoffRow(started.id)).state).toBe('pending');
    clearThrottles();
    expect((await approve(admin, started.id, { password: PASSWORD })).status).toBe(200);
  });
  test(A_SSO, async () => {
    const original = stepUpMethodsModule.stepUpMethodsFor;
    jest.spyOn(stepUpMethodsModule, 'stepUpMethodsFor').mockImplementation(async (input: any) =>
      (input.principalId === ROOT.principalId ? { methods: ['password', 'sso'], hasPassword: true, sso: true } : original(input)));
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const row = await handoffRow(started.id);
    const withPassword = await approve(ROOT, started.id, { password: PASSWORD });
    expect([withPassword.status, withPassword.json.code]).toEqual([403, 'HANDOFF_STEP_UP_ARM']);
    const passwordToken = (await stepUpService.mint(ROOT.principalId, row.action, row.target_id, 'password')).token;
    const viaPasswordToken = await approve(ROOT, started.id, { stepUpToken: passwordToken });
    expect([viaPasswordToken.status, viaPasswordToken.json.code]).toEqual([403, 'HANDOFF_STEP_UP_ARM']);
    const oidc = (await stepUpService.mint(ROOT.principalId, row.action, row.target_id, 'oidc')).token;
    const approved = await approve(ROOT, started.id, { stepUpToken: oidc });
    expect(approved.status).toBe(200);
    const evidence = (await pool.query('SELECT method, consumed_at FROM step_up_tokens WHERE handoff_id = $1', [started.id])).rows;
    expect(evidence.map((r: any) => r.method)).toEqual(['oidc']);
    const ex = await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier);
    expect(ex.status).toBe(200);
    expect((await pool.query('SELECT method FROM step_up_tokens WHERE handoff_id = $1 AND consumed_at IS NULL', [started.id])).rows[0].method).toBe('oidc');
  });
  test(A_DENY, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const denied = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${started.id}/deny`, {});
    expect(denied.json).toEqual({ success: true, state: 'closed' });
    expect((await status(REQ_ROOT, started.id, started.verifier)).json).toEqual({ success: true, state: 'closed' });
    expect((await approve(ROOT, started.id)).json.code).toBe('HANDOFF_NOT_PENDING');
    const audit = await pool.query("SELECT * FROM audit_events WHERE action = 'auth.cli_handoff.deny' AND handoff_id = $1", [started.id]);
    expect(audit.rows[0].actor_principal_id).toBe(ROOT.principalId);
    expect(audit.rows[0].requested_by_principal_id).toBe(REQ_ROOT.principalId);
  });
  test(A_PAGE, async () => {
    const grant = await grantRow(USER.principalId);
    const started = await start(REQ_ROOT, revokeRequest(grant), { clientLabel: 'my laptop' });
    const page = await call(ROOT.headers, 'GET', `/auth/cli-handoffs/${started.id}`);
    expect(page.status).toBe(200);
    const h = page.json.handoff;
    expect([h.act, h.method, h.route, h.state]).toEqual(['grant.revoke', 'DELETE', `/grants/${grant}`, 'pending']);
    expect(h.pairingPhrase).toBe(started.answer.json.pairingPhrase);
    expect(h.bodyDigest).toBe((await handoffRow(started.id)).body_sha256.slice(0, 16));
    expect(h.requestedBy.principalId).toBe(REQ_ROOT.principalId);
    expect(h.requestedBy.credentialId).toBe(REQ_ROOT.credentialId);
    expect(h.requestedBy.clientLabelAsDescribed).toBe('my laptop');
    expect(h.stepUp).toEqual({ action: 'grant.revoke', targetId: grant });
    expect(page.json.target.status).toBe('found');
    expect(page.json.target.view.results[0].id).toBe(grant);
  });
});

// ── (E) the exchange (§4.3, §4.4 item 6, N9) ────────────────────────────────
export const E_PKCE = 'E a wrong verifier or code is refused, never kills the hand-off, and the right pair still exchanges';
export const E_REQUESTER = 'E another credential cannot exchange (HANDOFF_REQUESTER_MISMATCH)';
export const E_ONCE = 'E a code exchanges once';
export const E_ORACLE = "E another Account's requester learns nothing from an id: a real approved hand-off and a random id answer alike";
export const E_THROTTLE = 'E exchange failures are throttled per source';

describe('(E) the exchange', () => {
  test(E_PKCE, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const approved = await approve(ROOT, started.id);
    const badVerifier = await exchange(REQ_ROOT, started.id, approved.json.code, pkce().verifier);
    expect([badVerifier.status, badVerifier.json.code]).toEqual([400, 'HANDOFF_EXCHANGE_REFUSED']);
    const badCode = await exchange(REQ_ROOT, started.id, 'ZZZZZZZZ', started.verifier);
    expect(badCode.json.code).toBe('HANDOFF_EXCHANGE_REFUSED');
    expect((await handoffRow(started.id)).state).toBe('approved');
    const good = await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier);
    expect(good.status).toBe(200);
    expect(good.json.actToken).toMatch(/^rhca_[A-Za-z0-9_-]{43}$/);
    expect(good.json.stepUpToken).toMatch(/^rhsu_/);
    expect(good.json.finalBody).toEqual({});
  });
  test(E_REQUESTER, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const approved = await approve(ROOT, started.id);
    const sibling = await connectorOf(ROOT);
    const other = await exchange(sibling, started.id, approved.json.code, started.verifier);
    expect([other.status, other.json.code]).toEqual([403, 'HANDOFF_REQUESTER_MISMATCH']);
    expect((await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier)).status).toBe(200);
  });
  test(E_ORACLE, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    expect((await approve(ROOT, started.id)).status).toBe(200);
    const real = await exchange(REQ_USER, started.id, 'ZZZZZZZZ', pkce().verifier);
    const random = await exchange(REQ_USER, crypto.randomUUID(), 'ZZZZZZZZ', pkce().verifier);
    expect([real.status, real.json.code]).toEqual([400, 'HANDOFF_EXCHANGE_REFUSED']);
    expect(real.text).toBe(random.text);
    expect((await handoffRow(started.id)).state).toBe('approved');
  });
  test(E_ONCE, async () => {
    const started = await start(REQ_ROOT, revokeRequest(await grantRow(USER.principalId)));
    const approved = await approve(ROOT, started.id);
    expect((await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier)).status).toBe(200);
    expect((await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier)).json.code).toBe('HANDOFF_EXCHANGE_REFUSED');
  });
  test(E_THROTTLE, async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i += 1) codes.push((await exchange(REQ_ROOT, crypto.randomUUID(), 'ZZZZZZZZ', pkce().verifier)).status);
    expect(codes.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(codes[6]).toBe(429);
  });
});

// ── (X) the act session (§4.3, §4.4, §7.3, §8) ──────────────────────────────
export const X_ROUND_TRIP = 'X a grant revoke round trip: the act runs as her once and its audit row names transport cli, the hand-off and the requester';
export const X_REPLAY = 'X a used act session is refused exactly like an unauthenticated call';
export const X_OUTSIDE = 'X outside anchor: an act session on any other route is byte-identical to an unauthenticated call';
export const X_BODY = 'X a body other than the approved one is refused HANDOFF_BODY_MISMATCH and spends nothing';
export const X_SESSION = 'X an approver session revoked between approve and act refuses the act session';
export const X_APPROVER_DISABLED = 'X an approver disabled between exchange and act refuses the act session like an unauthenticated call';
export const X_STEP_UP_BINDING = "X the hand-off step-up is spendable only inside its own act session, and an act session spends no other";
export const X_FINAL_BODY = 'X B4: the browser amendment is in finalBody and only finalBody passes the hash';
export const X_BULK = 'X bulk revoke: the page runs the dry run under her and the act binds the id set';
export const X_VIA = 'X via: an act session derives the requester kind, never session; the classification admits it as a login kind';

describe('(X) the act session', () => {
  test(X_ROUND_TRIP, async () => {
    const grant = await grantRow(USER.principalId);
    const { id, verifier, ex } = await actSession(REQ_ROOT, ROOT, revokeRequest(grant));
    const acted = await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect(acted.status).toBe(200);
    expect(await grantExists(grant)).toBe(false);
    const row = await handoffRow(id);
    expect(row.state).toBe('used');
    expect(row.outcome_status).toBe(200);
    const act = (await pool.query('SELECT * FROM audit_events WHERE id = $1', [row.outcome_audit_id])).rows[0];
    expect([act.action, act.auth_method, act.transport, act.handoff_id, act.requested_by_principal_id, act.actor_principal_id])
      .toEqual(['grant.revoke', 'cli_session', 'cli', id, REQ_ROOT.principalId, ROOT.principalId]);
    expect(JSON.stringify(act)).not.toContain(ex.json.actToken);
    expect(JSON.stringify(act)).not.toContain(ex.json.stepUpToken);
    expect((await status(REQ_ROOT, id, verifier)).json).toEqual({ success: true, state: 'used', outcomeStatus: 200 });
  });
  test(X_REPLAY, async () => {
    const grant = await grantRow(USER.principalId);
    const { ex } = await actSession(REQ_ROOT, ROOT, revokeRequest(grant));
    expect((await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken })).status).toBe(200);
    const again = await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    const none = await unauthenticated('DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect(again.status).toBe(401);
    expect(again.text).toBe(none.text);
  });
  test(X_OUTSIDE, async () => {
    const grant = await grantRow(USER.principalId);
    const other = await grantRow(USER.principalId);
    const { id, ex } = await actSession(REQ_ROOT, ROOT, revokeRequest(grant));
    const probes: Array<[string, string, unknown]> = [
      ['DELETE', `/grants/${other}`, { stepUpToken: ex.json.stepUpToken }],
      ['GET', '/grants', undefined],
      ['GET', '/tasks', undefined],
      ['PATCH', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken }],
      ['DELETE', `/grants/${grant}?force=1`, { stepUpToken: ex.json.stepUpToken }],
      ['DELETE', `/grants/${grant}/x`, { stepUpToken: ex.json.stepUpToken }],
      ['DELETE', `/grants/%2e%2e/${grant}`, { stepUpToken: ex.json.stepUpToken }],
    ];
    for (const [method, path, body] of probes) {
      const withSession = await call(bearer(ex.json.actToken), method, path, body);
      const without = await unauthenticated(method, path, body);
      expect([method, path, withSession.status, withSession.text]).toEqual([method, path, without.status, without.text]);
    }
    for (const path of ['/auth/step-up', '/auth/cli-handoffs']) {
      const withSession = await call(bearer(ex.json.actToken), 'POST', path, { action: 'grant.revoke', targetId: grant, password: PASSWORD });
      expect(withSession.status).toBe(401);
    }
    expect((await handoffRow(id)).state).toBe('exchanged');
    expect(await grantExists(other)).toBe(true);
    expect((await call(bearer(ex.json.actToken), 'DELETE', `/GRANTS/${grant.toUpperCase()}/`, { stepUpToken: ex.json.stepUpToken })).status).toBe(200);
    // A doubled slash after the mount: Express routes '/grants//<id>' to the
    // bound handler with the same id (the server's own normalized path, N7),
    // so it IS the approved request and runs once; it reaches nothing else.
    const third = await grantRow(USER.principalId);
    const s3 = await actSession(REQ_ROOT, ROOT, revokeRequest(third));
    expect((await call(bearer(s3.ex.json.actToken), 'DELETE', `/grants//${third}`, { stepUpToken: s3.ex.json.stepUpToken })).status).toBe(200);
    expect([await grantExists(third), (await handoffRow(s3.id)).state]).toEqual([false, 'used']);
  });
  test(X_BODY, async () => {
    const ids = [await grantRow(USER.principalId), await grantRow(USER.principalId)];
    const { id, ex } = await actSession(REQ_ROOT, ROOT, { act: 'grant.bulk_revoke', method: 'POST', route: '/grants/bulk-revoke', body: { ids, dryRun: false } });
    const altered = await call(bearer(ex.json.actToken), 'POST', '/grants/bulk-revoke', { ids: [ids[0]], dryRun: false, stepUpToken: ex.json.stepUpToken });
    expect([altered.status, altered.json.code]).toEqual([403, 'HANDOFF_BODY_MISMATCH']);
    expect((await handoffRow(id)).state).toBe('exchanged');
    const exact = await call(bearer(ex.json.actToken), 'POST', '/grants/bulk-revoke', { ...ex.json.finalBody, stepUpToken: ex.json.stepUpToken });
    expect(exact.status).not.toBe(401);
    expect((await handoffRow(id)).state).toBe('used');
  });
  test(X_SESSION, async () => {
    const grant = await grantRow(USER.principalId);
    const approver = await account('admin', 'revoked');
    const requester = await connectorOf(approver);
    const { ex } = await actSession(requester, approver, revokeRequest(grant));
    await loginSessionService.revoke(approver.sessionId, 'logout');
    const acted = await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect(acted.status).toBe(401);
    expect(await grantExists(grant)).toBe(true);
  });
  test(X_APPROVER_DISABLED, async () => {
    const grant = await grantRow(USER.principalId);
    const approver = await account('admin', 'disabled');
    const requester = await connectorOf(approver);
    const { ex } = await actSession(requester, approver, revokeRequest(grant));
    await principalService.updatePrincipal(approver.principalId, { status: 'disabled' });
    const acted = await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    const none = await unauthenticated('DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect(acted.status).toBe(401);
    expect(acted.text).toBe(none.text);
    expect(await grantExists(grant)).toBe(true);
  });
  test(X_STEP_UP_BINDING, async () => {
    const grant = await grantRow(USER.principalId);
    const { ex } = await actSession(REQ_ROOT, ROOT, revokeRequest(grant));
    // Her own cookie session cannot spend the hand-off's step-up.
    const viaCookie = await call(ROOT.headers, 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect([viaCookie.status, viaCookie.json.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    expect(await grantExists(grant)).toBe(true);
    // The act session cannot spend an ordinary step-up of hers.
    const second = await grantRow(USER.principalId);
    const s2 = await actSession(REQ_ROOT, ROOT, revokeRequest(second));
    const ordinary = (await stepUpService.mint(ROOT.principalId, 'grant.revoke', second, 'password')).token;
    const viaAct = await call(bearer(s2.ex.json.actToken), 'DELETE', `/grants/${second}`, { stepUpToken: ordinary });
    expect([viaAct.status, viaAct.json.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    expect(await grantExists(second)).toBe(true);
  });
  test(X_FINAL_BODY, async () => {
    const fingerprint = crypto.randomBytes(32).toString('hex');
    const request = { act: 'knowledge.source.register', method: 'POST', route: '/knowledge-source-registrations',
      body: { bundle: { certificateSha256: fingerprint, endpoint: 'https://source.example.invalid' } } };
    const started = await start(REQ_ROOT, request);
    expect(started.answer.status).toBe(201);
    const missing = await approve(ROOT, started.id);
    expect(missing.json.code).toBe('HANDOFF_CONFIRMATION_REQUIRED');
    const approved = await approve(ROOT, started.id, { password: PASSWORD, confirmation: 'typed', confirmedFingerprint: fingerprint });
    expect(approved.status).toBe(200);
    const ex = await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier);
    expect(ex.json.finalBody).toEqual({ ...request.body, confirmation: 'typed', confirmedFingerprint: fingerprint });
    const original = await call(bearer(ex.json.actToken), 'POST', '/knowledge-source-registrations', { ...request.body, stepUpToken: ex.json.stepUpToken });
    expect(original.json?.code).toBe('HANDOFF_BODY_MISMATCH');
    const final = await call(bearer(ex.json.actToken), 'POST', '/knowledge-source-registrations', { ...ex.json.finalBody, stepUpToken: ex.json.stepUpToken });
    expect(final.status).not.toBe(401);
    expect(final.json?.code).not.toBe('HANDOFF_BODY_MISMATCH');
    expect((await handoffRow(started.id)).state).toBe('used');
  });
  test(X_BULK, async () => {
    const ids = [await grantRow(USER.principalId), await grantRow(USER.principalId)];
    const expectedTargetId = bulkRevokeIdSetHash(ids);
    const started = await start(REQ_ROOT, { act: 'grant.bulk_revoke', method: 'POST', route: '/grants/bulk-revoke', body: { ids, dryRun: false } });
    const page = await call(ROOT.headers, 'GET', `/auth/cli-handoffs/${started.id}`);
    expect(page.json.target.view.idSetHash).toBe(expectedTargetId);
    expect(page.json.handoff.stepUp).toEqual({ action: 'grant.bulk_revoke', targetId: expectedTargetId });
    const dry = await start(REQ_ROOT, { act: 'grant.bulk_revoke', method: 'POST', route: '/grants/bulk-revoke', body: { ids, dryRun: true } });
    expect(dry.answer.json.code).toBe('HANDOFF_BODY_INVALID');

    // Step-up bound to a different idSetHash (e.g. a subset) is refused on approve and remains unconsumed.
    const wrongHash = bulkRevokeIdSetHash([ids[0]]);
    expect(wrongHash).not.toBe(expectedTargetId);
    const originalMethods = stepUpMethodsModule.stepUpMethodsFor;
    const ssoSpy = jest.spyOn(stepUpMethodsModule, 'stepUpMethodsFor').mockImplementation(async (input: any) =>
      (input.principalId === ROOT.principalId ? { methods: ['password', 'sso'], hasPassword: true, sso: true } : originalMethods(input)));
    const wrongStepUp = await stepUpService.mint(ROOT.principalId, 'grant.bulk_revoke', wrongHash, 'oidc');
    try {
      const refusedApprove = await approve(ROOT, started.id, { stepUpToken: wrongStepUp.token });
      expect([refusedApprove.status, refusedApprove.json?.code]).toEqual([403, 'STEP_UP_REQUIRED']);
      expect(refusedApprove.json?.stepUp).toEqual(expect.objectContaining({ action: 'grant.bulk_revoke', targetId: expectedTargetId }));
    } finally {
      ssoSpy.mockRestore();
    }
    const stillUnused = await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [wrongStepUp.tokenId]);
    expect(stillUnused.rows[0].consumed_at).toBeNull();

    // Approving with matching password arm -> exchanging -> mismatched ids on bulk-revoke fails idSetHash check.
    const approved = await approve(ROOT, started.id, { password: PASSWORD });
    expect(approved.status).toBe(200);
    const ex = await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier);
    expect(ex.status).toBe(200);
    const mismatchBulk = await call(ROOT.headers, 'POST', '/grants/bulk-revoke',
      { ids: [ids[0]], dryRun: false, stepUpToken: ex.json.stepUpToken });
    expect([mismatchBulk.status, mismatchBulk.json?.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    expect(mismatchBulk.json?.stepUp).toEqual(expect.objectContaining({ action: 'grant.bulk_revoke', targetId: wrongHash }));

    // Performing the exchanged hand-off with the exact id set succeeds and marks the hand-off used.
    const performed = await call(bearer(ex.json.actToken), 'POST', '/grants/bulk-revoke',
      { ...ex.json.finalBody, stepUpToken: ex.json.stepUpToken });
    expect(performed.status).toBe(200);
    expect(performed.json?.idSetHash).toBe(expectedTargetId);
    expect(performed.json?.rolledBack).toBe(false);
    expect(performed.json?.skipped?.effective).toBe(2);
    expect((performed.json?.results ?? []).map((r: any) => r.id).sort()).toEqual([...ids].sort());
    expect((await handoffRow(started.id)).state).toBe('used');
    expect(await grantExists(ids[0])).toBe(true);
    expect(await grantExists(ids[1])).toBe(true);
  });
  test(X_VIA, async () => {
    const { actingVia } = require('../utils/actingVia');
    const { isLoginSessionKind, isStoredLoginSessionKind, isBearerCredentialKind } = require('../utils/administratorSession');
    expect(actingVia({ authMethod: 'cli_session', requesterKind: 'service' })).toBe('connector');
    expect(actingVia({ authMethod: 'cli_session' })).not.toBe('session');
    expect(actingVia({ authMethod: 'session' })).toBe('session');
    expect([isLoginSessionKind('cli_session'), isStoredLoginSessionKind('cli_session'), isBearerCredentialKind('cli_session')]).toEqual([true, true, false]);
  });
});

// ── (T) the audit transport (§8) ────────────────────────────────────────────
export const T_TRANSPORT = 'T audit transport: a REST row reads api, an MCP-ingress row reads mcp, a system or out-of-request row stays NULL';

describe('(T) the audit transport', () => {
  test(T_TRANSPORT, async () => {
    const connector = await connectorOf(ROOT, { flag: false });
    // The same refused read (a bearer on the session-only approvals surface,
    // audited as denied) once through each ingress.
    expect((await call(connector.headers, 'GET', '/approvals')).json?.code).toBe('SESSION_ONLY');
    const viaMcp = await dispatchInProcess({ method: 'GET', path: '/approvals', authorization: connector.headers.Authorization });
    expect((viaMcp.body as any)?.code).toBe('SESSION_ONLY');
    const rows = (await pool.query(
      `SELECT transport FROM audit_events WHERE action = 'approval.refused' AND credential_id = $1 ORDER BY occurred_at, id`, [connector.credentialId])).rows;
    expect(rows.map((r: any) => r.transport)).toEqual(['api', 'mcp']);
    const system = await runWithIngressTransport('api', () => auditService.record({
      action: 'auth.cli_handoff.refused', outcome: 'denied', actor: { handle: 'system', authMethod: 'system' }, resourceType: 'cli_handoff', metadata: {} }));
    const outside = await auditService.record({
      action: 'auth.cli_handoff.refused', outcome: 'denied', actor: { handle: 'cs2-probe', authMethod: 'unknown' }, resourceType: 'cli_handoff', metadata: {} });
    const stored = (await pool.query('SELECT id, transport FROM audit_events WHERE id = ANY($1::uuid[])', [[system.id, outside.id]])).rows;
    expect(stored.map((r: any) => r.transport)).toEqual([null, null]);
  });
});

// ── (R) the read hand-off (C2b, R3) ─────────────────────────────────────────
export const R_READ = 'R the approvals read hand-off reads GET /approvals and /approvals/:id for five minutes, nothing else, with no step-up';

describe('(R) the read hand-off', () => {
  test(R_READ, async () => {
    const started = await start(REQ_ROOT, { act: 'approvals.read' });
    expect(started.answer.status).toBe(201);
    const withStepUp = await approve(ROOT, started.id, { password: PASSWORD });
    expect(withStepUp.json.code).toBe('HANDOFF_FIELD_UNKNOWN');
    const approved = await approve(ROOT, started.id, {});
    expect(approved.status).toBe(200);
    const ex = await exchange(REQ_ROOT, started.id, approved.json.code, started.verifier);
    expect(ex.json.stepUpToken).toBeNull();
    for (let i = 0; i < 2; i += 1) expect((await call(bearer(ex.json.actToken), 'GET', '/approvals')).status).toBe(200);
    expect((await call(bearer(ex.json.actToken), 'GET', `/approvals/${crypto.randomUUID()}`)).status).toBe(404);
    const preview = await call(bearer(ex.json.actToken), 'GET', '/approvals/requests/preview');
    expect(preview.text).toBe((await unauthenticated('GET', '/approvals/requests/preview')).text);
    const post = await call(bearer(ex.json.actToken), 'POST', `/approvals/${crypto.randomUUID()}/deny`, {});
    expect(post.status).toBe(401);
    const row = await handoffRow(started.id);
    expect(row.state).toBe('exchanged');
    expect(new Date(row.act_expires_at).getTime() - new Date(row.exchanged_at).getTime()).toBe(5 * 60_000);
  });
});

// ── (F) the requester flag (C15) ────────────────────────────────────────────
export const F_FLAG = "F the owning Account sets the requester flag on its own Connector with a step-up; bearers and other Accounts cannot";

describe('(F) the requester flag', () => {
  test(F_FLAG, async () => {
    const connector = await connectorOf(USER, { flag: false });
    const path = `/credentials/${connector.credentialId}/cli-handoff-requester`;
    const asBearer = await call(connector.headers, 'POST', path, { enabled: true });
    expect([asBearer.status, asBearer.json.code]).toEqual([403, 'SESSION_ONLY']);
    const asOther = await call(OTHER.headers, 'POST', path, { enabled: true, stepUpToken: 'rhsu_x' });
    expect([asOther.status, asOther.json.code]).toEqual([404, 'CREDENTIAL_NOT_FOUND']);
    const noStepUp = await call(USER.headers, 'POST', path, { enabled: true });
    expect([noStepUp.status, noStepUp.json.code]).toEqual([403, 'STEP_UP_REQUIRED']);
    const token = (await stepUpService.mint(USER.principalId, 'credential.cli_handoff_requester', connector.credentialId, 'password')).token;
    const set = await call(USER.headers, 'POST', path, { enabled: true, stepUpToken: token });
    expect(set.status).toBe(200);
    expect(set.json.cliHandoffRequesterAt).toBeTruthy();
    expect((await start(connector, revokeRequest(crypto.randomUUID()))).answer.status).toBe(201);
    const audit = await pool.query("SELECT * FROM audit_events WHERE action = 'credential.cli_handoff_requester.set' AND resource_id = $1", [connector.credentialId]);
    expect(audit.rows[0].actor_principal_id).toBe(USER.principalId);
  });
});

// ── (W) the sweeper (§7.1) ──────────────────────────────────────────────────
export const W_SWEEP = "W the sweeper closes expired hand-offs and deletes a hand-off's step-up rows before the hand-off, never a live one";

describe('(W) the sweeper', () => {
  test(W_SWEEP, async () => {
    const grant = await grantRow(USER.principalId);
    const done = await actSession(REQ_ROOT, ROOT, revokeRequest(grant));
    const live = await actSession(REQ_ROOT, ROOT, revokeRequest(await grantRow(USER.principalId)));
    const pending = await start(REQ_ROOT, revokeRequest(crypto.randomUUID()));
    await pool.query("UPDATE cli_handoffs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [pending.id]);
    // Both exchanged hand-offs are made old; only `done` has no live step-up left.
    await pool.query("UPDATE step_up_tokens SET consumed_at = NOW() WHERE handoff_id = $1", [done.id]);
    await pool.query(
      `UPDATE cli_handoffs SET state = 'closed', closed_at = NOW() - INTERVAL '25 hours' WHERE id = ANY($1::uuid[])`, [[done.id, live.id]]);
    await pool.query("UPDATE step_up_tokens SET expires_at = NOW() + INTERVAL '1 hour' WHERE handoff_id = $1 AND consumed_at IS NULL", [live.id]);
    const swept = await cliHandoffService.sweep();
    expect(swept.deleted).toBeGreaterThanOrEqual(1);
    expect(await handoffRow(done.id)).toBeUndefined();
    expect((await pool.query('SELECT 1 FROM step_up_tokens WHERE handoff_id = $1', [done.id])).rows.length).toBe(0);
    expect(await handoffRow(live.id)).toBeDefined();
    expect((await pool.query('SELECT 1 FROM step_up_tokens WHERE handoff_id = $1 AND consumed_at IS NULL', [live.id])).rows.length).toBe(1);
    expect((await handoffRow(pending.id)).state).toBe('closed');
  });
});

// ── (M) MCP carries none of it (§10) ────────────────────────────────────────
export const M_NONE = 'M an act session is refused at the MCP endpoint and no MCP tool names a hand-off';

describe('(M) MCP', () => {
  test(M_NONE, async () => {
    const grant = await grantRow(USER.principalId);
    const { ex } = await actSession(REQ_ROOT, ROOT, revokeRequest(grant));
    const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${ex.json.actToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(401);
    const { MCP_TOOLS } = require('../mcp/registry');
    const names: string[] = (MCP_TOOLS ?? []).map((tool: any) => String(tool.name));
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /handoff|hand_off|cli_session/.test(name))).toEqual([]);
    expect(await grantExists(grant)).toBe(true);
  });
});

// ── (K) knowledge-source approvals (the E597 amendment §4.4.3, KA-2) ────────
export const K_RESERVED = 'K a CLI may not send fingerprintConfirmation at start: approval.approve refuses it HANDOFF_FIELD_RESERVED';
export const K_UNRENDERABLE = 'K a knowledge-source change is not renderable on the page: its approve hand-off closes HANDOFF_KIND_NOT_RENDERABLE and decides nothing';

/** A pending knowledge.source_register change filed by `requester` (a Connector of `account`), inserted as the filing door writes it. */
async function pendingKnowledgeChange(requester: Caller, account: Caller): Promise<string> {
  const fingerprint = crypto.randomBytes(32).toString('hex');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await client.query(
      `INSERT INTO approvals (kind, requester_principal_id, requesting_credential_id, requested_scopes, requested_rules, reason,
                              pending_expires_at, target_type, target_id, change_spec)
       VALUES ('change', $1, $2, '[]'::jsonb, '[]'::jsonb, $3, NOW() + INTERVAL '7 days', 'knowledge.source_register', $5, $4::jsonb)
       RETURNING id`,
      [requester.principalId, requester.credentialId, 'The hand-off drill needs a pending knowledge-source request.',
        JSON.stringify({ type: 'knowledge.source_register', before: { registered: false },
          requested: { bundle: { certificateSha256: fingerprint }, allowedNetworks: [], slug: `cs2-${tag()}` },
          facts: { certificateSha256: fingerprint } }), fingerprint]);
    const id = String(row.rows[0].id);
    await client.query(
      `INSERT INTO approval_change_objects (approval_id, ordinal, target_type, object_id, owner_ids, requester_account_id)
       VALUES ($1, 0, 'knowledge.source_register', $2, '{}'::uuid[], $3)`, [id, fingerprint, account.principalId]);
    await client.query(
      `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
       VALUES ($1, 'approval.requested', $2, 'cs2-drill', '{}'::jsonb)`, [id, requester.principalId]);
    await client.query('COMMIT');
    return id;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

describe('(K) knowledge-source approvals', () => {
  test(K_RESERVED, async () => {
    const id = crypto.randomUUID();
    const started = await start(REQ_ROOT, { act: 'approval.approve', method: 'POST', route: `/approvals/${id}/approve`,
      body: { fingerprintConfirmation: { mode: 'typed', value: 'a'.repeat(64) } } });
    expect([started.answer.status, started.answer.json.code, started.answer.json.fields]).toEqual([422, 'HANDOFF_FIELD_RESERVED', ['fingerprintConfirmation']]);
    // The same start without it is an ordinary approve hand-off.
    const plain = await start(REQ_ROOT, { act: 'approval.approve', method: 'POST', route: `/approvals/${id}/approve`, body: {} });
    expect(plain.answer.status).toBe(201);
  });
  test(K_UNRENDERABLE, async () => {
    const approvalId = await pendingKnowledgeChange(REQ_ROOT, ROOT);
    const started = await start(REQ_ROOT, { act: 'approval.approve', method: 'POST', route: `/approvals/${approvalId}/approve`, body: {} });
    expect(started.answer.status).toBe(201);
    const approved = await approve(ROOT, started.id);
    expect([approved.status, approved.json.code]).toEqual([422, 'HANDOFF_KIND_NOT_RENDERABLE']);
    expect((await handoffRow(started.id)).state).toBe('closed');
    const after = (await pool.query('SELECT status FROM approvals WHERE id = $1', [approvalId])).rows[0];
    expect(after.status).toBe('pending');
  });
});

// ── (C) the relayhall CLI, end to end (slice CS-4) ──────────────────────────
// The real CLI as a separate process with the requester credential: it starts
// the hand-off, prints the confirmation URL and the pairing phrase, and waits.
// The test is the person's browser: it reads the page and approves with her
// password, as the confirmation page does, then follows the loopback redirect
// (or types the code back). The CLI exchanges and performs the act once.
export const C_LOOPBACK = 'C the CLI asks for grant remove, the browser approves and follows the loopback redirect, and the grant is revoked once as her';
export const C_TYPED_BACK = 'C the CLI with --no-browser takes the typed code and bulk-revokes exactly the set the page showed';

interface CliRun { child: ChildProcessWithoutNullStreams; out: () => string; err: () => string; done: Promise<number> }
function runCli(requester: Caller, args: string[]): CliRun {
  const token = requester.headers.Authorization.replace(/^Bearer /, '');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs4-cli-'));
  const env: Record<string, string | undefined> = { ...process.env, RELAYHALL_TOKEN: token, RELAYHALL_API_URL: origin,
    RELAYHALL_CONFIG_DIR: home, BROWSER: 'true', PYTHONUTF8: '1' };
  delete env.RELAYHALL_PASSWORD;
  const child = spawn('python3', [path.resolve(__dirname, '../../../cli/relayhall'), '--api', origin, ...args], { env });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? -1));
  });
  return { child, out: () => stdout, err: () => stderr, done };
}
/** The hand-off id and pairing phrase the CLI printed, polled to a bound (never a fixed sleep). */
async function printed(run: CliRun): Promise<{ id: string; phrase: string }> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const url = /\/dashboard\/cli-handoff\/([0-9a-f-]{36})/.exec(run.err());
    const phrase = /Pairing phrase: ([a-z]{4}-[a-z]{4}-[a-z]{4})/.exec(run.err());
    if (url && phrase) return { id: url[1], phrase: phrase[1] };
    if (Date.now() > deadline || run.child.exitCode !== null) throw new Error(`the CLI printed no hand-off: ${run.err()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('(C) the relayhall CLI', () => {
  test(C_LOOPBACK, async () => {
    const grant = await grantRow(USER.principalId);
    const run = runCli(REQ_ROOT, ['grant', 'remove', grant]);
    const { id, phrase } = await printed(run);
    const row = await handoffRow(id);
    expect([row.registry_act, row.method, row.route]).toEqual(['grant.revoke', 'DELETE', `/grants/${grant}`]);
    expect(row.redirect_uri).toMatch(/^http:\/\/(127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/relayhall-cli\/callback$/);
    // The page shows the phrase the terminal printed.
    const page = await call(ROOT.headers, 'GET', `/auth/cli-handoffs/${id}`);
    expect(page.json.handoff.pairingPhrase).toBe(phrase);
    const approved = await approve(ROOT, id);
    expect(approved.status).toBe(200);
    expect(approved.json.redirectTo.startsWith(`${row.redirect_uri}?`)).toBe(true);
    // Her browser follows the redirect to the terminal's listener.
    const landed = await fetch(approved.json.redirectTo);
    expect(landed.status).toBe(200);
    expect(await run.done).toBe(0);
    expect(run.out()).toContain(`Revoked grant ${grant}`);
    expect(await grantExists(grant)).toBe(false);
    const used = await handoffRow(id);
    expect([used.state, used.outcome_status]).toEqual(['used', 200]);
    const act = (await pool.query('SELECT * FROM audit_events WHERE id = $1', [used.outcome_audit_id])).rows[0];
    expect([act.action, act.auth_method, act.transport, act.handoff_id, act.requested_by_principal_id, act.actor_principal_id])
      .toEqual(['grant.revoke', 'cli_session', 'cli', id, REQ_ROOT.principalId, ROOT.principalId]);
    // Nothing secret reached the terminal: the code from the redirect never printed.
    const code = new URL(approved.json.redirectTo).searchParams.get('code')!;
    expect(run.out() + run.err()).not.toContain(code);
    expect(run.out() + run.err()).not.toContain('rhca_');
  });
  test(C_TYPED_BACK, async () => {
    // Two exact grants a type-wide grant of the same Account already covers: redundant, so E413 removes them.
    const grantee = await account('user', 'c-grantee');
    const wildcard = String((await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', NULL, 'read') RETURNING id`,
      [grantee.principalId])).rows[0].id);
    const ids = [await grantRow(grantee.principalId), await grantRow(grantee.principalId)];
    const run = runCli(REQ_ROOT, ['grant', 'bulk-revoke', ...ids, '--no-browser']);
    const { id } = await printed(run);
    expect((await handoffRow(id)).redirect_uri).toBeNull();
    const page = await call(ROOT.headers, 'GET', `/auth/cli-handoffs/${id}`);
    expect(page.json.handoff.stepUp).toEqual({ action: 'grant.bulk_revoke', targetId: bulkRevokeIdSetHash(ids) });
    const approved = await approve(ROOT, id);
    expect([approved.status, approved.json.redirectTo]).toEqual([200, null]);
    run.child.stdin.write(`${approved.json.code.toLowerCase()}\n`);
    expect(await run.done).toBe(0);
    expect(run.out()).toContain('Revoked 2 of 2');
    expect([await grantExists(ids[0]), await grantExists(ids[1]), await grantExists(wildcard)]).toEqual([false, false, true]);
    expect((await handoffRow(id)).state).toBe('used');
  });
});
