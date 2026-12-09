/**
 * Connector option lifecycle, slice OL-2 (card e8abb985, design v0.2 §2.3,
 * §4.1-§4.5) — live PostgreSQL 16 + REST + MCP + CLI:
 *   - a publish that withdraws the worker's held model holds every run path:
 *     arm (PATCH and POST /arm) 409, re-arm 409, claim 409, ready-claim 409,
 *     Agent mint 409, implement wake suppressed with ONE timeline entry; the
 *     lease heartbeat of a running run is untouched; writes are never refused;
 *   - a Task born armed with a drifted role is created PARKED with a warning;
 *   - a Person-held Shepherd and an "Anyone" worker never drift; a withdrawn
 *     board-estimated effort is a notice only; NEVER_OFFERED blocks only with
 *     the owner's switch ON;
 *   - C1: an unpinned Shepherd value an earlier holder version declared and the
 *     current one withdrew reads CHOICE_WITHDRAWN with the catalog label and
 *     holds the Shepherd wake and the arm; a value no version declared reads
 *     NEVER_OFFERED;
 *   - C2: two readers of one drifted Task, one without read on the Connector,
 *     compared on REST, MCP (Task read and Brief) and CLI: the second answer
 *     has no descriptor detail at all;
 *   - C3: a free unit input sentinel appears in no timeline row, audit row,
 *     feed payload, refusal body or needs-adjustment block.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:option-lifecycle`).
 */
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('optionLifecycleLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for optionLifecycleLive; it never skips');
}
const parsed = new URL(url!);
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')),
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'ol2-option-lifecycle-live-jwt-0123456789',
  RELAYHALL_TELEMETRY_PEPPERS:
    process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ test: crypto.randomBytes(32).toString('base64') }),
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
const { principalService } = require('../services/PrincipalService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { ConnectorWakeService, DEFAULT_WAKE_CONFIG } = require('../services/ConnectorWakeService');
const { taskManagerDB } = require('../services/TaskManagerDB');
const { taskOrchestrationService } = require('../services/TaskOrchestrationService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(240_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const CLI_PATH = path.join(REPO, 'cli', 'relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const NEEDS = 'task.execution_needs_adjustment';

let server: http.Server;
let origin = '';

interface Caller {
  id: string;
  handle: string;
  callerPrincipalId: string;
  token: string;
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}
interface Connector { serviceId: string; principalId: string; slug: string; token: string; bearer: Record<string, string> }

async function setExecutionChoicesEnforced(on: boolean): Promise<void> {
  await pool.query('UPDATE execution_choices_settings SET execution_choices_enforced = $1 WHERE id = TRUE', [on]);
}

async function makeHuman(role: 'admin' | 'user', prefix: string, scopes: string[]): Promise<Caller> {
  const handle = `ol2-${prefix}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id::text AS id`,
    [handle, role],
  )).rows[0].id);
  const reg = await serviceRegistry.register({ slug: `caller-${handle}`, name: `Caller ${handle}`, kind: 'connector', ownerAccountId: id }, id);
  const callerPrincipalId = String((await pool.query('SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid', [reg.id])).rows[0].pid);
  const { fullKey } = await principalService.issueCredential(
    { principalId: callerPrincipalId, label: `key-${handle}`, scopes, createdByPrincipalId: id },
    { principalId: id, handle, authMethod: 'session' },
  );
  const sess = await loginSessionService.mint({ principalId: id });
  return {
    id, handle, callerPrincipalId, token: fullKey,
    bearer: { Authorization: `Bearer ${fullKey}` },
    cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  };
}

async function makeConnector(owner: Caller, prefix: string, descriptor: unknown, scopes: string[], publishService = true): Promise<Connector> {
  const slug = `ol2-${prefix}-${tag()}`;
  const reg = await serviceRegistry.register({ slug, name: `OL-2 ${prefix}`, kind: 'connector', ownerAccountId: owner.id, descriptor }, owner.id);
  if (publishService) await serviceRegistry.update(reg.id, { status: 'published' }, (await serviceRegistry.getByIdOrSlug(reg.id)).revision, owner.id);
  const principalId = String((await pool.query('SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid', [reg.id])).rows[0].pid);
  const { fullKey } = await principalService.issueCredential(
    { principalId, label: `ck-${slug}`, scopes, createdByPrincipalId: owner.id },
    { principalId: owner.id, handle: owner.handle, authMethod: 'session' },
  );
  return { serviceId: reg.id, principalId, slug, token: fullKey, bearer: { Authorization: `Bearer ${fullKey}` } };
}

async function publish(serviceId: string, descriptor: unknown, actorId: string): Promise<number> {
  const svc = await serviceRegistry.getByIdOrSlug(serviceId);
  const out = await serviceRegistry.publishDescriptor(serviceId, descriptor, svc.revision, actorId);
  return Number(out.descriptorVersion?.version ?? out.version ?? (await serviceRegistry.getByIdOrSlug(serviceId)).currentDescriptorVersion);
}

async function rest(headers: Record<string, string>, method: string, routePath: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (method !== 'GET' && !reqHeaders['Idempotency-Key']) reqHeaders['Idempotency-Key'] = `ol2-${crypto.randomUUID()}`;
  const res = await fetch(`${origin}${routePath}`, { method, headers: reqHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function mcpCall(headers: Record<string, string>, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await res.text());
  return { text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)), isError: Boolean(json?.result?.isError) || Boolean(json?.error) };
}

async function cliRun(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, '--token', token, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: token, RELAYHALL_API_URL: origin },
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

async function grant(granteeIds: string[], resourceType: string, resourceId: string, verbs: string[], granterId: string): Promise<void> {
  for (const granteeId of granteeIds) {
    for (const verb of verbs) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [granteeId, resourceType, resourceId, verb, granterId],
      );
    }
  }
}

/** A Task on Connector `w` pinned at v1, its worker holding `model`. */
async function workerTask(owner: Caller, w: Connector, model: string | null, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await rest(owner.cookieHeader, 'POST', '/tasks', {
    title: `ol2 ${tag()}`,
    autoStart: false,
    executionProfile: { serviceId: w.serviceId, descriptorVersion: 1, options: {} },
    ...extra,
  });
  if (created.status !== 201) throw new Error(`create failed ${created.status}: ${created.text}`);
  const id = String(created.body.task.id);
  if (model !== null) {
    const upd = await pool.query(`UPDATE task_role_profiles SET model = $2 WHERE task_id = $1::uuid AND role = 'implementer'`, [id, model]);
    expect(upd.rowCount).toBe(1);
  }
  return id;
}

const timelineRows = async (taskId: string) => (await pool.query(
  `SELECT event_type, content, metadata FROM task_stream_entries WHERE task_id = $1::uuid ORDER BY created_at`, [taskId])).rows;

const W_V1 = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'w-old', label: 'Old W model' }, { value: 'w-new', label: 'New W model' }] },
    { key: 'effort', label: 'Effort', type: 'enum', values: [{ value: 'low' }, { value: 'high' }] },
  ],
  units: [{
    unitRef: 'flow:ol2', kind: 'workflow', title: 'OL-2 flow', roles: ['implementer'],
    inputs: [{ key: 'notes', label: 'Notes', type: 'string' }],
  }],
};
// v2 withdraws the old model and the unit's `notes` input; the efforts stay (the board
// estimates an effort at create, and only the estimate case withdraws one: W_V2E).
const W_V2 = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'w-new', label: 'New W model' }] },
    { key: 'effort', label: 'Effort', type: 'enum', values: [{ value: 'low' }, { value: 'high' }] },
  ],
  units: [{ unitRef: 'flow:ol2', kind: 'workflow', title: 'OL-2 flow', roles: ['implementer'], inputs: [] }],
};
const W_V2E = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'w-old', label: 'Old W model' }, { value: 'w-new', label: 'New W model' }] },
    { key: 'effort', label: 'Effort', type: 'enum', values: [{ value: 'high' }] },
  ],
  units: W_V1.units,
};
const S_V1 = { options: [{ key: 'model', label: 'Model', type: 'enum', values: [{ value: 's-old', label: 'Old S model' }, { value: 's-new', label: 'New S model' }] }] };
const S_V2 = { options: [{ key: 'model', label: 'Model', type: 'enum', values: [{ value: 's-new', label: 'New S model' }] }] };

const CONNECTOR_SCOPES = ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:shepherd', 'projects:read', 'services:read', 'services:invoke', 'reports:write'];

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
  await setExecutionChoicesEnforced(false);
});

afterEach(async () => { await setExecutionChoicesEnforced(false); });

afterAll(async () => {
  await setExecutionChoicesEnforced(false);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('OL-2 live: drift is computed on read and holds every automatic run path', () => {
  let admin: Caller;
  beforeAll(async () => {
    admin = await makeHuman('admin', 'admin', [
      'tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:write',
      'services:admin', 'services:invoke', 'approvals:read', 'approvals:decide', 'agents:mint',
    ]);
  });

  it('withdrawing the worker model: read says so; arm, re-arm, claim, ready-claim and mint refuse; heartbeat and writes do not', async () => {
    const w = await makeConnector(admin, 'w-gate', W_V1, CONNECTOR_SCOPES);
    const tid = await workerTask(admin, w, 'w-old');
    const clean = await workerTask(admin, w, 'w-new');

    const before = await rest(admin.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(before.status).toBe(200);
    expect(before.body.task.executionNeedsAdjustment).toBe(false);
    expect(before.body.task.needsAdjustment).toBeUndefined();

    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);

    const after = await rest(admin.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(after.body.task.executionNeedsAdjustment).toBe(true);
    const impl = after.body.task.needsAdjustment.implementer;
    expect(impl).toMatchObject({ blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'], serviceId: w.serviceId, currentVersion: 2, pinnedVersion: 1 });
    expect(impl.items).toEqual([expect.objectContaining({
      class: 'CHOICE_WITHDRAWN', address: 'model=w-old', legacyLabel: 'Old W model', heldValue: 'w-old',
      retiredInVersion: 2, effective: 'withdrawn: Old W model',
    })]);
    // The clean Task on the surviving model is only behind its pin: a quiet notice, runs not held.
    const cleanRead = await rest(admin.cookieHeader, 'GET', `/tasks/${clean}`);
    expect(cleanRead.body.task.executionNeedsAdjustment).toBe(false);
    expect(cleanRead.body.task.needsAdjustment.implementer).toMatchObject({ blocksAutoRun: false, classes: ['PIN_BEHIND'] });

    // Arm (PATCH and the /arm door): 409, nothing written.
    const arm = await rest(admin.cookieHeader, 'PATCH', `/tasks/${tid}`, { autoStart: true });
    expect(arm.status).toBe(409);
    expect(arm.body.code).toBe('ROLE_NEEDS_ADJUSTMENT');
    expect(arm.body.details).toMatchObject({ role: 'implementer', classes: ['CHOICE_WITHDRAWN'], serviceId: w.serviceId });
    const armDoor = await rest(admin.cookieHeader, 'POST', `/tasks/${tid}/arm`, {});
    expect(armDoor.status).toBe(409);
    expect(armDoor.body.code).toBe('ROLE_NEEDS_ADJUSTMENT');
    expect((await pool.query('SELECT auto_start FROM tasks WHERE id = $1', [tid])).rows[0].auto_start).toBe(false);
    // The clean Task arms.
    expect((await rest(admin.cookieHeader, 'PATCH', `/tasks/${clean}`, { autoStart: true })).status).toBe(200);

    // A write is never refused: renaming the drifted Task succeeds and keeps the held value.
    const rename = await rest(admin.cookieHeader, 'PATCH', `/tasks/${tid}`, { title: `renamed ${tag()}` });
    expect(rename.status).toBe(200);
    expect((await pool.query(`SELECT model FROM task_role_profiles WHERE task_id = $1 AND role = 'implementer'`, [tid])).rows[0].model).toBe('w-old');

    // Re-arm: 409.
    await expect(taskManagerDB.rearmTask(tid, { actorPrincipalId: admin.id })).rejects.toMatchObject({ code: 'ROLE_NEEDS_ADJUSTMENT' });

    // A Task armed BEFORE the publish stays armed; its next claim is held.
    await pool.query('UPDATE tasks SET auto_start = TRUE WHERE id = $1', [tid]);
    const claim = await rest(w.bearer, 'POST', `/tasks/${tid}/claim`, {});
    expect(claim.status).toBe(409);
    expect(claim.body.code).toBe('ROLE_NEEDS_ADJUSTMENT');
    const row = (await pool.query('SELECT updated_at, owner_principal_id FROM tasks WHERE id = $1', [tid])).rows[0];
    expect(row.owner_principal_id).toBeNull();
    await expect(taskOrchestrationService.claimReadyTask({
      taskId: tid, snapshotUpdatedAt: new Date(row.updated_at).toISOString(), harness: 'hermes', resourceKey: `res-${tag()}`,
    })).rejects.toMatchObject({ code: 'ROLE_NEEDS_ADJUSTMENT' });

    // Agent mint for the worker role: 409.
    const mint = await rest(w.bearer, 'POST', '/delegation/agent-mints', {
      via: 'approval', targetTaskId: tid, role: 'implementer', requestedScopes: ['tasks:read', 'tasks:write'],
    });
    expect(mint.status).toBe(409);
    expect(mint.body.code).toBe('ROLE_NEEDS_ADJUSTMENT');

    // A run already started is never stopped: the lease heartbeat is not gated (§11 Q8).
    await pool.query(`UPDATE tasks SET status = 'in-progress', owner_principal_id = $1::uuid WHERE id = $2::uuid`, [w.principalId, tid]);
    const lease = String((await pool.query(
      `INSERT INTO task_execution_leases (task_id, resource_key, harness, status, claimed_task_updated_at, expires_at)
       VALUES ($1::uuid, $2, 'hermes', 'active', NOW(), NOW() + interval '5 minutes') RETURNING id::text AS id`,
      [tid, `res-${tag()}`])).rows[0].id);
    const hb = await rest(w.bearer, 'POST', `/tasks/orchestration/${tid}/lease/${lease}/heartbeat`, { sessionKey: 's1', ttlSeconds: 300 });
    expect(hb.status).toBe(200);
  });

  it('a Task born armed with a drifted role is created parked, with a warning and one timeline entry', async () => {
    const w = await makeConnector(admin, 'w-born', W_V1, CONNECTOR_SCOPES);
    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);
    // Pinned at v1 with the withdrawn model, born armed.
    const created = await rest(admin.cookieHeader, 'POST', '/tasks', {
      title: `ol2 born ${tag()}`, autoStart: true, model: 'w-old',
      executionProfile: { serviceId: w.serviceId, descriptorVersion: 1, options: {} },
    });
    expect(created.status).toBe(201);
    const tid = String(created.body.task.id);
    const held = (await pool.query(`SELECT model FROM task_role_profiles WHERE task_id = $1 AND role = 'implementer'`, [tid])).rows[0];
    expect(held?.model).toBe('w-old');
    expect(created.body.task.autoStart).toBe(false);
    expect(created.body.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'ROLE_NEEDS_ADJUSTMENT' })]));
    expect((await pool.query('SELECT auto_start FROM tasks WHERE id = $1', [tid])).rows[0].auto_start).toBe(false);
    const entries = (await timelineRows(tid)).filter((r: any) => r.event_type === NEEDS);
    expect(entries).toHaveLength(1);
    expect(entries[0].metadata).toMatchObject({ role: 'implementer', classes: ['CHOICE_WITHDRAWN'], currentVersion: '2' });
    // The reserved type cannot be written by a caller.
    const forged = await rest(admin.cookieHeader, 'POST', `/tasks/${tid}/stream`, { content: 'x', eventType: NEEDS });
    expect(forged.status).toBeGreaterThanOrEqual(400);
  });

  it('the implement wake is suppressed for the drifted Task (one notice) and rung for the clean one', async () => {
    const w = await makeConnector(admin, 'w-wake', W_V1, CONNECTOR_SCOPES);
    const frames: any[] = [];
    const wake = new ConnectorWakeService(pool, { ...DEFAULT_WAKE_CONFIG, pollIntervalMs: 60_000 });
    const fakeWs: any = { readyState: 1, bufferedAmount: 0, send: (raw: string) => { frames.push(JSON.parse(raw)); }, on: () => {}, close: () => {} };
    expect((await wake.attach(fakeWs, w.principalId, 1)).enabled).toBe(true);
    const drifted = await workerTask(admin, w, 'w-old', { autoStart: true });
    const clean = await workerTask(admin, w, 'w-new', { autoStart: true });
    for (const t of [drifted, clean]) await grant([w.principalId], 'task', t, ['read', 'write'], admin.id);
    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);
    await wake.runPass();
    await wake.runPass();
    await wake.stopAndDrain();
    // A protocol-1 frame carries no `kind`: every wake on it is an implement wake.
    const implementFor = (t: string) => frames.filter((f) => f.type === 'wake' && (f.kind ?? 'implement') === 'implement' && f.taskId === t);
    expect(implementFor(clean).length).toBeGreaterThanOrEqual(1);
    expect(implementFor(drifted)).toHaveLength(0);
    const entries = (await timelineRows(drifted)).filter((r: any) => r.event_type === NEEDS);
    expect(entries).toHaveLength(1);
    expect(entries[0].metadata).toMatchObject({ role: 'implementer', classes: ['CHOICE_WITHDRAWN'] });
  });

  it('a Person-held Shepherd and an "Anyone" worker never drift; an estimated effort is a notice; NEVER_OFFERED follows the switch', async () => {
    const w = await makeConnector(admin, 'w-misc', W_V1, CONNECTOR_SCOPES);
    const person = await makeHuman('user', 'person', ['tasks:read']);
    const personShep = await workerTask(admin, w, 'w-new', { shepherdPrincipalId: person.id });
    await pool.query(
      `INSERT INTO task_role_profiles (task_id, role, model) VALUES ($1, 'shepherd', 'w-old')
       ON CONFLICT (task_id, role) DO UPDATE SET model = EXCLUDED.model`, [personShep]);
    const anyone = String((await rest(admin.cookieHeader, 'POST', '/tasks', { title: `ol2 anyone ${tag()}`, model: 'w-old' })).body.task.id);
    const we = await makeConnector(admin, 'w-est', W_V1, CONNECTOR_SCOPES);
    const estimated = await workerTask(admin, we, 'w-new');
    await pool.query(`UPDATE task_role_profiles SET effort = 'low' WHERE task_id = $1 AND role = 'implementer'`, [estimated]);
    await pool.query(`UPDATE tasks SET thinking_auto_estimated = TRUE, thinking_budget = 'low' WHERE id = $1`, [estimated]);
    const chosen = await workerTask(admin, we, 'w-new');
    await pool.query(`UPDATE task_role_profiles SET effort = 'low' WHERE task_id = $1 AND role = 'implementer'`, [chosen]);
    await pool.query(`UPDATE tasks SET thinking_auto_estimated = FALSE, thinking_budget = 'low' WHERE id = $1`, [chosen]);
    const never = await workerTask(admin, w, 'w-never');
    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);
    expect(await publish(we.serviceId, W_V2E, admin.id)).toBe(2);

    const read = async (t: string) => (await rest(admin.cookieHeader, 'GET', `/tasks/${t}`)).body.task;
    const ps = await read(personShep);
    expect(ps.needsAdjustment?.shepherd).toBeUndefined();
    const an = await read(anyone);
    expect(an.executionNeedsAdjustment).toBe(false);
    expect(an.needsAdjustment).toBeUndefined();
    const est = await read(estimated);
    expect(est.executionNeedsAdjustment).toBe(false);
    expect(est.needsAdjustment.implementer.classes).toEqual(['ESTIMATE_WITHDRAWN']);
    expect((await rest(admin.cookieHeader, 'PATCH', `/tasks/${estimated}`, { autoStart: true })).status).toBe(200);
    // The same effort chosen by a person (not estimated) holds runs.
    const ch = await read(chosen);
    expect(ch.needsAdjustment.implementer).toMatchObject({ classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true });
    expect((await rest(admin.cookieHeader, 'PATCH', `/tasks/${chosen}`, { autoStart: true })).status).toBe(409);

    const nv = await read(never);
    expect(nv.needsAdjustment.implementer).toMatchObject({ classes: ['NEVER_OFFERED'], blocksAutoRun: false });
    await setExecutionChoicesEnforced(true);
    const nvOn = await read(never);
    expect(nvOn.needsAdjustment.implementer.blocksAutoRun).toBe(true);
    const armOn = await rest(admin.cookieHeader, 'PATCH', `/tasks/${never}`, { autoStart: true });
    expect(armOn.status).toBe(409);
    expect(armOn.body.code).toBe('ROLE_NEEDS_ADJUSTMENT');
    await setExecutionChoicesEnforced(false);
    expect((await rest(admin.cookieHeader, 'PATCH', `/tasks/${never}`, { autoStart: true })).status).toBe(200);
  });

  it('C1: an unpinned Shepherd value withdrawn by its holder reads CHOICE_WITHDRAWN from the catalog and holds the wake and the arm', async () => {
    const w = await makeConnector(admin, 'w-c1', W_V1, CONNECTOR_SCOPES);
    const s = await makeConnector(admin, 's-c1', S_V1, CONNECTOR_SCOPES);
    const frames: any[] = [];
    const wake = new ConnectorWakeService(pool, { ...DEFAULT_WAKE_CONFIG, pollIntervalMs: 60_000 });
    const fakeWs: any = { readyState: 1, bufferedAmount: 0, send: (raw: string) => { frames.push(JSON.parse(raw)); }, on: () => {}, close: () => {} };
    expect((await wake.attach(fakeWs, s.principalId, 3)).enabled).toBe(true);
    const drifted = await workerTask(admin, w, 'w-new', { shepherdPrincipalId: s.principalId });
    const clean = await workerTask(admin, w, 'w-new', { shepherdPrincipalId: s.principalId });
    const never = await workerTask(admin, w, 'w-new', { shepherdPrincipalId: s.principalId });
    for (const [t, model] of [[drifted, 's-old'], [clean, 's-new'], [never, 's-never']] as const) {
      // Unpinned: no Connector of its own, no descriptor version (design §2.3 C1).
      await pool.query(
        `INSERT INTO task_role_profiles (task_id, role, model) VALUES ($1, 'shepherd', $2)
         ON CONFLICT (task_id, role) DO UPDATE SET model = EXCLUDED.model, service_id = NULL, descriptor_version = NULL`, [t, model]);
    }
    expect(await publish(s.serviceId, S_V2, admin.id)).toBe(2);

    const read = (await rest(admin.cookieHeader, 'GET', `/tasks/${drifted}`)).body.task;
    expect(read.executionNeedsAdjustment).toBe(true);
    expect(read.needsAdjustment.shepherd).toMatchObject({ classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true, pinnedVersion: null, serviceId: s.serviceId });
    expect(read.needsAdjustment.shepherd.items[0]).toMatchObject({ address: 'model=s-old', legacyLabel: 'Old S model', retiredInVersion: 2 });
    const nv = (await rest(admin.cookieHeader, 'GET', `/tasks/${never}`)).body.task;
    expect(nv.needsAdjustment.shepherd).toMatchObject({ classes: ['NEVER_OFFERED'], blocksAutoRun: false });

    const arm = await rest(admin.cookieHeader, 'PATCH', `/tasks/${drifted}`, { autoStart: true });
    expect(arm.status).toBe(409);
    expect(arm.body.details.role).toBe('shepherd');

    await wake.runPass();
    await wake.runPass();
    await wake.stopAndDrain();
    const shepherdWakes = (t: string) => frames.filter((f) => f.type === 'wake' && f.taskId === t && ['armable', 'orchestrate'].includes(f.kind));
    expect(shepherdWakes(clean).length).toBeGreaterThanOrEqual(1);
    expect(shepherdWakes(drifted)).toHaveLength(0);
    expect((await timelineRows(drifted)).filter((r: any) => r.event_type === NEEDS && r.metadata.role === 'shepherd').length).toBeGreaterThanOrEqual(1);
  });

  it('C2: a reader of the Task who cannot read the Connector gets role, blocksAutoRun and classes only, on REST, MCP and CLI', async () => {
    // Services are 'shared' objects: what keeps a Connector's descriptor from a reader is
    // the services:read scope (canReadConnectorService, the test of design §4.2). Bob can
    // read and write the Task, and cannot read the Connector.
    const w = await makeConnector(admin, 'w-c2', W_V1, CONNECTOR_SCOPES);
    const bob = await makeHuman('user', 'bob', ['tasks:read', 'tasks:write', 'projects:read']);
    const tid = await workerTask(admin, w, 'w-old');
    await grant([bob.id, bob.callerPrincipalId], 'task', tid, ['read', 'write'], admin.id);
    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);

    // Unconditional: Bob cannot read the Connector, and can read the Task.
    const bobDescriptor = await rest(bob.bearer, 'GET', `/services/${w.serviceId}/descriptor`);
    expect([403, 404]).toContain(bobDescriptor.status);
    expect(bobDescriptor.text).not.toContain('Old W model');
    const bobRead = await rest(bob.bearer, 'GET', `/tasks/${tid}`);
    expect(bobRead.status).toBe(200);
    const adminRead = await rest(admin.bearer, 'GET', `/tasks/${tid}`);

    const FORBIDDEN = ['Old W model', 'w-old', 'model=w-old', w.serviceId, 'retiredInVersion', 'retiredAt', 'legacyLabel', 'heldValue', 'address', 'items'];
    expect(adminRead.body.task.needsAdjustment.implementer.items.length).toBe(1);
    expect(bobRead.body.task.executionNeedsAdjustment).toBe(true);
    expect(bobRead.body.task.needsAdjustment).toEqual({ implementer: { blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'] } });
    const bobBlock = JSON.stringify(bobRead.body.task.needsAdjustment);
    for (const f of FORBIDDEN) expect(bobBlock).not.toContain(f);

    // The 409 body: detail only for a reader of the Connector.
    const bobArm = await rest(bob.bearer, 'PATCH', `/tasks/${tid}`, { autoStart: true });
    expect(bobArm.status).toBe(409);
    expect(bobArm.body.details).toEqual({ role: 'implementer', classes: ['CHOICE_WITHDRAWN'] });
    for (const f of FORBIDDEN) expect(bobArm.text).not.toContain(f);

    // MCP: Task read (detailed) and the Task Brief.
    for (const who of [admin, bob]) expect((await mcpCall(who.bearer, 'relayhall_brief_compile', { session: true })).isError).toBe(false);
    const mcpBob = await mcpCall(bob.bearer, 'relayhall_task_get', { task: tid, response_format: 'detailed' });
    const mcpAdmin = await mcpCall(admin.bearer, 'relayhall_task_get', { task: tid, response_format: 'detailed' });
    expect(mcpAdmin.text).toContain('Old W model');
    expect(mcpBob.isError).toBe(false);
    expect(mcpBob.text).toContain('CHOICE_WITHDRAWN');
    expect(mcpBob.text).not.toContain('Old W model');
    expect(mcpBob.text).not.toContain('retiredInVersion');
    const briefBob = await mcpCall(bob.bearer, 'relayhall_brief_compile', { taskId: tid });
    const briefAdmin = await mcpCall(admin.bearer, 'relayhall_brief_compile', { taskId: tid });
    expect(briefAdmin.text).toContain('Needs adjustment');
    expect(briefAdmin.text).toContain('Old W model');
    expect(briefBob.text).toContain('Needs adjustment');
    expect(briefBob.text).not.toContain('Old W model');
    expect(briefBob.text).not.toContain('retiredInVersion');

    // CLI `get`.
    const cliBob = await cliRun(bob.token, ['get', tid]);
    const cliAdmin = await cliRun(admin.token, ['get', tid]);
    expect(cliAdmin.stdout).toContain('withdrawn: Old W model');
    expect(cliBob.stdout).toContain('Needs adjustment');
    expect(cliBob.stdout).toContain('CHOICE_WITHDRAWN');
    expect(cliBob.stdout).not.toContain('Old W model');
  });

  it('C3: a free unit input sentinel stays in the row: no timeline, audit, feed, refusal body or needs-adjustment block carries it', async () => {
    const SENTINEL = `SENTINEL-${crypto.randomBytes(8).toString('hex')}`;
    const w = await makeConnector(admin, 'w-c3', W_V1, CONNECTOR_SCOPES);
    const tid = await workerTask(admin, w, 'w-new');
    await pool.query(
      `UPDATE task_role_profiles SET unit_ref = 'flow:ol2', unit_inputs = $2::jsonb WHERE task_id = $1 AND role = 'implementer'`,
      [tid, JSON.stringify({ notes: SENTINEL })]);
    await pool.query('UPDATE tasks SET auto_start = TRUE WHERE id = $1', [tid]);
    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2); // v2 drops the `notes` input

    const read = await rest(admin.cookieHeader, 'GET', `/tasks/${tid}`);
    expect(read.body.task.needsAdjustment.implementer.items).toEqual([
      expect.objectContaining({ class: 'CHOICE_WITHDRAWN', address: 'unitInput:flow:ol2.notes', legacyLabel: 'Notes' }),
    ]);
    expect(JSON.stringify(read.body.task.needsAdjustment)).not.toContain(SENTINEL);
    const claim = await rest(w.bearer, 'POST', `/tasks/${tid}/claim`, {});
    expect(claim.status).toBe(409);
    expect(claim.text).not.toContain(SENTINEL);
    const arm = await rest(admin.cookieHeader, 'POST', `/tasks/${tid}/rearm`, {});
    expect(arm.text).not.toContain(SENTINEL);
    // The notice path (wake suppression) writes the timeline, audit and feed rows.
    const { executionDriftService } = require('../services/ExecutionDriftService');
    expect(await executionDriftService.suppressWakeIfNeedsAdjustment(pool, tid, 'implementer')).toBe(true);
    const tl = (await timelineRows(tid)).filter((r: any) => r.event_type === NEEDS);
    expect(tl).toHaveLength(1);
    const allTimeline = JSON.stringify(await timelineRows(tid));
    const audits = JSON.stringify((await pool.query(`SELECT action, metadata FROM audit_events WHERE resource_id = $1`, [tid])).rows);
    const feeds = JSON.stringify((await pool.query(`SELECT name, payload FROM feed_events WHERE object_id = $1`, [tid])).rows);
    expect(audits).toContain('task.execution_needs_adjustment.notice');
    expect(feeds).toContain('execution_needs_adjustment');
    for (const blob of [allTimeline, audits, feeds]) expect(blob).not.toContain(SENTINEL);
  });
});

/**
 * Card e8abb985 OL-2c (design v0.2 §2.3, §4.2 C2, §4.4): the reads the board
 * badge, the defaults panel and the Blueprint builder render.
 *   - List and board items carry ONLY the Task-level flag (C2: "the list flag
 *     says only that drift exists"), for every reader, on REST, MCP and CLI.
 *   - The Project/Phase defaults read answers a per-reader drift block.
 *   - A Blueprint draft read (and save) judges its role entries against the
 *     Connector's current version; a Connector the caller cannot read is not
 *     judged at all, and no held value is returned (C3).
 */
describe('OL-2c live: the list flag, the defaults drift block and Blueprint draft judgement', () => {
  let admin: Caller;
  beforeAll(async () => {
    admin = await makeHuman('admin', 'admin2c', [
      'tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:write',
      'services:admin', 'services:invoke', 'blueprints:read', 'blueprints:write',
    ]);
  });

  // Descriptor detail a list item must never carry, for any reader (the Task's own
  // stored model is a Task field, not drift detail, so it is not listed here).
  const LIST_FORBIDDEN = ['Old W model', 'needsAdjustment', 'CHOICE_WITHDRAWN', 'blocksAutoRun', 'legacyLabel', 'retiredInVersion', 'retiredAt', 'model=w-old'];

  it('C2: list and board items carry only executionNeedsAdjustment - REST, MCP and CLI, a Connector reader and a non-reader alike', async () => {
    const w = await makeConnector(admin, 'w-list', W_V1, CONNECTOR_SCOPES);
    const bob = await makeHuman('user', 'bob2c', ['tasks:read', 'tasks:write', 'projects:read']);
    const marker = `ol2c-list-${tag()}`;
    const drifted = await workerTask(admin, w, 'w-old', { title: `${marker} drifted` });
    const clean = await workerTask(admin, w, 'w-new', { title: `${marker} clean` });
    for (const tid of [drifted, clean]) await grant([bob.id, bob.callerPrincipalId], 'task', tid, ['read'], admin.id);
    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);
    // The point read agrees (the oracle the list flag must equal).
    expect((await rest(admin.cookieHeader, 'GET', `/tasks/${drifted}`)).body.task.executionNeedsAdjustment).toBe(true);
    expect((await rest(admin.cookieHeader, 'GET', `/tasks/${clean}`)).body.task.executionNeedsAdjustment).toBe(false);
    expect((await rest(bob.bearer, 'GET', `/services/${w.serviceId}/descriptor`)).status).not.toBe(200);

    for (const who of [admin, bob]) {
      const list = await rest(who.bearer, 'GET', `/tasks?q=${encodeURIComponent(marker)}`);
      expect(list.status).toBe(200);
      const items = (list.body.tasks as any[]).filter((t) => t.id === drifted || t.id === clean);
      expect(items).toHaveLength(2);
      expect(items.find((t) => t.id === drifted).executionNeedsAdjustment).toBe(true);
      expect(items.find((t) => t.id === clean).executionNeedsAdjustment).toBe(false);
      for (const item of items) for (const f of LIST_FORBIDDEN) expect(JSON.stringify(item)).not.toContain(f);

      const board = await rest(who.bearer, 'GET', `/tasks/board?q=${encodeURIComponent(marker)}`);
      expect(board.status).toBe(200);
      const boardItems = Object.values(board.body.columns as Record<string, { items: any[] }>).flatMap((c) => c.items)
        .filter((t) => t.id === drifted || t.id === clean);
      expect(boardItems).toHaveLength(2);
      expect(boardItems.find((t) => t.id === drifted).executionNeedsAdjustment).toBe(true);
      expect(boardItems.find((t) => t.id === clean).executionNeedsAdjustment).toBe(false);
      for (const item of boardItems) for (const f of LIST_FORBIDDEN) expect(JSON.stringify(item)).not.toContain(f);
    }

    // MCP relayhall_task_list: the detailed answer is the REST envelope; the concise line says only "needs adjustment".
    for (const who of [admin, bob]) expect((await mcpCall(who.bearer, 'relayhall_brief_compile', { session: true })).isError).toBe(false);
    for (const who of [admin, bob]) {
      const detailed = await mcpCall(who.bearer, 'relayhall_task_list', { q: marker, response_format: 'detailed' });
      expect(detailed.isError).toBe(false);
      expect(detailed.text).toContain('"executionNeedsAdjustment":true');
      for (const f of LIST_FORBIDDEN) expect(detailed.text).not.toContain(f);
      const concise = await mcpCall(who.bearer, 'relayhall_task_list', { q: marker });
      const lines = concise.text.split('\n');
      expect(lines.find((l) => l.includes(drifted.slice(0, 8)) || l.includes(`${marker} drifted`))).toContain('[needs adjustment: automatic runs held]');
      expect(lines.find((l) => l.includes(`${marker} clean`)) ?? '').not.toContain('needs adjustment');
      for (const f of LIST_FORBIDDEN) expect(concise.text).not.toContain(f);
    }

    // CLI `list`.
    for (const who of [admin, bob]) {
      const out = await cliRun(who.token, ['list', '--query', marker]);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('Needs adjustment: automatic runs are held');
      expect(out.stdout.split('Needs adjustment').length - 1).toBe(1);
      for (const f of LIST_FORBIDDEN) expect(out.stdout).not.toContain(f);
    }
  });

  it('defaults: a drifted default Verifier profile reads a per-reader drift block (REST and CLI), pinned and unpinned (C1)', async () => {
    const v = await makeConnector(admin, 'v-def', S_V1, CONNECTOR_SCOPES);
    const bob = await makeHuman('user', 'bobdef', ['tasks:read', 'projects:read', 'phases:read']);
    const pid = String((await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id::text AS id`,
      [`ol2c defaults ${tag()}`, admin.id])).rows[0].id);
    const phId = String((await pool.query(
      'INSERT INTO phases (project_id, name, restricted_access) VALUES ($1, $2, FALSE) RETURNING id::text AS id',
      [pid, `ol2c phase ${tag()}`])).rows[0].id);
    await grant([bob.id, bob.callerPrincipalId], 'project', pid, ['read'], admin.id);
    await grant([bob.id, bob.callerPrincipalId], 'phase', phId, ['read'], admin.id);
    await pool.query('UPDATE projects SET default_verifier_principal_id = $2 WHERE id = $1', [pid, v.principalId]);
    // Project default: pinned to v1. Phase default: no Connector of its own (judged via the catalog, C1).
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, model)
       VALUES ('project', $1, 'verifier', $2, 1, 's-old'), ('phase', $3, 'verifier', NULL, NULL, 's-old')`,
      [pid, v.serviceId, phId]);

    const before = await rest(admin.cookieHeader, 'GET', `/projects/${pid}/default-role-profiles`);
    expect(before.status).toBe(200);
    expect(before.body.needsAdjustment).toEqual({});
    expect(await publish(v.serviceId, S_V2, admin.id)).toBe(2);

    for (const [scope, id, pinned] of [['projects', pid, 1], ['phases', phId, null]] as const) {
      const adminRead = await rest(admin.cookieHeader, 'GET', `/${scope}/${id}/default-role-profiles`);
      expect(adminRead.status).toBe(200);
      expect(adminRead.body.needsAdjustment.verifier).toEqual(expect.objectContaining({
        blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'], serviceId: v.serviceId, currentVersion: 2, pinnedVersion: pinned,
      }));
      expect(adminRead.body.needsAdjustment.verifier.items).toEqual([
        expect.objectContaining({ class: 'CHOICE_WITHDRAWN', address: 'model=s-old', legacyLabel: 'Old S model', retiredInVersion: 2, effective: 'withdrawn: Old S model' }),
      ]);
      expect(adminRead.body.needsAdjustment.shepherd).toBeUndefined();

      const bobRead = await rest(bob.bearer, 'GET', `/${scope}/${id}/default-role-profiles`);
      expect([bobRead.status, bobRead.status === 200 ? '' : bobRead.text]).toEqual([200, '']);
      expect(bobRead.body.needsAdjustment).toEqual({ verifier: { blocksAutoRun: true, classes: ['CHOICE_WITHDRAWN'] } });
      for (const f of ['Old S model', 'legacyLabel', 'retiredInVersion', 'retiredAt', 'items', 'currentVersion']) {
        expect(JSON.stringify(bobRead.body.needsAdjustment)).not.toContain(f);
      }
    }

    const cliAdmin = await cliRun(admin.token, ['project', 'default-role-profiles', pid]);
    expect(cliAdmin.code).toBe(0);
    expect(cliAdmin.stdout).toContain('Needs adjustment');
    expect(cliAdmin.stdout).toContain('withdrawn: Old S model');
    const cliBob = await cliRun(bob.token, ['phase', 'default-role-profiles', phId]);
    expect(cliBob.code).toBe(0);
    expect(cliBob.stdout).toContain('CHOICE_WITHDRAWN');
    expect(cliBob.stdout).not.toContain('Old S model');
  });

  it('Blueprint drafts: role entries not in the Connector\'s current version are judged by field; {{…}} is checked at setup; an unreadable Connector is not judged; no held value', async () => {
    const v = await makeConnector(admin, 'v-bp', S_V1, CONNECTOR_SCOPES);
    const SENTINEL = `SENTINEL-${crypto.randomBytes(6).toString('hex')}`;
    const doc = {
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key: `ol2c-bp-${tag()}`, name: 'OL-2c draft', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [{ key: 'conn', label: 'Connector', promptText: 'Connector?', type: 'service-ref', required: true }],
      references: [{ kind: 'service', name: v.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'new-project', project: { name: `OL-2c ${tag()}` } },
      phases: [],
      tasks: [
        { key: 't1', title: 'Drifted', notes: SENTINEL, roleProfiles: { verifier: { service: v.slug, model: 's-old' } } },
        { key: 't2', title: 'Substituted', roleProfiles: { shepherd: { service: '{{conn}}', model: 's-old' } } },
        { key: 't3', title: 'Clean', roleProfiles: { verifier: { service: v.slug, model: 's-new' } } },
      ],
      humanGates: [],
      reports: [],
      dependencies: [],
    };
    const created = await rest(admin.cookieHeader, 'POST', '/blueprints', doc);
    expect(created.status).toBe(201);
    const bpId = String(created.body.blueprint.id);
    // Before the withdrawal: only the substituted entry is marked, as checked at setup.
    expect(created.body.blueprint.needsAdjustment).toEqual([
      { taskKey: 't2', role: 'shepherd', field: 'roleProfiles.shepherd.service', checkedAtSetup: true, classes: [], blocksAutoRun: false },
    ]);
    expect(await publish(v.serviceId, S_V2, admin.id)).toBe(2);

    const read = await rest(admin.cookieHeader, 'GET', `/blueprints/${bpId}?version=1`);
    expect(read.status).toBe(200);
    const marks = read.body.blueprint.needsAdjustment as any[];
    expect(marks).toHaveLength(2);
    expect(marks.find((m) => m.taskKey === 't1')).toEqual({
      taskKey: 't1', role: 'verifier', field: 'roleProfiles.verifier.service', checkedAtSetup: false,
      classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true, serviceId: v.serviceId, connectorName: 'OL-2 v-bp', currentVersion: 2,
      items: [{ class: 'CHOICE_WITHDRAWN', address: 'model=s-old', legacyLabel: 'Old S model', retiredInVersion: 2, retiredAt: expect.any(String), field: 'roleProfiles.verifier.model' }],
    });
    expect(marks.find((m) => m.taskKey === 't2')).toEqual(expect.objectContaining({ checkedAtSetup: true }));
    expect(marks.find((m) => m.taskKey === 't3')).toBeUndefined();
    const markText = JSON.stringify(marks);
    for (const f of ['heldValue', SENTINEL]) expect(markText).not.toContain(f);

    // A save answers the same judgement for what it saved.
    const saved = await rest(admin.cookieHeader, 'PATCH', `/blueprints/${bpId}/versions/1`, doc);
    expect(saved.status).toBe(200);
    expect((saved.body.blueprint.needsAdjustment as any[]).map((m) => m.taskKey).sort()).toEqual(['t1', 't2']);

    // MCP relayhall_blueprint_get (detailed) carries the same marks.
    expect((await mcpCall(admin.bearer, 'relayhall_brief_compile', { session: true })).isError).toBe(false);
    const mcpRead = await mcpCall(admin.bearer, 'relayhall_blueprint_get', { blueprintId: bpId, version: 1, response_format: 'detailed' });
    expect(mcpRead.text).toContain('Old S model');
    expect(mcpRead.text).toContain('roleProfiles.verifier.model');

    // C2: the same Account through a credential without services:read is answered as if the
    // Connector were not there - no mark, no class, no name (only the {{…}} entry remains).
    const { fullKey } = await principalService.issueCredential(
      { principalId: admin.callerPrincipalId, label: `bp-only-${tag()}`, scopes: ['blueprints:read', 'blueprints:write'], createdByPrincipalId: admin.id },
      { principalId: admin.id, handle: admin.handle, authMethod: 'session' },
    );
    const narrow = await rest({ Authorization: `Bearer ${fullKey}` }, 'GET', `/blueprints/${bpId}?version=1`);
    expect(narrow.status).toBe(200);
    expect(narrow.body.blueprint.needsAdjustment).toEqual([
      { taskKey: 't2', role: 'shepherd', field: 'roleProfiles.shepherd.service', checkedAtSetup: true, classes: [], blocksAutoRun: false },
    ]);
    for (const f of ['Old S model', 'CHOICE_WITHDRAWN', v.serviceId, 'OL-2 v-bp']) expect(JSON.stringify(narrow.body.blueprint.needsAdjustment)).not.toContain(f);
  });
});
