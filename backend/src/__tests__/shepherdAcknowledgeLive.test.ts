/**
 * SD-A1 live PostgreSQL + full Express/MCP/CLI contract proof (T1..T15 + 4-plane parity).
 * Destructive against disposable local/CI PostgreSQL only; never skips.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for SD-A1 live suite.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('SD-A1 live proof refuses a non-disposable database');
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
  RELAYHALL_APPROVAL_QUOTA_PENDING: '50',
  RELAYHALL_APPROVAL_QUOTA_DAILY: '200',
  RELAYHALL_BULK_CHANGE_REQUESTS: 'on',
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
const { serviceRegistry } = require('../services/ServiceRegistry');
const { accessProfileService } = require('../services/AccessProfileService');
const { warrantService } = require('../services/WarrantService');
const { stepUpService } = require('../services/StepUpService');
const { dispatchMcpToolCall } = require('../mcp/server');
const { ConnectorWakeService, DEFAULT_WAKE_CONFIG } = require('../services/ConnectorWakeService');

jest.setTimeout(180_000);

let server: http.Server;
let origin: string;

const tag = () => crypto.randomBytes(5).toString('hex');
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');

interface Caller {
  id: string;
  handle: string;
  headers: Record<string, string>;
  bearer?: string;
}

async function call(who: Caller, method: string, routePath: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

function runCli(token: string, args: string[], envExtra: Record<string, string | undefined> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    RELAYHALL_API_URL: origin,
    RELAYHALL_TOKEN: token,
  };
  delete env.RELAYHALL_AGENT;
  delete env.RELAYHALL_QA;
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return new Promise((resolve) => {
    const child = spawn('python3', [CLI_PATH, ...args], { env: env as NodeJS.ProcessEnv });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function createHuman(role: string, prefix: string): Promise<{ id: string; handle: string; session: Caller }> {
  const handle = `sda1-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [handle, `SD-A1 ${prefix}`, role],
  );
  const id = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: id });
  return { id, handle, session: { id, handle, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } } };
}

async function bearerForService(principalId: string, handle: string, scopes: string[], transport: 'any' | 'api' | 'mcp' = 'any'): Promise<Caller> {
  const issued = await principalService.issueCredential(
    { principalId, scopes, transport, label: `sda1-${tag()}` },
    { principalId, handle, authMethod: 'system' },
  );
  return {
    id: principalId,
    handle,
    bearer: issued.fullKey,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
  };
}

async function createConnector(ownerSession: Caller, prefix: string, scopes: string[]) {
  const slug = `sda1-${prefix}-${tag()}`;
  let svc = await serviceRegistry.register({ slug, name: `SD-A1 ${prefix}`, kind: 'connector' }, ownerSession.id);
  const first = await serviceRegistry.publishDescriptor(
    svc.id,
    { options: [{ key: 'mode', type: 'string', default: 'safe' }] },
    String(svc.revision),
    ownerSession.id,
  );
  svc = await serviceRegistry.update(svc.id, { status: 'published' }, String(first.service.revision), ownerSession.id);
  const row = await pool.query('SELECT principal_id::text AS pid FROM services WHERE id = $1', [svc.id]);
  const pid = String(row.rows[0].pid);
  const handleRow = await pool.query('SELECT handle FROM principals WHERE id = $1', [pid]);
  const handle = String(handleRow.rows[0].handle);
  await pool.query(
    `UPDATE principals SET own_expression = '{"scopes":"parent","objects":"parent"}'::jsonb WHERE id = $1`,
    [pid],
  );
  const caller = await bearerForService(pid, handle, scopes);
  return { service: svc, principalId: pid, handle, caller };
}

async function grantTask(granter: Caller, targetPrincipalId: string, taskId: string, verbs: string[]) {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'task', $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [targetPrincipalId, taskId, verb, granter.id],
    );
  }
}

async function overrideCount(taskId: string): Promise<number> {
  const res = await pool.query(
    `SELECT count(*)::int AS n FROM task_stream_entries WHERE task_id = $1 AND provenance = 'system' AND event_type = 'shepherd.override'`,
    [taskId],
  );
  return Number(res.rows[0].n);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('SD-A1 shepherded-Task acknowledge live contract', () => {
  test('T1, T1b, T4, T5 & ?wake=3: 409 without ack, 400 non-bool, E1281 concealment, stream/audit/feed + wake=3 dispatch', async () => {
    const owner = await createHuman('admin', 'owner1');
    const shep = await createConnector(owner.session, 'shep1', ['tasks:read', 'tasks:write', 'tasks:shepherd']);
    const writerUser = await createHuman('user', 'writer1');
    const writerConn = await createConnector(writerUser.session, 'wconn1', ['tasks:read', 'tasks:write']);
    const writerNoPr = writerConn.caller;
    const writerWithPr = await bearerForService(writerConn.principalId, writerConn.handle, ['tasks:read', 'tasks:write', 'principals:read']);
    const strangerUser = await createHuman('user', 'stranger1');
    const stranger = (await createConnector(strangerUser.session, 'sconn1', ['tasks:read', 'tasks:write', 'principals:read'])).caller;

    const projRes = await call(owner.session, 'POST', '/projects', { name: `SD-A1 P1 ${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.json.project.id);

    const taskRes = await call(owner.session, 'POST', '/tasks', {
      title: 'Initial Title',
      status: 'todo',
      project: projectId,
      shepherdPrincipalId: shep.principalId,
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.json.task.id);
    await grantTask(owner.session, writerUser.id, taskId, ['read', 'write']);

    // Task GET must NEVER carry shepherdHandle or kind
    const readRes = await call(writerWithPr, 'GET', `/tasks/${taskId}`);
    expect(readRes.status).toBe(200);
    expect(readRes.json.task.shepherdPrincipalId).toBe(shep.principalId);
    expect(readRes.json.task.shepherdHandle).toBeUndefined();
    expect(readRes.json.task.shepherdKind).toBeUndefined();

    // T4: non-triggering acts (notes, non-guidance stream, brief) never return 409 TASK_SHEPHERDED
    const noteRes = await call(writerNoPr, 'POST', `/tasks/${taskId}/notes`, { text: 'Plain note' });
    expect(noteRes.status).toBe(200);
    const streamRes = await call(writerNoPr, 'POST', `/tasks/${taskId}/stream`, {
      content: 'Handover note', provenance: 'authored', eventType: 'handover.note',
    }, { 'Idempotency-Key': `sda1-stream-${crypto.randomUUID()}` });
    expect(streamRes.status).toBe(201);
    const briefRes = await call(writerNoPr, 'POST', `/tasks/${taskId}/brief`, {});
    expect(briefRes.status).toBe(200);
    expect(await overrideCount(taskId)).toBe(0);

    // T5: caller cannot forge shepherd.override via /stream
    const spoofRes = await call(shep.caller, 'POST', `/tasks/${taskId}/stream`, {
      content: 'Forged', provenance: 'authored', eventType: 'shepherd.override',
    }, { 'Idempotency-Key': `sda1-spoof-${crypto.randomUUID()}` });
    expect([400, 403]).toContain(spoofRes.status);

    // Invalid acknowledgeShepherd type -> 400
    const badAck = await call(writerNoPr, 'PATCH', `/tasks/${taskId}`, { title: 'Bad', acknowledgeShepherd: 'yes' });
    expect(badAck.status).toBe(400);
    expect(badAck.json.code).toBe('INVALID_ACKNOWLEDGE_SHEPHERD');

    // T1 & T1b: without principals:read -> handle present, kind OMITTED (with Idempotency-Key)
    const idemPatchKey = `sda1-patch-idem-${crypto.randomUUID()}`;
    const refNoPr = await call(writerNoPr, 'PATCH', `/tasks/${taskId}`, { title: 'Blocked' }, { 'Idempotency-Key': idemPatchKey });
    expect(refNoPr.status).toBe(409);
    expect(refNoPr.json.code).toBe('TASK_SHEPHERDED');
    expect(refNoPr.json.details).toMatchObject({
      taskId,
      shepherd: {
        principalId: shep.principalId,
        handle: shep.handle,
      },
      act: 'patch',
    });
    expect(refNoPr.json.details.shepherd.kind).toBeUndefined();

    // T1b: with principals:read -> handle AND kind: 'service' present, and body without kind is byte-identical
    const refWithPr = await call(writerWithPr, 'PATCH', `/tasks/${taskId}`, { title: 'Blocked' });
    expect(refWithPr.status).toBe(409);
    expect(refWithPr.json.details.shepherd.kind).toBe('service');
    expect(refWithPr.json.details.shepherd.handle).toBe(shep.handle);
    const refWithPrNoKind = structuredClone(refWithPr.json);
    delete refWithPrNoKind.details.shepherd.kind;
    expect(JSON.stringify(refNoPr.json)).toBe(JSON.stringify(refWithPrNoKind));

    // T1b: hidden_until_configured / internal Shepherd omits kind even when writer holds principals:read
    await pool.query(
      `UPDATE principals SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{hidden_until_configured}', 'true'::jsonb) WHERE id = $1`,
      [shep.principalId],
    );
    try {
      const refHidden = await call(writerWithPr, 'PATCH', `/tasks/${taskId}`, { title: 'Blocked Hidden' });
      expect(refHidden.status).toBe(409);
      expect(refHidden.json.details.shepherd.handle).toBe(shep.handle);
      expect(refHidden.json.details.shepherd.kind).toBeUndefined();
      expect(JSON.stringify(refHidden.json)).toBe(JSON.stringify(refNoPr.json));
    } finally {
      await pool.query(`UPDATE principals SET metadata = COALESCE(metadata, '{}'::jsonb) - 'hidden_until_configured' WHERE id = $1`, [shep.principalId]);
    }

    // T1b: concealed stranger -> 404, zero Shepherd disclosure
    const strRef = await call(stranger, 'PATCH', `/tasks/${taskId}`, { title: 'Hidden' });
    expect(strRef.status).toBe(404);
    expect(strRef.text).not.toContain(shep.principalId);
    expect(strRef.text).not.toContain(shep.handle);

    // Verify nothing was mutated or audited yet
    expect((await call(writerNoPr, 'GET', `/tasks/${taskId}`)).json.task.title).toBe('Initial Title');
    expect(await overrideCount(taskId)).toBe(0);

    // T1: retry with acknowledgeShepherd: true -> 200, writes override + audit + guidance + wake=3
    const sentFrames: any[] = [];
    const wake = new ConnectorWakeService(pool, { ...DEFAULT_WAKE_CONFIG, pollIntervalMs: 60_000 });
    const fakeWs: any = {
      readyState: 1,
      bufferedAmount: 0,
      send: (raw: string) => { sentFrames.push(JSON.parse(raw)); },
      on: () => {},
      close: () => {},
    };
    const attached = await wake.attach(fakeWs, shep.principalId, 3);
    expect(attached.enabled).toBe(true);

    // T1: retry with the SAME Idempotency-Key + acknowledgeShepherd: true -> 200
    const okRes = await call(writerNoPr, 'PATCH', `/tasks/${taskId}`, { title: 'Overridden Title', acknowledgeShepherd: true }, { 'Idempotency-Key': idemPatchKey });
    expect(okRes.status).toBe(200);
    expect(okRes.json.task.title).toBe('Overridden Title');
    expect(await overrideCount(taskId)).toBe(1);

    // System stream content must NOT leak raw handle for E1281 stream readers
    const streamRows = await pool.query(
      `SELECT content, metadata FROM task_stream_entries WHERE task_id = $1 AND event_type = 'shepherd.override'`,
      [taskId],
    );
    expect(streamRows.rows[0].content).not.toContain(shep.handle);
    expect(streamRows.rows[0].metadata).toMatchObject({ act: 'patch', shepherdPrincipalId: shep.principalId });

    // UnifiedTaskTimeline surfaces under system filter as "Override of Shepherd"
    const tl = await call(writerNoPr, 'GET', `/tasks/${taskId}/timeline?filter=system`);
    expect(tl.status).toBe(200);
    expect(tl.json.events.some((e: any) => e.eventType === 'shepherd.override' && e.title === 'Override of Shepherd')).toBe(true);

    // Audit & feed_events
    const audits = await pool.query(
      `SELECT action, actor_principal_id::text AS pid FROM audit_events WHERE resource_type = 'task' AND resource_id = $1 AND action = 'task.shepherd_override'`,
      [taskId],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0].pid).toBe(writerConn.principalId);

    const feeds = await pool.query(
      `SELECT name, payload FROM feed_events WHERE object_id = $1 AND name = 'task.guidance'`,
      [taskId],
    );
    expect(feeds.rows.some((r: any) => r.payload?.target === 'shepherd' && r.payload?.act === 'patch')).toBe(true);

    // ?wake=3 guidance notice reaches Shepherd Connector
    await wake.runPass();
    await wake.stopAndDrain();
    expect(sentFrames.some((f) => f.type === 'wake' && f.kind === 'guidance' && f.taskId === taskId && typeof f.wakeId === 'string')).toBe(true);
  });

  test('T2 & T3: Shepherd, shepherd-agent, claim/work/shepherd_act, assigned Connector, intendedAssignee, Verifier, completed & archived', async () => {
    const owner = await createHuman('admin', 'owner2');
    const shepOwner = await createHuman('user', 'shepowner2');
    const shep = await createConnector(shepOwner.session, 'shep2', ['tasks:read', 'tasks:write', 'tasks:shepherd']);
    const impl = await createConnector(owner.session, 'impl2', ['tasks:read', 'tasks:write', 'tasks:claim', 'services:invoke']);
    const otherUser = await createHuman('user', 'other2');
    const otherConn = await createConnector(otherUser.session, 'oconn2', ['tasks:read', 'tasks:write', 'tasks:claim']);
    const other = otherConn.caller;

    const verOwner = await createHuman('reviewer', 'verowner2');
    const verifierConn = await createConnector(verOwner.session, 'ver2', ['tasks:read', 'tasks:write', 'tasks:verify']);
    const verifier = verifierConn.caller;
    const shepOnlyCred = await bearerForService(otherConn.principalId, otherConn.handle, ['tasks:read', 'tasks:shepherd']);

    const projRes = await call(owner.session, 'POST', '/projects', { name: `SD-A1 P2 ${tag()}` });
    const projectId = String(projRes.json.project.id);

    // Create task with Shepherd, Verifier, executionProfile, and armed
    const pRow2 = await call(owner.session, 'GET', `/projects/${projectId}`);
    expect((await call(owner.session, 'PUT', `/projects/${projectId}/default-verifier`, { principalId: verifierConn.principalId }, { 'If-Match': String(pRow2.json.project.revision) })).status).toBe(200);
    const tRes = await call(owner.session, 'POST', '/tasks', {
      title: 'Role Exemptions',
      status: 'todo',
      autoStart: true,
      project: projectId,
      shepherdPrincipalId: shep.principalId,
      verifierPrincipalId: verifierConn.principalId,
      executionProfile: { serviceId: impl.service.id, options: { mode: 'safe' } },
      subtasks: [{ text: 'First step' }],
    });
    expect(tRes.status).toBe(201);
    const taskId = String(tRes.json.task.id);
    await grantTask(owner.session, otherUser.id, taskId, ['read', 'write']);
    await grantTask(owner.session, verOwner.id, taskId, ['read', 'write']);
    await grantTask(owner.session, shepOwner.id, taskId, ['read', 'write']);
    await grantTask(owner.session, owner.id, taskId, ['read', 'write']);

    // Mint shepherd-bound Agent under Shepherd Connector via Warrant
    const warrant = await warrantService.create({
      name: `ShepW ${tag()}`,
      holderPrincipalId: shep.principalId,
      anchors: [{ anchorType: 'task', anchorId: taskId }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
      ceilingScopes: ['tasks:read', 'tasks:shepherd', 'reports:read', 'telemetry:write'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: shepOwner.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } }, { principalId: owner.id, handle: owner.handle, authMethod: 'session' });
    await pool.query('UPDATE warrants SET created_by_principal_id = $2 WHERE id = $1', [warrant.id, owner.id]);

    const mintRes = await call(shep.caller, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'shepherd',
      via: 'warrant',
      requestedScopes: ['tasks:read', 'tasks:shepherd'],
      maxAgeHours: 1,
      label: 'sda1-shep-agent',
    }, { 'Idempotency-Key': `sda1-sm-${crypto.randomUUID()}` });
    expect(mintRes.status).toBe(201);
    const pack = mintRes.json.pack;
    const shepAgentKey = String(pack.secretOnce);
    const shepAgent: Caller = { id: String(pack.principalId), handle: String(pack.handle), headers: { Authorization: `Bearer ${shepAgentKey}` } };

    // T2: shepherd & shepherd-agent exempt (0 override rows)
    expect((await call(shep.caller, 'PATCH', `/tasks/${taskId}`, { title: 'By Shepherd' })).status).toBe(200);
    expect((await call(shepAgent, 'PATCH', `/tasks/${taskId}`, { autoStart: true })).status).toBe(200);
    expect(await overrideCount(taskId)).toBe(0);

    // T2: Shepherd-only credential ignores acknowledgeShepherd (refused 403, 0 overrides)
    const soRes = await call(shepOnlyCred, 'PATCH', `/tasks/${taskId}`, { title: 'Blocked', acknowledgeShepherd: true });
    expect(soRes.status).toBe(403);
    expect(await overrideCount(taskId)).toBe(0);

    // T3: Assigned Connector claim + work exempt
    const epoch = (await call(impl.caller, 'GET', `/tasks/${taskId}`)).json.task.lifecycleAccess.claim.expectedAssignmentEpoch;
    const implClaim = await call(impl.caller, 'POST', `/tasks/${taskId}/claim`, { expectedAssignmentEpoch: epoch });
    expect(implClaim.status).toBe(200);
    expect((await call(impl.caller, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress' })).status).toBe(200);
    expect(await overrideCount(taskId)).toBe(0);

    // T3: Non-claimant session force release (orchestrator) writes 1 override row (E1254) and unclaims impl
    expect((await call(owner.session, 'POST', `/tasks/${taskId}/release`, { reason: 'handoff' })).status).toBe(200);
    expect(await overrideCount(taskId)).toBe(1);

    // T3: Non-assigned other claiming via /claim -> 409 TASK_SHEPHERDED without ack!
    const claimRef = await call(other, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claimRef.status).toBe(409);
    expect(claimRef.json.code).toBe('TASK_SHEPHERDED');
    // Claim with ack -> 200 + override (count = 2)
    expect((await call(other, 'POST', `/tasks/${taskId}/claim`, { acknowledgeShepherd: true })).status).toBe(200);
    expect(await overrideCount(taskId)).toBe(2);

    // T3: Now other is active claimant: work (title/subtask) is EXEMPT, while shepherd_act (park) STILL requires ack!
    expect((await call(other, 'PATCH', `/tasks/${taskId}`, { title: 'Claimant Edit' })).status).toBe(200);
    expect((await call(other, 'POST', `/tasks/${taskId}/subtasks`, { text: 'Added by claimant' }, { 'Idempotency-Key': `sda1-sub-${crypto.randomUUID()}` })).status).toBe(201);
    expect(await overrideCount(taskId)).toBe(2);
    expect((await call(other, 'PATCH', `/tasks/${taskId}`, { autoStart: false })).status).toBe(409);
    expect((await call(other, 'PATCH', `/tasks/${taskId}`, { autoStart: false, acknowledgeShepherd: true })).status).toBe(200);
    expect(await overrideCount(taskId)).toBe(3);

    // T3/shepherd_act on POST /tasks/:id/rearm: non-Shepherd owner-account bearer refused 409 without ack, succeeds with ack
    const ownerWriterConn = await createConnector(owner.session, 'owriter2', ['tasks:read', 'tasks:write']);
    const tRearmRes = await call(owner.session, 'POST', '/tasks', { title: 'Rearm Target', status: 'todo', project: projectId, shepherdPrincipalId: shep.principalId });
    expect(tRearmRes.status).toBe(201);
    const tRearmId = String(tRearmRes.json.task.id);
    expect((await call(ownerWriterConn.caller, 'POST', `/tasks/${tRearmId}/rearm`, {})).status).toBe(409);
    expect((await call(ownerWriterConn.caller, 'POST', `/tasks/${tRearmId}/rearm`, { acknowledgeShepherd: true })).status).toBe(200);
    expect(await overrideCount(tRearmId)).toBe(1);

    // T3: Assigned Verifier verdict acts (success-criteria) EXEMPT; plain PATCH still 409!
    expect((await call(verifier, 'PATCH', `/tasks/${taskId}/success-criteria`, { successCriteria: ['Pass checks'] })).status).toBe(200);
    expect(await overrideCount(taskId)).toBe(3);
    const verPatchRef = await call(verifier, 'PATCH', `/tasks/${taskId}`, { title: 'Verifier non-verdict edit' });
    expect(verPatchRef.status).toBe(409);
    expect(verPatchRef.json.code).toBe('TASK_SHEPHERDED');

    // T2: Completed task is exempt (no 409)
    const subId = (await call(other, 'GET', `/tasks/${taskId}`)).json.task.subtasks[0].id;
    const subId2 = (await call(other, 'GET', `/tasks/${taskId}`)).json.task.subtasks[1].id;
    expect((await call(other, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subId}/status`, { status: 'review' })).status).toBe(200);
    expect((await call(other, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subId2}/status`, { status: 'review' })).status).toBe(200);
    expect((await call(owner.session, 'PATCH', `/tasks/${taskId}`, { status: 'review' })).status).toBe(200);
    expect((await call(verifier, 'POST', `/tasks/${taskId}/subtasks/by-id/${subId}/approve`, {})).status).toBe(200);
    expect((await call(verifier, 'POST', `/tasks/${taskId}/subtasks/by-id/${subId2}/approve`, {})).status).toBe(200);
    expect((await call(verifier, 'PATCH', `/tasks/${taskId}`, { status: 'completed' })).status).toBe(200);
    const countBeforeDone = await overrideCount(taskId);
    expect((await call(verifier, 'PATCH', `/tasks/${taskId}`, { notes: 'completed-exempt' })).status).toBe(200);
    expect(await overrideCount(taskId)).toBe(countBeforeDone);

    // T3/E1254: /tasks/orchestration/:id/claim triggers SD-A1 for bearer & session, while assigned impl Connector, its minted Agent, and intendedAssignee are exempt
    const orchOtherConn = await createConnector(otherUser.session, 'oorch2', ['tasks:read', 'tasks:write', 'tasks:claim']);
    await pool.query("UPDATE principals SET role = 'qa' WHERE id = ANY($1::uuid[])", [[orchOtherConn.principalId, impl.principalId]]);
    const t2Res = await call(owner.session, 'POST', '/tasks', { title: 'Archived Target', status: 'todo', autoStart: true, project: projectId, shepherdPrincipalId: shep.principalId });
    const t2Id = String(t2Res.json.task.id);
    await grantTask(owner.session, otherUser.id, t2Id, ['read', 'write']);
    const t2Snap = (await call(owner.session, 'GET', `/tasks/${t2Id}`)).json.task;
    // Non-exempt bearer on /tasks/orchestration/:id/claim -> 409 TASK_SHEPHERDED without ack, succeeds with ack (+1 override)
    const orchRef = await call(orchOtherConn.caller, 'POST', `/tasks/orchestration/${t2Id}/claim`, {
      snapshotUpdatedAt: t2Snap.updated, harness: 'hermes', resourceKey: `rk-ref-${tag()}`,
    });
    expect(orchRef.status).toBe(409);
    expect(orchRef.json.code).toBe('TASK_SHEPHERDED');
    expect(await overrideCount(t2Id)).toBe(0);
    const orchAck = await call(orchOtherConn.caller, 'POST', `/tasks/orchestration/${t2Id}/claim`, {
      snapshotUpdatedAt: t2Snap.updated, harness: 'hermes', resourceKey: `rk-ack-${tag()}`, acknowledgeShepherd: true,
    });
    expect([200, 201]).toContain(orchAck.status);
    expect(await overrideCount(t2Id)).toBe(1);

    // Assigned implementer Connector on /tasks/orchestration/:id/claim + its minted Agent on /tasks/:id/claim -> EXEMPT (0 extra overrides)
    const tOrchImplRes = await call(owner.session, 'POST', '/tasks', {
      title: 'Orch Impl Exempt',
      status: 'todo',
      autoStart: true,
      project: projectId,
      shepherdPrincipalId: shep.principalId,
      executionProfile: { serviceId: impl.service.id, options: { mode: 'safe' } },
    });
    expect(tOrchImplRes.status).toBe(201);
    const tOrchImplId = String(tOrchImplRes.json.task.id);
    await grantTask(owner.session, owner.id, tOrchImplId, ['read', 'write']);
    const tOrchSnap = (await call(impl.caller, 'GET', `/tasks/${tOrchImplId}`)).json.task;
    const implOrchClaim = await call(impl.caller, 'POST', `/tasks/orchestration/${tOrchImplId}/claim`, {
      snapshotUpdatedAt: tOrchSnap.updated, harness: 'hermes', resourceKey: `rk-impl-${tag()}`,
    });
    expect([200, 201]).toContain(implOrchClaim.status);
    expect(await overrideCount(tOrchImplId)).toBe(0);
    const leaseId = String(implOrchClaim.json.lease.id);
    expect((await call(impl.caller, 'POST', `/tasks/orchestration/${tOrchImplId}/lease/${leaseId}/release`, {})).status).toBe(200);
    const implWarrant = await warrantService.create({
      name: `ImplW ${tag()}`,
      holderPrincipalId: impl.principalId,
      anchors: [{ anchorType: 'task', anchorId: tOrchImplId }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [tOrchImplId], verbs: ['read', 'write'] }],
      ceilingScopes: ['tasks:read', 'tasks:write'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: owner.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } }, { principalId: owner.id, handle: owner.handle, authMethod: 'session' });
    const implAgentPack = await call(impl.caller, 'POST', '/delegation/agent-mints', {
      targetTaskId: tOrchImplId,
      role: 'implementer',
      via: 'warrant',
      warrantId: implWarrant.id,
      requestedScopes: ['tasks:read', 'tasks:write'],
      maxAgeHours: 1,
      label: 'sda1-impl-agent',
    }, { 'Idempotency-Key': `sda1-im-${crypto.randomUUID()}` });
    expect(implAgentPack.status).toBe(201);
    const implAgent: Caller = { id: String(implAgentPack.json.pack.principalId), handle: String(implAgentPack.json.pack.handle), headers: { Authorization: `Bearer ${String(implAgentPack.json.pack.secretOnce)}` } };
    expect((await call(implAgent, 'POST', `/tasks/${tOrchImplId}/claim`, {})).status).toBe(200);
    expect(await overrideCount(tOrchImplId)).toBe(0);

    // T3: intendedAssigneePrincipalId exempt on BOTH POST /tasks/:id/claim AND POST /tasks/orchestration/:id/claim (0 overrides, unlike E1254 non-exempt sessions which record 1)
    const intendedUser = await createHuman('qa', 'intended2');
    const tIntRes = await call(owner.session, 'POST', '/tasks', {
      title: 'Intended Exempt Claim Door 1',
      status: 'todo',
      autoStart: true,
      project: projectId,
      shepherdPrincipalId: shep.principalId,
      intendedAssigneePrincipalId: intendedUser.id,
    });
    expect(tIntRes.status).toBe(201);
    const tIntId = String(tIntRes.json.task.id);
    await grantTask(owner.session, intendedUser.id, tIntId, ['read', 'write']);
    expect((await call(intendedUser.session, 'POST', `/tasks/${tIntId}/claim`, {})).status).toBe(200);
    expect(await overrideCount(tIntId)).toBe(0);

    const tIntOrchRes = await call(owner.session, 'POST', '/tasks', {
      title: 'Intended Exempt Claim Door 2',
      status: 'todo',
      autoStart: true,
      project: projectId,
      shepherdPrincipalId: shep.principalId,
      intendedAssigneePrincipalId: intendedUser.id,
    });
    expect(tIntOrchRes.status).toBe(201);
    const tIntOrchId = String(tIntOrchRes.json.task.id);
    await grantTask(owner.session, intendedUser.id, tIntOrchId, ['read', 'write']);
    const tIntSnap = (await call(intendedUser.session, 'GET', `/tasks/${tIntOrchId}`)).json.task;
    expect([200, 201]).toContain((await call(intendedUser.session, 'POST', `/tasks/orchestration/${tIntOrchId}/claim`, {
      snapshotUpdatedAt: tIntSnap.updated, harness: 'hermes', resourceKey: `rk-int-${tag()}`,
    })).status);
    expect(await overrideCount(tIntOrchId)).toBe(0);

    // T3 / row 45 parity: assigned Verifier exempt on by-id escalate, while legacyUnassignedVerifier refuses identically on approve/reject/escalate
    const tEscRes = await call(owner.session, 'POST', '/tasks', {
      title: 'Subtask Escalate Parity',
      status: 'review',
      project: projectId,
      shepherdPrincipalId: shep.principalId,
      verifierPrincipalId: verifierConn.principalId,
      subtasks: [{ text: 'Step 1' }],
    });
    expect(tEscRes.status).toBe(201);
    const tEscId = String(tEscRes.json.task.id);
    const tEscSubId = String(tEscRes.json.task.subtasks[0].id);
    await grantTask(owner.session, verOwner.id, tEscId, ['read', 'write']);
    await grantTask(owner.session, otherUser.id, tEscId, ['read', 'write']);
    expect((await call(verifier, 'POST', `/tasks/${tEscId}/subtasks/by-id/${tEscSubId}/escalate`, { reason: 'Needs fix' })).status).toBe(200);
    expect(await overrideCount(tEscId)).toBe(0);
    const legacyVerConn = await createConnector(verOwner.session, 'legver2', ['tasks:read', 'tasks:write', 'tasks:verify']);
    await pool.query("UPDATE principals SET role = 'reviewer' WHERE id = $1", [legacyVerConn.principalId]);
    const legacyRevCaller = legacyVerConn.caller;
    const tLegRes = await call(owner.session, 'POST', '/tasks', {
      title: 'Legacy Unassigned Verifier Parity',
      status: 'review',
      project: projectId,
      shepherdPrincipalId: shep.principalId,
      verificationNone: false,
      subtasks: [{ text: 'L1' }],
    });
    expect(tLegRes.status).toBe(201);
    const tLegId = String(tLegRes.json.task.id);
    const tLegSubId = String(tLegRes.json.task.subtasks[0].id);
    await pool.query('UPDATE tasks SET verifier_principal_id = NULL WHERE id = $1', [tLegId]);
    await pool.query("UPDATE subtasks SET status = 'review' WHERE task_id = $1", [tLegId]);
    await grantTask(owner.session, verOwner.id, tLegId, ['read', 'write']);
    expect((await call(legacyRevCaller, 'POST', `/tasks/${tLegId}/subtasks/by-id/${tLegSubId}/approve`, {})).status).toBe(409);
    expect((await call(legacyRevCaller, 'POST', `/tasks/${tLegId}/subtasks/by-id/${tLegSubId}/reject`, { note: 'bad' })).status).toBe(409);
    expect((await call(legacyRevCaller, 'POST', `/tasks/${tLegId}/subtasks/by-id/${tLegSubId}/escalate`, { reason: 'legacy-esc' })).status).toBe(409);
    expect(await overrideCount(tLegId)).toBe(0);
    expect((await call(owner.session, 'POST', `/tasks/${t2Id}/archive`, { reason: 'parking' })).status).toBe(200);
    const countArch = await overrideCount(t2Id);
    // Archived Task: ordinary edits exempt (0 extra overrides), while unarchive triggers SD-A1 (allowArchived: true -> +1 override)
    expect((await call(other, 'PATCH', `/tasks/${t2Id}`, { notes: 'archived-exempt' })).status).toBe(200);
    expect(await overrideCount(t2Id)).toBe(countArch);
    expect((await call(owner.session, 'POST', `/tasks/${t2Id}/unarchive`, {})).status).toBe(200);
    expect(await overrideCount(t2Id)).toBe(countArch + 1);
  });

  test('T12, T15, T6 & 4-plane parity (REST, MCP, CLI): Batch atomicity, E1254 session + CR, and 4-plane checks', async () => {
    const owner = await createHuman('admin', 'owner3');
    const shep = await createConnector(owner.session, 'shep3', ['tasks:read', 'tasks:write']);
    const writerUser = await createHuman('user', 'writer3');
    const writerConn = await createConnector(writerUser.session, 'wconn3', ['tasks:read', 'tasks:write']);
    const writer = writerConn.caller;
    const verUser = await createHuman('reviewer', 'ver3');

    const proj = await call(owner.session, 'POST', '/projects', { name: `SD-A1 P3 ${tag()}` });
    const projectId = String(proj.json.project.id);

    const tShep = (await call(owner.session, 'POST', '/tasks', { title: 'Batch Shep', status: 'todo', project: projectId, shepherdPrincipalId: shep.principalId })).json.task.id;
    const tPlain = (await call(owner.session, 'POST', '/tasks', { title: 'Batch Plain', status: 'todo', project: projectId })).json.task.id;
    const tHidden = (await call(owner.session, 'POST', '/tasks', { title: 'Batch Hidden', status: 'todo', shepherdPrincipalId: shep.principalId })).json.task.id;
    await grantTask(owner.session, writerUser.id, tShep, ['read', 'write']);
    await grantTask(owner.session, writerUser.id, tPlain, ['read', 'write']);

    // T12: whole-request 409, conceals tHidden, leaves tPlain untouched
    const bRef = await call(writer, 'PATCH', '/tasks/batch', { ids: [tHidden, tPlain, tShep], updates: { notes: 'batch-note' } });
    expect(bRef.status).toBe(409);
    expect(bRef.json.code).toBe('TASK_SHEPHERDED');
    expect(bRef.json.details.tasks.map((x: any) => x.taskId)).toEqual([tShep]);
    expect(bRef.text).not.toContain(tHidden);
    expect((await call(writer, 'GET', `/tasks/${tPlain}`)).json.task.notes ?? null).toBeNull();

    const bOk = await call(writer, 'PATCH', '/tasks/batch', { ids: [tHidden, tPlain, tShep], updates: { notes: 'batch-note' }, acknowledgeShepherd: true });
    expect(bOk.status).toBe(200);
    expect(bOk.json.results.find((r: any) => r.id === tHidden).error).toBe('TASK_NOT_FOUND');
    expect((await call(writer, 'GET', `/tasks/${tPlain}`)).json.task.notes).toBe('batch-note');
    expect((await call(writer, 'GET', `/tasks/${tShep}`)).json.task.notes).toBe('batch-note');
    expect(await overrideCount(tPlain)).toBe(0);
    expect(await overrideCount(tShep)).toBe(1);

    // T15 (E1254): login session never refused, still writes override + CR apply writes override for approver
    const sessEdit = await call(owner.session, 'PATCH', `/tasks/${tShep}`, { notes: 'session-note' });
    expect(sessEdit.status).toBe(200);
    expect(await overrideCount(tShep)).toBe(2);

    const crUser = await createHuman('admin', 'cruser3');
    const crConnector = await createConnector(crUser.session, 'cr3', ['tasks:read', 'principals:read']);
    await grantTask(owner.session, crUser.id, tShep, ['read']);
    const crFile = await call(crConnector.caller, 'POST', '/delegation/access-requests/bulk', {
      targetType: 'task.roles',
      targetIds: [tShep],
      change: { verifierPrincipalId: verUser.id },
      reason: 'Assign independent verifier via CR',
    });
    expect(crFile.status).toBe(202);
    const approvalId = String(crFile.json.approval.id);
    const crShow = await call(owner.session, 'GET', `/approvals/${approvalId}`);
    expect(crShow.status).toBe(200);
    const shownDigest = crShow.json?.approval?.change?.bulkDecisionDigest ?? crShow.json?.stepUpOffer?.digest ?? crShow.json?.decision?.digest;
    const stepUp = await stepUpService.mint(owner.id, 'approval.decide', approvalId, 'password');
    const crApprove = await call(owner.session, 'POST', `/approvals/${approvalId}/approve`, { stepUpToken: stepUp.token, shownDigest });
    expect(crApprove.status).toBe(200);
    expect(await overrideCount(tShep)).toBe(3);

    // 4-plane parity: MCP & CLI on the SAME Task using writer bearer
    const mcpBoot = await dispatchMcpToolCall('relayhall_brief_compile', { session: true }, { authorization: writer.headers.Authorization, toolName: 'relayhall_brief_compile' });
    expect(mcpBoot.isError).not.toBe(true);
    const mcpRef = await dispatchMcpToolCall('relayhall_task_update', { task: tShep, title: 'MCP Refused' }, { authorization: writer.headers.Authorization, toolName: 'relayhall_task_update' });
    expect(mcpRef.isError).toBe(true);
    expect(mcpRef.content[0].text).toContain('TASK_SHEPHERDED');
    expect(mcpRef.content[0].text).toContain(`handle=${shep.handle}`);
    expect(mcpRef.content[0].text).not.toContain('kind=');
    const mcpOk = await dispatchMcpToolCall('relayhall_task_update', { task: tShep, title: 'MCP Acked', acknowledgeShepherd: true }, { authorization: writer.headers.Authorization, toolName: 'relayhall_task_update' });
    expect(mcpOk.isError).not.toBe(true);
    expect(await overrideCount(tShep)).toBe(4);

    // T6: CLI --yes, --agent, RELAYHALL_AGENT=1 refuse non-zero; --acknowledge-shepherd succeeds
    for (const [args, env] of [
      [['--yes', 'update', tShep, '--title', 'CLI Yes Refused'], {}],
      [['--agent', 'update', tShep, '--title', 'CLI Agent Flag Refused'], {}],
      [['update', tShep, '--title', 'CLI Agent Env Refused'], { RELAYHALL_AGENT: '1' }],
    ] as const) {
      const r = await runCli(writer.bearer!, [...args], env);
      expect(r.status).not.toBe(0);
      expect((await call(writer, 'GET', `/tasks/${tShep}`)).json.task.title).toBe('MCP Acked');
    }
    const cliOk = await runCli(writer.bearer!, ['update', tShep, '--title', 'CLI Acked', '--acknowledge-shepherd']);
    expect(cliOk.status).toBe(0);
    expect((await call(writer, 'GET', `/tasks/${tShep}`)).json.task.title).toBe('CLI Acked');
    expect(await overrideCount(tShep)).toBe(5);
  });

  test('T13: Blueprint setup preview surfaces shepherdedTasks (ids-only); setup apply triggers SD-A1 for bearer', async () => {
    const owner = await createHuman('admin', 'owner4');
    const reviewer = await createHuman('admin', 'rev4');
    const shep = await createConnector(owner.session, 'shep4', ['tasks:read', 'tasks:write']);
    const impl = await createConnector(owner.session, 'impl4', ['tasks:read', 'tasks:write', 'services:invoke']);
    const callerUser = await createHuman('admin', 'setupUser4');
    const callerConn = await createConnector(callerUser.session, 'sconn4', ['blueprints:read', 'blueprints:use', 'projects:write', 'tasks:read', 'tasks:write', 'services:invoke']);
    const callerBearer = callerConn.caller;

    const slug = `sda1-bp-${tag()}`;
    const bpDoc = {
      schemaVersion: 'rh.blueprint/1.0',
      blueprint: { key: slug, name: 'SD-A1 Blueprint', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [],
      references: [{ kind: 'service', name: impl.service.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'new-project', project: { name: `SD-A1 BP Target ${tag()}` } },
      phases: [],
      tasks: [{ key: 'step1', title: 'Setup Step 1', defaults: { executionProfile: { service: impl.service.slug, options: { mode: 'safe' } } } }],
      humanGates: [],
      reports: [],
      dependencies: [],
    };
    const bpPost = await call(owner.session, 'POST', '/blueprints', bpDoc);
    expect(bpPost.status).toBe(201);
    const bpId = String(bpPost.json.blueprint.id);
    expect((await call(owner.session, 'POST', `/blueprints/${bpId}/versions/1/submit`, {})).status).toBe(200);
    expect((await call(reviewer.session, 'POST', `/blueprints/${bpId}/versions/1/publish`, {})).status).toBe(200);

    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'blueprint', $2, 'use', $3)`,
      [callerUser.id, bpId, owner.id],
    );
    const inst = await call(callerBearer, 'POST', `/blueprints/${bpId}/instantiations`, { target: { mode: 'new-project' }, parameterValues: {} }, { 'Idempotency-Key': `sda1-inst-${crypto.randomUUID()}` });
    expect(inst.status).toBe(201);
    const instId = String(inst.json.instantiationId);
    const projectId = String(inst.json.projectId);
    const taskId = String(Object.values(inst.json.tasks)[0]);
    expect((await call(owner.session, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: shep.principalId })).status).toBe(200);

    // Warrant for impl
    const profile = await accessProfileService.create({ name: `SetupP ${tag()}` }, { principalId: owner.id, handle: owner.handle, authMethod: 'session' });
    const ver = await accessProfileService.createVersion(profile.id, [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read'] }], { principalId: owner.id, handle: owner.handle, authMethod: 'session' });
    await accessProfileService.publish(profile.id, ver.id, { principalId: owner.id, handle: owner.handle, authMethod: 'session' });
    const warrant = await warrantService.create({
      name: `SetupW ${tag()}`,
      holderPrincipalId: impl.principalId,
      anchors: [{ anchorType: 'project', anchorId: projectId }],
      ceilingProfileId: profile.id,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: owner.id, isRoot: true, sessionScopes: ['root'], stepUp: null }, { principalId: owner.id, handle: owner.handle, authMethod: 'session' });

    const prev = await call(callerBearer, 'POST', `/instantiations/${instId}/setup/preview`, { warrantId: warrant.id });
    expect(prev.status).toBe(200);
    expect(prev.json.plan.shepherdedTasks).toEqual([{ taskId, shepherdPrincipalId: shep.principalId, shepherdSource: 'explicit' }]);
    expect(prev.text).not.toContain(shep.handle);

    const confirmBody = {
      warrantId: prev.json.plan.warrantId,
      tasks: prev.json.plan.tasks.map((t: any) => ({ id: t.id, revision: t.revision })),
      confirmationHash: prev.json.plan.confirmationHash,
    };
    const setupRef = await call(callerBearer, 'POST', `/instantiations/${instId}/setup`, confirmBody, { 'Idempotency-Key': `sda1-setup-${crypto.randomUUID()}` });
    expect(setupRef.status).toBe(409);
    expect(setupRef.json.code).toBe('TASK_SHEPHERDED');
    expect(setupRef.json.details.tasks[0].taskId).toBe(taskId);
    expect(setupRef.json.details.tasks[0].shepherd.handle).toBe(shep.handle);

    const setupOk = await call(callerBearer, 'POST', `/instantiations/${instId}/setup`, { ...confirmBody, acknowledgeShepherd: true }, { 'Idempotency-Key': `sda1-setup-ok-${crypto.randomUUID()}` });
    expect(setupOk.status).toBe(200);
    expect(setupOk.json.assigned).toBe(true);
    expect(await overrideCount(taskId)).toBe(1);
  });
});
