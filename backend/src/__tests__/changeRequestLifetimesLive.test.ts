/**
 * Card 9ce0b0b0, train T2 slice S6 — how a change request ENDS and who is told
 * (the universal change request, kind `change`; design ratified by owner ruling
 * E325, sections 7.4, 9.5 and 12 Q11, Q33), over a REAL PostgreSQL and the
 * PRODUCTION router and MCP ingress.
 *
 * It measures, on stored rows:
 *
 *   (L) the date revert, `sweepChangeReverts`: an approved grant.rows,
 *       knowledge.compartment and knowledge.shared_writer change is reverted
 *       at its revert date by the protective executor of its target and
 *       stamped once with `approval.reverted {path: 'revert'}`; two sweeps at
 *       once revert one request once; expired approval-made grant rows of any
 *       kind are deleted with a `system` grant.revoke and NOTHING else is
 *       deleted (a manual row, an unexpired request row, a row with no
 *       approval stay).
 *   (T) the task-bound class at a terminal: a grant.rows change filed for a
 *       task is revoked when the task completes; a collected credential.issue
 *       has its credential revoked; an approved one not yet collected lapses.
 *   (N) the `approval.decided` notice reaches the requester's own Account only
 *       (a bearer's chain-root Account), never another Account's endpoint, never
 *       names the decider, and a decision that is refused notifies nobody.
 *   (P) four-plane parity of the reverted state: REST bearer status, REST
 *       session read and MCP status show the same stamp; a stranger is answered
 *       not found on each.
 *   (R) round 2: the lifetime choice (sections 5.4 and 7.4; Q11 (a)): filed on
 *       both doors and over MCP, preselected at decide, never widened by the
 *       decider; identity.role until-date restores the previous role only while
 *       the approved one is still held, and records why otherwise, once; a
 *       change decided until-task is reverted at its task's terminal whatever
 *       its target's kind; the lifetime field reads the same over REST and MCP.
 *
 * DESTRUCTIVE: writes principals, credentials, projects, tasks, grants,
 * approvals, knowledge rows, notification endpoints and audit rows. It refuses
 * any deployment database and any non-local host, and FAILS — never skips —
 * without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: change-request lifetimes are measured on stored approval, grant, knowledge '
    + 'and audit rows, so this suite never skips. Load database/init.sql into a disposable database, run npm run migrate, '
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
  throw new Error('The change-request lifetime suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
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
const { changeRevertService } = require('../services/ChangeRevertService');
process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST = 'true';
const { notificationEndpointService } = require('../services/NotificationEndpointService');
const {
  validateLifecycleConfig, prepareLifecycleGeneration, commitLifecycleGeneration,
} = require('../services/KnowledgeLifecycleExporter');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

const REASON = 'Change-request drill: the run needs this access to finish its handover.';
const SHORT_MS = 6_000;
const tag = (): string => crypto.randomBytes(5).toString('hex');
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const soon = (): string => new Date(Date.now() + SHORT_MS).toISOString();
const inDays = (days: number): string => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

/** Wait, in short polls to a bound, until the instant has passed (never a fixed sleep). */
async function waitPast(iso: string): Promise<void> {
  const until = new Date(iso).getTime() + 50;
  const bound = Date.now() + 60_000;
  while (Date.now() < until) {
    if (Date.now() > bound) throw new Error('the instant never passed');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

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
interface Answer { status: number; json: any }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`, [`ucr-s6-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function person(label: string, role: string): Promise<Caller> {
  const principalId = await makeAccount(role, label);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

const CONNECTOR_SCOPES = ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'phases:read', 'reports:read', 'principals:read'];

async function connectorOf(accountId: string, scopes: string[] = CONNECTOR_SCOPES): Promise<Bearer> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'change-request drill connector', $3::jsonb) RETURNING id`,
    [`ucr-s6-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `ucr-s6-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId: id, credentialId: String(issued.credentialId), headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function fileOk(who: Bearer, body: Record<string, unknown>): Promise<any> {
  const answered = await call(who, 'POST', '/delegation/access-requests', { kind: 'change', reason: REASON, ...body });
  if (answered.status !== 202) throw new Error(`expected the filing to succeed, got ${answered.status}: ${JSON.stringify(answered.json)}`);
  return answered.json.approval;
}

async function fileSessionOk(who: Caller, body: Record<string, unknown>): Promise<any> {
  const answered = await call(who, 'POST', '/approvals/requests', { reason: REASON, ...body });
  if (answered.status !== 202) throw new Error(`expected the session filing to succeed, got ${answered.status}: ${JSON.stringify(answered.json)}`);
  return answered.json.approval;
}

async function decide(decider: Caller, approvalId: string, decision: 'approve' | 'deny', body: Record<string, unknown> = {}): Promise<Answer> {
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', approvalId, 'password');
  return call(decider, 'POST', `/approvals/${approvalId}/${decision}`, { stepUpToken: stepUp.token, ...body });
}

async function approveOk(decider: Caller, approvalId: string): Promise<void> {
  const answered = await decide(decider, approvalId, 'approve');
  if (answered.status !== 200) throw new Error(`expected the approval to apply, got ${answered.status}: ${JSON.stringify(answered.json)}`);
}

async function approvalRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
}

async function events(id: string, action: string): Promise<any[]> {
  return (await pool.query('SELECT * FROM approval_events WHERE approval_id = $1 AND action = $2 ORDER BY occurred_at, id', [id, action]))
    .rows.map((row: any) => ({ ...row, metadata: parseJson(row.metadata) }));
}

async function auditRows(action: string, resourceId: string): Promise<any[]> {
  return (await pool.query(
    `SELECT * FROM audit_events WHERE action = $1 AND resource_id = $2 AND outcome = 'success' ORDER BY occurred_at, id`,
    [action, resourceId])).rows.map((row: any) => ({ ...row, metadata: parseJson(row.metadata) }));
}

/** More than the expired-row deletion's batch of 500, with room to spare. */
const FILLER_ROWS = 1500;

/**
 * Run `body` while a second connection holds FOR UPDATE every expiring grant
 * row on the database except the ones this test names. The expired-row
 * deletion takes `ORDER BY g.expires_at, g.id LIMIT 500 FOR UPDATE SKIP LOCKED`
 * in bounded per-tick batches (`MAX_GRANT_BATCHES = 10`), so without the fence
 * a row this test names could be contended or out-ordered on a shared database
 * holding older or > 5,000 rows, hiding a widened predicate. Rows of a change due within the hour
 * stay unheld: the date revert locks those without SKIP LOCKED. A fence that
 * still blocks the sweep is released and fails the test instead of hanging.
 */
async function withOthersHeld<T>(own: string[], body: (held: string[]) => Promise<T>): Promise<T> {
  const fence = await pool.connect();
  let timer: NodeJS.Timeout | undefined;
  try {
    await fence.query('BEGIN');
    const held = (await fence.query(
      `SELECT g.id FROM grants g
        WHERE g.expires_at IS NOT NULL AND NOT (g.id = ANY($1::uuid[]))
          AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.id = g.approval_id AND a.kind = 'change'
                AND a.status = 'approved' AND a.reverted_at IS NULL AND a.revert_at IS NOT NULL
                AND a.revert_at <= NOW() + INTERVAL '1 hour')
        ORDER BY g.id FOR UPDATE OF g SKIP LOCKED`, [own])).rows.map((row: any) => String(row.id));
    // The fixture is in force: more rows are held than one deletion batch takes.
    expect(held.length).toBeGreaterThanOrEqual(FILLER_ROWS);
    const blocked = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the fence blocked the sweep')), 60_000);
    });
    return await Promise.race([body(held), blocked]);
  } finally {
    if (timer) clearTimeout(timer);
    await fence.query('ROLLBACK').catch(() => undefined);
    fence.release();
  }
}

async function grantIdsOf(approvalId: string): Promise<string[]> {
  return (await pool.query('SELECT id FROM grants WHERE approval_id = $1 ORDER BY id', [approvalId])).rows.map((row: any) => String(row.id));
}

async function ownerProject(owner: Caller, name: string): Promise<string> {
  const created = await call(owner, 'POST', '/projects', { name });
  expect(created.status).toBe(201);
  return String(created.json.project.id);
}

async function ownerTask(owner: Caller, title: string, project: string): Promise<string> {
  const created = await call(owner, 'POST', '/tasks', { title, description: 'change-request drill', status: 'todo', project });
  expect(created.status).toBe(201);
  return String(created.json?.task?.id);
}

const exactRule = (type: string, ids: string[], verbs: string[]) => ({ resourceType: type, selectorForm: 'exact', selectorIds: ids, verbs });

async function makeKnowledgeSource(label: string): Promise<{ id: string; revision: string }> {
  const slug = `ucr-s6-${label}-${tag()}`;
  const row = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint,
                           knowledge_write_endpoint, knowledge_claims_mode, knowledge_subject_mode,
                           knowledge_core_credential_ref)
     VALUES ($1, $2, '', 'service', 'published', 'direct', 'https://source.invalid/knowledge/search',
             'https://source.invalid/knowledge/write', 'asserted', 'direct', 'change-request-drill/core') RETURNING id`,
    [slug, `UCR ${label}`]);
  const id = String(row.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify({ knowledgeSource: { protocol_version: 2, compartment_mode: 'dynamic-opaque', contentKinds: ['docs'], categories: ['drill:note'], compartments: [] } }),
      'c'.repeat(64)]);
  await pool.query(`UPDATE services SET current_descriptor_version = 1 WHERE id = $1`, [id]);
  const revision = String((await pool.query('SELECT revision FROM services WHERE id = $1', [id])).rows[0].revision);
  return { id, revision };
}

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}
const mcpText = (answer: Answer): string => String(answer.json?.result?.content?.[0]?.text ?? '');
const mcpFailed = (answer: Answer): boolean => Boolean(answer.json?.result?.isError) || Boolean(answer.json?.error);

// ─────────────────────────── the notice receiver ─────────────────────────────

interface Delivery { path: string; body: any }
let receiver: http.Server;
let receiverOrigin: string;
const deliveries: Delivery[] = [];

/** One fresh enabled webhook endpoint of `principalId`, delivering to its own path on the receiver. */
async function endpointFor(principalId: string): Promise<string> {
  const pathName = `/hook/${tag()}`;
  await pool.query(
    `INSERT INTO notification_endpoints (principal_id, kind, target, enabled) VALUES ($1, 'webhook', $2, TRUE)`,
    [principalId, `${receiverOrigin}${pathName}`]);
  return pathName;
}

/** The deliveries one endpoint received, after the fire-and-forget dispatch had its bounded time. */
async function deliveredTo(pathName: string, name: string, expected: number): Promise<Delivery[]> {
  const bound = Date.now() + 5_000;
  for (;;) {
    const got = deliveries.filter((d) => d.path === pathName && d.body?.name === name);
    if (got.length >= expected && (expected > 0 || Date.now() > bound - 4_000)) return got;
    if (Date.now() > bound) return got;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// ─────────────────────────────── fixtures ────────────────────────────────────

let ROOT: Caller;
let OPERATOR: Caller;
let OWNER: Caller;
let OTHER: Caller;
let STRANGER: Caller;
let OWNER_CONN: Bearer;
let STRANGER_CONN: Bearer;
let P1: string;
let TASK_X: string;
let SOURCE: { id: string; revision: string };

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await new Promise<void>((resolve) => {
    receiver = http.createServer((req, res) => {
      let text = '';
      req.on('data', (chunk) => { text += chunk; });
      req.on('end', () => {
        let body: any = null;
        try { body = JSON.parse(text); } catch { body = null; }
        deliveries.push({ path: String(req.url), body });
        res.writeHead(204).end();
      });
    }).listen(0, '127.0.0.1', resolve);
  });
  receiverOrigin = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`;
  ROOT = await person('root', 'admin');
  OPERATOR = await person('operator', 'operator');
  OWNER = await person('owner', 'user');
  OTHER = await person('other', 'user');
  STRANGER = await person('stranger', 'user');
  OWNER_CONN = await connectorOf(OWNER.principalId);
  STRANGER_CONN = await connectorOf(STRANGER.principalId);
  P1 = await ownerProject(OWNER, `UCR S6 P1 ${tag()}`);
  TASK_X = await ownerTask(OWNER, `UCR S6 X ${tag()}`, P1);
  SOURCE = await makeKnowledgeSource('s6');
  const config = validateLifecycleConfig({
    enabled: true, sourceId: SOURCE.id, sourceConfigVersion: 'ucr-s6', expectedServiceRevision: SOURCE.revision,
    issuer: 'relayhall-core', actorRef: 'change-request-drill', accountIds: [OWNER.principalId, OTHER.principalId, STRANGER.principalId], projectIds: [P1],
    projectGrants: [], personalConsents: [],
    keyRef: 'file:/nonexistent/key', kid: 'ucr', outputPath: '/nonexistent/snapshot', generationPath: '/nonexistent/generation',
  });
  const client = await pool.connect();
  try {
    const first = await prepareLifecycleGeneration(client, config, 1, Math.floor(Date.now() / 1000));
    await commitLifecycleGeneration(client, config, 1, first);
  } finally {
    client.release();
  }
});

afterAll(async () => {
  // The endpoints this suite registered point at its own receiver, which closes
  // now: removed, so a later suite on the same database never dispatches to them.
  if (receiverOrigin) await pool.query('DELETE FROM notification_endpoints WHERE target LIKE $1', [`${receiverOrigin}/%`]);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (receiver) await new Promise<void>((resolve) => receiver.close(() => resolve()));
  await pool.end();
});

// ═════════════════════════════ (L) the date revert ═════════════════════════════

describe('(L) the date revert and expired approval-made grant rows (section 7.4)', () => {
  // A shared database can hold more expiring approval-made rows than one
  // deletion batch (`ORDER BY id LIMIT 500`). This block makes it so on any
  // database, in the worst order: every filler id sorts before a random one,
  // so a batch that is not fenced is filler only. Its sweeps must still reach
  // this block's own rows.
  let filler: string | null = null;
  beforeAll(async () => {
    const fillerTask = await ownerTask(OWNER, `UCR S6 filler ${tag()}`, P1);
    const record = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, change: { rules: [exactRule('task', [fillerTask], ['read'])], expiresAt: inDays(5) },
    });
    await approveOk(ROOT, record.id);
    filler = String(record.id);
    await pool.query(
      `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb, expires_at, approval_id)
       SELECT overlay(gen_random_uuid()::text placing '00000' from 1)::uuid,
              'principal', gen_random_uuid(), 'task', gen_random_uuid(), 'read', NOW() + INTERVAL '5 days', $1
         FROM generate_series(1, $2::int)`, [filler, FILLER_ROWS]);
  });
  afterAll(async () => {
    if (filler) await pool.query('DELETE FROM grants WHERE approval_id = $1', [filler]);
  });

  it('L1: grant.rows reverts at its date: its rows are deleted with a system grant.revoke and the request is stamped once', async () => {
    const expiresAt = soon();
    const record = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, change: { rules: [exactRule('task', [TASK_X], ['read'])], expiresAt },
    });
    await approveOk(ROOT, record.id);
    const written = await grantIdsOf(record.id);
    expect(written).toHaveLength(1);
    expect((await approvalRow(record.id)).revert_at).not.toBeNull();
    // Not due yet: the sweep leaves it, though every other expiring row is out of its reach.
    await withOthersHeld(written, () => changeRevertService.sweepChangeReverts());
    expect([(await approvalRow(record.id)).reverted_at, await grantIdsOf(record.id)]).toEqual([null, written]);
    await waitPast(expiresAt);
    const swept = await changeRevertService.sweepChangeReverts();
    expect(swept.reverted).toContain(record.id);
    expect(await grantIdsOf(record.id)).toEqual([]);
    const row = await approvalRow(record.id);
    expect([row.status, row.reverted_at !== null]).toEqual(['approved', true]);
    const reverted = await events(record.id, 'approval.reverted');
    expect(reverted.map((e: any) => [e.actor_handle, e.metadata.path, e.metadata.reason, e.metadata.revokedGrantIds]))
      .toEqual([['system', 'revert', 'REVERT_DUE', written]]);
    const revoke = await auditRows('grant.revoke', written[0]);
    expect(revoke.map((r: any) => [r.actor_handle, r.metadata.automatic, r.metadata.approvalId, r.metadata.kind, r.metadata.path]))
      .toEqual([['system', true, record.id, 'change', 'revert']]);
    // Idempotent: a second sweep finds nothing to do and writes nothing.
    const again = await changeRevertService.sweepChangeReverts();
    expect(again.reverted).not.toContain(record.id);
    expect(await events(record.id, 'approval.reverted')).toHaveLength(1);
  });

  it('L2: knowledge.compartment reverts at its date: exactly the rows the decision wrote are removed, audited, and stamped', async () => {
    const expiresAt = soon();
    const record = await fileOk(OWNER_CONN, {
      targetType: 'knowledge.compartment', granteePrincipalId: OTHER.principalId,
      change: { sourceId: SOURCE.id, projectIds: [P1], expiresAt },
    });
    await approveOk(ROOT, record.id);
    const mine = await pool.query('SELECT id FROM knowledge_compartment_grants WHERE approval_id = $1', [record.id]);
    expect(mine.rows).toHaveLength(1);
    // A row the decision did not write, on the same source and Project, stays.
    const other = await pool.query(
      `INSERT INTO knowledge_compartment_grants (source_id, project_id, subject_type, subject_id, operation, consent_ref, added_by)
       VALUES ($1, $2, 'user', $3, 'read', 'drill:manual', $4) RETURNING id`, [SOURCE.id, P1, OWNER.principalId, ROOT.principalId]);
    await waitPast(expiresAt);
    await changeRevertService.sweepChangeReverts();
    expect((await pool.query('SELECT id FROM knowledge_compartment_grants WHERE approval_id = $1', [record.id])).rows).toEqual([]);
    expect((await pool.query('SELECT id FROM knowledge_compartment_grants WHERE id = $1', [other.rows[0].id])).rows).toHaveLength(1);
    expect((await approvalRow(record.id)).reverted_at).not.toBeNull();
    const audit = await auditRows('knowledge.compartment.revoke', SOURCE.id);
    expect(audit.filter((r: any) => r.metadata.approvalId === record.id).map((r: any) => [r.actor_handle, r.metadata.rowIds]))
      .toEqual([['system', [String(mine.rows[0].id)]]]);
    expect((await events(record.id, 'approval.reverted')).map((e: any) => e.metadata.removedCompartmentRowIds))
      .toEqual([[String(mine.rows[0].id)]]);
  });

  it('L3: knowledge.shared_writer reverts at its date: the writer row leaves as the list expiry removes one, and the request is stamped', async () => {
    const expiresAt = soon();
    const record = await fileOk(OWNER_CONN, { targetType: 'knowledge.shared_writer', targetId: `${SOURCE.id}:organisation`, change: { expiresAt } });
    await approveOk(OPERATOR, record.id);
    expect((await pool.query('SELECT 1 FROM knowledge_shared_writers WHERE approval_id = $1', [record.id])).rows).toHaveLength(1);
    await waitPast(expiresAt);
    await changeRevertService.sweepChangeReverts();
    expect((await pool.query('SELECT 1 FROM knowledge_shared_writers WHERE approval_id = $1', [record.id])).rows).toEqual([]);
    expect((await approvalRow(record.id)).reverted_at).not.toBeNull();
    const expired = await auditRows('knowledge.shared_writer.expire', OWNER.principalId);
    expect(expired.map((r: any) => r.actor_handle)).toContain('system');
    expect((await events(record.id, 'approval.reverted')).map((e: any) => e.metadata.removedWriterAccountIds)).toEqual([[OWNER.principalId]]);
  });

  it('L4: two sweeps at once revert one due request once (row lock, stamp written once)', async () => {
    const expiresAt = soon();
    const task = await ownerTask(OWNER, `UCR S6 L4 ${tag()}`, P1);
    const record = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, change: { rules: [exactRule('task', [task], ['read', 'write'])], expiresAt },
    });
    await approveOk(ROOT, record.id);
    const written = await grantIdsOf(record.id);
    expect(written).toHaveLength(2);
    await waitPast(expiresAt);
    await Promise.all([changeRevertService.sweepChangeReverts(), changeRevertService.sweepChangeReverts(), changeRevertService.sweepChangeReverts()]);
    // And a sweep after them all finds it already reverted.
    await changeRevertService.sweepChangeReverts();
    expect(await events(record.id, 'approval.reverted')).toHaveLength(1);
    for (const grantId of written) expect(await auditRows('grant.revoke', grantId)).toHaveLength(1);
    expect(await grantIdsOf(record.id)).toEqual([]);
  });

  it('L5: an expired approval-made grant row of the legacy grant kind is deleted with a system audit; nothing else is deleted', async () => {
    // The stranger asks, for a Task of its own, to read a Task in a Project only its owner reads.
    const related = await ownerTask(STRANGER, `UCR S6 L5 related ${tag()}`, await ownerProject(STRANGER, `UCR S6 L5 ${tag()}`));
    const hiddenProject = await ownerProject(OWNER, `UCR S6 L5 hidden ${tag()}`);
    await pool.query(`UPDATE projects SET visibility = 'private' WHERE id = $1`, [hiddenProject]);
    const task = await ownerTask(OWNER, `UCR S6 L5 ${tag()}`, hiddenProject);
    const expiresAt = soon();
    const filed = await call(STRANGER_CONN, 'POST', '/delegation/access-requests', {
      kind: 'grant', reason: REASON, relatedTaskId: related, requestedExpiresAt: expiresAt,
      requestedRules: [exactRule('task', [task], ['read'])],
    });
    expect([filed.status, filed.json?.code]).toEqual([202, undefined]);
    const legacy = String(filed.json.approval.id);
    await approveOk(ROOT, legacy);
    const [legacyRow] = await grantIdsOf(legacy);
    expect(legacyRow).toBeDefined();
    // The rows that must stay: a manual expired row with no approval, and a live request-made row.
    const manual = await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
       VALUES ('principal', $1, 'task', $2, 'write', NOW() - INTERVAL '1 day') RETURNING id`, [OTHER.principalId, task]);
    const live = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: STRANGER.principalId, change: { rules: [exactRule('task', [TASK_X], ['read'])], expiresAt: inDays(5) },
    });
    await approveOk(ROOT, live.id);
    const [liveRow] = await grantIdsOf(live.id);
    await waitPast(expiresAt);
    // Every other expiring row is held out of the deletion's reach, so the census
    // below is over the rows it can reach whatever else the database holds.
    const { expected, before, deleted, after } = await withOthersHeld(
      [legacyRow, liveRow, String(manual.rows[0].id)], async (held) => {
        const reachable = (await pool.query(
          `SELECT id FROM grants WHERE approval_id IS NOT NULL AND expires_at IS NOT NULL AND expires_at <= NOW()
              AND NOT (id = ANY($1::uuid[])) ORDER BY id`, [held])).rows.map((r: any) => String(r.id));
        const present = (await pool.query('SELECT id FROM grants ORDER BY id')).rows.map((r: any) => String(r.id));
        const removed: string[] = await changeRevertService.deleteExpiredApprovalGrants();
        const left = (await pool.query('SELECT id FROM grants ORDER BY id')).rows.map((r: any) => String(r.id));
        return { expected: reachable, before: present, deleted: removed, after: left };
      });
    expect(expected).toContain(legacyRow);
    // The census: what left is exactly the expired approval-made rows, and nothing else.
    expect([...deleted].sort()).toEqual(expected);
    expect(before.filter((id: string) => !after.includes(id)).sort()).toEqual(expected);
    expect(after).toEqual(expect.arrayContaining([String(manual.rows[0].id), liveRow]));
    const audit = await auditRows('grant.revoke', legacyRow);
    expect(audit.map((r: any) => [r.actor_handle, r.metadata.automatic, r.metadata.reason, r.metadata.approvalId, r.metadata.kind]))
      .toEqual([['system', true, 'GRANT_EXPIRED', legacy, 'grant']]);
    expect(typeof audit[0].metadata.expiredAt).toBe('string');
  });
});

// ═════════════════════════════ (T) the task-bound class ═════════════════════════════

describe('(T) the task-bound class at a terminal (section 7.4 row 1; section 12 Q11 (a))', () => {
  it('T1: a grant.rows change filed for a task is revoked when the task completes, stamped with path terminal; a second completion does nothing', async () => {
    const task = await ownerTask(OWNER, `UCR S6 T1 ${tag()}`, P1);
    const record = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, relatedTaskId: task,
      change: { rules: [exactRule('task', [task], ['read'])], expiresAt: inDays(10) },
    });
    await approveOk(ROOT, record.id);
    const written = await grantIdsOf(record.id);
    expect(written).toHaveLength(1);
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    const completed = await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'completed' }, { 'Idempotency-Key': `ucr-s6-t1-${crypto.randomUUID()}` });
    expect(completed.status).toBe(200);
    expect(await grantIdsOf(record.id)).toEqual([]);
    const reverted = await events(record.id, 'approval.reverted');
    expect(reverted.map((e: any) => [e.metadata.path, e.metadata.reason, e.metadata.taskId, e.metadata.revokedGrantIds]))
      .toEqual([['terminal', 'TASK_TERMINAL', task, written]]);
    expect((await auditRows('grant.revoke', written[0])).map((r: any) => [r.metadata.reason, r.metadata.kind])).toEqual([['TASK_TERMINAL', 'change']]);
    const reopened = await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'todo' }, { 'Idempotency-Key': `ucr-s6-t1-${crypto.randomUUID()}` });
    expect(reopened.status).toBe(200);
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'completed' }, { 'Idempotency-Key': `ucr-s6-t1-${crypto.randomUUID()}` });
    expect(await events(record.id, 'approval.reverted')).toHaveLength(1);
  });

  it('T2: credential.issue for a task: a collected credential is revoked at the terminal; an approved one not yet collected lapses', async () => {
    const task = await ownerTask(OWNER, `UCR S6 T2 ${tag()}`, P1);
    const target = await connectorOf(OWNER.principalId, ['tasks:read']);
    const waiting = await connectorOf(OWNER.principalId, ['tasks:read']);
    const collected = await fileOk(OWNER_CONN, { targetType: 'credential.issue', targetId: target.principalId, relatedTaskId: task, change: { scopes: ['reports:read'] } });
    const uncollected = await fileOk(OWNER_CONN, { targetType: 'credential.issue', targetId: waiting.principalId, relatedTaskId: task, change: { scopes: ['reports:read'] } });
    await approveOk(OPERATOR, collected.id);
    await approveOk(OPERATOR, uncollected.id);
    const collect = await call(target, 'POST', `/delegation/access-requests/${collected.id}/collect`, {});
    expect(collect.status).toBe(201);
    const issuedId = String(parseJson((await approvalRow(collected.id)).applied_effect).credentialId);
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    const completed = await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'completed' }, { 'Idempotency-Key': `ucr-s6-t2-${crypto.randomUUID()}` });
    expect(completed.status).toBe(200);
    expect((await pool.query('SELECT revoked_at FROM principal_credentials WHERE id = $1', [issuedId])).rows[0].revoked_at).not.toBeNull();
    expect((await events(collected.id, 'approval.revoked')).map((e: any) => [e.metadata.reason, e.metadata.revokedCredentialIds]))
      .toEqual([['TASK_TERMINAL', [issuedId]]]);
    const lapsed = await approvalRow(uncollected.id);
    expect([lapsed.status, lapsed.lapse_reason]).toEqual(['lapsed', 'TASK_TERMINAL']);
    // The target Connector's own credential, which no request issued, is untouched.
    expect((await pool.query('SELECT revoked_at FROM principal_credentials WHERE id = $1', [target.credentialId])).rows[0].revoked_at).toBeNull();
  });
});

// ═════════════════════════════ (N) the decision notice ═════════════════════════════

describe('(N) E1085: zero approval webhooks are dispatched on filing or decide', () => {
  it("N1: a bearer-filed change dispatches ZERO approval.requested and ZERO approval.decided webhooks", async () => {
    const task = await ownerTask(OWNER, `UCR S6 N1 ${tag()}`, P1);
    const mine = await endpointFor(OWNER.principalId);
    const theirs = await endpointFor(STRANGER.principalId);
    const grantees = await endpointFor(OTHER.principalId);
    const record = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, change: { rules: [exactRule('task', [task], ['read'])] },
    });
    await approveOk(ROOT, record.id);
    expect(await deliveredTo(mine, 'approval.requested', 0)).toEqual([]);
    expect(await deliveredTo(mine, 'approval.decided', 0)).toEqual([]);
    expect(await deliveredTo(theirs, 'approval.decided', 0)).toEqual([]);
    expect(await deliveredTo(grantees, 'approval.decided', 0)).toEqual([]);
  });

  it('N2: denied and refused session-filed changes dispatch ZERO approval.decided webhooks (E1085)', async () => {
    const filer = await person('n2-filer', 'user');
    const bystander = await person('n2-bystander', 'user');
    const task = await ownerTask(filer, `UCR S6 N2 ${tag()}`, await ownerProject(filer, `UCR S6 N2 ${tag()}`));
    const record = await fileSessionOk(filer, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, change: { rules: [exactRule('task', [task], ['read'])] },
    });
    const mine = await endpointFor(filer.principalId);
    const theirs = await endpointFor(bystander.principalId);
    const refused = await decide(OTHER, record.id, 'approve');
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await approvalRow(record.id)).status).toBe('pending');
    const denied = await decide(ROOT, record.id, 'deny', { reason: 'not for this run' });
    expect(denied.status).toBe(200);
    expect(await deliveredTo(mine, 'approval.decided', 0)).toEqual([]);
    expect(await deliveredTo(theirs, 'approval.decided', 0)).toEqual([]);
  });
});

// ═════════════════════════════ (P) four-plane parity ═════════════════════════════

describe('(P) the reverted state reads the same on every plane', () => {
  it('P1: REST bearer status, REST session read and MCP status show the same revert; a stranger is answered not found on each', async () => {
    const expiresAt = soon();
    const task = await ownerTask(OWNER, `UCR S6 P1 ${tag()}`, P1);
    const record = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, change: { rules: [exactRule('task', [task], ['read'])], expiresAt },
    });
    await approveOk(ROOT, record.id);
    await waitPast(expiresAt);
    await changeRevertService.sweepChangeReverts();
    const stamp = new Date((await approvalRow(record.id)).reverted_at).toISOString();
    const bearer = await call(OWNER_CONN, 'GET', `/delegation/access-requests/${record.id}`);
    const session = await call(OWNER, 'GET', `/approvals/${record.id}`);
    expect([bearer.status, session.status]).toEqual([200, 200]);
    const brief = await mcpCall(OWNER_CONN, 'relayhall_brief_compile', { session: true });
    expect(mcpFailed(brief)).toBe(false);
    const mcp = await mcpCall(OWNER_CONN, 'relayhall_access_request', { action: 'status', approvalId: record.id });
    expect(mcpFailed(mcp)).toBe(false);
    const viewed = [bearer.json.approval, session.json.approval, JSON.parse(mcpText(mcp)).approval];
    expect(viewed.map((a: any) => [a.status, a.change?.revertedAt ?? a.revertedAt ?? null])).toEqual([
      ['approved', stamp], ['approved', stamp], ['approved', stamp],
    ]);
    // The stranger: not found on REST bearer, REST session and MCP alike.
    const strangerBearer = await call(STRANGER_CONN, 'GET', `/delegation/access-requests/${record.id}`);
    const strangerSession = await call(STRANGER, 'GET', `/approvals/${record.id}`);
    expect([strangerBearer.status, strangerSession.status]).toEqual([404, 404]);
    expect(mcpFailed(await mcpCall(STRANGER_CONN, 'relayhall_brief_compile', { session: true }))).toBe(false);
    const strangerMcp = await mcpCall(STRANGER_CONN, 'relayhall_access_request', { action: 'status', approvalId: record.id });
    expect([mcpFailed(strangerMcp), /NOT_FOUND/.test(mcpText(strangerMcp))]).toEqual([true, true]);
  });
});


// ═════════════════════════════ (R) the lifetime choice (round 2) ═════════════════════════════

async function personWithRole(label: string, role: string): Promise<Caller> {
  return person(label, role);
}

async function roleOf(principalId: string): Promise<string | null> {
  return (await pool.query('SELECT role FROM principals WHERE id = $1', [principalId])).rows[0]?.role ?? null;
}

/** A Task its Account reads, by an exact read grant (a viewer creates no Task). */
async function readableTask(owner: Caller, reader: string, title: string): Promise<string> {
  const task = await ownerTask(owner, title, P1);
  await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', $2, 'read')`,
    [reader, task]);
  return task;
}

describe('(R) the lifetime choice: filed, preselected, decided, ended (sections 5.4 and 7.4)', () => {
  it('R1: identity.role until-date: the date revert restores the previous role while the approved one is held, once', async () => {
    const viewer = await personWithRole('r1', 'viewer');
    const revertAt = soon();
    const record = await fileSessionOk(viewer, {
      targetType: 'identity.role', targetId: viewer.principalId, change: { role: 'user' }, lifetime: { choice: 'until-date', revertAt },
    });
    expect(parseJson((await approvalRow(record.id)).requested_lifetime)).toEqual({ choice: 'until-date', revertAt: new Date(revertAt).toISOString() });
    await approveOk(OPERATOR, record.id);
    expect(await roleOf(viewer.principalId)).toBe('user');
    const decided = await approvalRow(record.id);
    expect([new Date(decided.revert_at).toISOString(), parseJson(decided.applied_effect).lifetime])
      .toEqual([new Date(revertAt).toISOString(), { choice: 'until-date', revertAt: new Date(revertAt).toISOString() }]);
    await waitPast(revertAt);
    await changeRevertService.sweepChangeReverts();
    await changeRevertService.sweepChangeReverts();
    expect(await roleOf(viewer.principalId)).toBe('viewer');
    const reverted = await events(record.id, 'approval.reverted');
    expect(reverted.map((e: any) => [e.metadata.outcome, e.metadata.roleRestored, e.metadata.restoredRole])).toEqual([['restored', true, 'viewer']]);
    const audit = (await auditRows('principal.role.changed', viewer.principalId)).filter((r: any) => r.metadata.seam === 'change request revert');
    expect(audit.map((r: any) => [r.actor_handle, r.metadata.before, r.metadata.after, r.metadata.approvalId])).toEqual([['system', 'user', 'viewer', record.id]]);
  });

  it('R2: identity.role until-date: a role changed since is left as it is, and the revert records why, once', async () => {
    const viewer = await personWithRole('r2', 'viewer');
    const revertAt = soon();
    const record = await fileSessionOk(viewer, {
      targetType: 'identity.role', targetId: viewer.principalId, change: { role: 'user' }, lifetime: { choice: 'until-date', revertAt },
    });
    await approveOk(OPERATOR, record.id);
    await pool.query(`UPDATE principals SET role = 'editor' WHERE id = $1`, [viewer.principalId]);
    await waitPast(revertAt);
    await changeRevertService.sweepChangeReverts();
    await changeRevertService.sweepChangeReverts();
    expect(await roleOf(viewer.principalId)).toBe('editor');
    expect((await approvalRow(record.id)).reverted_at).not.toBeNull();
    expect((await events(record.id, 'approval.reverted')).map((e: any) => [e.metadata.outcome, e.metadata.roleRestored, e.metadata.currentRole]))
      .toEqual([['role-changed-since', false, 'editor']]);
    expect((await auditRows('principal.role.changed', viewer.principalId)).filter((r: any) => r.metadata.seam === 'change request revert')).toEqual([]);
  });

  it('R3: the filing refuses a lifetime its target does not admit, on both doors, and files nothing', async () => {
    const viewer = await personWithRole('r3', 'user');
    const task = await ownerTask(OWNER, `UCR S6 R3 ${tag()}`, P1);
    const cases: Array<[Caller | Bearer, string, Record<string, unknown>]> = [
      [OWNER_CONN, '/delegation/access-requests', { kind: 'change', targetType: 'grant.rows', granteePrincipalId: OTHER.principalId,
        change: { rules: [exactRule('task', [task], ['read'])] }, lifetime: { choice: 'keep' } }],
      [OWNER_CONN, '/delegation/access-requests', { kind: 'change', targetType: 'grant.rows', granteePrincipalId: OTHER.principalId,
        change: { rules: [exactRule('task', [task], ['read'])] }, lifetime: { choice: 'until-task' } }],
      [viewer, '/approvals/requests', { targetType: 'identity.role', targetId: viewer.principalId, change: { role: 'viewer' },
        lifetime: { choice: 'until-date', revertAt: inDays(3) } }],
      [viewer, '/approvals/requests', { targetType: 'identity.role', targetId: viewer.principalId, change: { role: 'editor' },
        lifetime: { choice: 'until-date' } }],
    ];
    const before = (await pool.query('SELECT COUNT(*)::int AS n FROM approvals')).rows[0].n;
    for (const [who, route, body] of cases) {
      const answered = await call(who, 'POST', route, { reason: REASON, ...body });
      expect({ body, got: [answered.status, answered.json?.code] }).toEqual({ body, got: [422, 'INVALID_LIFETIME'] });
    }
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM approvals')).rows[0].n).toBe(before);
  });

  const filedUntilTask = async (label: string) => {
    const task = await ownerTask(OWNER, `UCR S6 ${label} ${tag()}`, P1);
    const record = await fileOk(OWNER_CONN, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, relatedTaskId: task, lifetime: { choice: 'until-task' },
      change: { rules: [exactRule('task', [task], ['read'])], expiresAt: inDays(10) },
    });
    return { task, record };
  };

  it('R4a: the decider sees the filed lifetime preselected, on the point read and on the hub', async () => {
    const { task, record } = await filedUntilTask('R4a');
    const read = await call(ROOT, 'GET', `/approvals/${record.id}`);
    expect(read.json.decision.lifetime).toEqual({
      options: ['until-date', 'until-task'], preselected: 'until-task',
      filed: { choice: 'until-task', taskId: task, revertAt: expect.any(String) },
    });
    const hub = await call(ROOT, 'GET', '/approvals?view=hub');
    expect((hub.json.approvals ?? hub.json.items ?? []).find((a: any) => a.id === record.id)?.lifetime?.preselected).toBe('until-task');
    await call(OWNER_CONN, 'POST', `/delegation/access-requests/${record.id}/withdraw`, {});
  });

  it('R4b: the decider may only narrow the lifetime: a wider one is refused with its step-up unspent; the filed one applies', async () => {
    const { task, record } = await filedUntilTask('R4b');
    const stepUp = await stepUpService.mint(ROOT.principalId, 'approval.decide', record.id, 'password');
    const wider = await call(ROOT, 'POST', `/approvals/${record.id}/approve`, { stepUpToken: stepUp.token, lifetime: { choice: 'until-date' } });
    expect([wider.status, wider.json?.code]).toEqual([422, 'INVALID_LIFETIME']);
    expect([(await approvalRow(record.id)).status, await grantIdsOf(record.id)]).toEqual(['pending', []]);
    expect((await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [stepUp.tokenId])).rows[0].consumed_at).toBeNull();
    await approveOk(ROOT, record.id);
    expect(parseJson((await approvalRow(record.id)).applied_effect).lifetime).toMatchObject({ choice: 'until-task', taskId: task });
  });

  it("R5: a compartment decided until-task by the decider's choice is reverted at the task's terminal; one decided until-date stays", async () => {
    const task = await ownerTask(OWNER, `UCR S6 R5 ${tag()}`, P1);
    const bound = await fileOk(OWNER_CONN, {
      targetType: 'knowledge.compartment', granteePrincipalId: OTHER.principalId, relatedTaskId: task,
      change: { sourceId: SOURCE.id, projectIds: [P1], expiresAt: inDays(10) },
    });
    expect(parseJson((await approvalRow(bound.id)).requested_lifetime).choice).toBe('until-date');
    const decided = await decide(ROOT, bound.id, 'approve', { lifetime: { choice: 'until-task' } });
    expect(decided.status).toBe(200);
    const kept = await fileOk(OWNER_CONN, {
      targetType: 'knowledge.compartment', granteePrincipalId: STRANGER.principalId, relatedTaskId: task,
      change: { sourceId: SOURCE.id, projectIds: [P1], expiresAt: inDays(10) },
    });
    await approveOk(ROOT, kept.id);
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    const completed = await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'completed' }, { 'Idempotency-Key': `ucr-s6-r5-${crypto.randomUUID()}` });
    expect(completed.status).toBe(200);
    expect((await pool.query('SELECT 1 FROM knowledge_compartment_grants WHERE approval_id = $1', [bound.id])).rows).toEqual([]);
    expect((await events(bound.id, 'approval.reverted')).map((e: any) => [e.metadata.path, e.metadata.reason])).toEqual([['terminal', 'TASK_TERMINAL']]);
    expect((await pool.query('SELECT 1 FROM knowledge_compartment_grants WHERE approval_id = $1', [kept.id])).rows).toHaveLength(1);
    expect((await approvalRow(kept.id)).reverted_at).toBeNull();
  });

  it("R6: identity.role until-task: the task's terminal restores the previous role, once", async () => {
    const viewer = await personWithRole('r6', 'viewer');
    const task = await readableTask(OWNER, viewer.principalId, `UCR S6 R6 ${tag()}`);
    const record = await fileSessionOk(viewer, {
      targetType: 'identity.role', targetId: viewer.principalId, change: { role: 'user' }, relatedTaskId: task, lifetime: { choice: 'until-task' },
    });
    await approveOk(OPERATOR, record.id);
    expect(await roleOf(viewer.principalId)).toBe('user');
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    const done = await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'completed' }, { 'Idempotency-Key': `ucr-s6-r6-${crypto.randomUUID()}` });
    expect(done.status).toBe(200);
    expect(await roleOf(viewer.principalId)).toBe('viewer');
    await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'todo' }, { 'Idempotency-Key': `ucr-s6-r6-${crypto.randomUUID()}` });
    await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [task, OWNER.principalId]);
    await call(OWNER, 'PATCH', `/tasks/${task}`, { status: 'completed' }, { 'Idempotency-Key': `ucr-s6-r6-${crypto.randomUUID()}` });
    expect((await events(record.id, 'approval.reverted')).map((e: any) => [e.metadata.path, e.metadata.outcome])).toEqual([['terminal', 'restored']]);
  });

  it('R7: the lifetime field reads the same over REST and MCP: filed alike, refused alike, offered alike in the preview', async () => {
    const brief = await mcpCall(OWNER_CONN, 'relayhall_brief_compile', { session: true });
    expect(mcpFailed(brief)).toBe(false);
    const taskA = await ownerTask(OWNER, `UCR S6 R7a ${tag()}`, P1);
    const taskB = await ownerTask(OWNER, `UCR S6 R7b ${tag()}`, P1);
    const body = (task: string, lifetime: unknown) => ({
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, relatedTaskId: task, reason: REASON, lifetime,
      change: { rules: [exactRule('task', [task], ['read'])], expiresAt: inDays(7) },
    });
    const rest = await fileOk(OWNER_CONN, body(taskA, { choice: 'until-task' }));
    const viaMcp = await mcpCall(OWNER_CONN, 'relayhall_access_request', { action: 'file', kind: 'change', ...body(taskB, { choice: 'until-task' }) });
    expect(mcpFailed(viaMcp)).toBe(false);
    const mcpId = String(JSON.parse(mcpText(viaMcp)).approval.id);
    const shape = async (id: string) => { const l = parseJson((await approvalRow(id)).requested_lifetime); return [l.choice, Boolean(l.taskId), Boolean(l.revertAt)]; };
    expect(await shape(mcpId)).toEqual(await shape(rest.id));
    expect(await shape(rest.id)).toEqual(['until-task', true, true]);
    const restRefused = await call(OWNER_CONN, 'POST', '/delegation/access-requests', { kind: 'change', ...body(taskA, { choice: 'keep' }) });
    const mcpRefused = await mcpCall(OWNER_CONN, 'relayhall_access_request', { action: 'file', kind: 'change', ...body(taskB, { choice: 'keep' }) });
    expect([restRefused.status, restRefused.json?.code, mcpFailed(mcpRefused), mcpText(mcpRefused).includes('INVALID_LIFETIME')])
      .toEqual([422, 'INVALID_LIFETIME', true, true]);
    // A Project of its own, for another Account: grant.rows is requestable there.
    const fresh = await ownerProject(OWNER, `UCR S6 R7 ${tag()}`);
    const restPreview = await call(OWNER_CONN, 'GET',
      `/delegation/access-requests/preview?objectType=project&targetId=${fresh}&granteePrincipalId=${OTHER.principalId}`);
    const mcpPreview = JSON.parse(mcpText(await mcpCall(OWNER_CONN, 'relayhall_access_request',
      { action: 'preview', objectType: 'project', targetId: fresh, granteePrincipalId: OTHER.principalId })));
    const offered = (preview: any) => preview.requestable.find((entry: any) => entry.targetType === 'grant.rows')?.lifetimes;
    expect(offered(mcpPreview)).toEqual(offered(restPreview.json));
    expect(offered(restPreview.json)).toEqual({ options: ['until-date', 'until-task'], preselected: 'until-date', filed: null });
    for (const id of [rest.id, mcpId]) await call(OWNER_CONN, 'POST', `/delegation/access-requests/${id}/withdraw`, {});
  });

  it('R8: E1085 delivers non-approval task.stuck exception webhooks while blocking approval.decided webhooks', async () => {
    const filer = await person('r8-filer', 'user');
    const task = await ownerTask(filer, `UCR S6 R8 ${tag()}`, await ownerProject(filer, `UCR S6 R8 ${tag()}`));
    const record = await fileSessionOk(filer, {
      targetType: 'grant.rows', granteePrincipalId: OTHER.principalId, change: { rules: [exactRule('task', [task], ['read'])] },
    });
    const mine = await endpointFor(filer.principalId);
    await notificationEndpointService.dispatchException({ name: 'task.stuck', objectType: 'task', objectId: task, occurredAt: new Date().toISOString() });
    expect(await deliveredTo(mine, 'task.stuck', 1)).toHaveLength(1);
    await approveOk(ROOT, record.id);
    expect(await deliveredTo(mine, 'approval.decided', 0)).toEqual([]);
  });
});
