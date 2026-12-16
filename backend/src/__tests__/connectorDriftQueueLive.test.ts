/**
 * Connector option lifecycle, slice OL-3 (card e8abb985, design v0.2 section 5,
 * section 4.2 C2, section 4.5 C3, section 9) - live PostgreSQL 16 + REST + MCP + CLI:
 *   - concealment: a drifted Task the caller cannot read is neither listed nor
 *     counted (the same Task is counted for a reader of it: the control);
 *   - grouping by (Connector, withdrawn address) with counts per holder kind
 *     (Task roles, Project defaults, Blueprint drafts), and keyset paging of one
 *     group (no holder twice, none lost, a foreign or forged cursor refused);
 *   - C2: a reader of the holder who cannot read the Connector gets the class
 *     only - no Connector, address, label, version, date or held value - on
 *     REST, MCP and CLI;
 *   - C3: a free unit input's value is in no group key and no item, on REST,
 *     MCP and CLI;
 *   - the Action Center kind `adjust`: one item per readable Connector for the
 *     holders the caller may change, its seen mark stored under migration 230's
 *     CHECK; nothing about a Connector the caller cannot read.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:option-queue`).
 */
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('connectorDriftQueueLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for connectorDriftQueueLive; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'ol3-drift-queue-live-jwt-0123456789abcdef',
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
const { executionChoicesSettingsService } = require('../services/ExecutionChoicesSettingsService');
const { connectorDriftQueueService } = require('../services/ConnectorDriftQueueService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(240_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const CLI_PATH = path.join(REPO, 'cli', 'relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');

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
interface Connector { serviceId: string; principalId: string; slug: string; name: string; token: string; bearer: Record<string, string> }

async function makeHuman(role: 'admin' | 'user', prefix: string, scopes: string[]): Promise<Caller> {
  const handle = `ol3-${prefix}-${tag()}`;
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

async function makeConnector(owner: Caller, prefix: string, descriptor: unknown, scopes: string[]): Promise<Connector> {
  const slug = `ol3-${prefix}-${tag()}`;
  const name = `OL-3 ${prefix} ${tag()}`;
  const reg = await serviceRegistry.register({ slug, name, kind: 'connector', ownerAccountId: owner.id, descriptor }, owner.id);
  await serviceRegistry.update(reg.id, { status: 'published' }, (await serviceRegistry.getByIdOrSlug(reg.id)).revision, owner.id);
  const principalId = String((await pool.query('SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid', [reg.id])).rows[0].pid);
  const { fullKey } = await principalService.issueCredential(
    { principalId, label: `ck-${slug}`, scopes, createdByPrincipalId: owner.id },
    { principalId: owner.id, handle: owner.handle, authMethod: 'session' },
  );
  return { serviceId: String(reg.id).toLowerCase(), principalId, slug, name, token: fullKey, bearer: { Authorization: `Bearer ${fullKey}` } };
}

async function publish(serviceId: string, descriptor: unknown, actorId: string): Promise<number> {
  const svc = await serviceRegistry.getByIdOrSlug(serviceId);
  const out = await serviceRegistry.publishDescriptor(serviceId, descriptor, svc.revision, actorId);
  return Number(out.descriptorVersion?.version ?? out.version ?? (await serviceRegistry.getByIdOrSlug(serviceId)).currentDescriptorVersion);
}

async function rest(headers: Record<string, string>, method: string, routePath: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (method !== 'GET' && !reqHeaders['Idempotency-Key']) reqHeaders['Idempotency-Key'] = `ol3-${crypto.randomUUID()}`;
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
async function workerTask(owner: Caller, w: Connector, model: string, title: string): Promise<string> {
  const created = await rest(owner.cookieHeader, 'POST', '/tasks', {
    title, autoStart: false, executionProfile: { serviceId: w.serviceId, descriptorVersion: 1, options: {} },
  });
  if (created.status !== 201) throw new Error(`create failed ${created.status}: ${created.text}`);
  const id = String(created.body.task.id).toLowerCase();
  const upd = await pool.query(`UPDATE task_role_profiles SET model = $2 WHERE task_id = $1::uuid AND role = 'implementer'`, [id, model]);
  expect(upd.rowCount).toBe(1);
  return id;
}

const W_V1 = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'w-old', label: 'Old W model' }, { value: 'w-new', label: 'New W model' }] },
    { key: 'effort', label: 'Effort', type: 'enum', values: [{ value: 'low' }, { value: 'high' }] },
  ],
  units: [{
    unitRef: 'flow:ol3', kind: 'workflow', title: 'OL-3 flow', roles: ['implementer'],
    inputs: [{ key: 'notes', label: 'Notes', type: 'string' }],
  }],
};
// v2 withdraws the old model and the unit's free `notes` input.
const W_V2 = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'w-new', label: 'New W model' }] },
    { key: 'effort', label: 'Effort', type: 'enum', values: [{ value: 'low' }, { value: 'high' }] },
  ],
  units: [{ unitRef: 'flow:ol3', kind: 'workflow', title: 'OL-3 flow', roles: ['implementer'], inputs: [] }],
};

const CONNECTOR_SCOPES = ['tasks:read', 'tasks:write', 'tasks:claim', 'projects:read', 'services:read', 'services:invoke', 'reports:write'];
const ADMIN_SCOPES = [
  'tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'phases:read', 'principals:read', 'services:read', 'services:write',
  'services:admin', 'services:invoke', 'blueprints:read', 'blueprints:write',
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
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

const ids = (items: any[]) => items.map((i) => String(i.holder.id));

describe('OL-3 live: the Affected assignments queue', () => {
  let admin: Caller;
  let carol: Caller; // reads the Connector (services:read) and some of the Tasks
  let bob: Caller; // reads one drifted Task, cannot read the Connector (no services:read)
  let dave: Caller; // holds services:read, reads one drifted Task, cannot read the Connector (object cap omits it)
  let w: Connector;
  let readable: string[];
  let hidden: string;
  let clean: string;
  let projectId: string;
  let blueprintId: string;
  let modelKey: string;
  const marker = `ol3-${tag()}`;

  beforeAll(async () => {
    admin = await makeHuman('admin', 'admin', ADMIN_SCOPES);
    carol = await makeHuman('user', 'carol', ['tasks:read', 'tasks:write', 'projects:read', 'phases:read', 'services:read']);
    bob = await makeHuman('user', 'bob', ['tasks:read', 'tasks:write', 'projects:read']);
    dave = await makeHuman('user', 'dave', ['tasks:read', 'tasks:write', 'projects:read', 'services:read']);
    w = await makeConnector(admin, 'w', W_V1, CONNECTOR_SCOPES);
    readable = [];
    for (let i = 0; i < 3; i += 1) readable.push(await workerTask(admin, w, 'w-old', `${marker} drifted ${i}`));
    hidden = await workerTask(admin, w, 'w-old', `${marker} hidden`);
    clean = await workerTask(admin, w, 'w-new', `${marker} clean`);
    // Carol reads three drifted Tasks and the clean one, and may change the first two; the fourth drifted Task is hidden from her.
    for (const tid of [...readable, clean]) await grant([carol.id, carol.callerPrincipalId], 'task', tid, ['read'], admin.id);
    for (const tid of readable.slice(0, 2)) await grant([carol.id, carol.callerPrincipalId], 'task', tid, ['write'], admin.id);
    await grant([bob.id, bob.callerPrincipalId], 'task', readable[0], ['read', 'write'], admin.id);
    await pool.query(
      `UPDATE principals SET own_expression = $2::jsonb WHERE id = $1`,
      [dave.callerPrincipalId, JSON.stringify({ scopes: 'parent', objects: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [readable[0]], verbs: ['read', 'write'] }] })],
    );
    await grant([dave.id, dave.callerPrincipalId], 'task', readable[0], ['read', 'write'], admin.id);

    // A Project carol owns, whose default Verifier holds the withdrawn model too.
    projectId = String((await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id::text AS id`,
      [`${marker} project`, carol.id])).rows[0].id).toLowerCase();
    await pool.query('UPDATE projects SET default_verifier_principal_id = $2 WHERE id = $1', [projectId, w.principalId]);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, model)
       VALUES ('project', $1, 'verifier', $2, 1, 'w-old')`, [projectId, w.serviceId]);
    await grant([carol.callerPrincipalId], 'project', projectId, ['read'], admin.id);

    // An admin Blueprint draft whose Verifier entry holds the withdrawn model.
    const doc = {
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key: `ol3-bp-${tag()}`, name: `${marker} blueprint`, version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [],
      references: [{ kind: 'service', name: w.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'new-project', project: { name: `OL-3 ${tag()}` } },
      phases: [],
      tasks: [{ key: 't1', title: 'Drifted', roleProfiles: { verifier: { service: w.slug, model: 'w-old' } } }],
      humanGates: [],
      reports: [],
      dependencies: [],
    };
    const created = await rest(admin.cookieHeader, 'POST', '/blueprints', doc);
    expect(created.status).toBe(201);
    blueprintId = String(created.body.blueprint.id).toLowerCase();

    // Nothing has drifted yet.
    const before = await rest(admin.bearer, 'GET', `/services/${w.serviceId}/drift`);
    expect(before.status).toBe(200);
    expect(before.body.groups).toEqual([]);
    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);
    modelKey = `${w.serviceId}|model=w-old`;
    for (const who of [admin, carol, bob, dave]) expect((await mcpCall(who.bearer, 'relayhall_brief_compile', { session: true })).isError).toBe(false);
  });

  it('concealment: a drifted Task the caller cannot read is neither listed nor counted', async () => {
    // The control: a reader of every holder counts the hidden Task, the defaults and the draft.
    const all = await rest(admin.bearer, 'GET', `/services/${w.serviceId}/drift`);
    expect(all.status).toBe(200);
    const adminGroup = all.body.groups.find((g: any) => g.key === modelKey);
    expect(adminGroup).toEqual(expect.objectContaining({
      concealed: false, serviceId: w.serviceId, connectorName: w.name, address: 'model=w-old', legacyLabel: 'Old W model',
      classes: ['CHOICE_WITHDRAWN'], retiredInVersion: 2, currentVersion: 2, blocksAutoRun: true,
    }));
    expect(adminGroup.counts).toEqual({ task: 4, projectDefault: 1, phaseDefault: 0, blueprintDraft: 1, total: 6 });

    // Carol reads three of the four drifted Tasks and the Project; she gets exactly those. The clean Task
    // she reads is only behind its pin (PIN_BEHIND, a notice, said only when nothing else is): counted there alone.
    const mine = await rest(carol.bearer, 'GET', `/services/${w.serviceId}/drift`);
    expect(mine.status).toBe(200);
    const group = mine.body.groups.find((g: any) => g.key === modelKey);
    expect(group.counts).toEqual({ task: 3, projectDefault: 1, phaseDefault: 0, blueprintDraft: 0, total: 4 });
    expect(mine.body.counts.holders).toEqual({ task: 4, projectDefault: 1, phaseDefault: 0, blueprintDraft: 0, total: 5 });
    const pin = mine.body.groups.find((g: any) => g.key === `${w.serviceId}|pin:1`);
    expect(pin).toEqual(expect.objectContaining({ classes: ['PIN_BEHIND'], blocksAutoRun: false, legacyLabel: 'v1', currentVersion: 2 }));
    expect(pin.counts).toEqual({ task: 1, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 1 });
    expect(mine.text).not.toContain(hidden);
    expect(mine.text).not.toContain(`${marker} hidden`);
    const page = await rest(carol.bearer, 'GET', `/services/${w.serviceId}/drift?group=${encodeURIComponent(modelKey)}&limit=200`);
    expect(page.status).toBe(200);
    expect(ids(page.body.items).sort()).toEqual([...readable, projectId].sort());
    expect(page.text).not.toContain(hidden);
    expect(ids(page.body.items)).not.toContain(clean);

    // The every-Connector form says the same for this Connector.
    const every = await rest(carol.bearer, 'GET', '/drift');
    expect(every.status).toBe(200);
    expect(every.body.groups.find((g: any) => g.key === modelKey).counts.total).toBe(4);
    expect(every.text).not.toContain(hidden);
  });

  it('grouping and paging: one group per (Connector, address), keyset pages with no holder twice and none lost', async () => {
    const first = await rest(admin.bearer, 'GET', `/drift?group=${encodeURIComponent(modelKey)}&limit=2`);
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.hasMore).toBe(true);
    expect(typeof first.body.nextCursor).toBe('string');
    const seen = [...ids(first.body.items)];
    let cursor = first.body.nextCursor;
    for (let guard = 0; cursor && guard < 10; guard += 1) {
      const next = await rest(admin.bearer, 'GET', `/drift?group=${encodeURIComponent(modelKey)}&limit=2&cursor=${encodeURIComponent(cursor)}`);
      expect(next.status).toBe(200);
      seen.push(...ids(next.body.items));
      cursor = next.body.hasMore ? next.body.nextCursor : null;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual([...readable, hidden, projectId, blueprintId].sort());
    const byKind = (await rest(admin.bearer, 'GET', `/drift?group=${encodeURIComponent(modelKey)}&limit=200`)).body.items
      .reduce((acc: Record<string, number>, i: any) => ({ ...acc, [i.holder.kind]: (acc[i.holder.kind] ?? 0) + 1 }), {});
    expect(byKind).toEqual({ projectDefault: 1, task: 4, blueprintDraft: 1 });

    // The withdrawn address is one group; the clean Task is only behind its pin (a notice), never in the model group.
    const list = await rest(admin.bearer, 'GET', `/services/${w.serviceId}/drift`);
    expect(list.body.groups.filter((g: any) => g.address === 'model=w-old')).toHaveLength(1);
    expect(list.body.groups.map((g: any) => g.key).sort()).toEqual([modelKey, `${w.serviceId}|pin:1`].sort());
    const pinPage = await rest(admin.bearer, 'GET', `/drift?group=${encodeURIComponent(`${w.serviceId}|pin:1`)}&limit=200`);
    expect(ids(pinPage.body.items)).toContain(clean);
    expect(pinPage.body.items).toEqual([expect.objectContaining({ classes: ['PIN_BEHIND'], blocksAutoRun: false, pinnedVersion: 1, currentVersion: 2 })]);
    expect(seen).not.toContain(clean);

    // Refusals: an unknown parameter, a forged cursor, paging without a group, a group the caller has not.
    expect((await rest(admin.bearer, 'GET', '/drift?serviceId=x')).body.code).toBe('UNKNOWN_FIELD');
    expect((await rest(admin.bearer, 'GET', `/drift?group=${encodeURIComponent(modelKey)}&cursor=not-a-cursor`)).status).toBe(400);
    expect((await rest(admin.bearer, 'GET', '/drift?limit=5')).status).toBe(400);
    expect((await rest(admin.bearer, 'GET', `/drift?group=${encodeURIComponent(modelKey)}&limit=201`)).status).toBe(400);
    const none = await rest(carol.bearer, 'GET', '/drift?group=concealed%7CVERSION_RETIRED');
    expect([none.status, none.body.code]).toEqual([404, 'DRIFT_GROUP_NOT_FOUND']);
  });

  it('C2: a reader of the holder without read on the Connector gets the class only, on REST, MCP and CLI', async () => {
    const FORBIDDEN = ['Old W model', 'w-old', 'model=w-old', w.serviceId, w.name, w.slug, 'legacyLabel', 'retiredInVersion', 'retiredAt', 'heldValue', 'address', 'currentVersion', 'pinnedVersion'];
    // Unconditional: Bob (no services:read scope) cannot read the Connector (403 scope ceiling), and can read the Task.
    expect((await rest(bob.bearer, 'GET', `/services/${w.serviceId}/descriptor`)).status).toBe(403);
    expect((await rest(bob.bearer, 'GET', `/tasks/${readable[0]}`)).status).toBe(200);

    const list = await rest(bob.bearer, 'GET', '/drift');
    expect(list.status).toBe(200);
    expect(list.body.groups).toEqual([
      { key: 'concealed|CHOICE_WITHDRAWN', concealed: true, classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true,
        counts: { task: 1, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 1 } },
    ]);
    for (const f of FORBIDDEN) expect(list.text).not.toContain(f);
    const page = await rest(bob.bearer, 'GET', '/drift?group=concealed%7CCHOICE_WITHDRAWN');
    expect(page.status).toBe(200);
    expect(page.body.items).toEqual([
      { holder: expect.objectContaining({ kind: 'task', id: readable[0], role: 'implementer' }), classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true },
    ]);
    for (const f of FORBIDDEN) expect(page.text).not.toContain(f);
    // The one-Connector form is the Connector's own read: refused at the services:read route ceiling (403).
    const point = await rest(bob.bearer, 'GET', `/services/${w.serviceId}/drift`);
    expect(point.status).toBe(403);
    for (const f of ['Old W model', 'model=w-old', 'legacyLabel']) expect(point.text).not.toContain(f);

    // Dave holds services:read AND reads the drifted Task, yet cannot read Connector w (cap omits service):
    // /services/:id/drift passes the route ceiling and conceals the unreadable Connector as 404, while
    // /drift returns class-only concealed groups on REST, MCP, and CLI.
    expect((await rest(dave.bearer, 'GET', `/services/${w.serviceId}/descriptor`)).status).toBe(404);
    expect((await rest(dave.bearer, 'GET', `/tasks/${readable[0]}`)).status).toBe(200);
    const daveList = await rest(dave.bearer, 'GET', '/drift');
    expect(daveList.status).toBe(200);
    expect(daveList.body.groups).toEqual([
      { key: 'concealed|CHOICE_WITHDRAWN', concealed: true, classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true,
        counts: { task: 1, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 1 } },
    ]);
    for (const f of FORBIDDEN) expect(daveList.text).not.toContain(f);
    const davePage = await rest(dave.bearer, 'GET', '/drift?group=concealed%7CCHOICE_WITHDRAWN');
    expect(davePage.status).toBe(200);
    expect(davePage.body.items).toEqual([
      { holder: expect.objectContaining({ kind: 'task', id: readable[0], role: 'implementer' }), classes: ['CHOICE_WITHDRAWN'], blocksAutoRun: true },
    ]);
    for (const f of FORBIDDEN) expect(davePage.text).not.toContain(f);
    const davePoint = await rest(dave.bearer, 'GET', `/services/${w.serviceId}/drift`);
    expect([davePoint.status, davePoint.body?.code]).toEqual([404, 'RESOURCE_NOT_FOUND']);
    for (const f of FORBIDDEN) expect(davePoint.text).not.toContain(f);
    const daveCli = await cliRun(dave.token, ['drift']);
    expect(daveCli.code).toBe(0);
    expect(daveCli.stdout).toContain('a Connector you cannot read');
    expect(daveCli.stdout).toContain('CHOICE_WITHDRAWN');
    for (const f of FORBIDDEN) expect(daveCli.stdout).not.toContain(f);
    const daveMcp = await mcpCall(dave.bearer, 'relayhall_connector_drift_list', {});
    expect(daveMcp.isError).toBe(false);
    expect(daveMcp.text).toContain('concealed|CHOICE_WITHDRAWN');
    for (const f of FORBIDDEN) expect(daveMcp.text).not.toContain(f);
    const daveMcpPoint = await mcpCall(dave.bearer, 'relayhall_connector_drift_list', { serviceId: w.serviceId });
    expect(daveMcpPoint.isError).toBe(true);
    for (const f of FORBIDDEN) expect(daveMcpPoint.text).not.toContain(f);

    const cli = await cliRun(bob.token, ['drift']);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toContain('a Connector you cannot read');
    expect(cli.stdout).toContain('CHOICE_WITHDRAWN');
    for (const f of FORBIDDEN) expect(cli.stdout).not.toContain(f);
    const cliJson = await cliRun(bob.token, ['drift', '--group', 'concealed|CHOICE_WITHDRAWN', '--json']);
    expect(cliJson.code).toBe(0);
    expect(cliJson.stdout).toContain(readable[0]);
    for (const f of FORBIDDEN) expect(cliJson.stdout).not.toContain(f);

    // MCP answers what REST answers (E537): class-only groups, concise and detailed alike.
    for (const format of ['concise', 'detailed']) {
      const mcp = await mcpCall(bob.bearer, 'relayhall_connector_drift_list', { response_format: format });
      expect(mcp.isError).toBe(false);
      expect(mcp.text).toContain('concealed|CHOICE_WITHDRAWN');
      for (const f of FORBIDDEN) expect(mcp.text).not.toContain(f);
    }
    const mcpPage = await mcpCall(bob.bearer, 'relayhall_connector_drift_list', { group: 'concealed|CHOICE_WITHDRAWN' });
    expect(mcpPage.text).toContain(readable[0]);
    for (const f of FORBIDDEN) expect(mcpPage.text).not.toContain(f);
    const mcpPoint = await mcpCall(bob.bearer, 'relayhall_connector_drift_list', { serviceId: w.serviceId });
    expect(mcpPoint.isError).toBe(true);
    for (const f of ['Old W model', 'model=w-old', 'legacyLabel']) expect(mcpPoint.text).not.toContain(f);

    // The reader of the Connector sees the detail for the same Task (the control).
    const carolPage = await rest(carol.bearer, 'GET', `/drift?group=${encodeURIComponent(modelKey)}&limit=200`);
    const item = carolPage.body.items.find((i: any) => i.holder.id === readable[0]);
    expect(item).toEqual(expect.objectContaining({ legacyLabel: 'Old W model', heldValue: 'w-old', retiredInVersion: 2, pinnedVersion: 1, currentVersion: 2 }));
  });

  it('C3: a free unit input value is in no group key and no item, on REST, MCP and CLI', async () => {
    const SENTINEL = `SENTINEL-${crypto.randomBytes(8).toString('hex')}`;
    const v = await makeConnector(admin, 'c3', W_V1, CONNECTOR_SCOPES);
    const tid = await workerTask(admin, v, 'w-new', `${marker} c3`);
    await pool.query(
      `UPDATE task_role_profiles SET unit_ref = 'flow:ol3', unit_inputs = $2::jsonb WHERE task_id = $1 AND role = 'implementer'`,
      [tid, JSON.stringify({ notes: SENTINEL })]);
    expect(await publish(v.serviceId, W_V2, admin.id)).toBe(2);

    const list = await rest(admin.bearer, 'GET', `/services/${v.serviceId}/drift`);
    expect(list.status).toBe(200);
    const key = `${v.serviceId}|unitInput:flow:ol3.notes`;
    expect(list.body.groups.map((g: any) => g.key)).toEqual([key]);
    expect(list.body.groups.find((g: any) => g.key === key)).toEqual(expect.objectContaining({ legacyLabel: 'Notes', classes: ['CHOICE_WITHDRAWN'] }));
    const page = await rest(admin.bearer, 'GET', `/services/${v.serviceId}/drift?group=${encodeURIComponent(key)}`);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.items[0].heldValue).toBeUndefined();
    const every = await rest(admin.bearer, 'GET', '/drift');
    const mcpList = await mcpCall(admin.bearer, 'relayhall_connector_drift_list', { serviceId: v.serviceId, response_format: 'detailed' });
    const mcpPage = await mcpCall(admin.bearer, 'relayhall_connector_drift_list', { serviceId: v.serviceId, group: key });
    const cliList = await cliRun(admin.token, ['drift', '--connector', v.serviceId]);
    const cliPage = await cliRun(admin.token, ['drift', '--connector', v.serviceId, '--group', key, '--json']);
    expect(mcpList.isError).toBe(false);
    expect(mcpPage.isError).toBe(false);
    expect(mcpPage.text).toContain(tid);
    expect(cliPage.stdout).toContain(tid);
    for (const blob of [list.text, page.text, every.text, mcpList.text, mcpPage.text, cliList.stdout, cliPage.stdout]) {
      expect(blob).not.toContain(SENTINEL);
    }
  });

  it('MCP: the reader of the Connector lists the groups and pages one group', async () => {
    const concise = await mcpCall(carol.bearer, 'relayhall_connector_drift_list', { serviceId: w.serviceId });
    expect(concise.isError).toBe(false);
    expect(concise.text).toContain('Old W model');
    expect(concise.text).toContain('tasks 3, project defaults 1');
    expect(concise.text).not.toContain(hidden);
    const paged = await mcpCall(carol.bearer, 'relayhall_connector_drift_list', { group: modelKey, limit: 2 });
    expect(paged.isError).toBe(false);
    expect(paged.text).toContain('more: cursor');
    expect((await mcpCall(carol.bearer, 'relayhall_connector_drift_list', { cursor: 'x' })).isError).toBe(true);
    const cli = await cliRun(carol.token, ['drift', '--connector', w.slug]);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toContain('Old W model');
    expect(cli.stdout).not.toContain(hidden);
  });

  it('Action Center: one adjust item per readable Connector for the holders the caller may change; its seen mark is stored (migration 230)', async () => {
    const actions = await rest(carol.cookieHeader, 'GET', '/notifications/actions');
    expect(actions.status).toBe(200);
    const adjust = (actions.body.items as any[]).filter((i) => i.kind === 'adjust');
    expect(adjust).toEqual([expect.objectContaining({
      key: `adjust:${w.serviceId}`, kind: 'adjust', seen: false, reasons: ['needs-adjustment'],
      object: { type: 'service', id: w.serviceId, title: w.name },
      href: `/settings/connections?affected=${w.serviceId}`,
      // Two Tasks carol may write (not the third she only reads, not the hidden one) and the default of her Project.
      detail: { counts: { task: 2, projectDefault: 1, phaseDefault: 0, blueprintDraft: 0, total: 3 } },
    })]);
    expect(actions.body.counts.adjust).toBe(1);

    const marked = await rest(carol.cookieHeader, 'POST', '/notifications/actions/seen', { keys: [`adjust:${w.serviceId}`] });
    expect(marked.status).toBe(200);
    expect(marked.body.marked).toBe(1);
    const row = await pool.query('SELECT item_key FROM notification_action_seen WHERE principal_id = $1', [carol.id]);
    expect(row.rows.map((r: any) => r.item_key)).toContain(`adjust:${w.serviceId}`);
    const again = await rest(carol.cookieHeader, 'GET', '/notifications/actions');
    expect((again.body.items as any[]).find((i) => i.kind === 'adjust').seen).toBe(true);
    // Migration 230's CHECK: the new kind is admitted, an unknown one still is not.
    await expect(pool.query(`INSERT INTO notification_action_seen (principal_id, item_key, since) VALUES ($1, 'bogus:1', now())`, [carol.id]))
      .rejects.toThrow(/notification_action_seen_item_key_shape/);

    // The owner queue over MCP and the CLI name the kind for carol's own credential.
    const mcp = await mcpCall(carol.bearer, 'relayhall_action_items_list', { kind: 'adjust' });
    expect(mcp.isError).toBe(false);
    expect(mcp.text).toContain(`[adjust] ${w.serviceId}`);
    const cli = await cliRun(carol.token, ['actions', '--kind', 'adjust']);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toContain(w.serviceId);

    // Bob's credential cannot read the Connector: no adjust item and nothing about it, on REST or MCP.
    const bobActions = await rest(bob.bearer, 'GET', '/notifications/actions');
    expect(bobActions.status).toBe(200);
    expect((bobActions.body.items as any[]).filter((i) => i.kind === 'adjust')).toEqual([]);
    const bobMcp = await mcpCall(bob.bearer, 'relayhall_action_items_list', {});
    for (const blob of [bobActions.text, bobMcp.text]) for (const f of [w.serviceId, w.name]) expect(blob).not.toContain(f);
  });

  it('adjust uses the owner’s private mark but only the bearer’s own counts, including concurrent polls and revocations', async () => {
    const key = `adjust:${w.serviceId}`;
    const previousTtl = process.env.RELAYHALL_POLL_CACHE_TTL_MS;
    const previousRule = (await pool.query('SELECT own_expression FROM principals WHERE id = $1', [carol.callerPrincipalId])).rows[0].own_expression;
    process.env.RELAYHALL_POLL_CACHE_TTL_MS = '10000';
    const own = () => rest(carol.cookieHeader, 'GET', '/notifications/actions');
    const owner = () => rest(carol.bearer, 'GET', '/notifications/actions/owner');
    const get = (response: Awaited<ReturnType<typeof rest>>) => {
      expect(response.status).toBe(200);
      for (const value of [...readable, hidden, projectId, blueprintId, 'w-old', 'CHOICE_WITHDRAWN']) {
        expect(response.text).not.toContain(value);
      }
      expect(response.text).not.toMatch(/digest|adjustMembers|members|holder|taskKey|private draft/i);
      return response.body.items.find((item: any) => item.key === key);
    };
    const revoke = (who: string, ids: string[]) => pool.query(
      `DELETE FROM grants WHERE grantee_type = 'principal' AND grantee_id = $1
         AND resource_type = 'task' AND resource_id = ANY($2::uuid[]) AND verb = 'write'`, [who, ids]);
    try {
      const mark = await rest(carol.cookieHeader, 'POST', '/notifications/actions/seen', { keys: [key] });
      expect(get(mark).seen).toBe(true);
      const [person, narrower, agent, concealed] = await Promise.all([
        own(), owner(), rest(carol.bearer, 'GET', '/notifications/actions'),
        rest(dave.bearer, 'GET', '/notifications/actions/owner'),
      ]);
      expect(get(person).detail.counts.total).toBe(3);
      expect(get(narrower)).toMatchObject({ waitingOn: 'both', seen: true, detail: { counts: { total: 2 } } });
      expect(get(agent)).toMatchObject({ seen: false, detail: { counts: { total: 2 } } });
      expect(get(concealed)).toBeUndefined();
      expect(concealed.text).not.toContain(w.serviceId);
      expect(concealed.text).not.toContain(w.name);

      // No HTTP write invalidation: a background revocation must take effect even within the normal poll TTL.
      // Limit the credential itself because its owning person still has write.
      await pool.query('UPDATE principals SET own_expression = $2::jsonb WHERE id = $1', [carol.callerPrincipalId,
        { scopes: 'parent', objects: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [w.serviceId], verbs: ['read'] }] }]);
      const accountOnly = get(await owner());
      expect(accountOnly).toMatchObject({ waitingOn: 'account', seen: true });
      expect(accountOnly.detail).toEqual({});
      await grant([carol.id], 'task', readable[2], ['write'], admin.id);
      const [updated, projected] = await Promise.all([own(), owner()]);
      expect(get(updated)).toMatchObject({ seen: false, detail: { counts: { total: 4 } } });
      expect(get(projected)).toMatchObject({ waitingOn: 'account', seen: false });
      expect(get(projected).detail).toEqual({});
      await revoke(carol.id, [readable[2]]);
      expect(get(await own())).toMatchObject({ seen: true, detail: { counts: { total: 3 } } });
    } finally {
      if (previousTtl === undefined) delete process.env.RELAYHALL_POLL_CACHE_TTL_MS;
      else process.env.RELAYHALL_POLL_CACHE_TTL_MS = previousTtl;
      await pool.query('UPDATE principals SET own_expression = $2::jsonb WHERE id = $1', [carol.callerPrincipalId, previousRule]);
      await revoke(carol.id, [readable[2]]);
    }
  });

  it('a warm poll reflects a newly blocking NEVER_OFFERED role without publishing a descriptor', async () => {
    const key = `adjust:${w.serviceId}`;
    // Simulate a setting read only; leave the database setting untouched.
    const enforcement = jest.spyOn(executionChoicesSettingsService, 'isEnforced').mockResolvedValue(false);
    const read = async () => (await rest(carol.cookieHeader, 'GET', '/notifications/actions')).body.items
      .find((item: any) => item.key === key);
    const model = (value: string) => pool.query(
      "UPDATE task_role_profiles SET model = $2 WHERE task_id = $1 AND role = 'implementer'", [readable[1], value]);
    try {
      await model('never-in-catalog');
      await rest(carol.cookieHeader, 'POST', '/notifications/actions/seen', { keys: [key] });
      const first = await read();
      expect(first).toMatchObject({ seen: true, detail: { counts: { total: 2 } } });
      enforcement.mockClear().mockResolvedValue(true);
      expect(await read()).toMatchObject({ since: first.since, seen: false, detail: { counts: { total: 3 } } });
      expect(enforcement).toHaveBeenCalledTimes(1);
      enforcement.mockResolvedValue(false);
      expect(await read()).toMatchObject({ seen: true, detail: { counts: { total: 2 } } });
    } finally {
      enforcement.mockRestore();
      await model('w-old');
    }
  });

  it('a transaction sees each of its profile changes without contaminating concurrent pool reads', async () => {
    const actor = {
      principalId: carol.id, role: 'user', handle: carol.handle, authenticated: true,
      scopes: ['tasks:read', 'tasks:write', 'services:read', 'projects:read'],
    };
    const client = await pool.connect();
    const total = async (db: typeof pool) => (await connectorDriftQueueService.adjustSummaries(db, actor))
      .find((item: { serviceId: string }) => item.serviceId === w.serviceId).counts.total;
    try {
      expect(await total(pool)).toBe(3);
      await client.query('BEGIN');
      for (const model of ['w-new', 'w-old', 'w-new']) {
        await client.query("UPDATE task_role_profiles SET model = $2 WHERE task_id = $1 AND role = 'implementer'",
          [readable[0], model]);
        expect(await total(client)).toBe(model === 'w-old' ? 3 : 2);
      }
      expect(await total(pool)).toBe(3);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await total(pool)).toBe(3);
  });

  it('migration 244: legacy and malformed marks fail closed, re-mark replaces membership, equal-size replacements resurface', async () => {
    const key = `adjust:${w.serviceId}`;
    const read = async (request?: { keys: string[] } | { all: true }) => {
      const response = request
        ? await rest(carol.cookieHeader, 'POST', '/notifications/actions/seen', request)
        : await rest(carol.cookieHeader, 'GET', '/notifications/actions');
      expect(response.status).toBe(200);
      expect(response.text).not.toMatch(/digest|members|holder|taskKey|CHOICE_WITHDRAWN/i);
      return response.body.items.find((item: any) => item.key === key);
    };
    const saved = async (): Promise<Buffer> => {
      const { rows } = await pool.query(
        'SELECT adjust_holder_digests AS packed FROM notification_action_seen WHERE principal_id = $1 AND item_key = $2',
        [carol.id, key]);
      expect(rows).toHaveLength(1);
      return rows[0].packed;
    };
    const model = (id: string, value: string) => pool.query(
      "UPDATE task_role_profiles SET model = $2 WHERE task_id = $1 AND role = 'implementer'", [id, value]);
    const initial = await read({ keys: [key] });
    const original = await saved();
    expect(original).toHaveLength(3 * 32);
    for (const invalid of [null, Buffer.alloc(0), original.subarray(1), Buffer.concat([original, original])]) {
      await pool.query('UPDATE notification_action_seen SET adjust_holder_digests = $3 WHERE principal_id = $1 AND item_key = $2',
        [carol.id, key, invalid]);
      expect((await read()).seen).toBe(false);
    }
    expect((await read({ all: true })).seen).toBe(true);
    expect((await saved()).equals(original)).toBe(true);
    await pool.query("UPDATE tasks SET title = title || ' edited' WHERE id = $1", [readable[0]]);
    expect((await read()).seen).toBe(true);

    // A member that returns before re-marking is the same holder. A new one is not.
    await model(readable[0], 'w-new');
    expect(await read()).toMatchObject({ seen: true, detail: { counts: { total: 2 } } });
    await model(readable[0], 'w-old');
    expect((await read()).seen).toBe(true);
    await grant([carol.id], 'task', clean, ['write'], admin.id);
    await model(readable[0], 'w-new');
    await model(clean, 'w-old');
    expect(await read()).toMatchObject({ seen: false, since: initial.since, detail: { counts: { total: 3 } } });
    expect((await read({ all: true })).seen).toBe(true);
    expect((await saved()).equals(original)).toBe(false);
    await model(clean, 'w-new');
    expect((await read()).seen).toBe(true);
    await model(readable[0], 'w-old');
    expect((await read()).seen).toBe(false);
    await read({ keys: [key] });
    expect((await saved()).equals(original)).toBe(true);
    expect((await read()).seen).toBe(true);

    const next = { ...W_V2, options: W_V2.options.map(option => ({ ...option, label: option.label + ' (updated)' })) };
    expect(await publish(w.serviceId, next, admin.id)).toBe(3);
    const changed = await read();
    expect(changed.since).not.toBe(initial.since);
    expect(changed.seen).toBe(false);
  });

  it('a rolled-back version cannot hide the adjustment for a different committed descriptor at the same number', async () => {
    const person = await makeHuman('user', 'rollback', ['tasks:read', 'tasks:write', 'services:read']);
    const connector = await makeConnector(admin, 'rollback', W_V1, CONNECTOR_SCOPES);
    const task = await workerTask(admin, connector, 'w-old', `${marker} rollback`);
    await grant([person.id], 'task', task, ['read', 'write'], admin.id);
    const actor = {
      principalId: person.id, role: 'user', handle: person.handle, authenticated: true,
      scopes: ['tasks:read', 'tasks:write', 'services:read'],
    };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const proposed = JSON.stringify({ ...W_V1, units: [] }); // Still offers the held model.
      await client.query(
        `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
         VALUES ($1, 2, $2::jsonb, $3)`,
        [connector.serviceId, proposed, crypto.createHash('sha256').update(proposed).digest('hex')]);
      await client.query('UPDATE services SET current_descriptor_version = 2 WHERE id = $1', [connector.serviceId]);
      expect(await connectorDriftQueueService.adjustSummaries(client, actor)).toEqual([]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await publish(connector.serviceId, W_V2, admin.id)).toBe(2); // Withdraws the held model.
    for (let i = 0; i < 2; i++) {
      const response = await rest(person.cookieHeader, 'GET', '/notifications/actions');
      expect(response.status).toBe(200);
      expect(response.body.items.filter((item: any) => item.kind === 'adjust')).toEqual([
        expect.objectContaining({ key: `adjust:${connector.serviceId}`, seen: false, detail: {
          counts: { task: 1, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 1 },
        } }),
      ]);
    }
  });

  it('a warm adjustment stays present and acknowledged when another Connector loads 1,024 versions', async () => {
    const person = await makeHuman('user', 'history', ['tasks:read', 'tasks:write', 'services:read']);
    const early = await makeConnector(admin, 'early', W_V1, CONNECTOR_SCOPES);
    const other = await makeConnector(admin, 'many', W_V1, CONNECTOR_SCOPES);
    const earlyTask = await workerTask(admin, early, 'w-old', `${marker} early`);
    const otherTask = await workerTask(admin, other, 'w-old', `${marker} many`);
    await grant([person.id], 'task', earlyTask, ['read', 'write'], admin.id);
    expect(await publish(early.serviceId, W_V2, admin.id)).toBe(2);
    const mark = await rest(person.cookieHeader, 'POST', '/notifications/actions/seen', { keys: [`adjust:${early.serviceId}`] });
    expect(mark.body.marked).toBe(1);
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       SELECT $1, n, body, encode(sha256(convert_to(body::text, 'UTF8')), 'hex')
         FROM (SELECT n, jsonb_set($2::jsonb, '{options,0,label}', to_jsonb('Model ' || n::text)) AS body
                 FROM generate_series(2, 1024) AS n) versions`, [other.serviceId, JSON.stringify(W_V2)]);
    await pool.query('UPDATE services SET current_descriptor_version = 1024 WHERE id = $1', [other.serviceId]);
    await grant([person.id], 'task', otherTask, ['read', 'write'], admin.id);

    for (let i = 0; i < 2; i++) {
      const response = await rest(person.cookieHeader, 'GET', '/notifications/actions');
      expect(response.status).toBe(200);
      expect(response.body.counts.adjust).toBe(2);
      for (const connector of [early, other]) {
        const item = response.body.items.find((it: any) => it.key === `adjust:${connector.serviceId}`);
        expect(item).toMatchObject({ seen: connector === early, detail: { counts: { total: 1, task: 1 } } });
      }
    }
  });
});
