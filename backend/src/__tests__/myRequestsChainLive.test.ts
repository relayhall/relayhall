/**
 * My requests, the chain read (design "My requests + approve several with one
 * sign-in" v0.2, sections 2, 3.1 and 3.3; cards aa3f2a58 / 86bdd138, slices S1
 * and S4; Verifier conditions C6 of V-192), over a REAL PostgreSQL and the
 * PRODUCTION routers (REST and MCP).
 *
 *   (A) THE CARD'S CRITERION: an administrator whose two Connectors (and one
 *       Agent) filed credential and Warrant requests sees every one of them on
 *       `GET /approvals?view=mine`, with its state, its collect deadline and
 *       whether it was collected — all filed, decided and collected through
 *       the real routes;
 *   (B) the truth table of section 2, rows 1-9: the person, her Connectors and
 *       their Agents are listed; nobody else's request, also for an
 *       administrator and for root; a revoked filer's row is lapsed
 *       CREDENTIAL_ROTATED and not withdrawable; a request merely naming the
 *       viewer as grantee is not listed;
 *   (C) C6 concealment: an outside `filedBy` answers byte for byte as an
 *       unknown id (status, headers that vary, body with its paging fields);
 *   (D) C6 cursor isolation: a cursor taken by one viewer, replayed by
 *       another, gives that other viewer only its own rows;
 *   (E) C6 projection: `forWhom` and `refs` carry nothing beyond the
 *       requester projection; a title the viewer cannot read stays null;
 *   (F) filters, the "needs someone else" view, withdraw, decidableByYou =
 *       the hub's own `decidable`; the grammar refuses, never widens;
 *   (G) C6 / S4: MCP `relayhall_access_request` status `scope: subtree` gives
 *       a Connector itself plus its own Agents, never a sibling Connector's
 *       rows nor the parent Account's; an Agent caller gets only its own.
 *
 * DESTRUCTIVE: writes principals, credentials, projects, tasks, approvals,
 * warrants, step-up tokens and audit rows. It refuses any deployment database
 * and any non-local host, and FAILS - never skips - without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the My requests drill measures stored rows, so it never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('My requests drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_APPROVAL_QUOTA_PENDING: '50', RELAYHALL_APPROVAL_QUOTA_DAILY: '200',
});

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
const { changeRecordForRequester } = require('../services/ChangeRequestService');
const { approvalService } = require('../services/ApprovalService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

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
interface Answer { status: number; json: any; text: string; headers: Record<string, string> }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => { headers[name] = value; });
  return { status: response.status, json, text, headers };
}

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  return call(who, 'POST', MCP_ROUTE_PATH, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { Accept: 'application/json, text/event-stream' });
}
const mcpFailed = (answer: Answer): boolean => Boolean(answer.json?.result?.isError) || Boolean(answer.json?.error);
function mcpJson(answer: Answer): any {
  const text = String(answer.json?.result?.content?.[0]?.text ?? '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return JSON.parse(text.slice(start, end + 1));
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number): string => new Date(Date.now() + days * DAY).toISOString();
const REASON = 'My requests drill: the release handover needs this to finish the run.';
const FOUR_SCOPES = ['tasks:read', 'tasks:write', 'reports:read', 'reports:write'];
const exactRule = (type: string, ids: string[], verbs: string[]) => ({ resourceType: type, selectorForm: 'exact', selectorIds: ids, verbs });

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`${label}-${tag()}`, role],
  );
  return String(result.rows[0].id);
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorOf(accountId: string, label: string): Promise<Bearer> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'my requests drill connector', $3::jsonb) RETURNING id`,
    [`${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes: FOUR_SCOPES, label: `${label}-${tag()}`, transport: 'any' });
  return { label, principalId: id, credentialId: String(issued.credentialId), headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function agentOf(connector: Bearer, boundTask: string, label: string): Promise<Bearer> {
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, '{"scopes":"parent","objects":"parent"}'::jsonb) RETURNING id`,
    [`${label}-${tag()}`, connector.principalId, boundTask])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes: ['tasks:read'], label: `${label}-${tag()}`, transport: 'any' });
  return { label, principalId: id, credentialId: String(issued.credentialId), headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function project(owner: Caller, name: string): Promise<string> {
  const created = await call(owner, 'POST', '/projects', { name: `${name} ${tag()}` });
  expect(created.status).toBe(201);
  return String(created.json.project.id);
}

async function task(owner: Caller, title: string, projectId: string): Promise<string> {
  const created = await call(owner, 'POST', '/tasks', { title: `${title} ${tag()}`, description: 'my requests drill', status: 'todo', project: projectId });
  expect(created.status).toBe(201);
  return String(created.json.task.id);
}

async function fileBearer(who: Bearer, body: Record<string, unknown>): Promise<string> {
  const answered = await call(who, 'POST', '/delegation/access-requests', { reason: REASON, ...body });
  if (answered.status !== 202) throw new Error(`filing by ${who.label} answered ${answered.status}: ${answered.text}`);
  return String(answered.json.approval.id);
}

async function fileSession(who: Caller, body: Record<string, unknown>): Promise<string> {
  const answered = await call(who, 'POST', '/approvals/requests', { reason: REASON, ...body });
  if (answered.status !== 202) throw new Error(`session filing by ${who.label} answered ${answered.status}: ${answered.text}`);
  return String(answered.json.approval.id);
}

async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny', body: Record<string, unknown> = {}): Promise<void> {
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
  const answered = await call(decider, 'POST', `/approvals/${approvalId}/${decision}`,
    { stepUpToken: stepUp.token, ...(decision === 'deny' ? { reason: 'Not needed for this release.' } : {}), ...body });
  if (answered.status !== 200) throw new Error(`${decision} of ${approvalId} answered ${answered.status}: ${answered.text}`);
}

async function grantRow(requester: Bearer, grantee: string, relatedTask: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO approvals (kind, requester_principal_id, requesting_credential_id, grantee_principal_id,
       requested_scopes, requested_rules, requested_expires_at, reason, related_task_id, pending_expires_at)
     VALUES ('grant', $1, $2, $3, '[]'::jsonb, $4::jsonb, NOW() + INTERVAL '5 days', $5, $6, NOW() + INTERVAL '5 days')
     RETURNING id`,
    [requester.principalId, requester.credentialId, grantee, JSON.stringify([exactRule('task', [relatedTask], ['read'])]), REASON, relatedTask],
  )).rows[0].id);
}

const mine = (who: Caller, query = ''): Promise<Answer> => call(who, 'GET', `/approvals?view=mine${query}`);

/** Every row of a viewer's list (status=all), paged through to the end. */
async function allMine(who: Caller, query = ''): Promise<any[]> {
  const rows: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const answered = await mine(who, `&status=all&limit=100${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(answered.status).toBe(200);
    rows.push(...answered.json.approvals);
    cursor = answered.json.nextCursor;
    if (!cursor) break;
  }
  return rows;
}

const ids = (rows: any[]): string[] => rows.map((row) => String(row.id)).sort();
const byId = (rows: any[], id: string): any => rows.find((row) => row.id === id);

// ─────────────────────────────── fixtures ────────────────────────────────────

let ROOT: Caller;      // role admin: root
let D: Caller;         // an administrator person (role operator), the card's owner case
let P: Caller;         // an ordinary person (role user)
let Q: Caller;         // another ordinary person
let N: Caller;         // a person with no Connectors and no requests
let DC1: Bearer; let DC2: Bearer; let DA: Bearer;   // D's two Connectors and one Agent (under DC1)
let C1: Bearer; let C2: Bearer; let PA: Bearer;     // P's two Connectors and one Agent (under C1)
let QC: Bearer; let RC: Bearer;
let PD: string; let TD: string; let PP: string; let TP: string; let TQ: string; let TR: string;
const R: Record<string, string> = {};

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ROOT = await sessionFor('root', await makeAccount('admin', 'mr-root'));
  D = await sessionFor('paula', await makeAccount('operator', 'paula'));
  P = await sessionFor('pat', await makeAccount('user', 'pat'));
  Q = await sessionFor('quinn', await makeAccount('user', 'quinn'));
  N = await sessionFor('noor', await makeAccount('user', 'noor'));
  PD = await project(D, 'Release train'); TD = await task(D, 'Cut the release', PD);
  PP = await project(P, 'Docs'); TP = await task(P, 'Write the guide', PP);
  const PQ = await project(Q, 'Quinn private'); TQ = await task(Q, 'Quinn private task', PQ);
  const PR = await project(ROOT, 'Root ops'); TR = await task(ROOT, 'Root ops task', PR);

  DC1 = await connectorOf(D.principalId, 'review-runner');
  DC2 = await connectorOf(D.principalId, 'release-bot');
  DA = await agentOf(DC1, TD, 'review-runner-agent');
  C1 = await connectorOf(P.principalId, 'pat-runner');
  C2 = await connectorOf(P.principalId, 'pat-bot');
  PA = await agentOf(C1, TP, 'pat-runner-agent');
  QC = await connectorOf(Q.principalId, 'quinn-runner');
  RC = await connectorOf(ROOT.principalId, 'root-runner');

  // ── D's chain: credential requests in four states, Warrant requests in three, an agent-mint, an Agent's request.
  R.dCredDenied = await fileBearer(DC1, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TD });
  await decide(ROOT, R.dCredDenied, 'deny');
  R.dCredCollected = await fileBearer(DC1, { kind: 'credential', requestedScopes: ['projects:read'], relatedTaskId: TD });
  await decide(ROOT, R.dCredCollected, 'approve');
  const collected = await call(DC1, 'POST', `/delegation/access-requests/${R.dCredCollected}/collect`, {});
  expect(collected.status).toBe(201);
  R.dCredApproved = await fileBearer(DC1, { kind: 'credential', requestedScopes: ['phases:write'], relatedTaskId: TD });
  await decide(ROOT, R.dCredApproved, 'approve');
  R.dCredPending = await fileBearer(DC1, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TD });
  const warrant = () => ({
    targetType: 'warrant.create', targetId: DC2.principalId,
    change: { name: `release-warrant-${tag()}`, holderPrincipalId: DC2.principalId, anchors: [{ anchorType: 'project', anchorId: PD }],
      ceilingRules: [exactRule('project', [PD], ['read'])], expiresAt: inDays(10) },
  });
  R.dWarDenied = await fileBearer(DC1, { kind: 'change', ...warrant() });
  await decide(ROOT, R.dWarDenied, 'deny');
  R.dWarApproved = await fileBearer(DC1, { kind: 'change', ...warrant() });
  await decide(ROOT, R.dWarApproved, 'approve');
  R.dWarPending = await fileBearer(DC1, { kind: 'change', ...warrant() });
  const mint = await call(DC1, 'POST', '/delegation/agent-mints', { targetTaskId: TD, requestedScopes: FOUR_SCOPES, via: 'approval' },
    { 'Idempotency-Key': `mr-mint-${crypto.randomUUID()}` });
  expect(mint.status).toBe(202);
  R.dMint = String(mint.json.approval.id);
  R.dAgentGrant = await grantRow(DA, D.principalId, TD);
  // A Connector whose credential is revoked after it filed (row 8).
  R.dCredRotated = await fileBearer(DC2, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TD });
  await principalService.revokeCredentialById(DC2.credentialId, 'my requests drill: rotated');

  // ── P's chain: her own role request, both Connectors, the Agent, an agent-mint she decides.
  R.pRole = await fileSession(P, { targetType: 'identity.role', targetId: P.principalId, change: { role: 'viewer' } });
  R.pC1Cred = await fileBearer(C1, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TP });
  R.pC2Cred = await fileBearer(C2, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TP });
  R.pAgentGrant = await grantRow(PA, P.principalId, TP);
  const pMint = await call(C1, 'POST', '/delegation/agent-mints', { targetTaskId: TP, requestedScopes: FOUR_SCOPES, via: 'approval' },
    { 'Idempotency-Key': `mr-mint-${crypto.randomUUID()}` });
  expect(pMint.status).toBe(202);
  R.pMint = String(pMint.json.approval.id);
  // A row in P's chain whose grantee is OUTSIDE it (E): its handle must never surface.
  R.pForeignGrantee = await grantRow(C1, Q.principalId, TP);
  // A row in P's chain naming a task P cannot read (E).
  R.pUnreadable = await grantRow(C2, P.principalId, TP);
  await pool.query('UPDATE approvals SET related_task_id = $2 WHERE id = $1', [R.pUnreadable, TQ]);

  // ── Others: Q's own and Q's Connector's (one naming P as grantee, row 9), root's Connector's.
  R.qRole = await fileSession(Q, { targetType: 'identity.role', targetId: Q.principalId, change: { role: 'viewer' } });
  R.qCred = await fileBearer(QC, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TQ });
  R.qNamesP = await grantRow(QC, P.principalId, TQ);
  R.rootCred = await fileBearer(RC, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TR });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

const D_CHAIN = () => [R.dCredDenied, R.dCredCollected, R.dCredApproved, R.dCredPending, R.dWarDenied, R.dWarApproved, R.dWarPending,
  R.dMint, R.dAgentGrant, R.dCredRotated];
const P_CHAIN = () => [R.pRole, R.pC1Cred, R.pC2Cred, R.pAgentGrant, R.pMint, R.pForeignGrantee, R.pUnreadable];

// ─────────────────────────────── the drill ───────────────────────────────────

describe('(A) the card criterion: an administrator sees her Connectors\' credential and Warrant requests with state and collect status', () => {
  it('every request of her chain is listed with its state, filer layer, collect deadline and collected time', async () => {
    const rows = await allMine(D);
    expect(ids(rows)).toEqual([...D_CHAIN()].sort());
    const facts = (id: string) => {
      const row = byId(rows, id);
      return [row.kind, row.targetType, row.status, row.statusReason, row.filedBy.layer, row.filedBy.principalId,
        row.collect === null ? null : [row.collect.required, row.collect.expiresAt !== null, row.collect.collectedAt !== null]];
    };
    expect(facts(R.dCredPending)).toEqual(['credential', null, 'pending', null, 'connector', DC1.principalId, [true, false, false]]);
    expect(facts(R.dCredApproved)).toEqual(['credential', null, 'approved', null, 'connector', DC1.principalId, [true, true, false]]);
    expect(facts(R.dCredCollected)).toEqual(['credential', null, 'collected', null, 'connector', DC1.principalId, [true, true, true]]);
    expect(facts(R.dCredDenied)).toEqual(['credential', null, 'denied', 'Not needed for this release.', 'connector', DC1.principalId, [true, false, false]]);
    expect(facts(R.dCredRotated)).toEqual(['credential', null, 'lapsed', 'CREDENTIAL_ROTATED', 'connector', DC2.principalId, [true, false, false]]);
    expect(facts(R.dWarPending)).toEqual(['change', 'warrant.create', 'pending', null, 'connector', DC1.principalId, null]);
    expect(facts(R.dWarApproved)).toEqual(['change', 'warrant.create', 'approved', null, 'connector', DC1.principalId, null]);
    expect(facts(R.dWarDenied)).toEqual(['change', 'warrant.create', 'denied', 'Not needed for this release.', 'connector', DC1.principalId, null]);
    expect(facts(R.dAgentGrant)).toEqual(['grant', null, 'pending', null, 'agent', DA.principalId, null]);
    expect(byId(rows, R.dAgentGrant).filedBy.viaConnector).toEqual({ principalId: DC1.principalId, handle: expect.stringMatching(/^review-runner-/) });
    expect(byId(rows, R.dCredApproved).collect.expiresAt).toBe((await approvalService.get(R.dCredApproved)).collectExpiresAt);
    expect(byId(rows, R.dCredPending).summary).toBe('A new credential with phases:read (transport any)');
    expect(byId(rows, R.dWarPending).summary).toMatch(/^A new Warrant "release-warrant-/);
    expect(byId(rows, R.dWarPending).lapsesAt).toBe((await approvalService.get(R.dWarPending)).pendingExpiresAt);
    expect(byId(rows, R.dWarApproved).lapsesAt).toBeNull();
    // A revoked filer's row: lapsed, never withdrawable (row 8).
    expect(byId(rows, R.dCredRotated).withdrawable).toBe(false);
  });

  it('the default state filter is open: pending rows and approved rows still awaiting collect, newest first', async () => {
    const answered = await mine(D);
    expect(answered.status).toBe(200);
    expect(answered.json).toMatchObject({ success: true, view: 'mine', limit: 50, nextCursor: null });
    expect(ids(answered.json.approvals)).toEqual([R.dCredPending, R.dCredApproved, R.dWarPending, R.dMint, R.dAgentGrant].sort());
    const times = answered.json.approvals.map((row: any) => Date.parse(row.requestedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });
});

describe('(B) the chain rule, section 2 rows 1-9: only the viewer\'s own chain, checked live; admin and root widen nothing', () => {
  it('rows 1-3: the person, her Connectors and their Agent are listed, each with its layer', async () => {
    const rows = await allMine(P);
    expect(ids(rows)).toEqual([...P_CHAIN()].sort());
    expect([byId(rows, R.pRole).filedBy.layer, byId(rows, R.pC1Cred).filedBy.layer, byId(rows, R.pC2Cred).filedBy.layer,
      byId(rows, R.pAgentGrant).filedBy.layer]).toEqual(['account', 'connector', 'connector', 'agent']);
  });

  it('row 4 and row 9: another person\'s and her Connector\'s rows are not listed, also one naming the viewer as grantee', async () => {
    const rows = await allMine(P);
    for (const outside of [R.qRole, R.qCred, R.qNamesP, ...D_CHAIN(), R.rootCred]) expect(ids(rows)).not.toContain(outside);
  });

  it('row 5: an administrator lists her own chain only (the self-scope would add every kind)', async () => {
    const rows = await allMine(D);
    for (const outside of [R.qRole, R.qCred, R.qNamesP, ...P_CHAIN(), R.rootCred]) expect(ids(rows)).not.toContain(outside);
    // Control: Approvals (the self-scope) does show the administrator the outside rows.
    const hub = await call(D, 'GET', '/approvals?view=hub&status=all');
    expect(ids(hub.json.approvals)).toEqual(expect.arrayContaining([R.qCred, R.pC1Cred]));
  });

  it('row 6: root lists only its own chain', async () => {
    expect(ids(await allMine(ROOT))).toEqual([R.rootCred]);
  });

  it('row 7: a person with no Connectors and no requests gets the empty page', async () => {
    const answered = await mine(N, '&status=all');
    expect(answered.json).toEqual({ success: true, view: 'mine', approvals: [], limit: 50, nextCursor: null });
  });

  it('the chain is read live: a Connector moved out of the chain takes its rows with it', async () => {
    const moved = await connectorOf(P.principalId, 'pat-moved');
    const id = await fileBearer(moved, { kind: 'credential', requestedScopes: ['phases:read'], relatedTaskId: TP });
    expect(ids(await allMine(P))).toContain(id);
    await pool.query('UPDATE principals SET parent_principal_id = $2 WHERE id = $1', [moved.principalId, Q.principalId]);
    expect(ids(await allMine(P))).not.toContain(id);
    expect(ids(await allMine(Q))).toContain(id);
  });

  it('a bearer credential is refused on view=mine (session only)', async () => {
    const answered = await mine(C1);
    expect(answered.status).toBe(403);
  });
});

describe('(C) C6: an outside filedBy answers byte for byte as an unknown id', () => {
  const varying = (headers: Record<string, string>) => {
    const { date: _date, 'keep-alive': _keep, connection: _connection, ...rest } = headers;
    return rest;
  };
  it('status, headers and body (with limit and nextCursor) are identical for a principal outside the chain and for no principal', async () => {
    const unknown = crypto.randomUUID();
    for (const outside of [Q.principalId, QC.principalId, DC1.principalId, ROOT.principalId]) {
      for (const extra of ['', '&status=all', '&status=all&limit=1', '&kind=credential&status=all']) {
        const a = await mine(P, `${extra}&filedBy=${outside}`);
        const b = await mine(P, `${extra}&filedBy=${unknown}`);
        expect([a.status, a.text, varying(a.headers)]).toEqual([b.status, b.text, varying(b.headers)]);
        expect(a.json).toEqual({ success: true, view: 'mine', approvals: [], limit: extra.includes('limit=1') ? 1 : 50, nextCursor: null });
      }
    }
  });

  it('an inside filedBy narrows to that filer', async () => {
    const rows = (await mine(P, `&status=all&filedBy=${C1.principalId}`)).json.approvals;
    expect(ids(rows)).toEqual([R.pC1Cred, R.pMint, R.pForeignGrantee].sort());
  });
});

describe('(D) C6: a cursor from one viewer gives another viewer only its own rows', () => {
  it('P\'s cursor replayed by Q and by D lists only their own rows', async () => {
    const first = await mine(P, '&status=all&limit=1');
    expect(first.json.nextCursor).toEqual(expect.any(String));
    const cursor = encodeURIComponent(first.json.nextCursor);
    const qSubtree = new Set((await pool.query(
      `WITH RECURSIVE s AS (SELECT id FROM principals WHERE id = $1 UNION ALL SELECT p.id FROM principals p JOIN s ON p.parent_principal_id = s.id)
       SELECT id::text AS id FROM s`, [Q.principalId])).rows.map((row: any) => String(row.id)));
    const qReplay = await mine(Q, `&status=all&limit=100&cursor=${cursor}`);
    expect(qReplay.status).toBe(200);
    for (const row of qReplay.json.approvals) expect([row.id, qSubtree.has(row.filedBy.principalId)]).toEqual([row.id, true]);
    const dReplay = await mine(D, `&status=all&limit=100&cursor=${cursor}`);
    for (const row of dReplay.json.approvals) expect(D_CHAIN()).toContain(row.id);
    for (const row of [...qReplay.json.approvals, ...dReplay.json.approvals]) expect(P_CHAIN()).not.toContain(row.id);
  });

  it('paging P\'s chain one row at a time yields exactly the chain, each once, newest first', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i += 1) {
      const page: Answer = await mine(P, `&status=all&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.json.approvals.map((row: any) => row.id));
      cursor = page.json.nextCursor;
      if (!cursor) break;
    }
    expect([...seen].sort()).toEqual([...P_CHAIN()].sort());
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe('(E) C6: forWhom and refs carry nothing beyond the requester projection', () => {
  it('forWhom is exactly {principalId, handle}: a change from its projected grantee, a legacy grantee named only when it is the viewer', async () => {
    const rows = await allMine(P);
    for (const row of rows) {
      if (row.forWhom !== null) expect(Object.keys(row.forWhom).sort()).toEqual(['handle', 'principalId']);
    }
    // A legacy grantee outside the viewer: its id (the requester projection carries it), never its handle.
    expect(byId(rows, R.pForeignGrantee).forWhom).toEqual({ principalId: Q.principalId, handle: null });
    // The viewer as grantee: her own handle.
    const own = (await pool.query('SELECT handle FROM principals WHERE id = $1', [P.principalId])).rows[0].handle;
    expect(byId(rows, R.pC1Cred).forWhom).toEqual({ principalId: P.principalId, handle: own });
    // A change: exactly the requester projection's grantee.
    const projected = changeRecordForRequester(await approvalService.get(R.pRole));
    // An identity change with no grantee is for its target: the projection's targetId, named only as the viewer herself.
    expect(projected.change.granteePrincipalId ?? null).toBeNull();
    expect(byId(rows, R.pRole).forWhom).toEqual({ principalId: projected.change.targetId, handle: own });
    // Another person's identity is never named by handle (a change filed by the Connector on Q's role is not even listable).
    // agent-mint names nobody.
    expect(byId(rows, R.pMint).forWhom).toBeNull();
  });

  it('a task the viewer cannot read keeps its id and no title, and hides phase/project IDs; a readable one is titled', async () => {
    const rows = await allMine(P);
    const unreadable = byId(rows, R.pUnreadable);
    expect(unreadable.refs.task).toEqual({ id: TQ, title: null });
    expect(unreadable.refs.phase).toBeNull();
    expect(unreadable.refs.project).toBeNull();
    expect(JSON.stringify(unreadable)).not.toContain('Quinn private');
    expect(byId(rows, R.pC1Cred).refs.task).toEqual({ id: TP, title: expect.stringMatching(/^Write the guide/) });
  });

  it('no row carries a decider\'s identity, the relationship diff or any field outside the item contract', async () => {
    const keys = ['collect', 'decidableByYou', 'decidedAt', 'deciders', 'fieldDiff', 'filedBy', 'forWhom', 'id', 'kind', 'lapsesAt',
      'needsSomeoneElse', 'openIn', 'reason', 'refs', 'requestedAt', 'status', 'statusReason', 'summary', 'targetType', 'withdrawable'];
    const rows = [...await allMine(D), ...await allMine(P)];
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(keys);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(ROOT.principalId);
    expect(text).not.toMatch(/"relationships"|"edges"|decidedByPrincipalId|deciderStanding/);
  });
});

describe('(F) filters, needs someone else, withdraw, decidableByYou', () => {
  it('kind, targetType and filedBy narrow; a filter never widens', async () => {
    expect(ids((await mine(D, '&status=all&kind=credential')).json.approvals))
      .toEqual([R.dCredDenied, R.dCredCollected, R.dCredApproved, R.dCredPending, R.dCredRotated].sort());
    expect(ids((await mine(D, '&status=all&targetType=warrant.create')).json.approvals)).toEqual([R.dWarDenied, R.dWarApproved, R.dWarPending].sort());
    expect(ids((await mine(D, '&status=all&filedBy=agents')).json.approvals)).toEqual([R.dAgentGrant]);
    expect(ids((await mine(P, '&status=all&filedBy=me')).json.approvals)).toEqual([R.pRole]);
    expect(ids((await mine(P, '&status=all&filedBy=connectors')).json.approvals))
      .toEqual([R.pC1Cred, R.pC2Cred, R.pMint, R.pForeignGrantee, R.pUnreadable].sort());
    expect(ids((await mine(D, '&status=collected')).json.approvals)).toEqual([R.dCredCollected]);
    expect(ids((await mine(D, '&status=lapsed')).json.approvals)).toEqual([R.dCredRotated]);
  });

  it('decidableByYou is the hub\'s own decidable for every pending row both list', async () => {
    for (const who of [D, P, ROOT]) {
      const hub = (await call(who, 'GET', '/approvals?view=hub&status=pending')).json.approvals;
      for (const row of (await mine(who, '&status=pending&limit=100')).json.approvals) {
        const twin = byId(hub, row.id);
        expect([row.id, row.decidableByYou]).toEqual([row.id, twin?.decidable === true]);
        expect(row.openIn).toBe(row.decidableByYou ? `/approvals/${row.id}` : null);
        expect(row.needsSomeoneElse).toBe(!row.decidableByYou);
      }
    }
  });

  it('needs=someone-else lists the pending rows the viewer cannot decide, nearest lapse first; needs=me the rest', async () => {
    const pending = (await mine(P, '&status=pending&limit=100')).json.approvals;
    const someoneElse = (await mine(P, '&needs=someone-else&limit=100')).json.approvals;
    const me = (await mine(P, '&needs=me&limit=100')).json.approvals;
    expect(ids(someoneElse)).toEqual(ids(pending.filter((row: any) => !row.decidableByYou)));
    expect(ids(me)).toEqual(ids(pending.filter((row: any) => row.decidableByYou)));
    expect(ids(me)).toContain(R.pMint);           // the owning Account decides its Connector's agent-mint
    expect(ids(someoneElse)).toContain(R.pC1Cred); // a credential request needs an administrator
    const lapses = someoneElse.map((row: any) => Date.parse(row.lapsesAt));
    expect(lapses).toEqual([...lapses].sort((a, b) => a - b));
    // Paged one by one it is the same set.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i += 1) {
      const page: Answer = await mine(P, `&needs=someone-else&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.json.approvals.map((row: any) => row.id));
      cursor = page.json.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(someoneElse.map((row: any) => row.id));
  });

  it('withdrawable only on the viewer\'s own pending filing; withdrawing it lapses it WITHDRAWN', async () => {
    const rows = await allMine(P);
    expect(rows.filter((row: any) => row.withdrawable).map((row: any) => row.id)).toEqual([R.pRole]);
    const id = await fileSession(P, { targetType: 'identity.role', targetId: P.principalId, change: { role: 'reviewer' } }).catch(() => null);
    const target = id ?? R.pRole;
    const withdrawn = await call(P, 'POST', `/approvals/${target}/withdraw`, {});
    expect(withdrawn.status).toBe(200);
    const after = byId(await allMine(P), target);
    expect([after.status, after.statusReason, after.withdrawable]).toEqual(['lapsed', 'WITHDRAWN', false]);
  });

  it('the grammar refuses every value outside it with 400 APPROVAL_FILTER_INVALID, never a wider list', async () => {
    const bad = ['&status=decided', '&status=PENDING', '&kind=skill-publish', '&kind=hold', '&targetType=nope', '&kind=grant&targetType=identity.role',
      '&filedBy=everyone', '&filedBy=not-a-uuid', '&needs=everyone', '&needs=me&status=approved', '&limit=0', '&limit=101', '&limit=1.5', '&limit=-1',
      '&cursor=%%%', '&cursor=abc', '&group=shared', '&scope=subtree', '&status=all&status=pending'];
    for (const query of bad) {
      const answered = await mine(D, query);
      expect([query, answered.status, answered.json?.code, answered.json?.approvals]).toEqual([query, 400, 'APPROVAL_FILTER_INVALID', undefined]);
    }
  });
});

describe('(G) C6 / S4: MCP status scope:subtree is the Connector and its own Agents only', () => {
  beforeAll(async () => {
    const brief = await mcpCall(C1, 'relayhall_brief_compile', { session: true });
    expect(mcpFailed(brief)).toBe(false);
  });

  it('a Connector sees its own and its Agent\'s rows, never a sibling Connector\'s nor the parent Account\'s', async () => {
    const answered = await mcpCall(C1, 'relayhall_access_request', { action: 'status', scope: 'subtree' });
    expect(mcpFailed(answered)).toBe(false);
    const listed = mcpJson(answered);
    expect(listed.scope).toBe('subtree');
    expect(ids(listed.approvals)).toEqual([R.pC1Cred, R.pMint, R.pForeignGrantee, R.pAgentGrant].sort());
    for (const outside of [R.pRole, R.pC2Cred, R.pUnreadable, R.qCred, ...D_CHAIN()]) expect(ids(listed.approvals)).not.toContain(outside);
    // Same item fields as the person's view, minus what a bearer never has (decidableByYou, openIn).
    const person = byId(await allMine(P), R.pC1Cred);
    const { decidableByYou: _d, openIn: _o, needsSomeoneElse: _n, ...shared } = person;
    const { needsSomeoneElse: _n2, ...bearerShared } = byId(listed.approvals, R.pC1Cred);
    // The bearer's own filing is withdrawable by it; its Account's handle is not named to it.
    expect(bearerShared).toEqual({ ...shared, forWhom: { principalId: P.principalId, handle: null }, withdrawable: true });
    for (const row of listed.approvals) expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['decidableByYou']));
  });

  it('scope own (the default) is unchanged: the caller\'s own requests only', async () => {
    const own = await call(C1, 'GET', '/delegation/access-requests');
    expect(ids(own.json.approvals)).toEqual([R.pC1Cred, R.pForeignGrantee].sort());
    const ownMcp = mcpJson(await mcpCall(C1, 'relayhall_access_request', { action: 'status' }));
    expect(ids(ownMcp.approvals)).toEqual([R.pC1Cred, R.pMint, R.pForeignGrantee].sort());
  });

  it('an Agent caller gets only its own rows; a sibling Connector only its own', async () => {
    const agent = await call(PA, 'GET', '/delegation/access-requests?scope=subtree');
    expect(agent.status).toBe(200);
    expect(ids(agent.json.approvals)).toEqual([R.pAgentGrant]);
    const sibling = await call(C2, 'GET', '/delegation/access-requests?scope=subtree');
    expect(ids(sibling.json.approvals)).toEqual([R.pC2Cred, R.pUnreadable].sort());
  });

  it('scope=subtree supports keyset cursor pagination and the more mark across REST and MCP', async () => {
    const full = await call(C1, 'GET', '/delegation/access-requests?scope=subtree');
    expect(full.status).toBe(200);
    expect(full.json.more).toBe(false);
    expect(full.json.nextCursor).toBeNull();

    const pagedIds: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i += 1) {
      const qs = `/delegation/access-requests?scope=subtree&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res: Answer = await call(C1, 'GET', qs);
      expect(res.status).toBe(200);
      expect(res.json.limit).toBe(1);
      expect(res.json.approvals).toHaveLength(1);
      pagedIds.push(res.json.approvals[0].id);
      if (res.json.more) {
        expect(typeof res.json.nextCursor).toBe('string');
        cursor = res.json.nextCursor;
      } else {
        expect(res.json.nextCursor).toBeNull();
        cursor = null;
        break;
      }
    }
    expect(cursor).toBeNull();
    expect(pagedIds).toEqual(full.json.approvals.map((row: any) => row.id));

    const mcpFirst = mcpJson(await mcpCall(C1, 'relayhall_access_request', { action: 'status', scope: 'subtree', limit: 2 }));
    expect(mcpFirst.approvals).toHaveLength(2);
    expect(mcpFirst.more).toBe(true);
    const mcpSecond = mcpJson(await mcpCall(C1, 'relayhall_access_request', { action: 'status', scope: 'subtree', limit: 2, cursor: mcpFirst.nextCursor }));
    expect(mcpSecond.approvals).toHaveLength(2);
    expect(mcpSecond.more).toBe(false);
    expect([...ids(mcpFirst.approvals), ...ids(mcpSecond.approvals)].sort()).toEqual(ids(full.json.approvals));

    for (const bad of ['&limit=0', '&limit=201', '&cursor=invalid']) {
      const invalid = await call(C1, 'GET', `/delegation/access-requests?scope=subtree${bad}`);
      expect([bad, invalid.status, invalid.json?.code]).toEqual([bad, 400, 'ACCESS_REQUEST_FILTER_INVALID']);
    }
  });

  it('an invalid scope is refused, never widened', async () => {
    const rest = await call(C1, 'GET', '/delegation/access-requests?scope=account');
    expect([rest.status, rest.json?.code]).toEqual([400, 'ACCESS_REQUEST_FILTER_INVALID']);
    const mcp = await mcpCall(C1, 'relayhall_access_request', { action: 'status', scope: 'account' });
    expect(mcpFailed(mcp)).toBe(true);
  });
});
