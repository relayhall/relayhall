/**
 * Card 1528ae7b: DETAIL READS ANSWER ONLY FROM ROWS THE CALLER MAY READ.
 *
 * Five fields on detail reads named or counted rows the caller cannot read
 * (found by the census on card 9e40f835):
 *   1. GET /tasks/:id/references   - `label` carried the title of a Report the
 *      caller cannot read (and `target_id` its id);
 *   2. GET /tasks/:id `dependsOn`   - ids of dependency Tasks the caller cannot
 *      read (the list, GET /tasks, carried the same field);
 *   3. GET /reports/:id `task_ids`  - no Task read check (the list too);
 *   4. GET /blueprints/:id `instantiationCount` / `deleteBlockedReason`
 *      (and `canDelete`, the `delete` action, the list's count) - counted
 *      instantiations in Projects the caller cannot read;
 *   5. GET /projects/:id/phases `viewer.canReorder` - decided over the Phases
 *      BEFORE the hidden ones were removed.
 *
 * THE RULE: no count, flag, id, title or bound depends on a row the caller is
 * not admitted to. A hidden row is ABSENT.
 *
 * THE PROPERTY (paired, byte-identical): callers of Account A get the SAME
 * BYTES, on every plane that returns the field (REST, MCP, CLI), whether the
 * database holds n visible rows and no hidden ones, or the same n visible rows
 * plus k hidden ones. Hidden rows: Account B's private Project, and restricted
 * Tasks / Phases inside a Project A may read.
 *
 * The delete refusal (item 4): `canDelete` and `deleteBlockedReason` are now
 * decided over visible instantiations only, so a Blueprint whose only
 * instantiations are hidden offers `delete`. The server still refuses the
 * delete (409 BLUEPRINT_HAS_INSTANTIATIONS) with a message that neither names
 * nor counts the rows; the refusal is byte-identical whether the blocking
 * instantiations are visible or hidden.
 *
 * Fixture note: linking hidden Tasks into the visible Report's `task_ids`
 * runs with `session_replication_role = replica`, so the Report's own
 * `updated_at` trigger does not fire. That timestamp is the Report's own
 * column (Leftovers on the card); everything else is written plainly.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 * Writes to a DISPOSABLE database only. Excluded from the default jest run;
 * runs inside `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the detail-field drill measures SQL over real rows, so it never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The detail-field drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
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
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(600_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const SYSTEM_ACTOR = { handle: 'detail-field-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');
const RUN = tag();
/** Hidden rows per hidden kind. */
const K = 3;

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }

let server: http.Server;
let origin = '';
let ROOT: Caller;
let OWNER_B: Caller;
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let PHASES_A: Caller;
let ROOT_ID = '';
let B_ID = '';
let A_ID = '';
let SHARED = '';
const SHARED_NAME = `ldfl-shared-${RUN}`;
let PRIVATE = '';
let PROJ5 = '';

// Item 2
let T_DEP = '';
const VISIBLE_DEPS: string[] = [];
let V_DEPENDENT = '';
// Item 1
let T_REF = '';
const VISIBLE_REPORTS: string[] = [];
// Item 3
let R_TASKS = '';
const VISIBLE_LINKED: string[] = [];
// Item 4
let BP_D0 = '';
let BP_D2 = '';
let BP_P1 = '';
// Item 5
const VISIBLE_PHASES: string[] = [];
// Round 2 (V-78 B1): a Task whose parent becomes hidden.
let T_CHILD = '';
// Round 2 (V-78 B2): a Task progress Report whose task_ids gain hidden Tasks.
let T_PR = '';
let R_PR = '';

const HIDDEN_TASKS: string[] = [];
const HIDDEN_REPORTS: string[] = [];
const HIDDEN_PHASES: string[] = [];
const HIDDEN_INSTANTIATIONS: string[] = [];
const HIDDEN_WORD = `ldfl-hidden-${RUN}`;

let clock = Date.parse('2026-01-01T00:00:00Z');
const tick = (): string => new Date(clock += 60_000).toISOString();

async function call(who: Caller, routePath: string, method = 'GET'): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, { method, headers: { ...who.headers } });
  return { status: response.status, body: await response.text() };
}
const json = async (who: Caller, routePath: string): Promise<any> => JSON.parse((await call(who, routePath)).body);

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = JSON.parse(await response.text());
  return {
    text: String(body?.result?.content?.[0]?.text ?? JSON.stringify(body?.error ?? body)),
    isError: Boolean(body?.result?.isError) || Boolean(body?.error),
  };
}

function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args],
      { env: { ...process.env, RELAYHALL_TOKEN: token, HOME: '/tmp' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function account(role: string): Promise<string> {
  const handle = `ldfl-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const handle = `ldfl-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'detail field connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function project(name: string, visibility: 'private' | 'shared', owner: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [name, visibility, owner])).rows[0].id);
}

async function task(title: string, projectId: string, creator: string, opts: { restricted?: boolean; status?: string } = {}): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id,
                        shepherd_principal_id, restricted_access, created_at)
     VALUES ($1, $6, $5, 'private', $2, $3, $3, $4, $7) RETURNING id`,
    [title, projectId, creator, opts.restricted ?? false, opts.status ?? 'todo', `detail field fixture ${title}`, tick()],
  )).rows[0].id);
}

async function report(title: string, author: string, projectId: string | null, taskIds: string[] = []): Promise<string> {
  return String((await pool.query(
    `INSERT INTO reports (title, content, summary, project_id, task_ids, author, author_principal_id,
                          created_by_principal_id, account_owner_principal_id, created_at, updated_at)
     VALUES ($1, $2, $1, $3, $4::uuid[], 'detail-field-suite', $5, $5, $5, $6, $6) RETURNING id`,
    [title, `detail field fixture body ${title}`, projectId, taskIds, author, tick()],
  )).rows[0].id);
}

async function reportReference(taskId: string, reportId: string, label: string): Promise<void> {
  await pool.query(
    `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id, created_at)
     VALUES ($1, 'report', $2, $3, $4, $5)`, [taskId, reportId, label, ROOT_ID, tick()]);
}

async function depends(taskId: string, on: string): Promise<void> {
  await pool.query('INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ($1, $2)', [taskId, on]);
}

const BLUEPRINT_DOCUMENT = (name: string) => ({
  schemaVersion: 'rh.blueprint/1.0',
  blueprint: {
    key: name,
    name,
    version: 1,
    summary: 'detail field probe',
    description: '',
    tags: [],
    provenance: 'human-authored',
  },
  parameters: [],
  target: { mode: 'new-project', project: { name } },
  phases: [{ key: 'prepare', name: 'Prepare', position: 0 }],
  tasks: [{ key: 'first', title: 'First', phase: 'prepare' }],
  dependencies: [],
  references: [],
  humanGates: [],
  reports: [],
});

/** A Blueprint owned by Account A, one version, published or draft. Returns [blueprint, version]. */
async function blueprint(status: 'draft' | 'published'): Promise<[string, string]> {
  const key = `ldfl-${status}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO blueprints (key, created_by_principal_id, owner_principal_id) VALUES ($1, $2, $2) RETURNING id`,
    [key, A_ID])).rows[0].id);
  const digest = crypto.createHash('sha256').update(key).digest('hex');
  const version = String((await pool.query(
    `INSERT INTO blueprint_versions (blueprint_id, version, status, document, content_sha256, identity_sha256, author_principal_id)
     VALUES ($1, 1, $2, $3::jsonb, $4, $4, $5) RETURNING id`,
    [id, status, JSON.stringify(BLUEPRINT_DOCUMENT(key)), digest, A_ID])).rows[0].id);
  if (status === 'published') await pool.query('UPDATE blueprints SET published_version_id = $1 WHERE id = $2', [version, id]);
  return [id, version];
}
const BP_VERSIONS = new Map<string, string>();

async function instantiation(blueprintId: string, projectId: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO blueprint_instantiations (blueprint_id, blueprint_version_id, root_project_id, actor_principal_id,
       parameter_values, parameter_projection, reference_outcomes, response_snapshot)
     VALUES ($1, $2, $3, $4, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb) RETURNING id`,
    [blueprintId, BP_VERSIONS.get(blueprintId), projectId, ROOT_ID])).rows[0].id);
}

async function phase(projectId: string, name: string, position: number, restricted = false): Promise<string> {
  return String((await pool.query(
    `INSERT INTO phases (project_id, name, status, position, restricted_access) VALUES ($1, $2, 'todo', $3, $4) RETURNING id`,
    [projectId, name, position, restricted])).rows[0].id);
}

async function grant(grantee: string, type: string, id: string, verb: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, $2, $3, $4) ON CONFLICT DO NOTHING`, [grantee, type, id, verb]);
}

/** One statement with triggers off (session_replication_role = replica): the visible row keeps its own timestamps. */
async function replica(sql: string, params: unknown[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(sql, params);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

type Snapshot = Map<string, string>;

/** Every plane that returns one of the five fields, as Account A's callers. */
async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = new Map();
  const rest = async (who: Caller, routePath: string) => {
    const answer = await call(who, routePath);
    out.set(`rest ${who.label} ${routePath}`, `${answer.status} ${answer.body}`);
  };
  for (const who of [SESSION_A, CONNECTOR_A]) {
    await rest(who, `/tasks/${T_DEP}`);
    await rest(who, `/tasks/${T_REF}`);
    await rest(who, `/tasks?project=${encodeURIComponent(SHARED_NAME)}&limit=100&includeArchived=true`);
    await rest(who, `/tasks/${T_REF}/references`);
    await rest(who, `/tasks/${T_CHILD}`);
    await rest(who, `/tasks/${T_PR}/reports/${R_PR}`);
    await rest(who, `/reports/${R_TASKS}`);
    await rest(who, `/reports?project_id=${SHARED}&limit=100`);
    // A draft has no published version: its detail read names the version.
    for (const bp of [BP_D0, BP_D2]) await rest(who, `/blueprints/${bp}?version=1`);
    await rest(who, `/blueprints/${BP_P1}`);
    await rest(who, '/blueprints');
  }
  await rest(PHASES_A, `/projects/${PROJ5}/phases`);

  const token = CONNECTOR_A.token as string;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const answer = await mcp(token, name, args);
    out.set(`mcp ${name} ${JSON.stringify(args)}`, `${answer.isError} ${answer.text}`);
  };
  for (const format of ['concise', 'detailed']) {
    await tool('relayhall_task_get', { task: T_DEP, response_format: format });
    await tool('relayhall_task_reference_list', { task: T_REF, response_format: format });
    await tool('relayhall_report_get', { reportId: R_TASKS, response_format: format });
    await tool('relayhall_blueprint_get', { blueprintId: BP_P1, response_format: format });
    await tool('relayhall_task_get', { task: T_CHILD, response_format: format });
    await tool('relayhall_task_report_get', { task: T_PR, reportId: R_PR, response_format: format });
  }
  await tool('relayhall_task_list', { project: SHARED_NAME, response_format: 'detailed', limit: 50 });

  const verb = async (args: string[]) => {
    const run = await cli(token, args);
    out.set(`cli ${args.join(' ')}`, `${run.code} ${run.stdout}${run.stderr}`);
  };
  await verb(['get', T_DEP]);
  await verb(['task-reference', 'list', T_REF]);
  await verb(['report', 'get', R_TASKS]);
  await verb(['blueprint', 'get', BP_P1]);
  await verb(['get', T_CHILD]);
  return out;
}

let BEFORE: Snapshot;
let AFTER: Snapshot;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT_ID = await account('admin');
  ROOT = await sessionCaller('root session', ROOT_ID);
  B_ID = await account('user');
  OWNER_B = await sessionCaller('owner B session', B_ID);
  A_ID = await account('user');
  SESSION_A = await sessionCaller('account A session', A_ID);
  // Only the read scopes these reads need.
  CONNECTOR_A = await connectorCaller('account A connector', A_ID,
    ['tasks:read', 'reports:read', 'blueprints:read', 'projects:read', 'phases:read']);
  // canReorder is false for any caller without phases:write, so the item-5
  // caller holds it: Account A2's Connector, Phase-granted per Phase.
  const accountA2 = await account('user');
  PHASES_A = await connectorCaller('account A2 phases connector', accountA2, ['projects:read', 'phases:read', 'phases:write']);
  const brief = await mcp(CONNECTOR_A.token as string, 'relayhall_brief_compile', { session: true });
  expect(brief.isError).toBe(false);

  SHARED = await project(SHARED_NAME, 'shared', B_ID);
  PRIVATE = await project(`ldfl-private-${RUN}`, 'private', B_ID);
  PROJ5 = await project(`ldfl-phases-${RUN}`, 'private', B_ID);

  // ── Visible state ──────────────────────────────────────────────────
  // Item 2: T_DEP depends on an open and a completed visible Task, so it is
  // blocked by a VISIBLE blocker either way; V_DEPENDENT depends on it.
  T_DEP = await task(`ldfl dep root ${RUN}`, SHARED, ROOT_ID);
  VISIBLE_DEPS.push(await task(`ldfl dep visible open ${RUN}`, SHARED, ROOT_ID));
  VISIBLE_DEPS.push(await task(`ldfl dep visible done ${RUN}`, SHARED, ROOT_ID, { status: 'completed' }));
  for (const dep of VISIBLE_DEPS) await depends(T_DEP, dep);
  V_DEPENDENT = await task(`ldfl dep visible dependent ${RUN}`, SHARED, ROOT_ID);
  await depends(V_DEPENDENT, T_DEP);

  // Item 1: T_REF references two Reports A may read and one URL.
  T_REF = await task(`ldfl ref root ${RUN}`, SHARED, ROOT_ID);
  for (let i = 0; i < 2; i += 1) {
    const id = await report(`ldfl visible report ${i} ${RUN}`, A_ID, SHARED);
    VISIBLE_REPORTS.push(id);
    await reportReference(T_REF, id, `ldfl visible report ${i} ${RUN}`);
  }
  await pool.query(
    `INSERT INTO task_references (task_id, kind, target_uri, label, created_by_principal_id, created_at)
     VALUES ($1, 'reference', 'urn:detail-field:spec', 'ldfl spec link', $2, $3)`, [T_REF, ROOT_ID, tick()]);

  // Item 3: R_TASKS (A's Report) names two Tasks A may read.
  VISIBLE_LINKED.push(await task(`ldfl linked visible 0 ${RUN}`, SHARED, ROOT_ID));
  VISIBLE_LINKED.push(await task(`ldfl linked visible 1 ${RUN}`, SHARED, ROOT_ID));
  R_TASKS = await report(`ldfl task ids report ${RUN}`, A_ID, SHARED, VISIBLE_LINKED);

  // Item 4: A owns three Blueprints: a draft never instantiated where A can
  // see, a draft instantiated twice where A can see, a published one once.
  for (const [status, set] of [['draft', (id: string) => { BP_D0 = id; }], ['draft', (id: string) => { BP_D2 = id; }],
    ['published', (id: string) => { BP_P1 = id; }]] as const) {
    const [id, version] = await blueprint(status);
    BP_VERSIONS.set(id, version);
    set(id);
  }
  await instantiation(BP_D2, SHARED);
  await instantiation(BP_D2, SHARED);
  await instantiation(BP_P1, SHARED);

  // Item 5: two Phases A2 may read and write (Project read; Phase read + write).
  for (let i = 0; i < 2; i += 1) VISIBLE_PHASES.push(await phase(PROJ5, `ldfl visible phase ${i}`, i));
  for (const grantee of [accountA2, PHASES_A.principalId]) {
    await grant(grantee, 'project', PROJ5, 'read');
    for (const id of VISIBLE_PHASES) { await grant(grantee, 'phase', id, 'read'); await grant(grantee, 'phase', id, 'write'); }
  }

  // Round 2, B1: T_CHILD has no parent yet. B2: R_PR is T_PR's progress
  // Report (origin task-report, its live Reference), naming two visible Tasks.
  T_CHILD = await task(`ldfl child ${RUN}`, SHARED, ROOT_ID);
  T_PR = await task(`ldfl progress ${RUN}`, SHARED, ROOT_ID);
  R_PR = await report(`ldfl progress report ${RUN}`, A_ID, SHARED, [T_PR, VISIBLE_LINKED[0]]);
  await pool.query(`UPDATE reports SET origin = 'task-report', source_task_id = $2 WHERE id = $1`, [R_PR, T_PR]);
  await reportReference(T_PR, R_PR, `ldfl progress report ${RUN}`);

  BEFORE = await snapshot();

  // ── Hidden rows (k of each kind) ───────────────────────────────────
  for (let i = 0; i < K; i += 1) {
    // Item 2: hidden dependencies (open and completed) and hidden dependents.
    const hiddenDep = await task(`${HIDDEN_WORD} dep private ${i}`, PRIVATE, B_ID, { status: i % 2 ? 'completed' : 'todo' });
    const hiddenRestricted = await task(`${HIDDEN_WORD} dep restricted ${i}`, SHARED, B_ID, { restricted: true });
    const hiddenDependent = await task(`${HIDDEN_WORD} dependent ${i}`, PRIVATE, B_ID);
    HIDDEN_TASKS.push(hiddenDep, hiddenRestricted, hiddenDependent);
    await depends(T_DEP, hiddenDep);
    await depends(T_DEP, hiddenRestricted);
    await depends(hiddenDependent, T_DEP);

    // Item 1: References from T_REF to Reports in B's private Project.
    const hiddenReport = await report(`${HIDDEN_WORD} report ${i}`, B_ID, PRIVATE);
    HIDDEN_REPORTS.push(hiddenReport);
    await reportReference(T_REF, hiddenReport, `${HIDDEN_WORD} report ${i}`);

    // Item 3: R_TASKS also names hidden Tasks.
    const hiddenLinked = await task(`${HIDDEN_WORD} linked ${i}`, PRIVATE, B_ID);
    const hiddenLinkedRestricted = await task(`${HIDDEN_WORD} linked restricted ${i}`, SHARED, B_ID, { restricted: true });
    HIDDEN_TASKS.push(hiddenLinked, hiddenLinkedRestricted);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        'UPDATE reports SET task_ids = task_ids || $2::uuid[] WHERE id = $1', [R_TASKS, [hiddenLinked, hiddenLinkedRestricted]]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Item 4: instantiations in B's private Project, for every Blueprint.
    for (const bp of [BP_D0, BP_D2, BP_P1]) HIDDEN_INSTANTIATIONS.push(await instantiation(bp, PRIVATE));

    // Item 5: restricted Phases A2 has no grant on.
    HIDDEN_PHASES.push(await phase(PROJ5, `${HIDDEN_WORD} phase ${i}`, 10 + i, true));

    // Round 2, B2: the progress Report names hidden Tasks too.
    await replica('UPDATE reports SET task_ids = task_ids || $2::uuid[] WHERE id = $1', [R_PR, [hiddenLinked, hiddenLinkedRestricted]]);
  }
  // Round 2, B1: T_CHILD's parent is a Task A cannot read.
  await replica('UPDATE tasks SET parent_id = $2 WHERE id = $1', [T_CHILD, HIDDEN_TASKS[0]]);

  AFTER = await snapshot();
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

const bodyOf = (snap: Snapshot, key: string): any => {
  const raw = snap.get(key) as string;
  expect(`${key} => ${raw.slice(0, 4)}`).toBe(`${key} => 200 `);
  return JSON.parse(raw.slice(4));
};

describe('the fixture is real (not vacuous)', () => {
  it('Account A reads every visible row and no hidden one, point by point', async () => {
    for (const id of [T_DEP, T_REF, V_DEPENDENT, ...VISIBLE_DEPS, ...VISIBLE_LINKED]) {
      expect(`${id} ${(await call(CONNECTOR_A, `/tasks/${id}`)).status}`).toBe(`${id} 200`);
    }
    for (const id of [...VISIBLE_REPORTS, R_TASKS]) {
      expect(`${id} ${(await call(CONNECTOR_A, `/reports/${id}`)).status}`).toBe(`${id} 200`);
    }
    for (const id of HIDDEN_TASKS) expect([403, 404]).toContain((await call(CONNECTOR_A, `/tasks/${id}`)).status);
    for (const id of HIDDEN_TASKS) expect([403, 404]).toContain((await call(SESSION_A, `/tasks/${id}`)).status);
    for (const id of HIDDEN_REPORTS) expect([403, 404]).toContain((await call(CONNECTOR_A, `/reports/${id}`)).status);
    for (const id of HIDDEN_REPORTS) expect([403, 404]).toContain((await call(SESSION_A, `/reports/${id}`)).status);
    expect([403, 404]).toContain((await call(CONNECTOR_A, `/projects/${PRIVATE}`)).status);
    for (const id of VISIBLE_PHASES) expect((await call(PHASES_A, `/phases/${id}`)).status).toBe(200);
    for (const id of HIDDEN_PHASES) expect([403, 404]).toContain((await call(PHASES_A, `/phases/${id}`)).status);
  });

  it('the hidden rows exist and an administrator reads them in every field', async () => {
    const dep = (await json(ROOT, `/tasks/${T_DEP}`)).task;
    expect(dep.dependsOn).toHaveLength(VISIBLE_DEPS.length + 2 * K);
    expect((await json(ROOT, `/tasks/${T_REF}/references`)).references).toHaveLength(3 + K);
    expect((await json(ROOT, `/reports/${R_TASKS}`)).report.task_ids).toHaveLength(VISIBLE_LINKED.length + 2 * K);
    expect((await json(ROOT, `/blueprints/${BP_P1}`)).blueprint.instantiationCount).toBe(1 + K);
    const stored = await pool.query(
      'SELECT blueprint_id::text AS id, count(*)::int AS n FROM blueprint_instantiations WHERE blueprint_id = ANY($1::uuid[]) GROUP BY 1',
      [[BP_D0, BP_D2, BP_P1]]);
    expect(Object.fromEntries(stored.rows.map((row: any) => [row.id, row.n])))
      .toEqual({ [BP_D0]: K, [BP_D2]: 2 + K, [BP_P1]: 1 + K });
    expect((await json(ROOT, `/projects/${PROJ5}/phases`)).phases).toHaveLength(2 + K);
    expect((await json(OWNER_B, `/tasks/${HIDDEN_TASKS[0]}`)).task.id).toBe(HIDDEN_TASKS[0]);
    expect((await json(ROOT, `/tasks/${T_CHILD}`)).task.parentId).toBe(HIDDEN_TASKS[0]);
    expect((await pool.query('SELECT cardinality(task_ids) AS n FROM reports WHERE id = $1', [R_PR])).rows[0].n).toBe(2 + 2 * K);
  });

  it('the answers carry the visible rows (the fields are not simply empty)', () => {
    const dep = bodyOf(AFTER, `rest account A connector /tasks/${T_DEP}`).task;
    expect(dep.dependsOn.slice().sort()).toEqual(VISIBLE_DEPS.slice().sort());
    expect(dep.blocked).toBe(true);
    expect(dep.dependentTasks.map((row: any) => row.id)).toEqual([V_DEPENDENT]);
    const listed_ = bodyOf(AFTER, `rest account A connector /tasks?project=${encodeURIComponent(SHARED_NAME)}&limit=100&includeArchived=true`).tasks;
    const listedDep = listed_.find((row: any) => row.id === T_DEP);
    expect(listedDep?.dependsOn?.slice().sort()).toEqual(VISIBLE_DEPS.slice().sort());
    const listedReports = bodyOf(AFTER, `rest account A connector /reports?project_id=${SHARED}&limit=100`).reports;
    expect(listedReports.find((row: any) => row.id === R_TASKS)?.task_ids).toEqual(VISIBLE_LINKED);
    const mcpList = AFTER.get(`mcp relayhall_task_list ${JSON.stringify({ project: SHARED_NAME, response_format: 'detailed', limit: 50 })}`) as string;
    expect(mcpList.includes(T_DEP)).toBe(true);
    const refs = bodyOf(AFTER, `rest account A connector /tasks/${T_REF}/references`).references;
    expect(refs.map((row: any) => row.label)).toEqual([`ldfl visible report 0 ${RUN}`, `ldfl visible report 1 ${RUN}`, 'ldfl spec link']);
    const report = bodyOf(AFTER, `rest account A connector /reports/${R_TASKS}`).report;
    expect(report.task_ids).toEqual(VISIBLE_LINKED);
    const d0 = bodyOf(AFTER, `rest account A session /blueprints/${BP_D0}?version=1`).blueprint;
    expect([d0.instantiationCount, d0.canDelete, d0.deleteBlockedReason, d0.availableActions.includes('delete')])
      .toEqual([0, true, null, true]);
    const d2 = bodyOf(AFTER, `rest account A session /blueprints/${BP_D2}?version=1`).blueprint;
    expect([d2.instantiationCount, d2.canDelete, d2.deleteBlockedReason]).toEqual([2, false, 'instantiated']);
    const p1 = bodyOf(AFTER, `rest account A connector /blueprints/${BP_P1}`).blueprint;
    expect(p1.instantiationCount).toBe(1);
    const listed = bodyOf(AFTER, 'rest account A session /blueprints').blueprints;
    expect(listed.filter((row: any) => [BP_D0, BP_D2, BP_P1].includes(row.id)).map((row: any) => [row.id, row.instantiationCount]).sort())
      .toEqual([[BP_D0, 0], [BP_D2, 2], [BP_P1, 1]].sort());
    const phases = bodyOf(AFTER, `rest account A2 phases connector /projects/${PROJ5}/phases`);
    expect(phases.phases.map((row: any) => row.id)).toEqual(VISIBLE_PHASES);
    expect(phases.viewer).toEqual({ canReorder: true });
    const child = bodyOf(AFTER, `rest account A connector /tasks/${T_CHILD}`).task;
    expect(child.parentId).toBeNull();
    const progress = bodyOf(AFTER, `rest account A connector /tasks/${T_PR}/reports/${R_PR}`).report;
    expect(progress.task_ids).toEqual([T_PR, VISIBLE_LINKED[0]]);
    expect(AFTER.get(`mcp relayhall_blueprint_get ${JSON.stringify({ blueprintId: BP_P1, response_format: 'detailed' })}`))
      .toMatch(/^false /);
    for (const [key, value] of AFTER) {
      if (key.startsWith('cli ')) expect(`${key} => ${value.slice(0, 2)}`).toBe(`${key} => 0 `);
      if (key.startsWith('mcp ')) expect(`${key} => ${value.slice(0, 6)}`).toBe(`${key} => false `);
    }
  });
});

describe('n visible vs n visible + k hidden: byte-identical answers on every plane', () => {
  it('the same keys were read in both states', () => {
    expect([...AFTER.keys()]).toEqual([...BEFORE.keys()]);
  });

  it.each([['rest '], ['mcp '], ['cli ']])('%splane', (plane) => {
    const keys = [...BEFORE.keys()].filter((key) => key.startsWith(plane));
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(`${key}\n${AFTER.get(key)}`).toBe(`${key}\n${BEFORE.get(key)}`);
  });

  it('no answer names a hidden row, by id or by title', () => {
    for (const [key, value] of AFTER) {
      for (const id of [...HIDDEN_TASKS, ...HIDDEN_REPORTS, ...HIDDEN_PHASES, ...HIDDEN_INSTANTIATIONS, PRIVATE]) {
        expect(`${key}: ${value.includes(id)}`).toBe(`${key}: false`);
      }
      expect(`${key}: ${value.includes(HIDDEN_WORD)}`).toBe(`${key}: false`);
    }
  });
});

describe('item 4: the delete refusal neither names nor counts hidden instantiations', () => {
  it('a Blueprint blocked only by hidden instantiations and one blocked by visible ones get the same refusal', async () => {
    const hiddenOnly = await call(SESSION_A, `/blueprints/${BP_D0}`, 'DELETE');
    const visibleToo = await call(SESSION_A, `/blueprints/${BP_D2}`, 'DELETE');
    expect(hiddenOnly.status).toBe(409);
    expect(JSON.parse(hiddenOnly.body).code).toBe('BLUEPRINT_HAS_INSTANTIATIONS');
    expect(hiddenOnly.body).toBe(visibleToo.body);
    for (const id of [...HIDDEN_INSTANTIATIONS, PRIVATE]) expect(hiddenOnly.body.includes(id)).toBe(false);
    expect(hiddenOnly.body).not.toMatch(/\d/);
    const left = await pool.query('SELECT count(*)::int AS n FROM blueprints WHERE id = ANY($1::uuid[])', [[BP_D0, BP_D2]]);
    expect(left.rows[0].n).toBe(2);
  });
});

describe('item 5: the reorder act still refuses while hidden Phases exist, naming none', () => {
  it('canReorder true over the visible Phases; the act is refused without a name or a count', async () => {
    const response = await fetch(`${origin}/projects/${PROJ5}/phases/reorder`, {
      method: 'POST',
      headers: { ...PHASES_A.headers, 'Content-Type': 'application/json', 'Idempotency-Key': `ldfl-${crypto.randomUUID()}` },
      body: JSON.stringify({ order: [...VISIBLE_PHASES].reverse() }),
    });
    const body = await response.text();
    expect(response.status).toBe(403);
    expect(JSON.parse(body).code).toBe('PHASE_REORDER_FORBIDDEN');
    for (const id of [...HIDDEN_PHASES]) expect(body.includes(id)).toBe(false);
    expect(body).not.toMatch(/\d/);
    const positions = await pool.query('SELECT id::text AS id, position FROM phases WHERE id = ANY($1::uuid[]) ORDER BY position', [VISIBLE_PHASES]);
    expect(positions.rows.map((row: any) => row.id)).toEqual(VISIBLE_PHASES);
  });
});

describe('item 3: a Report edit judges task_ids against the Tasks the caller can see', () => {
  it('sending back the task_ids it read is no removal; the hidden links stay; the answer names none', async () => {
    const before = (await pool.query('SELECT task_ids::text[] AS ids FROM reports WHERE id = $1', [R_TASKS])).rows[0].ids;
    const response = await fetch(`${origin}/reports/${R_TASKS}`, {
      method: 'PATCH',
      headers: { ...SESSION_A.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: `ldfl edited ${RUN}`, task_ids: VISIBLE_LINKED }),
    });
    const body = await response.text();
    expect(`${response.status} ${body.slice(0, 200)}`).toMatch(/^200 /);
    expect(JSON.parse(body).report.task_ids).toEqual(VISIBLE_LINKED);
    for (const id of HIDDEN_TASKS) expect(body.includes(id)).toBe(false);
    const after = (await pool.query('SELECT task_ids::text[] AS ids FROM reports WHERE id = $1', [R_TASKS])).rows[0].ids;
    expect(after).toEqual(before);
  });
});

describe('V-78 B1: every write answer that returns a Task names only Tasks the caller may read', () => {
  // T_W: A may write it (Task grants). It depends on a visible open Task and
  // on two hidden open ones; a visible and a hidden Task depend on it; its
  // parent is hidden. Every answer must show the visible relations exactly.
  let T_W = '';
  let V_W = '';
  let V_WD = '';
  const HIDDEN_W: string[] = [];
  let WRITER: Caller;

  const relationsOf = (task: any) => ({
    dependsOn: [...(task.dependsOn ?? [])].sort(),
    blockingTasks: task.blockingTasks === undefined ? undefined : task.blockingTasks.map((row: any) => row.id).sort(),
    dependentTasks: task.dependentTasks === undefined ? undefined : task.dependentTasks.map((row: any) => row.id).sort(),
    parentId: task.parentId ?? null,
  });
  const expectVisibleOnly = (label: string, raw: string, task: any) => {
    for (const id of HIDDEN_W) expect(`${label} names ${id}: ${raw.includes(id)}`).toBe(`${label} names ${id}: false`);
    expect(`${label} names a hidden title: ${raw.includes(HIDDEN_WORD)}`).toBe(`${label} names a hidden title: false`);
    const seen = relationsOf(task);
    expect(seen.dependsOn).toEqual([V_W]);
    if (seen.blockingTasks !== undefined) expect(seen.blockingTasks).toEqual([V_W]);
    if (seen.dependentTasks !== undefined) expect(seen.dependentTasks).toEqual([V_WD]);
    expect(seen.parentId).toBeNull();
  };
  const write = async (who: Caller, method: string, routePath: string, body?: unknown, key?: string) => {
    const payload = who.principalId === A_ID
      ? { ...(body && typeof body === 'object' ? (body as Record<string, unknown>) : {}), acknowledgeShepherd: true }
      : body;
    const response = await fetch(`${origin}${routePath}`, {
      method,
      headers: { ...who.headers, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return { status: response.status, raw: await response.text() };
  };

  beforeAll(async () => {
    T_W = await task(`ldfl write root ${RUN}`, SHARED, ROOT_ID);
    V_W = await task(`ldfl write visible dep ${RUN}`, SHARED, ROOT_ID);
    V_WD = await task(`ldfl write visible dependent ${RUN}`, SHARED, ROOT_ID);
    const hiddenDep = await task(`${HIDDEN_WORD} write dep private`, PRIVATE, B_ID);
    const hiddenRestricted = await task(`${HIDDEN_WORD} write dep restricted`, SHARED, B_ID, { restricted: true });
    const hiddenDependent = await task(`${HIDDEN_WORD} write dependent`, PRIVATE, B_ID);
    const hiddenParent = await task(`${HIDDEN_WORD} write parent`, PRIVATE, B_ID);
    HIDDEN_W.push(hiddenDep, hiddenRestricted, hiddenDependent, hiddenParent);
    for (const dep of [V_W, hiddenDep, hiddenRestricted]) await depends(T_W, dep);
    for (const dependent of [V_WD, hiddenDependent]) await depends(dependent, T_W);
    await pool.query('UPDATE tasks SET parent_id = $2 WHERE id = $1', [T_W, hiddenParent]);
    for (const verb of ['read', 'write']) await grant(A_ID, 'task', T_W, verb);
    WRITER = await connectorCaller('account A writer connector', A_ID, ['tasks:read', 'tasks:write']);
    expect((await mcp(WRITER.token as string, 'relayhall_brief_compile', { session: true })).isError).toBe(false);
  });

  it('the fixture is real: an administrator\'s PATCH answer names the hidden relations, with titles', async () => {
    const answer = await write(ROOT, 'PATCH', `/tasks/${T_W}`, { description: 'ldfl admin control' });
    expect(answer.status).toBe(200);
    for (const id of HIDDEN_W) expect(answer.raw.includes(id)).toBe(true);
    expect(answer.raw.includes(`${HIDDEN_WORD} write dep private`)).toBe(true);
  });

  it('REST: PATCH, arm, subtask create, subtask PUT (by id), archive and unarchive', async () => {
    const answers: Array<[string, { status: number; raw: string }]> = [];
    answers.push(['PATCH /tasks/:id', await write(SESSION_A, 'PATCH', `/tasks/${T_W}`, { title: `ldfl write root ${RUN} (edited)` })]);
    answers.push(['POST /tasks/:id/arm', await write(SESSION_A, 'POST', `/tasks/${T_W}/arm`)]);
    const created = await write(SESSION_A, 'POST', `/tasks/${T_W}/subtasks`, { text: 'ldfl subtask' }, `ldfl-${crypto.randomUUID()}`);
    answers.push(['POST /tasks/:id/subtasks', created]);
    const subtaskId = JSON.parse(created.raw).subtaskId;
    answers.push(['PUT /tasks/:id/subtasks/by-id/:sid',
      await write(SESSION_A, 'PUT', `/tasks/${T_W}/subtasks/by-id/${subtaskId}`, { status: 'in-progress' })]);
    answers.push(['POST /tasks/:id/archive', await write(SESSION_A, 'POST', `/tasks/${T_W}/archive`, { reason: 'ldfl' })]);
    answers.push(['POST /tasks/:id/unarchive', await write(SESSION_A, 'POST', `/tasks/${T_W}/unarchive`)]);
    for (const [label, answer] of answers) {
      expect(`${label} ${answer.status}`).toMatch(new RegExp(`^${label.replace(/[/:]/g, '.')} 20[01]$`));
      expectVisibleOnly(label, answer.raw, JSON.parse(answer.raw).task);
    }
  });

  it('MCP: relayhall_task_update and relayhall_task_arm answer through the same serialiser', async () => {
    const token = WRITER.token as string;
    const updated = await mcp(token, 'relayhall_task_update', { task: T_W, description: 'ldfl via mcp', acknowledgeShepherd: true });
    const armed = await mcp(token, 'relayhall_task_arm', { task: T_W, idempotencyKey: `ldfl-${crypto.randomUUID()}`, acknowledgeShepherd: true });
    for (const [label, answer] of [['task_update', updated], ['task_arm', armed]] as const) {
      expect(`${label} isError=${answer.isError}`).toBe(`${label} isError=false`);
      for (const id of HIDDEN_W) expect(`${label} names ${id}: ${answer.text.includes(id)}`).toBe(`${label} names ${id}: false`);
      expect(answer.text.includes(HIDDEN_WORD)).toBe(false);
    }
    // Not vacuous: task_arm embeds the whole REST envelope (task_update prints
    // a receipt line), and the visible dependency is in it.
    expect(armed.text.includes(V_W)).toBe(true);
  });
});

describe('V-78 C2: a Task whose only open dependency is hidden', () => {
  it('names no dependency; `blocked` stays the Task\'s own state (unchanged, a Steering policy question)', async () => {
    const lone = await task(`ldfl lone ${RUN}`, SHARED, ROOT_ID);
    const hidden = await task(`${HIDDEN_WORD} lone blocker`, PRIVATE, B_ID);
    await depends(lone, hidden);
    const answer = await call(CONNECTOR_A, `/tasks/${lone}`);
    const seen = JSON.parse(answer.body).task;
    expect([seen.dependsOn, seen.blockingTasks, seen.dependentTasks]).toEqual([[], [], []]);
    expect(answer.body.includes(hidden)).toBe(false);
    expect(seen.blocked).toBe(true);
  });
});

describe('V-78 C1/C3: PATCH /reports task_ids with linked Tasks the caller cannot read', () => {
  it('C1: a hidden already-linked Task id is refused exactly as a hidden unlinked one and an absent one', async () => {
    const patch = async (extra: string) => {
      const response = await fetch(`${origin}/reports/${R_TASKS}`, {
        method: 'PATCH',
        headers: { ...SESSION_A.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_ids: [...VISIBLE_LINKED, extra] }),
      });
      return `${response.status} ${(await response.text()).split(extra).join('<id>')}`;
    };
    const linkedHidden = (await pool.query('SELECT task_ids::text[] AS ids FROM reports WHERE id = $1', [R_TASKS])).rows[0].ids
      .find((id: string) => HIDDEN_TASKS.includes(id));
    const unlinkedHidden = HIDDEN_TASKS.find((id) => id !== linkedHidden) as string;
    const before = (await pool.query(
      `SELECT count(*)::int AS n FROM task_references WHERE target_id = $1 AND kind = 'report' AND unlinked_at IS NULL`, [R_TASKS])).rows[0].n;
    const linkedAnswer = await patch(linkedHidden);
    expect(linkedAnswer).not.toMatch(/^2/);
    expect(await patch(unlinkedHidden)).toBe(linkedAnswer);
    expect(await patch(crypto.randomUUID())).toBe(linkedAnswer);
    const after = (await pool.query(
      `SELECT count(*)::int AS n FROM task_references WHERE target_id = $1 AND kind = 'report' AND unlinked_at IS NULL`, [R_TASKS])).rows[0].n;
    expect(after).toBe(before);
  });

  it('C3: Task write standing without tasks:read naming an already-linked Task writes no second live Reference', async () => {
    const owner = await account('user');
    const ownProject = await project(`ldfl-c3-${RUN}`, 'private', owner);
    const linkedTask = await task(`ldfl c3 task ${RUN}`, ownProject, owner);
    for (const verb of ['read', 'write']) await grant(owner, 'task', linkedTask, verb);
    const r3 = await report(`ldfl c3 report ${RUN}`, owner, ownProject, [linkedTask]);
    await reportReference(linkedTask, r3, `ldfl c3 report ${RUN}`);
    const writer = await connectorCaller('c3 writer without tasks:read', owner, ['reports:read', 'reports:write', 'tasks:write']);
    const live = async () => (await pool.query(
      `SELECT count(*)::int AS n FROM task_references WHERE task_id = $1 AND target_id = $2 AND kind = 'report' AND unlinked_at IS NULL`,
      [linkedTask, r3])).rows[0].n;
    expect(await live()).toBe(1);
    const response = await fetch(`${origin}/reports/${r3}`, {
      method: 'PATCH',
      headers: { ...writer.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: 'ldfl c3', task_ids: [linkedTask] }),
    });
    const body = await response.text();
    expect(`${response.status} ${body.slice(0, 160)}`).toMatch(/^200 /);
    expect(await live()).toBe(1);
    expect((await pool.query('SELECT task_ids::text[] AS ids FROM reports WHERE id = $1', [r3])).rows[0].ids).toEqual([linkedTask]);
  });
});
