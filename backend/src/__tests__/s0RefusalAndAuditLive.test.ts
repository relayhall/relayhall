/**
 * F2 · MAIN S0 — Live Standard Refusal & Attributed Audit Drill (`d1`, `d18`, `m21`, `m26`, `m27`).
 *
 * Runs against a disposable PostgreSQL database and the production router + MCP
 * ingress + CLI binary:
 *  - `d1` / `m21`: Bearer callers (`principal_api_key`) hitting session-gated
 *    and role-gated endpoints receive the standard refusal block
 *    (`standard: 'BEARER_ACT_REQUIRES_SESSION'`, `actId`, `suggestion`, and
 *    `file` or `notFileable`) over REST, MCP (`errorFromRest`), and CLI
 *    (`cli/relayhall` stderr).
 *  - `d18` / `m26`: Every newly audited act in §4.2 (`task.access.set`,
 *    `phase.access.set`, `task.subtask.skip`, `task.subtask.reject`,
 *    `report.soft_delete`, `task.delete`, `phase.delete`,
 *    `service.descriptor_retire`, `service.retire`, `service.delete`) records an
 *    attributed `audit_events` row in the database.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { execFile } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is required: the S0 refusal and audit drill measures stored audit_events rows, '
      + 'so it never skips. Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.',
  );
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable =
  ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (
  !['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)
) {
  throw new Error('S0 refusal and audit drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { CLAUDE_CODE_DESCRIPTOR } = require('./fixtures/serviceDescriptors');

jest.setTimeout(180_000);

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

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}
interface Bearer extends Caller {
  credentialId: string;
  secretOnce: string;
  scopes: string[];
}
interface Answer {
  status: number;
  json: any;
}

async function call(
  who: Caller,
  method: string,
  routePath: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: who.headers.Authorization,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const mcpText = (answer: Answer): string => String(answer.json?.result?.content?.[0]?.text ?? '');
const mcpFailed = (answer: Answer): boolean => Boolean(answer.json?.result?.isError) || Boolean(answer.json?.error);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const idem = (label: string): string => `s0-${label}-${crypto.randomUUID()}`;

async function makeAccount(role: string, label = 'acct'): Promise<{ id: string; handle: string }> {
  const handle = `s0-${label}-${tag()}`;
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id, handle`,
    [handle, role],
  );
  return { id: String(result.rows[0].id), handle: String(result.rows[0].handle) };
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function registerConnector(
  owner: Caller,
  scopes: string[] = [
    'tasks:read',
    'tasks:write',
    'phases:read',
    'phases:write',
    'reports:read',
    'reports:write',
    'services:read',
    'skills:read',
    'warrants:read',
  ],
): Promise<Bearer> {
  const slug = `s0-conn-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug,
    name: slug,
    description: 'S0 refusal drill connector.',
    kind: 'connector',
    issueCredential: { scopes, label: slug, transport: 'any' },
  });
  expect(registered.status).toBe(201);
  const row = await pool.query('SELECT principal_id FROM services WHERE slug = $1', [slug]);
  const principalId = String(row.rows[0].principal_id);
  const secretOnce = String(registered.json.onboarding.credential.secretOnce);
  return {
    label: slug,
    principalId,
    scopes,
    secretOnce,
    credentialId: String(registered.json.onboarding.credential.credentialId),
    headers: { Authorization: `Bearer ${secretOnce}` },
  };
}

let adminAcct: { id: string; handle: string };
let ownerAcct: { id: string; handle: string };
let adminSession: Caller;
let ownerSession: Caller;
let connector: Bearer;

beforeAll(async () => {
  const app = buildApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  origin = `http://127.0.0.1:${addr.port}`;

  adminAcct = await makeAccount('admin', 'admin');
  ownerAcct = await makeAccount('user', 'owner');
  adminSession = await sessionFor('admin', adminAcct.id);
  ownerSession = await sessionFor('owner', ownerAcct.id);
  connector = await registerConnector(adminSession);
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('d1 & m21: Live Standard Refusal across REST, MCP, and CLI (§6.2, §8.1, §8.4, §8.5)', () => {
  let projectId: string;
  let phaseId: string;
  let taskId: string;

  beforeAll(async () => {
    const pRes = await call(
      ownerSession,
      'POST',
      '/projects',
      { name: `s0-proj-${tag()}`, description: 'S0 refusal drill project' },
      { 'Idempotency-Key': idem('proj') },
    );
    expect(pRes.status).toBe(201);
    projectId = String(pRes.json.project.id);

    const phRes = await call(
      ownerSession,
      'POST',
      '/phases',
      { projectId, name: `s0-phase-${tag()}`, goal: 'S0 phase goal' },
      { 'Idempotency-Key': idem('phase') },
    );
    expect(phRes.status).toBe(201);
    phaseId = String(phRes.json.phase.id);

    const tRes = await call(
      ownerSession,
      'POST',
      '/tasks',
      { title: `s0-task-${tag()}`, description: 'S0 refusal drill task', status: 'todo', project: projectId, phaseId },
      { 'Idempotency-Key': idem('task') },
    );
    expect(tRes.status).toBe(201);
    taskId = String(tRes.json.task.id);
  });

  it('returns standard refusal on POST /approvals/:id/approve (P1 / A-1) and POST /warrants (W1 / A-4)', async () => {
    const decideApproval = await call(
      connector,
      'POST',
      '/approvals/11111111-1111-4111-8111-111111111111/approve',
      {},
    );
    expect(decideApproval.status).toBe(403);
    expect(decideApproval.json).toMatchObject({
      code: 'SESSION_ONLY',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'P1',
      suggestion: expect.any(String),
      notFileable: {
        reason: expect.stringContaining('circular'),
      },
    });

    const postWarrants = await call(connector, 'POST', '/warrants', {
      holderPrincipalId: connector.principalId,
      scopes: ['tasks:read'],
      maxConcurrent: 1,
      maxTotal: 1,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(postWarrants.status).toBe(403);
    expect(postWarrants.json).toMatchObject({
      code: 'SESSION_ONLY',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'W1',
      suggestion: expect.any(String),
      file: {
        door: 'POST /delegation/access-requests',
        mcp: 'relayhall_access_request',
        cli: 'relayhall access-request file',
        kind: 'change',
        targetType: 'warrant.create',
      },
    });
  });

  it('returns standard refusal on *:admin routes (X1 task.access, X2 task.delete, X12 phase.delete) and per-id T5 bulk-archive', async () => {
    const patchAccess = await call(connector, 'PATCH', `/tasks/${taskId}/access`, {
      restricted: true,
      reason: 'Bearer attempt to flip access',
    });
    expect(patchAccess.status).toBe(403);
    expect(patchAccess.json).toMatchObject({
      code: 'FORBIDDEN',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'X1',
      file: {
        targetType: 'task.access',
        targetId: taskId,
      },
    });

    const delTask = await call(connector, 'DELETE', `/tasks/${taskId}`);
    expect(delTask.status).toBe(403);
    expect(delTask.json).toMatchObject({
      code: 'FORBIDDEN',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'X2',
      file: {
        targetType: 'task.delete',
        targetId: taskId,
      },
    });

    const delPhase = await call(connector, 'DELETE', `/phases/${phaseId}`);
    expect(delPhase.status).toBe(403);
    expect(delPhase.json).toMatchObject({
      code: 'FORBIDDEN',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'X12',
      file: {
        targetType: 'phase.delete',
        targetId: phaseId,
      },
    });

    const completeRes = await call(ownerSession, 'PATCH', `/tasks/${taskId}`, {
      status: 'completed',
    });
    expect(completeRes.status).toBe(200);

    const bulkArchive = await call(connector, 'POST', '/tasks/bulk-archive', {
      taskIds: [taskId],
    });
    expect(bulkArchive.status).toBe(200);
    expect(Array.isArray(bulkArchive.json.results)).toBe(true);
    expect(bulkArchive.json.results[0]).toMatchObject({
      id: taskId,
      archived: false,
      code: 'FORBIDDEN',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T5',
      file: {
        targetType: 'task.archive',
        targetId: taskId,
      },
    });
  });

  it('surfaces standard refusal guidance over MCP (relayhall_task_archive) and CLI (cli/relayhall)', async () => {
    const bootAns = await mcpCall(connector, 'relayhall_brief_compile', { session: true });
    expect(mcpFailed(bootAns)).toBe(false);
    const mcpAns = await mcpCall(connector, 'relayhall_task_archive', { task: taskId, idempotencyKey: idem('mcp-arch') });
    expect(mcpFailed(mcpAns)).toBe(true);
    const text = mcpText(mcpAns);
    expect(text).toContain(
      'A person decides this: file with relayhall_access_request (action `file`, kind `change`, targetType `task.archive`).',
    );
    expect(text).not.toContain('Use relayhall_principal_whoami');

    const cliPath = path.resolve(__dirname, '../../../cli/relayhall');
    const proc = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        'python3',
        [cliPath, '--api', origin, '--token', connector.secretOnce, 'archive', taskId],
        {
          env: {
            ...process.env,
            RELAYHALL_URL: origin,
            RELAYHALL_TOKEN: connector.secretOnce,
          },
          encoding: 'utf8',
        },
        (error: any, stdout: string, stderr: string) => {
          resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
    expect(proc.code).not.toBe(0);
    expect(proc.stderr).toContain('A person decides this: file with relayhall_access_request or relayhall access-request file --target-type task.archive.');
    expect(proc.stderr).toContain('file: relayhall access-request file --target-type task.archive');
  });
});

describe('d18 & m26: Live Attributed Audit Rows on every newly audited act (§4.2, E708)', () => {
  async function findAuditRow(action: string, resourceId: string): Promise<any> {
    const res = await pool.query(
      `SELECT action, outcome, actor_principal_id, actor_handle, auth_method,
              resource_type, resource_id, metadata
         FROM audit_events
        WHERE action = $1 AND resource_id = $2
        ORDER BY occurred_at DESC
        LIMIT 1`,
      [action, resourceId],
    );
    return res.rows[0] ?? null;
  }

  it('records attributed audit rows for task.access.set, phase.access.set, subtask skip/reject, report.soft_delete, task.delete, and phase.delete', async () => {
    const pRes = await call(
      ownerSession,
      'POST',
      '/projects',
      { name: `s0-audit-proj-${tag()}`, description: 'S0 audit drill project' },
      { 'Idempotency-Key': idem('audit-proj') },
    );
    expect(pRes.status).toBe(201);
    const projectId = String(pRes.json.project.id);

    const phRes = await call(
      ownerSession,
      'POST',
      '/phases',
      { projectId, name: `s0-audit-phase-${tag()}`, goal: 'S0 audit phase goal' },
      { 'Idempotency-Key': idem('audit-phase') },
    );
    expect(phRes.status).toBe(201);
    const phaseId = String(phRes.json.phase.id);
    const phaseRev = String(phRes.json.phase.revision);

    const tRes = await call(
      ownerSession,
      'POST',
      '/tasks',
      { title: `s0-audit-task-${tag()}`, description: 'S0 audit task', status: 'todo', project: projectId, phaseId },
      { 'Idempotency-Key': idem('audit-task') },
    );
    expect(tRes.status).toBe(201);
    const taskId = String(tRes.json.task.id);

    // 1. task.access.set
    const tAcc = await call(ownerSession, 'PATCH', `/tasks/${taskId}/access`, {
      restricted: true,
      reason: 'S0 live task access flip audit test',
    });
    expect(tAcc.status).toBe(200);
    const taskAccessAudit = await findAuditRow('task.access.set', taskId);
    expect(taskAccessAudit).not.toBeNull();
    expect(taskAccessAudit).toMatchObject({
      action: 'task.access.set',
      outcome: 'success',
      actor_principal_id: ownerAcct.id,
      actor_handle: ownerAcct.handle,
      auth_method: 'session',
      resource_type: 'task',
      resource_id: taskId,
    });

    // 2. phase.access.set
    const phAcc = await call(ownerSession, 'PATCH', `/phases/${phaseId}/access`, {
      revision: phaseRev,
      restricted: true,
      reason: 'S0 live phase access flip audit test',
    });
    expect(phAcc.status).toBe(200);
    const phaseAccessAudit = await findAuditRow('phase.access.set', phaseId);
    expect(phaseAccessAudit).not.toBeNull();
    expect(phaseAccessAudit).toMatchObject({
      action: 'phase.access.set',
      outcome: 'success',
      actor_principal_id: ownerAcct.id,
      actor_handle: ownerAcct.handle,
      auth_method: 'session',
      resource_type: 'phase',
      resource_id: phaseId,
    });

    // 3. task.subtask.skip & 4. task.subtask.reject
    const sub1Res = await call(
      ownerSession,
      'POST',
      `/tasks/${taskId}/subtasks`,
      { text: 'Subtask to skip' },
      { 'Idempotency-Key': idem('sub1') },
    );
    expect(sub1Res.status).toBe(201);
    const sub1Id = String(sub1Res.json.subtask.id);

    const skipRes = await call(
      adminSession,
      'POST',
      `/tasks/${taskId}/subtasks/by-id/${sub1Id}/skip`,
      {},
    );
    expect(skipRes.status).toBe(200);
    const skipAudit = await findAuditRow('task.subtask.skip', sub1Id);
    expect(skipAudit).not.toBeNull();
    expect(skipAudit).toMatchObject({
      action: 'task.subtask.skip',
      outcome: 'success',
      actor_principal_id: adminAcct.id,
      actor_handle: adminAcct.handle,
      auth_method: 'session',
      resource_type: 'subtask',
      resource_id: sub1Id,
    });

    // E1113 (TRM v1.4): subtask reject requires an independent Verifier on a 'review' Task.
    const verifierAcct = await makeAccount('user', 'verifier');
    const verifierSession = await sessionFor('verifier', verifierAcct.id);
    const rejectTaskRes = await call(
      ownerSession,
      'POST',
      '/tasks',
      {
        title: `s0-audit-reject-task-${tag()}`,
        description: 'S0 audit reject task',
        status: 'todo',
        project: projectId,
        phaseId,
      },
      { 'Idempotency-Key': idem('audit-reject-task') },
    );
    expect(rejectTaskRes.status).toBe(201);
    const rejectTaskId = String(rejectTaskRes.json.task.id);
    const rolesRes = await call(
      ownerSession,
      'PATCH',
      `/tasks/${rejectTaskId}/roles`,
      { verifierPrincipalId: verifierAcct.id },
    );
    expect(rolesRes.status).toBe(200);
    const toReviewRes = await call(
      ownerSession,
      'PATCH',
      `/tasks/${rejectTaskId}`,
      { status: 'review' },
      { 'Idempotency-Key': idem('audit-reject-review') },
    );
    expect(toReviewRes.status).toBe(200);

    const sub2Res = await call(
      adminSession,
      'POST',
      `/tasks/${rejectTaskId}/subtasks`,
      { text: 'Subtask to reject', status: 'review' },
      { 'Idempotency-Key': idem('sub2') },
    );
    expect(sub2Res.status).toBe(201);
    const sub2Id = String(sub2Res.json.subtask.id);

    const rejectRes = await call(
      verifierSession,
      'POST',
      `/tasks/${rejectTaskId}/subtasks/by-id/${sub2Id}/reject`,
      { note: 'Needs rework' },
    );
    expect(rejectRes.status).toBe(200);
    const rejectAudit = await findAuditRow('task.subtask.reject', sub2Id);
    expect(rejectAudit).not.toBeNull();
    expect(rejectAudit).toMatchObject({
      action: 'task.subtask.reject',
      outcome: 'success',
      actor_principal_id: verifierAcct.id,
      actor_handle: verifierAcct.handle,
      auth_method: 'session',
      resource_type: 'subtask',
      resource_id: sub2Id,
    });

    // 5. report.soft_delete
    const repRes = await call(
      ownerSession,
      'POST',
      '/reports',
      { title: `s0-report-${tag()}`, content: 'Report content for softDelete audit test', projectId },
      { 'Idempotency-Key': idem('rep') },
    );
    expect(repRes.status).toBe(201);
    const reportId = String(repRes.json.report.id);

    const delRep = await call(ownerSession, 'DELETE', `/reports/${reportId}`);
    expect(delRep.status).toBe(200);
    const repAudit = await findAuditRow('report.soft_delete', reportId);
    expect(repAudit).not.toBeNull();
    expect(repAudit).toMatchObject({
      action: 'report.soft_delete',
      outcome: 'success',
      actor_principal_id: ownerAcct.id,
      actor_handle: ownerAcct.handle,
      auth_method: 'session',
      resource_type: 'report',
      resource_id: reportId,
    });

    // 6. task.delete & 7. phase.delete (on fresh phase/task without task_access_audit / phase_access_audit ON DELETE RESTRICT rows)
    const delPhRes = await call(
      ownerSession,
      'POST',
      '/phases',
      { projectId, name: `s0-del-phase-${tag()}`, goal: 'S0 delete phase goal' },
      { 'Idempotency-Key': idem('del-phase') },
    );
    expect(delPhRes.status).toBe(201);
    const delPhaseId = String(delPhRes.json.phase.id);

    const delTRes = await call(
      ownerSession,
      'POST',
      '/tasks',
      { title: `s0-del-task-${tag()}`, description: 'S0 delete task', status: 'todo', project: projectId, phaseId: delPhaseId },
      { 'Idempotency-Key': idem('del-task') },
    );
    expect(delTRes.status).toBe(201);
    const delTaskId = String(delTRes.json.task.id);

    const delTask = await call(ownerSession, 'DELETE', `/tasks/${delTaskId}`);
    expect(delTask.status).toBe(200);
    const taskDelAudit = await findAuditRow('task.delete', delTaskId);
    expect(taskDelAudit).not.toBeNull();
    expect(taskDelAudit).toMatchObject({
      action: 'task.delete',
      outcome: 'success',
      actor_principal_id: ownerAcct.id,
      actor_handle: ownerAcct.handle,
      auth_method: 'session',
      resource_type: 'task',
      resource_id: delTaskId,
    });

    const delPhase = await call(ownerSession, 'DELETE', `/phases/${delPhaseId}`);
    expect(delPhase.status).toBe(200);
    const phaseDelAudit = await findAuditRow('phase.delete', delPhaseId);
    expect(phaseDelAudit).not.toBeNull();
    expect(phaseDelAudit).toMatchObject({
      action: 'phase.delete',
      outcome: 'success',
      actor_principal_id: ownerAcct.id,
      actor_handle: ownerAcct.handle,
      auth_method: 'session',
      resource_type: 'phase',
      resource_id: delPhaseId,
    });
  });

  it('records attributed audit rows for service.descriptor_retire, service.retire, and service.delete', async () => {
    const slug = `s0-svc-${tag()}`;
    const regRes = await call(adminSession, 'POST', '/services', {
      slug,
      name: slug,
      description: 'Service for S0 audit drill',
      kind: 'service',
    });
    expect(regRes.status).toBe(201);
    const serviceId = String(regRes.json.service.id);
    let revision = String(regRes.json.service.revision);

    const pubRes = await call(
      adminSession,
      'PUT',
      `/services/${serviceId}/descriptor`,
      { descriptor: CLAUDE_CODE_DESCRIPTOR },
      { 'If-Match': revision },
    );
    expect(pubRes.status).toBe(201);
    revision = String(pubRes.json.service.revision);

    // 8. service.descriptor_retire
    const retDescRes = await call(
      adminSession,
      'POST',
      `/services/${serviceId}/descriptor/versions/1/retire`,
      {},
      { 'If-Match': revision },
    );
    expect(retDescRes.status).toBe(200);
    const descAudit = await findAuditRow('service.descriptor_retire', serviceId);
    expect(descAudit).not.toBeNull();
    expect(descAudit).toMatchObject({
      action: 'service.descriptor_retire',
      outcome: 'success',
      actor_principal_id: adminAcct.id,
      actor_handle: adminAcct.handle,
      auth_method: 'session',
      resource_type: 'service',
      resource_id: serviceId,
    });

    // Fetch updated revision after descriptor retire
    const getSvc = await call(adminSession, 'GET', `/services/${serviceId}`);
    expect(getSvc.status).toBe(200);
    revision = String(getSvc.json.service.revision);

    // 9. service.retire
    const retSvcRes = await call(
      adminSession,
      'POST',
      `/services/${serviceId}/retire`,
      {},
      { 'If-Match': revision },
    );
    expect(retSvcRes.status).toBe(200);
    const retAudit = await findAuditRow('service.retire', serviceId);
    expect(retAudit).not.toBeNull();
    expect(retAudit).toMatchObject({
      action: 'service.retire',
      outcome: 'success',
      actor_principal_id: adminAcct.id,
      actor_handle: adminAcct.handle,
      auth_method: 'session',
      resource_type: 'service',
      resource_id: serviceId,
    });

    // 10. service.delete
    const delSvcRes = await call(adminSession, 'DELETE', `/services/${serviceId}`);
    expect(delSvcRes.status).toBe(200);
    const delAudit = await findAuditRow('service.delete', serviceId);
    expect(delAudit).not.toBeNull();
    expect(delAudit).toMatchObject({
      action: 'service.delete',
      outcome: 'success',
      actor_principal_id: adminAcct.id,
      actor_handle: adminAcct.handle,
      auth_method: 'session',
      resource_type: 'service',
      resource_id: serviceId,
    });
  });
});
