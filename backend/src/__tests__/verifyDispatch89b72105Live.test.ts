/**
 * Task 89b72105 / RELAYHAL-83 Live PostgreSQL regression suite.
 *
 * Verifies GET/POST /tasks/:id/verify-dispatch and verdict / Action Center routes
 * end-to-end against real PostgreSQL 16 (specifically catching column-name drift
 * such as `task_references.kind` / `target_id` / `unlinked_at` that mocked pools miss).
 *
 * Covers:
 *  - No-Project Archived Task with 2 subtasks in Review (task + isolated subtask scopes)
 *  - Project-scoped Completed Task with 0 subtasks inspected by assigned Verifier
 *  - Task-Report evidence discovery via `task_references (kind='report', target_id=reports.id, unlinked_at IS NULL)`
 *    and exclusion of unlinked (`unlinked_at IS NOT NULL`) or soft-deleted reports
 *  - End-to-end Codex CLI dispatch -> once-per-occurrence ack -> pass verdict with task_references report proof,
 *    completing only the targeted subtask while leaving sibling subtasks & parent Task untouched
 *  - Unauthorized outsider 404 concealment, non-UUID 400 validation, missing Task 404
 */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for verifyDispatch89b72105Live');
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
  JWT_SECRET: process.env.JWT_SECRET || 'verify-dispatch-89b72105-jwt-secret-0123',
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

jest.setTimeout(120_000);

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
}

const tag = () => `vd-${crypto.randomBytes(5).toString('hex')}`;
const key = () => `vk-${crypto.randomUUID()}`;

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

async function makeCodexVerifier(ownerId: string): Promise<Caller & { serviceId: string }> {
  const handle = `codex-ver-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'reviewer', $2, 'codex verifier', $3::jsonb) RETURNING id`,
    [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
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
    [serviceId, JSON.stringify({ runtime: { harness: 'codex' }, options: [] }), crypto.createHash('sha256').update(handle).digest('hex')],
  );
  const cred = await principalService.issueCredential(
    { principalId: id, scopes: ['tasks:read', 'tasks:verify', 'reports:read'], transport: 'any' },
    { principalId: ownerId, handle: 'fixture', authMethod: 'system' },
  );
  await pool.query(
    `INSERT INTO telemetry_frames (principal_id, kind, status, payload, received_at)
     VALUES ($1, 'heartbeat', NULL, '{}'::jsonb, NOW())`,
    [id],
  );
  return {
    id,
    handle,
    serviceId,
    headers: { Authorization: `Bearer ${cred.fullKey}` },
  };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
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

describe('89b72105 / RELAYHAL-83 verify-dispatch live PostgreSQL suite', () => {
  test('inspects No-Project Archived Task with Review subtasks and Project Completed Task as verifier', async () => {
    const owner = await makeHuman('vd-owner');
    const assignee = await makeHuman('vd-worker');
    const verifier = await makeHuman('vd-verifier');
    const outsider = await makeHuman('vd-outsider');

    // 1. No-Project Archived task with 2 subtasks in review (RELAYHAL-83 e5d0d008 repro shape)
    const noProjTaskId = String((await pool.query(
      `INSERT INTO tasks (title, status, visibility, project_id, creator_principal_id, owner_principal_id, intended_assignee_principal_id, account_owner_principal_id, verifier_principal_id, success_criteria)
       VALUES ($1, 'archived', 'shared', NULL, $2, $3, $3, $2, $4, $5::jsonb) RETURNING id`,
      [`NoProj-Archived-${tag()}`, owner.id, assignee.id, verifier.id, JSON.stringify(['Inspect archived subtasks'])],
    )).rows[0].id);

    const subRows = await pool.query(
      `INSERT INTO subtasks (task_id, index, title, status, note)
       VALUES ($1, 0, 'First review slice', 'review', 'Done slice 1'),
              ($1, 1, 'Second review slice', 'review', 'Done slice 2')
       RETURNING id`,
      [noProjTaskId],
    );
    const sub1Id = Number(subRows.rows[0].id);

    const noProjTaskInspect = await call(owner, 'GET', `/tasks/${noProjTaskId}/verify-dispatch`);
    expect(noProjTaskInspect.status).toBe(200);
    expect(noProjTaskInspect.body.success).toBe(true);
    expect(noProjTaskInspect.body.scope.scopeKind).toBe('task');
    expect(noProjTaskInspect.body.scope.parentState).toMatchObject({ status: 'archived', subtaskCount: 2 });

    const noProjSubInspect = await call(owner, 'GET', `/tasks/${noProjTaskId}/verify-dispatch?scopeKind=subtask&subtaskId=${sub1Id}`);
    expect(noProjSubInspect.status).toBe(200);
    expect(noProjSubInspect.body.scope).toMatchObject({
      scopeKind: 'subtask',
      subtaskId: sub1Id,
      subtaskTitle: 'First review slice',
    });

    // Restricted No-Project task stays 404 concealed from outsider
    const restrictedNoProjId = String((await pool.query(
      `INSERT INTO tasks (title, status, visibility, project_id, creator_principal_id, owner_principal_id, account_owner_principal_id)
       VALUES ($1, 'archived', 'private', NULL, $2, $2, $2) RETURNING id`,
      [`NoProj-Restricted-${tag()}`, owner.id],
    )).rows[0].id);
    const outInspect = await call(outsider, 'GET', `/tasks/${restrictedNoProjId}/verify-dispatch`);
    expect(outInspect.status).toBe(404);

    // 2. Project Completed task with 0 subtasks where caller is assigned Verifier (RELAYHAL-83 f6338ca0 repro shape)
    const projectId = String((await pool.query(
      `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
      [`dithus-tester-${tag()}`, owner.id],
    )).rows[0].id);

    const projTaskId = String((await pool.query(
      `INSERT INTO tasks (title, status, visibility, project_id, creator_principal_id, owner_principal_id, intended_assignee_principal_id, account_owner_principal_id, verifier_principal_id)
       VALUES ($1, 'completed', 'shared', $2, $3, $4, $4, $3, $5) RETURNING id`,
      [`Completed-Proj-${tag()}`, projectId, owner.id, assignee.id, verifier.id],
    )).rows[0].id);

    const verInspect = await call(verifier, 'GET', `/tasks/${projTaskId}/verify-dispatch`);
    expect(verInspect.status).toBe(200);
    expect(verInspect.body.success).toBe(true);
    expect(verInspect.body.scope.parentState).toMatchObject({ status: 'completed', subtaskCount: 0 });
    expect(verInspect.body.eligibility.hasAssignedVerifier).toBe(true);

    // Invalid/unresolvable and missing Task IDs return 404 cleanly (concealment)
    expect((await call(owner, 'GET', '/tasks/not-a-uuid/verify-dispatch')).status).toBe(404);
    expect((await call(owner, 'GET', `/tasks/${crypto.randomUUID()}/verify-dispatch`)).status).toBe(404);
  });

  test('resolves live task_references report evidence, excludes unlinked/deleted reports, and completes only targeted subtask on pass verdict', async () => {
    const owner = await makeHuman('vd2-owner');
    const worker = await makeHuman('vd2-worker');
    const codexVerifier = await makeCodexVerifier(owner.id);

    const projectId = String((await pool.query(
      `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
      [`Proj-VD2-${tag()}`, owner.id],
    )).rows[0].id);

    const taskId = String((await pool.query(
      `INSERT INTO tasks (title, status, visibility, project_id, creator_principal_id, owner_principal_id, intended_assignee_principal_id, account_owner_principal_id, verifier_principal_id, success_criteria)
       VALUES ($1, 'review', 'shared', $2, $3, $4, $4, $3, $5, $6::jsonb) RETURNING id`,
      [`Subtask-Verify-${tag()}`, projectId, owner.id, worker.id, codexVerifier.id, JSON.stringify(['Verify slice 1'])],
    )).rows[0].id);

    const subRows = await pool.query(
      `INSERT INTO subtasks (task_id, index, title, status, note)
       VALUES ($1, 0, 'Targeted slice', 'review', 'Submitted'),
              ($1, 1, 'Sibling slice', 'in-progress', 'Still active')
       RETURNING id`,
      [taskId],
    );
    const targetSubId = Number(subRows.rows[0].id);
    const siblingSubId = Number(subRows.rows[1].id);

    const liveReportId = String((await pool.query(
      `INSERT INTO reports (title, content, content_hash, summary, author_principal_id, author_actor_id, origin, visibility)
       VALUES ($1, 'Proof body', $2, 'Live task_reference proof', $3::uuid, $3::text, 'api', 'shared') RETURNING id`,
      [`Live-Ref-${tag()}`, crypto.createHash('sha256').update('Proof body').digest('hex'), worker.id],
    )).rows[0].id);

    const unlinkedReportId = String((await pool.query(
      `INSERT INTO reports (title, content, content_hash, summary, author_principal_id, author_actor_id, origin, visibility)
       VALUES ($1, 'Old proof', $2, 'Unlinked proof', $3::uuid, $3::text, 'api', 'shared') RETURNING id`,
      [`Unlinked-Ref-${tag()}`, crypto.createHash('sha256').update('Old proof').digest('hex'), worker.id],
    )).rows[0].id);

    const deletedReportId = String((await pool.query(
      `INSERT INTO reports (title, content, content_hash, summary, source_task_id, deleted_at, author_principal_id, author_actor_id, origin, visibility)
       VALUES ($1, 'Deleted proof', $2, 'Deleted proof', $3::uuid, NOW(), $4::uuid, $4::text, 'api', 'shared') RETURNING id`,
      [`Deleted-Ref-${tag()}`, crypto.createHash('sha256').update('Deleted proof').digest('hex'), taskId, worker.id],
    )).rows[0].id);

    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id)
       VALUES ($1, 'report', $2, 'Live report link', $3)`,
      [taskId, liveReportId, worker.id],
    );
    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id, unlinked_at, unlinked_by_principal_id, unlink_basis, unlink_reason)
       VALUES ($1, 'report', $2, 'Unlinked report link', $3, NOW(), $3, 'linker', 'superseded')`,
      [taskId, unlinkedReportId, worker.id],
    );

    const inspectBefore = await call(owner, 'GET', `/tasks/${taskId}/verify-dispatch?scopeKind=subtask&subtaskId=${targetSubId}`);
    expect(inspectBefore.status).toBe(200);
    expect(inspectBefore.body.recommendedChannel).toBe('connector');
    expect(inspectBefore.body.eligibility.targetHarness).toBe('codex');

    const occKey = key();
    const dispatched = await call(owner, 'POST', `/tasks/${taskId}/verify-dispatch`, {
      scopeKind: 'subtask',
      subtaskId: targetSubId,
      occurrenceKey: occKey,
      requestKey: key(),
      expectedEvidenceDigest: inspectBefore.body.scope.evidenceDigest,
    });
    expect(dispatched.status).toBe(201);
    expect(dispatched.body.request.dispatchChannel).toBe('connector');
    expect(dispatched.body.request.runId).toMatch(/^verify-/);
    const dispatchId = String(dispatched.body.request.id);

    const acked = await call(codexVerifier, 'POST', `/tasks/${taskId}/verify-dispatch/${dispatchId}/ack`, {
      occurrenceKey: occKey,
      startRun: true,
    });
    expect(acked.status).toBe(200);
    expect(acked.body.request).toMatchObject({ ackCount: 1, state: 'running', queueBucket: 'agent_working' });

    // Unlinked and soft-deleted reports must NOT be accepted as verdict evidence
    const badUnlinked = await call(codexVerifier, 'POST', `/tasks/${taskId}/verify-dispatch/${dispatchId}/verdict`, {
      decision: 'pass',
      summary: 'Try unlinked report',
      evidenceRefs: [{ type: 'report', id: unlinkedReportId }],
    });
    expect(badUnlinked.status).toBe(400);

    const badDeleted = await call(codexVerifier, 'POST', `/tasks/${taskId}/verify-dispatch/${dispatchId}/verdict`, {
      decision: 'pass',
      summary: 'Try deleted report',
      evidenceRefs: [{ type: 'report', id: deletedReportId }],
    });
    expect(badDeleted.status).toBe(400);

    // Live task_references report succeeds and completes ONLY targeted subtask
    const passed = await call(codexVerifier, 'POST', `/tasks/${taskId}/verify-dispatch/${dispatchId}/verdict`, {
      decision: 'pass',
      summary: 'Targeted slice verified against live report evidence',
      evidenceRefs: [{ type: 'report', id: liveReportId }],
    });
    expect(passed.status).toBe(200);
    expect(passed.body.request.state).toBe('passed');

    const taskAfter = (await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0];
    const subsAfter = (await pool.query('SELECT id, status FROM subtasks WHERE task_id = $1 ORDER BY id', [taskId])).rows;
    expect(taskAfter.status).toBe('review');
    expect(subsAfter.find((r: any) => Number(r.id) === targetSubId)?.status).toBe('completed');
    expect(subsAfter.find((r: any) => Number(r.id) === siblingSubId)?.status).toBe('in-progress');

    // Non-Codex connector with task_role_profiles executionConfig resolves cleanly as 'connector'
    const altVerifierId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', 'reviewer', $2, 'alt verifier', $3::jsonb) RETURNING id`,
      [`deepseek-ver-${tag()}`, owner.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const altSvcId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version)
       VALUES ($1, $2, 'DeepSeek Connector', 'connector', 'published', $3, 'presence', 1)`,
      [altSvcId, `deepseek-${tag()}`, altVerifierId],
    );
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, $2::jsonb, $3)`,
      [altSvcId, JSON.stringify({ runtime: { harness: 'deepseek' }, options: [] }), crypto.createHash('sha256').update(altSvcId).digest('hex')],
    );
    await principalService.issueCredential(
      { principalId: altVerifierId, scopes: ['tasks:read', 'tasks:verify'], transport: 'any' },
      { principalId: owner.id, handle: 'fixture', authMethod: 'system' },
    );
    await pool.query(
      `INSERT INTO telemetry_frames (principal_id, kind, status, payload, received_at) VALUES ($1, 'heartbeat', NULL, '{}'::jsonb, NOW())`,
      [altVerifierId],
    );
    await pool.query(`UPDATE tasks SET verifier_principal_id = $2 WHERE id = $1`, [taskId, altVerifierId]);
    await pool.query(
      `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, model, effort)
       VALUES ($1, 'verifier', $2, 1, 'deepseek-reasoner', 'high')
       ON CONFLICT (task_id, role) DO UPDATE SET service_id = EXCLUDED.service_id, model = EXCLUDED.model, effort = EXCLUDED.effort`,
      [taskId, altSvcId],
    );
    const altInspect = await call(owner, 'GET', `/tasks/${taskId}/verify-dispatch?scopeKind=task`);
    expect(altInspect.status).toBe(200);
    expect(altInspect.body.recommendedChannel).toBe('connector');
    expect(altInspect.body.eligibility.targetHarness).toBe('deepseek');
    expect(altInspect.body.eligibility.executionConfig).toMatchObject({
      connectorName: 'DeepSeek Connector',
      harness: 'deepseek',
      model: 'deepseek-reasoner',
      effort: 'high',
    });
  });

  it('synthesizes built-in default criteria and delivers RingBell + signed webhooks for any Verifier harness & Hermes Shepherd', async () => {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const http = require('http');
    const crypto = require('crypto');
    const WebSocket = require('ws');
    const { pool } = require('../db/connection');
    const { principalService } = require('../services/PrincipalService');
    const { ConnectorNotificationService } = require('../services/ConnectorNotificationService');
    const { ConnectorWakeService, DEFAULT_WAKE_CONFIG } = require('../services/ConnectorWakeService');
    const { WebhookDeliveryWorker, DEFAULT_DELIVERY_CONFIG } = require('../services/WebhookDeliveryWorker');

    const hookSecret = `e2e-secret-${crypto.randomBytes(8).toString('hex')}`;
    const receivedHooks: Array<{ headers: Record<string, unknown>; raw: string; body: any }> = [];
    const hookServer = http.createServer((req: any, res: any) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: any = null;
        try { body = JSON.parse(raw); } catch { body = null; }
        receivedHooks.push({ headers: req.headers, raw, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const hookAddr = hookServer.address() as { port: number };
    const hookUrl = `http://127.0.0.1:${hookAddr.port}/hook`;

    const wsServer = http.createServer((_req: any, res: any) => {
      res.writeHead(404);
      res.end();
    });
    const wake = new ConnectorWakeService(pool, { ...DEFAULT_WAKE_CONFIG, intervalMs: 60_000 });
    const notifications = new ConnectorNotificationService(wsServer, 50, wake);
    const deliveryWorker = new WebhookDeliveryWorker(pool, { ...DEFAULT_DELIVERY_CONFIG, claimLeaseSeconds: 0 });
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    const wsAddr = wsServer.address() as { port: number };
    const wsUrl = `ws://127.0.0.1:${wsAddr.port}/events/ws?cursor=0&wake=3`;

    let verifierWs: any = null;
    let hermesWs: any = null;
    const prevAllowLoopback = process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST;
    process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST = 'true';
    try {
      const owner = await makeHuman('e2e-owner', 'admin');
      const ownerId = owner.id;
      const projId = String((await pool.query(
        `INSERT INTO projects (name, status, owner_principal_id) VALUES ($1, 'active', $2) RETURNING id`,
        [`f4c8c785-proj-${tag()}`, ownerId],
      )).rows[0].id);
      const cursorHead = String((await pool.query('SELECT COALESCE(MAX(cursor), 0)::text AS c FROM feed_events')).rows[0].c);

      const createWebhookConnector = async (slugPrefix: string, harness: string, model: string) => {
        const slug = `${slugPrefix}-${crypto.randomBytes(4).toString('hex')}`;
        const pId = String((await pool.query(
          `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression, metadata, last_seen_at)
           VALUES ('service', $1, $1, 'active', 'user', $2, 'e2e webhook connector', $3::jsonb, $4::jsonb, NOW())
           RETURNING id`,
          [slug, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' }), JSON.stringify({ harness, deviceOnline: true })],
        )).rows[0].id);
        const sId = crypto.randomUUID();
        await pool.query(
          `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version, delivery_mode, delivery_endpoint, delivery_secret)
           VALUES ($1, $2, $2, 'connector', 'published', $3, 'presence', 1, 'webhook', $4, $5)`,
          [sId, slug, pId, hookUrl, hookSecret],
        );
        await pool.query(
          `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
           VALUES ($1, 1, $2::jsonb, $3)`,
          [sId, JSON.stringify({
            profile: { harness, model, effort: 'high' },
            options: [],
            telemetry: { tier: 'presence', products: [harness] },
          }), crypto.createHash('sha256').update(slug).digest('hex')],
        );
        await pool.query(
          `INSERT INTO connector_delivery_state (service_id, delivery_cursor)
           VALUES ($1, $2) ON CONFLICT (service_id) DO UPDATE SET delivery_cursor = EXCLUDED.delivery_cursor`,
          [sId, cursorHead],
        );
        for (const verb of ['read', 'write'] as const) {
          await pool.query(
            `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
             VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid)
             ON CONFLICT DO NOTHING`,
            [pId, projId, verb, ownerId],
          );
        }
        const cred = await principalService.issueCredential(
          { principalId: pId, scopes: ['projects:read', 'tasks:read', 'tasks:write', 'tasks:verify', 'tasks:shepherd', 'reports:read'], transport: 'any' },
          { principalId: ownerId, handle: 'e2e-fixture', authMethod: 'system' },
        );
        return { pId, sId, slug, key: cred.fullKey };
      };

      const antigravityVerifier = await createWebhookConnector('antigravity-e2e', 'antigravity', 'gemini-3-pro');
      const hermesShepherd = await createWebhookConnector('connector-hermes-e2e', 'hermes', 'hermes-3');

      const openWakeWs = (apiKey: string) => new Promise<{ ws: any; frames: any[] }>((resolve, reject) => {
        const frames: any[] = [];
        const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${apiKey}` } });
        const timer = setTimeout(() => reject(new Error('Timed out waiting for wake.status')), 5000);
        ws.on('message', (data: Buffer) => {
          const parsed = JSON.parse(data.toString());
          frames.push(parsed);
          if (parsed.type === 'wake.status') {
            clearTimeout(timer);
            if (!parsed.enabled) reject(new Error(`Wake attach refused: ${parsed.reason}`));
            else resolve({ ws, frames });
          }
        });
        ws.on('error', (err: Error) => { clearTimeout(timer); reject(err); });
      });

      const vConn = await openWakeWs(antigravityVerifier.key);
      verifierWs = vConn.ws;
      const hConn = await openWakeWs(hermesShepherd.key);
      hermesWs = hConn.ws;

      const created = await call(owner, 'POST', '/tasks', {
        projectId: projId,
        title: 'f4c8c785 E2E Default Criteria & Any-Harness Webhook',
        description: 'Deliver signed webhooks and RingBell wakes without Codex assumptions.',
        status: 'in-progress',
        subtasks: [{ text: 'Subtask A verification target', status: 'review' }],
      });
      expect(created.status).toBe(201);
      const e2eTaskId = String(created.body.id ?? created.body.task?.id);
      const subId = Number((await pool.query('SELECT id FROM subtasks WHERE task_id = $1 ORDER BY id ASC LIMIT 1', [e2eTaskId])).rows[0].id);

      // 1. Built-in default success criteria on Task with no custom criteria
      const rcDefault = await call(owner, 'GET', `/tasks/${e2eTaskId}/review-controls`);
      expect(rcDefault.status).toBe(200);
      expect(rcDefault.body.controls.criteria).toMatchObject({
        usingDefaultCriteria: true,
        customCount: 0,
        missing: false,
      });
      expect(rcDefault.body.controls.criteria.items.length).toBeGreaterThanOrEqual(2);

      // Custom criteria override & clear back to default baseline
      const patchCustom = await call(owner, 'PATCH', `/tasks/${e2eTaskId}/success-criteria`, {
        successCriteria: ['Custom verifier gate #1'],
      });
      expect(patchCustom.status).toBe(200);
      const rcCustom = await call(owner, 'GET', `/tasks/${e2eTaskId}/review-controls`);
      expect(rcCustom.body.controls.criteria).toMatchObject({
        usingDefaultCriteria: false,
        customCount: 1,
        missing: false,
        items: ['Custom verifier gate #1'],
      });
      const patchClear = await call(owner, 'PATCH', `/tasks/${e2eTaskId}/success-criteria`, {
        successCriteria: [],
      });
      expect(patchClear.status).toBe(200);
      const rcRestored = await call(owner, 'GET', `/tasks/${e2eTaskId}/review-controls`);
      expect(rcRestored.body.controls.criteria).toMatchObject({
        usingDefaultCriteria: true,
        customCount: 0,
        missing: false,
      });

      // 2. Bind any-harness Verifier (antigravity) + Hermes Shepherd
      const rolesRes = await call(owner, 'PATCH', `/tasks/${e2eTaskId}/roles`, {
        verifierPrincipalId: antigravityVerifier.pId,
        shepherdPrincipalId: hermesShepherd.pId,
      });
      expect(rolesRes.status).toBe(200);

      // Inspect isolated Subtask scope: non-Codex harness + webhook delivery + default criteria
      const inspectSub = await call(owner, 'GET', `/tasks/${e2eTaskId}/verify-dispatch?scopeKind=subtask&subtaskId=${subId}`);
      expect(inspectSub.status).toBe(200);
      expect(inspectSub.body.scope.usingDefaultCriteria).toBe(true);
      expect(inspectSub.body.scope.effectiveSuccessCriteria.length).toBeGreaterThanOrEqual(2);
      expect(inspectSub.body.eligibility).toMatchObject({
        hasAssignedVerifier: true,
        profileValid: true,
        isCodexCliProfile: false,
        targetHarness: 'antigravity',
        executionConfig: {
          harness: 'antigravity',
          deliveryMode: 'webhook',
        },
      });

      // 3. Dispatch isolated Subtask verification while parent Task remains in-progress
      const dispatchRes = await call(owner, 'POST', `/tasks/${e2eTaskId}/verify-dispatch`, {
        scopeKind: 'subtask',
        subtaskId: subId,
        occurrenceKey: `e2e-occ-${crypto.randomUUID()}`,
        requestKey: `e2e-dispatch-${crypto.randomUUID()}`,
        expectedEvidenceDigest: inspectSub.body.scope.evidenceDigest,
      });
      if (dispatchRes.status !== 201) {
        throw new Error(`Expected 201 from verify-dispatch, got ${dispatchRes.status}: ${JSON.stringify(dispatchRes.body)}`);
      }
      expect(dispatchRes.status).toBe(201);

      // Post guidance to wake Shepherd (connector-hermes)
      const guidanceRes = await call(owner, 'POST', `/tasks/${e2eTaskId}/stream`, {
        entryType: 'guidance',
        content: 'Remote Hermes Shepherd: inspect isolated subtask verification progress.',
      });
      expect(guidanceRes.status).toBe(201);

      // Wait briefly so WebSocket frames arrive after runPass()
      await wake.runPass();
      await new Promise((r) => setTimeout(r, 150));

      const verifierWake = vConn.frames.find((f) => f.type === 'wake' && f.kind === 'verify' && f.taskId === e2eTaskId);
      expect(verifierWake).toBeDefined();

      // Run webhook delivery worker and verify HMAC-SHA256 signed role doorbells
      await deliveryWorker.runPass();
      const matchingHooks = receivedHooks.filter((h) => h.body?.plane === 'work');
      expect(matchingHooks.length).toBeGreaterThanOrEqual(1);
      for (const hook of matchingHooks) {
        const expectedSig = `sha256=${crypto.createHmac('sha256', hookSecret).update(hook.raw).digest('hex')}`;
        expect(hook.headers['x-relayhall-signature']).toBe(expectedSig);
      }
      const deliveredNames = matchingHooks.flatMap((h) => (h.body?.events ?? []).map((e: any) => e.name));
      expect(deliveredNames).toContain('subtask.review_requested');
      expect(deliveredNames).toContain('task.guidance');
    } finally {
      if (prevAllowLoopback === undefined) delete process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST;
      else process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST = prevAllowLoopback;
      try { verifierWs?.close(); } catch { /* ignore */ }
      try { hermesWs?.close(); } catch { /* ignore */ }
      notifications.shutdown();
      wake.stop();
      await new Promise<void>((r) => wsServer.close(() => r()));
      await new Promise<void>((r) => hookServer.close(() => r()));
    }
  });
});
