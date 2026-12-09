/**
 * Card 01703f1f — Review-lifecycle defects (items 2 & 3 + TRM v1.4 non-Main mover pin)
 * across real REST, HTTP /mcp, and CLI against live PostgreSQL 16:
 *
 *   Item 2: Moving a Task with feedback / --notes writes the attributed note ATOMICALLY
 *           inside the single PATCH /tasks/:id transaction ONLY when the move commits
 *           (zero phantom note or notes-history row on 400/403/409 refusal).
 *   Item 3: Approving a subtask still in `empty` (or `in-progress`) answers HTTP 409
 *           SUBTASK_NOT_IN_REVIEW naming the required `review` state across REST, MCP,
 *           and CLI (never 500 SUBTASK_APPROVE_FAILED), while owner completionMode='owner'
 *           on PATCH .../status keeps its administrative path.
 *   Item 1 pin: Non-Main Connector moving a Task into `review` is refused 403 on BOTH
 *           subtask approve and whole-Task completion.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for review-lifecycle defects live suite');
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
  JWT_SECRET: process.env.JWT_SECRET || 'review-lifecycle-01703f1f-jwt-secret-012345',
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
const key = (): string => `rl01703f1f-${crypto.randomUUID()}`;

const FULL_SCOPES = [
  'projects:read', 'projects:write',
  'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'tasks:verify', 'tasks:shepherd',
  'reports:read', 'reports:write',
  'services:read', 'services:invoke',
  'principals:read', 'telemetry:write',
];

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

async function bootstrapMcp(caller: Caller): Promise<void> {
  const res = await mcp(caller, 'relayhall_brief_compile', { session: true });
  if (res.isError) throw new Error(`MCP bootstrap failed for ${caller.handle}: ${res.text}`);
}

async function makeHuman(label: string): Promise<Caller> {
  const handle = `rl-${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', 'user') RETURNING id`,
    [handle, `RL ${label}`],
  )).rows[0].id);
  const { token: sess } = await loginSessionService.mint({ principalId: id });
  const connId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'RL bootstrap conn', $3::jsonb) RETURNING id`,
    [`${handle}-boot`, id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId: connId, scopes: FULL_SCOPES, transport: 'any' },
    { principalId: id, handle, authMethod: 'system' },
  );
  const caller: Caller = {
    id, handle, accountId: id,
    cookieHeaders: { Cookie: `${SESSION_COOKIE_NAME}=${sess}` },
    bearerHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    token: cred.fullKey,
  };
  await bootstrapMcp(caller);
  return caller;
}

async function makeConnector(parent: Caller, label: string, scopes: string[] = FULL_SCOPES, mainControl = false): Promise<Caller> {
  const handle = `rl-conn-${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, owner_control_account_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, $3, 'RL connector', $4::jsonb) RETURNING id`,
    [handle, parent.id, mainControl ? parent.id : null, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId: id, scopes, transport: 'any' },
    { principalId: parent.id, handle: parent.handle, authMethod: 'system' },
  );
  const caller: Caller = {
    id, handle, accountId: parent.id,
    cookieHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    bearerHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    token: cred.fullKey,
  };
  await bootstrapMcp(caller);
  return caller;
}

async function makeVerifierAgent(connector: Caller, taskId: string, scopes: string[]): Promise<Caller> {
  const handle = `rl-ver-agent-${tag()}`;
  const warrant = await warrantService.create(
    {
      name: `RL Verifier Warrant ${tag()}`,
      holderPrincipalId: connector.id,
      anchors: [{ anchorType: 'task', anchorId: taskId }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
      ceilingScopes: scopes,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    { principalId: connector.accountId, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
    { principalId: connector.accountId, handle: connector.handle, authMethod: 'system' },
  );
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, minted_under_warrant_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'verifier', FALSE, $4, $5::jsonb) RETURNING id`,
    [handle, connector.id, taskId, warrant.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId: id, scopes, transport: 'any' },
    { principalId: connector.accountId, handle: connector.handle, authMethod: 'system' },
  );
  const caller: Caller = {
    id, handle, accountId: connector.accountId,
    cookieHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    bearerHeaders: { Authorization: `Bearer ${cred.fullKey}` },
    token: cred.fullKey,
  };
  await bootstrapMcp(caller);
  return caller;
}

async function grant(granteeId: string, resourceType: string, resourceId: string, verbs: string[], grantorId: string): Promise<void> {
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

async function cli(who: Caller, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, '--token', who.token, '--yes', ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: who.token, RELAYHALL_API_URL: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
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

describe('Card 01703f1f review-lifecycle defects (live PG16 REST/MCP/CLI)', () => {
  test('Item 2: refused move with feedback/notes writes ZERO note across REST, MCP, and CLI; succeeding move appends atomically once', async () => {
    const owner = await makeHuman('owner-i2');
    const verifier = await makeHuman('verifier-i2');
    const verifierConn = await makeConnector(verifier, 'ver');
    const workerConn = await makeConnector(owner, 'worker');

    const projRes = await rest(owner, 'POST', '/projects', { name: `RL Proj ${tag()}` }, true);
    expect(projRes.status).toBe(201);
    const projectId = projRes.body.project.id;
    const rev = String(projRes.body.project.revision);
    expect((await rest(owner, 'PUT', `/projects/${projectId}/default-verifier`, { principalId: verifierConn.id }, true, { 'If-Match': rev })).status).toBe(200);
    await grant(workerConn.id, 'project', projectId, ['read', 'write'], owner.id);
    await grant(verifierConn.id, 'project', projectId, ['read', 'write'], owner.id);

    const taskRes = await rest(owner, 'POST', '/tasks', {
      title: `Atomic Note ${tag()}`,
      project: projectId,
      status: 'review',
      notes: 'Initial note',
      subtasks: [{ text: 'subtask pending', status: 'empty' }],
    }, true);
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    const subtaskId = String(taskRes.body.task.subtasks[0].id);

    // Clear baseline history count
    const histCount = async () => Number((await pool.query(
      `SELECT count(*)::int AS n FROM task_history WHERE task_id = $1 AND event_type = 'notes'`, [taskId],
    )).rows[0].n);
    const readNotes = async () => (await pool.query('SELECT notes, status FROM tasks WHERE id = $1', [taskId])).rows[0];
    const baseHist = await histCount();

    // 1. Validation: feedback without status is refused 400 with zero write
    const noStatus = await rest(owner, 'PATCH', `/tasks/${taskId}`, { feedback: 'Orphan feedback' }, true);
    expect(noStatus).toMatchObject({ status: 400, body: { code: 'FEEDBACK_REQUIRES_STATUS' } });
    const badType = await rest(owner, 'PATCH', `/tasks/${taskId}`, { status: 'review', feedback: 123 }, true);
    expect(badType).toMatchObject({ status: 400, body: { code: 'INVALID_TASK_FEEDBACK' } });

    // 2. Refused move over REST (409 open subtask for Verifier; 403 non-Verifier for workerConn) -> zero note!
    const restRefused409 = await rest(verifierConn, 'PATCH', `/tasks/${taskId}`, { status: 'completed', feedback: 'Verifier accept REST 409' });
    expect(restRefused409.status).toBe(409);
    const restRefused403 = await rest(workerConn, 'PATCH', `/tasks/${taskId}`, { status: 'completed', feedback: 'Verifier accept REST 403' });
    expect(restRefused403.status).toBe(403);

    // 3. Refused move over MCP -> zero note and zero task.note.append record!
    const mcpKey = key();
    const mcpRefused = await mcp(verifierConn, 'relayhall_task_move', {
      idempotencyKey: mcpKey, task: taskId, status: 'completed', feedback: 'Verifier accept MCP 409',
    });
    expect(mcpRefused.isError).toBe(true);
    const workerMcpRefused = await mcp(workerConn, 'relayhall_task_move', {
      idempotencyKey: key(), task: taskId, status: 'completed', feedback: 'Verifier accept worker MCP 403',
    });
    expect(workerMcpRefused.isError).toBe(true);

    // 4. Refused move over CLI -> zero note!
    const cliRefused = await cli(verifierConn, ['move', taskId, 'completed', '--notes', 'Verifier accept CLI 409']);
    expect(cliRefused.code).not.toBe(0);
    const workerCliRefused = await cli(workerConn, ['move', taskId, 'completed', '--notes', 'Verifier accept worker CLI 403']);
    expect(workerCliRefused.code).not.toBe(0);

    expect(await readNotes()).toEqual({ notes: 'Initial note', status: 'review' });
    expect(await histCount()).toBe(baseHist);

    // Now move the subtask to review and approve it as verifierConn, then complete atomically with feedback
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subtaskId}/status`, { status: 'review' })).status).toBe(200);
    expect((await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${subtaskId}/approve`, {})).status).toBe(200);

    // Non-completed CLI move --notes + replayable MCP completion with feedback by verifierConn, PLUS tasks:verify-only Verifier Agent completion with feedback
    const cliMoveOk = await cli(workerConn, ['move', taskId, 'review', '--notes', 'Worker ready for re-check']);
    expect(cliMoveOk.code).toBe(0);
    expect((await readNotes()).notes).toContain('Initial note');
    expect((await readNotes()).notes).toContain('Worker ready for re-check');
    expect(await histCount()).toBe(baseHist + 1);

    // Long-lived verifierConn replays same idempotencyKey -> feedback recorded EXACTLY ONCE
    const winKey = key();
    const mcpOk1 = await mcp(verifierConn, 'relayhall_task_move', {
      idempotencyKey: winKey, task: taskId, status: 'completed', feedback: 'Verifier accept final',
    });
    const mcpOk2 = await mcp(verifierConn, 'relayhall_task_move', {
      idempotencyKey: winKey, task: taskId, status: 'completed', feedback: 'Verifier accept final',
    });
    expect(mcpOk1.isError).toBe(false);
    expect(mcpOk2.isError).toBe(false);

    // Also prove a tasks:verify-only Verifier Agent (NO tasks:write) can complete a Task in review with feedback atomically
    const verifyOnlyTask = await rest(owner, 'POST', '/tasks', { title: `VerifyOnly ${tag()}`, project: projectId, status: 'review' }, true);
    expect(verifyOnlyTask.status).toBe(201);
    const verifyOnlyTaskId = String(verifyOnlyTask.body.task.id);
    const verAgent = await makeVerifierAgent(verifierConn, verifyOnlyTaskId, ['tasks:read', 'tasks:verify']);
    await grant(verAgent.id, 'task', verifyOnlyTaskId, ['read'], owner.id);
    const mcpAgentOk = await mcp(verAgent, 'relayhall_task_move', {
      idempotencyKey: key(), task: verifyOnlyTaskId, status: 'completed', feedback: 'Agent verifier accept',
    });
    expect(mcpAgentOk.isError).toBe(false);
    const agentTaskRow = (await pool.query('SELECT status, notes FROM tasks WHERE id = $1', [verifyOnlyTaskId])).rows[0];
    expect(agentTaskRow.status).toBe('completed');
    expect(String(agentTaskRow.notes)).toContain('Agent verifier accept');

    const finalState = await readNotes();
    expect(finalState.status).toBe('completed');
    expect(String(finalState.notes)).toContain('Initial note');
    expect(String(finalState.notes)).toContain('Worker ready for re-check');
    expect(String(finalState.notes).split('Verifier accept final').length - 1).toBe(1);
    expect(await histCount()).toBe(baseHist + 2);
  });

  test('Item 3 & Item 1 pin: approving empty/in-progress subtask returns 409 SUBTASK_NOT_IN_REVIEW across REST, MCP, CLI; non-Main mover blocked 403 on both', async () => {
    const owner = await makeHuman('owner-i3');
    const verifier = await makeHuman('verifier-i3');
    const verifierConn = await makeConnector(verifier, 'ver');
    const workerConn = await makeConnector(owner, 'worker');

    const projRes = await rest(owner, 'POST', '/projects', { name: `RL SubProj ${tag()}` }, true);
    expect(projRes.status).toBe(201);
    const projectId = projRes.body.project.id;
    const rev = String(projRes.body.project.revision);
    expect((await rest(owner, 'PUT', `/projects/${projectId}/default-verifier`, { principalId: verifierConn.id }, true, { 'If-Match': rev })).status).toBe(200);
    await grant(workerConn.id, 'project', projectId, ['read', 'write'], owner.id);
    await grant(verifierConn.id, 'project', projectId, ['read', 'write'], owner.id);

    const taskRes = await rest(owner, 'POST', '/tasks', {
      title: `Subtask 409 ${tag()}`,
      project: projectId,
      status: 'review',
      subtasks: [
        { text: 'still empty', status: 'empty' },
        { text: 'in progress', status: 'in-progress' },
        { text: 'already in review', status: 'review' },
      ],
    }, true);
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    const emptySubId = String(taskRes.body.task.subtasks[0].id);
    const inProgSubId = String(taskRes.body.task.subtasks[1].id);
    const reviewSubId = String(taskRes.body.task.subtasks[2].id);

    // REST stable-id approve on empty -> 409 SUBTASK_NOT_IN_REVIEW (never 500 SUBTASK_APPROVE_FAILED)
    const restEmpty = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${emptySubId}/approve`, {});
    expect(restEmpty.status).toBe(409);
    expect(restEmpty.body).toMatchObject({ success: false, code: 'SUBTASK_NOT_IN_REVIEW' });
    expect(String(restEmpty.body.error)).toContain('review');
    expect(String(restEmpty.body.error)).toContain('empty');

    // REST stable-id approve on in-progress -> 409 SUBTASK_NOT_IN_REVIEW
    const restInProg = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${inProgSubId}/approve`, {});
    expect(restInProg.status).toBe(409);
    expect(restInProg.body).toMatchObject({ success: false, code: 'SUBTASK_NOT_IN_REVIEW' });
    expect(String(restInProg.body.error)).toContain('in-progress');

    // REST positional approve on empty -> 409 SUBTASK_NOT_IN_REVIEW
    const restPos = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/0/approve`, {});
    expect(restPos.status).toBe(409);
    expect(restPos.body).toMatchObject({ success: false, code: 'SUBTASK_NOT_IN_REVIEW' });

    // MCP relayhall_subtask_set completed on empty -> 409 SUBTASK_NOT_IN_REVIEW
    const mcpEmpty = await mcp(verifierConn, 'relayhall_subtask_set', {
      task: taskId, subtaskId: emptySubId, status: 'completed',
    });
    expect(mcpEmpty.isError).toBe(true);
    expect(mcpEmpty.text).toContain('409');
    expect(mcpEmpty.text).toContain('SUBTASK_NOT_IN_REVIEW');
    expect(mcpEmpty.text).toContain('review');

    // CLI approve-subtask on empty -> clean 409 SUBTASK_NOT_IN_REVIEW, never 500
    const cliEmpty = await cli(verifierConn, ['approve-subtask', taskId, '0']);
    expect(cliEmpty.code).not.toBe(0);
    expect(cliEmpty.stderr).toContain('SUBTASK_NOT_IN_REVIEW');
    expect(cliEmpty.stderr).not.toContain('SUBTASK_APPROVE_FAILED');

    // Positive control: subtask in `review` approves cleanly 200; and owner administrative completionMode='owner' still works on empty (E1417 option C: the human Account Owner keeps direct completion)
    expect((await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${reviewSubId}/approve`, {})).status).toBe(200);
    expect((await rest(owner, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${emptySubId}/status`, { status: 'completed', completionMode: 'owner' }, true)).status).toBe(200);

    // Item 1 non-Main Connector mover pin: grant verifier + verifierConn task write so verifierConn CAN move Task into review; once it does, BOTH subtask approve and Task complete refuse 403
    await grant(verifier.id, 'task', taskId, ['read', 'write'], owner.id);
    await grant(verifierConn.id, 'task', taskId, ['read', 'write'], owner.id);
    expect((await rest(owner, 'PATCH', `/tasks/${taskId}`, { status: 'todo' }, true)).status).toBe(200);
    expect((await rest(verifierConn, 'PATCH', `/tasks/${taskId}`, { status: 'review' })).status).toBe(200);
    const movedSubApprove = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${inProgSubId}/approve`, {});
    expect(movedSubApprove.status).toBe(403);
    const movedTaskComplete = await rest(verifierConn, 'PATCH', `/tasks/${taskId}`, { status: 'completed', feedback: 'should refuse mover' });
    expect(movedTaskComplete.status).toBe(403);
    expect(String((await pool.query('SELECT notes FROM tasks WHERE id = $1', [taskId])).rows[0].notes ?? '')).not.toContain('should refuse mover');
  });

  test('cf61fc47 D-73: independent Verifier approves/rejects slice subtasks on an in-progress epic across REST/MCP/CLI, preserves self-approval & escalate guards, and supports skip-with-note completion', async () => {
    const owner = await makeHuman('owner-d73');
    const verifier = await makeHuman('verifier-d73');
    const verifierConn = await makeConnector(verifier, 'ver-d73');
    const workerConn = await makeConnector(owner, 'worker-d73');

    const projRes = await rest(owner, 'POST', '/projects', { name: `D73 EpicProj ${tag()}` }, true);
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.body.project.id);
    const rev = String(projRes.body.project.revision);
    expect((await rest(owner, 'PUT', `/projects/${projectId}/default-verifier`, { principalId: verifierConn.id }, true, { 'If-Match': rev })).status).toBe(200);
    await grant(workerConn.id, 'project', projectId, ['read', 'write'], owner.id);
    await grant(verifierConn.id, 'project', projectId, ['read', 'write'], owner.id);

    const taskRes = await rest(owner, 'POST', '/tasks', {
      title: `D73 Epic ${tag()}`,
      project: projectId,
      status: 'todo',
      autoStart: true,
      subtasks: [
        { text: 'Slice 0 REST approve', status: 'empty' },
        { text: 'Slice 1 reject then MCP approve', status: 'empty' },
        { text: 'Slice 2 CLI approve', status: 'empty' },
        { text: 'Slice 3 leftovers skip', status: 'empty' },
        { text: 'Slice 4 self-submit guard', status: 'empty' },
      ],
    }, true);
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    const subs = taskRes.body.task.subtasks;
    const [s0, s1, s2, s3, s4] = subs.map((s: any) => String(s.id));

    // Todo parent still refuses subtask approve/reject with 409 SUBTASK_REVIEW_REQUIRES_TASK_REVIEW
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s0}/status`, { status: 'review' })).status).toBe(200);
    const todoApprove = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s0}/approve`, {});
    expect(todoApprove.status).toBe(409);
    expect(todoApprove.body.code).toBe('SUBTASK_REVIEW_REQUIRES_TASK_REVIEW');

    // Claim & start epic -> in-progress (ownerPrincipalId = workerConn)
    expect((await rest(workerConn, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);

    // 1) Independent Verifier approves s0 while parent epic remains in-progress (REST by-id)
    const app0 = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s0}/approve`, { reviewNote: 'Slice 0 verified' });
    expect(app0.status).toBe(200);
    expect(app0.body.task.status).toBe('in-progress');
    expect(app0.body.task.subtasks[0].status).toBe('completed');

    // 2) Implementer cannot self-approve s1 while parent is in-progress -> 403
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s1}/status`, { status: 'review' })).status).toBe(200);
    const selfApp = await rest(workerConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s1}/approve`, {});
    expect(selfApp.status).toBe(403);

    // 3) Escalate on in-progress parent still refuses 409 SUBTASK_REVIEW_REQUIRES_TASK_REVIEW (escalate moves Task from review -> stuck)
    const escInProg = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s1}/escalate`, { reason: 'cannot escalate in-progress' });
    expect(escInProg.status).toBe(409);
    expect(escInProg.body.code).toBe('SUBTASK_REVIEW_REQUIRES_TASK_REVIEW');

    // 4) Independent Verifier rejects s1 while parent stays in-progress -> empty + REJECTED note, then worker resubmits -> MCP relayhall_subtask_set approves!
    const rej1 = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s1}/reject`, { note: 'needs edge test' });
    expect(rej1.status).toBe(200);
    expect(rej1.body.task.status).toBe('in-progress');
    expect(rej1.body.task.subtasks[1].status).toBe('empty');
    expect(rej1.body.task.subtasks[1].reviewNote).toBe('REJECTED: needs edge test');
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s1}/status`, { status: 'review' })).status).toBe(200);
    const mcpApp1 = await mcp(verifierConn, 'relayhall_subtask_set', { task: taskId, subtaskId: s1, status: 'completed', note: 'MCP slice 1 verified' });
    expect(mcpApp1.isError).toBe(false);

    // 5) CLI approve-subtask approves s2 while parent remains in-progress
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s2}/status`, { status: 'review' })).status).toBe(200);
    const cliApp2 = await cli(verifierConn, ['approve-subtask', taskId, '2']);
    expect(cliApp2.code).toBe(0);
    const midRead = await rest(owner, 'GET', `/tasks/${taskId}`, undefined, true);
    expect(midRead.body.task.status).toBe('in-progress');
    expect(midRead.body.task.subtasks[1].status).toBe('completed');
    expect(midRead.body.task.subtasks[2].status).toBe('completed');

    // 6) Subtask self-mover guard on in-progress parent: if verifierConn itself moved s4 to review, verifierConn cannot approve s4 (403)
    await grant(verifier.id, 'task', taskId, ['read', 'write'], owner.id);
    await grant(verifierConn.id, 'task', taskId, ['read', 'write'], owner.id);
    expect((await rest(verifierConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s4}/status`, { status: 'review' })).status).toBe(200);
    expect((await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s4}/approve`, {})).status).toBe(403);
    expect((await rest(verifierConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s4}/status`, { status: 'completed' })).status).toBe(403);
    expect((await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s4}/reject`, { note: 'self-judge blocked' })).status).toBe(403);
    // Owner resets s4 and worker resubmits s4 -> verifierConn can now approve s4
    expect((await rest(owner, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s4}/status`, { status: 'empty' }, true)).status).toBe(200);
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${s4}/status`, { status: 'review' })).status).toBe(200);
    expect((await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s4}/approve`, {})).status).toBe(200);

    // 7) E1465 completion blocking & skip-with-note: empty s3 blocks completion (409), skipping s3 with rationale unblocks completion
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}`, { status: 'review' })).status).toBe(200);
    const blockedDone = await rest(verifierConn, 'PATCH', `/tasks/${taskId}`, { status: 'completed' });
    expect(blockedDone.status).toBe(409);
    const skipRes = await rest(verifierConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s3}/skip`, { note: 'Re-homed to post-RC backlog' });
    expect(skipRes.status).toBe(200);
    expect(skipRes.body.task.subtasks[3].status).toBe('skipped');
    expect(skipRes.body.task.subtasks[3].reviewNote).toBe('Re-homed to post-RC backlog');
    expect(skipRes.body.allCompleted).toBe(true);
    const doneRes = await rest(verifierConn, 'PATCH', `/tasks/${taskId}`, { status: 'completed' });
    expect(doneRes.status).toBe(200);
    expect(doneRes.body.task.status).toBe('completed');
  });

  test('E1500 4.6 & #199: tasks:verify-only assigned Verifier can skip subtasks on an in-progress Task, and open-subtask completion refuses identically across REST, MCP, and CLI', async () => {
    const owner = await makeHuman('owner-46');
    const verifier = await makeHuman('verifier-46');
    const verifierConn = await makeConnector(verifier, 'ver-46');
    const workerConn = await makeConnector(owner, 'worker-46');

    const projRes = await rest(owner, 'POST', '/projects', { name: `E1500-46 Proj ${tag()}` }, true);
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.body.project.id);
    const rev = String(projRes.body.project.revision);
    expect((await rest(owner, 'PUT', `/projects/${projectId}/default-verifier`, { principalId: verifierConn.id }, true, { 'If-Match': rev })).status).toBe(200);
    await grant(workerConn.id, 'project', projectId, ['read', 'write'], owner.id);

    const taskRes = await rest(owner, 'POST', '/tasks', {
      title: `Subtask 46 Parity ${tag()}`,
      project: projectId,
      status: 'todo',
      autoStart: true,
      subtasks: [
        { text: 'Verify-only skip by-id', status: 'empty' },
        { text: 'Verify-only skip by-index', status: 'empty' },
        { text: 'Remaining undecided subtask', status: 'empty' },
      ],
    }, true);
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    const [s0] = taskRes.body.task.subtasks.map((s: any) => String(s.id));
    expect((await rest(workerConn, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);

    // Assigned Verifier Agent with tasks:read + tasks:verify ONLY (zero tasks:write!) can skip via BOTH by-id and positional routes
    const verAgent = await makeVerifierAgent(verifierConn, taskId, ['tasks:read', 'tasks:verify']);
    await grant(verAgent.id, 'task', taskId, ['read'], owner.id);

    const skipById = await rest(verAgent, 'POST', `/tasks/${taskId}/subtasks/by-id/${s0}/skip`, { note: 'Skipped by verify-only agent (by-id)' });
    expect(skipById.status).toBe(200);
    expect(skipById.body.task.subtasks[0].status).toBe('skipped');

    const skipByIdx = await rest(verAgent, 'POST', `/tasks/${taskId}/subtasks/1/skip`, { note: 'Skipped by verify-only agent (index)' });
    expect(skipByIdx.status).toBe(200);
    expect(skipByIdx.body.task.subtasks[1].status).toBe('skipped');

    // Non-verifier claimant cannot skip (403)
    const workerSkip = await rest(workerConn, 'POST', `/tasks/${taskId}/subtasks/by-id/${s0}/skip`, {});
    expect(workerSkip.status).toBe(403);

    // Move task to review with s2 still in-progress -> completion refused identically across REST, MCP, and CLI
    expect((await rest(workerConn, 'PATCH', `/tasks/${taskId}`, { status: 'review' })).status).toBe(200);
    const expectedMsg = 'A task can be completed only when every subtask is completed or skipped';

    const restRefuse = await rest(verAgent, 'PATCH', `/tasks/${taskId}`, { status: 'completed' });
    expect(restRefuse.status).toBe(409);
    expect(String(restRefuse.body.error)).toContain(expectedMsg);

    const mcpRefuse = await mcp(verAgent, 'relayhall_task_move', { task: taskId, status: 'completed' });
    expect(mcpRefuse.isError).toBe(true);
    expect(mcpRefuse.text).toContain('409');
    expect(mcpRefuse.text).toContain(expectedMsg);

    const cliPrecheckRefuse = await cli(verAgent, ['move', taskId, 'completed']);
    expect(cliPrecheckRefuse.code).not.toBe(0);
    expect(cliPrecheckRefuse.stderr).toContain('subtask(s) not done');

    const cliForcedRefuse = await cli(verAgent, ['move', taskId, 'completed', '--force', '--confirm-override']);
    expect(cliForcedRefuse.code).not.toBe(0);
    expect(cliForcedRefuse.stderr).toContain(expectedMsg);

    const cliUpdateRefuse = await cli(verAgent, ['update', taskId, '--status', 'completed']);
    expect(cliUpdateRefuse.code).not.toBe(0);
    expect(cliUpdateRefuse.stderr).toContain(expectedMsg);
  });
});
