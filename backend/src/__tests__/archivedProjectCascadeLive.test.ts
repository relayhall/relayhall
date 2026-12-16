/**
 * Live PG16 contract test for archived-Project cascade hiding & lossless restore.
 *
 * Proves against real PostgreSQL 16, Express routers, MCP HTTP endpoint,
 * KnowledgeProjectAccess / KnowledgeBoardAdapter, TaskManagerDB, TaskOrchestrationService,
 * taskReadiness, and ConnectorWakeService:
 *   1. Archiving a Project (POST /projects/:id/archive) does NOT mutate Task statuses,
 *      Phases, Reports, or access rows, while hiding its Tasks & Reports from default
 *      lists, Kanban, Map, filters, dashboard counts, Knowledge K2 coverage / board
 *      search, and MCP tools (`relayhall_task_list`, `relayhall_task_graph`,
 *      `relayhall_report_search`, `relayhall_knowledge_source_search`).
 *   2. Explicit `includeArchived=true` (`include_archived=true`) and direct Project
 *      filter (`project=<id>` / `projects=<id>` / `project_id=<id>`) still surface
 *      the archived Project's Tasks/Reports with their original statuses intact.
 *   3. Agent execution is disabled while the Project is archived: arm, rearm,
 *      REST claim, orchestration claim refuse with 409 PROJECT_ARCHIVED, and
 *      ConnectorWakeService / taskReadiness suppress wakes.
 *   4. Restoring the Project (POST /projects/:id/unarchive) losslessly restores
 *      every original Task status, Phase, Report, Knowledge compartment/search hit,
 *      readiness announcement, Connector wake delivery, and claim/arm eligibility.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import { WebSocket } from 'ws';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for archivedProjectCascadeLive.test.ts');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciService = parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('archivedProjectCascadeLive refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  RELAYHALL_OBJECT_ROLE_SHARING: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_KNOWLEDGE_ASSERTION_KEYS: JSON.stringify({
    'arch-run': (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
  }),
  RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY: 'arch-run',
  RELAYHALL_KNOWLEDGE_HANDLE_KEYS: JSON.stringify({
    'arch-hkey': crypto.randomBytes(32).toString('base64'),
  }),
  RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY: 'arch-hkey',
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS
    || JSON.stringify({ testpepper: Buffer.alloc(32, 23).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper',
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { recordLifecycleSelection } = require('../services/KnowledgeLifecycleExporter');
const { projectCoveredSources } = require('../services/KnowledgeProjectAccess');
const { evaluateReadiness, syncTaskReadiness } = require('../utils/taskReadiness');
const { ConnectorNotificationService } = require('../services/ConnectorNotificationService');
const { ConnectorWakeService, DEFAULT_WAKE_CONFIG } = require('../services/ConnectorWakeService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(180_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const idem = (label: string): Record<string, string> => ({ 'Idempotency-Key': `arch-${label}-${crypto.randomUUID()}` });
const FAST_WAKE = { ...DEFAULT_WAKE_CONFIG, intervalMs: 50, backoffBaseMs: 150, backoffMaxMs: 400 };

interface Answer { status: number; json: any; text: string }

let server: http.Server;
let origin: string;
let notifications: any;
let wake: any;

function buildApp() {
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

async function call(headers: Record<string, string>, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  return call(
    { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
    'POST',
    MCP_ROUTE_PATH,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  );
}

const mcpText = (answer: Answer): string => String(answer.json?.result?.content?.[0]?.text ?? '');

async function until<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('Timed out waiting for condition');
}

beforeAll(async () => {
  const app = buildApp();
  server = http.createServer(app);
  wake = new ConnectorWakeService(pool, FAST_WAKE);
  notifications = new ConnectorNotificationService(server, 50, wake);
  wake.start();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  wake?.stop();
  notifications?.shutdown();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

test('archiving a Project hides Tasks, Reports, Knowledge, and execution while preserving all state for lossless restore', async () => {
  const needle = `CascadeNeedle_${tag()}`;
  const archivedOnlyTag = `arch-only-tag-${tag()}`;

  // 1. Owner account + session + connector + separate claimant account
  const ownerHandle = `arch-owner-${tag()}`;
  const ownerRow = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [ownerHandle],
  );
  const ownerId = String(ownerRow.rows[0].id);
  const ownerSession = await loginSessionService.mint({ principalId: ownerId });
  const ownerHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${ownerSession.token}` };

  const claimantHandle = `arch-claimant-${tag()}`;
  const claimantRow = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [claimantHandle],
  );
  const claimantId = String(claimantRow.rows[0].id);
  const claimantSession = await loginSessionService.mint({ principalId: claimantId });
  const claimantHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${claimantSession.token}` };

  const orchHandle = `arch-orch-${tag()}`;
  const orchRow = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'orchestrator') RETURNING id`,
    [orchHandle],
  );
  const orchId = String(orchRow.rows[0].id);
  const orchSession = await loginSessionService.mint({ principalId: orchId });
  const orchHeaders = { Cookie: `${SESSION_COOKIE_NAME}=${orchSession.token}` };

  // Connector belonging to owner (execution assignee + MCP/API caller + WS wake target)
  const connSlug = `arch-conn-${tag()}`;
  const connPrinRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'cascade test connector', $3::jsonb) RETURNING id`,
    [connSlug, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const connPrincipalId = String(connPrinRes.rows[0].id);
  const connSvcRes = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, delivery_mode, delivery_poll_interval_seconds, current_descriptor_version)
     VALUES ($1, $1, 'Archived project cascade test connector.', 'connector', 'published', $2, 'poll', 30, 1)
     RETURNING id`,
    [connSlug, connPrincipalId],
  );
  const connServiceId = String(connSvcRes.rows[0].id);
  const connDescriptor = { options: [], telemetry: { tier: 'minimal' } };
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [connServiceId, JSON.stringify(connDescriptor), crypto.createHash('sha256').update(JSON.stringify(connDescriptor)).digest('hex')],
  );
  const connCred = await principalService.issueCredential(
    {
      principalId: connPrincipalId,
      scopes: ['tasks:read', 'tasks:write', 'reports:read', 'projects:read', 'knowledge-sources:read', 'knowledge-contents:read'],
      transport: 'any',
    },
    { handle: 'archived-project-cascade-live', authMethod: 'system' },
  );
  const connToken = String(connCred.fullKey);
  const connHeaders = { Authorization: `Bearer ${connToken}` };

  // Also register an external v2 Knowledge source whose lifecycle selection covers ONLY projA
  const extSlug = `arch-ext-k2-${tag()}`;
  const extSvcRes = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_claims_mode, knowledge_subject_mode,
                           knowledge_allowed_networks, knowledge_relevant_groups, knowledge_core_credential_ref,
                           current_descriptor_version)
     VALUES ($1, $1, 'archived proj k2 source', 'service', 'published', 'direct',
             'https://k2-archived.invalid/search', 'asserted', 'pairwise', '{}'::text[], '{}'::text[], $2, 1)
     RETURNING id`,
    [extSlug, `arch-k2-${tag()}/core`],
  );
  const extServiceId = String(extSvcRes.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [
      extServiceId,
      JSON.stringify({
        options: [],
        knowledgeSource: {
          protocol_version: 2,
          compartment_mode: 'dynamic-opaque',
          classes: [{ key: 'notes', content: 'docs' }],
          compartments: [],
          categories: ['kf:project'],
        },
      }),
      crypto.createHash('sha256').update(extSlug).digest('hex'),
    ],
  );

  // 2. Create two Projects: projA (target) and projB (active control)
  const projARes = await call(ownerHeaders, 'POST', '/projects', { name: `Archived Target ${tag()}` }, idem('pa'));
  expect(projARes.status).toBe(201);
  const projAId = String(projARes.json.project.id);
  const projAName = String(projARes.json.project.name);

  const projBRes = await call(ownerHeaders, 'POST', '/projects', { name: `Active Control ${tag()}` }, idem('pb'));
  expect(projBRes.status).toBe(201);
  const projBId = String(projBRes.json.project.id);

  // Grant claimant write on projA so claimant tests Project-archived claim refusal rather than auth 403
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1, 'project', $2, 'write', $3)`,
    [claimantId, projAId, ownerId],
  );

  recordLifecycleSelection({
    enabled: true,
    sourceId: extServiceId,
    sourceConfigVersion: 'v1',
    expectedServiceRevision: extServiceId,
    issuer: 'core',
    actorRef: 'core',
    accountIds: [ownerId],
    projectIds: [projAId],
    projectGrants: [],
    personalConsents: [],
    keyRef: 'file:/nonexistent',
    kid: 'k',
    outputPath: '/nonexistent/a',
    generationPath: '/nonexistent/b',
  });

  // Create Phase in projA
  const phaseRes = await call(ownerHeaders, 'POST', '/phases', { projectId: projAId, name: 'Phase One' }, idem('ph'));
  expect(phaseRes.status).toBe(201);
  const phaseId = String(phaseRes.json.phase.id);

  // Create Tasks across lifecycle states inside projA + 1 control Task in projB
  const createTask = async (body: Record<string, unknown>) => {
    const r = await call(ownerHeaders, 'POST', '/tasks', body);
    expect(r.status).toBe(201);
    return r.json.task;
  };

  const taskIdeas = await createTask({ title: `${needle} Ideas`, status: 'ideas', project: projAId, phaseId, tags: [archivedOnlyTag] });
  const taskTodoArmed = await createTask({
    title: `${needle} Todo Armed`,
    description: `Executable task ${needle}`,
    status: 'todo',
    project: projAId,
    phaseId,
    autoStart: true,
  });
  await pool.query(
    'UPDATE tasks SET execution_service_id = $2, execution_descriptor_version = 1, execution_profile = $3::jsonb WHERE id = $1',
    [taskTodoArmed.id, connServiceId, JSON.stringify({ harness: 'hermes', serviceId: connServiceId, descriptorVersion: 1, options: {} })],
  );
  // Explicit Task write grant so claimant retains point access even when archived Project suppresses inherited Project grants
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1, 'task', $2, 'write', $3)`,
    [claimantId, taskTodoArmed.id, ownerId],
  );
  // Set updated timestamp snapshot from DB for orchestration claim tests
  const armedFresh = await call(ownerHeaders, 'GET', `/tasks/${taskTodoArmed.id}`);
  expect(armedFresh.status).toBe(200);
  taskTodoArmed.updated = armedFresh.json.task.updated;

  const taskTodoParked = await createTask({ title: `${needle} Todo Parked`, status: 'todo', project: projAId, autoStart: false });
  const taskInProgress = await createTask({ title: `${needle} In Progress`, status: 'in-progress', project: projAId });
  const taskStuck = await createTask({ title: `${needle} Stuck`, status: 'stuck', project: projAId });
  const taskCompleted = await createTask({ title: `${needle} Completed`, status: 'review', project: projAId });
  await pool.query("UPDATE tasks SET status = 'completed', completed_at = NOW() WHERE id = $1", [taskCompleted.id]);
  const taskControl = await createTask({ title: `${needle} Control Active`, description: `Active ${needle}`, status: 'in-progress', project: projBId });

  // Reports inside projA + control in projB
  const repPrivateRes = await call(ownerHeaders, 'POST', '/reports', {
    title: `${needle} Private Report`,
    content: `Private body ${needle}`,
    project_id: projAId,
    visibility: 'private',
  });
  expect(repPrivateRes.status).toBe(201);
  const repPrivateId = String(repPrivateRes.json.report.id);

  const repControlRes = await call(ownerHeaders, 'POST', '/reports', {
    title: `${needle} Control Report`,
    content: `Control body ${needle}`,
    project_id: projBId,
    visibility: 'default',
  });
  expect(repControlRes.status).toBe(201);
  const repControlId = String(repControlRes.json.report.id);

  // Baseline assertions BEFORE archiving
  const preTasks = await call(ownerHeaders, 'GET', `/tasks?q=${encodeURIComponent(needle)}`);
  expect(preTasks.status).toBe(200);
  expect(preTasks.json.tasks.map((t: any) => t.id)).toContain(taskTodoArmed.id);

  const preKnowledgeSources = await call(ownerHeaders, 'GET', '/knowledge-sources');
  expect(preKnowledgeSources.status).toBe(200);
  expect(preKnowledgeSources.json.sources.map((s: any) => s.id)).toContain(extServiceId);

  const preBoardSearch = await call(ownerHeaders, 'POST', '/knowledge-queries', { q: needle, protocol_version: 2 });
  expect(preBoardSearch.status).toBe(200);
  const preBoardTitles = (preBoardSearch.json.groups ?? []).flatMap((g: any) => g.results.map((r: any) => r.title));
  expect(preBoardTitles).toEqual(expect.arrayContaining([`${needle} Private Report`, `${needle} Todo Armed`, `${needle} Control Report`]));

  const summaryBefore = await call(ownerHeaders, 'GET', '/dashboard/summary');
  expect(summaryBefore.status).toBe(200);

  // Connect Connector WebSocket (wake=1)
  const port = (server.address() as { port: number }).port;
  const wsFrames: any[] = [];
  let ws = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/events/ws?wake=1`, { headers: connHeaders });
    socket.on('message', (data) => wsFrames.push(JSON.parse(data.toString())));
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (_r, res) => reject(new Error(`ws refused ${res.statusCode}`)));
  });

  // Trigger task.ready BEFORE archive while Connector socket disconnects after Attempt 1 (unacked),
  // leaving an in-flight wake that MUST be withdrawn as superseded on Attempt 2 after Project archive.
  const readyClient = await pool.connect();
  try {
    await readyClient.query('BEGIN');
    await syncTaskReadiness(readyClient, taskTodoArmed.id, null);
    await readyClient.query('COMMIT');
  } finally {
    readyClient.release();
  }
  await until(() => wsFrames.find((f) => f.type === 'wake' && f.taskId === taskTodoArmed.id), 5_000);
  const preArchiveFrameCount = wsFrames.length;
  ws.terminate();

  try {
    // 3. ARCHIVE projA
    const freshProjA = await call(ownerHeaders, 'GET', `/projects/${projAId}`);
    const archRes = await call(ownerHeaders, 'POST', `/projects/${projAId}/archive`, {}, { 'If-Match': String(freshProjA.json.project.revision) });
    expect(archRes.status).toBe(200);
    expect(archRes.json.project.status).toBe('archived');

    // Reconnect WS right after archiving: in-flight wake attempt MUST withdraw as superseded instead of sending Attempt 2
    ws = await new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/events/ws?wake=1`, { headers: connHeaders });
      socket.on('message', (data) => wsFrames.push(JSON.parse(data.toString())));
      socket.once('open', () => resolve(socket));
      socket.once('unexpected-response', (_r, res) => reject(new Error(`ws refused ${res.statusCode}`)));
    });
    const supersededAudit = await until(async () => {
      const r = await pool.query(
        `SELECT action FROM audit_events WHERE resource_type = 'task' AND resource_id = $1 AND action = 'connector.wake.superseded'`,
        [taskTodoArmed.id],
      );
      return r.rows[0];
    }, 5_000);
    expect(supersededAudit.action).toBe('connector.wake.superseded');
    expect(wsFrames.slice(preArchiveFrameCount).some((f) => f.type === 'wake' && f.taskId === taskTodoArmed.id)).toBe(false);

    // Original DB Task statuses & Phase & Report status are NOT destructively overwritten
    const dbStatuses = await pool.query('SELECT id, status, auto_start, phase_id FROM tasks WHERE project_id = $1 ORDER BY created_at ASC', [projAId]);
    const statusMap = Object.fromEntries(dbStatuses.rows.map((r: any) => [String(r.id), { status: r.status, autoStart: r.auto_start, phaseId: r.phase_id }]));
    expect(statusMap[taskIdeas.id]).toEqual({ status: 'ideas', autoStart: false, phaseId });
    expect(statusMap[taskTodoArmed.id]).toEqual({ status: 'todo', autoStart: true, phaseId });
    expect(statusMap[taskTodoParked.id]).toEqual({ status: 'todo', autoStart: false, phaseId: null });
    expect(statusMap[taskInProgress.id].status).toBe('in-progress');
    expect(statusMap[taskStuck.id].status).toBe('stuck');
    expect(statusMap[taskCompleted.id].status).toBe('completed');

    // Default GET /tasks hides projA tasks, keeps projB control
    const defTasks = await call(ownerHeaders, 'GET', `/tasks?q=${encodeURIComponent(needle)}`);
    expect(defTasks.status).toBe(200);
    expect(defTasks.json.tasks.map((t: any) => t.id)).toEqual([taskControl.id]);

    // Explicit includeArchived=true AND explicit project=<projAId> return projA tasks with original statuses
    const incTasks = await call(ownerHeaders, 'GET', `/tasks?q=${encodeURIComponent(needle)}&includeArchived=true`);
    expect(incTasks.status).toBe(200);
    expect(incTasks.json.tasks.map((t: any) => t.id)).toEqual(
      expect.arrayContaining([taskIdeas.id, taskTodoArmed.id, taskTodoParked.id, taskInProgress.id, taskStuck.id, taskCompleted.id, taskControl.id]),
    );
    const directProjTasks = await call(ownerHeaders, 'GET', `/tasks?project=${encodeURIComponent(projAId)}`);
    expect(directProjTasks.status).toBe(200);
    expect(directProjTasks.json.tasks.find((t: any) => t.id === taskTodoArmed.id)?.status).toBe('todo');
    expect(directProjTasks.json.tasks.find((t: any) => t.id === taskInProgress.id)?.status).toBe('in-progress');

    // Kanban board default hides projA tasks & counts; includeArchived / direct projects show them
    const defBoard = await call(ownerHeaders, 'GET', `/tasks/board?q=${encodeURIComponent(needle)}`);
    expect(defBoard.status).toBe(200);
    expect(defBoard.json.columns.todo.items).toEqual([]);
    expect(defBoard.json.columns['in-progress'].items.map((t: any) => t.id)).toEqual([taskControl.id]);

    const projBoard = await call(ownerHeaders, 'GET', `/tasks/board?projects=${encodeURIComponent(projAId)}`);
    expect(projBoard.status).toBe(200);
    expect(projBoard.json.columns.todo.items.map((t: any) => t.id)).toEqual(expect.arrayContaining([taskTodoArmed.id, taskTodoParked.id]));

    // Map /tasks/graph default hides projA tasks & project hub; includeArchived=true / projects=<projAId> show them
    const defGraph = await call(ownerHeaders, 'GET', `/tasks/graph?q=${encodeURIComponent(needle)}`);
    expect(defGraph.status).toBe(200);
    expect(defGraph.json.nodes.map((n: any) => n.id)).toEqual([taskControl.id]);

    const defProjectGraph = await call(ownerHeaders, 'GET', `/tasks/graph?lod=project&q=${encodeURIComponent(needle)}`);
    expect(defProjectGraph.status).toBe(200);
    expect(defProjectGraph.json.nodes.map((n: any) => n.project)).not.toContain(projAName);

    const directGraph = await call(ownerHeaders, 'GET', `/tasks/graph?projects=${encodeURIComponent(projAId)}`);
    expect(directGraph.status).toBe(200);
    expect(directGraph.json.nodes.map((n: any) => n.id)).toContain(taskTodoArmed.id);

    // Filter options (includeArchived=false) excludes archived project & its exclusive tag
    const filterOpts = await call(ownerHeaders, 'GET', '/tasks/filter-options?includeArchived=false');
    expect(filterOpts.status).toBe(200);
    expect(filterOpts.json.projects).not.toContain(projAName);
    expect(filterOpts.json.tags).not.toContain(archivedOnlyTag);

    // Dashboard active hides archived-project in-progress task
    const dashActive = await call(ownerHeaders, 'GET', '/dashboard/active');
    expect(dashActive.status).toBe(200);
    expect((dashActive.json.tasks ?? []).map((t: any) => t.id)).not.toContain(taskInProgress.id);
    expect((dashActive.json.tasks ?? []).map((t: any) => t.id)).toContain(taskControl.id);

    // MCP task list & graph
    const mcpTasksDef = await mcpCall(connToken, 'relayhall_task_list', { q: needle, response_format: 'detailed' });
    expect(mcpTasksDef.status).toBe(200);
    expect(mcpText(mcpTasksDef)).not.toContain(taskTodoArmed.id);
    expect(mcpText(mcpTasksDef)).toContain(taskControl.id);

    const mcpGraphDef = await mcpCall(connToken, 'relayhall_task_graph', { q: needle, response_format: 'detailed' });
    expect(mcpGraphDef.status).toBe(200);
    expect(mcpText(mcpGraphDef)).not.toContain(taskTodoArmed.id);
    expect(mcpText(mcpGraphDef)).toContain(taskControl.id);

    // Reports list + fields=summary + dashboard summary reportCount + MCP relayhall_report_search
    const defReports = await call(ownerHeaders, 'GET', `/reports?q=${encodeURIComponent(needle)}&fields=summary`);
    expect(defReports.status).toBe(200);
    expect(defReports.json.reports.map((r: any) => r.id)).toEqual([repControlId]);
    expect(defReports.json.total).toBe(1);

    const incReports = await call(ownerHeaders, 'GET', `/reports?q=${encodeURIComponent(needle)}&include_archived=true`);
    expect(incReports.status).toBe(200);
    expect(incReports.json.reports.map((r: any) => r.id)).toEqual(expect.arrayContaining([repPrivateId, repControlId]));

    const directReports = await call(ownerHeaders, 'GET', `/reports?project_id=${encodeURIComponent(projAId)}`);
    expect(directReports.status).toBe(200);
    expect(directReports.json.reports.map((r: any) => r.id)).toEqual([repPrivateId]);

    const summaryAfterArchive = await call(ownerHeaders, 'GET', '/dashboard/summary');
    expect(summaryAfterArchive.status).toBe(200);
    expect(summaryAfterArchive.json.summary.reportCount).toBe(summaryBefore.json.summary.reportCount - 1);

    const mcpReportsDef = await mcpCall(connToken, 'relayhall_report_search', { q: needle, response_format: 'detailed' });
    expect(mcpReportsDef.status).toBe(200);
    expect(mcpText(mcpReportsDef)).not.toContain(repPrivateId);
    expect(mcpText(mcpReportsDef)).toContain(repControlId);

    // Knowledge: K2 project coverage excludes archived projA; board search excludes projA Tasks & Reports; MCP mirrors
    const coveredWhileArchived = await projectCoveredSources(
      { principalId: ownerId, handle: ownerHandle, role: 'user', scopes: ['knowledge-sources:read', 'knowledge-contents:read'], authenticated: true },
      [extServiceId],
    );
    expect(coveredWhileArchived.has(extServiceId)).toBe(false);

    const sourcesWhileArchived = await call(ownerHeaders, 'GET', '/knowledge-sources');
    expect(sourcesWhileArchived.status).toBe(200);
    expect(sourcesWhileArchived.json.sources.map((s: any) => s.id)).not.toContain(extServiceId);

    const boardSearchWhileArchived = await call(ownerHeaders, 'POST', '/knowledge-queries', { q: needle, protocol_version: 2 });
    expect(boardSearchWhileArchived.status).toBe(200);
    const archivedBoardTitles = (boardSearchWhileArchived.json.groups ?? []).flatMap((g: any) => g.results.map((r: any) => r.title));
    expect(archivedBoardTitles).toContain(`${needle} Control Report`);
    expect(archivedBoardTitles).not.toContain(`${needle} Private Report`);
    expect(archivedBoardTitles).not.toContain(`${needle} Todo Armed`);

    const bootMcp = await mcpCall(connToken, 'relayhall_brief_compile', { session: true });
    expect(bootMcp.status).toBe(200);

    const mcpKnowledgeWhileArchived = await mcpCall(connToken, 'relayhall_knowledge_source_search', { q: needle });
    expect(mcpKnowledgeWhileArchived.status).toBe(200);
    expect(mcpText(mcpKnowledgeWhileArchived)).toContain(`${needle} Control Report`);
    expect(mcpText(mcpKnowledgeWhileArchived)).not.toContain(`${needle} Private Report`);

    // Execution disabled while projA is archived: arm, PATCH autoStart, rearm, claim, orchestration claim, readiness, WS wake
    const armRefused = await call(ownerHeaders, 'POST', `/tasks/${taskTodoParked.id}/arm`);
    expect(armRefused.status).toBe(409);
    expect(armRefused.json.code).toBe('PROJECT_ARCHIVED');

    const patchArmRefused = await call(ownerHeaders, 'PATCH', `/tasks/${taskTodoParked.id}`, { autoStart: true });
    expect(patchArmRefused.status).toBe(409);
    expect(patchArmRefused.json.code).toBe('PROJECT_ARCHIVED');

    const rearmRefused = await call(ownerHeaders, 'POST', `/tasks/${taskStuck.id}/rearm`);
    expect(rearmRefused.status).toBe(409);
    expect(rearmRefused.json.code).toBe('PROJECT_ARCHIVED');

    const claimRefused = await call(claimantHeaders, 'POST', `/tasks/${taskTodoArmed.id}/claim`, {});
    expect(claimRefused.status).toBe(409);
    expect(claimRefused.json.code).toBe('PROJECT_ARCHIVED');

    const orchClaimRefused = await call(orchHeaders, 'POST', `/tasks/orchestration/${taskTodoArmed.id}/claim`, {
      snapshotUpdatedAt: taskTodoArmed.updated,
      harness: 'hermes',
      resourceKey: `res-${tag()}`,
    });
    expect(orchClaimRefused.status).toBe(409);
    expect(orchClaimRefused.json.code).toBe('PROJECT_ARCHIVED');

    const detailArchived = await call(claimantHeaders, 'GET', `/tasks/${taskTodoArmed.id}`);
    expect(detailArchived.status).toBe(200);
    expect(detailArchived.json.task.lifecycleAccess.arm).toEqual({ allowed: false, reason: 'PROJECT_ARCHIVED' });
    expect(detailArchived.json.task.lifecycleAccess.claim).toEqual({ allowed: false, reason: 'PROJECT_ARCHIVED' });

    const client = await pool.connect();
    try {
      const readyState = await evaluateReadiness(client, taskTodoArmed.id);
      expect(readyState?.ready).toBe(false);
    } finally {
      client.release();
    }
    const readinessRowsArchived = await pool.query('SELECT 1 FROM task_readiness WHERE task_id = $1', [taskTodoArmed.id]);
    expect(readinessRowsArchived.rows).toHaveLength(0);

    // Wait briefly and ensure no new wake for taskTodoArmed arrived while archived
    await new Promise((r) => setTimeout(r, 250));
    expect(wsFrames.slice(preArchiveFrameCount).some((f) => f.type === 'wake' && f.taskId === taskTodoArmed.id)).toBe(false);

    // 4. RESTORE projA (POST /projects/:id/unarchive)
    const archivedProj = await call(ownerHeaders, 'GET', `/projects/${projAId}`);
    const restoreRes = await call(ownerHeaders, 'POST', `/projects/${projAId}/unarchive`, {}, { 'If-Match': String(archivedProj.json.project.revision) });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.json.project.status).toBe('active');

    // Original statuses & phases intact and visible in default lists/Kanban/Map/filters/Reports/Knowledge again
    const postTasks = await call(ownerHeaders, 'GET', `/tasks?q=${encodeURIComponent(needle)}`);
    expect(postTasks.status).toBe(200);
    expect(postTasks.json.tasks.map((t: any) => t.id)).toEqual(
      expect.arrayContaining([taskIdeas.id, taskTodoArmed.id, taskTodoParked.id, taskInProgress.id, taskStuck.id, taskCompleted.id, taskControl.id]),
    );
    expect(postTasks.json.tasks.find((t: any) => t.id === taskTodoArmed.id)?.status).toBe('todo');
    expect(postTasks.json.tasks.find((t: any) => t.id === taskInProgress.id)?.status).toBe('in-progress');

    const postFilterOpts = await call(ownerHeaders, 'GET', '/tasks/filter-options?includeArchived=false');
    expect(postFilterOpts.json.projects).toContain(projAName);
    expect(postFilterOpts.json.tags).toContain(archivedOnlyTag);

    const postReports = await call(ownerHeaders, 'GET', `/reports?q=${encodeURIComponent(needle)}&fields=summary`);
    expect(postReports.status).toBe(200);
    expect(postReports.json.reports.map((r: any) => r.id)).toEqual(expect.arrayContaining([repPrivateId, repControlId]));

    const postSources = await call(ownerHeaders, 'GET', '/knowledge-sources');
    expect(postSources.json.sources.map((s: any) => s.id)).toContain(extServiceId);

    const postBoardSearch = await call(ownerHeaders, 'POST', '/knowledge-queries', { q: needle, protocol_version: 2 });
    const postBoardTitles = (postBoardSearch.json.groups ?? []).flatMap((g: any) => g.results.map((r: any) => r.title));
    expect(postBoardTitles).toEqual(expect.arrayContaining([`${needle} Private Report`, `${needle} Todo Armed`, `${needle} Control Report`]));

    // Readiness re-announced & Connector woken over WebSocket upon restore!
    const wokenFrame = await until(() => wsFrames.slice(preArchiveFrameCount).find((f) => f.type === 'wake' && f.taskId === taskTodoArmed.id), 10_000);
    expect(wokenFrame.taskId).toBe(taskTodoArmed.id);

    // Execution APIs immediately work again!
    const armRestored = await call(ownerHeaders, 'POST', `/tasks/${taskTodoParked.id}/arm`);
    expect(armRestored.status).toBe(200);
    expect(armRestored.json.task.autoStart).toBe(true);

    const orchClaimRestored = await call(orchHeaders, 'POST', `/tasks/orchestration/${taskTodoParked.id}/claim`, {
      snapshotUpdatedAt: armRestored.json.task.updated,
      harness: 'hermes',
      resourceKey: `res-${tag()}`,
    });
    expect(orchClaimRestored.status).toBe(201);
    expect(orchClaimRestored.json.acquired).toBe(true);

    const rearmRestored = await call(ownerHeaders, 'POST', `/tasks/${taskStuck.id}/rearm`);
    expect(rearmRestored.status).toBe(200);
    expect(rearmRestored.json.task.status).toBe('todo');

    const claimRestored = await call(claimantHeaders, 'POST', `/tasks/${taskTodoArmed.id}/claim`, {});
    expect(claimRestored.status).toBe(200);
    expect(claimRestored.json.task.ownerPrincipalId).toBe(claimantId);

    // Silence unused-var lint on connPrincipalId
    expect(connPrincipalId).toBeTruthy();

    // 6c3afaf2 live PG16 contract: active project with archived-completed + archived-abandoned tasks
    // keeps archived tiles hidden on default /tasks/graph while returning authorized archivedFinished counts.
    const archNeedle = `archfin-${tag()}`;
    const liveProjRes = await call(ownerHeaders, 'POST', '/projects', { name: `Map Arch Coher ${tag()}` });
    expect(liveProjRes.status).toBe(201);
    const liveProjId = String(liveProjRes.json.project.id);
    const liveProjName = String(liveProjRes.json.project.name);

    const tDoneArch = await createTask({ title: `${archNeedle} Arch Done`, status: 'todo', project: liveProjId });
    await pool.query("UPDATE tasks SET status = 'archived', archive_disposition = 'completed', completed_at = NOW() WHERE id = $1", [tDoneArch.id]);
    const tAbandArch = await createTask({ title: `${archNeedle} Arch Aband`, status: 'todo', project: liveProjId });
    await pool.query("UPDATE tasks SET status = 'archived', archive_disposition = 'abandoned' WHERE id = $1", [tAbandArch.id]);
    const tActive = await createTask({ title: `${archNeedle} Active`, status: 'in-progress', project: liveProjId });

    const defaultMap = await call(ownerHeaders, 'GET', `/tasks/graph?q=${encodeURIComponent(archNeedle)}`);
    expect(defaultMap.status).toBe(200);
    expect(defaultMap.json.nodes.map((n: any) => n.id)).toEqual([tActive.id]);
    expect(defaultMap.json.archivedFinished).toEqual([{ project: liveProjName, phaseId: null, count: 1 }]);

    const withArchMap = await call(
      ownerHeaders,
      'GET',
      `/tasks/graph?includeArchived=true&statuses=ideas,todo,in-progress,review,stuck,completed,archived&q=${encodeURIComponent(archNeedle)}`,
    );
    expect(withArchMap.status).toBe(200);
    expect(withArchMap.json.archivedFinished).toBeUndefined();
    const archDoneNode = withArchMap.json.nodes.find((n: any) => n.id === tDoneArch.id);
    const archAbandNode = withArchMap.json.nodes.find((n: any) => n.id === tAbandArch.id);
    expect(archDoneNode?.archiveDisposition).toBe('completed');
    expect(archAbandNode?.archiveDisposition).toBe('abandoned');
  } finally {
    ws.terminate();
  }
});
