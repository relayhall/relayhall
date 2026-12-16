/**
 * E1190 S3 (card be301477): the Verifier role profile's Connector must BE the
 * Task's Verifier. TRM Verifier Profile Connector delta v2 (sha 8b2827d4),
 * ratified by the Verifier with conditions K1-K5. Real PostgreSQL 16, the
 * production routers, REST + the real HTTP /mcp ingress + the real
 * `cli/relayhall`.
 *
 * What it proves:
 *   W1/W2  a verifier profile naming Connector X is refused 422
 *          VERIFIER_PROFILE_CONNECTOR_MISMATCH (details.field only, no ids)
 *          against a Connector Verifier that is not X, a person, an Agent, no
 *          Verifier and verification none, on REST, MCP and CLI, with nothing
 *          written; X against Verifier X passes; a Connector-free profile
 *          passes against every Verifier.
 *   W3     card 3402be18 (owner rulings E1254, E1255 "B, profile follows"):
 *          a PERSON's Verifier change through PATCH /tasks/:id/roles (REST,
 *          MCP, CLI), a clear and verification none go through and the stored
 *          Connector profile follows in the same transaction (to the new
 *          Connector Verifier, or cleared for a person / no Verifier; model
 *          and effort kept), answered in warnings[] VERIFIER_PROFILE_FOLLOWED.
 *          An Agent is still refused (K2 field) with the message that a
 *          person can make the change. Change requests keep the refusal.
 *   K3     a Connector Shepherd with no Agent is person-side (the S5 guard's
 *          classification): its change follows; a Shepherd never writes the
 *          Verifier profile (E1212).
 *   B1     the two-connection race, both orders; the follow is atomic (a
 *          concurrent reader never sees the Verifier and profile disagree).
 *   D1/D2  scope default writes and inheritance; a person's default
 *          Verifier change lets that scope's own default profile follow.
 *   K5     connectorPrincipalId is visible exactly to the Task's readers and
 *          cannot be written (REST 400 UNKNOWN_FIELD, MCP schema refusal).
 *   C6     no body or MCP argument can set the internal Blueprint option.
 *   B2     assignTaskRoles propagates the typed refusal inside a caller's
 *          transaction (never 'unavailable').
 *   Census the delta's section 5 R1/R2 read-only queries find exactly the
 *          mismatched rows this suite leaves behind.
 *
 * DESTRUCTIVE: writes principals, credentials, services, projects, tasks and
 * grants. It refuses any non-local or non-disposable database and FAILS -
 * never skips - without one.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';
import { Client } from 'pg';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the Verifier profile Connector proof');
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
  JWT_SECRET: process.env.JWT_SECRET || 'verifier-profile-connector-live-jwt-0123456789',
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
const { taskManagerDB } = require('../services/TaskManagerDB');
const { changeRequestService } = require('../services/ChangeRequestService');
const { VerifierProfileConnectorMismatchError } = require('../services/VerifierProfileConnector');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(300_000);

const CODE = 'VERIFIER_PROFILE_CONNECTOR_MISMATCH';
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `vpc-${crypto.randomUUID()}`;
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const SCOPES = [
  'projects:read', 'projects:write', 'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'services:read', 'services:invoke', 'principals:read', 'personalities:read',
];

interface Caller { id: string; bearer: Record<string, string>; token: string }
interface Answer { status: number; body: any; text: string }
type Plane = 'rest' | 'mcp' | 'cli';
const PLANES: Plane[] = ['rest', 'mcp', 'cli'];

let server: http.Server;
let origin: string;
let ownerId: string;
let ownerCookie: Record<string, string>;
let strangerCookie: Record<string, string>;
let caller: Caller;
let shepherd: Caller;
let pV1: string; let sV1: string;  // Connector V1 and its Service
let pV2: string; let sV2: string;  // Connector V2 and its Service
let personVerifier: string;
const AGENT = 'bound-agent';

async function rest(who: Caller | Record<string, string>, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const auth = 'bearer' in who ? (who as Caller).bearer : who as Record<string, string>;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...auth, ...extra };
  if (method !== 'GET') headers['Idempotency-Key'] = key();
  const res = await fetch(`${origin}${routePath}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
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

async function cli(who: Caller, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, '--token', who.token, '--yes', ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: who.token, RELAYHALL_API_URL: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

/** The refusal is the code, a fixed message and details.field: nothing else, no ids. */
function expectRefusal(a: Answer, field: string): void {
  expect([a.status, a.body?.code, a.body?.details]).toEqual([422, CODE, { field }]);
  expect(Object.keys(a.body).sort()).toEqual(['code', 'details', 'error', 'message', 'success']);
  expect(UUID_ANYWHERE.test(a.text)).toBe(false);
}

/** Profile write on one plane; '' on success, else the refusal text. */
async function writeProfile(plane: Plane, who: Caller, taskId: string, profile: Record<string, unknown>, acknowledgeShepherd = false): Promise<string> {
  const ack = acknowledgeShepherd ? { acknowledgeShepherd: true } : {};
  if (plane === 'rest') {
    const a = await rest(who, 'PATCH', `/tasks/${taskId}`, { roleProfiles: { verifier: profile }, ...ack });
    if (a.status === 200) return '';
    if (a.body?.code === CODE) expectRefusal(a, 'roleProfiles.verifier.serviceId');
    return `${a.status} ${a.body?.code}`;
  }
  if (plane === 'mcp') {
    const a = await mcp(who, 'relayhall_task_update', { task: taskId, roleProfiles: { verifier: profile }, ...ack });
    return a.isError ? a.text : '';
  }
  const alias: Record<string, string> = { serviceId: 'service', descriptorVersion: 'descriptor-version' };
  const pieces = Object.entries(profile).map(([k, v]) => (typeof v === 'number' ? `${alias[k] ?? k}:=${v}` : `${alias[k] ?? k}=${String(v)}`));
  const a = await cli(who, ['update', taskId, '--role-profile', `verifier:${pieces.join(',')}`, ...(acknowledgeShepherd ? ['--acknowledge-shepherd'] : [])]);
  return a.code === 0 ? '' : a.out;
}


/** Everything a refused write must leave untouched. */
async function snapshot(taskId: string): Promise<unknown> {
  const profiles = await pool.query(
    'SELECT role, service_id, model, effort, revision FROM task_role_profiles WHERE task_id = $1 ORDER BY role', [taskId]);
  const task = await pool.query(
    'SELECT verifier_principal_id, verification_none, shepherd_principal_id, updated_at FROM tasks WHERE id = $1', [taskId]);
  const audit = await pool.query('SELECT COUNT(*)::int AS n FROM audit_events WHERE resource_id = $1 AND outcome <> \'denied\'', [taskId]);
  const feed = await pool.query('SELECT COUNT(*)::int AS n FROM feed_events WHERE object_id = $1', [taskId]);
  return { profiles: profiles.rows, task: task.rows[0], audit: audit.rows[0].n, feed: feed.rows[0].n };
}

async function verifierOf(taskId: string): Promise<string | null> {
  const row = (await pool.query('SELECT verifier_principal_id::text AS v FROM tasks WHERE id = $1', [taskId])).rows[0];
  return row?.v ?? null;
}
async function profileServiceOf(taskId: string): Promise<string | null> {
  const row = (await pool.query(`SELECT service_id::text AS s FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'`, [taskId])).rows[0];
  return row?.s ?? null;
}

/** Card 3402be18: the whole stored verifier profile (what follows and what is kept). */
async function verifierProfileOf(taskId: string): Promise<Record<string, unknown> | null> {
  const row = (await pool.query(
    `SELECT service_id::text AS "serviceId", descriptor_version AS "descriptorVersion", unit_ref AS "unitRef",
            options, parameters, model, effort
       FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier'`, [taskId])).rows[0];
  return row ?? null;
}

const FOLLOWED = 'VERIFIER_PROFILE_FOLLOWED';
const AGENT_MESSAGE = "The Verifier role profile's Connector must be the Task's Verifier. An Agent cannot change the Verifier while the profile names a Connector; a person can make this change, and the profile then follows the new Verifier.";

/**
 * Card 3402be18: a Verifier change (or verification none) on one plane, with
 * the answer's VERIFIER_PROFILE_FOLLOWED element when the act succeeded.
 */
async function changeVerifier(plane: Plane, who: Caller | Record<string, string>, taskId: string,
  change: { verifier: string | null } | { verificationNone: true }): Promise<{ ok: boolean; followed: any; text: string }> {
  const body = 'verifier' in change ? { verifierPrincipalId: change.verifier } : { verificationNone: true };
  if (plane === 'rest') {
    const a = await rest(who, 'PATCH', `/tasks/${taskId}/roles`, body);
    if (a.body?.code === CODE) expectRefusal(a, 'verifier' in change ? 'verifierPrincipalId' : 'verificationNone');
    const followed = (a.body?.warnings ?? []).find((w: any) => w?.code === FOLLOWED) ?? null;
    return { ok: a.status === 200, followed, text: a.text };
  }
  if (plane === 'mcp') {
    const a = await mcp(who as Caller, 'relayhall_task_roles_set', { task: taskId, ...body });
    let followed: any = null;
    try { followed = (JSON.parse(a.text)?.warnings ?? []).find((w: any) => w?.code === FOLLOWED) ?? null; } catch { followed = null; }
    return { ok: !a.isError, followed, text: a.text };
  }
  const args = 'verifier' in change
    ? (change.verifier ? ['--verifier', change.verifier] : ['--clear-verifier'])
    : ['--verification-none', 'true'];
  const a = await cli(who as Caller, ['task-roles', taskId, ...args]);
  const line = a.out.split('\n').find((l) => l.startsWith('Verifier profile followed:')) ?? null;
  return { ok: a.code === 0, followed: line, text: a.out };
}

async function makeCredential(principalId: string, scopes: string[], label: string): Promise<Caller> {
  const cred = await principalService.issueCredential(
    { principalId, scopes, transport: 'any' },
    { principalId: ownerId, handle: label, authMethod: 'system' });
  const who: Caller = { id: principalId, bearer: { Authorization: `Bearer ${cred.fullKey}` }, token: cred.fullKey };
  const boot = await mcp(who, 'relayhall_brief_compile', { session: true });
  if (boot.isError) throw new Error(`MCP bootstrap failed for ${label}`);
  return who;
}

async function makeServicePrincipal(parentId: string, handle: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'verifier profile connector', $3::jsonb) RETURNING id`,
    [handle, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
}

async function makeConnectorService(label: string, principalId: string): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 1)`, [id, `vpc-${label}-${tag()}`, principalId]);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    // Card 9b761f09: the 'review' unit is written onto the Verifier's profile below, so it carries the verifier
    // mark. Since v3.8 X4 (E1367, "A, for everyone") a unit with no mark is a worker's unit only and a verifier
    // profile naming it answers 422 UNIT_ROLE_NOT_ALLOWED.
    [id, JSON.stringify({ options: [], units: [{ unitRef: 'review', roles: ['verifier'] }] }), 'c'.repeat(64)]);
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id)
     VALUES ($1, TRUE, 'everyone', $2)
     ON CONFLICT (service_id) DO UPDATE SET is_enabled = TRUE, audience_mode = 'everyone'`,
    [id, ownerId]);
  return id;
}

async function grantRows(granteeId: string, resourceType: string, resourceId: string, verbs: string[]): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [granteeId, resourceType, resourceId, verb, ownerId]);
  }
}

async function newProject(defaultVerifier: string | null, phaseDefault: string | null = null): Promise<{ projectId: string; phaseId: string }> {
  const project = await rest(ownerCookie, 'POST', '/projects', { name: `VPC ${tag()}` });
  expect(project.status).toBe(201);
  const projectId = String(project.body.project.id);
  const phase = await rest(ownerCookie, 'POST', '/phases', { projectId, name: `VPC phase ${tag()}` });
  expect(phase.status).toBe(201);
  const phaseId = String(phase.body.phase.id);
  // Fixture state (the defaults' own doors are exercised in D1).
  await pool.query('UPDATE projects SET default_verifier_principal_id = $2 WHERE id = $1', [projectId, defaultVerifier]);
  await pool.query('UPDATE phases SET default_verifier_principal_id = $2 WHERE id = $1', [phaseId, phaseDefault]);
  return { projectId, phaseId };
}

/** A Task created by the caller over REST; its Verifier is set by fixture SQL (the matrix input). */
async function taskWithVerifier(projectId: string, verifier: string | null, none = false): Promise<string> {
  const a = await rest(caller, 'POST', '/tasks', { title: `VPC task ${tag()}`, project: projectId });
  expect(a.status).toBe(201);
  const id = String(a.body.task.id);
  let holder = verifier;
  if (verifier === AGENT) {
    // An Agent is always Task-bound (principals_agent_shape): one bound to this Task, under Connector V1.
    holder = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, purpose, own_expression)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'verifier profile connector', $4::jsonb) RETURNING id`,
      [`vpc-agent-${tag()}`, pV1, id, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  }
  await pool.query(
    `UPDATE tasks SET verifier_principal_id = $2, verification_none = $3, shepherd_principal_id = $4,
            verification_none_set_by = CASE WHEN $3 THEN $5::uuid END,
            verification_none_set_at = CASE WHEN $3 THEN clock_timestamp() END,
            verification_none_basis = CASE WHEN $3 THEN 'account-control' END
      WHERE id = $1`,
    [id, holder, none, caller.id, ownerId]);
  return id;
}

/** A legacy row: a verifier profile written before S3, by fixture SQL. */
async function legacyProfile(taskId: string, serviceId: string, model = 'legacy-model'): Promise<void> {
  await pool.query(
    `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, model)
     VALUES ($1, 'verifier', $2, 1, $3)
     ON CONFLICT (task_id, role) DO UPDATE SET service_id = EXCLUDED.service_id, descriptor_version = 1, model = EXCLUDED.model`,
    [taskId, serviceId, model]);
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

  const handle = `vpc-owner-${tag()}`;
  ownerId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [handle])).rows[0].id);
  ownerCookie = { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ownerId })).token}` };
  const strangerId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [`${handle}-stranger`])).rows[0].id);
  strangerCookie = { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: strangerId })).token}` };

  caller = await makeCredential(await makeServicePrincipal(ownerId, `${handle}-conn`), SCOPES, 'caller');
  // A pure Shepherd: a Connector under ANOTHER Account, so its only standing on a Task is the Shepherd role.
  const shepherdAccount = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [`${handle}-shep-account`])).rows[0].id);
  shepherd = await makeCredential(await makeServicePrincipal(shepherdAccount, `${handle}-shep`),
    ['tasks:read', 'tasks:shepherd', 'principals:read'], 'shepherd');

  pV1 = await makeServicePrincipal(ownerId, `${handle}-v1`);
  sV1 = await makeConnectorService('v1', pV1);
  pV2 = await makeServicePrincipal(ownerId, `${handle}-v2`);
  sV2 = await makeConnectorService('v2', pV2);
  for (const p of [pV1, pV2]) {
    await principalService.issueCredential({ principalId: p, scopes: ['tasks:read', 'tasks:write'], transport: 'any' },
      { principalId: ownerId, handle: 'verifier', authMethod: 'system' });
  }
  for (const svc of [sV1, sV2]) for (const who of [ownerId, caller.id]) await grantRows(who, 'service', svc, ['read', 'invoke']);
  personVerifier = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'user') RETURNING id`,
    [`${handle}-person`])).rows[0].id);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('W1/W2: a verifier profile must name the Task\'s Verifier', () => {
  test('refusal matrix on REST, MCP and CLI; nothing written', async () => {
    const { projectId } = await newProject(null);
    const states: Array<[string, string | null, boolean]> = [
      ['connector V2', pV2, false], ['person', personVerifier, false], ['agent', AGENT, false],
      ['none set', null, false], ['verification none', null, true],
    ];
    for (const [label, verifier, none] of states) {
      for (const plane of PLANES) {
        const t = await taskWithVerifier(projectId, verifier, none);
        const before = await snapshot(t);
        const answer = await writeProfile(plane, caller, t, { serviceId: sV1, descriptorVersion: 1, model: 'm' });
        expect({ label, plane, refused: answer.includes(CODE) }).toEqual({ label, plane, refused: true });
        expect(await snapshot(t)).toEqual(before);
        // A Connector-free profile passes against every Verifier.
        expect({ label, plane, answer: await writeProfile(plane, caller, t, { model: `free-${plane}` }) })
          .toEqual({ label, plane, answer: '' });
        expect(await profileServiceOf(t)).toBeNull();
      }
    }
    // X against Verifier X passes on every plane.
    for (const plane of PLANES) {
      const t = await taskWithVerifier(projectId, pV1);
      expect(await writeProfile(plane, caller, t, { serviceId: sV1, descriptorVersion: 1, model: 'ok' })).toBe('');
      expect(await profileServiceOf(t)).toBe(sV1);
    }
  });

  test('W1: POST /tasks with a contradicting verifier profile creates nothing (REST, MCP, CLI); a matching one is created', async () => {
    const { projectId } = await newProject(pV1);
    const title = `VPC create ${tag()}`;
    const a = await rest(caller, 'POST', '/tasks', { title, project: projectId, roleProfiles: { verifier: { serviceId: sV2, descriptorVersion: 1 } } });
    expectRefusal(a, 'roleProfiles.verifier.serviceId');
    const m = await mcp(caller, 'relayhall_task_create', { idempotencyKey: key(), title, project: projectId, roleProfiles: { verifier: { serviceId: sV2 } } });
    expect([m.isError, m.text.includes(CODE)]).toEqual([true, true]);
    const c = await cli(caller, ['create', title, '--project', projectId, '--no-subtasks', '--role-profile', `verifier:service=${sV2}`]);
    expect([c.code !== 0, c.out.includes(CODE)]).toEqual([true, true]);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1', [title])).rows[0].n)).toBe(0);
    // Verification none at create: no Verifier, so a Connector profile cannot match.
    const none = await rest(ownerCookie, 'POST', '/tasks', { title, project: projectId, verificationNone: true, roleProfiles: { verifier: { serviceId: sV1, descriptorVersion: 1 } } });
    expectRefusal(none, 'roleProfiles.verifier.serviceId');
    const okTask = await rest(caller, 'POST', '/tasks', { title, project: projectId, roleProfiles: { verifier: { serviceId: sV1, descriptorVersion: 1 } } });
    expect(okTask.status).toBe(201);
    expect(okTask.body.task.verifierPrincipalId).toBe(pV1);
    expect(okTask.body.task.roleProfiles.verifier.serviceId).toBe(sV1);
  });
});

describe('W3 and K2/K3: a Verifier change and the stored profile (card 3402be18: a person\'s change, the profile follows)', () => {
  // Card 3402be18 repair BY NAME: was "REST, MCP and CLI Verifier changes are refused with nothing written;
  // unchanged and unrelated writes pass". The owner (REST) and the owner's Connector with no Agent (MCP, CLI)
  // are person-side under E1255, so the change goes through and the profile follows.
  test('a person\'s Connector-to-Connector Verifier change on REST, MCP and CLI: the profile follows, model and effort kept; unchanged writes pass', async () => {
    // Project default V1, Phase default V2: over MCP a Verifier may only be a default (Q3 B).
    const { projectId } = await newProject(pV1, pV2);
    for (const plane of PLANES) {
      const t = await taskWithVerifier(projectId, pV1);
      expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1, model: 'kept-model', effort: 'high' })).toBe('');
      const answer = await changeVerifier(plane, plane === 'rest' ? ownerCookie : caller, t, { verifier: pV2 });
      expect({ plane, ok: answer.ok }).toEqual({ plane, ok: true });
      expect({ plane, verifier: await verifierOf(t), profile: await verifierProfileOf(t) }).toEqual({
        plane, verifier: pV2,
        profile: { serviceId: sV2, descriptorVersion: 1, unitRef: null, options: {}, parameters: {}, model: 'kept-model', effort: 'high' },
      });
      if (plane === 'cli') {
        expect(answer.followed).toContain('Model and effort were kept unchanged.');
      } else {
        expect({ plane, followed: answer.followed }).toEqual({ plane, followed: {
          code: FOLLOWED, scope: 'task', action: 'followed', serviceId: sV2, descriptorVersion: 1, previousServiceId: sV1,
          changed: ['serviceId', 'descriptorVersion', 'unitRef', 'options', 'parameters'],
          kept: ['model', 'effort', 'personalityId'], message: expect.stringContaining('Model and effort were kept unchanged.'),
        } });
      }
      // The same Verifier again is not a change, and nothing follows.
      const again = await changeVerifier('rest', ownerCookie, t, { verifier: pV2 });
      expect([again.ok, again.followed]).toEqual([true, null]);
    }
  });

  test('a person\'s Connector-to-person Verifier change on REST, MCP and CLI: the profile\'s Connector is cleared', async () => {
    // Over MCP the person must be a default: the Phase default is the person.
    const { projectId } = await newProject(pV1, personVerifier);
    for (const plane of PLANES) {
      const t = await taskWithVerifier(projectId, pV1);
      expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1, unitRef: 'review', model: 'kept-model', effort: 'low' })).toBe('');
      const answer = await changeVerifier(plane, plane === 'rest' ? ownerCookie : caller, t, { verifier: personVerifier });
      expect({ plane, ok: answer.ok }).toEqual({ plane, ok: true });
      expect({ plane, verifier: await verifierOf(t), profile: await verifierProfileOf(t) }).toEqual({
        plane, verifier: personVerifier,
        profile: { serviceId: null, descriptorVersion: null, unitRef: null, options: {}, parameters: {}, model: 'kept-model', effort: 'low' },
      });
      if (plane === 'cli') expect(answer.followed).toContain('parameters were cleared');
      else expect({ plane, action: answer.followed?.action, serviceId: answer.followed?.serviceId }).toEqual({ plane, action: 'cleared', serviceId: null });
    }
  });

  // Card 3402be18 repair BY NAME: was "clearing the Verifier and verification none are refused (K2 field), on a
  // legacy row too; unrelated writes pass". A person's clear and verification none now clear the profile's
  // Connector; the change-request path (taskRoleProblem) keeps the S3 refusal (not extended by this card).
  test('a person\'s clear and verification none clear the profile\'s Connector, on a legacy row too; change requests keep the refusal; unrelated writes pass', async () => {
    const { projectId } = await newProject(null);
    const t = await taskWithVerifier(projectId, pV1);
    expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1, model: 'm' })).toBe('');
    const clear = await changeVerifier('rest', ownerCookie, t, { verifier: null });
    expect([clear.ok, clear.followed?.action]).toEqual([true, 'cleared']);
    expect([await verifierOf(t), await profileServiceOf(t), (await verifierProfileOf(t))?.model]).toEqual([null, null, 'm']);

    const n = await taskWithVerifier(projectId, pV1);
    expect(await writeProfile('rest', caller, n, { serviceId: sV1, descriptorVersion: 1 })).toBe('');
    const none = await changeVerifier('rest', ownerCookie, n, { verificationNone: true });
    expect([none.ok, none.followed?.action]).toEqual([true, 'cleared']);
    expect([await verifierOf(n), await profileServiceOf(n)]).toEqual([null, null]);
    expect((await pool.query('SELECT verification_none FROM tasks WHERE id = $1', [n])).rows[0].verification_none).toBe(true);

    // A legacy row (no Verifier, a Connector profile): verification none clears the Connector too.
    const legacy = await taskWithVerifier(projectId, null);
    await legacyProfile(legacy, sV2);
    expect(await changeRequestService.taskRoleProblem(pool, legacy, { verificationNone: true }))
      .toMatchObject({ status: 422, code: CODE });
    expect(await changeRequestService.taskRoleProblem(pool, legacy, { verifierPrincipalId: pV1 }))
      .toMatchObject({ status: 422, code: CODE });
    const legacyNone = await changeVerifier('rest', ownerCookie, legacy, { verificationNone: true });
    expect([legacyNone.ok, legacyNone.followed?.action, await profileServiceOf(legacy)]).toEqual([true, 'cleared', null]);

    // Unrelated writes on a legacy mismatched row are never refused, and do not repair it.
    const drifted = await taskWithVerifier(projectId, pV2);
    await legacyProfile(drifted, sV1);
    expect((await rest(caller, 'PATCH', `/tasks/${drifted}`, { notes: 'unrelated' })).status).toBe(200);
    expect((await rest(caller, 'PATCH', `/tasks/${drifted}`, { roleProfiles: { implementer: { effort: 'high' } } })).status).toBe(200);
    const same = await changeVerifier('rest', ownerCookie, drifted, { verifier: pV2 });
    expect([same.ok, same.followed, await profileServiceOf(drifted)]).toEqual([true, null, sV1]);
  });

  // Card 3402be18 repair BY NAME: was "K3: a Shepherd may set the Verifier only to the profile's Connector; the
  // owner needs the clear-first step too". The Shepherd here is a Connector acting with no Agent: person-side
  // under the S5 classification (roleProfileEditGuard: only acting.kind 'agent' is restricted), so its change
  // follows; the owner no longer needs the clear-first step. E1212 (a Shepherd never writes the profile) stands.
  test('K3: a Connector Shepherd with no Agent is person-side: its Verifier change follows; it still never writes the Verifier profile', async () => {
    const { projectId } = await newProject(null);
    // Legacy row: Verifier V2, profile names V1. The Shepherd is the dedicated Shepherd connector.
    const t = await taskWithVerifier(projectId, pV2);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [t, shepherd.id]);
    await legacyProfile(t, sV1);
    const toPerson = await changeVerifier('rest', shepherd, t, { verifier: personVerifier });
    expect([toPerson.ok, toPerson.followed?.action]).toEqual([true, 'cleared']);
    expect([await verifierOf(t), await profileServiceOf(t)]).toEqual([personVerifier, null]);
    // With a Connector-free profile the Shepherd's ratified Q1 B power is untouched and nothing follows.
    const free = await taskWithVerifier(projectId, pV2);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [free, shepherd.id]);
    expect(await writeProfile('rest', caller, free, { model: 'free-model' }, true)).toBe('');
    const freeChange = await changeVerifier('rest', shepherd, free, { verifier: personVerifier });
    expect([freeChange.ok, freeChange.followed, await verifierOf(free)]).toEqual([true, null, personVerifier]);
    // E1212: a Shepherd never writes the Verifier profile (not even to clear its Connector).
    const held = await taskWithVerifier(projectId, pV1);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [held, shepherd.id]);
    await legacyProfile(held, sV1);
    const shepWrite = await rest(shepherd, 'PATCH', `/tasks/${held}`, { roleProfiles: { verifier: { model: 'x' } } });
    expect(shepWrite.status).not.toBe(200);
    expect(await profileServiceOf(held)).toBe(sV1);
    // The owner's change follows directly (no clear-first step).
    const owner = await changeVerifier('rest', ownerCookie, held, { verifier: pV2 });
    expect([owner.ok, await verifierOf(held), await profileServiceOf(held)]).toEqual([true, pV2, sV2]);
  });
});

describe('B1: the two-connection race', () => {
  async function waitForLockWaiters(n: number): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      const r = await pool.query(
        `SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (r.rows[0].n >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`expected ${n} lock waiters`);
  }

  async function race(firstIsProfile: boolean): Promise<{
    profile: Answer;
    roles: Answer;
    verifier: string | null;
    service: string | null;
    secondSettledBeforeCommit: boolean;
    preCommitService: string | null;
  }> {
    const { projectId } = await newProject(null);
    const t = await taskWithVerifier(projectId, pV1);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [t]);
      const profileCall = () => rest(caller, 'PATCH', `/tasks/${t}`, { roleProfiles: { verifier: { serviceId: sV1, descriptorVersion: 1 } } });
      const rolesCall = () => rest(ownerCookie, 'PATCH', `/tasks/${t}/roles`, { verifierPrincipalId: pV2 });
      const first = firstIsProfile ? profileCall() : rolesCall();
      await waitForLockWaiters(1);
      let secondSettled = false;
      const second = (firstIsProfile ? rolesCall() : profileCall()).then((answer) => {
        secondSettled = true;
        return answer;
      });
      await waitForLockWaiters(2);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const secondSettledBeforeCommit = secondSettled;
      const preCommitService = await profileServiceOf(t);
      await holder.query('COMMIT');
      const [a, b] = await Promise.all([first, second]);
      const [profile, roles] = firstIsProfile ? [a, b] : [b, a];
      return {
        profile,
        roles,
        verifier: await verifierOf(t),
        service: await profileServiceOf(t),
        secondSettledBeforeCommit,
        preCommitService,
      };
    } finally {
      await holder.end();
    }
  }

  // Card 3402be18 repair BY NAME: was "profile first: the Verifier change waits on the row lock and is refused".
  // The owner's change now reads the committed profile under the lock and lets it follow.
  test('profile first: the Verifier change waits on the row lock, then the profile follows it', async () => {
    const r = await race(true);
    expect(r.secondSettledBeforeCommit).toBe(false);
    expect(r.preCommitService).toBeNull();
    expect(r.profile.status).toBe(200);
    expect(r.roles.status).toBe(200);
    expect(r.roles.body.warnings).toEqual([expect.objectContaining({ code: FOLLOWED, action: 'followed', serviceId: sV2 })]);
    expect([r.verifier, r.service]).toEqual([pV2, sV2]);
  });

  test('card 3402be18 atomicity: while the follow waits, a concurrent reader never sees the Verifier and profile disagree', async () => {
    const { projectId } = await newProject(null);
    const t = await taskWithVerifier(projectId, pV1);
    expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1 })).toBe('');
    // Hold the verifier PROFILE row, not the Task row: the roles act takes the Task lock, writes the Verifier,
    // then blocks on the profile row. A follow outside that transaction would already have committed the new
    // Verifier beside the old profile here.
    const holder = new Client({ connectionString: url });
    await holder.connect();
    const consistent = `SELECT t.verifier_principal_id::text AS v, s.principal_id::text AS p
                          FROM tasks t JOIN task_role_profiles trp ON trp.task_id = t.id AND trp.role = 'verifier'
                          LEFT JOIN services s ON s.id = trp.service_id WHERE t.id = $1`;
    let roles: Promise<Answer> | null = null;
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM task_role_profiles WHERE task_id = $1 AND role = 'verifier' FOR UPDATE`, [t]);
      roles = rest(ownerCookie, 'PATCH', `/tasks/${t}/roles`, { verifierPrincipalId: pV2 });
      await waitForLockWaiters(1);
      for (let i = 0; i < 5; i += 1) {
        const seen = (await pool.query(consistent, [t])).rows[0];
        expect(seen).toEqual({ v: pV1, p: pV1 });
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await holder.query('COMMIT');
    } finally {
      await holder.end();
    }
    const answer = await roles!;
    expect(answer.status).toBe(200);
    expect((await pool.query(consistent, [t])).rows[0]).toEqual({ v: pV2, p: pV2 });
  });

  test('Verifier change first: the profile write reads the new Verifier under the lock and is refused', async () => {
    const r = await race(false);
    expect(r.secondSettledBeforeCommit).toBe(false);
    expect(r.preCommitService).toBeNull();
    expect(r.roles.status).toBe(200);
    expectRefusal(r.profile, 'roleProfiles.verifier.serviceId');
    expect([r.verifier, r.service]).toEqual([pV2, null]);
  });

  test('behavioural race (2087445): concurrent profile and non-follow Verifier writes serialize cleanly — one wins, the other loses 422, zero contradictory state', async () => {
    const { projectId } = await newProject(null);
    const t = await taskWithVerifier(projectId, pV1);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [t]);
      const profilePromise = rest(caller, 'PATCH', `/tasks/${t}`, {
        roleProfiles: { verifier: { serviceId: sV1, descriptorVersion: 1 } },
      });
      await waitForLockWaiters(1);
      // Queue a non-follow assignTaskRoles write (change-request / bulk / Blueprint shape) concurrently.
      // Without K1's `FOR UPDATE` on tasks, assignTaskRoles would read verifier=pV1 + empty profile before
      // profilePromise commits sV1, then overwrite verifier=pV2 leaving contradictory (pV2, sV1).
      const rolesPromise = taskManagerDB.assignTaskRoles(t, { verifierPrincipalId: pV2 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await holder.query('COMMIT');
      const [profileAns, rolesRes] = await Promise.allSettled([profilePromise, rolesPromise]);
      expect(profileAns.status).toBe('fulfilled');
      expect((profileAns as PromiseFulfilledResult<Answer>).value.status).toBe(200);
      expect(rolesRes.status).toBe('rejected');
      expect((rolesRes as PromiseRejectedResult).reason).toMatchObject({ status: 422, code: CODE, field: 'verifierPrincipalId' });
      expect([await verifierOf(t), await profileServiceOf(t)]).toEqual([pV1, sV1]);
    } finally {
      await holder.end();
    }
  });
});

describe('D1/D2: scope defaults and inheritance', () => {
  async function revision(table: 'projects' | 'phases', id: string): Promise<string> {
    return String((await pool.query(`SELECT revision FROM ${table} WHERE id = $1`, [id])).rows[0].revision);
  }

  // Card 3402be18 repair BY NAME: was "D1: the scope default verifier profile and the default Verifier cannot
  // contradict each other". The direct profile write is still refused; a person's default Verifier change now
  // lets that scope's own default profile follow instead of being refused.
  test('D1: a contradicting default profile write is refused; a person\'s default Verifier change lets the scope\'s own profile follow', async () => {
    const { projectId, phaseId } = await newProject(pV1);
    const put = (target: string, body: unknown, rev: string) =>
      rest(ownerCookie, 'PUT', `/${target}/default-role-profiles/verifier`, body, { 'If-Match': rev });
    expectRefusal(await put(`projects/${projectId}`, { serviceId: sV2, descriptorVersion: 1 }, await revision('projects', projectId)),
      'defaultRoleProfiles.verifier.serviceId');
    expect((await put(`projects/${projectId}`, { serviceId: sV1, descriptorVersion: 1, model: 'def' }, await revision('projects', projectId))).status).toBe(200);
    // The Phase without its own default inherits the Project's V1.
    expect((await put(`phases/${phaseId}`, { serviceId: sV1, descriptorVersion: 1 }, await revision('phases', phaseId))).status).toBe(200);
    // Card 3402be18 (E1255): a person changing the Project default Verifier (the direct door is a login
    // session) lets the Project's OWN default verifier profile follow, in the same transaction; model kept.
    const dv = await rest(ownerCookie, 'PUT', `/projects/${projectId}/default-verifier`, { principalId: pV2 },
      { 'If-Match': await revision('projects', projectId) });
    expect(dv.status).toBe(200);
    expect(dv.body.warnings).toEqual([expect.objectContaining({ code: FOLLOWED, scope: 'project', action: 'followed', serviceId: sV2, previousServiceId: sV1 })]);
    expect((await pool.query('SELECT default_verifier_principal_id::text AS v FROM projects WHERE id = $1', [projectId])).rows[0].v).toBe(pV2);
    const defaults = async (scope: string, id: string) => (await pool.query(
      `SELECT service_id::text AS s, model FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2 AND role = 'verifier'`,
      [scope, id])).rows[0];
    expect(await defaults('project', projectId)).toEqual({ s: sV2, model: 'def' });
    // Reported, not extended: S3 never checked a Phase profile that inherits the Project default, so the
    // Phase's own profile is left as it is (an inherited create copies model/effort only and warns, D2).
    expect(await defaults('phase', phaseId)).toEqual({ s: sV1, model: null });
    // The Phase default Verifier set to a person: the Phase's own profile Connector is cleared.
    const pv = await rest(ownerCookie, 'PUT', `/phases/${phaseId}/default-verifier`, { principalId: personVerifier },
      { 'If-Match': await revision('phases', phaseId) });
    expect(pv.status).toBe(200);
    expect(pv.body.warnings).toEqual([expect.objectContaining({ code: FOLLOWED, scope: 'phase', action: 'cleared', serviceId: null })]);
    expect(await defaults('phase', phaseId)).toEqual({ s: null, model: null });
    // The mismatch rule still stands for direct default profile writes.
    expectRefusal(await put(`projects/${projectId}`, { serviceId: sV1, descriptorVersion: 1 }, await revision('projects', projectId)),
      'defaultRoleProfiles.verifier.serviceId');
  });

  test('D2: an inherited default whose Connector is not the Verifier keeps model/effort, drops the Connector and warns', async () => {
    const { projectId, phaseId } = await newProject(pV1, pV2);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, model, effort)
       VALUES ('project', $1, 'verifier', $2, 1, 'inherited-model', 'high')`, [projectId, sV1]);
    // In the Phase the Verifier is V2 (Phase default) while the profile comes from the Project (V1).
    const inPhase = await rest(caller, 'POST', '/tasks', { title: `VPC d2 ${tag()}`, project: projectId, phaseId });
    expect(inPhase.status).toBe(201);
    expect(inPhase.body.task.verifierPrincipalId).toBe(pV2);
    expect(inPhase.body.task.roleProfiles.verifier).toMatchObject({ serviceId: null, model: 'inherited-model', effort: 'high' });
    const warning = (inPhase.body.warnings ?? []).find((w: any) => w.code === 'DEFAULT_VERIFIER_PROFILE_MISMATCH');
    expect(warning).toMatchObject({ source: 'inherited-project' });
    expect(UUID_ANYWHERE.test(JSON.stringify(warning))).toBe(false);
    // Outside the Phase the Verifier is V1: the Connector is copied whole.
    const inProject = await rest(caller, 'POST', '/tasks', { title: `VPC d2b ${tag()}`, project: projectId });
    expect(inProject.body.task.roleProfiles.verifier).toMatchObject({ serviceId: sV1, connectorPrincipalId: pV1 });
    expect((inProject.body.warnings ?? []).some((w: any) => w.code === 'DEFAULT_VERIFIER_PROFILE_MISMATCH')).toBe(false);
  });

  test('C6: no request body or MCP argument can set the internal Blueprint option', async () => {
    const { projectId } = await newProject(pV1);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version)
       VALUES ('project', $1, 'verifier', $2, 1)`, [projectId, sV1]);
    for (const extra of [{ skipInheritedVerifierConnector: true }, { internal: { skipInheritedVerifierConnector: true } }]) {
      const a = await rest(caller, 'POST', '/tasks', { title: `VPC c6 ${tag()}`, project: projectId, ...extra });
      expect(a.status).toBe(201);
      expect(a.body.task.roleProfiles.verifier.serviceId).toBe(sV1);
    }
    const m = await mcp(caller, 'relayhall_task_create', { idempotencyKey: key(), title: `VPC c6m ${tag()}`, project: projectId, skipInheritedVerifierConnector: true });
    if (!m.isError) {
      const id = /full id: ([0-9a-f-]{36})/.exec(m.text)![1];
      expect(await profileServiceOf(id)).toBe(sV1);
    }
  });

  test('C1 (V-62): at the createTask seam itself, data.skipInheritedVerifierConnector is never honoured; only the trailing argument is', async () => {
    const { projectId } = await newProject(pV1);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version)
       VALUES ('project', $1, 'verifier', $2, 1)`, [projectId, sV1]);
    const real = taskManagerDB.createTask.bind(taskManagerDB);
    // Direct call: the data carries the key and the trailing argument is absent.
    let spy = jest.spyOn(taskManagerDB, 'createTask').mockImplementation(
      (...args: any[]) => real({ ...args[0], skipInheritedVerifierConnector: true }, args[1], args[2], args[3], args[4]));
    let created: Answer;
    try {
      created = await rest(caller, 'POST', '/tasks', { title: `VPC c1 ${tag()}`, project: projectId });
    } finally {
      spy.mockRestore();
    }
    expect(created.status).toBe(201);
    expect(created.body.task.verifierPrincipalId).toBe(pV1);
    expect(created.body.task.roleProfiles.verifier.serviceId).toBe(sV1);
    // Positive control: the trailing argument alone drops the Connector.
    spy = jest.spyOn(taskManagerDB, 'createTask').mockImplementation(
      (...args: any[]) => real(args[0], args[1], args[2], args[3], args[4], { skipInheritedVerifierConnector: true }));
    let control: Answer;
    try {
      control = await rest(caller, 'POST', '/tasks', { title: `VPC c1c ${tag()}`, project: projectId });
    } finally {
      spy.mockRestore();
    }
    expect(control.status).toBe(201);
    expect(control.body.task.roleProfiles.verifier.serviceId).toBeNull();
  });

  test('the create default never raises the refusal: an inherited default Verifier beside a contradicting default profile is set and warned', async () => {
    const { projectId } = await newProject(pV1);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, model)
       VALUES ('project', $1, 'verifier', $2, 1, 'kept')`, [projectId, sV2]);
    const a = await rest(caller, 'POST', '/tasks', { title: `VPC default ${tag()}`, project: projectId });
    expect(a.status).toBe(201);
    expect([a.body.task.verifierPrincipalId, a.body.task.verifierSource]).toEqual([pV1, 'inherited-project']);
    expect(a.body.task.roleProfiles.verifier).toMatchObject({ serviceId: null, model: 'kept' });
    expect((a.body.warnings ?? []).map((w: any) => w.code)).toEqual(expect.arrayContaining(['DEFAULT_VERIFIER_PROFILE_MISMATCH']));
    expect((a.body.warnings ?? []).map((w: any) => w.code)).not.toContain('DEFAULT_VERIFIER_UNUSABLE');
  });
});

describe('K5: connectorPrincipalId', () => {
  test('visible exactly to the Task\'s readers; never writable (REST 400 UNKNOWN_FIELD, MCP schema refusal)', async () => {
    const { projectId } = await newProject(null);
    const t = await taskWithVerifier(projectId, pV1);
    expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1 })).toBe('');
    const read = await rest(caller, 'GET', `/tasks/${t}`);
    expect(read.body.task.roleProfiles.verifier.connectorPrincipalId).toBe(pV1);
    const mcpRead = await mcp(caller, 'relayhall_task_get', { task: t, response_format: 'detailed' });
    expect(JSON.parse(mcpRead.text).task.roleProfiles.verifier.connectorPrincipalId).toBe(pV1);
    const cliRead = await cli(caller, ['get', t]);
    expect(cliRead.code).toBe(0);
    expect(cliRead.out).toContain(`verifier: service ${sV1} v1, connector principal ${pV1}`);
    // A principal who cannot read the Task learns nothing (concealed as not found).
    const hidden = await rest(strangerCookie, 'GET', `/tasks/${t}`);
    expect(hidden.status).toBe(404);
    expect(hidden.text.includes(pV1)).toBe(false);
    // Never writable.
    const before = await snapshot(t);
    const w = await rest(caller, 'PATCH', `/tasks/${t}`, { roleProfiles: { verifier: { serviceId: sV1, connectorPrincipalId: pV2 } } });
    expect([w.status, w.body?.code]).toEqual([400, 'UNKNOWN_FIELD']);
    const wm = await mcp(caller, 'relayhall_task_update', { task: t, roleProfiles: { verifier: { serviceId: sV1, connectorPrincipalId: pV2 } } });
    expect(wm.isError).toBe(true);
    expect(await snapshot(t)).toEqual(before);
  });
});

describe('B2: the typed refusal propagates through assignTaskRoles inside a caller transaction', () => {
  test('a caller-held transaction (bulk / change request / Blueprint shape) receives the error, never "unavailable"', async () => {
    const { projectId } = await newProject(null);
    const t = await taskWithVerifier(projectId, pV1);
    expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1 })).toBe('');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const actor = { principalId: ownerId, handle: 'owner', authMethod: 'system' as const };
      await expect(taskManagerDB.assignTaskRoles(t, { verifierPrincipalId: pV2 }, actor,
        { client, source: 'ordinary', actor, afterCommit: () => undefined }))
        .rejects.toBeInstanceOf(VerifierProfileConnectorMismatchError);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    // Without a transaction the same refusal also propagates.
    await expect(taskManagerDB.assignTaskRoles(t, { verifierPrincipalId: pV2 }))
      .rejects.toMatchObject({ status: 422, code: CODE, field: 'verifierPrincipalId' });
    expect(await verifierOf(t)).toBe(pV1);
  });
});

describe('card 3402be18: an Agent is still refused (E1212), told that a person can make the change (E1254)', () => {
  /** An Agent bound to `taskId` in `role`, minted under `parent`, with a live credential and Task rows. */
  async function agentOn(taskId: string, parent: string, role: 'implementer' | 'shepherd' | null, scopes: string[]): Promise<Caller> {
    const agentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, legacy_identity, own_expression)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4, FALSE, $5::jsonb) RETURNING id`,
      [`vpc-${role}-agent-${tag()}`, parent, taskId, role, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
    const agent = await makeCredential(agentId, scopes, `${role}-agent`);
    await grantRows(agentId, 'task', taskId, ['read', 'write']);
    return agent;
  }

  test('an Agent that is the Task\'s Shepherd, on REST, MCP and CLI: its Verifier change is refused with the new message, nothing written', async () => {
    // Over MCP a Verifier may only be a default: Project default V1, Phase default V2.
    const { projectId } = await newProject(pV1, pV2);
    for (const plane of PLANES) {
      const t = await taskWithVerifier(projectId, pV1);
      expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1, model: 'm' })).toBe('');
      // An Agent bound to this Task with no bound role (V-57 C1), holding the Shepherd role itself: the
      // roles route admits it (the Shepherd arm), so the act reaches the S3 rule under the row lock.
      const agent = await agentOn(t, caller.id, null, ['tasks:read', 'tasks:write', 'principals:read']);
      await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [t, agent.id]);
      const before = await snapshot(t);
      const answer = await changeVerifier(plane, agent, t, { verifier: pV2 });
      expect({ plane, ok: answer.ok, code: answer.text.includes(CODE), message: answer.text.includes(AGENT_MESSAGE) })
        .toEqual({ plane, ok: false, code: true, message: true });
      if (plane === 'rest') {
        const body = JSON.parse(answer.text);
        expect([body.details, UUID_ANYWHERE.test(answer.text)]).toEqual([{ field: 'verifierPrincipalId' }, false]);
      }
      expect(await snapshot(t)).toEqual(before);
      // Its clear and verification none never reach the rule: refused earlier, as before (owner/admin
      // authority; the setter basis refuses every Agent). Nothing written either way.
      for (const change of [{ verifier: null }, { verificationNone: true as const }]) {
        const refused = await changeVerifier(plane, agent, t, change);
        expect({ plane, change, ok: refused.ok, followed: refused.followed }).toEqual({ plane, change, ok: false, followed: null });
      }
      expect(await snapshot(t)).toEqual(before);
    }
  });

  test('a Shepherd\'s Agent (a Shepherd run) never reaches the roles act: refused by its run cap as before, nothing written', async () => {
    const { projectId } = await newProject(pV1, pV2);
    const t = await taskWithVerifier(projectId, pV1);
    await pool.query('UPDATE tasks SET shepherd_principal_id = $2 WHERE id = $1', [t, shepherd.id]);
    expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1 }, true)).toBe('');
    const run = await agentOn(t, shepherd.id, 'shepherd', ['tasks:read', 'tasks:shepherd', 'principals:read']);
    const before = await snapshot(t);
    for (const plane of PLANES) {
      const answer = await changeVerifier(plane, run, t, { verifier: pV2 });
      expect({ plane, ok: answer.ok, followed: answer.followed }).toEqual({ plane, ok: false, followed: null });
    }
    expect(await snapshot(t)).toEqual(before);
  });

  test('the person-side answer never reaches an Agent: the seam refuses an Agent follow request', async () => {
    const { projectId } = await newProject(null);
    const t = await taskWithVerifier(projectId, pV1);
    expect(await writeProfile('rest', caller, t, { serviceId: sV1, descriptorVersion: 1 })).toBe('');
    await expect(taskManagerDB.assignTaskRoles(t, { verifierPrincipalId: pV2 }, undefined, undefined, undefined,
      undefined, undefined, undefined, { actor: 'agent' }))
      .rejects.toMatchObject({ status: 422, code: CODE, field: 'verifierPrincipalId', message: AGENT_MESSAGE });
    expect([await verifierOf(t), await profileServiceOf(t)]).toEqual([pV1, sV1]);
  });
});

describe('Delta v2 section 5: the R1/R2 census queries (read-only)', () => {
  test('R1 and R2 find exactly the mismatched rows', async () => {
    const { projectId } = await newProject(pV1);
    const legacy = await taskWithVerifier(projectId, pV2);
    await legacyProfile(legacy, sV1);
    const matching = await taskWithVerifier(projectId, pV1);
    await legacyProfile(matching, sV1);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version)
       VALUES ('project', $1, 'verifier', $2, 1)`, [projectId, sV2]);
    const r1 = await pool.query(`
      SELECT t.id AS task_id, t.status, t.verification_none, t.verifier_principal_id, vp.kind AS verifier_kind,
             trp.service_id AS profile_service_id, s.principal_id AS profile_connector_principal_id,
             trp.set_by_principal_id, trp.updated_at
        FROM task_role_profiles trp
        JOIN tasks t ON t.id = trp.task_id
        LEFT JOIN services s ON s.id = trp.service_id
        LEFT JOIN principals vp ON vp.id = t.verifier_principal_id
       WHERE trp.role = 'verifier' AND trp.service_id IS NOT NULL
         AND (t.verifier_principal_id IS NULL OR s.principal_id IS DISTINCT FROM t.verifier_principal_id)
       ORDER BY t.status, trp.updated_at`);
    const r1Ids = r1.rows.map((r: any) => String(r.task_id));
    expect(r1Ids).toContain(legacy);
    expect(r1Ids).not.toContain(matching);
    const r2 = await pool.query(`
      SELECT * FROM (
        SELECT d.scope_type, d.scope_id, d.service_id, s.principal_id AS profile_connector_principal_id,
               CASE d.scope_type WHEN 'project' THEN pr.default_verifier_principal_id
                    ELSE COALESCE(ph.default_verifier_principal_id, php.default_verifier_principal_id) END AS effective_default_verifier
          FROM scope_default_role_profiles d
          LEFT JOIN services s  ON s.id = d.service_id
          LEFT JOIN projects pr ON d.scope_type = 'project' AND pr.id = d.scope_id
          LEFT JOIN phases ph   ON d.scope_type = 'phase'   AND ph.id = d.scope_id
          LEFT JOIN projects php ON php.id = ph.project_id
         WHERE d.role = 'verifier' AND d.service_id IS NOT NULL) x
       WHERE x.effective_default_verifier IS NULL
          OR x.profile_connector_principal_id IS DISTINCT FROM x.effective_default_verifier`);
    expect(r2.rows.map((r: any) => String(r.scope_id))).toContain(projectId);
    // eslint-disable-next-line no-console
    console.log(`R1 rows: ${r1.rows.length}; R2 rows: ${r2.rows.length}`);
  });
});
