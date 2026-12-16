/**
 * TRM Shepherd execution delta v2 (E1190/E1194) with binding condition C1
 * (Verifier Report 63621880): the Shepherd run, measured live on a disposable
 * PostgreSQL 16 through the production routers, real HTTP, the real /mcp
 * ingress and the real `cli/relayhall`.
 *
 * One Account A owns Connector C; another person O owns the Project. A has no
 * authority over the Task, so a shepherd-bound Agent of C reaches it ONLY
 * through the `shepherd-agent` arm (section 3.3) and the Agent's mint-time
 * read rows. Each test builds its own world with random handles; nothing is
 * shared between tests, and nothing here creates or drops a database.
 *
 *   arm      section 3.3: admitted with every condition true; each condition
 *            flipped alone refuses (decided through authorizePoint);
 *   mint     section 3.2: Warrant-only, minter = current Shepherd, holder =
 *            minter, ceiling names tasks:shepherd (NULL refused), max age;
 *   rearm    section 3.4.2 + C1: only an unclaimed To Do Task;
 *   acts     section 3.4.1 over REST and MCP, author_role (3.5), the feed
 *            actor of the arm (Report 63621880 leftover, drill leg 1);
 *   planes   claim, finish, verify, approve, release, roles and grants are
 *            refused over REST, MCP and CLI (the dashboard's display hint is
 *            measured in shepherdRunActCap.test.ts);
 *   merge    section 3.4.1 B2; guard: G(Task) and (B1) unchanged (0.3);
 *   profile  section 3.1 write-time mismatch; sessions: section 6 agentRole.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the Shepherd run live suite');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || !(['localhost', '127.0.0.1'].includes(parsed.hostname) || (process.env.CI === 'true' && parsed.hostname === 'postgres'))) {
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
  JWT_SECRET: process.env.JWT_SECRET || 'shepherd-run-live-test-jwt-secret-0123456789',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { warrantService } = require('../services/WarrantService');
const { delegationService } = require('../services/DelegationService');
const { authorizationRepository } = require('../services/AuthorizationRepository');
const { guardedPrincipalsSql } = require('../utils/verificationGuardSql');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

interface Caller { id: string; handle: string; accountId: string; headers: Record<string, string>; token: string; cookie?: Record<string, string> }
interface Answer { status: number; body: any; text: string }

let server: http.Server;
let origin: string;
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `s4-${crypto.randomUUID()}`;
const REFUSED = 'SHEPHERD_RUN_ACT_REFUSED';
const SHEPHERD_SCOPES = ['tasks:read', 'tasks:shepherd', 'reports:read', 'telemetry:write'];
const CONNECTOR_SCOPES = [
  'projects:read', 'phases:read', 'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'tasks:verify', 'tasks:shepherd',
  'reports:read', 'reports:write', 'services:read', 'services:invoke', 'principals:read', 'telemetry:write',
];
const HUMAN_SCOPES = [...CONNECTOR_SCOPES, 'projects:write', 'phases:write', 'personalities:read'];

async function rest(who: Caller, method: string, routePath: string, body?: unknown, useCookie = false, extra: Record<string, string> = {}): Promise<Answer> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(useCookie && who.cookie ? who.cookie : who.headers), ...extra };
  if (method !== 'GET' && !headers['Idempotency-Key']) headers['Idempotency-Key'] = key();
  const res = await fetch(`${origin}${routePath}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await res.text());
  const text = String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json));
  return { text, isError: Boolean(json?.result?.isError) || Boolean(json?.error) };
}

async function mcpTools(who: Caller): Promise<string[]> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const json: any = JSON.parse(await res.text());
  return (json?.result?.tools ?? []).map((tool: any) => String(tool.name));
}

async function cli(who: Caller, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, '--token', who.token, '--yes', ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: who.token, RELAYHALL_API_URL: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

async function makeHuman(label: string, role: 'user' | 'admin' = 'user'): Promise<Caller> {
  const handle = `s4-${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
  const { token: sess } = await loginSessionService.mint({ principalId: id });
  const conn = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'S4 human desk', $3::jsonb) RETURNING id`,
    [`${handle}-desk`, id, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const cred = await principalService.issueCredential({ principalId: conn, scopes: HUMAN_SCOPES, transport: 'any' },
    { principalId: id, handle, authMethod: 'system' });
  return { id, handle, accountId: id, headers: { Authorization: `Bearer ${cred.fullKey}` }, token: cred.fullKey,
    cookie: { Cookie: `${SESSION_COOKIE_NAME}=${sess}` } };
}

async function makeConnector(account: Caller, label: string, scopes = CONNECTOR_SCOPES): Promise<Caller> {
  const handle = `s4-conn-${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'S4 Connector', $3::jsonb) RETURNING id`,
    [handle, account.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const cred = await principalService.issueCredential({ principalId: id, scopes, transport: 'any' },
    { principalId: account.id, handle: account.handle, authMethod: 'system' });
  return { id, handle, accountId: account.id, headers: { Authorization: `Bearer ${cred.fullKey}` }, token: cred.fullKey };
}

async function makeWarrant(holder: Caller, taskId: string, ceilingScopes: string[] | null): Promise<string> {
  const warrant = await warrantService.create({
    name: `S4 Warrant ${tag()}`,
    holderPrincipalId: holder.id,
    anchors: [{ anchorType: 'task', anchorId: taskId }],
    ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
    ceilingScopes: ceilingScopes ?? undefined,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }, { principalId: holder.accountId, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
  { principalId: holder.accountId, handle: holder.handle, authMethod: 'system' });
  if (ceilingScopes === null) await pool.query('UPDATE warrants SET ceiling_scopes = NULL WHERE id = $1', [warrant.id]);
  // The fixture's Warrant creator is a live administrator, so the AZ-31a creator live-cap holds while the holder's
  // own Account keeps NO authority over the Task: the shepherd-agent arm is then the run's only way to act.
  await pool.query('UPDATE warrants SET created_by_principal_id = $2 WHERE id = $1', [warrant.id, (await creatorAdmin()).id]);
  return String(warrant.id);
}

let admin: Caller | null = null;
async function creatorAdmin(): Promise<Caller> {
  if (!admin) admin = await makeHuman('warrant-creator', 'admin');
  return admin;
}

async function grant(granteeId: string, resourceType: string, resourceId: string, verbs: string[], grantorId: string): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [granteeId, resourceType, resourceId, verb, grantorId]);
  }
}

async function bootstrap(who: Caller): Promise<void> {
  const res = await mcp(who, 'relayhall_brief_compile', { session: true });
  if (res.isError) throw new Error(`MCP bootstrap failed for ${who.handle}: ${res.text}`);
}

interface World { owner: Caller; account: Caller; C: Caller; projectId: string; taskId: string; warrantId: string }

/** O owns the Project and the Task; C (under Account A, no authority on the Project) is the Task's Shepherd. */
async function world(label: string, task: Record<string, unknown> = {}, ceiling: string[] | null = SHEPHERD_SCOPES): Promise<World> {
  const owner = await makeHuman(`${label}-owner`);
  const account = await makeHuman(`${label}-acct`);
  const C = await makeConnector(account, label);
  const project = await rest(owner, 'POST', '/projects', { name: `S4 ${label} ${tag()}` }, true);
  expect(project.status).toBe(201);
  const projectId = String(project.body.project.id);
  const created = await rest(owner, 'POST', '/tasks', { title: `S4 ${label} ${tag()}`, project: projectId, status: 'todo', autoStart: false, ...task }, true);
  expect(created.status).toBe(201);
  const taskId = String(created.body.task.id);
  await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [taskId, C.id]);
  const warrantId = await makeWarrant(C, taskId, ceiling);
  return { owner, account, C, projectId, taskId, warrantId };
}

function mintBody(taskId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { targetTaskId: taskId, role: 'shepherd', via: 'warrant', requestedScopes: SHEPHERD_SCOPES, maxAgeHours: 1,
    label: 'relayhall-connector-shepherd-run', ...extra };
}

async function mintRun(w: World): Promise<Caller & { credentialId: string }> {
  const minted = await rest(w.C, 'POST', '/delegation/agent-mints', mintBody(w.taskId));
  expect([minted.status, minted.body?.code]).toEqual([201, undefined]);
  const pack = minted.body.pack;
  const run = { id: String(pack.principalId), handle: String(pack.handle), accountId: w.account.id,
    headers: { Authorization: `Bearer ${pack.secretOnce}` }, token: String(pack.secretOnce), credentialId: String(pack.credentialId) };
  await bootstrap(run);
  return run;
}

async function taskRow(taskId: string): Promise<Record<string, any>> {
  return (await pool.query(
    `SELECT status, auto_start, owner_principal_id, run_attempt_count, verifier_principal_id, shepherd_principal_id, model,
            thinking_budget AS thinking,
            execution_service_id, execution_descriptor_version
       FROM tasks WHERE id = $1`, [taskId])).rows[0];
}

/** The Agent's actor as the middleware resolves it, kept STATIC while the database changes underneath. */
async function runActor(run: Caller): Promise<any> {
  const chain = await delegationService.resolveChain(run.id);
  expect(chain.alive).toBe(true);
  return { principalId: run.id, handle: run.handle, role: chain.links[0].role, scopes: SHEPHERD_SCOPES, authenticated: true,
    delegation: { links: chain.links } };
}

async function decide(actor: any, taskId: string, action: 'read' | 'shepherd' | 'release'): Promise<{ allowed: boolean }> {
  const point = await authorizationRepository.authorizePoint(actor, 'task', taskId, action);
  return { allowed: Boolean(point.allowed) };
}

async function expectArmRefusesAfter(w: World, run: Caller, flip: () => Promise<void>, restore: () => Promise<void>): Promise<void> {
  const actor = await runActor(run);
  expect(await decide(actor, w.taskId, 'shepherd')).toEqual({ allowed: true });
  await flip();
  try {
    expect((await decide(actor, w.taskId, 'shepherd')).allowed).toBe(false);
  } finally {
    await restore();
  }
  expect(await decide(actor, w.taskId, 'shepherd')).toEqual({ allowed: true });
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
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ── the shepherd-agent arm (section 3.3) ─────────────────────────────────────

test('S4 arm admits read and shepherd with every condition true, and only through the shepherd-agent arm', async () => {
  const w = await world('arm');
  const run = await mintRun(w);
  const actor = await runActor(run);
  expect(await decide(actor, w.taskId, 'shepherd')).toEqual({ allowed: true });
  expect((await decide(actor, w.taskId, 'read')).allowed).toBe(true);
  // The Account under which the Connector stands has no authority on the Task: the arm is the only way in.
  const aChain = await delegationService.resolveChain(w.account.id);
  expect((await decide({ principalId: w.account.id, handle: w.account.handle, role: aChain.links[0].role, scopes: null,
    authenticated: true, delegation: null }, w.taskId, 'read')).allowed).toBe(false);
  expect((await rest(run, 'GET', `/tasks/${w.taskId}`)).status).toBe(200);
  const armed = await rest(run, 'POST', `/tasks/${w.taskId}/arm`, {});
  expect(armed.status).toBe(200);
  expect((await taskRow(w.taskId)).auto_start).toBe(true);
});

test('S4 arm refuses when the parent is no longer the Shepherd', async () => {
  const w = await world('arm-parent');
  const run = await mintRun(w);
  const other = await makeConnector(w.account, 'other-shepherd');
  await expectArmRefusesAfter(w, run,
    () => pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, other.id]).then(() => undefined),
    () => pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, w.C.id]).then(() => undefined));
  // The new Shepherd even holds the run's Warrant: only "the parent is the current Shepherd" refuses now.
  await expectArmRefusesAfter(w, run, async () => {
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, other.id]);
    await pool.query('UPDATE warrants SET holder_principal_id = $2 WHERE id = $1', [w.warrantId, other.id]);
  }, async () => {
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, w.C.id]);
    await pool.query('UPDATE warrants SET holder_principal_id = $2 WHERE id = $1', [w.warrantId, w.C.id]);
  });
  // ... and over the real route: the act is refused once the Shepherd changed.
  await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, other.id]);
  const armed = await rest(run, 'POST', `/tasks/${w.taskId}/arm`, {});
  expect([armed.status, armed.body?.code]).toEqual([403, 'FORBIDDEN']);
  expect((await taskRow(w.taskId)).auto_start).toBe(false);
});

test('S4 arm refuses a disabled parent and a parent that is a person', async () => {
  const w = await world('arm-kind');
  const run = await mintRun(w);
  await expectArmRefusesAfter(w, run,
    () => pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [w.C.id]).then(() => undefined),
    () => pool.query(`UPDATE principals SET status = 'active' WHERE id = $1`, [w.C.id]).then(() => undefined));
  // A person Shepherd who is the Agent's parent: never this arm.
  await expectArmRefusesAfter(w, run, async () => {
    await pool.query('UPDATE principals SET parent_principal_id = $2 WHERE id = $1', [run.id, w.account.id]);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, w.account.id]);
  }, async () => {
    await pool.query('UPDATE principals SET parent_principal_id = $2 WHERE id = $1', [run.id, w.C.id]);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, w.C.id]);
  });
});

test('S4 arm refuses a disabled, legacy, other-Task or non-shepherd Agent', async () => {
  const w = await world('arm-agent');
  const run = await mintRun(w);
  const elsewhere = await rest(w.owner, 'POST', '/tasks', { title: `S4 elsewhere ${tag()}`, project: w.projectId, status: 'todo' }, true);
  for (const [flip, restore] of [
    [`UPDATE principals SET status = 'disabled' WHERE id = $1`, `UPDATE principals SET status = 'active' WHERE id = $1`],
    ['UPDATE principals SET legacy_identity = TRUE WHERE id = $1', 'UPDATE principals SET legacy_identity = FALSE WHERE id = $1'],
    [`UPDATE principals SET bound_task_role = 'implementer' WHERE id = $1`, `UPDATE principals SET bound_task_role = 'shepherd' WHERE id = $1`],
  ]) {
    await expectArmRefusesAfter(w, run, () => pool.query(flip, [run.id]).then(() => undefined), () => pool.query(restore, [run.id]).then(() => undefined));
  }
  await expectArmRefusesAfter(w, run,
    () => pool.query('UPDATE principals SET bound_task_id = $2 WHERE id = $1', [run.id, elsewhere.body.task.id]).then(() => undefined),
    () => pool.query('UPDATE principals SET bound_task_id = $2 WHERE id = $1', [run.id, w.taskId]).then(() => undefined));
});

test('S4 arm refuses an inactive, suspended or expired Warrant', async () => {
  const w = await world('arm-warrant');
  const run = await mintRun(w);
  for (const flip of [
    `UPDATE warrants SET status = 'suspended', suspended_at = NOW(), suspended_reason = 'S4 fixture' WHERE id = $1`,
    `UPDATE warrants SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`]) {
    await expectArmRefusesAfter(w, run, () => pool.query(flip, [w.warrantId]).then(() => undefined),
      () => pool.query(`UPDATE warrants SET status = 'active', suspended_at = NULL, suspended_reason = NULL,
        expires_at = NOW() + INTERVAL '1 hour' WHERE id = $1`, [w.warrantId]).then(() => undefined));
  }
  // Revoked and expired are one-way: each on a world of its own, with no way back.
  for (const flip of [`UPDATE warrants SET status = 'revoked', revoked_at = NOW() WHERE id = $1`,
    `UPDATE warrants SET status = 'expired', expired_at = NOW() WHERE id = $1`]) {
    const once = await world('arm-warrant-final');
    const onceRun = await mintRun(once);
    const actor = await runActor(onceRun);
    expect(await decide(actor, once.taskId, 'shepherd')).toEqual({ allowed: true });
    await pool.query(flip, [once.warrantId]);
    expect(await decide(actor, once.taskId, 'shepherd')).toEqual({ allowed: false });
  }
});

test('S4 arm refuses a Warrant held by anyone but the Connector Shepherd', async () => {
  const w = await world('arm-holder');
  const run = await mintRun(w);
  await expectArmRefusesAfter(w, run,
    () => pool.query('UPDATE warrants SET holder_principal_id = $2 WHERE id = $1', [w.warrantId, w.account.id]).then(() => undefined),
    () => pool.query('UPDATE warrants SET holder_principal_id = $2 WHERE id = $1', [w.warrantId, w.C.id]).then(() => undefined));
});

test('S4 arm refuses a NULL ceiling and a ceiling without tasks:shepherd', async () => {
  const w = await world('arm-ceiling');
  const run = await mintRun(w);
  const restore = () => pool.query('UPDATE warrants SET ceiling_scopes = $2::jsonb WHERE id = $1', [w.warrantId, JSON.stringify(SHEPHERD_SCOPES)]).then(() => undefined);
  await expectArmRefusesAfter(w, run, () => pool.query('UPDATE warrants SET ceiling_scopes = NULL WHERE id = $1', [w.warrantId]).then(() => undefined), restore);
  await expectArmRefusesAfter(w, run,
    () => pool.query(`UPDATE warrants SET ceiling_scopes = '["tasks:read","reports:read","telemetry:write"]'::jsonb WHERE id = $1`, [w.warrantId]).then(() => undefined), restore);
});

test('S4 ceiling: release is never a shepherd-bound Agent act, while the Connector Shepherd keeps it', async () => {
  const w = await world('ceiling');
  const run = await mintRun(w);
  expect((await decide(await runActor(run), w.taskId, 'release')).allowed).toBe(false);
  const cChain = await delegationService.resolveChain(w.C.id);
  const cActor = { principalId: w.C.id, handle: w.C.handle, role: cChain.links[0].role, scopes: CONNECTOR_SCOPES, authenticated: true,
    delegation: cChain.links.length > 1 ? { links: cChain.links } : null };
  expect((await decide(cActor, w.taskId, 'release')).allowed).toBe(true);
});

// ── the mint (section 3.2) ───────────────────────────────────────────────────

test('S4 mint: via approval and an omitted via with no containing Warrant are SHEPHERD_MINT_WARRANT_ONLY', async () => {
  const w = await world('mint-via');
  const approval = await rest(w.C, 'POST', '/delegation/agent-mints', mintBody(w.taskId, { via: 'approval' }));
  expect([approval.status, approval.body?.code]).toEqual([422, 'SHEPHERD_MINT_WARRANT_ONLY']);
  await pool.query(`UPDATE warrants SET status = 'revoked', revoked_at = NOW() WHERE id = $1`, [w.warrantId]);
  await pool.query(`UPDATE tasks SET shepherd_principal_id = NULL WHERE id = $1`, [w.taskId]);
  const { via: _via, ...omitted } = mintBody(w.taskId);
  const fallback = await rest(w.C, 'POST', '/delegation/agent-mints', omitted);
  expect([fallback.status, fallback.body?.code]).toEqual([422, 'SHEPHERD_MINT_WARRANT_ONLY']);
  // Derived from the scopes alone (no role named), the same.
  const { role: _role, ...derived } = omitted;
  const derivedAnswer = await rest(w.C, 'POST', '/delegation/agent-mints', derived);
  expect([derivedAnswer.status, derivedAnswer.body?.code]).toEqual([422, 'SHEPHERD_MINT_WARRANT_ONLY']);
  expect(Number((await pool.query('SELECT COUNT(*) FROM approvals WHERE target_task_id = $1', [w.taskId])).rows[0].count)).toBe(0);
});

test('S4 mint: a minter that is not the Task\'s current Shepherd is NOT_THE_SHEPHERD', async () => {
  const w = await world('mint-shepherd');
  const other = await makeConnector(w.account, 'not-shepherd');
  await pool.query('UPDATE warrants SET holder_principal_id = $2 WHERE id = $1', [w.warrantId, other.id]);
  await grant(other.id, 'task', w.taskId, ['read'], w.owner.id);
  const answer = await rest(other, 'POST', '/delegation/agent-mints', mintBody(w.taskId, { warrantId: w.warrantId }));
  expect([answer.status, answer.body?.code]).toEqual([409, 'NOT_THE_SHEPHERD']);
});

test('S4 mint: a Warrant held by the minter\'s parent Account is WARRANT_NOT_FOUND', async () => {
  const w = await world('mint-holder');
  await pool.query('UPDATE warrants SET holder_principal_id = $2 WHERE id = $1', [w.warrantId, w.account.id]);
  const answer = await rest(w.C, 'POST', '/delegation/agent-mints', mintBody(w.taskId, { warrantId: w.warrantId }));
  expect([answer.status, answer.body?.code]).toEqual([404, 'WARRANT_NOT_FOUND']);
});

test('S4 mint: a NULL ceiling or one without tasks:shepherd is SHEPHERD_WARRANT_SCOPE_REQUIRED', async () => {
  const w = await world('mint-null', {}, null);
  const nullCeiling = await rest(w.C, 'POST', '/delegation/agent-mints', mintBody(w.taskId, { warrantId: w.warrantId }));
  expect([nullCeiling.status, nullCeiling.body?.code]).toEqual([403, 'SHEPHERD_WARRANT_SCOPE_REQUIRED']);
  await pool.query(`UPDATE warrants SET ceiling_scopes = '["tasks:read","reports:read","telemetry:write"]'::jsonb WHERE id = $1`, [w.warrantId]);
  const narrow = await rest(w.C, 'POST', '/delegation/agent-mints', mintBody(w.taskId, { warrantId: w.warrantId }));
  expect([narrow.status, narrow.body?.code]).toEqual([403, 'SHEPHERD_WARRANT_SCOPE_REQUIRED']);
});

test('S4 mint: the Agent is bound as shepherd under the Warrant and lives at most the requested hour', async () => {
  const w = await world('mint-age');
  const run = await mintRun(w);
  const row = (await pool.query(
    `SELECT p.bound_task_role, p.bound_task_id, p.parent_principal_id, p.minted_under_warrant_id, c.expires_at
       FROM principals p JOIN principal_credentials c ON c.principal_id = p.id WHERE p.id = $1`, [run.id])).rows[0];
  expect([row.bound_task_role, String(row.bound_task_id), String(row.parent_principal_id), String(row.minted_under_warrant_id)])
    .toEqual(['shepherd', w.taskId, w.C.id, w.warrantId]);
  expect(new Date(row.expires_at).getTime()).toBeLessThanOrEqual(Date.now() + 3600_000 + 60_000);
});

test('S4 mint: maxAgeHours never lengthens an Agent past the default under a Warrant with no age limit (V-53 B1)', async () => {
  const w = await world('mint-lengthen', { autoStart: true }, ['tasks:read', 'tasks:write', 'reports:read', 'reports:write', 'telemetry:write']);
  // An implementer mint, under a Warrant WITHOUT agent_max_age_hours, asking for the longest life the route accepts.
  await grant(w.account.id, 'task', w.taskId, ['read', 'write'], w.owner.id);
  expect((await pool.query('SELECT agent_max_age_hours FROM warrants WHERE id = $1', [w.warrantId])).rows[0].agent_max_age_hours).toBeNull();
  const minted = await rest(w.C, 'POST', '/delegation/agent-mints', {
    targetTaskId: w.taskId, role: 'implementer', via: 'warrant', warrantId: w.warrantId, maxAgeHours: 168,
    requestedScopes: ['tasks:read', 'tasks:write', 'reports:read', 'reports:write', 'telemetry:write'],
  });
  expect([minted.status, minted.body?.code]).toEqual([201, undefined]);
  const expires = (await pool.query('SELECT expires_at FROM principal_credentials WHERE id = $1', [minted.body.pack.credentialId])).rows[0].expires_at;
  expect(new Date(expires).getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3600_000 + 60_000);
  expect(new Date(expires).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
});

// ── rearm (section 3.4.2 + C1) ───────────────────────────────────────────────

test('S4 rearm: a run re-arms an unclaimed To Do Task', async () => {
  const w = await world('rearm-todo');
  const run = await mintRun(w);
  const answer = await rest(run, 'POST', `/tasks/${w.taskId}/rearm`, {});
  expect(answer.status).toBe(200);
  expect(await taskRow(w.taskId)).toMatchObject({ status: 'todo', auto_start: true, run_attempt_count: 1 });
});

test('S4 rearm: from a Verifier-escalated stuck, a review-exhaustion stuck and in-progress it is SHEPHERD_RUN_REARM_TODO_ONLY with status unchanged', async () => {
  const w = await world('rearm-stuck');
  const run = await mintRun(w);
  for (const [status, reason] of [['stuck', 'verifier_escalated'], ['stuck', 'review_retries_exhausted'], ['in-progress', null]] as const) {
    await pool.query('UPDATE tasks SET status = $2, auto_start = FALSE WHERE id = $1', [w.taskId, status]);
    if (reason) {
      await pool.query(`INSERT INTO task_stream_entries (task_id, provenance, event_type, content, metadata, server_written)
        VALUES ($1, 'system', 'task.transitioned', 'review -> stuck', $2, TRUE)`, [w.taskId, { from: 'review', to: 'stuck', reason }]);
    }
    const before = await taskRow(w.taskId);
    const answer = await rest(run, 'POST', `/tasks/${w.taskId}/rearm`, {});
    expect([answer.status, answer.body?.code]).toEqual([409, 'SHEPHERD_RUN_REARM_TODO_ONLY']);
    expect(await taskRow(w.taskId)).toEqual(before);
  }
  // The person or Connector Shepherd itself still re-arms a stuck Task (TRM v1.4, unchanged).
  await pool.query(`UPDATE tasks SET status = 'stuck' WHERE id = $1`, [w.taskId]);
  expect((await rest(w.C, 'POST', `/tasks/${w.taskId}/rearm`, {})).status).toBe(200);
});

test('S4 rearm (C1): claimed todo Task: rearm refused, Assignee and retry count unchanged', async () => {
  const w = await world('rearm-claimed', { autoStart: true });
  const run = await mintRun(w);
  const worker = await makeHuman('rearm-worker');
  await grant(worker.id, 'task', w.taskId, ['read', 'write'], w.owner.id);
  expect((await rest(worker, 'POST', `/tasks/${w.taskId}/claim`, {}, true)).status).toBe(200);
  const before = await taskRow(w.taskId);
  expect(before).toMatchObject({ status: 'todo', owner_principal_id: worker.id, run_attempt_count: 0 });
  const answer = await rest(run, 'POST', `/tasks/${w.taskId}/rearm`, {});
  expect([answer.status, answer.body?.code]).toEqual([409, 'SHEPHERD_RUN_REARM_TODO_ONLY']);
  const after = await taskRow(w.taskId);
  expect(after.owner_principal_id).toBe(worker.id);
  expect(after.run_attempt_count).toBe(0);
  expect(after).toEqual(before);
});

test('S4 rearm: from To Do with the budget spent the server sets stuck and answers RUN_RETRIES_EXHAUSTED', async () => {
  const w = await world('rearm-budget');
  const run = await mintRun(w);
  await pool.query('UPDATE tasks SET run_attempt_count = max_run_retries WHERE id = $1', [w.taskId]);
  const answer = await rest(run, 'POST', `/tasks/${w.taskId}/rearm`, {});
  expect([answer.status, answer.body?.code]).toEqual([409, 'RUN_RETRIES_EXHAUSTED']);
  expect((await taskRow(w.taskId)).status).toBe('stuck');
  const row = (await pool.query(`SELECT metadata FROM task_stream_entries WHERE task_id = $1 AND event_type = 'task.transitioned' ORDER BY created_at DESC LIMIT 1`, [w.taskId])).rows[0];
  expect(row.metadata).toMatchObject({ from: 'todo', to: 'stuck', reason: 'run_retries_exhausted' });
  // Now stuck: a further run re-arm is refused (it never lifts stuck).
  expect((await rest(run, 'POST', `/tasks/${w.taskId}/rearm`, {})).body?.code).toBe('SHEPHERD_RUN_REARM_TODO_ONLY');
});

// ── the allowlisted acts (section 3.4.1) ─────────────────────────────────────

test('S4 acts: arm, park, rearm in both forms, model/thinking and guidance over REST and MCP pass on the bound Task', async () => {
  const w = await world('acts');
  const run = await mintRun(w);
  expect((await rest(run, 'POST', `/tasks/${w.taskId}/arm`, {})).status).toBe(200);
  // Report 63621880 leftover (drill leg 1): arming writes no authored stream row; the feed actor is the run.
  const fed = (await pool.query(`SELECT actor_principal_id FROM feed_events WHERE object_id = $1 AND name = 'task.updated' ORDER BY cursor DESC LIMIT 1`, [w.taskId])).rows[0];
  expect(String(fed.actor_principal_id)).toBe(run.id);
  expect((await rest(run, 'POST', `/tasks/${w.taskId}/park`, {})).status).toBe(200);
  expect((await rest(run, 'PATCH', `/tasks/${w.taskId}`, { autoStart: true })).status).toBe(200);
  expect((await rest(run, 'PATCH', `/tasks/${w.taskId}`, { autoStart: false })).status).toBe(200);
  expect((await rest(run, 'PATCH', `/tasks/${w.taskId}`, { model: 'claude-opus-5', thinking: 'xhigh' })).status).toBe(200);
  expect(await taskRow(w.taskId)).toMatchObject({ auto_start: false, model: 'claude-opus-5', thinking: 'xhigh' });
  const arm = await mcp(run, 'relayhall_task_arm', { task: w.taskId, idempotencyKey: key() });
  expect(arm.isError).toBe(false);
  const park = await mcp(run, 'relayhall_task_park', { task: w.taskId, idempotencyKey: key() });
  expect(park.isError).toBe(false);
  // Card 59a908da (E1253): the run only raises effort, so the MCP write goes xhigh -> max.
  const update = await mcp(run, 'relayhall_task_update', { task: w.taskId, thinking: 'max' });
  expect(update.isError).toBe(false);
  expect((await taskRow(w.taskId)).thinking).toBe('max');
  const guide = await mcp(run, 'relayhall_task_guide', { task: w.taskId, content: 'Try the smaller fixture first.', idempotencyKey: key() });
  expect(guide.isError).toBe(false);
  const rearm = await mcp(run, 'relayhall_task_rearm', { task: w.taskId });
  expect(rearm.isError).toBe(false);
  // Section 3.5: the run's guidance row is labelled `shepherd`, not `other`.
  const guidance = (await pool.query(`SELECT author_principal_id, author_role FROM task_stream_entries WHERE task_id = $1 AND event_type = 'guidance'`, [w.taskId])).rows;
  expect(guidance.map((row: any) => [String(row.author_principal_id), row.author_role])).toEqual([[run.id, 'shepherd']]);
});

test('S4 merge (B2): a model/thinking PATCH by the run keeps the execution Service, descriptor and implementer profile', async () => {
  const w = await world('merge');
  const run = await mintRun(w);
  const service = crypto.randomUUID();
  await pool.query(`INSERT INTO services (id, slug, name, kind, status, principal_id) VALUES ($1, $2, $2, 'connector', 'published', $3)`,
    [service, `s4-merge-${tag()}`, w.C.id]);
  await pool.query('UPDATE tasks SET execution_service_id = $2, execution_descriptor_version = 1 WHERE id = $1', [w.taskId, service]);
  await pool.query(`INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, unit_ref, options, model, effort)
    VALUES ($1, 'implementer', $2, 1, 'unit.one', '{"mode":"fast"}'::jsonb, 'old-model', 'low')
    ON CONFLICT (task_id, role) DO UPDATE SET service_id = EXCLUDED.service_id, descriptor_version = 1, unit_ref = 'unit.one',
      options = EXCLUDED.options, model = 'old-model', effort = 'low'`, [w.taskId, service]);
  expect((await rest(run, 'PATCH', `/tasks/${w.taskId}`, { model: 'claude-opus-5', thinking: 'max' })).status).toBe(200);
  const task = await taskRow(w.taskId);
  expect([task.execution_service_id, task.execution_descriptor_version]).toEqual([service, 1]);
  const profile = (await pool.query(`SELECT service_id, descriptor_version, unit_ref, options, model, effort FROM task_role_profiles WHERE task_id = $1 AND role = 'implementer'`, [w.taskId])).rows[0];
  expect(profile).toMatchObject({ service_id: service, descriptor_version: 1, unit_ref: 'unit.one', options: { mode: 'fast' }, model: 'claude-opus-5', effort: 'max' });
});

// ── raise effort only (card 59a908da, owner ruling E1253) ───────────────────

const LOWER_REFUSED = 'SHEPHERD_EFFORT_LOWER_REFUSED';

async function implementerEffort(taskId: string): Promise<string | null> {
  return (await pool.query(`SELECT effort FROM task_role_profiles WHERE task_id = $1 AND role = 'implementer'`, [taskId])).rows[0]?.effort ?? null;
}

async function setEffort(taskId: string, thinking: string | null, profileEffort: string | null): Promise<void> {
  await pool.query('UPDATE tasks SET thinking_budget = $2 WHERE id = $1', [taskId, thinking]);
  await pool.query(`INSERT INTO task_role_profiles (task_id, role, options, effort) VALUES ($1, 'implementer', '{}'::jsonb, $2)
    ON CONFLICT (task_id, role) DO UPDATE SET effort = EXCLUDED.effort`, [taskId, profileEffort]);
}

test('E1253 REST: a Shepherd run raises effort, keeps it equal, and is SHEPHERD_EFFORT_LOWER_REFUSED lowering it with nothing written', async () => {
  const w = await world('raise-rest');
  const run = await mintRun(w);
  await setEffort(w.taskId, 'medium', 'medium');
  const raise = await rest(run, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'high' });
  expect([raise.status, raise.body?.code]).toEqual([200, undefined]);
  expect([(await taskRow(w.taskId)).thinking, await implementerEffort(w.taskId)]).toEqual(['high', 'high']);
  // Equal is not a lowering: it passes and the effort stays as it was.
  const equal = await rest(run, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'high' });
  expect([equal.status, equal.body?.code]).toEqual([200, undefined]);
  expect([(await taskRow(w.taskId)).thinking, await implementerEffort(w.taskId)]).toEqual(['high', 'high']);
  // A model write beside a lowering is refused whole.
  const before = await taskRow(w.taskId);
  for (const body of [{ thinking: 'medium' }, { thinking: 'none' }, { model: 'claude-opus-5', thinking: 'low' }]) {
    const lower = await rest(run, 'PATCH', `/tasks/${w.taskId}`, body);
    expect({ body, status: lower.status, code: lower.body?.code }).toEqual({ body, status: 403, code: LOWER_REFUSED });
    expect(lower.body?.error).toContain('current high');
    // E1254: people are trusted; the refusal says plainly that a person can make the change.
    expect(lower.body?.error).toContain('the Task\'s owner or an administrator can lower it');
  }
  expect(await taskRow(w.taskId)).toEqual(before);
  expect(await implementerEffort(w.taskId)).toBe('high');
});

test('E1253 current effort: the implementer profile effort, else the Task thinking; an unset effort ranks below none', async () => {
  const w = await world('raise-current');
  const run = await mintRun(w);
  // The implementer runs with its profile effort (high) although the Task thinking says low: medium is a lowering.
  await setEffort(w.taskId, 'low', 'high');
  const lower = await rest(run, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'medium' });
  expect([lower.status, lower.body?.code]).toEqual([403, LOWER_REFUSED]);
  expect([(await taskRow(w.taskId)).thinking, await implementerEffort(w.taskId)]).toEqual(['low', 'high']);
  // No profile effort: the Task thinking is the current effort.
  await setEffort(w.taskId, 'xhigh', null);
  expect((await rest(run, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'high' })).body?.code).toBe(LOWER_REFUSED);
  // Both unset (NULL): any level, `none` included, is a raise.
  await setEffort(w.taskId, null, null);
  const fromUnset = await rest(run, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'none' });
  expect([fromUnset.status, fromUnset.body?.code]).toEqual([200, undefined]);
  expect([(await taskRow(w.taskId)).thinking, await implementerEffort(w.taskId)]).toEqual(['none', 'none']);
});

test('E1253 MCP and CLI: a Shepherd run raises and keeps effort; lowering is SHEPHERD_EFFORT_LOWER_REFUSED', async () => {
  const w = await world('raise-planes');
  const run = await mintRun(w);
  await setEffort(w.taskId, 'low', 'low');
  // MCP
  const raise = await mcp(run, 'relayhall_task_update', { task: w.taskId, thinking: 'medium' });
  expect(raise.isError).toBe(false);
  expect(await implementerEffort(w.taskId)).toBe('medium');
  expect((await mcp(run, 'relayhall_task_update', { task: w.taskId, thinking: 'medium' })).isError).toBe(false);
  const lower = await mcp(run, 'relayhall_task_update', { task: w.taskId, thinking: 'low' });
  expect({ isError: lower.isError, refused: lower.text.includes(LOWER_REFUSED) }).toEqual({ isError: true, refused: true });
  expect(await implementerEffort(w.taskId)).toBe('medium');
  // CLI (`--effort` is the alias of `--thinking`)
  const cliRaise = await cli(run, ['update', w.taskId, '--effort', 'high']);
  expect(cliRaise.code).toBe(0);
  expect(await implementerEffort(w.taskId)).toBe('high');
  expect((await cli(run, ['update', w.taskId, '--thinking', 'high'])).code).toBe(0);
  const cliLower = await cli(run, ['update', w.taskId, '--effort', 'minimal']);
  expect({ failed: cliLower.code !== 0, refused: cliLower.out.includes(LOWER_REFUSED) }).toEqual({ failed: true, refused: true });
  expect([(await taskRow(w.taskId)).thinking, await implementerEffort(w.taskId)]).toEqual(['high', 'high']);
});

test('E1253 controls: a person Shepherd, the Connector Shepherd itself and the Task owner may lower effort', async () => {
  const w = await world('raise-controls');
  await setEffort(w.taskId, 'max', 'max');
  // The Connector Shepherd acting as itself is not an Agent: it lowers over REST, MCP and the CLI.
  const connector = await rest(w.C, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'xhigh' });
  expect([connector.status, connector.body?.code]).toEqual([200, undefined]);
  expect(await implementerEffort(w.taskId)).toBe('xhigh');
  await bootstrap(w.C);
  const connectorMcp = await mcp(w.C, 'relayhall_task_update', { task: w.taskId, thinking: 'high' });
  expect([connectorMcp.isError, connectorMcp.text.includes(LOWER_REFUSED)]).toEqual([false, false]);
  expect(await implementerEffort(w.taskId)).toBe('high');
  const connectorCli = await cli(w.C, ['update', w.taskId, '--effort', 'high']);
  expect(connectorCli.code).toBe(0);
  expect((await cli(w.C, ['update', w.taskId, '--effort', 'high'])).code).toBe(0);
  // A person Shepherd may make any change (the signed-in dashboard session).
  const person = await makeHuman('raise-person');
  await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, person.id]);
  const personLower = await rest(person, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'medium' }, true);
  expect([personLower.status, personLower.body?.code]).toEqual([200, undefined]);
  expect(await implementerEffort(w.taskId)).toBe('medium');
  // The Task owner (not a Shepherd at all) is not limited either.
  const owner = await rest(w.owner, 'PATCH', `/tasks/${w.taskId}`, { thinking: 'none' }, true);
  expect([owner.status, owner.body?.code]).toEqual([200, undefined]);
  expect([(await taskRow(w.taskId)).thinking, await implementerEffort(w.taskId)]).toEqual(['none', 'none']);
});

// ── refusals (section 3.4, 7.2) ──────────────────────────────────────────────

test('S4 refusals: roleProfiles, effort, executionProfile, status PATCHes, loose stream bodies, recover, guide and another Task are SHEPHERD_RUN_ACT_REFUSED with nothing written', async () => {
  const w = await world('refusals');
  const run = await mintRun(w);
  const other = await rest(w.owner, 'POST', '/tasks', { title: `S4 other ${tag()}`, project: w.projectId, status: 'todo', autoStart: false }, true);
  const before = await taskRow(w.taskId);
  const streamBefore = Number((await pool.query('SELECT COUNT(*) FROM task_stream_entries WHERE task_id = $1', [w.taskId])).rows[0].count);
  for (const [method, tail, body] of [
    ['PATCH', '', { roleProfiles: { shepherd: { model: 'x' } } }],
    // The S2 B3 shape (card 2686b928): a shepherd-BOUND Agent raises effort via top-level `thinking` only.
    ['PATCH', '', { roleProfiles: { implementer: { effort: 'xhigh' } } }],
    ['PATCH', '', { roleProfiles: { implementer: { model: 'm', effort: 'max' } } }],
    ['PATCH', '', { effort: 'high' }],
    ['PATCH', '', { executionProfile: { serviceId: crypto.randomUUID() } }],
    ['PATCH', '', { status: 'stuck' }],
    ['PATCH', '', { status: 'completed' }],
    ['POST', '/stream', { content: 'x', provenance: 'authored', entryType: 'guidance', eventType: 'note', metadata: { kind: 'guidance' } }],
    ['POST', '/stream', { content: 'x', provenance: 'authored', eventType: 'guidance' }],
    ['POST', '/stream', { content: 'x', provenance: 'system', entryType: 'guidance', eventType: 'guidance', metadata: { kind: 'guidance' } }],
    ['POST', '/recover', { executionProfile: { serviceId: crypto.randomUUID() } }],
    ['POST', '/guide', { content: 'x' }],
    ['POST', '/release', {}],
  ] as const) {
    const answer = await rest(run, method, `/tasks/${w.taskId}${tail}`, body);
    expect({ method, tail, body, status: answer.status, code: answer.body?.code }).toEqual({ method, tail, body, status: 403, code: REFUSED });
  }
  for (const [method, tail, body] of [['POST', '/arm', {}], ['PATCH', '', { autoStart: true }], ['POST', '/rearm', {}]] as const) {
    const answer = await rest(run, method, `/tasks/${other.body.task.id}${tail}`, body);
    expect([answer.status, answer.body?.code]).toEqual([403, REFUSED]);
  }
  expect(await taskRow(w.taskId)).toEqual(before);
  expect(Number((await pool.query('SELECT COUNT(*) FROM task_stream_entries WHERE task_id = $1', [w.taskId])).rows[0].count)).toBe(streamBefore);
});

test('S4 planes: claim, finish, verify, approve, release, roles and grants are refused to a Shepherd run over REST, MCP and CLI', async () => {
  const w = await world('planes', { autoStart: true, subtasks: [{ text: 'Check 1', status: 'empty', completed: false }] });
  const run = await mintRun(w);
  const subId = String((await rest(w.owner, 'GET', `/tasks/${w.taskId}`, undefined, true)).body.task.subtasks[0].id);
  const before = await taskRow(w.taskId);
  const grantsBefore = Number((await pool.query('SELECT COUNT(*) FROM grants WHERE grantee_id = $1', [run.id])).rows[0].count);
  // REST
  for (const [method, routePath, body] of [
    ['POST', `/tasks/${w.taskId}/claim`, {}],
    ['POST', `/tasks/${w.taskId}/finish`, { report: { title: 'x', content: 'y' }, handover: 'z' }],
    ['PATCH', `/tasks/${w.taskId}`, { status: 'completed' }],
    ['POST', `/tasks/${w.taskId}/subtasks/by-id/${subId}/approve`, {}],
    ['POST', `/tasks/${w.taskId}/release`, {}],
    ['PATCH', `/tasks/${w.taskId}/roles`, { verifierPrincipalId: w.C.id }],
    ['PATCH', `/tasks/${w.taskId}/roles`, { shepherdPrincipalId: w.account.id }],
    ['POST', '/grants', { granteeType: 'principal', granteeId: run.id, resourceType: 'task', resourceId: w.taskId, verb: 'write' }],
  ] as const) {
    const answer = await rest(run, method, routePath, body);
    expect({ routePath, method, status: answer.status, code: answer.body?.code }).toEqual({ routePath, method, status: 403, code: REFUSED });
  }
  // MCP (grant mutation is absent from MCP by design: no such tool to call)
  for (const [tool, args] of [
    ['relayhall_task_claim', { task: w.taskId }],
    ['relayhall_task_finish', { task: w.taskId, handover: 'z', report: { title: 'x', content: 'y' }, idempotencyKey: key() }],
    ['relayhall_task_move', { task: w.taskId, status: 'completed' }],
    ['relayhall_subtask_set', { task: w.taskId, subtaskId: subId, status: 'completed' }],
    ['relayhall_task_release', { task: w.taskId }],
    ['relayhall_task_roles_set', { task: w.taskId, verifierPrincipalId: w.C.id }],
  ] as const) {
    const answer = await mcp(run, tool, args as Record<string, unknown>);
    expect({ tool, isError: answer.isError, refused: answer.text.includes(REFUSED) || /Invalid|Unknown|required/.test(answer.text) }).toEqual({ tool, isError: true, refused: true });
  }
  expect((await mcpTools(run)).filter((name) => /grant/.test(name) && !/_list$|_get$/.test(name))).toEqual([]);
  // CLI
  for (const args of [
    ['task-claim', w.taskId],
    ['finish', w.taskId, '--handover', 'z', '--report-title', 'x', '--report-content', 'y'],
    ['move', w.taskId, 'completed', '--force', '--confirm-override'],
    ['approve-subtask', w.taskId, '0'],
    ['task-release', w.taskId],
    ['task-roles', w.taskId, '--verifier', w.C.id],
    ['grant', 'add', run.id, 'task', 'write', '--resource', w.taskId],
  ]) {
    const answer = await cli(run, args);
    expect({ args, failed: answer.code !== 0, refused: answer.out.includes(REFUSED) }).toEqual({ args, failed: true, refused: true });
  }
  expect(await taskRow(w.taskId)).toEqual(before);
  expect(Number((await pool.query('SELECT COUNT(*) FROM grants WHERE grantee_id = $1', [run.id])).rows[0].count)).toBe(grantsBefore);
});

// ── the guard chain stays as it was (section 0.3) ────────────────────────────

test('S4 guard: G(Task) and (B1) are unchanged after the run\'s arm and guidance; a separate verifier Agent still passes', async () => {
  const w = await world('guard');
  const run = await mintRun(w);
  const verifierAccount = await makeHuman('guard-vacct');
  const V = await makeConnector(verifierAccount, 'guard-v');
  await pool.query('UPDATE tasks SET verifier_principal_id = $2 WHERE id = $1', [w.taskId, V.id]);
  const vWarrant = await makeWarrant(V, w.taskId, ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write']);
  const guarded = async (): Promise<string[]> => (await pool.query(
    `SELECT g.id::text AS id FROM principals g WHERE g.id IN ${guardedPrincipalsSql('$1::uuid')} ORDER BY 1`, [w.taskId])).rows.map((r: any) => r.id);
  const g0 = await guarded();
  expect((await rest(run, 'POST', `/tasks/${w.taskId}/arm`, {})).status).toBe(200);
  expect((await mcp(run, 'relayhall_task_guide', { task: w.taskId, content: 'Keep the diff small.', idempotencyKey: key() })).isError).toBe(false);
  const g1 = await guarded();
  expect(g1).toEqual(g0);
  expect(g1).not.toContain(run.id);
  // An implementer Agent of C claims and finishes (server-written rows); V's verifier Agent then approves.
  const implId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'implementer', FALSE, $4::jsonb) RETURNING id`,
    [`s4-impl-${tag()}`, w.C.id, w.taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const implCred = await principalService.issueCredential({ principalId: implId, scopes: ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'reports:read', 'reports:write'], transport: 'any' },
    { principalId: w.account.id, handle: w.account.handle, authMethod: 'system' });
  const impl: Caller = { id: implId, handle: 'impl', accountId: w.account.id, headers: { Authorization: `Bearer ${implCred.fullKey}` }, token: implCred.fullKey };
  await grant(implId, 'task', w.taskId, ['read', 'write'], w.owner.id);
  // The implementer's chain needs its Account's object authority (the chain intersection).
  await grant(w.account.id, 'task', w.taskId, ['read', 'write'], w.owner.id);
  expect((await rest(impl, 'POST', `/tasks/${w.taskId}/claim`, {})).status).toBe(200);
  expect((await rest(impl, 'PATCH', `/tasks/${w.taskId}`, { status: 'in-progress' })).status).toBe(200);
  expect((await rest(impl, 'POST', `/tasks/${w.taskId}/finish`, { report: { title: 'S4 guard', content: 'done' }, handover: 'to review' })).status).toBe(200);
  expect((await mcp(run, 'relayhall_task_guide', { task: w.taskId, content: 'Reviewer: check the fixture.', idempotencyKey: key() })).isError).toBe(false);
  const verAgentId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, minted_under_warrant_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'verifier', FALSE, $4, $5::jsonb) RETURNING id`,
    [`s4-ver-${tag()}`, V.id, w.taskId, vWarrant, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const verCred = await principalService.issueCredential({ principalId: verAgentId, scopes: ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write'], transport: 'any' },
    { principalId: verifierAccount.id, handle: verifierAccount.handle, authMethod: 'system' });
  const ver: Caller = { id: verAgentId, handle: 'ver', accountId: verifierAccount.id, headers: { Authorization: `Bearer ${verCred.fullKey}` }, token: verCred.fullKey };
  await grant(verAgentId, 'task', w.taskId, ['read'], w.owner.id);
  expect(await guarded()).not.toContain(run.id);
  const verdict = await rest(ver, 'PATCH', `/tasks/${w.taskId}`, { status: 'completed' });
  expect([verdict.status, verdict.body?.code]).toEqual([200, undefined]);
  expect((await taskRow(w.taskId)).verifier_principal_id).toBe(V.id);
});

// ── the profile Connector match (section 3.1) and the sessions read model (section 6) ──

test('S4 verify authority unchanged for a Verifier Agent whose verifier profile names a Connector (S3 delta v2 design test)', async () => {
  // A Verifier Agent minted under a Warrant keeps exactly the verify authority it had: a `verifier` role profile
  // naming a Connector changes nothing about who may verify. (S3's own rule lands separately; this holds on S4.)
  const w = await world('verify-profile', { autoStart: true });
  const verifierAccount = await makeHuman('vp-vacct');
  const V = await makeConnector(verifierAccount, 'vp-v');
  const other = await makeConnector(w.account, 'vp-profile-connector');
  const profileService = crypto.randomUUID();
  await pool.query(`INSERT INTO services (id, slug, name, kind, status, principal_id) VALUES ($1, $2, $2, 'connector', 'published', $3)`,
    [profileService, `s4-vp-${tag()}`, other.id]);
  await pool.query('UPDATE tasks SET verifier_principal_id = $2 WHERE id = $1', [w.taskId, V.id]);
  await pool.query(`INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, options, model, effort)
    VALUES ($1, 'verifier', $2, 1, '{}'::jsonb, 'profile-model', 'high')
    ON CONFLICT (task_id, role) DO UPDATE SET service_id = EXCLUDED.service_id, descriptor_version = 1`, [w.taskId, profileService]);
  const vWarrant = await makeWarrant(V, w.taskId, ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write']);
  // An implementer Agent of C claims and finishes, so the round is a clean (B1) round.
  const implId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'implementer', FALSE, $4::jsonb) RETURNING id`,
    [`s4-vp-impl-${tag()}`, w.C.id, w.taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const implCred = await principalService.issueCredential({ principalId: implId, scopes: ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'reports:read', 'reports:write'], transport: 'any' },
    { principalId: w.account.id, handle: w.account.handle, authMethod: 'system' });
  const impl: Caller = { id: implId, handle: 'impl', accountId: w.account.id, headers: { Authorization: `Bearer ${implCred.fullKey}` }, token: implCred.fullKey };
  await grant(implId, 'task', w.taskId, ['read', 'write'], w.owner.id);
  await grant(w.account.id, 'task', w.taskId, ['read', 'write'], w.owner.id);
  expect((await rest(impl, 'POST', `/tasks/${w.taskId}/claim`, {})).status).toBe(200);
  expect((await rest(impl, 'PATCH', `/tasks/${w.taskId}`, { status: 'in-progress' })).status).toBe(200);
  expect((await rest(impl, 'POST', `/tasks/${w.taskId}/finish`, { report: { title: 'S4 vp', content: 'done' }, handover: 'to review' })).status).toBe(200);
  const verAgentId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, minted_under_warrant_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'verifier', FALSE, $4, $5::jsonb) RETURNING id`,
    [`s4-vp-ver-${tag()}`, V.id, w.taskId, vWarrant, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const verCred = await principalService.issueCredential({ principalId: verAgentId, scopes: ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write'], transport: 'any' },
    { principalId: verifierAccount.id, handle: verifierAccount.handle, authMethod: 'system' });
  const ver: Caller = { id: verAgentId, handle: 'ver', accountId: verifierAccount.id, headers: { Authorization: `Bearer ${verCred.fullKey}` }, token: verCred.fullKey };
  // The profile names another Connector; the Verifier Agent's authority is what it was: it verifies.
  expect((await pool.query(`SELECT service_id FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'`, [w.taskId])).rows[0].service_id).toBe(profileService);
  const verdict = await rest(ver, 'PATCH', `/tasks/${w.taskId}`, { status: 'completed' });
  expect([verdict.status, verdict.body?.code]).toEqual([200, undefined]);
  expect(await taskRow(w.taskId)).toMatchObject({ status: 'completed', verifier_principal_id: V.id });
});

test('S4 profile: a Connector Shepherd whose shepherd profile names another Connector is 422 on create, PATCH and roles', async () => {
  const w = await world('profile');
  const mismatched = crypto.randomUUID();
  const otherConnector = await makeConnector(w.account, 'profile-other');
  await pool.query(`INSERT INTO services (id, slug, name, kind, status, principal_id) VALUES ($1, $2, $2, 'connector', 'published', $3)`,
    [mismatched, `s4-prof-${tag()}`, otherConnector.id]);
  await pool.query(`INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, options) VALUES ($1, 'shepherd', $2, 1, '{}'::jsonb)
    ON CONFLICT (task_id, role) DO UPDATE SET service_id = EXCLUDED.service_id, descriptor_version = 1`, [w.taskId, mismatched]);
  const { taskRoleProfileService } = require('../services/TaskRoleProfileService');
  await expect(taskRoleProfileService.assertShepherdProfileConnectorMatch(pool, w.taskId)).rejects.toMatchObject({ code: 'SHEPHERD_PROFILE_CONNECTOR_MISMATCH', status: 422 });
  await expect(taskRoleProfileService.assertShepherdProfileConnectorMatch(pool, w.taskId, otherConnector.id)).resolves.toBeUndefined();
  // The roles route: assigning a Connector Shepherd the profile does not name is refused before the write.
  await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [w.taskId, otherConnector.id]);
  const roles = await rest(w.owner, 'PATCH', `/tasks/${w.taskId}/roles`, { shepherdPrincipalId: w.C.id }, true);
  expect([roles.status, roles.body?.code]).toEqual([422, 'SHEPHERD_PROFILE_CONNECTOR_MISMATCH']);
  expect((await taskRow(w.taskId)).shepherd_principal_id).toBe(otherConnector.id);
});

test('S4 sessions: a Shepherd run\'s linked session carries agentRole shepherd', async () => {
  const w = await world('sessions');
  const run = await mintRun(w);
  await grant(w.account.id, 'task', w.taskId, ['read'], w.owner.id);
  await pool.query(`INSERT INTO session_task_links (task_id, account_id, connector_id, agent_id, source_product, session_ref, link_source,
      first_linked_at, last_linked_at, last_event_at)
    VALUES ($1, $2, $3, $4, 'claude-code', $5, 'mcp_write', NOW(), NOW(), NOW()),
           ($1, $2, $3, NULL, 'claude-code', $6, 'mcp_read', NOW(), NOW(), NOW())`,
  [w.taskId, w.account.id, w.C.id, run.id, `rhp_${'s'.repeat(27)}`, `rhp_${'c'.repeat(27)}`]);
  const answer = await rest(w.account, 'GET', `/tasks/${w.taskId}/sessions`, undefined, true);
  expect(answer.status).toBe(200);
  const roles = answer.body.sessions.map((s: any) => [s.sessionRef, s.agentRole]).sort();
  expect(roles).toEqual([[`rhp_${'c'.repeat(27)}`, null], [`rhp_${'s'.repeat(27)}`, 'shepherd']].sort());
});
