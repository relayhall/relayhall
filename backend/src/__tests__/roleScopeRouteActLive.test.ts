/**
 * Card 0e8d333e (Verifier V-62, Steering option A under E1169): a bounded
 * role scope is not a write scope.
 *
 * Before the fix `tasks:shepherd` and `tasks:verify` satisfied `tasks:write`
 * at the route stage on `/tasks/{id}` (and, for the Shepherd, on
 * `/tasks/{id}/roles`) whatever the body, and the object stage then judged a
 * plain `write`, which a Connector under the Task-owning Account passes. A
 * credential with no `tasks:write` could change the title, description,
 * status, priority, every role profile and the Verifier.
 *
 * Against a real PostgreSQL 16 and the production routers this proves, for a
 * Shepherd-only credential (the Task's Shepherd, and one that is not) and a
 * Verifier-only credential (the Task's Verifier):
 *   W  every writer field and the roles route answers 403 and writes nothing
 *      (the Task row, its role profiles and its stream are byte-identical),
 *      including a body that mixes an allowed field with a writer field;
 *   A  the role's own acts still pass: Shepherd arm / park / rearm / recover /
 *      guidance / implementer model+effort; Verifier reject and completion;
 *   C  a read-only control credential is refused the allowed shapes too;
 *   P  MCP (in-process /mcp ingress) and the real CLI refuse the same.
 *
 * DESTRUCTIVE: writes principals, credentials, projects and tasks. It refuses
 * any non-local or non-disposable database and FAILS - never skips - without
 * one.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the role-scope route-act proof');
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
  JWT_SECRET: process.env.JWT_SECRET || 'role-scope-route-act-live-jwt-secret-0123456789',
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
const key = (): string => `rsa-${crypto.randomUUID()}`;

interface Caller { id: string; label: string; bearer: Record<string, string>; token: string }
interface Answer { status: number; body: any }

let server: http.Server;
let origin: string;
let ownerId: string;
let ownerCookie: Record<string, string>;
let projectId: string;
let serviceId: string;
let shepherd: Caller;      // tasks:read + tasks:shepherd, the Task's Shepherd
let shepherdOther: Caller; // tasks:read + tasks:shepherd, same Account, NOT the Task's Shepherd
let verifier: Caller;      // tasks:read + tasks:verify, the Task's Verifier
let readOnly: Caller;      // tasks:read only: the control
let verifier2: Caller;     // a second usable Verifier the Shepherd may name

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

async function makeConnector(handle: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'role-scope route act', $3::jsonb) RETURNING id`,
    [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
}

async function makeCaller(label: string, scopes: string[]): Promise<Caller> {
  const principalId = await makeConnector(`rsa-${label}-${tag()}`);
  const cred = await principalService.issueCredential(
    { principalId, scopes, transport: 'any' },
    { principalId: ownerId, handle: label, authMethod: 'system' });
  const who: Caller = { id: principalId, label, bearer: { Authorization: `Bearer ${cred.fullKey}` }, token: cred.fullKey };
  const boot = await mcp(who, 'relayhall_brief_compile', { session: true });
  if (boot.isError) throw new Error(`MCP bootstrap failed for ${label}: ${boot.text}`);
  return who;
}

/** A Task the owner writes, with the Shepherd and the Verifier assigned. */
async function makeTask(label: string, withSubtask = true): Promise<string> {
  const created = await rest('cookie', 'POST', '/tasks', {
    title: `${label} ${tag()}`, project: projectId, description: 'original', priority: 'normal',
    ...(withSubtask ? { subtasks: [{ text: 'Check', status: 'empty', completed: false }] } : {}),
  });
  expect(created.status).toBe(201);
  const id = String(created.body.task.id);
  const roles = await rest('cookie', 'PATCH', `/tasks/${id}/roles`, { shepherdPrincipalId: shepherd.id, verifierPrincipalId: verifier.id });
  expect(roles.status).toBe(200);
  // Profiles to change, so a refused write has something to leave alone.
  const profiles = await rest('cookie', 'PATCH', `/tasks/${id}`, {
    roleProfiles: { implementer: { model: 'impl-model', effort: 'low' }, verifier: { model: 'ver-model' }, shepherd: { model: 'shep-model' } },
  });
  expect(profiles.status).toBe(200);
  return id;
}

/** Everything a refused write must leave untouched. */
async function snapshot(taskId: string): Promise<unknown> {
  const task = (await pool.query('SELECT to_jsonb(t) AS row FROM tasks t WHERE id = $1', [taskId])).rows[0].row;
  const profiles = (await pool.query(
    'SELECT role, service_id, model, effort, revision::text FROM task_role_profiles WHERE task_id = $1 ORDER BY role', [taskId])).rows;
  const stream = Number((await pool.query('SELECT COUNT(*)::int AS n FROM task_stream_entries WHERE task_id = $1', [taskId])).rows[0].n);
  return { task, profiles, stream };
}

/** The route stage refused for want of `tasks:write` (not a point or handler refusal). */
function routeCeiling(answer: Answer): boolean {
  return answer.status === 403 && Array.isArray(answer.body?.details?.requiredScopes)
    && answer.body.details.requiredScopes.includes('tasks:write');
}

/** TRM v1.4 Q1 B (Steering option (b), E1169): the one roles-route shape a
 * Shepherd-only credential keeps. Proven separately in A. */
const SHEPHERD_ROLES_ACTS = new Set(['roles: set Verifier', 'roles: set Verifier + grant expiry']);

/** The writer requests: none is a Shepherd or a Verifier act, except the one
 * named above, which is a writer request for every other caller. */
const WRITER_REQUESTS = (): Array<[string, string, (id: string) => string, unknown]> => [
  ['title', 'PATCH', (id) => `/tasks/${id}`, { title: 'Hijacked' }],
  ['description', 'PATCH', (id) => `/tasks/${id}`, { description: 'Hijacked' }],
  ['status in-progress', 'PATCH', (id) => `/tasks/${id}`, { status: 'in-progress' }],
  ['status stuck', 'PATCH', (id) => `/tasks/${id}`, { status: 'stuck' }],
  ['status archived', 'PATCH', (id) => `/tasks/${id}`, { status: 'archived' }],
  ['priority', 'PATCH', (id) => `/tasks/${id}`, { priority: 'urgent' }],
  ['notes', 'PATCH', (id) => `/tasks/${id}`, { notes: 'Hijacked' }],
  ['roleProfiles.verifier', 'PATCH', (id) => `/tasks/${id}`, { roleProfiles: { verifier: { model: 'x', effort: 'max' } } }],
  ['roleProfiles.shepherd', 'PATCH', (id) => `/tasks/${id}`, { roleProfiles: { shepherd: { effort: 'max' } } }],
  ['roleProfiles.implementer Connector', 'PATCH', (id) => `/tasks/${id}`, { roleProfiles: { implementer: { serviceId, descriptorVersion: 1 } } }],
  ['executionProfile', 'PATCH', (id) => `/tasks/${id}`, { executionProfile: { serviceId, descriptorVersion: 1, options: {} } }],
  ['mixed: effort + title', 'PATCH', (id) => `/tasks/${id}`, { effort: 'high', title: 'Hijacked' }],
  ['mixed: completion + title', 'PATCH', (id) => `/tasks/${id}`, { status: 'completed', title: 'Hijacked' }],
  ['mixed: implementer effort + priority', 'PATCH', (id) => `/tasks/${id}`, { roleProfiles: { implementer: { effort: 'max' } }, priority: 'urgent' }],
  ['roles: set Verifier', 'PATCH', (id) => `/tasks/${id}/roles`, { verifierPrincipalId: verifier2.id }],
  ['roles: Assignee', 'PATCH', (id) => `/tasks/${id}/roles`, { intendedAssigneePrincipalId: ownerId }],
  ['roles: mixed Verifier + Shepherd', 'PATCH', (id) => `/tasks/${id}/roles`, { verifierPrincipalId: verifier2.id, shepherdPrincipalId: ownerId }],
  ['roles: set Verifier + grant expiry', 'PATCH', (id) => `/tasks/${id}/roles`, { verifierPrincipalId: verifier2.id, roleGrantExpiresAt: 'unlimited' }],
  ['roles: grant expiry alone', 'PATCH', (id) => `/tasks/${id}/roles`, { roleGrantExpiresAt: 'unlimited' }],
  ['roles: grant expiry + Shepherd', 'PATCH', (id) => `/tasks/${id}/roles`, { shepherdPrincipalId: ownerId, roleGrantExpiresAt: 'unlimited' }],
  ['roles: Verifier + grant expiry + Shepherd', 'PATCH', (id) => `/tasks/${id}/roles`, { verifierPrincipalId: verifier2.id, roleGrantExpiresAt: 'unlimited', shepherdPrincipalId: ownerId }],
  ['roles: Verifier + grant expiry + verification none', 'PATCH', (id) => `/tasks/${id}/roles`, { verifierPrincipalId: verifier2.id, roleGrantExpiresAt: 'unlimited', verificationNone: false }],
  ['roles: mixed Verifier + verification none', 'PATCH', (id) => `/tasks/${id}/roles`, { verifierPrincipalId: verifier2.id, verificationNone: false }],
  ['roles: Shepherd', 'PATCH', (id) => `/tasks/${id}/roles`, { shepherdPrincipalId: ownerId }],
  ['roles: clear Verifier', 'PATCH', (id) => `/tasks/${id}/roles`, { verifierPrincipalId: null }],
  ['roles: verification none', 'PATCH', (id) => `/tasks/${id}/roles`, { verificationNone: true }],
  ['a non-guidance stream entry', 'POST', (id) => `/tasks/${id}/stream`, { content: 'note', provenance: 'authored', eventType: 'note' }],
  // V-74 C1: a guidance marker beside another type is not guidance.
  ['stream: kind guidance + eventType handover.note', 'POST', (id) => `/tasks/${id}/stream`, { content: 'mixed', provenance: 'authored', kind: 'guidance', eventType: 'handover.note' }],
  ['stream: metadata.kind guidance + eventType review.verdict', 'POST', (id) => `/tasks/${id}/stream`, { content: 'mixed', provenance: 'authored', metadata: { kind: 'guidance' }, eventType: 'review.verdict' }],
  ['stream: entryType guidance + metadata.kind note', 'POST', (id) => `/tasks/${id}/stream`, { content: 'mixed', provenance: 'authored', entryType: 'guidance', metadata: { kind: 'note' } }],
  ['a new Subtask', 'POST', (id) => `/tasks/${id}/subtasks`, { text: 'Hijacked' }],
  ['success criteria', 'PATCH', (id) => `/tasks/${id}/success-criteria`, { definitionOfDone: ['Hijacked'] }],
];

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

  const handle = `rsa-owner-${tag()}`;
  ownerId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [handle])).rows[0].id);
  ownerCookie = { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ownerId })).token}` };
  const project = await rest('cookie', 'POST', '/projects', { name: `Role scope route act ${tag()}` });
  expect(project.status).toBe(201);
  projectId = String(project.body.project.id);

  // A Connector Service the owner's own Connector runs, for the Connector fields.
  const servicePrincipal = await makeConnector(`rsa-svc-${tag()}`);
  serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 1)`, [serviceId, `rsa-svc-${tag()}`, servicePrincipal]);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify({ options: [], units: [{ unitRef: 'build' }] }), 'c'.repeat(64)]);

  shepherd = await makeCaller('shepherd', ['tasks:read', 'tasks:shepherd']);
  shepherdOther = await makeCaller('shepherd-other', ['tasks:read', 'tasks:shepherd']);
  verifier = await makeCaller('verifier', ['tasks:read', 'tasks:verify']);
  readOnly = await makeCaller('read-only', ['tasks:read']);
  verifier2 = await makeCaller('verifier-two', ['tasks:read', 'tasks:verify']);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('W: a role scope never writes a writer field, on any plane', () => {
  let taskId: string;
  beforeAll(async () => { taskId = await makeTask('Writer fields'); });

  const callers = (): Array<[string, Caller]> => [
    ['the Task\'s Shepherd (tasks:shepherd only)', shepherd],
    ['another Shepherd-scoped Connector of the owning Account', shepherdOther],
    ['the Task\'s Verifier (tasks:verify only)', verifier],
    ['the read-only control', readOnly],
  ];

  test('every writer request is refused 403 at the route stage over REST and nothing is written', async () => {
    const outcomes: string[] = [];
    for (const [who, caller] of callers()) {
      for (const [label, method, route, body] of WRITER_REQUESTS()) {
        if (SHEPHERD_ROLES_ACTS.has(label) && caller === shepherd) continue;
        const before = await snapshot(taskId);
        const answer = await rest(caller, method, route(taskId), body);
        const unchanged = JSON.stringify(await snapshot(taskId)) === JSON.stringify(before);
        // E1218: reassignment through executionProfile stays a Shepherd act;
        // the writer still demands services:invoke and refuses it whole.
        // Steering (b): the set-Verifier shape passes the route stage for any
        // tasks:shepherd credential and is then refused unless the caller IS
        // the Task's current Shepherd (V-62: owner standing must not admit it).
        const refused = label === 'executionProfile' && caller === shepherd
          ? answer.status === 403 && answer.body?.code === 'PROFILE_INVOKE_REQUIRED'
          : label === 'executionProfile' && caller === shepherdOther
            ? answer.status === 403 && answer.body?.code === 'FORBIDDEN'
            : SHEPHERD_ROLES_ACTS.has(label) && caller === shepherdOther
              ? answer.status === 403 && answer.body?.code === 'FORBIDDEN'
              : routeCeiling(answer);
        if (!refused || !unchanged) outcomes.push(`${who} / ${label}: ${answer.status} ${answer.body?.code ?? ''} unchanged=${unchanged}`);
      }
    }
    expect(outcomes).toEqual([]);
  });

  test('MCP refuses the same writes and nothing is written', async () => {
    for (const caller of [shepherd, shepherdOther, verifier, readOnly]) {
      const before = await snapshot(taskId);
      const asks: Array<[string, Record<string, unknown>]> = [
        ['relayhall_task_update', { task: taskId, title: 'Hijacked over MCP' }],
        ['relayhall_task_update', { task: taskId, priority: 'urgent' }],
        ['relayhall_task_update', { task: taskId, effort: 'high', description: 'Hijacked over MCP' }],
        ['relayhall_task_update', { task: taskId, roleProfiles: { verifier: { effort: 'max' } } } as Record<string, unknown>],
        ['relayhall_task_roles_set', { task: taskId, shepherdPrincipalId: ownerId, idempotencyKey: key() }],
        ['relayhall_task_move', { task: taskId, status: 'stuck' }],
      ];
      for (const [tool, args] of asks) {
        const answer = await mcp(caller, tool, args);
        expect({ who: caller.label, tool, args, refused: answer.isError }).toEqual({ who: caller.label, tool, args, refused: true });
      }
      expect(await snapshot(taskId)).toEqual(before);
    }
  });

  test('the CLI refuses the same writes and nothing is written', async () => {
    for (const caller of [shepherd, shepherdOther, verifier, readOnly]) {
      const before = await snapshot(taskId);
      for (const args of [
        ['update', taskId, '--title', 'Hijacked over CLI'],
        ['update', taskId, '--priority', 'urgent'],
        ['update', taskId, '--status', 'stuck'],
        ['update', taskId, '--role-profile', 'verifier:effort=max'],
      ]) {
        const answer = await cli(caller, args);
        expect({ who: caller.label, args, exit: answer.code === 0 ? 0 : 'refused' }).toEqual({ who: caller.label, args, exit: 'refused' });
      }
      expect(await snapshot(taskId)).toEqual(before);
    }
  });
});

describe('A: the role\'s own acts still pass; the read-only control is refused them', () => {
  test('Shepherd: arm, park, implementer model/effort, effort, guidance', async () => {
    const taskId = await makeTask('Shepherd acts');
    const acts: Array<[string, string, string, unknown, number[]]> = [
      ['arm', 'POST', `/tasks/${taskId}/arm`, {}, [200]],
      ['park', 'POST', `/tasks/${taskId}/park`, {}, [200]],
      ['effort', 'PATCH', `/tasks/${taskId}`, { effort: 'high' }, [200]],
      ['thinking', 'PATCH', `/tasks/${taskId}`, { thinking: 'xhigh' }, [200]],
      ['implementer model/effort', 'PATCH', `/tasks/${taskId}`, { roleProfiles: { implementer: { model: 'raised', effort: 'max' } } }, [200]],
      ['guidance', 'POST', `/tasks/${taskId}/stream`, { content: 'Guidance', provenance: 'authored', eventType: 'guidance' }, [201]],
    ];
    for (const [label, method, route, body, ok] of acts) {
      const control = await rest(readOnly, method, route, body);
      expect({ label, control: routeCeiling(control) }).toEqual({ label, control: true });
      const answer = await rest(shepherd, method, route, body);
      expect({ label, status: answer.status, code: answer.body?.code ?? null }).toEqual({ label, status: ok[0], code: null });
    }
    const stored = (await pool.query(
      "SELECT model, effort FROM task_role_profiles WHERE task_id = $1 AND role = 'implementer'", [taskId])).rows[0];
    expect(stored).toEqual({ model: 'raised', effort: 'max' });
  });

  test('Shepherd sets the Verifier via /roles (TRM v1.4 Q1 B); the Verifier and the control are refused', async () => {
    const taskId = await makeTask('Shepherd sets Verifier');
    const body = { verifierPrincipalId: verifier2.id };
    for (const caller of [verifier, readOnly]) {
      const before = await snapshot(taskId);
      expect({ who: caller.label, refused: routeCeiling(await rest(caller, 'PATCH', `/tasks/${taskId}/roles`, body)) })
        .toEqual({ who: caller.label, refused: true });
      expect(await snapshot(taskId)).toEqual(before);
    }
    // V-62's shape: a Shepherd-scoped Connector of the owning Account that is
    // NOT this Task's Shepherd. Owner standing must not admit the Shepherd act.
    const before = await snapshot(taskId);
    const other = await rest(shepherdOther, 'PATCH', `/tasks/${taskId}/roles`, body);
    expect({ status: other.status, code: other.body?.code ?? null }).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(await snapshot(taskId)).toEqual(before);
    const set = await rest(shepherd, 'PATCH', `/tasks/${taskId}/roles`, body);
    expect({ status: set.status, code: set.body?.code ?? null }).toEqual({ status: 200, code: null });
    expect((await pool.query('SELECT verifier_principal_id::text AS v FROM tasks WHERE id = $1', [taskId])).rows[0].v).toBe(verifier2.id);
  });

  test('Shepherd sets the Verifier with roleGrantExpiresAt (AZ-A10 clause 6); the date never travels alone or beside another field', async () => {
    const taskId = await makeTask('Shepherd dates Verifier');
    const until = String((await pool.query(
      `SELECT to_char((NOW() + INTERVAL '2 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS v`)).rows[0].v);
    const refusedBodies: Array<Record<string, unknown>> = [
      { roleGrantExpiresAt: until },
      { roleGrantExpiresAt: until, shepherdPrincipalId: ownerId },
      { verifierPrincipalId: verifier2.id, roleGrantExpiresAt: until, verificationNone: false },
      { verifierPrincipalId: null, roleGrantExpiresAt: until },
    ];
    for (const body of refusedBodies) {
      const before = await snapshot(taskId);
      const answer = await rest(shepherd, 'PATCH', `/tasks/${taskId}/roles`, body);
      expect({ body, refused: routeCeiling(answer) }).toEqual({ body, refused: true });
      expect(await snapshot(taskId)).toEqual(before);
    }
    const body = { verifierPrincipalId: verifier2.id, roleGrantExpiresAt: until };
    const before = await snapshot(taskId);
    const other = await rest(shepherdOther, 'PATCH', `/tasks/${taskId}/roles`, body);
    expect({ status: other.status, code: other.body?.code ?? null }).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(await snapshot(taskId)).toEqual(before);
    const set = await rest(shepherd, 'PATCH', `/tasks/${taskId}/roles`, body);
    expect({ status: set.status, code: set.body?.code ?? null }).toEqual({ status: 200, code: null });
    expect((await pool.query('SELECT verifier_principal_id::text AS v FROM tasks WHERE id = $1', [taskId])).rows[0].v).toBe(verifier2.id);
    const link = await pool.query(
      `SELECT expires_at = $3::timestamptz AS dated FROM access_vehicle_links
        WHERE task_id = $1 AND role = 'verifier' AND landed_on_principal_id = $2`, [taskId, verifier2.id, until]);
    expect(link.rows).toEqual([{ dated: true }]);
  });

  test('Shepherd: rearm and recover pass the route stage (the handler decides the state)', async () => {
    const taskId = await makeTask('Shepherd recovery');
    for (const route of [`/tasks/${taskId}/rearm`, `/tasks/${taskId}/recover`, `/tasks/${taskId}/release`]) {
      const control = await rest(readOnly, 'POST', route, {});
      expect({ route, control: routeCeiling(control) }).toEqual({ route, control: true });
      const answer = await rest(shepherd, 'POST', route, {});
      // Past the scope ceiling: the point stage or the handler decides the state.
      expect({ route, routeCeiling: routeCeiling(answer) }).toEqual({ route, routeCeiling: false });
      expect({ route, server: answer.status >= 500 }).toEqual({ route, server: false });
    }
  });

  test('Shepherd over MCP and the CLI: an allowed shape passes', async () => {
    const taskId = await makeTask('Shepherd planes');
    const viaMcp = await mcp(shepherd, 'relayhall_task_update', { task: taskId, effort: 'max' });
    expect(viaMcp.isError).toBe(false);
    // relayhall_task_guide sends every type field as guidance: the exact shape.
    const guide = await mcp(shepherd, 'relayhall_task_guide', { task: taskId, content: 'Guidance over MCP', idempotencyKey: key() });
    expect({ text: guide.isError ? guide.text : '', isError: guide.isError }).toEqual({ text: '', isError: false });
    const viaCli = await cli(shepherd, ['update', taskId, '--role-profile', 'implementer:effort=high']);
    expect({ code: viaCli.code, err: viaCli.code === 0 ? '' : viaCli.stderr }).toEqual({ code: 0, err: '' });
  });

  test('Verifier: reject and completion pass for the Task\'s Verifier; the control is refused', async () => {
    const taskId = await makeTask('Verifier acts', false);
    await pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [taskId]);
    expect(routeCeiling(await rest(readOnly, 'POST', `/tasks/reviewer/${taskId}/reject`, { reason: 'control' }))).toBe(true);
    const reject = await rest(verifier, 'POST', `/tasks/reviewer/${taskId}/reject`, { reason: 'Needs another pass' });
    expect({ status: reject.status, code: reject.body?.code ?? null }).toEqual({ status: 200, code: null });

    await pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [taskId]);
    expect(routeCeiling(await rest(readOnly, 'PATCH', `/tasks/${taskId}`, { status: 'completed' }))).toBe(true);
    const complete = await rest(verifier, 'PATCH', `/tasks/${taskId}`, { status: 'completed' });
    expect({ status: complete.status, code: complete.body?.code ?? null }).toEqual({ status: 200, code: null });
    expect((await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0].status).toBe('completed');
  });

  test('T7 (SD-B1): Shepherd-only credential acts only where stored Shepherd across REST, MCP and CLI; S1-S5 & acknowledgeShepherd ignored; /guide Connector-only', async () => {
    const taskId = await makeTask('SD-B1 T7');

    // Stored Shepherd Connector with tasks:shepherd (no tasks:write): REST, MCP & CLI /guide and Shepherd acts PASS.
    expect((await rest(shepherd, 'POST', `/tasks/${taskId}/guide`, { content: 'Stored Shepherd guide' })).status).toBe(201);
    expect((await rest(shepherd, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(200);
    expect((await mcp(shepherd, 'relayhall_task_guide', { task: taskId, content: 'MCP guide', idempotencyKey: key() })).isError).toBe(false);
    expect((await cli(shepherd, ['update', taskId, '--effort', 'high'])).code).toBe(0);

    // A shepherd-bound Agent STILL cannot call /guide (ExplicitTaskActionCaps unchanged).
    const boundAgentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'shepherd', 't7 guide cap', $4::jsonb) RETURNING id`,
      [`t7-shep-agent-${tag()}`, shepherd.id, taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const agentCred = await principalService.issueCredential(
      { principalId: boundAgentId, scopes: ['tasks:read', 'tasks:shepherd'], transport: 'any' },
      { principalId: ownerId, handle: 't7', authMethod: 'system' },
    );
    const shepAgentCaller: Caller = {
      id: boundAgentId, label: 't7-shep-agent',
      bearer: { Authorization: `Bearer ${agentCred.fullKey}` }, token: agentCred.fullKey,
    };
    expect((await rest(shepAgentCaller, 'POST', `/tasks/${taskId}/guide`, { content: 'Blocked agent guide' })).status).toBe(403);

    // Grant write+admin to shepherdOther (same Account, NOT stored Shepherd) AND promote a second Account admin with tasks:shepherd-only.
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'task', $2, 'write', $3) ON CONFLICT DO NOTHING`,
      [shepherdOther.id, taskId, ownerId],
    );
    const adminAccId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'admin') RETURNING id`,
      [`t7-admin-${tag()}`],
    )).rows[0].id);
    const adminConnId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', 'user', $2, 't7 admin conn', $3::jsonb) RETURNING id`,
      [`t7-admin-conn-${tag()}`, adminAccId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const adminCred = await principalService.issueCredential(
      { principalId: adminConnId, scopes: ['tasks:read', 'tasks:shepherd'], transport: 'any' },
      { principalId: adminAccId, handle: 't7-admin', authMethod: 'system' },
    );
    const adminShepherdOnly: Caller = {
      id: adminConnId, label: 't7-admin-shep-only',
      bearer: { Authorization: `Bearer ${adminCred.fullKey}` }, token: adminCred.fullKey,
    };
    expect((await mcp(adminShepherdOnly, 'relayhall_brief_compile', { session: true })).isError).toBe(false);

    // Neither shepherdOther (Account owner + write grant) nor adminShepherdOnly (admin role) can act on any Shepherd route, even with acknowledgeShepherd.
    for (const outsider of [shepherdOther, adminShepherdOnly]) {
      expect((await rest(outsider, 'POST', `/tasks/${taskId}/arm`, {})).status).toBe(403);
      expect((await rest(outsider, 'POST', `/tasks/${taskId}/park`, {})).status).toBe(403);
      expect((await rest(outsider, 'POST', `/tasks/${taskId}/rearm`, {})).status).toBe(403);
      expect((await rest(outsider, 'POST', `/tasks/${taskId}/guide`, { content: 'Denied' })).status).toBe(403);
      expect((await rest(outsider, 'POST', `/tasks/${taskId}/recover`, {})).status).toBe(403);
      expect((await rest(outsider, 'POST', `/tasks/${taskId}/release`, {})).status).toBe(403);
      expect((await rest(outsider, 'PATCH', `/tasks/${taskId}`, { effort: 'low' })).status).toBe(403);
      expect((await rest(outsider, 'PATCH', `/tasks/${taskId}`, { effort: 'low', acknowledgeShepherd: true })).status).toBe(403);
      expect((await rest(outsider, 'POST', `/tasks/${taskId}/stream`, { content: 'Denied', eventType: 'guidance' })).status).toBe(403);
      expect((await rest(outsider, 'PATCH', `/tasks/${taskId}/roles`, { verifierPrincipalId: verifier2.id })).status).toBe(403);
      expect((await mcp(outsider, 'relayhall_task_update', { task: taskId, effort: 'low' })).isError).toBe(true);
      expect((await mcp(outsider, 'relayhall_task_guide', { task: taskId, content: 'Denied', idempotencyKey: key() })).isError).toBe(true);
      expect((await mcp(outsider, 'relayhall_task_arm', { task: taskId })).isError).toBe(true);
      expect((await cli(outsider, ['update', taskId, '--effort', 'low'])).code).not.toBe(0);
    }
  });
});
