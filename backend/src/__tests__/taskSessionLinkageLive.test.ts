/**
 * Cards dac2ca71 / 5854f0d6 — the session-to-Task linkage (telemetry design v3
 * section 4, owner ruling E961 with TQ2 A, TQ4 A and TQ5 A; migration 201),
 * measured against a REAL PostgreSQL through the PRODUCTION MCP server
 * (`POST /mcp`, real `tools/call`) and the PRODUCTION routers.
 *
 * WHAT IS MEASURED, by describe block:
 *  mcp door        a Connector's successful Task read links its MCP session as
 *                  mcp_read; a board write upgrades it to mcp_write; a refused
 *                  call on a Task it cannot read links nothing;
 *  envelope door   (M-LINK-1) a Connector's 1.2 correlation.task_ids keep only
 *                  the Tasks its selector covers — another Account's PUBLIC Task
 *                  and a missing id are dropped silently, BEFORE the policy, so
 *                  the stored payload and its hash cover the admitted id only;
 *                  a bound Agent keeps only its own bound Task;
 *  reads           (M-LINK-2, M-LINK-3) session-activity and /:id/sessions:
 *                  the Task gate omits an unreadable Task; another Account's
 *                  sessions on a Task shared with it are omitted entirely; the
 *                  same Account without services:read sees counts with `hidden`
 *                  and null spend; GET /telemetry/sessions names linkedTasks;
 *  re-parenting    the key carries the write-time Account: a moved Connector
 *                  keeps both segments, each Account sees its own;
 *  retention       the sweep removes expired links with its own receipt class;
 *  health          (M-FRAME-1) a collector refusal and an undeclared product
 *                  degrade adapter health; GET /telemetry/adapter-health lists a
 *                  registry Connector that has written nothing; a declared
 *                  not-configured collector reads not-collected and degrades
 *                  nothing, and a silent collector and an old quota error age
 *                  out (card 802d42a3, E1216).
 *
 * NEVER SKIPS. Without RELAYHALL_TEST_DB_URL it throws, and it refuses a
 * deployment database: this suite writes. Load database/init.sql into a
 * disposable database, run npm run migrate, and point the URL at it.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the session-to-Task links are read back through the '
    + 'production routers, so this suite never skips. Load database/init.sql into a disposable database, run '
    + 'npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The session-linkage suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 21).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { resetTelemetryPepperCache, telemetrySessionReference } = require('../utils/telemetryPepper');
const { sessionTaskLinkService } = require('../services/SessionTaskLinkService');
const { telemetryRetentionService } = require('../services/TelemetryRetentionService');
const { canonicalPayloadHash } = require('../utils/telemetryEnvelopeValidator');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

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

interface Caller { principalId: string; headers: Record<string, string> }
interface Answer { status: number; json: any; cacheControl: string | null }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, cacheControl: response.headers.get('cache-control') };
}

async function mcp(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await response.text());
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const SYSTEM_ACTOR = { handle: 'task-session-linkage-suite', authMethod: 'system' as const };
const MCP_SCOPES = ['tasks:read', 'tasks:write', 'principals:read', 'reports:read', 'reports:write'];

interface Tenant { accountId: string; reader: Caller; projectId: string }
interface Writer { principalId: string; token: string; displayName: string; headers: Record<string, string> }

async function makeTenant(label: string): Promise<Tenant> {
  const account = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', 'user') RETURNING id`,
    [`tsl-${label}-${tag()}`, `Session linkage suite ${label}`],
  );
  const accountId = String(account.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: accountId });
  const reader = { principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
  const project = await call(reader, 'POST', '/projects', { name: `Session linkage suite ${label} ${tag()}` });
  expect(project.status).toBe(201);
  return { accountId, reader, projectId: String(project.json.project.id) };
}

async function makeConnector(accountId: string, displayName: string, opts: {
  tier?: 'presence' | 'full' | 'none'; products?: string[]; scopes?: string[]; transport?: 'mcp' | 'api' | 'any';
} = {}): Promise<Writer> {
  const principal = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $2, 'active', $3, 'Session linkage suite connector', $4::jsonb) RETURNING id`,
    [`tsl-connector-${tag()}`, displayName, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(principal.rows[0].id);
  const descriptor = { telemetry: { tier: opts.tier ?? 'full', products: opts.products ?? ['antigravity'] } };
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $2, 'Session linkage suite', 'connector', 'published', $3, 1) RETURNING id`,
    [`tsl-conn-${tag()}`, displayName, principalId],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
     VALUES ($1, 1, $2::jsonb, $3, NULL)`,
    [String(service.rows[0].id), JSON.stringify(descriptor),
      crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')],
  );
  const issued = await principalService.issueCredential(
    { principalId, scopes: opts.scopes ?? MCP_SCOPES, transport: opts.transport ?? 'mcp' }, SYSTEM_ACTOR);
  return { principalId, token: issued.fullKey, displayName, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function makeAgent(connector: Writer, taskId: string, scopes: string[]): Promise<Writer> {
  const row = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, role, status, parent_principal_id, bound_task_id,
                             bound_task_role, own_expression, source_tag)
     VALUES ('agent', $1, 'Session linkage agent', NULL, 'active', $2, $3, 'implementer', $4::jsonb, $5)
     RETURNING id`,
    [`tsl-agent-${tag()}`, connector.principalId, taskId, JSON.stringify({ scopes, objects: 'parent' }), `agent-mint:tsl-${tag()}`],
  );
  const principalId = String(row.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'api' }, SYSTEM_ACTOR);
  return { principalId, token: issued.fullKey, displayName: 'Session linkage agent', headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function makeTask(owner: Tenant, title: string): Promise<string> {
  const created = await call(owner.reader, 'POST', '/tasks',
    { title, description: 'Session linkage suite', status: 'todo', project: owner.projectId });
  expect(created.status).toBe(201);
  return String(created.json?.task?.id);
}

interface LinkRow {
  task_id: string; account_id: string; connector_id: string; agent_id: string | null;
  source_product: string; session_ref: string; link_source: string; last_write_at: Date | null;
}

async function linksOf(taskId: string): Promise<LinkRow[]> {
  return (await pool.query(
    `SELECT task_id::text, account_id::text, connector_id::text, agent_id::text, source_product, session_ref,
            link_source, last_write_at
       FROM session_task_links WHERE task_id = $1 ORDER BY id`, [taskId])).rows;
}

/** The fire-and-forget MCP door, settled: wait until the predicate holds. */
async function settle<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let attempt = 0; attempt < 80 && !done(value); attempt += 1) {
    await sleep(75);
    value = await read();
  }
  return value;
}

/** One native envelope, with the per-principal receiver interval cleared first (a fixture, not a bypass under test). */
async function postEvent(who: Writer, envelope: Record<string, unknown>): Promise<Answer> {
  await pool.query('DELETE FROM telemetry_rate_limits WHERE principal_id = $1', [who.principalId]);
  return call({ principalId: who.principalId, headers: who.headers }, 'POST', '/telemetry/events', envelope);
}

const agyEnvelope = (eventId: string, conversation: string, taskIds: string[]) => ({
  schema_version: 'rh.ai.telemetry/1.2',
  event_id: eventId,
  occurred_at: new Date().toISOString(),
  source: { product: 'antigravity', adapter: 'antigravity-transcript', mechanism: 'push' },
  correlation: { session_id: conversation, task_ids: taskIds },
  kind: 'model_call',
  phase: 'completed',
  model: { provider: 'google', resolved: 'gemini-4-argon-high', operation: 'chat' },
  usage: { input_tokens: 100, cached_read_tokens: 40, output_tokens: 10, requests: 1 },
});

let A: Tenant;
let B: Tenant;
let ALPHA: Writer;   // Account A, MCP, no services:read
let LABELER: Writer; // Account A, MCP, + services:read
let ANTI: Writer;    // Account A, REST envelope writer (antigravity), telemetry:write
let BRAVO: Writer;   // Account B, MCP

beforeAll(async () => {
  resetTelemetryPepperCache();
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  server.keepAliveTimeout = 0;
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);

  A = await makeTenant('alpha');
  B = await makeTenant('bravo');
  ALPHA = await makeConnector(A.accountId, `Linkage Alpha ${tag()}`, { tier: 'presence', products: ['claude-code'] });
  LABELER = await makeConnector(A.accountId, `Linkage Labeler ${tag()}`,
    { tier: 'presence', products: ['claude-code'], scopes: [...MCP_SCOPES, 'services:read'] });
  ANTI = await makeConnector(A.accountId, `Linkage Antigravity ${tag()}`,
    { tier: 'full', products: ['antigravity'], scopes: ['telemetry:write', 'tasks:read'], transport: 'api' });
  BRAVO = await makeConnector(B.accountId, `Linkage Bravo ${tag()}`, { tier: 'presence', products: ['claude-code'] });
  for (const caller of [ALPHA, LABELER, BRAVO]) {
    const answer = await mcp(caller.token, 'relayhall_brief_compile', { session: true });
    expect(answer.isError).toBe(false);
  }
});

afterAll(async () => {
  try {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    await pool.end();
  }
});

// ═════════════════════════════ the MCP door ══════════════════════════════════

describe('the MCP door links a session to the Task it read or wrote', () => {
  it('a successful Task read links mcp_read; a board write upgrades the SAME row to mcp_write', async () => {
    const taskId = await makeTask(A, `Linked by MCP ${tag()}`);
    expect((await mcp(ALPHA.token, 'relayhall_task_get', { task: taskId })).isError).toBe(false);
    const read = await settle(() => linksOf(taskId), (rows) => rows.length > 0);
    expect(read.map((r) => [r.account_id, r.connector_id, r.agent_id, r.source_product, r.link_source]))
      .toEqual([[A.accountId, ALPHA.principalId, null, 'mcp', 'mcp_read']]);
    expect(read[0].session_ref).toMatch(/^rhp_[A-Za-z0-9_-]{27}$/);
    expect(read[0].last_write_at).toBeNull();

    const appended = await mcp(ALPHA.token, 'relayhall_task_stream_append',
      { task: taskId, content: `linkage suite note ${tag()}`, idempotencyKey: `tsl-${crypto.randomUUID()}` });
    expect(appended.isError).toBe(false);
    const written = await settle(() => linksOf(taskId), (rows) => rows[0]?.link_source === 'mcp_write');
    expect(written.map((r) => [r.session_ref, r.link_source])).toEqual([[read[0].session_ref, 'mcp_write']]);
    expect(written[0].last_write_at).not.toBeNull();
  });

  it('a call refused on a Task the caller cannot read links nothing', async () => {
    const foreign = await makeTask(B, `Not Alpha's ${tag()}`);
    expect((await mcp(ALPHA.token, 'relayhall_task_get', { task: foreign })).isError).toBe(true);
    await sleep(600);
    expect(await linksOf(foreign)).toEqual([]);
  });
});

// ══════════════════════════ the envelope door ════════════════════════════════

describe('M-LINK-1: the envelope door keeps only the Tasks the writer may attribute', () => {
  it('a Connector keeps its own Account\'s Task and drops another Account\'s PUBLIC Task and a missing id — before the policy', async () => {
    const own = await makeTask(A, `Antigravity worked here ${tag()}`);
    const publicForeign = await makeTask(B, `Public elsewhere ${tag()}`);
    await pool.query("UPDATE tasks SET visibility = 'public' WHERE id = $1", [publicForeign]);
    const missing = crypto.randomUUID();
    const conversation = `conv-${tag()}`;
    const answer = await postEvent(ANTI, agyEnvelope(`agy:${conversation}:step:1`, conversation, [own, publicForeign, missing]));
    expect(answer.status).toBe(200);
    expect(answer.json.accepted).toBe(true);
    // No per-id answer: the response names no Task at all.
    expect(JSON.stringify(answer.json)).not.toContain(publicForeign);
    expect(JSON.stringify(answer.json)).not.toContain(missing);

    const stored = await pool.query(
      `SELECT payload, payload_hash, session_ref FROM session_events
        WHERE connector_id = $1 AND source_event_id = $2`, [ANTI.principalId, `agy:${conversation}:step:1`]);
    expect(stored.rows).toHaveLength(1);
    const payload = stored.rows[0].payload;
    // The stored record — and therefore its hash — carries the ADMITTED id only.
    expect(payload.correlation.task_ids).toEqual([own]);
    expect(stored.rows[0].payload_hash).toBe(canonicalPayloadHash(payload));
    expect(JSON.stringify(payload)).not.toContain(publicForeign);

    const links = await linksOf(own);
    expect(links.map((r) => [r.account_id, r.connector_id, r.source_product, r.session_ref, r.link_source]))
      .toEqual([[A.accountId, ANTI.principalId, 'antigravity', stored.rows[0].session_ref, 'envelope_correlation']]);
    expect(await linksOf(publicForeign)).toEqual([]);
  });

  it('a bound Agent keeps ONLY its own bound Task, even beside another Task its Account owns', async () => {
    const bound = await makeTask(A, `Bound task ${tag()}`);
    const sibling = await makeTask(A, `Sibling task ${tag()}`);
    const agent = await makeAgent(ANTI, bound, ['telemetry:write', 'tasks:read']);
    const conversation = `conv-agent-${tag()}`;
    const answer = await postEvent(agent, agyEnvelope(`agy:${conversation}:step:1`, conversation, [sibling, bound]));
    expect([answer.status, answer.json?.accepted]).toEqual([200, true]);
    const stored = await pool.query(
      `SELECT payload FROM session_events WHERE agent_id = $1 AND source_event_id = $2`,
      [agent.principalId, `agy:${conversation}:step:1`]);
    expect(stored.rows[0].payload.correlation.task_ids).toEqual([bound]);
    expect((await linksOf(bound)).map((r) => [r.agent_id, r.link_source])).toEqual([[agent.principalId, 'envelope_correlation']]);
    expect(await linksOf(sibling)).toEqual([]);
  });

  it('an envelope whose every claimed id is refused stores the event with NO task_ids and links nothing', async () => {
    const foreign = await makeTask(B, `Private elsewhere ${tag()}`);
    const conversation = `conv-none-${tag()}`;
    const answer = await postEvent(ANTI, agyEnvelope(`agy:${conversation}:step:1`, conversation, [foreign]));
    expect([answer.status, answer.json?.accepted]).toEqual([200, true]);
    const stored = await pool.query(
      `SELECT payload FROM session_events WHERE connector_id = $1 AND source_event_id = $2`,
      [ANTI.principalId, `agy:${conversation}:step:1`]);
    expect(stored.rows[0].payload.correlation).not.toHaveProperty('task_ids');
    expect(await linksOf(foreign)).toEqual([]);
  });
});

// ═══════════════════════════════ the reads ═══════════════════════════════════

describe('M-LINK-2 / M-LINK-3: the two read gates', () => {
  let shared: string;
  let alphaSessionRef: string;

  beforeAll(async () => {
    shared = await makeTask(A, `Shared across Accounts ${tag()}`);
    // B's Account may READ A's Task (a grant), and B's own Connector works it.
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'task', $2, 'read'), ('principal', $3, 'task', $2, 'read')`,
      [B.accountId, shared, BRAVO.principalId]);
    expect((await mcp(LABELER.token, 'relayhall_task_get', { task: shared })).isError).toBe(false);
    expect((await mcp(BRAVO.token, 'relayhall_task_get', { task: shared })).isError).toBe(false);
    const rows = await settle(() => linksOf(shared), (r) => r.length >= 2);
    expect(rows.map((r) => r.account_id).sort()).toEqual([A.accountId, B.accountId].sort());
    alphaSessionRef = rows.find((r) => r.account_id === A.accountId)!.session_ref;
  });

  it('the owner Account sees its OWN session in full; the shared Account sees none of A\'s and only its own', async () => {
    const own = await call(A.reader, 'GET', `/tasks/session-activity?ids=${shared}`);
    expect(own.status).toBe(200);
    expect(own.cacheControl).toBe('no-store');
    expect(own.json.staleAfterMs).toBe(540_000);
    const row = own.json.activity[0];
    expect([row.taskId, row.activeCount, row.state, row.needsAttention]).toEqual([shared, 1, 'active', false]);
    expect(row.sessions).toHaveLength(1);
    expect(row.sessions[0]).toMatchObject({
      sessionRef: alphaSessionRef, connectorId: LABELER.principalId, sourceProduct: 'mcp', state: 'active',
      by: { kind: 'connector', label: LABELER.displayName }, linkSource: 'mcp_read',
    });
    expect(JSON.stringify(own.json)).not.toContain(BRAVO.principalId);

    // TQ5 A: B reads the Task, but A's session is omitted entirely — not hidden, not counted.
    const other = await call(B.reader, 'GET', `/tasks/session-activity?ids=${shared}`);
    expect(other.status).toBe(200);
    const theirs = other.json.activity[0];
    expect([theirs.taskId, theirs.activeCount, theirs.sessions.length]).toEqual([shared, 1, 1]);
    expect(theirs.sessions[0].connectorId).toBe(BRAVO.principalId);
    expect(JSON.stringify(other.json)).not.toContain(LABELER.principalId);
    expect(JSON.stringify(other.json)).not.toContain(alphaSessionRef);
  });

  it('the same Account WITHOUT services:read sees counts and times, never who, refs or spend (over MCP)', async () => {
    const coarse = await mcp(ALPHA.token, 'relayhall_task_session_activity_list', { ids: [shared], response_format: 'detailed' });
    expect(coarse.isError).toBe(false);
    const row = JSON.parse(coarse.text).activity[0];
    expect([row.activeCount, row.state]).toEqual([1, 'active']);
    expect(row.sessions[0]).toMatchObject({
      sessionRef: null, connectorId: null, by: { kind: 'hidden', label: null }, models: [], allTokens: null, cost: [],
    });
    expect(row.totals).toMatchObject({ allTokens: null, models: [], cost: [] });
    expect(coarse.text).not.toContain(LABELER.principalId);
    expect(coarse.text).not.toContain(alphaSessionRef);

    const detailed = await mcp(LABELER.token, 'relayhall_task_session_activity_list', { ids: [shared], response_format: 'detailed' });
    expect(JSON.parse(detailed.text).activity[0].sessions[0].by).toEqual({ kind: 'connector', label: LABELER.displayName });
  });

  it('an unreadable Task is omitted from session-activity and is a 404 on /:id/sessions, exactly as a missing one', async () => {
    const hidden = await makeTask(B, `Hidden from A ${tag()}`);
    const missing = crypto.randomUUID();
    const answer = await call(A.reader, 'GET', `/tasks/session-activity?ids=${hidden},${missing},${shared}`);
    expect(answer.json.activity.map((r: any) => r.taskId)).toEqual([shared]);
    const point = await call(A.reader, 'GET', `/tasks/${hidden}/sessions`);
    const absent = await call(A.reader, 'GET', `/tasks/${missing}/sessions`);
    expect([point.status, point.json?.code]).toEqual([absent.status, absent.json?.code]);
    expect(point.status).toBe(404);
  });

  it('GET /tasks/{id}/sessions pages the Task\'s own-Account sessions with totals', async () => {
    const list = await call(A.reader, 'GET', `/tasks/${shared}/sessions?limit=1&offset=0`);
    expect(list.status).toBe(200);
    expect(list.json).toMatchObject({ taskId: shared, total: 1, limit: 1, offset: 0, nextOffset: null, activeCount: 1 });
    expect(list.json.sessions.map((s: any) => s.sessionRef)).toEqual([alphaSessionRef]);
    const bad = await call(A.reader, 'GET', `/tasks/${shared}/sessions?limit=0`);
    expect([bad.status, bad.json.code]).toEqual([400, 'INVALID_TASK_SESSIONS_QUERY']);
    const tool = await mcp(LABELER.token, 'relayhall_task_sessions_get', { task: shared });
    expect(tool.isError).toBe(false);
    expect(tool.text).toContain('1 linked session');
  });

  it('GET /telemetry/sessions names the linked Task on the session row, for a viewer who may read it', async () => {
    const page = await call(A.reader, 'GET', `/telemetry/sessions?connectorId=${LABELER.principalId}&includeShort=true`);
    expect(page.status).toBe(200);
    const session = page.json.sessions.find((s: any) => s.sessionRef === alphaSessionRef);
    expect(session).toBeDefined();
    expect(session.linkedTasks).toContain(shared);
  });

  it('linkedTasks applies the Task gate: a Task leaves the list once the viewer loses read on it', async () => {
    // Review R1 N1: the link stays (it is the writer's history); what the viewer is SHOWN is cut by Task read.
    const taskId = await makeTask(A, `Linked then revoked ${tag()}`);
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'task', $2, 'read'), ('principal', $3, 'task', $2, 'read')`,
      [B.accountId, taskId, BRAVO.principalId]);
    expect((await mcp(BRAVO.token, 'relayhall_task_get', { task: taskId })).isError).toBe(false);
    const rows = await settle(() => linksOf(taskId), (r) => r.length > 0);
    expect(rows.map((r) => [r.account_id, r.connector_id])).toEqual([[B.accountId, BRAVO.principalId]]);
    const linkedFor = async (): Promise<string[]> => {
      const page = await call(B.reader, 'GET', `/telemetry/sessions?connectorId=${BRAVO.principalId}&includeShort=true`);
      expect(page.status).toBe(200);
      const session = page.json.sessions.find((s: any) => s.sessionRef === rows[0].session_ref);
      expect(session).toBeDefined();
      return session.linkedTasks;
    };
    expect(await linkedFor()).toContain(taskId);

    await pool.query(
      "DELETE FROM grants WHERE grantee_type = 'principal' AND grantee_id = $1 AND resource_type = 'task' AND resource_id = $2",
      [B.accountId, taskId]);
    // The link row is unchanged; only the viewer's Task read went.
    expect((await linksOf(taskId)).length).toBe(1);
    expect(await linkedFor()).not.toContain(taskId);
    expect((await call(B.reader, 'GET', `/tasks/${taskId}/sessions`)).status).toBe(404);
  });

  it('the activity read refuses more than 100 ids and a malformed id', async () => {
    const many = Array.from({ length: 101 }, () => crypto.randomUUID()).join(',');
    expect((await call(A.reader, 'GET', `/tasks/session-activity?ids=${many}`)).status).toBe(400);
    expect((await call(A.reader, 'GET', '/tasks/session-activity?ids=not-a-uuid')).status).toBe(400);
  });

  it('lastTaskActivityAt & isFocusedTask: single-session handoff flips >3s across mcp_write and envelope_correlation, <=3s keeps parallel focus, and TQ5 isolates other Accounts', async () => {
    const taskA = await makeTask(A, `Focus A ${tag()}`);
    const taskB = await makeTask(A, `Focus B ${tag()}`);
    const taskC = await makeTask(A, `Corr C ${tag()}`);
    const taskD = await makeTask(A, `Corr D ${tag()}`);
    const taskE = await makeTask(A, `Corr E ${tag()}`);

    const sessionHandoff = telemetrySessionReference('claude-code', { conversation_id: `handoff-${tag()}` });
    const sessionCorr = telemetrySessionReference('codex', { conversation_id: `corr-${tag()}` });
    const t0 = new Date(Date.now() - 20_000);
    const tWithin3s = new Date(t0.getTime() + 8_000);
    const t1 = new Date(t0.getTime() + 10_000);

    const bindingA = { accountId: A.accountId, connectorId: ALPHA.principalId, agentId: null };
    await sessionTaskLinkService.linkMcp({
      binding: bindingA, sourceProduct: 'claude-code', sessionRef: sessionHandoff, taskId: taskA, write: true, observedAt: t0,
    });
    await sessionTaskLinkService.linkMcp({
      binding: bindingA, sourceProduct: 'claude-code', sessionRef: sessionHandoff, taskId: taskB, write: true, observedAt: t1,
    });

    // Uniform focus-window rule across envelope_correlation: >3s behind newest global event (taskD at t1) drops
    // taskC (t0) to isFocusedTask: false, while <=3s (taskE at t1 - 2s) keeps parallel focus.
    await sessionTaskLinkService.linkEnvelope({
      binding: bindingA, sourceProduct: 'codex', sessionRef: sessionCorr, taskIds: [taskC, taskD], observedAt: t0,
    });
    await sessionTaskLinkService.linkEnvelope({
      binding: bindingA, sourceProduct: 'codex', sessionRef: sessionCorr, taskIds: [taskE], observedAt: tWithin3s,
    });
    await sessionTaskLinkService.linkEnvelope({
      binding: bindingA, sourceProduct: 'codex', sessionRef: sessionCorr, taskIds: [taskD], observedAt: t1,
    });

    // TQ5 isolation: Account B touching a shared task later with the same sessionRef must NOT defocus A's taskB.
    await sessionTaskLinkService.linkMcp({
      binding: { accountId: B.accountId, connectorId: ALPHA.principalId, agentId: null },
      sourceProduct: 'claude-code', sessionRef: sessionHandoff, taskId: shared, write: true, observedAt: new Date(t1.getTime() + 10_000),
    });

    const act = await call(A.reader, 'GET', `/tasks/session-activity?ids=${taskA},${taskB},${taskC},${taskD},${taskE}`);
    expect(act.status).toBe(200);
    expect(act.json.staleAfterMs).toBe(540_000);
    const byId = new Map<string, any>(act.json.activity.map((r: any) => [r.taskId, r]));
    expect(byId.get(taskA).sessions[0]).toMatchObject({
      lastTaskActivityAt: t0.toISOString(),
      isFocusedTask: false,
    });
    expect(byId.get(taskB).sessions[0]).toMatchObject({
      lastTaskActivityAt: t1.toISOString(),
      isFocusedTask: true,
    });
    expect(byId.get(taskC).sessions[0]).toMatchObject({
      linkSource: 'envelope_correlation',
      lastTaskActivityAt: t0.toISOString(),
      isFocusedTask: false,
    });
    expect(byId.get(taskD).sessions[0]).toMatchObject({
      linkSource: 'envelope_correlation',
      lastTaskActivityAt: t1.toISOString(),
      isFocusedTask: true,
    });
    expect(byId.get(taskE).sessions[0]).toMatchObject({
      linkSource: 'envelope_correlation',
      lastTaskActivityAt: tWithin3s.toISOString(),
      isFocusedTask: true,
    });

    const detailA = await call(A.reader, 'GET', `/tasks/${taskA}/sessions`);
    expect(detailA.status).toBe(200);
    expect(detailA.json.sessions[0]).toMatchObject({
      lastTaskActivityAt: t0.toISOString(),
      isFocusedTask: false,
    });

    const detailC = await call(A.reader, 'GET', `/tasks/${taskC}/sessions`);
    expect(detailC.status).toBe(200);
    expect(detailC.json.sessions[0]).toMatchObject({
      lastTaskActivityAt: t0.toISOString(),
      isFocusedTask: false,
    });
  });
});

// ═══════════════════════════════ re-parenting ════════════════════════════════

describe('the key carries the write-time Account (BL-6)', () => {
  it('a re-parented Connector keeps the old Account\'s segment under the old Account; each Account sees its own', async () => {
    const taskId = await makeTask(A, `Reparented ${tag()}`);
    const sessionRef = telemetrySessionReference('mcp', { conversation_id: `reparent-${tag()}` });
    const at = new Date();
    await sessionTaskLinkService.linkMcp({
      binding: { accountId: A.accountId, connectorId: ALPHA.principalId, agentId: null },
      sourceProduct: 'mcp', sessionRef, taskId, write: false, observedAt: at,
    });
    await sessionTaskLinkService.linkMcp({
      binding: { accountId: B.accountId, connectorId: ALPHA.principalId, agentId: null },
      sourceProduct: 'mcp', sessionRef, taskId, write: true, observedAt: new Date(at.getTime() + 1000),
    });
    const rows = await linksOf(taskId);
    expect(rows.map((r) => [r.account_id, r.link_source]).sort()).toEqual([[A.accountId, 'mcp_read'], [B.accountId, 'mcp_write']].sort());
    const aView = await sessionTaskLinkService.linksForTasks({ kind: 'account', accountId: A.accountId }, [taskId], 50);
    expect(aView.links.get(taskId)!.map((l: any) => [l.accountId, l.linkSource])).toEqual([[A.accountId, 'mcp_read']]);
    const rootView = await sessionTaskLinkService.linksForTasks({ kind: 'root' }, [taskId], 50);
    // Root sees ONE merged session across both segments, at its strongest link.
    expect(rootView.links.get(taskId)!.map((l: any) => [l.sessionRef, l.linkSource])).toEqual([[sessionRef, 'mcp_write']]);
  });

  it('the upsert never DOWNGRADES a link and keeps the earliest first link', async () => {
    const taskId = await makeTask(A, `Upgrade only ${tag()}`);
    const sessionRef = telemetrySessionReference('mcp', { conversation_id: `upgrade-${tag()}` });
    const binding = { accountId: A.accountId, connectorId: ALPHA.principalId, agentId: null };
    const t0 = new Date(Date.now() - 60_000);
    await sessionTaskLinkService.linkMcp({ binding, sourceProduct: 'mcp', sessionRef, taskId, write: true, observedAt: t0 });
    await sessionTaskLinkService.linkMcp({ binding, sourceProduct: 'mcp', sessionRef, taskId, write: false, observedAt: new Date() });
    const row = (await pool.query('SELECT link_source, first_linked_at, last_linked_at FROM session_task_links WHERE task_id = $1', [taskId])).rows[0];
    expect(row.link_source).toBe('mcp_write');
    expect(new Date(row.first_linked_at).getTime()).toBe(t0.getTime());
    expect(new Date(row.last_linked_at).getTime()).toBeGreaterThan(t0.getTime());
  });
});

// ═══════════════════════════════ retention ═══════════════════════════════════

describe('M-LINK-3: retention sweeps the links as their own receipt class', () => {
  it('an expired link is removed with a session_task_links receipt; a fresh one stays', async () => {
    const taskId = await makeTask(A, `Retention ${tag()}`);
    const binding = { accountId: A.accountId, connectorId: ALPHA.principalId, agentId: null };
    const old = telemetrySessionReference('mcp', { conversation_id: `old-${tag()}` });
    const fresh = telemetrySessionReference('mcp', { conversation_id: `fresh-${tag()}` });
    await sessionTaskLinkService.linkMcp({ binding, sourceProduct: 'mcp', sessionRef: old, taskId, write: false, observedAt: new Date(Date.now() - 400 * 86_400_000) });
    await sessionTaskLinkService.linkMcp({ binding, sourceProduct: 'mcp', sessionRef: fresh, taskId, write: false, observedAt: new Date() });
    const outcome = await telemetryRetentionService.sweep(new Date());
    const receipt = outcome.receipts.find((r: any) => r.payloadClass === 'session_task_links');
    expect(receipt).toBeDefined();
    expect(receipt.removed).toBeGreaterThanOrEqual(1);
    expect((await linksOf(taskId)).map((r) => r.session_ref)).toEqual([fresh]);
    const stored = await pool.query('SELECT payload_class FROM session_retention_receipts WHERE receipt_id = $1', [receipt.receiptId]);
    expect(stored.rows[0].payload_class).toBe('session_task_links');
  });
});

// ═════════════════════════════ adapter health ════════════════════════════════

describe('M-FRAME-1: adapter and collector health are honest', () => {
  it('an undeclared product degrades the native row with TELEMETRY_PRODUCT_NOT_DECLARED, and a later clean event keeps lastErrorCode', async () => {
    const refused = await postEvent(ANTI, { ...agyEnvelope(`undeclared-${tag()}`, `c-${tag()}`, []), source: { product: 'hermes', adapter: 'native' } });
    expect([refused.status, refused.json.code]).toEqual([403, 'TELEMETRY_PRODUCT_NOT_DECLARED']);
    const health = await call(A.reader, 'GET', '/telemetry/adapter-health');
    expect(health.status).toBe(200);
    const mine = health.json.connectors.find((c: any) => c.connectorId === ANTI.principalId);
    const native = mine.adapters.find((a: any) => a.source === 'native-envelope');
    expect([native.status, native.reasonCode, native.lastErrorCode]).toEqual(['degraded', 'TELEMETRY_PRODUCT_NOT_DECLARED', 'TELEMETRY_PRODUCT_NOT_DECLARED']);

    const conversation = `clean-${tag()}`;
    expect((await postEvent(ANTI, agyEnvelope(`agy:${conversation}:step:1`, conversation, []))).status).toBe(200);
    const after = (await call(A.reader, 'GET', '/telemetry/adapter-health')).json.connectors
      .find((c: any) => c.connectorId === ANTI.principalId).adapters.find((a: any) => a.source === 'native-envelope');
    expect([after.status, after.reasonCode, after.lastErrorCode]).toEqual(['healthy', null, 'TELEMETRY_PRODUCT_NOT_DECLARED']);
  });

  it('a collector refusal health envelope degrades its product; a clean cycle of ANOTHER product does not mask it', async () => {
    const health = (code: string | null, product: string) => ({
      schema_version: 'rh.ai.telemetry/1.0',
      event_id: `collector:${product}:${tag()}`,
      occurred_at: new Date().toISOString(),
      source: { product, adapter: 'relayhall-connector', adapter_version: '1.0.0', mechanism: 'push' },
      kind: 'health',
      phase: code ? 'failed' : 'completed',
      outcome: code ? { status: 'error', error_type: `connector.collector.refused.${code}` } : { status: 'ok', error_type: 'connector.collector.cycle' },
    });
    const collector = await makeConnector(A.accountId, `Linkage Collector ${tag()}`,
      { tier: 'full', products: ['codex', 'claude-code'], scopes: ['telemetry:write'], transport: 'api' });
    expect((await postEvent(collector, health('BINARY_UNAVAILABLE', 'codex'))).status).toBe(200);
    expect((await postEvent(collector, health(null, 'claude-code'))).status).toBe(200);
    const row = (await call(A.reader, 'GET', '/telemetry/adapter-health')).json.connectors
      .find((c: any) => c.connectorId === collector.principalId).adapters.find((a: any) => a.source === 'collector');
    expect([row.status, row.reasonCode]).toEqual(['degraded', 'BINARY_UNAVAILABLE']);
    expect(row.products.codex).toMatchObject({ status: 'degraded', reasonCode: 'BINARY_UNAVAILABLE', lastErrorCode: 'BINARY_UNAVAILABLE' });
    expect(row.products['claude-code']).toMatchObject({ status: 'healthy', reasonCode: null });
    expect(row.counts['rejected.BINARY_UNAVAILABLE']).toBe(1);
    // Recovery: once codex is clean too, the row is healthy and reason_code clears; the last error stays named.
    expect((await postEvent(collector, health(null, 'codex'))).status).toBe(200);
    const healed = (await call(A.reader, 'GET', '/telemetry/adapter-health')).json.connectors
      .find((c: any) => c.connectorId === collector.principalId).adapters.find((a: any) => a.source === 'collector');
    expect([healed.status, healed.reasonCode, healed.products.codex.lastErrorCode]).toEqual(['healthy', null, 'BINARY_UNAVAILABLE']);
  });

  // Card 802d42a3 (E1216): the declared "quota not collected" state, and stale collector rows ageing out.
  const collectorHealth = (product: string, outcome: Record<string, string>) => ({
    schema_version: 'rh.ai.telemetry/1.0',
    event_id: `collector:${product}:${tag()}`,
    occurred_at: new Date().toISOString(),
    source: { product, adapter: 'relayhall-connector', adapter_version: '1.0.0', mechanism: 'push' },
    kind: 'health',
    phase: outcome.status === 'ok' ? 'completed' : 'failed',
    outcome,
  });
  const NOT_CONFIGURED = { status: 'ok', error_type: 'connector.collector.not_configured' };
  const REFUSED = { status: 'error', error_type: 'connector.collector.refused.QUOTA_WINDOWS_UNAVAILABLE' };
  const connectorHealth = async (id: string) => (await call(A.reader, 'GET', '/telemetry/adapter-health')).json.connectors
    .find((c: any) => c.connectorId === id);
  const insertQuotaError = (connectorId: string, checkedAt: Date) => pool.query(
    `INSERT INTO usage_quota_snapshots (account_id, connector_id, provider, provider_account_id, observed_at, snapshot)
     VALUES ($1, $2, 'claude-code', $3, $4, $5::jsonb)`,
    [A.accountId, connectorId, `acct-${tag()}`, checkedAt,
      JSON.stringify({ status: 'reported', errorCode: 'quota-windows-unavailable', checkedAt: checkedAt.toISOString() })]);

  it('a declared not-configured collector reads not-collected, degrades nothing, and its old quota error stops counting', async () => {
    const off = await makeConnector(A.accountId, `Linkage Quota Off ${tag()}`,
      { tier: 'full', products: ['claude-code'], scopes: ['telemetry:write'], transport: 'api' });
    expect((await postEvent(off, collectorHealth('claude-code', REFUSED))).status).toBe(200);
    await insertQuotaError(off.principalId, new Date());
    const before = await connectorHealth(off.principalId);
    expect([before.status, before.quotaCollection]).toEqual(['degraded', 'collected']);
    expect(before.quotas).toHaveLength(1);

    expect((await postEvent(off, collectorHealth('claude-code', NOT_CONFIGURED))).status).toBe(200);
    const after = await connectorHealth(off.principalId);
    const row = after.adapters.find((a: any) => a.source === 'collector');
    expect([row.status, row.reasonCode]).toEqual(['not-collected', 'COLLECTOR_NOT_CONFIGURED']);
    expect(row.products['claude-code']).toMatchObject({ status: 'not-collected', reasonCode: 'COLLECTOR_NOT_CONFIGURED' });
    expect(row.counts['collector.not_configured']).toBe(1);
    expect([after.status, after.quotaCollection, after.quotas]).toEqual(['healthy', 'not-collected', []]);
    // Stored as the schema's 'unavailable' with its reason; never degraded.
    const stored = await pool.query(
      `SELECT status, reason_code FROM session_adapter_health WHERE source = 'collector' AND source_instance = $1`,
      [off.principalId]);
    expect(stored.rows[0]).toEqual({ status: 'unavailable', reason_code: 'COLLECTOR_NOT_CONFIGURED' });

    // Configured again: a refusal degrades it again (the declared state is not sticky).
    expect((await postEvent(off, collectorHealth('claude-code', REFUSED))).status).toBe(200);
    const again = await connectorHealth(off.principalId);
    expect([again.status, again.quotaCollection]).toEqual(['degraded', 'collected']);
  });

  it('a collector that stopped reporting ages out to stale, and an old quota error no longer degrades', async () => {
    const silent = await makeConnector(A.accountId, `Linkage Quota Silent ${tag()}`,
      { tier: 'full', products: ['claude-code'], scopes: ['telemetry:write'], transport: 'api' });
    expect((await postEvent(silent, collectorHealth('claude-code', REFUSED))).status).toBe(200);
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await insertQuotaError(silent.principalId, old);
    await pool.query(
      `UPDATE session_adapter_health SET checked_at = $2 WHERE source = 'collector' AND source_instance = $1`,
      [silent.principalId, old]);
    const aged = await connectorHealth(silent.principalId);
    const row = aged.adapters.find((a: any) => a.source === 'collector');
    expect([row.status, row.reasonCode]).toEqual(['stale', null]);
    // Its native-envelope row (the health envelope's own ingest) is still live and healthy: not degraded.
    expect(aged.adapters.find((a: any) => a.source === 'native-envelope').status).toBe('healthy');
    expect([aged.status, aged.quotaCollection, aged.quotas]).toEqual(['healthy', 'stale', []]);
    // With only the aged collector row left, nothing live is said: unknown, as a Connector that never reported.
    await pool.query(`DELETE FROM session_adapter_health WHERE source = 'native-envelope' AND source_instance = $1`,
      [silent.principalId]);
    expect((await connectorHealth(silent.principalId)).status).toBe('unknown');
  });

  it('a quota error snapshot without checkedAt is dated by received_at: shown while fresh, aged out after two hours', async () => {
    const plain = await makeConnector(A.accountId, `Linkage Quota Undated ${tag()}`,
      { tier: 'full', products: ['claude-code'], scopes: ['telemetry:write'], transport: 'api' });
    await pool.query(
      `INSERT INTO usage_quota_snapshots (account_id, connector_id, provider, provider_account_id, observed_at, snapshot)
       VALUES ($1, $2, 'claude-code', $3, NOW(), $4::jsonb)`,
      [A.accountId, plain.principalId, `acct-${tag()}`, JSON.stringify({ status: 'reported', errorCode: 'unavailable' })]);
    const fresh = await connectorHealth(plain.principalId);
    expect([fresh.status, fresh.quotas.length, fresh.quotas[0].checkedAt]).toEqual(['degraded', 1, null]);
    await pool.query(`UPDATE usage_quota_snapshots SET received_at = NOW() - INTERVAL '3 hours' WHERE connector_id = $1`,
      [plain.principalId]);
    const aged = await connectorHealth(plain.principalId);
    expect([aged.status, aged.quotas]).toEqual(['unknown', []]);
  });

  it('lists a registry Connector that has written NOTHING, and never another Account\'s Connector', async () => {
    const quiet = await makeConnector(A.accountId, `Linkage Quiet ${tag()}`, { tier: 'full', products: ['antigravity'] });
    const answer = await call(A.reader, 'GET', '/telemetry/adapter-health');
    const ids = answer.json.connectors.map((c: any) => c.connectorId);
    expect(ids).toContain(quiet.principalId);
    expect(answer.json.connectors.find((c: any) => c.connectorId === quiet.principalId).status).toBe('unknown');
    expect(ids).not.toContain(BRAVO.principalId);
    const theirs = await call(B.reader, 'GET', '/telemetry/adapter-health');
    expect(theirs.json.connectors.map((c: any) => c.connectorId)).not.toContain(quiet.principalId);
  });

  it('a healthy POST /telemetry/quotas snapshot clears a prior legacy COLLECTOR_ERROR while preserving active refusals', async () => {
    const conn = await makeConnector(A.accountId, `Linkage Quota Recovery ${tag()}`,
      { tier: 'full', products: ['claude-code'], scopes: ['telemetry:write'], transport: 'api' });
    // Legacy collector emitted an untyped error cycle (`outcome.status: 'error'` without `connector.collector.refused.<CODE>`).
    expect((await postEvent(conn, collectorHealth('claude-code', { status: 'error' }))).status).toBe(200);
    const degraded = await connectorHealth(conn.principalId);
    const degradedRow = degraded.adapters.find((a: any) => a.source === 'collector');
    expect([degradedRow.status, degradedRow.reasonCode, degraded.status]).toEqual(['degraded', 'COLLECTOR_ERROR', 'degraded']);

    // Local quota collector posts a valid healthy quota snapshot via POST /telemetry/quotas
    // (clear per-principal receiver interval fixture just like postEvent() does above).
    await pool.query('DELETE FROM telemetry_rate_limits WHERE principal_id = $1', [conn.principalId]);
    const nowIso = new Date().toISOString();
    const quotaPost = await call(conn, 'POST', '/telemetry/quotas', {
      schemaVersion: 'rh.usage-quota/1',
      sourceProduct: 'claude-code',
      provider: 'anthropic',
      providerAccountId: `acct-${tag()}`,
      label: 'Claude Plan',
      observedAt: nowIso,
      checkedAt: nowIso,
      status: 'reported',
      windows: [{ id: 'five_hour', label: '5h', unit: 'percent', used: 12, limit: 100 }],
    });
    expect(quotaPost.status).toBe(200);

    const healed = await connectorHealth(conn.principalId);
    const healedRow = healed.adapters.find((a: any) => a.source === 'collector');
    expect([healedRow.status, healedRow.reasonCode, healed.status, healed.quotaCollection])
      .toEqual(['healthy', null, 'healthy', 'collected']);
  });
});
