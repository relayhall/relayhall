/**
 * Card 00dcd30a: THE ACCESS INSPECTION READS CONCEAL WHAT THEIR CALLER MAY NOT READ.
 *
 * Four reads told a caller about rows it may not open:
 *   1. the SELF authority preview (`GET /principals/me/effective-access`, MCP
 *      `relayhall_access_preview`, CLI `access preview`) returned the caller's
 *      stored grant rows and profile selector ids raw, so a grant naming a
 *      deleted Report (answered 404) was listed, and the 50-row window and
 *      `inventoryTruncated` were cut before anything was admitted;
 *   2. the Access Explorer principal hop (`GET /access-explorer/principals/:id`)
 *      returned a non-root viewer's own grant rows raw;
 *   3. SR-3 (`GET /groups/:id/members/:principalId/access`) returned a
 *      steward the Group's grant rows raw;
 *   4. the object access summary (`GET /object-access/:type/:id`, MCP
 *      `relayhall_access_object_get`, CLI `access show`) gave a Task reader its
 *      Phase's confidential flag (and, to a Project reader, the Phase id) when
 *      that reader may not open the Phase.
 *
 * THE PROPERTY (paired, byte-identical): Account A (no Project, no Phase) and
 * its Connector get the SAME BYTES on every plane (REST session, REST bearer,
 * MCP over HTTP, the CLI) whether the database holds only what they may read,
 * or also the hidden rows: a deleted Report that A, its Connector and A's Group
 * hold grants on, that Report in A's profile selector, and the Task's Phase made
 * confidential. The controls show the hidden rows are hidden (404), that a root
 * LOGIN session and the Project owner still see them, and that a steward whose
 * session role maps to an empty scope set never reaches SR-3.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 * Writes principals, projects, phases, tasks, reports, grants, a Group and a
 * profile to a DISPOSABLE database. Runs inside `npm run test:authority-preview`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the concealment pairs measure SQL over real rows, so they never skip. '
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
  throw new Error('The concealment pairs refuse a non-disposable database target');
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
const { insertGroupRow } = require('./support/groupRows');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const SYSTEM_ACTOR = { handle: 'explorer-concealment-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');

/** Visible Task grants per caller: exactly the preview's 50-row inventory window. */
const VISIBLE = 50;

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }

let server: http.Server;
let origin = '';
let ROOT: Caller;
let OWNER_B: Caller;
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let EMPTY_STEWARD: Caller;
let GROUP = '';
let PHASE = '';
let PHASE_TASK = '';
let VISIBLE_REPORT = '';
let PROFILE_RULE_VERSION = '';
let DELETED_REPORT = '';
let MEMBER = '';
let MEMBER_TASK = '';
let CAPPED_CONNECTOR = '';
let VISIBLE_TOOL = '';
const VISIBLE_TASKS: string[] = [];
/** Unreadable Group-owned rows on SR-3: more than the 200-row page. */
const HIDDEN_OWNED = 205;
/** Ids below and above every random UUID, unique per run so the suite reruns on one database. */
const RUN = crypto.randomBytes(2).toString('hex');
const lowId = (index: number): string => `00000000-${RUN}-4000-8000-${String(index).padStart(12, '0')}`;
const highId = (): string => `ffffffff-${RUN}-4000-8000-${crypto.randomBytes(6).toString('hex')}`;

const stamp = (text: string): string => text.replace(/"evaluatedAt":\s*"[^"]*"/g, '"evaluatedAt":"<t>"');

async function call(who: Caller, routePath: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, { headers: { ...who.headers } });
  return { status: response.status, body: await response.text() };
}
const json = async (who: Caller, routePath: string): Promise<any> => JSON.parse((await call(who, routePath)).body);

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<string> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { ...who.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const envelope = await response.json() as any;
  if (envelope.error || envelope.result?.isError) throw new Error(`${name} refused: ${JSON.stringify(envelope).slice(0, 300)}`);
  return stamp(JSON.stringify(JSON.parse(envelope.result.content[0].text)));
}

function cli(who: Caller, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: who.token ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0 || stderr) {
        reject(new Error(`cli ${args.join(' ')} exited ${code}: ${stderr.slice(0, 300)}`));
        return;
      }
      resolve(stamp(JSON.stringify(JSON.parse(stdout))));
    });
  });
}

async function account(role = 'user'): Promise<string> {
  const handle = `ec-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const handle = `ec-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'explorer concealment connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function grant(granteeType: 'principal' | 'group', granteeId: string, resourceType: string, resourceId: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ($1, $2, $3, $4, 'read')`,
    [granteeType, granteeId, resourceType, resourceId]);
}

async function report(owner: string, projectId: string, id: string = crypto.randomUUID()): Promise<string> {
  return String((await pool.query(
    `INSERT INTO reports (id, title, content, author, author_principal_id, account_owner_principal_id, visibility, project_id, origin, status)
     VALUES ($1, $2, 'explorer concealment fixture', 'fixture', $3, $3, 'private', $4, 'standalone', 'active') RETURNING id`,
    [id, `ec-report-${tag()}`, owner, projectId])).rows[0].id);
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

/** Every plane's answer, keyed by caller and read; only `evaluatedAt` is normalised. */
async function snapshot(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const rest = async (who: Caller, routePath: string): Promise<void> => {
    const answer = await call(who, routePath);
    out.set(`${who.label} REST ${routePath}`, `${answer.status} ${stamp(answer.body)}`);
  };
  for (const who of [SESSION_A, CONNECTOR_A]) {
    await rest(who, '/principals/me/effective-access?resourceType=task&limit=50');
    await rest(who, '/principals/me/effective-access?resourceType=report&limit=50');
    await rest(who, `/object-access/task/${PHASE_TASK}`);
    await rest(who, `/access-explorer/principals/${who.principalId}`);
  }
  await rest(SESSION_A, `/groups/${GROUP}/members/${SESSION_A.principalId}/access`);
  await rest(SESSION_A, `/groups/${GROUP}/members/${MEMBER}/access`);
  await rest(SESSION_A, `/access-explorer/principals/${CAPPED_CONNECTOR}`);
  for (const [name, args] of [
    ['relayhall_access_preview', { resourceType: 'task', limit: 50 }],
    ['relayhall_access_preview', { resourceType: 'report', limit: 50 }],
    ['relayhall_access_object_get', { objectType: 'task', objectId: PHASE_TASK }],
  ] as Array<[string, Record<string, unknown>]>) {
    out.set(`${CONNECTOR_A.label} MCP ${name} ${JSON.stringify(args)}`, await mcp(CONNECTOR_A, name, args));
  }
  for (const args of [
    ['access', 'preview', '--resource-type', 'task', '--limit', '50'],
    ['access', 'preview', '--resource-type', 'report', '--limit', '50'],
    ['access', 'show', 'task', PHASE_TASK],
  ]) {
    out.set(`${CONNECTOR_A.label} CLI ${args.join(' ')}`, await cli(CONNECTOR_A, args));
  }
  return out;
}

let BEFORE: Map<string, string>;
let AFTER: Map<string, string>;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT = await sessionCaller('root login session', await account('admin'));
  const ownerB = await account('user');
  OWNER_B = await sessionCaller('owner B session', ownerB);
  const accountA = await account('user');
  SESSION_A = await sessionCaller('account A session', accountA);
  CONNECTOR_A = await connectorCaller('account A connector', accountA,
    ['tasks:read', 'reports:read', 'projects:read', 'phases:read', 'principals:read']);

  const project = String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
    [`ec-project-${tag()}`, ownerB])).rows[0].id);
  PHASE = String((await pool.query(
    `INSERT INTO phases (project_id, name, goal) VALUES ($1, $2, 'explorer concealment phase') RETURNING id`,
    [project, `ec-phase-${tag()}`])).rows[0].id);
  for (let index = 0; index < VISIBLE; index += 1) {
    const id = String((await pool.query(
      `INSERT INTO tasks (title, status, visibility, project_id, phase_id, creator_principal_id, account_owner_principal_id)
       VALUES ($1, 'todo', 'private', $2, $3, $4, $4) RETURNING id`,
      [`ec-task-${index}-${tag()}`, project, index === 0 ? PHASE : null, ownerB])).rows[0].id);
    VISIBLE_TASKS.push(id);
    await grant('principal', accountA, 'task', id);
    await grant('principal', CONNECTOR_A.principalId, 'task', id);
  }
  PHASE_TASK = VISIBLE_TASKS[0];

  // A's Group: A is a member and its live manager; the Group reads one visible Task.
  GROUP = await insertGroupRow(pool, { name: `ec group ${tag()}`, description: 'explorer concealment', featured: false });
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [GROUP, accountA]);
  await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'manager')`, [GROUP, accountA]);
  await grant('group', GROUP, 'task', VISIBLE_TASKS[1]);

  // A profile assigned to A and its Connector, reading one visible Report.
  // Its selector also names the id the hidden Report will take: a published
  // profile version is immutable (AZ-11), so the selector is fixed up front
  // and the hidden row appears under it.
  VISIBLE_REPORT = await report(ownerB, project);
  DELETED_REPORT = crypto.randomUUID();
  const profileId = String((await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`ec-profile-${tag()}`, 'explorer concealment'])).rows[0].id);
  PROFILE_RULE_VERSION = String((await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profileId])).rows[0].id);
  await pool.query(`INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
                    VALUES ($1, 'report', 'exact', ARRAY[$2::uuid, $3::uuid], ARRAY['read'])`,
    [PROFILE_RULE_VERSION, VISIBLE_REPORT, DELETED_REPORT]);
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [PROFILE_RULE_VERSION, profileId]);
  for (const assignee of [accountA, CONNECTOR_A.principalId]) {
    await pool.query(`INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
      [profileId, assignee]);
  }

  // V-88 C1: a plain member M of A's Group reads a Task that A cannot read,
  // through its own grant. A's SR-3 view of M must be narrowed by A's reads,
  // not by M's.
  MEMBER = await account('user');
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [GROUP, MEMBER]);
  MEMBER_TASK = String((await pool.query(
    `INSERT INTO tasks (title, status, visibility, project_id, creator_principal_id, account_owner_principal_id)
     VALUES ($1, 'todo', 'private', $2, $3, $3) RETURNING id`, [`ec-member-task-${tag()}`, project, ownerB])).rows[0].id);
  await grant('principal', MEMBER, 'task', MEMBER_TASK);

  // V-88 C2: a second Connector of A whose own() object cap names the visible
  // Report and the id the hidden Report will take.
  CAPPED_CONNECTOR = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'explorer concealment capped connector', $3::jsonb) RETURNING id`,
    [`ec-capped-${tag()}`, accountA, JSON.stringify({ scopes: 'parent', objects: [
      { resourceType: 'report', selectorForm: 'exact', selectorIds: [VISIBLE_REPORT, DELETED_REPORT], verbs: ['read'] },
    ] })])).rows[0].id);

  // V-88 C3: one Group-owned tool A reads (a Connector, the highest id).
  const toolPrincipal = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'explorer concealment tool', $3::jsonb) RETURNING id`,
    [`ec-tool-${tag()}`, ownerB, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  VISIBLE_TOOL = highId();
  await pool.query(`INSERT INTO services (id, slug, name, kind, status, principal_id) VALUES ($1, $2, $2, 'connector', 'published', $3)`,
    [VISIBLE_TOOL, `ec-tool-${tag()}`, toolPrincipal]);
  await pool.query('INSERT INTO connector_tool_settings (service_id, owner_principal_id) VALUES ($1, $2)', [VISIBLE_TOOL, GROUP]);

  // A second steward whose session role maps to no scope at all.
  const emptySteward = await account('user');
  EMPTY_STEWARD = await sessionCaller('empty-scope steward session', emptySteward);
  await pool.query(`UPDATE auth_sessions SET role_snapshot = '' WHERE principal_id = $1`, [emptySteward]);
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [GROUP, emptySteward]);
  await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'manager')`, [GROUP, emptySteward]);

  BEFORE = await snapshot();

  // THE HIDDEN ROWS. A deleted Report appears under the id A's profile
  // selector names (every point read answers 404); A, its Connector and its
  // Group hold grants on it; and the Task's Phase becomes confidential.
  await report(ownerB, project, DELETED_REPORT);
  await pool.query('UPDATE reports SET deleted_at = NOW() WHERE id = $1', [DELETED_REPORT]);
  for (const [type, id] of [['principal', accountA], ['principal', CONNECTOR_A.principalId], ['group', GROUP]] as const) {
    await grant(type, id, 'report', DELETED_REPORT);
  }
  const restriction = await pool.connect();
  try {
    await restriction.query('BEGIN');
    await restriction.query(`SELECT set_config('relayhall.phase_access_actor', $1, true),
                                    set_config('relayhall.phase_access_reason', 'explorer concealment fixture', true)`, [ownerB]);
    await restriction.query('UPDATE phases SET restricted_access = TRUE WHERE id = $1', [PHASE]);
    await restriction.query('COMMIT');
  } finally { restriction.release(); }

  // V-88 C1: an expired Group grant on the Task M reads and A cannot.
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
     VALUES ('group', $1, 'task', $2, 'read', NOW() - INTERVAL '1 day')`, [GROUP, MEMBER_TASK]);
  // V-88 C3: more Group-owned tool rows than the 200-row page, all with ids
  // below the visible tool, none of which A's point read admits (a tool page
  // reads Connector services only: GET answers 404 for these).
  for (let index = 0; index < HIDDEN_OWNED; index += 1) {
    await pool.query(`INSERT INTO services (id, slug, name, kind, status) VALUES ($1, $2, $2, 'service', 'published')`,
      [lowId(index), `ec-hidden-${index}-${tag()}`]);
    await pool.query('INSERT INTO connector_tool_settings (service_id, owner_principal_id) VALUES ($1, $2)', [lowId(index), GROUP]);
  }

  AFTER = await snapshot();
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('the hidden rows are hidden from Account A', () => {
  it('answers the deleted Report and the confidential Phase as absent, and still admits the Task', async () => {
    for (const who of [SESSION_A, CONNECTOR_A]) {
      expect((await call(who, `/reports/${DELETED_REPORT}`)).status).toBe(404);
      expect((await call(who, `/phases/${PHASE}`)).status).toBe(404);
      expect((await call(who, `/tasks/${PHASE_TASK}`)).status).toBe(200);
      expect((await call(who, `/reports/${VISIBLE_REPORT}`)).status).toBe(200);
      expect((await call(who, `/tasks/${MEMBER_TASK}`)).status).toBe(404);
    }
    expect((await call(SESSION_A, `/tools/${lowId(0)}`)).status).toBe(404);
    expect((await call(SESSION_A, `/tools/${VISIBLE_TOOL}`)).status).toBe(200);
  });
});

describe('paired: the same bytes with and without the hidden rows', () => {
  it('covers every plane the reads are served on', () => {
    expect([...BEFORE.keys()].sort()).toEqual([...AFTER.keys()].sort());
    const planes = new Set([...BEFORE.keys()].map((key) => key.split(' ').find((word) => ['REST', 'MCP', 'CLI'].includes(word))));
    expect([...planes].sort()).toEqual(['CLI', 'MCP', 'REST']);
  });

  it.each([
    ['the SELF preview (session)', 'account A session REST /principals/me/effective-access?resourceType'],
    ['the SELF preview (bearer)', 'account A connector REST /principals/me/effective-access?resourceType'],
    ['the object access summary', '/object-access/task/'],
    ['the Explorer principal hop', '/access-explorer/principals/'],
    ['SR-3 to a steward (itself)', `/members/${'$'}{SELF}/access`],
    ['SR-3 to a steward viewing a member who reads more (V-88 C1)', `/members/${'$'}{MEMBER}/access`],
    ["the principal hop's own() object cap (V-88 C2)", `/access-explorer/principals/${'$'}{CAPPED}`],
    ['MCP relayhall_access_preview', 'MCP relayhall_access_preview'],
    ['MCP relayhall_access_object_get', 'MCP relayhall_access_object_get'],
    ['the CLI', ' CLI '],
  ])('%s', (_label, template) => {
    // The ids exist only once beforeAll ran; the table names them by placeholder.
    const needle = template.replace('${SELF}', SESSION_A.principalId).replace('${MEMBER}', MEMBER)
      .replace('${CAPPED}', CAPPED_CONNECTOR);
    const keys = [...BEFORE.keys()].filter((key) => key.includes(needle));
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect({ key, bytes: AFTER.get(key) }).toEqual({ key, bytes: BEFORE.get(key) });
  });

  it('keeps the 50-row window full of rows the caller reads', () => {
    const bearer = JSON.parse(BEFORE.get('account A connector REST /principals/me/effective-access?resourceType=task&limit=50')!
      .replace(/^\d+ /, '')).access;
    expect(bearer.grants).toHaveLength(VISIBLE);
    expect(bearer.inventoryTruncated).toBe(false);
    expect(bearer.profiles.map((row: any) => row.selectorIds)).toEqual([[VISIBLE_REPORT]]);
  });

  it("keeps the own() cap's readable selector ids (V-88 C2)", () => {
    const hop = JSON.parse(AFTER.get(`account A session REST /access-explorer/principals/${CAPPED_CONNECTOR}`)!
      .replace(/^\d+ /, '')).explorer;
    expect(hop.authority.ownCap.objects.map((rule: any) => rule.selectorIds)).toEqual([[VISIBLE_REPORT]]);
  });

  it("admits SR-3's owned rows before the 200-row cut and the count (V-88 C3)", () => {
    const access = JSON.parse(AFTER.get(`account A session REST /groups/${GROUP}/members/${SESSION_A.principalId}/access`)!
      .replace(/^\d+ /, '')).access;
    expect(access.owned.map((row: any) => row.id)).toEqual([VISIBLE_TOOL]);
    expect(access.ownedTruncated).toBe(false);
  });
});

describe('controls', () => {
  it('a root login session still sees the stored rows and the Phase', async () => {
    const principal = await json(ROOT, `/access-explorer/principals/${SESSION_A.principalId}`);
    expect(principal.explorer.projection).toBe('root');
    expect(principal.explorer.authority.grants.map((row: any) => row.resourceId)).toContain(DELETED_REPORT);
    const sr3 = await json(ROOT, `/groups/${GROUP}/members/${SESSION_A.principalId}/access`);
    expect(sr3.access.grants.map((row: any) => row.resourceId)).toContain(DELETED_REPORT);
    expect(sr3.access.ownedTruncated).toBe(true);
    const memberView = await json(ROOT, `/groups/${GROUP}/members/${MEMBER}/access`);
    expect(memberView.access.grants.map((row: any) => row.resourceId)).toContain(MEMBER_TASK);
    const capped = await json(ROOT, `/access-explorer/principals/${CAPPED_CONNECTOR}`);
    expect(capped.explorer.authority.ownCap.objects[0].selectorIds).toEqual([VISIBLE_REPORT, DELETED_REPORT]);
    const object = await json(ROOT, `/object-access/task/${PHASE_TASK}`);
    expect(object.object).toMatchObject({ phaseRestrictedAccess: true, phaseId: PHASE });
  });

  it('the Project owner, a reader of the Phase, still sees its confidential flag', async () => {
    const object = await json(OWNER_B, `/object-access/task/${PHASE_TASK}`);
    expect(object.object).toMatchObject({ phaseRestrictedAccess: true, phaseId: PHASE });
    expect(object.inheritedSummary.restrictedAccess).toBe(true);
  });

  it('the SELF preview keeps a grant on a Report the caller reads', async () => {
    await grant('principal', SESSION_A.principalId, 'report', VISIBLE_REPORT);
    const access = (await json(SESSION_A, '/principals/me/effective-access?resourceType=report&limit=50')).access;
    expect(access.grants.map((row: any) => row.resourceId)).toContain(VISIBLE_REPORT);
    expect(access.grants.map((row: any) => row.resourceId)).not.toContain(DELETED_REPORT);
  });

  it('a steward whose session role maps to an empty scope set is refused SR-3 at the route ceiling', async () => {
    const answer = await call(EMPTY_STEWARD, `/groups/${GROUP}/members/${SESSION_A.principalId}/access`);
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).details).toEqual({ requiredScopes: ['principals:read'] });
  });
});
