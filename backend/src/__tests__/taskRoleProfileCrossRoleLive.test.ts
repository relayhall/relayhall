/**
 * Card 754c6f9f (E1190 S5; owner ruling E1212 item 4; Verifier V-19 policy
 * point): a role-bound Agent edits only its OWN role's execution profile, and
 * a shepherd Agent only the implementer's model and effort. People keep their
 * edit rights: the Project owner, the Task's account owner and an
 * administrator. Proven against a real PostgreSQL 16 and the production
 * routers, over REST (PATCH /tasks/:id), MCP (relayhall_task_update over the
 * real HTTP /mcp ingress) and the real `cli/relayhall` (--role-profile), with
 * real Agent principals bound to the Task in each role.
 *
 * Every refusal is checked for "nothing written": the role-profile rows, the
 * execution assignment and its access links and the Task's model/thinking
 * are read back unchanged. Each refusal through this guard leaves a denied
 * `task.role_profile.edit` audit row.
 *
 * DESTRUCTIVE: writes principals, credentials, services, projects, tasks and
 * grants. It refuses any non-local or non-disposable database and FAILS -
 * never skips - without one.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the cross-role profile proof');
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
  JWT_SECRET: process.env.JWT_SECRET || 'role-profile-cross-role-live-jwt-secret-0123456789',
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
const { warrantService } = require('../services/WarrantService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(240_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `rpx-${crypto.randomUUID()}`;

const SCOPES = [
  'projects:read', 'projects:write', 'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'services:read', 'services:invoke', 'principals:read', 'personalities:read',
];

interface Caller { id: string; label: string; bearer: Record<string, string>; token: string | null }
interface Answer { status: number; body: any }
type Plane = 'rest' | 'mcp' | 'cli';
const PLANES: Plane[] = ['rest', 'mcp', 'cli'];

let server: http.Server;
let origin: string;
let ownerId: string;
let owner: Caller;            // the Project owner, a person, login session
let admin: Caller;            // an administrator, a person, login session
let caller: Caller;           // the owner's Connector credential (not an Agent)
let projectId: string;
let serviceA: string;
let serviceAPrincipal: string;

async function rest(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...who.bearer };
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
  if (!who.token) throw new Error(`${who.label} has no bearer for the CLI`);
  const token = who.token;
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, '--token', token, '--yes', ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: token, RELAYHALL_API_URL: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** roleProfiles as CLI --role-profile flags. */
function flagsFor(profiles: Record<string, Record<string, unknown>>): string[] {
  const alias: Record<string, string> = { serviceId: 'service', descriptorVersion: 'descriptor-version', unitRef: 'unit', personalityId: 'personality' };
  const flags: string[] = [];
  for (const [role, profile] of Object.entries(profiles)) {
    const pieces = Object.entries(profile).map(([k, v]) => (typeof v === 'number' ? `${alias[k] ?? k}:=${v}` : `${alias[k] ?? k}=${String(v)}`));
    flags.push('--role-profile', `${role}:${pieces.join(',')}`);
  }
  return flags;
}

/**
 * One PATCH body on one plane: '' on success, else the refusal text (REST:
 * "<status> <code>"). The CLI plane carries roleProfiles only; a body with
 * other keys is sent over REST and MCP.
 */
async function patchOn(plane: Plane, who: Caller, taskId: string, body: Record<string, any>): Promise<string> {
  if (plane === 'rest') {
    const a = await rest(who, 'PATCH', `/tasks/${taskId}`, body);
    return a.status === 200 ? '' : `${a.status} ${a.body?.code}`;
  }
  if (plane === 'mcp') {
    const a = await mcp(who, 'relayhall_task_update', { task: taskId, idempotencyKey: key(), ...body });
    return a.isError ? a.text : '';
  }
  const a = await cli(who, ['update', taskId, ...flagsFor(body.roleProfiles)]);
  return a.code === 0 ? '' : `${a.stderr}${a.stdout}`;
}

const planesFor = (body: Record<string, unknown>): Plane[] =>
  (Object.keys(body).length === 1 && 'roleProfiles' in body ? PLANES : ['rest', 'mcp']);

async function storedProfiles(taskId: string): Promise<any[]> {
  const rows = await pool.query(
    `SELECT role, service_id, descriptor_version, unit_ref, options, parameters, model, effort, personality_id
       FROM task_role_profiles WHERE task_id = $1 ORDER BY role`, [taskId]);
  return rows.rows;
}

/** Everything a refused write must leave untouched. */
async function snapshot(taskId: string): Promise<unknown> {
  const task = await pool.query(
    `SELECT model, thinking_budget, personality_id, execution_service_id, execution_descriptor_version,
            execution_profile, (SELECT COUNT(*)::int FROM access_vehicle_links l WHERE l.task_id = t.id) AS links
       FROM tasks t WHERE id = $1`, [taskId]);
  return { profiles: await storedProfiles(taskId), task: task.rows[0] };
}

async function deniedAudits(taskId: string): Promise<number> {
  return Number((await pool.query(
    `SELECT COUNT(*)::int AS n FROM audit_events
      WHERE action = 'task.role_profile.edit' AND outcome = 'denied' AND resource_id = $1`, [taskId])).rows[0].n);
}

async function makeHuman(handle: string, role = 'user'): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionOf(principalId: string, label: string): Promise<Caller> {
  const token = (await loginSessionService.mint({ principalId })).token;
  return { id: principalId, label, bearer: { Cookie: `${SESSION_COOKIE_NAME}=${token}` }, token: null };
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

async function makeServicePrincipal(parentId: string, handle: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'cross-role profile', $3::jsonb) RETURNING id`,
    [handle, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
}

async function makeConnectorService(label: string, principalId: string): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 1)`, [id, `rpx-${label}-${tag()}`, principalId]);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify({ options: [], units: [{ unitRef: 'build' }, { unitRef: 'review' }] }), 'c'.repeat(64)]);
  return id;
}

async function grantRows(granteeId: string, resourceType: string, resourceId: string, verbs: string[]): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [granteeId, resourceType, resourceId, verb, ownerId]);
  }
}

/**
 * A Task assigned to serviceA, with a profile for every role, and an Agent
 * bound to it in `role` whose parent Connector (the owner's) holds a live
 * credential.
 */
async function taskWithAgent(role: 'implementer' | 'verifier' | 'shepherd' | null, scopes: string[]): Promise<{ taskId: string; agent: Caller }> {
  const created = await rest(caller, 'POST', '/tasks', {
    title: `Cross-role ${role ?? 'roleless'} ${tag()}`, project: projectId,
    executionProfile: { serviceId: serviceA, descriptorVersion: 1, options: {} },
    roleProfiles: {
      implementer: { model: 'impl-model', effort: 'medium' },
      shepherd: { model: 'shep-model', effort: 'low' },
      verifier: { model: 'ver-model', effort: 'high' },
    },
  });
  expect(`${created.status} ${created.body?.code ?? ''}`).toBe('201 ');
  const taskId = String(created.body.task.id);
  expect((await storedProfiles(taskId)).map((r) => r.role)).toEqual(['implementer', 'shepherd', 'verifier']);
  const label = role ?? 'roleless';
  const parent = await makeServicePrincipal(ownerId, `rpx-${label}-conn-${tag()}`);
  if (role === 'shepherd') {
    expect((await rest(owner, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: parent })).status).toBe(200);
  }
  await principalService.issueCredential(
    { principalId: parent, scopes, transport: 'any' },
    { principalId: ownerId, handle: `${label}-conn`, authMethod: 'system' });
  let warrantId: string | null = null;
  if (role === 'shepherd') {
    // SD-B1 (8fe61d40): a tasks:shepherd-only Agent acts for the Task's stored Connector Shepherd under a live Warrant.
    const w = await warrantService.create({
      name: `RPX Shepherd Warrant ${tag()}`,
      holderPrincipalId: parent,
      anchors: [{ anchorType: 'task', anchorId: taskId }],
      ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
      ceilingScopes: scopes,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: ownerId, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
      { principalId: ownerId, handle: 'owner', authMethod: 'system' });
    warrantId = w.id;
  }
  const agentId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, minted_under_warrant_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4, FALSE, $5, $6::jsonb) RETURNING id`,
    [`rpx-${label}-agent-${tag()}`, parent, taskId, role, warrantId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const agent = await makeCredential(agentId, scopes, `${label}-agent`);
  await grantRows(agentId, 'task', taskId, ['read', 'write']);
  return { taskId, agent };
}

/** Refused on every plane the body can travel, nothing written; the REST answer is returned. */
async function expectRefused(who: Caller, taskId: string, body: Record<string, any>, restCode: string): Promise<void> {
  const before = await snapshot(taskId);
  for (const plane of planesFor(body)) {
    const refusal = await patchOn(plane, who, taskId, body);
    expect({ plane, refused: refusal !== '' }).toEqual({ plane, refused: true });
    if (plane === 'rest') expect(refusal).toBe(restCode);
    else expect({ plane, carries: refusal.includes(restCode.split(' ')[1]) }).toEqual({ plane, carries: true });
    expect(await snapshot(taskId)).toEqual(before);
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

  const handle = `rpx-owner-${tag()}`;
  ownerId = await makeHuman(handle);
  owner = await sessionOf(ownerId, 'owner');
  admin = await sessionOf(await makeHuman(`rpx-admin-${tag()}`, 'admin'), 'admin');
  caller = await makeCredential(await makeServicePrincipal(ownerId, `${handle}-conn`), SCOPES, 'owner-connector');

  const project = await rest(owner, 'POST', '/projects', { name: `Cross-role profiles ${tag()}` });
  expect(project.status).toBe(201);
  projectId = String(project.body.project.id);

  serviceAPrincipal = await makeServicePrincipal(ownerId, `${handle}-svc-a`);
  serviceA = await makeConnectorService('a', serviceAPrincipal);
  await principalService.issueCredential(
    { principalId: serviceAPrincipal, scopes: ['tasks:read', 'tasks:write'], transport: 'any' },
    { principalId: ownerId, handle: 'svc-a', authMethod: 'system' });
  await grantRows(ownerId, 'service', serviceA, ['read', 'invoke']);
  await grantRows(caller.id, 'service', serviceA, ['read', 'invoke']);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('implementer Agent: its own profile only', () => {
  let taskId: string;
  let agent: Caller;
  beforeAll(async () => {
    ({ taskId, agent } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write']));
  });

  test('positive control: it may edit its own implementer profile on every plane', async () => {
    for (const plane of PLANES) {
      const effort = plane === 'rest' ? 'high' : plane === 'mcp' ? 'xhigh' : 'max';
      expect({ plane, refusal: await patchOn(plane, agent, taskId, { roleProfiles: { implementer: { effort } } }) })
        .toEqual({ plane, refusal: '' });
      expect((await storedProfiles(taskId)).find((r) => r.role === 'implementer')).toMatchObject({ service_id: serviceA, effort });
    }
    expect(await patchOn('rest', agent, taskId, { thinking: 'low', model: 'impl-own' })).toBe('');
  });

  test.each([
    ['the Verifier profile', { roleProfiles: { verifier: { model: 'impl-picked', effort: 'none' } } }],
    ['the Shepherd profile', { roleProfiles: { shepherd: { effort: 'max' } } }],
    ['its own profile beside the Verifier profile', { roleProfiles: { implementer: { effort: 'max' }, verifier: { effort: 'none' } } }],
    ['the Verifier Connector', { roleProfiles: { verifier: { serviceId: serviceA, unitRef: 'review' } } }],
  ])('%s is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited', async (_label, body) => {
    const audits = await deniedAudits(taskId);
    await expectRefused(agent, taskId, body, '403 ROLE_PROFILE_OTHER_ROLE');
    expect(await deniedAudits(taskId)).toBe(audits + PLANES.length);
  });
});

describe('verifier Agent: never the implementer or Shepherd profile', () => {
  let taskId: string;
  let agent: Caller;
  beforeAll(async () => {
    ({ taskId, agent } = await taskWithAgent('verifier', ['tasks:read', 'tasks:write', 'tasks:verify']));
  });

  // A verifier Agent's act cap refuses every Task write before the handler
  // (VERIFIER_ACT_CAP); the guard is the second, independent layer and is
  // pinned in roleProfileEditGuard.test.ts.
  test.each([
    ['the implementer profile', { roleProfiles: { implementer: { effort: 'none' } } }],
    ['the implementer model/thinking fields', { thinking: 'none', model: 'ver-picked' }],
    ['the implementer Connector', { executionProfile: { serviceId: serviceA, descriptorVersion: 1, options: {} } }],
    ['the Shepherd profile', { roleProfiles: { shepherd: { effort: 'max' } } }],
  ])('%s is refused, nothing written', async (_label, body) => {
    await expectRefused(agent, taskId, body, '403 VERIFIER_ACT_CAP');
  });
});

describe('shepherd Agent: the implementer model and effort only (E1212)', () => {
  let taskId: string;
  let agent: Caller;
  beforeAll(async () => {
    ({ taskId, agent } = await taskWithAgent('shepherd', ['tasks:read', 'tasks:shepherd']));
  });

  // beta.194 integration (S4 meets S5): a shepherd-bound Agent IS a Shepherd
  // run, and the S4 run cap (sharedAuthorization, before any handler) admits
  // only the top-level model/thinking/autoStart PATCH keys. Every roleProfiles
  // body and the Connector assignment are refused SHEPHERD_RUN_ACT_REFUSED
  // before this guard is reached; the guard's shepherd rows stay pinned in
  // roleProfileEditGuard.test.ts.
  test('positive control: the Shepherd run raises the implementer thinking and is refused lowering (E1253)', async () => {
    const before = (await snapshot(taskId)) as any;
    // Implementer effort starts at medium; raising to high and xhigh passes on REST and MCP.
    expect(await patchOn('rest', agent, taskId, { thinking: 'high' })).toBe('');
    expect(await patchOn('mcp', agent, taskId, { thinking: 'xhigh' })).toBe('');
    // E1253 (59a908da): lowering implementer effort is refused 403 SHEPHERD_EFFORT_LOWER_REFUSED.
    expect(await patchOn('rest', agent, taskId, { thinking: 'none' })).toBe('403 SHEPHERD_EFFORT_LOWER_REFUSED');
    expect(await patchOn('mcp', agent, taskId, { thinking: 'low' })).toContain('SHEPHERD_EFFORT_LOWER_REFUSED');
    const after = (await snapshot(taskId)) as any;
    expect(after.task.execution_service_id).toBe(before.task.execution_service_id);
    expect(after.task.links).toBe(before.task.links);
  });

  test.each([
    ['the implementer effort', { roleProfiles: { implementer: { effort: 'xhigh' } } }],
    ['the implementer model and effort', { roleProfiles: { implementer: { model: 'shep-raised', effort: 'max' } } }],
    ['the implementer Connector assignment (executionProfile)', { executionProfile: { serviceId: serviceA, descriptorVersion: 1, options: { x: 1 } } }],
  ])('%s is refused 403 SHEPHERD_RUN_ACT_REFUSED by the S4 run cap, nothing written', async (_label, body) => {
    await expectRefused(agent, taskId, body, '403 SHEPHERD_RUN_ACT_REFUSED');
  });

  test.each([
    ['the Verifier profile', { roleProfiles: { verifier: { model: 'shep-picked', effort: 'none' } } }],
    ['its own Shepherd profile', { roleProfiles: { shepherd: { effort: 'max' } } }],
    ['an implementer unit beside effort', { roleProfiles: { implementer: { effort: 'max', unitRef: 'build' } } }],
  ])('%s is refused, nothing written', async (_label, body) => {
    const before = await snapshot(taskId);
    for (const plane of PLANES) {
      const refusal = await patchOn(plane, agent, taskId, body);
      expect({ plane, refused: refusal !== '' }).toEqual({ plane, refused: true });
      if (plane === 'rest') expect(refusal.startsWith('403 ')).toBe(true);
      expect(await snapshot(taskId)).toEqual(before);
    }
  });
});

describe('V-57 C1: an Agent bound to the Task with no role (bound_task_role NULL)', () => {
  let taskId: string;
  let agent: Caller;
  beforeAll(async () => {
    ({ taskId, agent } = await taskWithAgent(null, ['tasks:read', 'tasks:write']));
    expect((await pool.query('SELECT bound_task_role FROM principals WHERE id = $1', [agent.id])).rows[0].bound_task_role).toBeNull();
    // The fixture can write the Task: a non-profile edit is admitted.
    expect(await patchOn('rest', agent, taskId, { notes: 'roleless agent can write' })).toBe('');
  });

  test.each([
    ['the Verifier profile', { roleProfiles: { verifier: { model: 'roleless-picked', effort: 'none' } } }],
    ['the Shepherd profile', { roleProfiles: { shepherd: { effort: 'max' } } }],
    ['the implementer profile', { roleProfiles: { implementer: { effort: 'none' } } }],
    ['the implementer model/thinking fields', { thinking: 'none', model: 'roleless-picked' }],
  ])('%s is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited', async (_label, body) => {
    const audits = await deniedAudits(taskId);
    await expectRefused(agent, taskId, body, '403 ROLE_PROFILE_OTHER_ROLE');
    expect(await deniedAudits(taskId)).toBe(audits + planesFor(body).length);
  });
});

describe('an Agent bound to another Task', () => {
  test('cannot edit any profile of this Task, nothing written', async () => {
    const { agent } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write']);
    const { taskId: target } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write']);
    const before = await snapshot(target);
    for (const body of [{ roleProfiles: { implementer: { effort: 'none' } } }, { roleProfiles: { verifier: { effort: 'none' } } }]) {
      for (const plane of PLANES) {
        expect({ plane, refused: (await patchOn(plane, agent, target, body)) !== '' }).toEqual({ plane, refused: true });
        expect(await snapshot(target)).toEqual(before);
      }
    }
  });
});

describe('people keep their edit rights', () => {
  const EVERY_ROLE = {
    roleProfiles: {
      implementer: { effort: 'high' },
      shepherd: { model: 'people-shep', effort: 'medium' },
      verifier: { model: 'people-ver', effort: 'max' },
    },
  };

  async function expectAdmitted(who: Caller, taskId: string): Promise<void> {
    expect(await patchOn('rest', who, taskId, EVERY_ROLE)).toBe('');
    const rows = await storedProfiles(taskId);
    expect(rows.find((r) => r.role === 'verifier')).toMatchObject({ model: 'people-ver', effort: 'max' });
    expect(rows.find((r) => r.role === 'shepherd')).toMatchObject({ model: 'people-shep', effort: 'medium' });
    expect(rows.find((r) => r.role === 'implementer')).toMatchObject({ service_id: serviceA, effort: 'high' });
  }

  test('the Project owner (login session)', async () => {
    const { taskId } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write']);
    await expectAdmitted(owner, taskId);
  });

  test("the Task's account owner (login session)", async () => {
    const { taskId } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write']);
    const accountOwnerId = await makeHuman(`rpx-account-owner-${tag()}`);
    await pool.query('UPDATE tasks SET account_owner_principal_id = $2 WHERE id = $1', [taskId, accountOwnerId]);
    await expectAdmitted(await sessionOf(accountOwnerId, 'account-owner'), taskId);
  });

  test('an administrator (login session)', async () => {
    const { taskId } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write']);
    await expectAdmitted(admin, taskId);
  });

  test("the owner's own Connector credential (not an Agent) on every plane", async () => {
    const { taskId } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write']);
    for (const plane of PLANES) {
      expect({ plane, refusal: await patchOn(plane, caller, taskId, { roleProfiles: { verifier: { effort: plane === 'cli' ? 'low' : 'medium' } } }) })
        .toEqual({ plane, refusal: '' });
    }
    expect((await storedProfiles(taskId)).find((r) => r.role === 'verifier')).toMatchObject({ effort: 'low' });
  });
});

describe('da785162: creating a new Task applies the same own-role rule', () => {
  async function projectTaskCount(): Promise<number> {
    return Number((await pool.query('SELECT COUNT(*)::int AS n FROM tasks WHERE project_id = $1', [projectId])).rows[0].n);
  }

  async function deniedCreateAudits(actorId: string): Promise<number> {
    return Number((await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_events
        WHERE action = 'task.role_profile.edit' AND outcome = 'denied'
          AND resource_id IS NULL AND actor_principal_id = $1`,
      [actorId])).rows[0].n);
  }

  async function createOn(
    plane: Plane,
    who: Caller,
    title: string,
    body: Record<string, any>,
  ): Promise<{ refusal: string; field?: string; taskId: string | null }> {
    if (plane === 'rest') {
      const a = await rest(who, 'POST', '/tasks', { title, project: projectId, ...body });
      return a.status === 201
        ? { refusal: '', taskId: String(a.body.task.id) }
        : { refusal: `${a.status} ${a.body?.code}`, field: a.body?.field, taskId: null };
    }
    if (plane === 'mcp') {
      const a = await mcp(who, 'relayhall_task_create', { title, project: projectId, idempotencyKey: key(), ...body });
      if (a.isError) return { refusal: a.text, taskId: null };
      const row = await pool.query('SELECT id FROM tasks WHERE project_id = $1 AND title = $2 ORDER BY created_at DESC LIMIT 1', [projectId, title]);
      return { refusal: '', taskId: row.rows[0] ? String(row.rows[0].id) : null };
    }
    const args = ['create', title, '--project', projectId, ...(body.roleProfiles ? flagsFor(body.roleProfiles) : [])];
    const a = await cli(who, args);
    if (a.code !== 0) return { refusal: `${a.stderr}${a.stdout}`, taskId: null };
    const row = await pool.query('SELECT id FROM tasks WHERE project_id = $1 AND title = $2 ORDER BY created_at DESC LIMIT 1', [projectId, title]);
    return { refusal: '', taskId: row.rows[0] ? String(row.rows[0].id) : null };
  }

  async function expectCreateRefused(
    who: Caller,
    label: string,
    body: Record<string, any>,
    expectedField: string,
  ): Promise<void> {
    const planes = planesFor(body);
    const tasksBefore = await projectTaskCount();
    const auditsBefore = await deniedCreateAudits(who.id);
    for (const plane of planes) {
      const uniqueTitle = `Refused create ${label} ${plane} ${tag()}`;
      const res = await createOn(plane, who, uniqueTitle, body);
      expect({ plane, refused: res.refusal !== '' }).toEqual({ plane, refused: true });
      if (plane === 'rest') {
        expect(res.refusal).toBe('403 ROLE_PROFILE_OTHER_ROLE');
        expect(res.field).toBe(expectedField);
      } else {
        expect({ plane, carries: res.refusal.includes('ROLE_PROFILE_OTHER_ROLE'), refusal: res.refusal.includes('ROLE_PROFILE_OTHER_ROLE') ? 'ROLE_PROFILE_OTHER_ROLE' : res.refusal })
          .toEqual({ plane, carries: true, refusal: 'ROLE_PROFILE_OTHER_ROLE' });
      }
      expect(await projectTaskCount()).toBe(tasksBefore);
      expect((await pool.query('SELECT id FROM tasks WHERE project_id = $1 AND title = $2', [projectId, uniqueTitle])).rows).toHaveLength(0);
    }
    expect(await deniedCreateAudits(who.id)).toBe(auditsBefore + planes.length);
  }

  let implAgent: Caller;
  let rolelessAgent: Caller;
  beforeAll(async () => {
    ({ agent: implAgent } = await taskWithAgent('implementer', ['tasks:read', 'tasks:write', 'projects:read']));
    await grantRows(implAgent.id, 'project', projectId, ['read', 'write']);
    ({ agent: rolelessAgent } = await taskWithAgent(null, ['tasks:read', 'tasks:write', 'projects:read']));
    await grantRows(rolelessAgent.id, 'project', projectId, ['read', 'write']);
  });

  test('da785162 implementer create negative: roleProfiles.verifier is refused 403 ROLE_PROFILE_OTHER_ROLE across planes, writes no Task, audited', async () => {
    await expectCreateRefused(
      implAgent,
      'impl-verifier',
      { roleProfiles: { verifier: { model: 'impl-picked', effort: 'none' } } },
      'roleProfiles.verifier',
    );
  });

  test('da785162 implementer create negative: roleProfiles.shepherd, implementer+verifier, and verifier Connector are refused 403 ROLE_PROFILE_OTHER_ROLE', async () => {
    await expectCreateRefused(implAgent, 'impl-shepherd', { roleProfiles: { shepherd: { effort: 'max' } } }, 'roleProfiles.shepherd');
    await expectCreateRefused(
      implAgent,
      'impl-mixed',
      { roleProfiles: { implementer: { effort: 'high' }, verifier: { effort: 'none' } } },
      'roleProfiles.verifier',
    );
    await expectCreateRefused(
      implAgent,
      'impl-ver-conn',
      { roleProfiles: { verifier: { serviceId: serviceA, unitRef: 'review' } } },
      'roleProfiles.verifier',
    );
  });

  test('da785162 implementer create positive: plain Task and implementer-only profile are created across planes', async () => {
    for (const plane of ['rest', 'mcp'] as const) {
      const plain = await createOn(plane, implAgent, `Impl plain ${plane} ${tag()}`, {});
      expect({ plane, refusal: plain.refusal }).toEqual({ plane, refusal: '' });
      expect(plain.taskId).toBeTruthy();
      const plainProfiles = await storedProfiles(plain.taskId!);
      expect(plainProfiles.filter((r) => r.role !== 'implementer')).toEqual([]);
    }

    for (const plane of PLANES) {
      const effort = plane === 'rest' ? 'high' : plane === 'mcp' ? 'xhigh' : 'max';
      const own = await createOn(plane, implAgent, `Impl own ${plane} ${tag()}`, { roleProfiles: { implementer: { effort } } });
      expect({ plane, refusal: own.refusal }).toEqual({ plane, refusal: '' });
      expect(own.taskId).toBeTruthy();
      const rows = await storedProfiles(own.taskId!);
      expect(rows.map((r) => r.role)).toEqual(['implementer']);
      expect(rows[0]).toMatchObject({ effort });
    }

    const topFields = await createOn('rest', implAgent, `Impl top ${tag()}`, { model: 'impl-created', thinking: 'low' });
    expect(topFields.refusal).toBe('');
    expect(topFields.taskId).toBeTruthy();
  });

  test('da785162 roleless create: plain Task succeeds, any profile key is refused 403 ROLE_PROFILE_OTHER_ROLE', async () => {
    for (const plane of ['rest', 'mcp'] as const) {
      const plain = await createOn(plane, rolelessAgent, `Roleless plain ${plane} ${tag()}`, {});
      expect({ plane, refusal: plain.refusal }).toEqual({ plane, refusal: '' });
      expect(plain.taskId).toBeTruthy();
    }

    await expectCreateRefused(rolelessAgent, 'roleless-ver', { roleProfiles: { verifier: { effort: 'none' } } }, 'roleProfiles.verifier');
    await expectCreateRefused(rolelessAgent, 'roleless-impl', { roleProfiles: { implementer: { effort: 'low' } } }, 'roleProfiles.implementer');
    await expectCreateRefused(rolelessAgent, 'roleless-model', { model: 'x', thinking: 'low' }, 'model');
  });

  test('da785162 people and non-Agent Connectors keep full create rights with verifier and shepherd profiles', async () => {
    const EVERY_ROLE = {
      roleProfiles: {
        implementer: { effort: 'high' },
        shepherd: { model: 'people-shep', effort: 'medium' },
        verifier: { model: 'people-ver', effort: 'max' },
      },
    };
    for (const who of [owner, caller]) {
      const created = await createOn('rest', who, `Full profile ${who.label} ${tag()}`, EVERY_ROLE);
      expect(created.refusal).toBe('');
      expect(created.taskId).toBeTruthy();
      const rows = await storedProfiles(created.taskId!);
      expect(rows.find((r) => r.role === 'verifier')).toMatchObject({ model: 'people-ver', effort: 'max' });
      expect(rows.find((r) => r.role === 'shepherd')).toMatchObject({ model: 'people-shep', effort: 'medium' });
      expect(rows.find((r) => r.role === 'implementer')).toMatchObject({ effort: 'high' });
    }
  });
});
