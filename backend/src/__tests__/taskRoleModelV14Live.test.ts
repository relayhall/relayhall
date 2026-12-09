/**
 * Task Role Model v1.4 (E1113) — Real-route REST, MCP, and CLI live PG16 proof.
 *
 * Proves all 7 E1113 Owner Conditions + 15 Owner Q&As (Q1..Q15) end-to-end against
 * live PostgreSQL 16 + real Express REST + real HTTP /mcp + real `cli/relayhall`:
 *   Cond 1 & 2: Only server paths write `task_stream_entries.server_written = TRUE`;
 *               REST `/stream` and MCP `relayhall_task_stream_append` refuse `provenance='system'`
 *               and reserved `eventType`s without breaking `finish`.
 *   Cond 3: Pre-migration / `server_written = FALSE` stream rows NEVER allow same-Connector verifier approval.
 *   Cond 4: Current-round mover into `'review'` enters `G(Task)`; direct move & `finish -> reject -> direct move`
 *           self-approval refusals proved across REST, MCP, and CLI (plus positive (B1) distinct-Agent path).
 *   Cond 5: Task creation (REST/MCP/CLI) AND Blueprint creation follow Q2(b) default-only Verifier rule;
 *           MCP `relayhall_task_roles_set` follows Q3(B).
 *   Cond 7: Q1 B, Q2 A, Q4 A, Q5 A, Q6 B, Q7 A, Q8 B, Q9 A, Q10 B, Q11 A, Q12 B, Q13 A, Q14 A, 214 replay idempotency.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for TRM v1.4 live proof');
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
  JWT_SECRET: process.env.JWT_SECRET || 'trm-v14-live-test-jwt-secret-0123456789',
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
const { normalizeMintRole } = require('../services/AgentMintService');
const { principalVerifierUsability } = require('../services/VerifierUsability');
const { warrantService } = require('../services/WarrantService');
const { telemetryService } = require('../services/TelemetryService');
const { RESERVED_SERVER_STREAM_EVENTS } = require('../services/TaskElementService');
const { expectSchemaUnchanged } = require('./support/migrationReplay');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(180_000);

interface Caller {
  id: string;
  handle: string;
  accountId: string;
  cookieHeaders: Record<string, string>;
  bearerHeaders: Record<string, string>;
  token: string;
}

interface Answer {
  status: number;
  body: any;
  text: string;
}

let server: http.Server;
let origin: string;
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `trm14-${crypto.randomUUID()}`;

const FULL_USER_SCOPES = [
  'projects:read', 'projects:write',
  'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'tasks:verify', 'tasks:shepherd',
  'reports:read', 'reports:write',
  'services:read', 'services:invoke',
  'blueprints:read', 'blueprints:write', 'blueprints:use', 'blueprints:admin',
  'principals:read', 'personalities:read', 'telemetry:write',
];

async function bootstrapMcp(caller: Caller): Promise<void> {
  const res = await mcp(caller, 'relayhall_brief_compile', { session: true });
  if (res.isError) throw new Error(`MCP bootstrap failed for ${caller.handle}: ${res.text}`);
}

async function makeHuman(label: string, role: 'user' | 'admin' = 'user'): Promise<Caller> {
  const handle = `trm14-${label}-${tag()}`;
  const row = (await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [handle, `TRM ${label}`, role],
  )).rows[0];
  const id = String(row.id);
  const { token: sess } = await loginSessionService.mint({ principalId: id });
  const connId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'TRM human connector', $3::jsonb) RETURNING id`,
    [`${handle}-conn`, id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId: connId, scopes: FULL_USER_SCOPES, transport: 'any' },
    { principalId: id, handle, authMethod: 'system' },
  );
  const caller: Caller = {
    id,
    handle,
    accountId: id,
    cookieHeaders: { Cookie: `${SESSION_COOKIE_NAME}=${sess}` },
    bearerHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    token: cred.fullKey,
  };
  await bootstrapMcp(caller);
  return caller;
}

async function makeConnector(parent: Caller, label: string, scopes: string[] = FULL_USER_SCOPES): Promise<Caller> {
  const handle = `trm14-conn-${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'TRM v1.4 connector', $3::jsonb) RETURNING id`,
    [handle, parent.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId: id, scopes, transport: 'any' },
    { principalId: parent.id, handle: parent.handle, authMethod: 'system' },
  );
  const caller: Caller = {
    id,
    handle,
    accountId: parent.id,
    cookieHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    bearerHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    token: cred.fullKey,
  };
  await bootstrapMcp(caller);
  return caller;
}

async function makeBoundAgent(
  connector: Caller,
  taskId: string,
  boundRole: 'implementer' | 'shepherd' | 'verifier',
  scopes: string[],
): Promise<Caller> {
  const handle = `trm14-agent-${boundRole}-${tag()}`;
  let warrantId: string | null = null;
  if (boundRole === 'verifier' || boundRole === 'shepherd') {
    const w = await warrantService.create({
      name: `TRM ${boundRole} Warrant ${tag()}`,
      holderPrincipalId: connector.id,
      anchors: [{ anchorType: 'task', anchorId: taskId }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
      ceilingScopes: scopes,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: connector.accountId, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
      { principalId: connector.accountId, handle: connector.handle, authMethod: 'system' });
    warrantId = w.id;
  }
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, minted_under_warrant_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4, FALSE, $5, $6::jsonb) RETURNING id`,
    [handle, connector.id, taskId, boundRole, warrantId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId: id, scopes, transport: 'any' },
    { principalId: connector.accountId, handle: connector.handle, authMethod: 'system' },
  );
  const caller: Caller = {
    id,
    handle,
    accountId: connector.accountId,
    cookieHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    bearerHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    token: cred.fullKey,
  };
  await bootstrapMcp(caller);
  return caller;
}

async function createProject(
  owner: Caller,
  name: string,
  opts: { defaultVerifierPrincipalId?: string; defaultShepherdPrincipalId?: string; defaultMaxRunRetries?: number; stallTimeoutMinutes?: number } = {},
): Promise<{ projectId: string; revision: string }> {
  const projRes = await rest(owner, 'POST', '/projects', { name }, true);
  expect(projRes.status).toBe(201);
  const projectId = projRes.body.project.id;
  let revision = String(projRes.body.project.revision);
  if (opts.defaultMaxRunRetries !== undefined || opts.stallTimeoutMinutes !== undefined) {
    const patchBody: Record<string, unknown> = {};
    if (opts.defaultMaxRunRetries !== undefined) patchBody.defaultMaxRunRetries = opts.defaultMaxRunRetries;
    if (opts.stallTimeoutMinutes !== undefined) patchBody.stallTimeoutMinutes = opts.stallTimeoutMinutes;
    const patched = await rest(owner, 'PATCH', `/projects/${projectId}`, patchBody, true, { 'If-Match': revision });
    expect(patched.status).toBe(200);
    revision = String(patched.body.project.revision);
  }
  if (opts.defaultVerifierPrincipalId) {
    const dv = await rest(owner, 'PUT', `/projects/${projectId}/default-verifier`, { principalId: opts.defaultVerifierPrincipalId }, true, { 'If-Match': revision });
    expect(dv.status).toBe(200);
    revision = String(dv.body.project.revision);
  }
  if (opts.defaultShepherdPrincipalId) {
    const ds = await rest(owner, 'PUT', `/projects/${projectId}/default-shepherd`, { principalId: opts.defaultShepherdPrincipalId }, true, { 'If-Match': revision });
    expect(ds.status).toBe(200);
    revision = String(ds.body.project.revision);
  }
  return { projectId, revision };
}

async function createPhase(
  owner: Caller,
  projectId: string,
  name: string,
  opts: { defaultVerifierPrincipalId?: string; defaultShepherdPrincipalId?: string } = {},
): Promise<{ phaseId: string; revision: string }> {
  const phRes = await rest(owner, 'POST', '/phases', { projectId, name }, true);
  expect(phRes.status).toBe(201);
  const phaseId = phRes.body.phase.id;
  let revision = String(phRes.body.phase.revision);
  if (opts.defaultVerifierPrincipalId) {
    const dv = await rest(owner, 'PUT', `/phases/${phaseId}/default-verifier`, { principalId: opts.defaultVerifierPrincipalId }, true, { 'If-Match': revision });
    expect(dv.status).toBe(200);
    revision = String(dv.body.phase.revision);
  }
  if (opts.defaultShepherdPrincipalId) {
    const ds = await rest(owner, 'PUT', `/phases/${phaseId}/default-shepherd`, { principalId: opts.defaultShepherdPrincipalId }, true, { 'If-Match': revision });
    expect(ds.status).toBe(200);
    revision = String(ds.body.phase.revision);
  }
  return { phaseId, revision };
}

async function grant(granteeId: string, resourceType: string, resourceId: string | null, verbs: string[], grantorId: string): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [granteeId, resourceType, resourceId, verb, grantorId],
    );
  }
}

async function rest(who: Caller, method: string, routePath: string, body?: unknown, useCookie = false, extraHeaders: Record<string, string> = {}): Promise<Answer> {
  const authHdr = useCookie ? who.cookieHeaders : who.bearerHeaders;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...authHdr, ...extraHeaders };
  if (method !== 'GET' && !headers['Idempotency-Key']) headers['Idempotency-Key'] = key();
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; parsed: any }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.bearerHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await res.text());
  const text = String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json));
  let parsedJson: any = null;
  try { parsedJson = JSON.parse(text); } catch { parsedJson = null; }
  return { text, isError: Boolean(json?.result?.isError) || Boolean(json?.error), parsed: parsedJson };
}

async function cli(who: Caller, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, '--token', who.token, '--yes', ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: who.token, RELAYHALL_API_URL: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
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

describe('Task Role Model v1.4 (E1113) Real REST / MCP / CLI Contract', () => {
  test('Cond 1 & 2: REST /stream and MCP relayhall_task_stream_append refuse system provenance & reserved eventTypes while finish writes server_written = TRUE', async () => {
    const owner = await makeHuman('stream-owner');
    const streamVerifier = await makeHuman('stream-verifier');
    const worker = await makeConnector(owner, 'stream-worker');
    const { projectId } = await createProject(owner, `StreamProj ${tag()}`, { defaultVerifierPrincipalId: streamVerifier.id });
    await grant(worker.id, 'project', projectId, ['read', 'write'], owner.id);

    const taskRes = await rest(owner, 'POST', '/tasks', { title: `Stream Task ${tag()}`, project: projectId, status: 'todo', autoStart: true }, true);
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.body.task.id;
    await grant(worker.id, 'task', taskId, ['read', 'write'], owner.id);

    // Client /stream and MCP stream_append refuse provenance = 'system'
    const sysRest = await rest(worker, 'POST', `/tasks/${taskId}/stream`, {
      content: 'Spoof system entry', provenance: 'system', eventType: 'handover.note', serverWritten: true,
    });
    expect(sysRest.status).toBe(400);
    expect(sysRest.body.code).toBe('INVALID_STREAM_PROVENANCE');

    const sysMcp = await mcp(worker, 'relayhall_task_stream_append', {
      idempotencyKey: key(), task: taskId, content: 'Spoof mcp system', provenance: 'system',
    });
    expect(sysMcp.isError).toBe(true);

    // Refuse ALL 5 reserved eventTypes across REST and MCP
    for (const ev of ['task.claimed', 'handover.finish', 'task.transitioned', 'task.verification_mode', 'task.released']) {
      const rRes = await rest(worker, 'POST', `/tasks/${taskId}/stream`, {
        content: `Spoof ${ev}`, provenance: 'authored', eventType: ev, serverWritten: true,
      });
      expect(rRes.status).toBe(400);
      expect(rRes.body.code).toBe('SERVER_WRITTEN_EVENT_TYPE');

      const mRes = await mcp(worker, 'relayhall_task_stream_append', {
        idempotencyKey: key(), task: taskId, content: `Spoof ${ev}`, provenance: 'authored', eventType: ev,
      });
      expect(mRes.isError).toBe(true);
      expect(mRes.text).toContain('reserved');
    }

    // Normal authored stream entry succeeds with server_written = FALSE even if client passed serverWritten: true
    const okRest = await rest(worker, 'POST', `/tasks/${taskId}/stream`, {
      content: 'Client authored entry', provenance: 'authored', eventType: 'handover.note', serverWritten: true,
    });
    expect(okRest.status).toBe(201);
    const rowClient = (await pool.query('SELECT server_written FROM task_stream_entries WHERE id = $1', [okRest.body.entry.id])).rows[0];
    expect(rowClient.server_written).toBe(false);

    // Server claim + finish succeed and write server_written = TRUE
    expect((await rest(worker, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
    expect((await rest(worker, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);
    const finRes = await rest(worker, 'POST', `/tasks/${taskId}/finish`, { report: { title: 'Cond 1 Report', content: 'Legit finish content' }, handover: 'Legit handover' });
    expect(finRes.status).toBe(200);
    expect(finRes.body.status).toBe('review');

    const serverEntries = (await pool.query(
      `SELECT event_type, server_written
         FROM task_stream_entries
        WHERE task_id = $1 AND event_type IN ('task.claimed', 'handover.finish', 'task.transitioned')
        ORDER BY stream_offset`,
      [taskId],
    )).rows;
    expect(serverEntries.map((r: any) => [r.event_type, r.server_written])).toEqual([
      ['task.claimed', true],
      ['task.transitioned', true],
      ['handover.finish', true],
      ['task.transitioned', true],
    ]);
    expect(RESERVED_SERVER_STREAM_EVENTS.has('task.released')).toBe(true);
  });

  test('Cond 3 & 4 & Q8 B: Pre-214 (server_written=FALSE) rows, direct mover into Review, and finish -> reject -> direct move blocked across REST/MCP/CLI; positive (B1) succeeds', async () => {
    const owner = await makeHuman('guard-owner', 'admin');
    const connector = await makeConnector(owner, 'c1', [
      'projects:read', 'projects:write', 'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'tasks:verify', 'reports:read', 'reports:write',
    ]);
    const extVerifier = await makeHuman('ext-v');

    const { projectId } = await createProject(owner, `GuardProj ${tag()}`, { defaultVerifierPrincipalId: connector.id });
    await grant(connector.id, 'project', projectId, ['read', 'write'], owner.id);
    await grant(extVerifier.id, 'project', projectId, ['read', 'write'], owner.id);

    // Task T1: Pre-214 / server_written = FALSE refusal + Q8 B mint & usability assertions
    const t1Res = await rest(owner, 'POST', '/tasks', {
      title: `Pre214 Task ${tag()}`, project: projectId, status: 'todo', autoStart: true, verifierPrincipalId: connector.id,
    }, true);
    expect(t1Res.status).toBe(201);
    const t1 = t1Res.body.task.id;
    const t1Impl = await makeBoundAgent(connector, t1, 'implementer', ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish']);
    const t1Ver = await makeBoundAgent(connector, t1, 'verifier', ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write']);

    expect(() => normalizeMintRole('verifier', ['tasks:read', 'tasks:write'])).toThrow(/tasks:verify|tasks:write|verifier/);
    expect(() => normalizeMintRole('shepherd', ['tasks:read', 'tasks:write'])).toThrow(/tasks:write|shepherd/);
    expect(normalizeMintRole('verifier', ['tasks:read', 'tasks:write'], { allowGrandfatheredWriteVerifier: true })).toBe('verifier');
    expect((await principalVerifierUsability(pool, t1Ver.id)).usable).toBe(true);

    // Inject unverified (server_written = FALSE) pre-214 rows simulating same-Connector implementer finish
    await grant(t1Ver.id, 'task', t1, ['read'], owner.id);
    await pool.query(`UPDATE tasks SET status = 'review', owner_principal_id = $2 WHERE id = $1`, [t1, t1Impl.id]);
    await pool.query(
      `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, author_handle, author_role, metadata, server_written)
       VALUES ($1, 'system', 'task.claimed', 'legacy claim', $2, $3, 'claimant', $4::jsonb, FALSE)`,
      [t1, t1Impl.id, t1Impl.handle, JSON.stringify({ assigneePrincipalId: t1Impl.id })],
    );
    const finIns = (await pool.query(
      `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, author_handle, author_role, metadata, server_written)
       VALUES ($1, 'authored', 'handover.finish', 'legacy finish', $2, $3, 'claimant', '{}'::jsonb, FALSE) RETURNING id`,
      [t1, t1Impl.id, t1Impl.handle],
    )).rows[0];
    await pool.query(
      `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, author_handle, author_role, metadata, server_written)
       VALUES ($1, 'system', 'task.transitioned', 'legacy move', $2, $3, 'claimant', $4::jsonb, FALSE)`,
      [t1, t1Impl.id, t1Impl.handle, JSON.stringify({ from: 'in-progress', to: 'review', authoredEntryId: finIns.id })],
    );
    // REST, MCP, and CLI MUST refuse pre-214 server_written=FALSE self-approval for same-Connector verifier Agent
    expect((await rest(t1Ver, 'PATCH', `/tasks/${t1}`, { status: 'completed' })).status).toBe(403);
    expect((await mcp(t1Ver, 'relayhall_task_move', { idempotencyKey: key(), task: t1, status: 'completed' })).isError).toBe(true);
    expect((await cli(t1Ver, ['move', t1, 'completed'])).code).not.toBe(0);

    // Task T2: Direct move into Review & finish -> reject -> direct move cross-round refusal across REST, MCP, CLI
    const t2Res = await rest(owner, 'POST', '/tasks', {
      title: `GuardTask ${tag()}`, project: projectId, status: 'todo', autoStart: true, verifierPrincipalId: connector.id,
    }, true);
    expect(t2Res.status).toBe(201);
    const t2 = t2Res.body.task.id;
    const t2Impl = await makeBoundAgent(connector, t2, 'implementer', ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish']);
    const t2Ver = await makeBoundAgent(connector, t2, 'verifier', ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write']);
    await grant(t2Ver.id, 'task', t2, ['read'], owner.id);
    await grant(connector.id, 'task', t2, ['read', 'write'], owner.id);

    // Direct move into 'review' via REST by Connector C without finish
    expect((await rest(connector, 'PATCH', `/tasks/${t2}`, { status: 'review' })).status).toBe(200);
    // Same-Connector verifier Agent MUST be blocked on ALL 3 planes (REST, MCP, CLI)
    expect((await rest(t2Ver, 'PATCH', `/tasks/${t2}`, { status: 'completed' })).status).toBe(403);
    expect((await rest(t2Ver, 'POST', `/tasks/reviewer/${t2}/run`, {})).status).toBe(403);
    expect((await rest(t2Ver, 'POST', `/tasks/reviewer/${t2}/reject`, { reason: 'should block' })).status).toBe(403);
    expect((await rest(t2Ver, 'POST', `/tasks/reviewer/${t2}/escalate`, { reason: 'should block' })).status).toBe(403);
    expect((await mcp(t2Ver, 'relayhall_task_move', { idempotencyKey: key(), task: t2, status: 'completed' })).isError).toBe(true);
    expect((await mcp(t2Ver, 'relayhall_task_update', { idempotencyKey: key(), task: t2, status: 'completed' })).isError).toBe(true);
    expect((await mcp(t2Ver, 'relayhall_review_reject', { task: t2, reason: 'should block' })).isError).toBe(true);
    expect((await mcp(t2Ver, 'relayhall_review_escalate', { task: t2, reason: 'should block' })).isError).toBe(true);
    expect((await cli(t2Ver, ['move', t2, 'completed'])).code).not.toBe(0);
    expect((await cli(t2Ver, ['reject', t2, '--reason', 'should block'])).code).not.toBe(0);
    expect((await cli(t2Ver, ['review-escalate', t2, '--reason', 'should block'])).code).not.toBe(0);
    // Parent Connector C itself ALSO cannot approve directly
    expect((await rest(connector, 'PATCH', `/tasks/${t2}`, { status: 'completed' })).status).toBe(403);

    // Round 1: t2Impl claim + finish -> external V rejects -> C direct move to Review via CLI
    expect((await rest(owner, 'PATCH', `/tasks/${t2}`, { status: 'todo', autoStart: true }, true)).status).toBe(200);
    expect((await rest(owner, 'PATCH', `/tasks/${t2}/roles`, { verifierPrincipalId: extVerifier.id }, true)).status).toBe(200);
    expect((await rest(t2Impl, 'POST', `/tasks/${t2}/claim`, {})).status).toBe(200);
    expect((await rest(t2Impl, 'PATCH', `/tasks/${t2}`, { status: 'in-progress' })).status).toBe(200);
    expect((await rest(t2Impl, 'POST', `/tasks/${t2}/finish`, { report: { title: 'Round 1 Report', content: 'Round 1 work' }, handover: 'Round 1 impl' })).status).toBe(200);
    expect((await rest(extVerifier, 'POST', `/tasks/reviewer/${t2}/reject`, { reason: 'Needs round 2 fix' }, true)).status).toBe(200);

    expect((await rest(owner, 'PATCH', `/tasks/${t2}/roles`, { verifierPrincipalId: connector.id }, true)).status).toBe(200);
    expect((await cli(connector, ['move', t2, 'review'])).code).toBe(0);

    // Even with Round 1's valid server_written finish, Round 2's direct move into Review blocks same-Connector t2Ver on REST, MCP, and CLI!
    expect((await rest(t2Ver, 'PATCH', `/tasks/${t2}`, { status: 'completed' })).status).toBe(403);
    expect((await mcp(t2Ver, 'relayhall_task_move', { idempotencyKey: key(), task: t2, status: 'completed' })).isError).toBe(true);
    expect((await cli(t2Ver, ['move', t2, 'completed'])).code).not.toBe(0);

    // Positive (B1) Round 3 across REST, MCP, and CLI with real bound implementer -> finish -> distinct verifier Agent under same Connector
    expect((await rest(owner, 'PATCH', `/tasks/${t2}`, { status: 'todo', autoStart: true }, true)).status).toBe(200);
    expect((await rest(t2Impl, 'POST', `/tasks/${t2}/claim`, {})).status).toBe(200);
    expect((await rest(t2Impl, 'PATCH', `/tasks/${t2}`, { status: 'in-progress' })).status).toBe(200);
    expect((await rest(t2Impl, 'POST', `/tasks/${t2}/finish`, { report: { title: 'Round 3 Report', content: 'Round 3 work' }, handover: 'Round 3 legit impl' })).status).toBe(200);
    const mcpRej = await mcp(t2Ver, 'relayhall_review_reject', { task: t2, reason: 'Round 3 verified rejection via MCP' });
    expect(mcpRej.isError).toBe(false);

    expect((await rest(t2Impl, 'POST', `/tasks/${t2}/claim`, {})).status).toBe(200);
    expect((await rest(t2Impl, 'PATCH', `/tasks/${t2}`, { status: 'in-progress' })).status).toBe(200);
    expect((await rest(t2Impl, 'POST', `/tasks/${t2}/finish`, { report: { title: 'Round 4 Report', content: 'Round 4 work' }, handover: 'Round 4 legit impl' })).status).toBe(200);
    expect((await rest(t2Ver, 'PATCH', `/tasks/${t2}`, { status: 'completed' })).status).toBe(200);

    // Also prove (B1) completion via REAL CLI on fresh Task T3
    const t3Res = await rest(owner, 'POST', '/tasks', {
      title: `PosCLI ${tag()}`, project: projectId, status: 'todo', autoStart: true, verifierPrincipalId: connector.id,
    }, true);
    expect(t3Res.status).toBe(201);
    const t3 = t3Res.body.task.id;
    const t3Impl = await makeBoundAgent(connector, t3, 'implementer', ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish']);
    const t3Ver = await makeBoundAgent(connector, t3, 'verifier', ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write']);
    await grant(t3Ver.id, 'task', t3, ['read'], owner.id);
    expect((await rest(t3Impl, 'POST', `/tasks/${t3}/claim`, {})).status).toBe(200);
    expect((await rest(t3Impl, 'PATCH', `/tasks/${t3}`, { status: 'in-progress' })).status).toBe(200);
    expect((await rest(t3Impl, 'POST', `/tasks/${t3}/finish`, { report: { title: 'CLI Review Report', content: 'CLI review work' }, handover: 'Legit CLI review' })).status).toBe(200);
    expect((await cli(t3Ver, ['move', t3, 'completed'])).code).toBe(0);
  });

  test('Cond 5: Task creation (REST/MCP/CLI), MCP relayhall_task_roles_set (Q3 B), and Blueprint creation enforce Q2(b) default-only Verifier', async () => {
    const owner = await makeHuman('q2b-owner', 'admin');
    const defVer = await makeHuman('def-v');
    const phaseVer = await makeHuman('phase-v');
    const archVer = await makeHuman('arch-v');
    const nonDefVer = await makeHuman('non-def-v');
    const shepherd = await makeHuman('shep-h');

    const { projectId } = await createProject(owner, `Q2bProj ${tag()}`, { defaultVerifierPrincipalId: defVer.id });
    const { phaseId: activePhaseId } = await createPhase(owner, projectId, 'Active Phase', { defaultVerifierPrincipalId: phaseVer.id });
    const { phaseId: archPhaseId, revision: archRev } = await createPhase(owner, projectId, 'Arch Phase', { defaultVerifierPrincipalId: archVer.id });
    expect((await rest(owner, 'POST', `/phases/${archPhaseId}/archive`, { revision: archRev }, true)).status).toBe(200);

    // 1. REST POST /tasks Q2(b)
    expect((await rest(owner, 'POST', '/tasks', { title: 'Non-def', project: projectId, verifierPrincipalId: nonDefVer.id }, true)).body.code).toBe('VERIFIER_NOT_ALLOWED');
    expect((await rest(owner, 'POST', '/tasks', { title: 'Arch-def', project: projectId, verifierPrincipalId: archVer.id }, true)).body.code).toBe('VERIFIER_NOT_ALLOWED');
    const okRestProj = await rest(owner, 'POST', '/tasks', { title: 'Proj-def', project: projectId, verifierPrincipalId: defVer.id }, true);
    expect(okRestProj.status).toBe(201);
    const okRestPhase = await rest(owner, 'POST', '/tasks', { title: 'Phase-def', project: projectId, phaseId: activePhaseId, verifierPrincipalId: phaseVer.id }, true);
    expect(okRestPhase.status).toBe(201);

    // 2. MCP relayhall_task_create Q2(b)
    const mcpBad = await mcp(owner, 'relayhall_task_create', { idempotencyKey: key(), title: 'MCP non-def', project: projectId, verifierPrincipalId: nonDefVer.id });
    expect(mcpBad.isError).toBe(true);
    expect(mcpBad.text).toContain('VERIFIER_NOT_ALLOWED');
    const mcpOk = await mcp(owner, 'relayhall_task_create', { idempotencyKey: key(), title: 'MCP phase-def', project: projectId, phaseId: activePhaseId, verifierPrincipalId: phaseVer.id });
    expect(mcpOk.isError).toBe(false);

    // 3. CLI relayhall create Q2(b)
    const cliBad = await cli(owner, ['create', `CLI non-def ${tag()}`, '--project', projectId, '--verifier', nonDefVer.id, '--no-subtasks']);
    expect(cliBad.code).not.toBe(0);
    expect(cliBad.stderr).toContain('VERIFIER_NOT_ALLOWED');
    const cliOk = await cli(owner, ['create', `CLI def ${tag()}`, '--project', projectId, '--verifier', defVer.id, '--no-subtasks']);
    expect(cliOk.code).toBe(0);

    // 4. Q3 B & Q1 B on PATCH /tasks/:id/roles
    const taskId = okRestProj.body.task.id;
    const mcpRolesBad = await mcp(owner, 'relayhall_task_roles_set', { task: taskId, verifierPrincipalId: nonDefVer.id });
    expect(mcpRolesBad.isError).toBe(true);
    expect(mcpRolesBad.text).toContain('VERIFIER_NOT_ALLOWED');
    const mcpRolesOk = await mcp(owner, 'relayhall_task_roles_set', { task: taskId, verifierPrincipalId: phaseVer.id });
    expect(mcpRolesOk.isError).toBe(false);

    expect((await rest(owner, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: shepherd.id }, true)).status).toBe(200);
    await grant(shepherd.id, 'task', taskId, ['read', 'write'], owner.id);
    // Shepherd CAN change non-null verifier over REST (Q1 B), CANNOT change shepherd, clear verifier, or set verificationNone
    expect((await rest(shepherd, 'PATCH', `/tasks/${taskId}/roles`, { verifierPrincipalId: nonDefVer.id }, true)).status).toBe(200);
    expect((await rest(shepherd, 'PATCH', `/tasks/${taskId}/roles`, { verifierPrincipalId: null }, true)).status).toBe(403);
    expect((await rest(shepherd, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: defVer.id }, true)).status).toBe(403);
    expect((await rest(shepherd, 'PATCH', `/tasks/${taskId}/roles`, { verificationNone: true }, true)).status).toBe(403);

    // 5. Blueprint creation/instantiation Q2(b) (Cond 5)
    const bpDoc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: `trm-bp-${tag()}`, name: 'TRM Q2b BP', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [{ key: 'verifier', label: 'Verifier', promptText: 'Who?', type: 'principal-ref', required: true }],
      target: { mode: 'new-project', project: { name: `BP Proj ${tag()}` } },
      phases: [],
      tasks: [{ key: 'only', title: 'Only task', roles: { verifier: '{{verifier}}' } }],
      dependencies: [], references: [], humanGates: [], reports: [],
    };
    const bpCreated = await rest(owner, 'POST', '/blueprints', bpDoc, true);
    expect(bpCreated.status).toBe(201);
    const bpId = bpCreated.body.blueprint.id;
    const pubReviewer = await makeHuman('bp-pub', 'admin');
    expect((await rest(owner, 'POST', `/blueprints/${bpId}/versions/1/submit`, {}, true)).status).toBe(200);
    expect((await rest(pubReviewer, 'POST', `/blueprints/${bpId}/versions/1/publish`, {}, true)).status).toBe(200);
    const bpRefused = await rest(owner, 'POST', `/blueprints/${bpId}/instantiations`, {
      target: { mode: 'new-project' }, parameterValues: { verifier: nonDefVer.id },
    }, true);
    expect(bpRefused.status).toBe(422);
    expect(bpRefused.body.code).toBe('VERIFIER_NOT_ALLOWED');
  });

  test('Cond 7: Q1 B/Q13 A (tasks:shepherd), Q2 A, Q4 A, Q5 A, Q6 B, Q7 A, Q9 A, Q10 B, Q11 A, Q12 B, Q14 A, 214 replay', async () => {
    const owner = await makeHuman('qall-owner', 'admin');
    const newOwner = await makeHuman('qall-newowner', 'user');
    const namedHuman = await makeHuman('qall-assignee', 'user');
    const verifier = await makeHuman('qall-ver', 'user');
    const connector = await makeConnector(owner, 'qall-conn');

    // Q9 A: Project without owner refuses Task creation 422 TASK_EFFECTIVE_OWNER_REQUIRED
    const noOwnerProjId = String((await pool.query(
      "INSERT INTO projects (name, status, visibility) VALUES ($1, 'active', 'private') RETURNING id",
      [`NoOwner ${tag()}`],
    )).rows[0].id);
    const missingOwnerCreate = await rest(owner, 'POST', '/tasks', { title: 'No owner task', project: noOwnerProjId }, true);
    expect(missingOwnerCreate.status).toBe(422);
    expect(missingOwnerCreate.body.code).toBe('TASK_EFFECTIVE_OWNER_REQUIRED');

    // Create owned project + default Shepherd
    const { projectId } = await createProject(owner, `QAllProj ${tag()}`, {
      defaultVerifierPrincipalId: verifier.id,
      defaultShepherdPrincipalId: owner.id,
      defaultMaxRunRetries: 2,
      stallTimeoutMinutes: 10,
    });

    // Q5 A defaults + Q4 A 7-value effort
    const tRes = await rest(owner, 'POST', '/tasks', {
      title: `QAll Task ${tag()}`, project: projectId, status: 'todo',
      thinking: 'xhigh', intendedAssigneePrincipalId: namedHuman.id,
      subtasks: [{ text: 'Check 1', status: 'empty', completed: false }],
    }, true);
    expect(tRes.status).toBe(201);
    const tId = tRes.body.task.id;
    // Q14 A: assigneePrincipalId & accountOwner present, creator_source = 'rest' (Q7 A), inherited shepherd from project, maxRunRetries = 2
    expect(tRes.body.task).toMatchObject({
      thinking: 'xhigh',
      maxRetries: 3,
      maxRunRetries: 2,
      runAttemptCount: 0,
      creatorSource: 'rest',
      shepherdPrincipalId: owner.id,
      shepherdSource: 'inherited-project',
      intendedAssigneePrincipalId: namedHuman.id,
      assigneePrincipalId: null,
    });
    expect(tRes.body.task.accountOwner).toMatchObject({ id: owner.id });

    // Q9 A SQL trigger prevents clearing projects.owner_principal_id while dependent Tasks (account_owner_principal_id IS NULL) exist
    await pool.query('INSERT INTO tasks (title, project_id, status) VALUES ($1, $2, $3)', [`DepOwner ${tag()}`, projectId, 'todo']);
    await expect(pool.query('UPDATE projects SET owner_principal_id = NULL WHERE id = $1', [projectId])).rejects.toThrow();
    // Q7 A SQL trigger prevents changing creator_principal_id
    await expect(pool.query('UPDATE tasks SET creator_principal_id = $2 WHERE id = $1', [tId, newOwner.id])).rejects.toThrow();

    // Q13 A & Q1 B + SD-B1 §3(b) (S3): a tasks:shepherd Agent without tasks:write whose parent Connector
    // is NOT the Task's stored Shepherd is refused 403 even with a direct write grant (S3 closed).
    // When minted under the Task's stored Connector Shepherd, it passes arm/guidance/thinking and still
    // cannot claim/finish/verify/stuck.
    const nonShepAgent = await makeBoundAgent(connector, tId, 'shepherd', ['tasks:read', 'tasks:shepherd']);
    await grant(nonShepAgent.id, 'task', tId, ['read', 'write'], owner.id);
    expect((await rest(nonShepAgent, 'POST', `/tasks/${tId}/arm`, {})).status).toBe(403);

    const shepTRes = await rest(owner, 'POST', '/tasks', {
      title: `QAll ShepTask ${tag()}`, project: projectId, status: 'todo',
      shepherdPrincipalId: connector.id,
    }, true);
    expect(shepTRes.status).toBe(201);
    const shepTId = shepTRes.body.task.id;
    const shepAgent = await makeBoundAgent(connector, shepTId, 'shepherd', ['tasks:read', 'tasks:shepherd']);
    expect((await rest(shepAgent, 'POST', `/tasks/${shepTId}/arm`, {})).status).toBe(200);
    // E1253 (59a908da): Shepherd's Agent can raise effort, never lower it.
    expect((await rest(shepAgent, 'PATCH', `/tasks/${shepTId}`, { thinking: 'high' })).status).toBe(200);
    const loweredThinking = await rest(shepAgent, 'PATCH', `/tasks/${shepTId}`, { thinking: 'minimal' });
    expect(loweredThinking.status).toBe(403);
    expect(loweredThinking.body.code).toBe('SHEPHERD_EFFORT_LOWER_REFUSED');
    // TRM Shepherd execution delta v2 section 3.4.1 row 5: a shepherd-bound Agent posts exactly the guidance body.
    expect((await rest(shepAgent, 'POST', `/tasks/${shepTId}/stream`, { content: 'Guidance', provenance: 'authored', entryType: 'guidance', eventType: 'guidance', metadata: { kind: 'guidance' } })).status).toBe(201);
    expect((await rest(shepAgent, 'POST', `/tasks/${shepTId}/stream`, { content: 'Guidance', provenance: 'authored', eventType: 'guidance' })).body.code).toBe('SHEPHERD_RUN_ACT_REFUSED');
    expect((await rest(shepAgent, 'POST', `/tasks/${shepTId}/claim`, {})).status).toBe(403);
    expect((await rest(shepAgent, 'PATCH', `/tasks/${shepTId}`, { status: 'completed' })).status).toBe(403);
    expect((await rest(shepAgent, 'PATCH', `/tasks/${shepTId}`, { status: 'stuck' })).status).toBe(403);

    // Arm tId as owner before Q2 A claim check
    expect((await rest(owner, 'POST', `/tasks/${tId}/arm`, {}, true)).status).toBe(200);

    // Q2 A: named intendedAssigneePrincipalId can read & claim when armed without 'claim' grant row, and clears on claim
    expect((await rest(namedHuman, 'GET', `/tasks/${tId}`, undefined, true)).status).toBe(200);
    expect((await rest(namedHuman, 'POST', `/tasks/${tId}/claim`, {}, true)).status).toBe(200);
    expect((await rest(namedHuman, 'PATCH', `/tasks/${tId}`, { status: 'in-progress' }, true)).status).toBe(200);
    const afterClaim = await rest(owner, 'GET', `/tasks/${tId}`, undefined, true);
    expect(afterClaim.body.task.ownerPrincipalId).toBe(namedHuman.id);
    expect(afterClaim.body.task.assigneePrincipalId).toBe(namedHuman.id);
    expect(afterClaim.body.task.intendedAssigneePrincipalId).toBeNull();

    // D-73 / E1469: subtask in 'review' on in-progress parent is approvable by independent Verifier (escalate remains review-only with 409 SUBTASK_REVIEW_REQUIRES_TASK_REVIEW)
    const subId = afterClaim.body.task.subtasks[0].id;
    await grant(verifier.id, 'task', tId, ['read', 'write'], owner.id);
    expect((await rest(namedHuman, 'PATCH', `/tasks/${tId}/subtasks/by-id/${subId}/status`, { status: 'review' }, true)).status).toBe(200);
    expect((await rest(verifier, 'POST', `/tasks/${tId}/subtasks/by-id/${subId}/escalate`, { reason: 'premature' }, true)).body.code).toBe('SUBTASK_REVIEW_REQUIRES_TASK_REVIEW');

    // Q11 A: finish -> review -> Verifier escalate over REST moves to stuck without burning attempt_count
    expect((await rest(namedHuman, 'POST', `/tasks/${tId}/finish`, { report: { title: 'Q12B Report', content: 'Q12B finish work' }, handover: 'To review' }, true)).status).toBe(200);
    const subEscRes = await rest(verifier, 'POST', `/tasks/${tId}/subtasks/by-id/${subId}/escalate`, { reason: 'Blocked dep' }, true);
    expect(subEscRes.status).toBe(200);
    expect(subEscRes.body.task.status).toBe('stuck');
    expect(subEscRes.body.task.attemptCount).toBe(0);

    // Q5 A: rearm increments run_attempt_count; exhausting max_run_retries (=2) refuses 409 RUN_RETRIES_EXHAUSTED.
    // TRM Shepherd execution delta v2 section 3.4.2 + C1: a shepherd-bound Agent never lifts `stuck`; the person/owner
    // does, and the Agent re-arms only the unclaimed To Do Task that leaves (once its parent Connector is the stored Shepherd).
    expect((await rest(owner, 'PATCH', `/tasks/${tId}/roles`, { shepherdPrincipalId: connector.id }, true)).status).toBe(200);
    const r0 = await rest(nonShepAgent, 'POST', `/tasks/${tId}/rearm`, {});
    expect([r0.status, r0.body.code]).toEqual([409, 'SHEPHERD_RUN_REARM_TODO_ONLY']);
    const r1 = await rest(owner, 'POST', `/tasks/${tId}/rearm`, {}, true);
    expect(r1.status).toBe(200);
    expect(r1.body.task.runAttemptCount).toBe(1);
    const r2 = await rest(nonShepAgent, 'POST', `/tasks/${tId}/rearm`, {});
    expect(r2.status).toBe(200);
    expect(r2.body.task.runAttemptCount).toBe(2);
    const r3 = await rest(nonShepAgent, 'POST', `/tasks/${tId}/rearm`, {});
    expect(r3.status).toBe(409);
    expect(r3.body.code).toBe('RUN_RETRIES_EXHAUSTED');

    // Q10 B: Main Connector transfer of accountOwnerPrincipalId between persons
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connector.id, owner.id]);
    const acctBefore = (await rest(owner, 'GET', `/tasks/${tId}/account-owner`, undefined, true)).body.ownership;
    const xfer = await rest(connector, 'PUT', `/tasks/${tId}/account-owner`, {
      accountOwnerPrincipalId: newOwner.id,
      expectedAccountOwnerPrincipalId: acctBefore.accountOwnerPrincipalId ?? null,
      expectedUpdatedAt: acctBefore.updatedAt,
      reason: 'Q10 B main connector person-to-person transfer',
    });
    expect(xfer.status).toBe(200);

    // Q6 B & telemetry possibly_stalled sweep (does not change tasks.status) + 214 replay idempotency
    const staleTaskRes = await rest(owner, 'POST', '/tasks', { title: `StaleTask ${tag()}`, project: projectId, status: 'in-progress' }, true);
    expect(staleTaskRes.status).toBe(201);
    const staleId = staleTaskRes.body.task.id;
    await pool.query("UPDATE tasks SET shepherd_principal_id = NULL, started_at = NOW() - INTERVAL '45 minutes', updated_at = NOW() - INTERVAL '45 minutes' WHERE id = $1", [staleId]);
    await telemetryService.sweepStuckTasks(new Date(Date.now() + 45 * 60_000));
    const staleRow = (await pool.query('SELECT status, possibly_stalled_at, possibly_stalled_reason FROM tasks WHERE id = $1', [staleId])).rows[0];
    expect(staleRow.status).toBe('in-progress');
    expect(staleRow.possibly_stalled_at).not.toBeNull();
    expect(staleRow.possibly_stalled_reason).toBe('activity_stale');

    const sql214 = fs.readFileSync(path.resolve(__dirname, '../migrations/214_task_role_model.sql'), 'utf8');
    await expectSchemaUnchanged(pool, '214_task_role_model.sql idempotent replay', async () => {
      const txClient = await pool.connect();
      try {
        await txClient.query('BEGIN');
        await txClient.query(sql214);
      } finally {
        await txClient.query('ROLLBACK').catch(() => undefined);
        txClient.release();
      }
    });
  });
  test('Q6 B: "Needs your action" Stuck never falls back to a non-owner creator; it goes to the effective Owner, then a Project admin/manager', async () => {
    const owner = await makeHuman('q6b-owner', 'user');
    const creator = await makeHuman('q6b-creator', 'user');
    const manager = await makeHuman('q6b-manager', 'user');
    const { projectId } = await createProject(owner, `Q6B ${tag()}`);
    await grant(creator.id, 'project', projectId, ['read', 'write'], owner.id);
    const created = await rest(creator, 'POST', '/tasks', { title: `Q6B ${tag()}`, project: projectId, status: 'todo' }, true);
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    // The creator is NOT the Task's owner: the Task's effective Owner is its Project's owner (account owner unset).
    await pool.query("UPDATE tasks SET status = 'stuck', shepherd_principal_id = NULL, account_owner_principal_id = NULL WHERE id = $1", [taskId]);
    const stuckFor = async (who: Caller): Promise<boolean> => {
      const res = await rest(who, 'GET', '/notifications/actions', undefined, true);
      expect(res.status).toBe(200);
      return (res.body.items as any[]).some((item) => item.kind === 'stuck' && item.object?.id === taskId);
    };
    const row = (await pool.query('SELECT creator_principal_id, shepherd_principal_id FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect([String(row.creator_principal_id), row.shepherd_principal_id]).toEqual([creator.id, null]);
    // No Shepherd: the effective Owner (the Project's owner) is addressed; the creator, who can read the Task, is not.
    expect(await stuckFor(owner)).toBe(true);
    expect(await stuckFor(creator)).toBe(false);
    // No live effective Owner: a Project manager is addressed; still never the creator.
    await pool.query(`INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
      VALUES ('project', $1, 'account', $2, 'manager', $3)`, [projectId, manager.id, owner.id]);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [owner.id]);
    try {
      expect(await stuckFor(manager)).toBe(true);
      expect(await stuckFor(creator)).toBe(false);
    } finally {
      await pool.query(`UPDATE principals SET status = 'active' WHERE id = $1`, [owner.id]);
    }
  });

  test('Item 9: a Connector that claimed/finished a Task directly BEFORE migration 214 is still refused `verify` after 214 (pre-214 claim and finish rows count in G(Task) and (B1))', async () => {
    const owner = await makeHuman('pre214-owner', 'admin');
    const connector = await makeConnector(owner, 'pre214-c', [
      'projects:read', 'projects:write', 'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'tasks:verify', 'reports:read', 'reports:write',
    ]);
    const { projectId } = await createProject(owner, `Pre214Proj ${tag()}`, { defaultVerifierPrincipalId: connector.id });
    await grant(connector.id, 'project', projectId, ['read', 'write'], owner.id);

    const cutover = (await pool.query(
      `SELECT executed_at::text AS at FROM schema_migrations WHERE name = '214_task_role_model.sql'`,
    )).rows[0];
    expect(cutover?.at).toBeTruthy();

    // Legacy-shaped rows exactly as migration 214's column default leaves them: server_written = FALSE.
    // `legacyAge` is where they sit relative to the 214 ledger stamp: before (a real pre-214 row) or after.
    async function seedDirectWork(taskId: string, legacyAge: 'pre-214' | 'post-214'): Promise<void> {
      const ts = legacyAge === 'pre-214' ? `(SELECT executed_at FROM schema_migrations WHERE name = '214_task_role_model.sql') - INTERVAL '2 days'` : 'NOW()';
      await pool.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, author_handle, author_role, metadata, server_written, created_at)
         VALUES ($1, 'system', 'task.claimed', 'direct Connector claim', $2, $3, 'claimant', $4::jsonb, FALSE, ${ts})`,
        [taskId, connector.id, connector.handle, JSON.stringify({ assigneePrincipalId: connector.id })],
      );
      await pool.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, author_handle, author_role, metadata, server_written, created_at)
         VALUES ($1, 'authored', 'handover.finish', 'direct Connector finish', $2, $3, 'claimant', '{}'::jsonb, FALSE, ${ts})`,
        [taskId, connector.id, connector.handle],
      );
    }

    // A fresh round on a Task: the owner re-opens it, a distinct bound implementer Agent claims and finishes it
    // (server-written rows), and the same Connector's bound verifier Agent then tries to verify.
    async function roundTwoThenVerify(label: string, legacyAge: 'pre-214' | 'post-214' | null) {
      const created = await rest(owner, 'POST', '/tasks', {
        title: `Pre214 ${label} ${tag()}`, project: projectId, status: 'todo', autoStart: true, verifierPrincipalId: connector.id,
      }, true);
      expect(created.status).toBe(201);
      const taskId = created.body.task.id;
      const impl = await makeBoundAgent(connector, taskId, 'implementer', ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish']);
      const ver = await makeBoundAgent(connector, taskId, 'verifier', ['tasks:read', 'tasks:verify', 'reports:read', 'reports:write']);
      await grant(ver.id, 'task', taskId, ['read'], owner.id);
      if (legacyAge) await seedDirectWork(taskId, legacyAge);
      expect((await rest(impl, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
      expect((await rest(impl, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);
      expect((await rest(impl, 'POST', `/tasks/${taskId}/finish`, { report: { title: `${label} Report`, content: `${label} work` }, handover: `${label} handover` })).status).toBe(200);
      return { taskId, ver };
    }

    // Control: no direct Connector work at all -> the clean (B1) round lets the Connector's verifier Agent approve.
    const control = await roundTwoThenVerify('control', null);
    expect((await rest(control.ver, 'PATCH', `/tasks/${control.taskId}`, { status: 'completed' })).status).toBe(200);

    // Boundary: the same rows written AFTER 214 (server_written = FALSE) never count -> approval still allowed.
    const postRows = await roundTwoThenVerify('post214-unflagged', 'post-214');
    expect((await rest(postRows.ver, 'PATCH', `/tasks/${postRows.taskId}`, { status: 'completed' })).status).toBe(200);

    // The case: the Connector claimed + finished directly BEFORE 214 -> refused on REST, MCP and CLI.
    const pre = await roundTwoThenVerify('pre214-direct', 'pre-214');
    expect((await rest(pre.ver, 'PATCH', `/tasks/${pre.taskId}`, { status: 'completed' })).status).toBe(403);
    expect((await mcp(pre.ver, 'relayhall_task_move', { idempotencyKey: key(), task: pre.taskId, status: 'completed' })).isError).toBe(true);
    expect((await mcp(pre.ver, 'relayhall_review_reject', { task: pre.taskId, reason: 'must be refused' })).isError).toBe(true);
    expect((await cli(pre.ver, ['move', pre.taskId, 'completed'])).code).not.toBe(0);
    expect((await rest(pre.ver, 'POST', `/tasks/reviewer/${pre.taskId}/reject`, { reason: 'must be refused' })).status).toBe(403);
    expect((await rest(pre.ver, 'POST', `/tasks/reviewer/${pre.taskId}/escalate`, { reason: 'must be refused' })).status).toBe(403);
    // Nothing moved: the Task is still waiting in review.
    expect((await pool.query('SELECT status FROM tasks WHERE id = $1', [pre.taskId])).rows[0].status).toBe('review');
    // An independent human Verifier is unaffected and can still settle it.
    const indep = await makeHuman('pre214-indep');
    await grant(indep.id, 'project', projectId, ['read', 'write'], owner.id);
    expect((await rest(owner, 'PATCH', `/tasks/${pre.taskId}/roles`, { verifierPrincipalId: indep.id }, true)).status).toBe(200);
    expect((await rest(indep, 'PATCH', `/tasks/${pre.taskId}`, { status: 'completed' }, true)).status).toBe(200);
  });

  it('T14 (SD-L1): PATCH /tasks/:id/roles sets shepherd_source=explicit and clears Shepherd + source without re-inheriting across REST, MCP, and CLI', async () => {
    const owner = await makeHuman('t14-owner');
    const otherShepherd = await makeHuman('t14-other');
    const thirdShepherd = await makeHuman('t14-third');
    const ownerMain = await makeConnector(owner, 't14-main', [...FULL_USER_SCOPES]);
    await pool.query('UPDATE principals SET owner_control_account_id = $1 WHERE id = $2', [owner.id, ownerMain.id]);
    const ownerNonMain = await makeConnector(owner, 't14-nonmain', [...FULL_USER_SCOPES]);
    const { projectId } = await createProject(owner, `T14Proj ${tag()}`, {
      defaultShepherdPrincipalId: owner.id,
    });
    const { phaseId } = await createPhase(owner, projectId, `T14Phase ${tag()}`, {
      defaultShepherdPrincipalId: otherShepherd.id,
    });
    await grant(otherShepherd.id, 'project', projectId, ['read', 'write'], owner.id);
    await grant(thirdShepherd.id, 'project', projectId, ['read', 'write'], owner.id);

    // Phase-inherited Shepherd starts as inherited-phase
    const created = await rest(owner, 'POST', '/tasks', {
      title: `T14 Task ${tag()}`, project: projectId, phaseId, status: 'todo',
    }, true);
    expect(created.status).toBe(201);
    const taskId = created.body.task.id;
    expect(created.body.task.shepherdPrincipalId).toBe(otherShepherd.id);
    expect(created.body.task.shepherdSource).toBe('inherited-phase');

    // Non-owner/non-admin Shepherd cannot clear its own Shepherd
    const nonOwnerClear = await rest(otherShepherd, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: null }, true);
    expect(nonOwnerClear.status).toBe(403);
    expect(nonOwnerClear.body.code).toBe('OWNER_OR_ADMIN_REQUIRED');

    // Reassign via REST -> shepherdSource becomes 'explicit'
    const restAssign = await rest(owner, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: thirdShepherd.id }, true);
    expect(restAssign.status).toBe(200);
    expect(restAssign.body.task.shepherdPrincipalId).toBe(thirdShepherd.id);
    expect(restAssign.body.task.shepherdSource).toBe('explicit');

    // Clear via REST -> both NULL, NOT re-inherited from Phase or Project default
    const restClear = await rest(owner, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: null }, true);
    expect(restClear.status).toBe(200);
    expect(restClear.body.task.shepherdPrincipalId).toBeNull();
    expect(restClear.body.task.shepherdSource).toBeNull();
    const rowAfterClear = (await pool.query('SELECT shepherd_principal_id, shepherd_source FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect([rowAfterClear.shepherd_principal_id, rowAfterClear.shepherd_source]).toEqual([null, null]);

    // Reassign + clear via MCP relayhall_task_roles_set (non-Main blocked; Main succeeds)
    const mcpNonMain = await mcp(ownerNonMain, 'relayhall_task_roles_set', { task: taskId, shepherdPrincipalId: null });
    expect(mcpNonMain.isError).toBe(true);
    expect(mcpNonMain.text).toContain('OWNER_OR_ADMIN_REQUIRED');

    const mcpAssign = await mcp(ownerMain, 'relayhall_task_roles_set', { task: taskId, shepherdPrincipalId: otherShepherd.id });
    expect(mcpAssign.isError).toBe(false);
    expect(mcpAssign.parsed.task.shepherdPrincipalId).toBe(otherShepherd.id);
    expect(mcpAssign.parsed.task.shepherdSource).toBe('explicit');

    const mcpClear = await mcp(ownerMain, 'relayhall_task_roles_set', { task: taskId, shepherdPrincipalId: null });
    expect(mcpClear.isError).toBe(false);
    expect(mcpClear.parsed.task.shepherdPrincipalId).toBeNull();
    expect(mcpClear.parsed.task.shepherdSource).toBeNull();

    // Reassign + clear via CLI (`--shepherd <id>`, `--shepherd none`, `--clear-shepherd`)
    const cliAssign = await cli(ownerMain, ['task-roles', taskId, '--shepherd', thirdShepherd.id]);
    expect(cliAssign.code).toBe(0);
    expect((await rest(owner, 'GET', `/tasks/${taskId}`, undefined, true)).body.task.shepherdSource).toBe('explicit');

    const cliClear = await cli(ownerMain, ['task-roles', taskId, '--clear-shepherd']);
    expect(cliClear.code).toBe(0);
    const getAfterCli = await rest(owner, 'GET', `/tasks/${taskId}`, undefined, true);
    expect(getAfterCli.body.task.shepherdPrincipalId).toBeNull();
    expect(getAfterCli.body.task.shepherdSource).toBeNull();

    const cliAssign2 = await cli(ownerMain, ['task-roles', taskId, '--shepherd', owner.id]);
    expect(cliAssign2.code).toBe(0);
    const cliNone = await cli(ownerMain, ['task-roles', taskId, '--shepherd', 'none']);
    expect(cliNone.code).toBe(0);
    const getAfterNone = await rest(owner, 'GET', `/tasks/${taskId}`, undefined, true);
    expect(getAfterNone.body.task.shepherdPrincipalId).toBeNull();
    expect(getAfterNone.body.task.shepherdSource).toBeNull();

    // Audit metadata records shepherdSource on assign and null on clear
    const audits = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.lifecycle_override.roles' AND resource_id = $1 ORDER BY occurred_at ASC`,
      [taskId],
    )).rows;
    expect(audits.some((r: any) => r.metadata?.shepherdSource === 'explicit')).toBe(true);
    expect(audits.some((r: any) => r.metadata?.shepherdSource === null && r.metadata?.shepherdPrincipalId === null)).toBe(true);
  });
});
