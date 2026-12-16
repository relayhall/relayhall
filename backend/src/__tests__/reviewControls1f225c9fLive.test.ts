/**
 * Card 1f225c9f: Task review — explain Stuck, count rework once, let a human extend the limit.
 *
 * Real-PostgreSQL + Express router + MCP + timeline live suite covering:
 *  - Legacy Stuck empty state (missing criteria, howToAdd/whoCanAdd, explicit noPriorReview, unrecorded origin)
 *  - In Progress idle alert vs direct assignee Stuck vs Verifier escalation vs exhaustion
 *  - Direct assignee Stuck before submission (REST + MCP, 0 review/run retries consumed, answer + resume)
 *  - Independent Verifier Approve (parent vs subtask scope) & Request changes (specific >=12 char feedback,
 *    archived reviewed snapshot, full decision history in task + timeline, bare move refused)
 *  - Atomic rejection counting (3/0 -> 1/2 -> 2/1 -> 3/0 Stuck), duplicate delivery, concurrent verdicts,
 *    no bypass via generic PATCH / finish / rearm, distinct from run retries / Shepherd interventions
 *  - Early explicit Verifier escalation (documents reason, 0 review attempts charged)
 *  - Authorized human-only bounded extension via panel (REST) and Main connector (MCP + instruction),
 *    refused self-extension (worker, Shepherd, Verifier, Agent), stale expectedLimit, bounds
 *  - Permission withdrawal (revoked write grant blocks Stuck raise; withdrawn Main appointment blocks extend/resume)
 *  - Signed-in task-to-timeline end-to-end check
 */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for reviewControls1f225c9fLive');
}
const parsed = new URL(TEST_DB_URL);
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
  JWT_SECRET: process.env.JWT_SECRET || 'review-controls-1f225c9f-jwt-secret-01234567',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'test',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(180_000);

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
}

const tag = () => `rc-${crypto.randomBytes(5).toString('hex')}`;
const key = () => `rk-${crypto.randomUUID()}`;

const ALL_SCOPES = [
  'projects:read', 'projects:write',
  'tasks:read', 'tasks:write', 'tasks:claim', 'tasks:finish', 'tasks:verify', 'tasks:shepherd',
  'reports:read', 'reports:write', 'services:read', 'services:invoke', 'principals:read',
];

let server: http.Server;
let origin: string;

async function call(who: Caller, method: string, path: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const payload: any = await res.json();
  const text = String(payload?.result?.content?.[0]?.text ?? JSON.stringify(payload?.error ?? payload));
  let parsedJson: any = null;
  try { parsedJson = JSON.parse(text); } catch { parsedJson = null; }
  return { status: res.status, isError: Boolean(payload?.result?.isError) || Boolean(payload?.error), text, parsed: parsedJson };
}

async function makeHuman(label: string, role: 'user' | 'admin' = 'user'): Promise<Caller> {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  )).rows[0].id);
  const sess = await loginSessionService.mint({ principalId: id });
  return { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` } };
}

async function makeConnector(label: string, parentId: string, mainOwner = false): Promise<Caller & { serviceId: string }> {
  const handle = `${label}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, owner_control_account_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, $3, 'test connector', $4::jsonb) RETURNING id`,
    [handle, parentId, mainOwner ? parentId : null, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 'presence', 1)`,
    [serviceId, handle, id],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify({ options: [], telemetry: { tier: 'presence', products: ['codex'] } }), crypto.createHash('sha256').update(handle).digest('hex')],
  );
  const cred = await principalService.issueCredential(
    { principalId: id, scopes: ALL_SCOPES, transport: 'any' },
    { principalId: parentId, handle: 'fixture', authMethod: 'system' },
  );
  const caller: Caller & { serviceId: string } = {
    id,
    handle,
    serviceId,
    headers: { Authorization: `Bearer ${cred.fullKey}` },
  };
  await mcp(caller, 'relayhall_brief_compile', { session: true });
  return caller;
}

async function makeAgent(parentConnector: Caller, taskId: string, boundRole: 'implementer' | 'verifier' | 'shepherd'): Promise<Caller> {
  const handle = `ag-${boundRole}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4, 'test bound agent', $5::jsonb) RETURNING id`,
    [handle, parentConnector.id, taskId, boundRole, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId: id, scopes: ['tasks:read', 'tasks:write', 'tasks:verify', 'reports:read'], transport: 'any' },
    { principalId: parentConnector.id, handle: parentConnector.handle, authMethod: 'system' },
  );
  const caller: Caller = { id, handle, headers: { Authorization: `Bearer ${cred.fullKey}` } };
  await mcp(caller, 'relayhall_brief_compile', { session: true });
  return caller;
}

async function grantProject(granteeId: string, projectId: string, grantorId: string, verb: 'read' | 'write') {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, projectId, verb, grantorId],
  );
}

async function createProject(ownerId: string, name: string): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
    [name, ownerId],
  )).rows[0].id);
  return id;
}

async function addPassingReport(taskId: string, authorId: string): Promise<string> {
  const content = 'npm test -- --runInBand passed\n12 tests passed';
  return String((await pool.query(
    `INSERT INTO reports (title, content, content_hash, summary, task_ids, author_principal_id, author_actor_id, origin, visibility)
     VALUES ($1, $2, $3, 'Passing verification proof', $4, $5::uuid, $5::text, 'api', 'shared') RETURNING id`,
    [`Report-${tag()}`, content, crypto.createHash('sha256').update(content).digest('hex'), [taskId], authorId],
  )).rows[0].id);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as any;
  origin = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('1f225c9f Task review & Stuck controls (live PostgreSQL)', () => {
  test('legacy Stuck empty state and In Progress idle alert are explained without fabricating prior reviews', async () => {
    const owner = await makeHuman('legacy-owner');
    const worker = await makeHuman('legacy-worker');
    const projectId = await createProject(owner.id, `Proj-${tag()}`);

    const legacyStuckId = String((await pool.query(
      `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id, account_owner_principal_id)
       VALUES ($1, 'Legacy stuck item with no criteria', 'stuck', 'shared', $2, $3, $4, $3) RETURNING id`,
      [`Legacy-${tag()}`, projectId, owner.id, worker.id],
    )).rows[0].id);

    const legacyRes = await call(owner, 'GET', `/tasks/${legacyStuckId}/review-controls`);
    expect(legacyRes.status).toBe(200);
    const c = legacyRes.body.controls;
    expect(c.review).toMatchObject({ used: 0, limit: 3, remaining: 3, exhausted: false, noPriorReview: true });
    expect(c.runRetries).toEqual({ used: 0, limit: 3 });
    expect(c.criteria.missing).toBe(false);
    expect(c.criteria.usingDefaultCriteria).toBe(true);
    expect(c.criteria.customCount).toBe(0);
    expect(c.criteria.count).toBeGreaterThanOrEqual(2);
    expect(c.criteria.howToAdd).toContain('success-criteria');
    expect(c.criteria.whoCanAdd).toContain('Verifier');
    expect(c.stuck).toMatchObject({
      origin: 'unrecorded',
      reviewConsumed: false,
    });
    expect(c.idle).toBeNull();

    // Separate In Progress inactivity alert is NOT Stuck
    const idleTaskId = String((await pool.query(
      `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id, account_owner_principal_id, possibly_stalled_at, possibly_stalled_reason)
       VALUES ($1, 'Idle in progress', 'in-progress', 'shared', $2, $3, $4, $3, NOW(), 'activity_stale') RETURNING id`,
      [`Idle-${tag()}`, projectId, owner.id, worker.id],
    )).rows[0].id);
    const idleRes = await call(owner, 'GET', `/tasks/${idleTaskId}/review-controls`);
    expect(idleRes.status).toBe(200);
    expect(idleRes.body.controls.stuck).toBeNull();
    expect(idleRes.body.controls.idle).toMatchObject({ reason: 'activity_stale' });
    expect(idleRes.body.controls.idle.label).toContain('not Stuck');

    // Slice D Part A: active execution lease suppresses contradictory activity_stale idle alert, while lease_expired preserves it
    const activeLeaseId = String((await pool.query(
      `INSERT INTO task_execution_leases (task_id, resource_key, harness, session_key, status, claimed_task_updated_at, expires_at)
       VALUES ($1, $2, 'openclaw', 'sess-live', 'active', NOW(), NOW() + interval '1 hour') RETURNING id`,
      [idleTaskId, `task:${idleTaskId}`],
    )).rows[0].id);
    expect(activeLeaseId).toBeTruthy();
    const activeSuppressedRes = await call(owner, 'GET', `/tasks/${idleTaskId}/review-controls`);
    expect(activeSuppressedRes.status).toBe(200);
    expect(activeSuppressedRes.body.controls.shepherdRecovery.preflight.livenessState).toBe('active');
    expect(activeSuppressedRes.body.controls.idle).toBeNull();

    // lease_expired must STILL surface idle alert even if a session/lease existed
    await pool.query(
      `UPDATE tasks SET possibly_stalled_reason = 'lease_expired' WHERE id = $1`,
      [idleTaskId],
    );
    const leaseExpiredRes = await call(owner, 'GET', `/tasks/${idleTaskId}/review-controls`);
    expect(leaseExpiredRes.status).toBe(200);
    expect(leaseExpiredRes.body.controls.idle).toMatchObject({ reason: 'lease_expired' });
  });

  test('direct assignee Stuck before submission requires structured fields, consumes 0 retries, supports answer + resume, and enforces permission withdrawal', async () => {
    const owner = await makeHuman('direct-owner');
    const assignee = await makeHuman('direct-assignee');
    const verifier = await makeHuman('direct-verifier');
    const projectId = await createProject(owner.id, `Proj-${tag()}`);
    await grantProject(assignee.id, projectId, owner.id, 'write');
    await grantProject(verifier.id, projectId, owner.id, 'read');

    const taskId = String((await pool.query(
      `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id, intended_assignee_principal_id, account_owner_principal_id, verifier_principal_id, success_criteria)
       VALUES ($1, 'Needs prod secret', 'in-progress', 'shared', $2, $3, $4, $4, $3, $5, $6::jsonb) RETURNING id`,
      [`Direct-${tag()}`, projectId, owner.id, assignee.id, verifier.id, JSON.stringify(['Verify connection'])],
    )).rows[0].id);

    // Non-assignee (verifier) cannot raise direct Stuck
    const verAttempt = await call(verifier, 'POST', `/tasks/${taskId}/stuck-escalations`, {
      reason: 'Blocked', question: 'Need key', evidence: '403', safeNextStep: 'Retry', requestKey: key(),
    });
    expect(verAttempt.status).toBe(403);

    // Missing required field fails closed
    const badShape = await call(assignee, 'POST', `/tasks/${taskId}/stuck-escalations`, {
      reason: 'Blocked', question: '', evidence: '403', safeNextStep: 'Retry', requestKey: key(),
    });
    expect(badShape.status).toBe(400);

    // Assignee raises Stuck with idempotent requestKey
    const rk = key();
    const raise1 = await call(assignee, 'POST', `/tasks/${taskId}/stuck-escalations`, {
      reason: 'Missing staging token',
      question: 'Please grant read token for staging-db.',
      evidence: 'psql exited 2: FATAL password auth failed',
      safeNextStep: 'Re-run migration dry run once token is provisioned.',
      requestKey: rk,
    });
    expect(raise1.status).toBe(201);
    expect(raise1.body.replayed).toBe(false);
    expect(raise1.body.controls.status).toBe('stuck');
    expect(raise1.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3, noPriorReview: true });
    expect(raise1.body.controls.runRetries).toEqual({ used: 0, limit: 3 });
    expect(raise1.body.controls.stuck).toMatchObject({ origin: 'assignee_blocker', reviewConsumed: false });

    // Duplicate delivery replays without creating a second row
    const raise2 = await call(assignee, 'POST', `/tasks/${taskId}/stuck-escalations`, {
      reason: 'Missing staging token',
      question: 'Please grant read token for staging-db.',
      evidence: 'psql exited 2: FATAL password auth failed',
      safeNextStep: 'Re-run migration dry run once token is provisioned.',
      requestKey: rk,
    });
    expect(raise2.status).toBe(200);
    expect(raise2.body.replayed).toBe(true);
    expect(raise2.body.controls.escalations).toHaveLength(1);

    const escalationId = raise1.body.escalation.id;

    // Generic PATCH cannot bypass an open direct-Stuck question
    const bypass = await call(owner, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect(bypass.status).toBe(409);
    expect(bypass.body.code).toBe('STUCK_RESUME_REQUIRED');

    // Resume without answering open question refuses 409 STUCK_RESPONSE_REQUIRED
    const resumeNoAnswer = await call(owner, 'POST', `/tasks/${taskId}/resume`, {
      guidance: 'Try again',
      requestKey: key(),
    });
    expect(resumeNoAnswer.status).toBe(409);
    expect(resumeNoAnswer.body.code).toBe('STUCK_RESPONSE_REQUIRED');

    // Authorized human answers question; duplicate delivery replays without creating a second timeline entry
    const answerKey = key();
    const answerRes = await call(owner, 'POST', `/tasks/${taskId}/stuck-escalations/${escalationId}/response`, {
      response: 'Provisioned staging-db read token in vault.',
      requestKey: answerKey,
    });
    expect(answerRes.status).toBe(200);
    expect(answerRes.body.replayed).toBe(false);
    expect(answerRes.body.escalation.response).toBe('Provisioned staging-db read token in vault.');
    expect(answerRes.body.controls.status).toBe('stuck'); // answering does not auto-resume

    const answerReplay = await call(owner, 'POST', `/tasks/${taskId}/stuck-escalations/${escalationId}/response`, {
      response: 'Provisioned staging-db read token in vault.',
      requestKey: answerKey,
    });
    expect(answerReplay.status).toBe(200);
    expect(answerReplay.body.replayed).toBe(true);

    // Authorized human resumes Task to To Do (duplicate delivery replays idempotently)
    const resumeKey1 = key();
    const resumeRes = await call(owner, 'POST', `/tasks/${taskId}/resume`, {
      guidance: 'Token is live; re-run dry run and submit.',
      requestKey: resumeKey1,
    });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.replayed).toBe(false);
    expect(resumeRes.body.task.status).toBe('todo');
    expect(resumeRes.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3 });

    const resumeReplay1 = await call(owner, 'POST', `/tasks/${taskId}/resume`, {
      guidance: 'Token is live; re-run dry run and submit.',
      requestKey: resumeKey1,
    });
    expect(resumeReplay1.status).toBe(200);
    expect(resumeReplay1.body.replayed).toBe(true);

    // Permission withdrawal: revoke assignee's project write grant + remove assignment -> assignee cannot raise Stuck again
    await pool.query(`DELETE FROM grants WHERE grantee_id = $1::uuid AND resource_id = $2::uuid`, [assignee.id, projectId]);
    await pool.query(`UPDATE tasks SET owner_principal_id = NULL, intended_assignee_principal_id = NULL WHERE id = $1::uuid`, [taskId]);
    const afterRevoke = await call(assignee, 'POST', `/tasks/${taskId}/stuck-escalations`, {
      reason: 'Another blocker', question: 'Help?', evidence: 'log', safeNextStep: 'wait', requestKey: key(),
    });
    expect(afterRevoke.status).toBe(403);
    const ctrlAfterRevoke = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(ctrlAfterRevoke.body.controls.status).toBe('todo');
    expect(ctrlAfterRevoke.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3 });

    // Delegated human admin permission withdrawal: revoking project write grant blocks extend/respond with unchanged allowance & state
    const delegatedAdmin = await makeHuman('delegated-admin');
    await grantProject(delegatedAdmin.id, projectId, owner.id, 'write');
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, 'project', $2::uuid, 'admin', $3::uuid)
       ON CONFLICT DO NOTHING`,
      [delegatedAdmin.id, projectId, owner.id],
    );
    await pool.query(`DELETE FROM grants WHERE grantee_id = $1::uuid AND resource_id = $2::uuid`, [delegatedAdmin.id, projectId]);
    const extAfterWithdraw = await call(delegatedAdmin, 'POST', `/tasks/${taskId}/review-limit/extensions`, {
      additionalAttempts: 1, reason: 'Withdrawn admin extend', channel: 'panel', expectedLimit: 3, requestKey: key(),
    });
    expect([403, 404]).toContain(extAfterWithdraw.status);
    const ctrlAfterAdminWithdraw = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(ctrlAfterAdminWithdraw.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3 });
    expect(ctrlAfterAdminWithdraw.body.controls.extensions).toHaveLength(0);

    // Signed-in task-to-timeline check shows raised, answered (single), and guidance (single)
    const tl = await call(owner, 'GET', `/tasks/${taskId}/timeline`);
    expect(tl.status).toBe(200);
    const types = tl.body.events.map((e: any) => e.eventType);
    expect(types).toEqual(expect.arrayContaining(['task.stuck_raised', 'task.stuck_answered', 'task.guidance', 'task.transitioned']));
    expect(tl.body.events.filter((e: any) => e.eventType === 'task.stuck_answered')).toHaveLength(1);
    expect(tl.body.events.filter((e: any) => e.eventType === 'task.guidance')).toHaveLength(1);
  });

  test('parent & subtask review, rework 1/2 -> 2/1 -> 3/0 Stuck, concurrent verdicts, generic bypass blocked, Main connector extension & resume', async () => {
    const owner = await makeHuman('flow-owner');
    const worker = await makeHuman('flow-worker');
    const shepherd = await makeHuman('flow-shepherd');
    const verifier = await makeHuman('flow-verifier');
    const mainConn = await makeConnector('flow-main', owner.id, true);
    const projectId = await createProject(owner.id, `Proj-${tag()}`);
    await grantProject(worker.id, projectId, owner.id, 'write');
    await grantProject(shepherd.id, projectId, owner.id, 'write');
    await grantProject(verifier.id, projectId, owner.id, 'write');

    const created = await call(owner, 'POST', '/tasks', {
      title: `Review flow ${tag()}`,
      description: 'Parent with 2 subtasks',
      project: projectId,
      subtasks: [{ text: 'Part A' }, { text: 'Part B' }],
    });
    expect(created.status).toBe(201);
    const taskId = created.body.task.id as string;
    const subA = created.body.task.subtasks[0].id as string;
    const subB = created.body.task.subtasks[1].id as string;
    await pool.query(
      `UPDATE tasks SET owner_principal_id = $2, verifier_principal_id = $3, shepherd_principal_id = $4, success_criteria = $5::jsonb WHERE id = $1`,
      [taskId, worker.id, verifier.id, shepherd.id, JSON.stringify(['All unit tests pass'])],
    );
    const reportId = await addPassingReport(taskId, worker.id);

    // Subtask approval completes only the reviewed subtask when Part B is still empty
    await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' });
    await call(worker, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subA}/status`, { status: 'review' });
    const appA = await call(verifier, 'POST', `/tasks/${taskId}/subtasks/by-id/${subA}/approve`, {});
    expect(appA.status).toBe(200);
    expect(appA.body.allCompleted).toBe(false);
    expect(appA.body.task.status).toBe('in-progress');

    // Parent/subtask gate: parent cannot complete while Part B is unfinished (403 before Review, 409 in Review)
    const prematureComplete = await call(verifier, 'PATCH', `/tasks/${taskId}`, { status: 'completed', feedback: 'Try early completion.' });
    expect(prematureComplete.status).toBe(403);

    // Submit Part B + Task to Review
    await call(worker, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subB}/status`, { status: 'review' });
    await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'review' });

    // Parent/subtask gate: parent still cannot complete while Part B is only in 'review'
    const prematureCompleteReview = await call(verifier, 'PATCH', `/tasks/${taskId}`, { status: 'completed', feedback: 'Part B not approved yet.' });
    expect(prematureCompleteReview.status).toBe(409);

    // Bare Verifier move without feedback is refused (no uncharged rejection)
    const bareMove = await call(verifier, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect(bareMove.status).toBe(400);
    expect(bareMove.body.code).toBe('REVIEW_FEEDBACK_REQUIRED');

    // Non-specific feedback (<12 chars) is refused
    const shortFeedback = await call(verifier, 'PATCH', `/tasks/${taskId}`, { status: 'todo', feedback: 'fix it' });
    expect(shortFeedback.status).toBe(400);
    expect(shortFeedback.body.code).toBe('REVIEW_FEEDBACK_NOT_SPECIFIC');

    // Rejection #1 via Verifier return with specific feedback: single charge (1 used / 2 remaining), archives reviewed snapshot, routes to todo
    const feedback1 = 'Part B is missing boundary test coverage for empty payload.';
    const rej1 = await call(verifier, 'PATCH', `/tasks/${taskId}`, {
      status: 'todo',
      feedback: feedback1,
    });
    expect(rej1.status).toBe(200);
    expect(rej1.body.task.status).toBe('todo');
    expect(rej1.body.task.attemptCount).toBe(1);
    const rej1Snapshot = rej1.body.task.reviewHistory[0].reviewedSnapshot;
    expect(rej1Snapshot).toMatchObject({
      reportIds: [reportId],
      subtasks: [
        expect.objectContaining({ id: subA, status: 'completed' }),
        expect.objectContaining({ id: subB, status: 'review' }),
      ],
    });
    expect(Number.isFinite(Date.parse(rej1Snapshot.taskUpdatedAt))).toBe(true);
    // Repeated return once already back in To Do is refused and does not double-charge
    const afterRej1Repeat = await call(verifier, 'PATCH', `/tasks/${taskId}`, {
      status: 'todo',
      feedback: 'Repeat return while already in todo.',
    });
    expect(afterRej1Repeat.status).toBe(403);
    const ctrl1 = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(ctrl1.body.controls.review).toMatchObject({ used: 1, limit: 3, remaining: 2, exhausted: false });
    expect(ctrl1.body.controls.review.decisions[0].charged).toBe(true);

    // Moving To Do -> In Progress -> Review does not charge another attempt (single charge through To Do)
    const moveInProg = await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' });
    expect(moveInProg.status).toBe(200);
    expect(moveInProg.body.task.attemptCount).toBe(1);

    // Resubmit and fire CONCURRENT Verifier rejections: must charge ONLY ONCE (2/3, 1 remaining)!
    await call(worker, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subB}/status`, { status: 'review' });
    await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    const [c1, c2] = await Promise.all([
      call(verifier, 'POST', `/tasks/reviewer/${taskId}/reject`, { reason: 'Concurrent verdict check: missing boundary check B.' }),
      call(verifier, 'POST', `/tasks/reviewer/${taskId}/reject`, { reason: 'Concurrent verdict check: missing boundary check B.' }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    expect(statuses[0]).toBe(200);
    expect([200, 409]).toContain(statuses[1]);
    const ctrl2 = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(ctrl2.body.controls.review).toMatchObject({ used: 2, limit: 3, remaining: 1, exhausted: false });

    // Rejection #3: leaves 0 remaining and moves directly to Stuck!
    await call(worker, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subB}/status`, { status: 'review' });
    await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    const rej3 = await call(verifier, 'POST', `/tasks/reviewer/${taskId}/reject`, {
      reason: 'Third failure: boundary case still throws 500 on null input.',
    });
    expect(rej3.status).toBe(200);
    expect(rej3.body.outcome.applied.status).toBe('stuck');
    expect(rej3.body.outcome.applied.attemptCount).toBe(3);

    const ctrl3 = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(ctrl3.body.controls.status).toBe('stuck');
    expect(ctrl3.body.controls.review).toMatchObject({ used: 3, limit: 3, remaining: 0, exhausted: true });
    expect(ctrl3.body.controls.runRetries).toEqual({ used: 0, limit: 3 });
    expect(ctrl3.body.controls.stuck).toMatchObject({ origin: 'review_attempts_exhausted', reviewConsumed: true });

    // No silent 4th attempt or generic bypass via PATCH, rearm, or resume while exhausted
    expect((await call(owner, 'PATCH', `/tasks/${taskId}`, { status: 'todo' })).status).toBe(409);
    expect((await call(owner, 'PATCH', `/tasks/${taskId}`, { status: 'review' })).status).toBe(409);
    expect((await call(shepherd, 'POST', `/tasks/${taskId}/rearm`, {})).status).toBe(409);
    expect((await call(owner, 'POST', `/tasks/${taskId}/resume`, { guidance: 'try again', requestKey: key() })).status).toBe(409);

    // Self-extension refused for worker, Shepherd, Verifier, and Agent
    for (const badActor of [worker, shepherd, verifier]) {
      const refused = await call(badActor, 'POST', `/tasks/${taskId}/review-limit/extensions`, {
        additionalAttempts: 1, reason: 'give me more tries', channel: 'panel', expectedLimit: 3, requestKey: key(),
      });
      expect(refused.status).toBe(403);
    }
    const verAgent = await makeAgent(mainConn, taskId, 'verifier');
    const agentRefused = await mcp(verAgent, 'relayhall_task_review_allowance_extend', {
      task: taskId, additionalAttempts: 1, reason: 'agent self-extend', instruction: 'extend myself', expectedLimit: 3, requestKey: key(),
    });
    expect(agentRefused.isError).toBe(true);

    // Bounded extension via Main connector MCP with explicit human instruction (3 -> 5, keeps 3 used, 2 left)
    const extKey = key();
    const extMcp = await mcp(mainConn, 'relayhall_task_review_allowance_extend', {
      task: taskId,
      additionalAttempts: 2,
      reason: 'Owner reviewed null-input edge case and granted 2 more review attempts',
      instruction: 'Add 2 review attempts to 1f225c9f task after clarifying null handling',
      guidance: 'Handle null input before validation',
      expectedLimit: 3,
      requestKey: extKey,
    });
    expect(extMcp.isError).toBe(false);
    expect(extMcp.parsed.extension).toMatchObject({
      channel: 'main_connector',
      priorLimit: 3,
      newLimit: 5,
      attemptsUsed: 3,
      remainingBefore: 0,
      remainingAfter: 2,
    });
    // Extending alone never resumes the Task, and generic PATCH by assignee still cannot bypass Resume
    expect(extMcp.parsed.controls.status).toBe('stuck');
    const postExtBypassTodo = await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect(postExtBypassTodo.status).toBe(403);
    const postExtBypassInProg = await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' });
    expect(postExtBypassInProg.status).toBe(403);
    expect(postExtBypassInProg.body.code).toBe('STUCK_RESUME_REQUIRED');
    const postExtOwnerBypass = await call(owner, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect(postExtOwnerBypass.status).toBe(409);
    expect(postExtOwnerBypass.body.code).toBe('STUCK_RESUME_REQUIRED');

    // Replay of exact same extension requestKey does not add twice
    const extReplay = await mcp(mainConn, 'relayhall_task_review_allowance_extend', {
      task: taskId,
      additionalAttempts: 2,
      reason: 'Owner reviewed null-input edge case and granted 2 more review attempts',
      instruction: 'Add 2 review attempts to 1f225c9f task after clarifying null handling',
      guidance: 'Handle null input before validation',
      expectedLimit: 3,
      requestKey: extKey,
    });
    expect(extReplay.parsed.replayed).toBe(true);
    expect(extReplay.parsed.controls.review).toMatchObject({ used: 3, limit: 5, remaining: 2 });

    // Separate authorized Resume returns Task to To Do, keeping used=3/5; duplicate delivery replays cleanly
    const resumeMcpKey = key();
    const resMcp = await mcp(mainConn, 'relayhall_task_resume', {
      task: taskId,
      guidance: 'Blocker resolved; fix null check and resubmit Part B',
      requestKey: resumeMcpKey,
    });
    expect(resMcp.isError).toBe(false);
    expect(resMcp.parsed.replayed).toBe(false);
    expect(resMcp.parsed.controls.status).toBe('todo');
    expect(resMcp.parsed.controls.review).toMatchObject({ used: 3, limit: 5, remaining: 2 });
    expect(resMcp.parsed.controls.runRetries).toEqual({ used: 0, limit: 3 });

    const resMcpReplay = await mcp(mainConn, 'relayhall_task_resume', {
      task: taskId,
      guidance: 'Blocker resolved; fix null check and resubmit Part B',
      requestKey: resumeMcpKey,
    });
    expect(resMcpReplay.isError).toBe(false);
    expect(resMcpReplay.parsed.replayed).toBe(true);

    // Explicit early Verifier escalation (0 review attempts charged) and final approval when all subtasks pass
    await call(worker, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subB}/status`, { status: 'review' });
    await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    const escReason = 'Needs owner confirmation on public API error code';
    const escRes = await call(verifier, 'POST', `/tasks/reviewer/${taskId}/escalate`, {
      reason: escReason,
    });
    expect(escRes.status).toBe(200);
    expect(escRes.body.task.status).toBe('stuck');
    expect(escRes.body.task.needsReview).toBe(true);
    const ctrlEsc = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(ctrlEsc.body.controls.review).toMatchObject({ used: 3, limit: 5, remaining: 2 });
    expect(ctrlEsc.body.controls.stuck).toMatchObject({ origin: 'verifier_escalation', reviewConsumed: false });

    // Generic PATCH by non-owner human assignee with write access (or owner) cannot bypass Verifier-escalated Stuck while attempts remain
    const workerBypassTodo = await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect(workerBypassTodo.status).toBe(403);
    for (const targetStatus of ['in-progress', 'review']) {
      const workerBypass = await call(worker, 'PATCH', `/tasks/${taskId}`, { status: targetStatus });
      expect(workerBypass.status).toBe(403);
      expect(workerBypass.body.code).toBe('STUCK_RESUME_REQUIRED');
    }
    const ownerBypass = await call(owner, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect(ownerBypass.status).toBe(409);
    expect(ownerBypass.body.code).toBe('STUCK_RESUME_REQUIRED');

    // Permission withdrawal on Main connector: removing owner_control_account_id blocks BOTH extend and resume with unchanged allowance & state
    await pool.query(`UPDATE principals SET owner_control_account_id = NULL WHERE id = $1`, [mainConn.id]);
    const mainExtendWithdrawn = await mcp(mainConn, 'relayhall_task_review_allowance_extend', {
      task: taskId, additionalAttempts: 1, reason: 'should refuse', instruction: 'extend after revoke', expectedLimit: 5, requestKey: key(),
    });
    expect(mainExtendWithdrawn.isError).toBe(true);
    const mainWithdrawn = await mcp(mainConn, 'relayhall_task_resume', {
      task: taskId, guidance: 'should refuse', requestKey: key(),
    });
    expect(mainWithdrawn.isError).toBe(true);
    const afterWithdrawCtrl = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(afterWithdrawCtrl.body.controls.status).toBe('stuck');
    expect(afterWithdrawCtrl.body.controls.review).toMatchObject({ used: 3, limit: 5, remaining: 2 });
    expect(afterWithdrawCtrl.body.controls.extensions).toHaveLength(1);

    // Owner still resumes via panel, worker fixes, Verifier approves Part B + completes -> completed
    await call(owner, 'POST', `/tasks/${taskId}/resume`, { guidance: 'Use 400 BAD_REQUEST', requestKey: key() });
    await call(worker, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subB}/status`, { status: 'review' });
    await call(worker, 'PATCH', `/tasks/${taskId}`, { status: 'review' });
    const appB = await call(verifier, 'POST', `/tasks/${taskId}/subtasks/by-id/${subB}/approve`, {});
    expect(appB.status).toBe(200);
    expect(appB.body.allCompleted).toBe(true);
    const completeParent = await call(verifier, 'PATCH', `/tasks/${taskId}`, {
      status: 'completed',
      feedback: 'All criteria and child gates verified.',
    });
    expect(completeParent.status).toBe(200);
    expect(completeParent.body.task.status).toBe('completed');

    // Signed-in task-to-timeline check traces specific feedback, single-charge To Do move, extension, escalation, guidance & archived snapshot
    const signedInTask = await call(owner, 'GET', `/tasks/${taskId}`);
    expect(signedInTask.status).toBe(200);
    expect(signedInTask.body.task.reviewHistory[0].reviewedSnapshot).toEqual(rej1Snapshot);
    const signedInTimeline = await call(owner, 'GET', `/tasks/${taskId}/timeline?limit=100`);
    expect(signedInTimeline.status).toBe(200);
    const tlText = JSON.stringify(signedInTimeline.body.events);
    expect(tlText).toContain(feedback1);
    expect(tlText).toContain('Third failure: boundary case still throws 500 on null input.');
    expect(tlText).toContain(escReason);
    expect(tlText).toContain('Use 400 BAD_REQUEST');
    const rej1Moves = signedInTimeline.body.events.filter(
      (e: any) => e.eventType === 'task.transitioned' && e.metadata?.from === 'review' && e.metadata?.to === 'todo' && e.metadata?.attemptsUsed === 1,
    );
    expect(rej1Moves).toHaveLength(1);

    // Also verify structured Verifier run on a subtask in review completes parent when all criteria & evidence pass
    const task2 = (await call(owner, 'POST', '/tasks', {
      title: `Verifier run ${tag()}`,
      description: 'Structured verifier run',
      project: projectId,
      subtasks: [{ text: 'Single check' }],
    })).body.task;
    await pool.query(
      `UPDATE tasks SET owner_principal_id = $2, verifier_principal_id = $3, success_criteria = $4::jsonb WHERE id = $1`,
      [task2.id, worker.id, verifier.id, JSON.stringify(['All unit tests pass'])],
    );
    await addPassingReport(task2.id, worker.id);
    await call(worker, 'PATCH', `/tasks/${task2.id}`, { status: 'in-progress' });
    await call(worker, 'PATCH', `/tasks/${task2.id}/subtasks/by-id/${task2.subtasks[0].id}/status`, { status: 'review', reviewNote: 'Tests pass in CI' });
    await call(worker, 'PATCH', `/tasks/${task2.id}`, { status: 'review' });
    const runPass = await call(verifier, 'POST', `/tasks/reviewer/${task2.id}/run`, {});
    expect(runPass.status).toBe(200);
    expect(runPass.body.outcome.decision).toBe('pass');
    expect(runPass.body.outcome.applied.status).toBe('completed');
  });

  test('Verifier-escalated Stuck: early escalation charges 0, generic PATCH by non-owner human assignee fails unchanged, and only authorized Resume succeeds after guidance & blocker checks', async () => {
    const owner = await makeHuman('veresc-owner');
    const assignee = await makeHuman('veresc-assignee');
    const adminAssignee = await makeHuman('veresc-admin-assignee', 'admin');
    const verifier = await makeHuman('veresc-verifier');
    const implConn = await makeConnector('veresc-impl', owner.id, false);
    const projectId = await createProject(owner.id, `Proj-${tag()}`);
    await grantProject(assignee.id, projectId, owner.id, 'write');
    await grantProject(adminAssignee.id, projectId, owner.id, 'write');
    await grantProject(verifier.id, projectId, owner.id, 'write');

    const created = await call(owner, 'POST', '/tasks', {
      title: `Verifier escalation guard ${tag()}`,
      description: 'Verify non-owner human assignee cannot bypass Resume',
      project: projectId,
      subtasks: [{ text: 'Implement change' }],
    });
    expect(created.status).toBe(201);
    const taskId = created.body.task.id as string;
    const subId = created.body.task.subtasks[0].id as string;
    await pool.query(
      `UPDATE tasks
          SET owner_principal_id = $2,
              verifier_principal_id = $3,
              success_criteria = $4::jsonb
        WHERE id = $1`,
      [taskId, assignee.id, verifier.id, JSON.stringify(['All checks pass'])],
    );

    await call(assignee, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' });
    await call(assignee, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subId}/status`, { status: 'review' });
    await call(assignee, 'PATCH', `/tasks/${taskId}`, { status: 'review' });

    // Early Verifier escalation charges 0 attempts and marks task Stuck needing review
    const esc = await call(verifier, 'POST', `/tasks/reviewer/${taskId}/escalate`, {
      reason: 'Need owner confirmation before continuing',
    });
    expect(esc.status).toBe(200);
    expect(esc.body.task).toMatchObject({ status: 'stuck', attemptCount: 0, maxRetries: 3, needsReview: true });
    const escCtrl = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(escCtrl.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3, exhausted: false });
    expect(escCtrl.body.controls.review.decisions[0]).toMatchObject({ decision: 'escalate', charged: false });
    expect(escCtrl.body.controls.stuck).toMatchObject({ origin: 'verifier_escalation', reviewConsumed: false });

    // Generic PATCH by non-owner human assignee with project write access MUST fail leaving state & counters unchanged
    const bypassTodo = await call(assignee, 'PATCH', `/tasks/${taskId}`, { status: 'todo' });
    expect(bypassTodo.status).toBe(403);
    for (const nextStatus of ['in-progress', 'review']) {
      const bypass = await call(assignee, 'PATCH', `/tasks/${taskId}`, { status: nextStatus });
      expect(bypass.status).toBe(403);
      expect(bypass.body.code).toBe('STUCK_RESUME_REQUIRED');
    }
    // Non-owner human assignee holding elevated role ('admin', bypassing agent status gate) MUST ALSO fail 409 STUCK_RESUME_REQUIRED on generic PATCH and 403 on self-Resume
    await pool.query(`UPDATE tasks SET intended_assignee_principal_id = $2 WHERE id = $1`, [taskId, adminAssignee.id]);
    for (const nextStatus of ['todo', 'in-progress', 'review']) {
      const adminBypass = await call(adminAssignee, 'PATCH', `/tasks/${taskId}`, { status: nextStatus });
      expect(adminBypass.status).toBe(409);
      expect(adminBypass.body.code).toBe('STUCK_RESUME_REQUIRED');
    }
    const adminSelfResume = await call(adminAssignee, 'POST', `/tasks/${taskId}/resume`, {
      guidance: 'Trying to self-resume as admin assignee', requestKey: key(),
    });
    expect(adminSelfResume.status).toBe(403);
    expect(adminSelfResume.body.code).toBe('REVIEW_EXTENSION_SELF');
    // Self-resume by standard assignee also fails 403
    const selfResume = await call(assignee, 'POST', `/tasks/${taskId}/resume`, {
      guidance: 'Trying to self-resume', requestKey: key(),
    });
    expect(selfResume.status).toBe(403);

    // State & counters unchanged after all failed bypass attempts
    const unchangedCtrl = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
    expect(unchangedCtrl.body.controls.status).toBe('stuck');
    expect(unchangedCtrl.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3 });
    expect(unchangedCtrl.body.controls.runRetries).toEqual({ used: 0, limit: 3 });

    // Authorized Resume enforces guidance check
    const noGuidance = await call(owner, 'POST', `/tasks/${taskId}/resume`, {
      guidance: '   ', requestKey: key(),
    });
    expect(noGuidance.status).toBe(400);
    expect(noGuidance.body.code).toBe('REVIEW_CONTROL_FIELD_REQUIRED');

    // Authorized Resume enforces blocker/connector-selectability check before transitioning
    try {
      await pool.query(`UPDATE connector_selectability_settings SET connector_selectability_enforced = TRUE WHERE id = TRUE`);
      await pool.query(`UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1`, [taskId, implConn.id]);
      const blockedResume = await call(owner, 'POST', `/tasks/${taskId}/resume`, {
        guidance: 'Contract confirmed; retry after re-enabling connector.', requestKey: key(),
      });
      expect(blockedResume.status).toBe(409);
      expect(blockedResume.body.code).toBe('CONNECTOR_SELECTION_INVALID');
      const stillStuck = await call(owner, 'GET', `/tasks/${taskId}/review-controls`);
      expect(stillStuck.body.controls.status).toBe('stuck');
      expect(stillStuck.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3 });

      // Owner explicitly confirms connector selection -> authorized Resume succeeds, leaving attemptCount at 0
      const assignShepRes = await call(owner, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: implConn.id });
      expect(assignShepRes.status).toBe(200);
      const resumeRk = key();
      const okResume = await call(owner, 'POST', `/tasks/${taskId}/resume`, {
        guidance: 'Contract confirmed and connector active; resume to To Do.', requestKey: resumeRk,
      });
      expect(okResume.status).toBe(200);
      expect(okResume.body.replayed).toBe(false);
      expect(okResume.body.task).toMatchObject({ status: 'todo', attemptCount: 0, maxRetries: 3, needsReview: false });
      expect(okResume.body.controls.review).toMatchObject({ used: 0, limit: 3, remaining: 3 });
      expect(okResume.body.controls.runRetries).toEqual({ used: 0, limit: 3 });
    } finally {
      await pool.query(`UPDATE connector_selectability_settings SET connector_selectability_enforced = FALSE WHERE id = TRUE`).catch(() => undefined);
    }
  });
});
