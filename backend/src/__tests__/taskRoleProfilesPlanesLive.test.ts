/**
 * Card 2686b928 (E1190 S2, TRM v1.4 section 6 / E537): per-Task role profiles
 * over REST (POST /tasks, PATCH /tasks/:id), MCP (relayhall_task_create /
 * relayhall_task_update over the real HTTP /mcp ingress) and the real
 * `cli/relayhall` (--role-profile on create and update), against a real
 * PostgreSQL 16 and the production routers.
 *
 * What it proves, on EVERY one of the three planes:
 *   P1 the same input stores the same task_role_profiles rows, the same
 *      execution assignment and the same access links, and reads back the same
 *      (GET /tasks/:id, detailed relayhall_task_get, `relayhall get`);
 *   B1 an implementer profile is an execution ASSIGNMENT only through the
 *      checked executionProfile path: a serviceId creates the same access links
 *      executionProfile creates; a dead chain is refused ASSIGNEE_CHAIN_DEAD
 *      exactly as executionProfile is, with nothing written; an implementer
 *      profile WITHOUT serviceId (effort only) keeps the Connector, descriptor,
 *      execution profile and every access link;
 *   B2 a credential without services:invoke is refused PROFILE_INVOKE_REQUIRED
 *      for any role's Connector, with nothing written;
 *   B3 a tasks:shepherd-only credential may raise the implementer's
 *      model/effort only; the Verifier's profile and any Connector field are
 *      refused, with nothing written;
 *   R  six field refusals carry the same code on every plane, nothing written.
 *   U  (card db740cd6, TRM v1.4 section 3.1) a Shepherd or Verifier unit, on a
 *      Task (REST, MCP, CLI) and on a Project/Phase default (REST, CLI; the
 *      defaults are absent from MCP by design, Q3 B), takes the implementer's
 *      own checks: a Connector whose unit dispatch is disabled is refused
 *      CONNECTOR_TOOL_DISABLED; a unit the PINNED descriptor version does not
 *      declare (no units at all, or declared only by a newer version) is
 *      refused INVALID_UNIT_REF; an enabled Connector's declared unit is
 *      stored. Nothing is written by a refusal.
 *
 * DESTRUCTIVE: writes principals, credentials, services, personalities,
 * projects, tasks and grants. It refuses any non-local or non-disposable
 * database and FAILS - never skips - without one.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the role-profile plane parity proof');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(database)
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
  JWT_SECRET: process.env.JWT_SECRET || 'role-profiles-planes-live-jwt-secret-0123456789',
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
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(240_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `rpp-${crypto.randomUUID()}`;

const SCOPES = [
  'projects:read', 'projects:write', 'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'services:read', 'services:invoke', 'principals:read', 'personalities:read',
];

interface Caller { id: string; label: string; bearer: Record<string, string>; token: string }
interface Answer { status: number; body: any }
type Plane = 'rest' | 'mcp' | 'cli';
const PLANES: Plane[] = ['rest', 'mcp', 'cli'];

let server: http.Server;
let origin: string;
let ownerId: string;
let ownerCookie: Record<string, string>;
let caller: Caller;          // the owner's Connector credential, full scopes
let noInvoke: Caller;        // the owner's second Connector credential, without services:invoke
let projectId: string;
let serviceA: string;        // live chain, invoke granted
let serviceAPrincipal: string;
let serviceB: string;        // live, no invoke grant to the caller
let serviceDead: string;     // its Connector principal is disabled: the chain is dead
let serviceOff: string;      // live chain, invoke granted, unit dispatch disabled (no connector_tool_settings row)
let serviceNoUnits: string;  // live chain, enabled, its only descriptor declares no units
let serviceDrift: string;    // live chain, enabled, v1 declares no units, current v2 declares 'build'
let personalityId: string;

async function rest(who: Caller | 'cookie', method: string, routePath: string, body?: unknown): Promise<Answer> {
  const auth = who === 'cookie' ? ownerCookie : who.bearer;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...auth };
  if (method !== 'GET') headers['Idempotency-Key'] = key();
  const res = await fetch(`${origin}${routePath}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.bearer },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await res.text());
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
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

/** The same role-profile input, once as the REST/MCP object and once as CLI flags. */
interface Input { profiles: Record<string, Record<string, unknown>>; flags: string[] }

function input(profiles: Record<string, Record<string, unknown>>): Input {
  const alias: Record<string, string> = { serviceId: 'service', descriptorVersion: 'descriptor-version', unitRef: 'unit', personalityId: 'personality' };
  const flags: string[] = [];
  for (const [role, profile] of Object.entries(profiles)) {
    const pieces = Object.entries(profile).map(([k, v]) => (
      typeof v === 'number' || v === null ? `${alias[k] ?? k}:=${JSON.stringify(v)}` : `${alias[k] ?? k}=${String(v)}`
    ));
    flags.push('--role-profile', `${role}:${pieces.join(',')}`);
  }
  return { profiles, flags };
}

/** Create a Task with this input on one plane; the id, or the refusal text. */
async function createOn(plane: Plane, who: Caller, title: string, given: Input): Promise<{ id: string | null; refusal: string }> {
  if (plane === 'rest') {
    const a = await rest(who, 'POST', '/tasks', { title, project: projectId, roleProfiles: given.profiles });
    return a.status === 201 ? { id: String(a.body.task.id), refusal: '' } : { id: null, refusal: `${a.status} ${a.body?.code}` };
  }
  if (plane === 'mcp') {
    const a = await mcp(who, 'relayhall_task_create', { idempotencyKey: key(), title, project: projectId, roleProfiles: given.profiles });
    if (a.isError) return { id: null, refusal: a.text };
    const m = /full id: ([0-9a-f-]{36})/.exec(a.text);
    return { id: m ? m[1] : null, refusal: m ? '' : a.text };
  }
  const a = await cli(who, ['create', title, '--project', projectId, '--no-subtasks', ...given.flags]);
  if (a.code !== 0) return { id: null, refusal: a.stderr };
  const m = /ID: ([0-9a-f-]{36})/.exec(a.stdout);
  return { id: m ? m[1] : null, refusal: m ? '' : a.stdout };
}

/** '' on success, else the refusal text (REST: "<status> <code>"). */
async function updateOn(plane: Plane, who: Caller, taskId: string, given: Input, acknowledgeShepherd = false): Promise<string> {
  const ack = acknowledgeShepherd ? { acknowledgeShepherd: true } : {};
  if (plane === 'rest') {
    const a = await rest(who, 'PATCH', `/tasks/${taskId}`, { roleProfiles: given.profiles, ...ack });
    return a.status === 200 ? '' : `${a.status} ${a.body?.code}`;
  }
  if (plane === 'mcp') {
    const a = await mcp(who, 'relayhall_task_update', { task: taskId, roleProfiles: given.profiles, ...ack });
    return a.isError ? a.text : '';
  }
  const a = await cli(who, ['update', taskId, ...given.flags, ...(acknowledgeShepherd ? ['--acknowledge-shepherd'] : [])]);
  return a.code === 0 ? '' : a.stderr;
}

/** The stored rows, without the per-write identity columns. */
async function storedProfiles(taskId: string): Promise<any[]> {
  const rows = await pool.query(
    `SELECT role, service_id, descriptor_version, unit_ref, options, parameters, model, effort, personality_id
       FROM task_role_profiles WHERE task_id = $1 ORDER BY role`, [taskId]);
  return rows.rows;
}

/** The Task's execution assignment and the access links it holds. */
async function assignment(taskId: string): Promise<{ execution_service_id: string | null; execution_descriptor_version: number | null; has_profile: boolean; links: number }> {
  const row = await pool.query(
    `SELECT execution_service_id, execution_descriptor_version, execution_profile IS NOT NULL AS has_profile,
            (SELECT COUNT(*)::int FROM access_vehicle_links l WHERE l.task_id = t.id) AS links
       FROM tasks t WHERE id = $1`, [taskId]);
  return row.rows[0];
}

/** Everything a refused write must leave untouched. */
async function snapshot(taskId: string): Promise<unknown> {
  const task = await pool.query('SELECT model, thinking_budget, personality_id FROM tasks WHERE id = $1', [taskId]);
  return { profiles: await storedProfiles(taskId), assignment: await assignment(taskId), task: task.rows[0] };
}

/** GET /tasks/:id roleProfiles without the per-write identity fields. */
async function readBack(taskId: string): Promise<unknown> {
  const a = await rest(caller, 'GET', `/tasks/${taskId}`);
  expect(a.status).toBe(200);
  const out: Record<string, unknown> = {};
  for (const [role, p] of Object.entries((a.body.task.roleProfiles ?? {}) as Record<string, any>)) {
    const { taskId: _t, setByPrincipalId: _s, revision: _r, updatedAt: _u, ...kept } = p;
    out[role] = kept;
  }
  return out;
}

async function taskCountTitled(title: string): Promise<number> {
  return Number((await pool.query('SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1', [title])).rows[0].n);
}

/** A Task assigned to serviceA through executionProfile itself (the anchor path). */
async function assignedTask(label: string): Promise<string> {
  const a = await rest(caller, 'POST', '/tasks', {
    title: `${label} ${tag()}`, project: projectId,
    executionProfile: { serviceId: serviceA, descriptorVersion: 1, options: {} },
  });
  expect(a.status).toBe(201);
  const id = String(a.body.task.id);
  const anchor = await assignment(id);
  expect(anchor).toMatchObject({ execution_service_id: serviceA, execution_descriptor_version: 1, has_profile: true });
  expect(anchor.links).toBeGreaterThan(0);
  return id;
}

async function makeCredential(principalId: string, scopes: string[], label: string): Promise<Caller> {
  const cred = await principalService.issueCredential(
    { principalId, scopes, transport: 'any' },
    { principalId: ownerId, handle: label, authMethod: 'system' });
  const who: Caller = { id: principalId, label, bearer: { Authorization: `Bearer ${cred.fullKey}` }, token: cred.fullKey };
  const boot = await mcp(who, 'relayhall_brief_compile', { session: true });
  if (boot.isError) throw new Error(`MCP bootstrap failed for ${label}: ${boot.text}`);
  return who;
}

async function makeServicePrincipal(parentId: string, handle: string, status = 'active'): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, $3, 'user', $2, 'role-profile parity', $4::jsonb) RETURNING id`,
    [handle, parentId, status, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
}

async function makeConnectorService(
  label: string, principalId: string,
  versions: Array<Array<{ unitRef: string; roles?: string[] }>> = [[
    { unitRef: 'build', roles: ['implementer', 'shepherd', 'verifier'] },
    { unitRef: 'review', roles: ['implementer', 'shepherd', 'verifier'] },
  ]],
): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, $4)`, [id, `rpp-${label}-${tag()}`, principalId, versions.length]);
  for (const [index, units] of versions.entries()) {
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, $2, $3::jsonb, $4)`,
      [id, index + 1, JSON.stringify({ options: [], units }), String(index + 1).repeat(64)]);
  }
  return id;
}

/** F9 unit dispatch on, owned by the fixture person (so it is shared with their credentials). */
async function enableUnitDispatch(serviceId: string): Promise<void> {
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, $2, $2)`, [serviceId, ownerId]);
}

async function grantRows(granteeId: string, resourceType: string, resourceId: string, verbs: string[]): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [granteeId, resourceType, resourceId, verb, ownerId]);
  }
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

  // One person (not an administrator) and two Connector credentials under them.
  const handle = `rpp-owner-${tag()}`;
  ownerId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [handle])).rows[0].id);
  ownerCookie = { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ownerId })).token}` };
  const connectorId = await makeServicePrincipal(ownerId, `${handle}-conn`);
  caller = await makeCredential(connectorId, SCOPES, 'full');
  const narrowId = await makeServicePrincipal(ownerId, `${handle}-narrow`);
  noInvoke = await makeCredential(narrowId, SCOPES.filter((s) => s !== 'services:invoke'), 'no-invoke');

  const project = await rest('cookie', 'POST', '/projects', { name: `Role profile planes ${tag()}` });
  expect(project.status).toBe(201);
  projectId = String(project.body.project.id);

  // Service A: its Connector principal is the owner's own, so its chain is live
  // and the owner's authority reaches the project's Tasks.
  serviceAPrincipal = await makeServicePrincipal(ownerId, `${handle}-svc-a`);
  serviceA = await makeConnectorService('a', serviceAPrincipal);
  // A delegated chain is live only while it holds a live credential.
  await principalService.issueCredential(
    { principalId: serviceAPrincipal, scopes: ['tasks:read', 'tasks:write'], transport: 'any' },
    { principalId: ownerId, handle: 'svc-a', authMethod: 'system' });
  // Service B: under another person; nobody here holds invoke on it.
  const holder = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [`${handle}-holder`])).rows[0].id);
  serviceB = await makeConnectorService('b', await makeServicePrincipal(holder, `${handle}-svc-b`));
  // Card db740cd6: a Verifier/Shepherd unitRef now takes the implementer's
  // runnability check (assertConnectorRunnable), so P1's verifier unit on
  // serviceA needs serviceA's unit dispatch ENABLED. Before the fix the lax
  // role path never asked; this fixture line is the repair, by name (P1).
  await enableUnitDispatch(serviceA);
  // Dead chain: the Connector principal is disabled.
  serviceDead = await makeConnectorService('dead', await makeServicePrincipal(ownerId, `${handle}-svc-dead`, 'disabled'));
  // U: three live chains under the owner, each failing exactly one unit check.
  serviceOff = await makeConnectorService('off', await makeServicePrincipal(ownerId, `${handle}-svc-off`));
  serviceNoUnits = await makeConnectorService('nounits', await makeServicePrincipal(ownerId, `${handle}-svc-nounits`), [[]]);
  await enableUnitDispatch(serviceNoUnits);
  serviceDrift = await makeConnectorService('drift', await makeServicePrincipal(ownerId, `${handle}-svc-drift`), [[], [{ unitRef: 'build', roles: ['implementer', 'shepherd', 'verifier'] }]]);
  await enableUnitDispatch(serviceDrift);
  for (const svc of [serviceA, serviceDead, serviceOff, serviceNoUnits, serviceDrift]) {
    for (const who of [ownerId, connectorId, narrowId]) await grantRows(who, 'service', svc, ['read', 'invoke']);
  }
  personalityId = String((await pool.query(
    `INSERT INTO personalities (slug, name, description, content) VALUES ($1, $1, 'role profile parity', 'fixture') RETURNING id`,
    [`rpp-persona-${tag()}`])).rows[0].id);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('P1: the same input is the same contract on REST, MCP and CLI (E537)', () => {
  test('same rows, assignment, access links and read-back on every plane, create then update', async () => {
    const created = input({
      implementer: { serviceId: serviceA, descriptorVersion: 1, model: 'model-impl', effort: 'high', personalityId },
      shepherd: { model: 'model-shep', effort: 'low' },
      verifier: { serviceId: serviceA, unitRef: 'review', model: 'model-ver', effort: 'max', personalityId },
    });
    const ids: Record<Plane, string> = { rest: '', mcp: '', cli: '' };
    // E1190 S3 (card be301477): a verifier profile naming serviceA is valid
    // only beside serviceA's Connector as the Task's Verifier, so these Tasks
    // inherit it as the Project default Verifier (fixture; reset below).
    await pool.query('UPDATE projects SET default_verifier_principal_id = $2 WHERE id = $1', [projectId, serviceAPrincipal]);
    for (const plane of PLANES) {
      const result = await createOn(plane, caller, `Parity ${plane} ${tag()}`, created);
      expect({ plane, refusal: result.refusal }).toEqual({ plane, refusal: '' });
      ids[plane] = result.id!;
    }

    // The implementer Connector arrived through the assignment path: the
    // Task carries it AND the access links executionProfile writes.
    const anchor = await assignedTask('Anchor executionProfile');
    const anchorLinks = (await assignment(anchor)).links;
    const restAssignment = await assignment(ids.rest);
    expect(restAssignment).toEqual({ execution_service_id: serviceA, execution_descriptor_version: 1, has_profile: true, links: anchorLinks });

    const restRows = await storedProfiles(ids.rest);
    expect(restRows.map((r) => r.role)).toEqual(['implementer', 'shepherd', 'verifier']);
    expect(restRows).toContainEqual(expect.objectContaining({
      role: 'verifier', service_id: serviceA, descriptor_version: 1, unit_ref: 'review', model: 'model-ver', effort: 'max', personality_id: personalityId,
    }));
    const restRead = await readBack(ids.rest);
    for (const plane of ['mcp', 'cli'] as Plane[]) {
      expect({ plane, rows: await storedProfiles(ids[plane]) }).toEqual({ plane, rows: restRows });
      expect({ plane, assignment: await assignment(ids[plane]) }).toEqual({ plane, assignment: restAssignment });
      expect({ plane, read: await readBack(ids[plane]) }).toEqual({ plane, read: restRead });
    }

    // Update one role on each plane (X0 row 6: merge by named fields; absent fields stay, explicit null clears).
    const updated = input({ verifier: { model: 'model-ver-2', effort: 'medium' } });
    for (const plane of PLANES) {
      expect({ plane, refusal: await updateOn(plane, caller, ids[plane], updated) }).toEqual({ plane, refusal: '' });
    }
    const restMerged = await storedProfiles(ids.rest);
    expect(restMerged).toContainEqual(expect.objectContaining({
      role: 'verifier', service_id: serviceA, unit_ref: 'review', model: 'model-ver-2', effort: 'medium', personality_id: personalityId,
    }));
    expect(restMerged.filter((r) => r.role !== 'verifier')).toEqual(restRows.filter((r) => r.role !== 'verifier'));
    for (const plane of PLANES) {
      expect({ plane, rows: await storedProfiles(ids[plane]) }).toEqual({ plane, rows: restMerged });
      expect({ plane, assignment: await assignment(ids[plane]) }).toEqual({ plane, assignment: restAssignment });
    }
    const cleared = input({ verifier: { serviceId: null, personalityId: null } });
    for (const plane of PLANES) {
      expect({ plane, refusal: await updateOn(plane, caller, ids[plane], cleared) }).toEqual({ plane, refusal: '' });
    }
    const restAfter = await storedProfiles(ids.rest);
    expect(restAfter).toContainEqual(expect.objectContaining({
      role: 'verifier', service_id: null, unit_ref: null, model: 'model-ver-2', effort: 'medium', personality_id: null,
    }));
    for (const plane of PLANES) {
      expect({ plane, rows: await storedProfiles(ids[plane]) }).toEqual({ plane, rows: restAfter });
      expect({ plane, assignment: await assignment(ids[plane]) }).toEqual({ plane, assignment: restAssignment });
    }

    await pool.query('UPDATE projects SET default_verifier_principal_id = NULL WHERE id = $1', [projectId]);
    // MCP and the CLI read back what was stored.
    const mcpGet = await mcp(caller, 'relayhall_task_get', { task: ids.mcp, response_format: 'detailed' });
    expect(mcpGet.isError).toBe(false);
    expect(JSON.parse(mcpGet.text).task.roleProfiles).toEqual((await rest(caller, 'GET', `/tasks/${ids.mcp}`)).body.task.roleProfiles);
    const shown = await cli(caller, ['get', ids.cli]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain(`implementer: service ${serviceA} v1, model model-impl, effort high`);
    expect(shown.stdout).toContain('verifier: model model-ver-2, effort medium');
  });
});

describe('B1: the implementer profile assigns only through the checked executionProfile path', () => {
  test.each(PLANES)('%s: an effort-only implementer profile keeps the Connector, descriptor, execution profile and access links', async (plane) => {
    const taskId = await assignedTask(`Keep assignment ${plane}`);
    const before = await assignment(taskId);
    expect(await updateOn(plane, caller, taskId, input({ implementer: { effort: 'high' } }))).toBe('');
    expect(await assignment(taskId)).toEqual(before);
    const implementer = (await storedProfiles(taskId)).find((r) => r.role === 'implementer');
    expect(implementer).toMatchObject({ service_id: serviceA, descriptor_version: 1, effort: 'high' });
    expect((await pool.query('SELECT thinking_budget FROM tasks WHERE id = $1', [taskId])).rows[0].thinking_budget).toBe('high');
  });

  test('a dead Connector chain is refused ASSIGNEE_CHAIN_DEAD on every plane, as executionProfile is, and nothing is written', async () => {
    // The anchor: executionProfile itself refuses this Connector.
    const anchorTitle = `Dead anchor ${tag()}`;
    const anchor = await rest(caller, 'POST', '/tasks', { title: anchorTitle, project: projectId, executionProfile: { serviceId: serviceDead, descriptorVersion: 1, options: {} } });
    expect(`${anchor.status} ${anchor.body?.code}`).toBe('409 ASSIGNEE_CHAIN_DEAD');
    const given = input({ implementer: { serviceId: serviceDead, descriptorVersion: 1 } });
    for (const plane of PLANES) {
      const title = `Dead create ${plane} ${tag()}`;
      const result = await createOn(plane, caller, title, given);
      expect({ plane, id: result.id }).toEqual({ plane, id: null });
      expect(result.refusal).toContain('ASSIGNEE_CHAIN_DEAD');
      if (plane === 'rest') expect(result.refusal).toBe('409 ASSIGNEE_CHAIN_DEAD');
      expect(await taskCountTitled(title)).toBe(0);
    }
    const taskId = await assignedTask('Dead update');
    const before = await snapshot(taskId);
    for (const plane of PLANES) {
      const refusal = await updateOn(plane, caller, taskId, given);
      expect({ plane, refused: refusal.includes('ASSIGNEE_CHAIN_DEAD') }).toEqual({ plane, refused: true });
      expect(await snapshot(taskId)).toEqual(before);
    }
  });

  test('naming the implementer Connector in both roleProfiles and executionProfile is refused, nothing written', async () => {
    const title = `Both ${tag()}`;
    const a = await rest(caller, 'POST', '/tasks', {
      title, project: projectId,
      executionProfile: { serviceId: serviceA, descriptorVersion: 1, options: {} },
      roleProfiles: { implementer: { serviceId: serviceA } },
    });
    expect(`${a.status} ${a.body?.code}`).toBe('422 ROLE_PROFILE_ASSIGNMENT_CONFLICT');
    expect(await taskCountTitled(title)).toBe(0);
  });
});

describe('B2: a credential without services:invoke names no Connector for any role', () => {
  test.each(['implementer', 'shepherd', 'verifier'])('%s: refused PROFILE_INVOKE_REQUIRED on every plane, nothing written', async (role) => {
    const given = input({ [role]: { serviceId: serviceA, descriptorVersion: 1 } });
    for (const plane of PLANES) {
      const title = `No invoke ${role} ${plane} ${tag()}`;
      const result = await createOn(plane, noInvoke, title, given);
      expect({ plane, id: result.id }).toEqual({ plane, id: null });
      expect(result.refusal).toContain('PROFILE_INVOKE_REQUIRED');
      if (plane === 'rest') expect(result.refusal).toBe('403 PROFILE_INVOKE_REQUIRED');
      expect(await taskCountTitled(title)).toBe(0);
    }
    const taskId = await assignedTask(`No invoke update ${role}`);
    const before = await snapshot(taskId);
    for (const plane of PLANES) {
      const refusal = await updateOn(plane, noInvoke, taskId, given);
      expect({ plane, refused: refusal.includes('PROFILE_INVOKE_REQUIRED') }).toEqual({ plane, refused: true });
      expect(await snapshot(taskId)).toEqual(before);
    }
    // The same credential may still write a profile that names no Connector.
    expect(await updateOn('rest', noInvoke, taskId, input({ [role]: { model: 'plain-model' } }))).toBe('');
  });
});

describe('B3: a tasks:shepherd-only credential may raise the implementer model/effort only', () => {
  let taskId: string;
  let shepherd: Caller;

  beforeAll(async () => {
    taskId = await assignedTask('Shepherd target');
    // E1190 S4 integration (delta v2 section 3.4.1 row 4, B2): a shepherd-BOUND Agent (a Shepherd run) is refused
    // roleProfiles by the run act cap and raises effort through top-level `thinking` instead. B3's contract is about
    // a tasks:shepherd-only CREDENTIAL, so the fixture is the Task's Connector Shepherd holding exactly that.
    // Under an Account of its own with no authority on the Task, so no Account-side write stands in for it.
    const shepherdAccount = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
      [`rpp-shep-acct-${tag()}`])).rows[0].id);
    const connectorId = await makeServicePrincipal(shepherdAccount, `rpp-shep-conn-${tag()}`);
    expect((await rest('cookie', 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: connectorId })).status).toBe(200);
    // No object write: its authority on the Task is the Shepherd arm (read, shepherd) alone.
    shepherd = await makeCredential(connectorId, ['tasks:read', 'tasks:shepherd'], 'shepherd');
    // The fixture is a real Shepherd: a bounded Shepherd act is admitted.
    expect((await rest(shepherd, 'PATCH', `/tasks/${taskId}`, { thinking: 'low' })).status).toBe(200);
  });

  const REFUSED: Array<[string, Record<string, Record<string, unknown>>]> = [
    ['the Verifier profile', { verifier: { model: 'shep-model', effort: 'low' } }],
    ['its own Shepherd profile', { shepherd: { effort: 'max' } }],
    ['the implementer Connector', { implementer: { serviceId: serviceA, descriptorVersion: 1 } }],
    ['an implementer unit beside effort', { implementer: { effort: 'max', unitRef: 'build' } }],
    ['the implementer beside the Verifier', { implementer: { effort: 'max' }, verifier: { effort: 'low' } }],
  ];

  test.each(REFUSED)('%s is refused on every plane and nothing is written', async (_label, profiles) => {
    const before = await snapshot(taskId);
    for (const plane of PLANES) {
      const refusal = await updateOn(plane, shepherd, taskId, input(profiles));
      expect({ plane, refused: refusal !== '' }).toEqual({ plane, refused: true });
      if (plane === 'rest') expect(refusal.startsWith('403 ')).toBe(true);
      expect(await snapshot(taskId)).toEqual(before);
    }
  });

  test('raising the implementer model/effort is admitted over REST and the CLI and keeps the assignment', async () => {
    const before = await assignment(taskId);
    expect(await updateOn('rest', shepherd, taskId, input({ implementer: { effort: 'xhigh' } }))).toBe('');
    expect(await updateOn('cli', shepherd, taskId, input({ implementer: { model: 'shep-raised', effort: 'max' } }))).toBe('');
    expect(await assignment(taskId)).toEqual(before);
    expect((await storedProfiles(taskId)).find((r) => r.role === 'implementer'))
      .toMatchObject({ service_id: serviceA, model: 'shep-raised', effort: 'max' });
  });
});

describe('R: field refusals are the same on every plane and write nothing', () => {
  const REFUSALS: Array<[string, () => Input, number]> = [
    ['INVALID_EFFORT_VALUE', () => input({ verifier: { effort: 'extreme' } }), 422],
    ['UNKNOWN_FIELD', () => input({ shepherd: { colour: 'red' } }), 400],
    ['INVALID_UNIT_REF', () => input({ verifier: { unitRef: 'build' } }), 422],
    ['INVALID_UNIT_REF', () => input({ verifier: { serviceId: serviceA, unitRef: 'deploy' } }), 422],
    ['INVALID_PERSONALITY_ID', () => input({ shepherd: { personalityId: 'not-a-uuid' } }), 422],
    ['SERVICE_INVOKE_REQUIRED', () => input({ verifier: { serviceId: serviceB } }), 403],
  ];

  test.each(REFUSALS)('%s', async (code, make, status) => {
    const given = make();
    for (const plane of PLANES) {
      const title = `Refused ${code} ${plane} ${tag()}`;
      const result = await createOn(plane, caller, title, given);
      expect({ plane, id: result.id }).toEqual({ plane, id: null });
      expect(result.refusal).toContain(code);
      if (plane === 'rest') expect(result.refusal).toBe(`${status} ${code}`);
      expect(await taskCountTitled(title)).toBe(0);
    }
    const taskId = await assignedTask(`Refusal base ${code}`);
    const before = await snapshot(taskId);
    for (const plane of PLANES) {
      const refusal = await updateOn(plane, caller, taskId, given);
      expect({ plane, refused: refusal.includes(code) }).toEqual({ plane, refused: true });
      if (plane === 'rest') expect(refusal).toBe(`${status} ${code}`);
      expect(await snapshot(taskId)).toEqual(before);
    }
  });

  test('a key outside the three roles is refused UNKNOWN_FIELD over REST and MCP (the CLI refuses it before sending)', async () => {
    const taskId = await assignedTask('Unknown role');
    const before = await snapshot(taskId);
    expect(await updateOn('rest', caller, taskId, { profiles: { owner: { model: 'x' } }, flags: [] })).toBe('400 UNKNOWN_FIELD');
    expect(await updateOn('mcp', caller, taskId, { profiles: { owner: { model: 'x' } }, flags: [] })).toContain('UNKNOWN_FIELD');
    const viaCli = await cli(caller, ['update', taskId, '--role-profile', 'owner:model=x']);
    expect(viaCli.code).toBe(2);
    expect(await snapshot(taskId)).toEqual(before);
  });
});

describe('U (card db740cd6): a Shepherd or Verifier unit takes the implementer runnability and unit checks', () => {
  // TRM v1.4 section 3.1 (E1113): every role-profile writer runs "services:invoke
  // + unit-runnability check + descriptor_version pinning". The refused input
  // and the accepted control differ ONLY in the Connector named.
  const ROLES = ['shepherd', 'verifier'] as const;
  const REFUSED: Array<[string, string, number, () => Record<string, unknown>]> = [
    ['unit dispatch disabled', 'CONNECTOR_TOOL_DISABLED', 403, () => ({ serviceId: serviceOff, descriptorVersion: 1, unitRef: 'build' })],
    ['a descriptor with no units', 'INVALID_UNIT_REF', 422, () => ({ serviceId: serviceNoUnits, descriptorVersion: 1, unitRef: 'build' })],
    ['a unit only a newer descriptor declares (pinned v1)', 'INVALID_UNIT_REF', 422, () => ({ serviceId: serviceDrift, descriptorVersion: 1, unitRef: 'build' })],
  ];
  const CASES = ROLES.flatMap((role) => REFUSED.map(([label, code, status, make]) => [role, label, code, status, make] as const));

  let jwtToken: string;

  beforeAll(async () => {
    // serviceA's Connector is the Task's Verifier and Shepherd, so the
    // accepted control meets no profile/role mismatch; the refused inputs are
    // refused by the unit checks, which run before that match.
    await pool.query('UPDATE projects SET default_verifier_principal_id = $2, default_shepherd_principal_id = $2 WHERE id = $1', [projectId, serviceAPrincipal]);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const jwt = require('jsonwebtoken');
    const handle = String((await pool.query('SELECT handle FROM principals WHERE id = $1', [ownerId])).rows[0].handle);
    jwtToken = jwt.sign({ v: 2, sub: ownerId, handle, kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  });

  afterAll(async () => {
    await pool.query('UPDATE projects SET default_verifier_principal_id = NULL, default_shepherd_principal_id = NULL WHERE id = $1', [projectId]);
  });

  async function taskInheritingServiceA(label: string): Promise<string> {
    const a = await rest(caller, 'POST', '/tasks', { title: `${label} ${tag()}`, project: projectId });
    expect(a.status).toBe(201);
    const id = String(a.body.task.id);
    const row = (await pool.query('SELECT verifier_principal_id::text AS v, shepherd_principal_id::text AS s FROM tasks WHERE id = $1', [id])).rows[0];
    expect(row).toEqual({ v: serviceAPrincipal, s: serviceAPrincipal });
    return id;
  }

  test.each(CASES)('Task %s profile, %s: refused %s on REST, MCP and CLI, create and update, nothing written', async (role, _label, code, status, make) => {
    const given = input({ [role]: make() });
    for (const plane of PLANES) {
      const title = `Unit refused ${role} ${code} ${plane} ${tag()}`;
      const result = await createOn(plane, caller, title, given);
      expect({ plane, id: result.id }).toEqual({ plane, id: null });
      expect({ plane, refused: result.refusal.includes(code) }).toEqual({ plane, refused: true });
      if (plane === 'rest') expect(result.refusal).toBe(`${status} ${code}`);
      expect(await taskCountTitled(title)).toBe(0);
    }
    const taskId = await taskInheritingServiceA(`Unit refused base ${role}`);
    const before = await snapshot(taskId);
    for (const plane of PLANES) {
      const refusal = await updateOn(plane, caller, taskId, given, true);
      expect({ plane, refused: refusal.includes(code) }).toEqual({ plane, refused: true });
      if (plane === 'rest') expect(refusal).toBe(`${status} ${code}`);
      expect(await snapshot(taskId)).toEqual(before);
    }
  });

  test.each(ROLES)('Task %s profile, accepted control: an enabled Connector\'s declared unit is stored on REST, MCP and CLI, create and update', async (role) => {
    const given = input({ [role]: { serviceId: serviceA, descriptorVersion: 1, unitRef: 'build' } });
    for (const plane of PLANES) {
      const result = await createOn(plane, caller, `Unit accepted ${role} ${plane} ${tag()}`, given);
      expect({ plane, refusal: result.refusal }).toEqual({ plane, refusal: '' });
      expect((await storedProfiles(result.id!)).find((r) => r.role === role))
        .toMatchObject({ service_id: serviceA, descriptor_version: 1, unit_ref: 'build' });
      const taskId = await taskInheritingServiceA(`Unit accepted update ${role} ${plane}`);
      expect({ plane, refusal: await updateOn(plane, caller, taskId, given, true) }).toEqual({ plane, refusal: '' });
      expect((await storedProfiles(taskId)).find((r) => r.role === role))
        .toMatchObject({ service_id: serviceA, descriptor_version: 1, unit_ref: 'build' });
    }
  });

  async function scopeRevision(target: 'projects' | 'phases', id: string): Promise<string> {
    return String((await pool.query(`SELECT revision FROM ${target} WHERE id = $1`, [id])).rows[0].revision);
  }

  async function storedDefault(target: 'project' | 'phase', id: string, role: string): Promise<any> {
    return (await pool.query(
      `SELECT service_id, descriptor_version, unit_ref FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2 AND role = $3`,
      [target, id, role])).rows[0] ?? null;
  }

  /** PUT a default role profile on REST (login cookie) or the CLI (dashboard JWT); '' or the refusal. */
  async function putDefault(plane: 'rest' | 'cli', target: 'projects' | 'phases', id: string, role: string, profile: Record<string, unknown>): Promise<string> {
    const rev = await scopeRevision(target, id);
    if (plane === 'rest') {
      const res = await fetch(`${origin}/${target}/${id}/default-role-profiles/${role}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': rev, ...ownerCookie }, body: JSON.stringify(profile),
      });
      const body: any = JSON.parse(await res.text());
      return res.status === 200 ? '' : `${res.status} ${body?.code}`;
    }
    const flags: string[] = [];
    if (profile.serviceId) flags.push('--service', String(profile.serviceId));
    if (profile.descriptorVersion) flags.push('--descriptor-version', String(profile.descriptorVersion));
    if (profile.unitRef) flags.push('--unit', String(profile.unitRef));
    const noun = target === 'projects' ? 'project' : 'phase';
    const child = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const proc = spawn('python3', [CLI_PATH, '--api', origin, '--token', jwtToken, '--yes', noun, 'set-default-role-profile', id, role, ...flags, '--revision', rev], {
        env: { ...process.env, RELAYHALL_TOKEN: jwtToken, RELAYHALL_API_URL: origin }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      proc.stdout.on('data', (d) => { stdout += d; });
      proc.stderr.on('data', (d) => { stderr += d; });
      proc.once('error', reject);
      proc.once('close', (c) => resolve({ code: c ?? -1, stdout, stderr }));
    });
    return child.code === 0 ? '' : `${child.stderr}${child.stdout}`;
  }

  test.each(CASES)('Project/Phase default %s profile, %s: refused %s on REST and the CLI, nothing written', async (role, _label, code, status, make) => {
    const phase = await rest('cookie', 'POST', '/phases', { projectId, name: `Unit defaults ${tag()}` });
    expect(phase.status).toBe(201);
    const scopes: Array<['projects' | 'phases', 'project' | 'phase', string]> = [
      ['projects', 'project', projectId], ['phases', 'phase', String(phase.body.phase.id)],
    ];
    for (const [target, scopeType, id] of scopes) {
      const before = await storedDefault(scopeType, id, role);
      for (const plane of ['rest', 'cli'] as const) {
        const refusal = await putDefault(plane, target, id, role, make());
        expect({ target, plane, refused: refusal.includes(code) }).toEqual({ target, plane, refused: true });
        if (plane === 'rest') expect(refusal).toBe(`${status} ${code}`);
        expect(await storedDefault(scopeType, id, role)).toEqual(before);
      }
    }
  });

  test.each(ROLES)('Project/Phase default %s profile, accepted control: an enabled Connector\'s declared unit is stored on REST and the CLI', async (role) => {
    const phase = await rest('cookie', 'POST', '/phases', { projectId, name: `Unit defaults ok ${tag()}` });
    expect(phase.status).toBe(201);
    const scopes: Array<['projects' | 'phases', 'project' | 'phase', string]> = [
      ['projects', 'project', projectId], ['phases', 'phase', String(phase.body.phase.id)],
    ];
    for (const [target, scopeType, id] of scopes) {
      for (const plane of ['rest', 'cli'] as const) {
        await pool.query('DELETE FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2 AND role = $3', [scopeType, id, role]);
        const refusal = await putDefault(plane, target, id, role, { serviceId: serviceA, descriptorVersion: 1, unitRef: 'build' });
        expect({ target, plane, refusal }).toEqual({ target, plane, refusal: '' });
        expect(await storedDefault(scopeType, id, role)).toEqual({ service_id: serviceA, descriptor_version: 1, unit_ref: 'build' });
      }
    }
    // Leave the Project without defaults for the rest of the file.
    await pool.query("DELETE FROM scope_default_role_profiles WHERE scope_type = 'project' AND scope_id = $1", [projectId]);
  });

  test('CONNECTOR_TOOL_NOT_SHARED and TOOL_ACCESS_DENIED are enforced on roleProfiles and Project/Phase defaults', async () => {
    const outsider = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
      [`rpp-outsider-${tag()}`])).rows[0].id);
    const svcNotShared = await makeConnectorService('notshared', await makeServicePrincipal(outsider, `rpp-svc-ns-${tag()}`));
    await pool.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
       VALUES ($1, TRUE, 'restricted', $2, $2)`, [svcNotShared, outsider]);
    const svcSharedNoGrant = await makeConnectorService('nogrant', await makeServicePrincipal(outsider, `rpp-svc-ng-${tag()}`));
    await pool.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
       VALUES ($1, TRUE, 'everyone', $2, $2)`, [svcSharedNoGrant, outsider]);

    const phase = await rest('cookie', 'POST', '/phases', { projectId, name: `Share gate ${tag()}` });
    expect(phase.status).toBe(201);
    const phaseId = String(phase.body.phase.id);

    for (const [serviceId, expectedCode] of [[svcNotShared, 'CONNECTOR_TOOL_NOT_SHARED'], [svcSharedNoGrant, 'TOOL_ACCESS_DENIED']] as const) {
      const given = input({ shepherd: { serviceId, descriptorVersion: 1, unitRef: 'build' } });
      for (const plane of PLANES) {
        const createdRes = await createOn(plane, caller, `Role ${expectedCode} ${plane} ${tag()}`, given);
        expect(createdRes.id).toBeNull();
        expect(createdRes.refusal).toContain(expectedCode);
      }
      const taskId = await assignedTask(`Role patch ${expectedCode}`);
      for (const plane of PLANES) {
        const patchRefusal = await updateOn(plane, caller, taskId, given, true);
        expect(patchRefusal).toContain(expectedCode);
      }
      expect(await putDefault('rest', 'projects', projectId, 'shepherd', { serviceId, descriptorVersion: 1, unitRef: 'build' })).toBe(`403 ${expectedCode}`);
      expect(await putDefault('rest', 'phases', phaseId, 'shepherd', { serviceId, descriptorVersion: 1, unitRef: 'build' })).toBe(`403 ${expectedCode}`);
      expect(await putDefault('cli', 'projects', projectId, 'shepherd', { serviceId, descriptorVersion: 1, unitRef: 'build' })).toContain(expectedCode);
      expect(await putDefault('cli', 'phases', phaseId, 'shepherd', { serviceId, descriptorVersion: 1, unitRef: 'build' })).toContain(expectedCode);
    }
  });

  test('inherited default unit_ref is re-checked at Task creation and dropped with DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE warning when disabled', async () => {
    expect(await putDefault('rest', 'projects', projectId, 'shepherd', { serviceId: serviceA, descriptorVersion: 1, unitRef: 'build' })).toBe('');
    await pool.query('UPDATE connector_tool_settings SET is_enabled = FALSE WHERE service_id = $1', [serviceA]);
    try {
      const res = await rest(caller, 'POST', '/tasks', { title: `Inherited disabled unit ${tag()}`, project: projectId });
      expect(res.status).toBe(201);
      const taskId = String(res.body.task.id);
      const row = (await pool.query(
        `SELECT service_id::text, descriptor_version, unit_ref FROM task_role_profiles WHERE task_id = $1 AND role = 'shepherd'`,
        [taskId],
      )).rows[0];
      expect(row).toEqual({ service_id: serviceA, descriptor_version: 1, unit_ref: null });
      expect(res.body.warnings).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'DEFAULT_ROLE_PROFILE_UNIT_UNAVAILABLE',
          role: 'shepherd',
          unitRef: 'build',
          reasonCode: 'CONNECTOR_TOOL_DISABLED',
        }),
      ]));
    } finally {
      await pool.query('UPDATE connector_tool_settings SET is_enabled = TRUE WHERE service_id = $1', [serviceA]);
      await pool.query("DELETE FROM scope_default_role_profiles WHERE scope_type = 'project' AND scope_id = $1", [projectId]);
    }
  });
});

describe('X0 (v3.8 §18 row 6, row 19): merge by named fields, exact Task projection, recover & unassign sync', () => {
  test.each(PLANES)('merges named fields on %s without clobbering absent fields, clears explicit nulls, and projects named fields onto tasks', async (plane) => {
    const createRes = await createOn(plane, caller, `X0 merge ${plane} ${tag()}`, input({
      implementer: {
        serviceId: serviceA,
        descriptorVersion: 1,
        unitRef: 'build',
        model: 'init-impl-model',
        effort: 'high',
        personalityId,
      },
      shepherd: {
        serviceId: serviceA,
        descriptorVersion: 1,
        unitRef: 'build',
        model: 'init-shep-model',
        effort: 'medium',
        personalityId,
      },
    }));
    expect({ plane, refusal: createRes.refusal, id: createRes.id }).toEqual({
      plane,
      refusal: '',
      id: expect.any(String),
    });
    const taskId = createRes.id!;

    // 1. Update ONLY `model` on both roles -> serviceId, unitRef, effort, personalityId MUST stay intact!
    expect(await updateOn(plane, caller, taskId, input({
      implementer: { model: 'next-impl-model' },
      shepherd: { model: 'next-shep-model' },
    }))).toBe('');

    const afterModel = await storedProfiles(taskId);
    expect(afterModel.find((r) => r.role === 'implementer')).toMatchObject({
      service_id: serviceA,
      descriptor_version: 1,
      unit_ref: 'build',
      model: 'next-impl-model',
      effort: 'high',
      personality_id: personalityId,
    });
    expect(afterModel.find((r) => r.role === 'shepherd')).toMatchObject({
      service_id: serviceA,
      descriptor_version: 1,
      unit_ref: 'build',
      model: 'next-shep-model',
      effort: 'medium',
      personality_id: personalityId,
    });
    let taskRow = (await pool.query('SELECT model, thinking_budget, personality_id FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(taskRow).toEqual({
      model: 'next-impl-model',
      thinking_budget: 'high',
      personality_id: personalityId,
    });

    // 2. Explicit null on `effort` clears ONLY `effort` (`task_role_profiles.effort` AND `tasks.thinking_budget`),
    // keeping model, personalityId, serviceId, and unitRef!
    expect(await updateOn(plane, caller, taskId, input({
      implementer: { effort: null },
    }))).toBe('');
    taskRow = (await pool.query('SELECT model, thinking_budget, personality_id FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(taskRow).toEqual({
      model: 'next-impl-model',
      thinking_budget: null,
      personality_id: personalityId,
    });
    expect((await storedProfiles(taskId)).find((r) => r.role === 'implementer')).toMatchObject({
      service_id: serviceA,
      unit_ref: 'build',
      model: 'next-impl-model',
      effort: null,
      personality_id: personalityId,
    });

    // 3. Explicit null on `model` and `personalityId` clears both on task_role_profiles and tasks!
    expect(await updateOn(plane, caller, taskId, input({
      implementer: { model: null, personalityId: null },
    }))).toBe('');
    taskRow = (await pool.query('SELECT model, thinking_budget, personality_id FROM tasks WHERE id = $1', [taskId])).rows[0];
    expect(taskRow).toEqual({ model: null, thinking_budget: null, personality_id: null });

    // 4. Explicit null on `shepherd.serviceId` clears connector fields while preserving `model` and `effort`.
    expect(await updateOn(plane, caller, taskId, input({
      shepherd: { serviceId: null },
    }))).toBe('');
    expect((await storedProfiles(taskId)).find((r) => r.role === 'shepherd')).toMatchObject({
      service_id: null,
      descriptor_version: null,
      unit_ref: null,
      model: 'next-shep-model',
      effort: 'medium',
      personality_id: personalityId,
    });
  });

  test('recover (REST/MCP/CLI) and unassign (executionProfile:null, Warrant revoke, reopen with dead Warrant) sync the worker row', async () => {
    const svc2Principal = await makeServicePrincipal(ownerId, `rpp-svc-a2-${tag()}`);
    const serviceA2 = await makeConnectorService('a2', svc2Principal);
    await principalService.issueCredential(
      { principalId: svc2Principal, scopes: ['tasks:read', 'tasks:write'], transport: 'any' },
      { principalId: ownerId, handle: 'svc-a2', authMethod: 'system' },
    );
    await enableUnitDispatch(serviceA2);
    await grantRows(ownerId, 'service', serviceA2, ['read', 'invoke']);
    await grantRows(caller.id, 'service', serviceA2, ['read', 'invoke']);

    // A. recover on REST, MCP, and CLI syncs task_role_profiles(implementer) while keeping model/effort/personalityId
    for (const plane of PLANES) {
      const taskId = await assignedTask(`X0 recover ${plane}`);
      expect(await updateOn('rest', caller, taskId, input({
        implementer: { serviceId: serviceA, descriptorVersion: 1, unitRef: 'build', model: 'rec-model', effort: 'xhigh', personalityId },
      }))).toBe('');
      await pool.query(`UPDATE tasks SET status = 'in-progress', owner_principal_id = $2 WHERE id = $1`, [taskId, serviceAPrincipal]);

      const targetSvc = plane === 'mcp' ? serviceA2 : serviceA2;
      if (plane === 'rest') {
        const res = await rest('cookie', 'POST', `/tasks/${taskId}/recover`, {
          executionProfile: { serviceId: targetSvc, descriptorVersion: 1, options: {} },
          reason: 'X0 rest recovery',
        });
        expect(res.status).toBe(200);
      } else if (plane === 'mcp') {
        const res = await mcp(caller, 'relayhall_task_recover', {
          task: taskId,
          executionProfile: { serviceId: targetSvc, descriptorVersion: 1, options: {} },
          reason: 'X0 mcp recovery',
          acknowledgeShepherd: true,
        });
        expect(res.isError).toBe(false);
      } else {
        const res = await cli(caller, ['task-recover', taskId, '--service', targetSvc, '--reason', 'X0 cli recovery', '--acknowledge-shepherd']);
        expect(res.code).toBe(0);
      }

      const implRow = (await storedProfiles(taskId)).find((r) => r.role === 'implementer');
      expect(implRow).toMatchObject({
        service_id: targetSvc,
        descriptor_version: 1,
        unit_ref: null,
        model: 'rec-model',
        effort: 'xhigh',
        personality_id: personalityId,
      });

      // B. Explicit unassign (`executionProfile: null`) clears worker connector & unit_ref, preserving model/effort/personality
      const unassign = await rest('cookie', 'PATCH', `/tasks/${taskId}`, { executionProfile: null });
      expect(unassign.status).toBe(200);
      expect((await storedProfiles(taskId)).find((r) => r.role === 'implementer')).toMatchObject({
        service_id: null,
        descriptor_version: null,
        unit_ref: null,
        options: {},
        parameters: {},
        model: 'rec-model',
        effort: 'xhigh',
        personality_id: personalityId,
      });
    }

    // C. Warrant release auto-unassign (pointer branch) + Reopen with a dead Warrant both sync the worker row.
    const { warrantService } = require('../services/WarrantService');
    const { accessVehicleService } = require('../services/AccessVehicleService');
    const makeWarrant = async (taskId: string): Promise<string> => String((await warrantService.create({
      name: `X0 warrant ${tag()}`, holderPrincipalId: serviceAPrincipal,
      anchors: [{ anchorType: 'task', anchorId: taskId }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
      ceilingScopes: ['tasks:read', 'tasks:write'], expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: ownerId, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
    { principalId: ownerId, handle: 'x0-fixture', authMethod: 'system' })).id);
    const seedWorker = async (taskId: string, model: string, effort: string): Promise<void> => {
      expect(await updateOn('rest', caller, taskId, input({
        implementer: { serviceId: serviceA, descriptorVersion: 1, unitRef: 'build', model, effort },
      }))).toBe('');
    };

    const wTaskId = await assignedTask('X0 warrant release');
    await seedWorker(wTaskId, 'w-model', 'high');
    const warrantLive = await makeWarrant(wTaskId);
    await pool.query('UPDATE tasks SET execution_warrant_id = $2 WHERE id = $1', [wTaskId, warrantLive]);
    const relClient = await pool.connect();
    try {
      await relClient.query('BEGIN');
      const released = await accessVehicleService.releaseWarrant(
        relClient, warrantLive, { principalId: ownerId, handle: 'x0-fixture', authMethod: 'system' }, 'X0 warrant release sync test');
      await relClient.query('COMMIT');
      expect(released.unassignedTaskIds).toContain(wTaskId);
    } catch (e) {
      await relClient.query('ROLLBACK');
      throw e;
    } finally {
      relClient.release();
    }
    expect((await pool.query('SELECT execution_service_id, execution_warrant_id FROM tasks WHERE id = $1', [wTaskId])).rows[0]).toEqual({
      execution_service_id: null,
      execution_warrant_id: null,
    });
    expect((await storedProfiles(wTaskId)).find((r) => r.role === 'implementer')).toMatchObject({
      service_id: null, descriptor_version: null, unit_ref: null, model: 'w-model', effort: 'high',
    });

    // Reopen a terminal Task whose carried Warrant died: the assignment AND the worker row are cleared.
    const rTaskId = await assignedTask('X0 reopen dead warrant');
    await seedWorker(rTaskId, 'reopen-model', 'low');
    const warrantDead = await makeWarrant(rTaskId);
    await pool.query('UPDATE tasks SET execution_warrant_id = $2 WHERE id = $1', [rTaskId, warrantDead]);
    expect((await rest('cookie', 'PATCH', `/tasks/${rTaskId}`, { status: 'archived' })).status).toBe(200);
    await pool.query(`UPDATE warrants SET status = 'revoked', revoked_at = NOW() WHERE id = $1`, [warrantDead]);
    const reopened = await rest('cookie', 'PATCH', `/tasks/${rTaskId}`, { status: 'todo' });
    expect(reopened.status).toBe(200);
    expect((await pool.query('SELECT execution_service_id, execution_warrant_id FROM tasks WHERE id = $1', [rTaskId])).rows[0]).toEqual({
      execution_service_id: null,
      execution_warrant_id: null,
    });
    expect((await storedProfiles(rTaskId)).find((r) => r.role === 'implementer')).toMatchObject({
      service_id: null, descriptor_version: null, unit_ref: null, model: 'reopen-model', effort: 'low',
    });
  });
});
