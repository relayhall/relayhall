/**
 * Connector option lifecycle, slice OL-4 (card e8abb985, design v0.2 sections 6,
 * 4.5 and 7; Amendment 1; D-69, D-70) - the bulk remap on live PostgreSQL 16,
 * through REST, MCP and the CLI:
 *   - the dry run writes nothing and answers before, after, cleared[],
 *     eligibility, the stale change requests and the previewHash;
 *   - a stale hash is 409 REMAP_PREVIEW_STALE and nothing is written;
 *   - an item the caller may read but not change singly is `not_yours` and is
 *     never written; a Blueprint version in review is `not_a_draft` (A4);
 *   - every item goes through its ordinary writer: the re-pin cascade is listed
 *     in cleared[], the timeline entry names the batch, and the owner notice is
 *     the one a single edit gives (none for a login session: D-70);
 *   - a Project default is a full replace whose cascade is listed in cleared[];
 *   - replay with the same Idempotency-Key returns the first answer and writes
 *     once (operation connector.drift.remap, migration 235);
 *   - pending task.execution_settings requests go stale;
 *   - the apply is a login-session act; the MCP tool is the dry run only;
 *   - C3: a free unit input's sentinel value is in no preview, no hash input
 *     and no audit row (and in no timeline row).
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:option-remap`).
 */
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('connectorDriftRemapLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for connectorDriftRemapLive; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'ol4-drift-remap-live-jwt-0123456789abcdef',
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
const { stepUpService } = require('../services/StepUpService');
const { taskExecutionSettingsStaleReason } = require('../services/TaskExecutionChangeTargets');
const { parseRemapBody, remapHashInput } = require('../routes/driftRemap');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(300_000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const CLI_PATH = path.join(REPO, 'cli', 'relayhall');
const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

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
interface Connector { serviceId: string; principalId: string; slug: string; name: string }

async function makeHuman(role: 'admin' | 'user', prefix: string, scopes: string[]): Promise<Caller> {
  const handle = `ol4-${prefix}-${tag()}`;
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

async function makeConnector(owner: Caller, prefix: string, descriptor: unknown): Promise<Connector> {
  const slug = `ol4-${prefix}-${tag()}`;
  const name = `OL-4 ${prefix} ${tag()}`;
  const reg = await serviceRegistry.register({ slug, name, kind: 'connector', ownerAccountId: owner.id, descriptor }, owner.id);
  await serviceRegistry.update(reg.id, { status: 'published' }, (await serviceRegistry.getByIdOrSlug(reg.id)).revision, owner.id);
  const principalId = String((await pool.query('SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid', [reg.id])).rows[0].pid);
  // A live credential: the assignee chain must be live for a Task to name the Connector.
  await principalService.issueCredential(
    { principalId, label: `ck-${slug}`, scopes: CONNECTOR_SCOPES, createdByPrincipalId: owner.id },
    { principalId: owner.id, handle: owner.handle, authMethod: 'session' },
  );
  return { serviceId: String(reg.id).toLowerCase(), principalId, slug, name };
}

async function publish(serviceId: string, descriptor: unknown, actorId: string): Promise<number> {
  const svc = await serviceRegistry.getByIdOrSlug(serviceId);
  const out = await serviceRegistry.publishDescriptor(serviceId, descriptor, svc.revision, actorId);
  return Number(out.descriptorVersion?.version ?? out.version ?? (await serviceRegistry.getByIdOrSlug(serviceId)).currentDescriptorVersion);
}

async function rest(headers: Record<string, string>, method: string, routePath: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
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

/** A Task on Connector `w` pinned at v1 holding tone=warm, its worker holding `model`. */
async function workerTask(owner: Caller, w: Connector, model: string, title: string, options: Record<string, unknown> = { tone: 'warm' }): Promise<string> {
  const created = await rest(owner.cookieHeader, 'POST', '/tasks', {
    title, autoStart: false, executionProfile: { serviceId: w.serviceId, descriptorVersion: 1, options },
  });
  if (created.status !== 201) throw new Error(`create failed ${created.status}: ${created.text}`);
  const id = String(created.body.task.id).toLowerCase();
  const upd = await pool.query(`UPDATE task_role_profiles SET model = $2 WHERE task_id = $1::uuid AND role = 'implementer'`, [id, model]);
  expect(upd.rowCount).toBe(1);
  return id;
}

async function implementer(taskId: string): Promise<{ model: string | null; version: number | null; options: Record<string, unknown> }> {
  const r = (await pool.query(
    `SELECT model, descriptor_version, options FROM task_role_profiles WHERE task_id = $1::uuid AND role = 'implementer'`, [taskId])).rows[0];
  return { model: r?.model ?? null, version: r?.descriptor_version ?? null, options: r?.options ?? {} };
}

async function clearedEntries(taskId: string): Promise<any[]> {
  return (await pool.query(
    `SELECT metadata FROM task_stream_entries WHERE task_id = $1::uuid AND event_type = 'task.connector_settings_cleared' ORDER BY created_at`,
    [taskId])).rows.map((r: any) => r.metadata);
}

async function notices(taskId: string): Promise<number> {
  return Number((await pool.query(
    `SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'task.connector_settings_cleared.notice' AND resource_id = $1`, [taskId])).rows[0].n);
}

async function remapAudits(serviceId: string): Promise<any[]> {
  return (await pool.query(
    `SELECT metadata FROM audit_events WHERE action = 'connector.drift.remap' AND resource_id = $1 ORDER BY occurred_at`, [serviceId])).rows
    .map((r: any) => r.metadata);
}

/** Every row a write could touch, for "nothing was written". */
async function snapshot(): Promise<string> {
  const q = async (sql: string) => JSON.stringify((await pool.query(sql)).rows);
  return [
    await q('SELECT task_id, role, service_id, descriptor_version, model, effort, options, unit_ref, unit_inputs FROM task_role_profiles ORDER BY task_id, role'),
    await q('SELECT id, model, execution_descriptor_version, execution_profile, updated_at FROM tasks ORDER BY id'),
    await q('SELECT scope_type, scope_id, role, descriptor_version, model, options, updated_at FROM scope_default_role_profiles ORDER BY scope_id, role'),
    await q('SELECT blueprint_id, version, content_sha256, status FROM blueprint_versions ORDER BY blueprint_id, version'),
    await q('SELECT COUNT(*)::int AS n FROM task_stream_entries'),
    await q('SELECT COUNT(*)::int AS n FROM audit_events'),
    await q('SELECT COUNT(*)::int AS n FROM operation_idempotency_records'),
  ].join('\n');
}

const W_V1 = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'w-old', label: 'Old W model' }, { value: 'w-new', label: 'New W model' }] },
    { key: 'tone', label: 'Tone', type: 'enum', values: [{ value: 'warm', label: 'Warm' }, { value: 'cool', label: 'Cool' }] },
  ],
  units: [{
    unitRef: 'flow:ol4', kind: 'workflow', title: 'OL-4 flow', roles: ['implementer'],
    inputs: [{ key: 'notes', label: 'Notes', type: 'string' }, { key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'a' }, { value: 'b' }] }],
  }],
};
// v2 withdraws the old model, the warm tone and the unit's free `notes` input.
const W_V2 = {
  options: [
    { key: 'model', label: 'Model', type: 'enum', values: [{ value: 'w-new', label: 'New W model' }] },
    { key: 'tone', label: 'Tone', type: 'enum', values: [{ value: 'cool', label: 'Cool' }] },
  ],
  units: [{ unitRef: 'flow:ol4', kind: 'workflow', title: 'OL-4 flow', roles: ['implementer'], inputs: [{ key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'a' }, { value: 'b' }] }] }],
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

const MODEL = 'model=w-old';
const REPLACE = { address: MODEL, action: 'replace', target: { value: 'w-new' } };
const remapPath = (serviceId: string, dryRun: boolean) => `/services/${serviceId}/drift/remap${dryRun ? '?dryRun=true' : ''}`;
const byId = (items: any[]) => new Map(items.map((i) => [`${i.holder.kind}|${i.holder.id}`, i]));

describe('OL-4 live: the bulk remap', () => {
  let admin: Caller;
  let carol: Caller;
  let w: Connector;
  let mine: string; // carol may change it
  let readOnly: string[]; // carol reads, cannot change
  let twin: string; // edited singly, for notice parity
  let projectId: string;
  let draftId: string;
  let reviewId: string;
  let pendingApproval: string;
  let single: any[];
  const marker = `ol4-${tag()}`;

  beforeAll(async () => {
    admin = await makeHuman('admin', 'admin', ADMIN_SCOPES);
    carol = await makeHuman('user', 'carol', ['tasks:read', 'tasks:write', 'projects:read', 'phases:read', 'services:read', 'services:invoke']);
    w = await makeConnector(admin, 'w', W_V1);
    await grant([carol.id, carol.callerPrincipalId], 'service', w.serviceId, ['read', 'invoke'], admin.id);
    mine = await workerTask(admin, w, 'w-old', `${marker} mine`);
    readOnly = [await workerTask(admin, w, 'w-old', `${marker} ro-1`), await workerTask(admin, w, 'w-old', `${marker} ro-2`)];
    twin = await workerTask(admin, w, 'w-old', `${marker} twin`);
    for (const tid of [mine, ...readOnly]) await grant([carol.id, carol.callerPrincipalId], 'task', tid, ['read'], admin.id);
    await grant([carol.id, carol.callerPrincipalId], 'task', mine, ['write'], admin.id);

    // A Project carol owns whose default Verifier holds the old model and the warm tone.
    projectId = String((await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id::text AS id`,
      [`${marker} project`, carol.id])).rows[0].id).toLowerCase();
    await pool.query('UPDATE projects SET default_verifier_principal_id = $2 WHERE id = $1', [projectId, w.principalId]);
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, model, options)
       VALUES ('project', $1, 'verifier', $2, 1, 'w-old', '{"tone":"warm"}'::jsonb)`, [projectId, w.serviceId]);
    await grant([carol.id, carol.callerPrincipalId], 'project', projectId, ['read'], admin.id);

    // Two admin Blueprints whose Verifier entry holds the old model: one draft, one version in review.
    const doc = (key: string) => ({
      schemaVersion: 'rh.blueprint/1.2',
      blueprint: { key, name: `${marker} ${key}`, version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
      parameters: [],
      references: [{ kind: 'service', name: w.slug, requirement: 'required', minVersion: 1 }],
      target: { mode: 'new-project', project: { name: `OL-4 ${tag()}` } },
      phases: [],
      tasks: [{ key: 't1', title: 'Drifted', roleProfiles: { verifier: { service: w.slug, model: 'w-old' } } }],
      humanGates: [],
      reports: [],
      dependencies: [],
    });
    const draft = await rest(admin.cookieHeader, 'POST', '/blueprints', doc(`ol4-draft-${tag()}`));
    expect(draft.status).toBe(201);
    draftId = String(draft.body.blueprint.id).toLowerCase();
    const review = await rest(admin.cookieHeader, 'POST', '/blueprints', doc(`ol4-review-${tag()}`));
    expect(review.status).toBe(201);
    reviewId = String(review.body.blueprint.id).toLowerCase();
    expect((await rest(admin.cookieHeader, 'POST', `/blueprints/${reviewId}/versions/1/submit`, {})).status).toBeLessThan(300);

    expect(await publish(w.serviceId, W_V2, admin.id)).toBe(2);
    for (const who of [admin, carol]) expect((await mcpCall(who.bearer, 'relayhall_brief_compile', { session: true })).isError).toBe(false);

    // The single edit the remap must equal (D-70): the twin re-pinned to v2 with the new model, by a login session.
    const one = await rest(admin.cookieHeader, 'PATCH', `/tasks/${twin}`, {
      executionProfile: { serviceId: w.serviceId, descriptorVersion: 2 }, model: 'w-new',
    });
    expect([one.status, one.text.slice(0, 300)]).toEqual([200, expect.any(String)]);
    single = await clearedEntries(twin);

    // A pending change request on a read-only Task, filed through the session door after the publish.
    const filed = await rest(admin.cookieHeader, 'POST', '/approvals/requests', {
      kind: 'change', targetType: 'task.execution_settings', targetId: readOnly[0], reason: 'OL-4 stale request probe', change: { role: 'implementer', effort: 'high' },
    });
    expect([filed.status, filed.text.slice(0, 300)]).toEqual([202, expect.any(String)]);
    pendingApproval = String(filed.body.approval.id);
  });

  it('the single edit the remap is compared with: the re-pin cascade on the timeline, no owner notice for a login session', async () => {
    expect(single).toHaveLength(1);
    expect(single[0].cleared).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'implementer', field: 'options', key: 'tone' })]));
    expect(single[0].remapBatchId).toBeUndefined();
    expect(await notices(twin)).toBe(0);
    expect(await implementer(twin)).toEqual({ model: 'w-new', version: 2, options: {} });
  });

  it('not_yours: an item the caller may read but not change singly is listed, refused and never written', async () => {
    const before = await Promise.all(readOnly.map(implementer));
    const preview = await rest(carol.cookieHeader, 'POST', remapPath(w.serviceId, true), REPLACE);
    expect([preview.status, preview.text.slice(0, 400)]).toEqual([200, expect.any(String)]);
    const items = byId(preview.body.items);
    expect([...items.keys()].sort()).toEqual([`task|${mine}`, ...readOnly.map((t) => `task|${t}`), `projectDefault|${projectId}`].sort());
    expect(items.get(`task|${mine}`)).toEqual(expect.objectContaining({ eligibility: 'actionable', before: { field: 'model', value: 'w-old' }, after: { field: 'model', value: 'w-new' } }));
    for (const t of readOnly) expect(items.get(`task|${t}`)).toEqual(expect.objectContaining({ eligibility: 'ineligible', reason: 'not_yours', cleared: [], staleRequests: [] }));
    expect(items.get(`projectDefault|${projectId}`)).toEqual(expect.objectContaining({
      eligibility: 'actionable', cleared: [expect.objectContaining({ role: 'verifier', field: 'options', key: 'tone' })],
    }));
    // Nothing carol cannot read: the admin's Blueprints are absent, not refused.
    expect(preview.text).not.toContain(draftId);
    expect(preview.text).not.toContain(twin);

    const applied = await rest({ ...carol.cookieHeader, 'Idempotency-Key': `ol4-${crypto.randomUUID()}` }, 'POST', remapPath(w.serviceId, false),
      { ...REPLACE, expectedPreviewHash: preview.body.previewHash });
    expect([applied.status, applied.text.slice(0, 400)]).toEqual([200, expect.any(String)]);
    expect(applied.body.counts).toEqual({ items: 4, actionable: 2, alreadyAtTarget: 0, ineligible: 2 });
    expect(await Promise.all(readOnly.map(implementer))).toEqual(before);
    expect(await implementer(mine)).toEqual({ model: 'w-new', version: 2, options: {} });
    // The Project default: a full replace, re-pinned, the cascade cleared and listed.
    const dflt = (await pool.query(`SELECT descriptor_version, model, options FROM scope_default_role_profiles WHERE scope_id = $1 AND role = 'verifier'`, [projectId])).rows[0];
    expect(dflt).toEqual({ descriptor_version: 2, model: 'w-new', options: {} });
    const audit = (await remapAudits(w.serviceId)).find((m) => m.batchId === applied.body.batchId);
    expect(audit.items.map((i: any) => `${i.kind}|${i.id}`).sort()).toEqual([`task|${mine}`, `projectDefault|${projectId}`].sort());
    expect(audit.itemCount).toBe(2);
  });

  it('the dry run writes nothing', async () => {
    const before = await snapshot();
    const preview = await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, true), REPLACE);
    expect(preview.status).toBe(200);
    expect(preview.body.dryRun).toBe(true);
    expect(preview.body.counts.actionable).toBeGreaterThan(0);
    expect(await snapshot()).toBe(before);
  });

  it('a stale hash is 409 REMAP_PREVIEW_STALE and nothing is written', async () => {
    const preview = await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, true), REPLACE);
    expect(preview.status).toBe(200);
    // One item changes after the preview: its revision moves, so the hash does.
    await pool.query('UPDATE tasks SET title = title || $2 WHERE id = $1', [readOnly[1], ' (edited)']);
    const before = await snapshot();
    const stale = await rest({ ...admin.cookieHeader, 'Idempotency-Key': `ol4-${crypto.randomUUID()}` }, 'POST', remapPath(w.serviceId, false),
      { ...REPLACE, expectedPreviewHash: preview.body.previewHash });
    expect([stale.status, stale.body?.code]).toEqual([409, 'REMAP_PREVIEW_STALE']);
    const forged = await rest({ ...admin.cookieHeader, 'Idempotency-Key': `ol4-${crypto.randomUUID()}` }, 'POST', remapPath(w.serviceId, false),
      { ...REPLACE, expectedPreviewHash: sha256('forged') });
    expect([forged.status, forged.body?.code]).toEqual([409, 'REMAP_PREVIEW_STALE']);
    // Nothing: no item, no audit row; the refused answers are not stored for replay either.
    const after = (await snapshot()).split('\n');
    const was = before.split('\n');
    expect(after.slice(0, 6)).toEqual(was.slice(0, 6));
    expect(await implementer(readOnly[1])).toEqual(expect.objectContaining({ model: 'w-old', version: 1 }));
  });

  it('the apply writes every item through its writer: cleared[], the batch on the timeline, notice parity with a single edit (D-70); a review version is not_a_draft', async () => {
    // The pending request is not stale before the remap (the control).
    const row = (await pool.query('SELECT target_id, change_spec FROM approvals WHERE id = $1', [pendingApproval])).rows[0];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await taskExecutionSettingsStaleReason(client, row, row.change_spec)).toBeNull();
    } finally { await client.query('ROLLBACK'); client.release(); }

    const preview = await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, true), REPLACE);
    expect(preview.status).toBe(200);
    const items = byId(preview.body.items);
    expect(items.get(`task|${readOnly[0]}`)).toEqual(expect.objectContaining({
      eligibility: 'actionable', staleRequests: [pendingApproval],
      cleared: [expect.objectContaining({ role: 'implementer', field: 'options', key: 'tone' })],
    }));
    expect(items.get(`blueprintDraft|${draftId}`)).toEqual(expect.objectContaining({ eligibility: 'actionable', cleared: [] }));
    expect(items.get(`blueprintDraft|${reviewId}`)).toEqual(expect.objectContaining({ eligibility: 'ineligible', reason: 'not_a_draft' }));
    expect(items.has(`task|${twin}`)).toBe(false);
    expect(items.has(`task|${mine}`)).toBe(false);
    const reviewDoc = (await pool.query('SELECT content_sha256 FROM blueprint_versions WHERE blueprint_id = $1 AND version = 1', [reviewId])).rows[0];

    const key = `ol4-${crypto.randomUUID()}`;
    const applied = await rest({ ...admin.cookieHeader, 'Idempotency-Key': key }, 'POST', remapPath(w.serviceId, false),
      { ...REPLACE, expectedPreviewHash: preview.body.previewHash });
    expect([applied.status, applied.text.slice(0, 400)]).toEqual([200, expect.any(String)]);
    expect(applied.body.previewHash).toBe(preview.body.previewHash);
    const batchId = applied.body.batchId;
    expect(typeof batchId).toBe('string');

    for (const t of readOnly) {
      expect(await implementer(t)).toEqual({ model: 'w-new', version: 2, options: {} });
      // THE WRITER'S timeline entry, naming the batch; the same cleared list as the single edit.
      const entries = await clearedEntries(t);
      expect(entries).toHaveLength(1);
      expect(entries[0].remapBatchId).toBe(batchId);
      expect(entries[0].cleared).toEqual(single[0].cleared);
      expect(entries[0].byPrincipalId).toBe(admin.id);
      // Notice parity (D-70): a login session gets none, exactly as the single edit did.
      expect(await notices(t)).toBe(await notices(twin));
      expect(await notices(t)).toBe(0);
      const answered = byId(applied.body.items).get(`task|${t}`);
      expect(answered.cleared).toEqual(entries[0].cleared);
    }
    // The Blueprint draft is saved through the registry; the review version is untouched.
    const draftDoc = (await pool.query('SELECT status, document FROM blueprint_versions WHERE blueprint_id = $1 AND version = 1', [draftId])).rows[0];
    expect(draftDoc.status).toBe('draft');
    expect(draftDoc.document.tasks[0].roleProfiles.verifier.model).toBe('w-new');
    expect((await pool.query('SELECT content_sha256 FROM blueprint_versions WHERE blueprint_id = $1 AND version = 1', [reviewId])).rows[0]).toEqual(reviewDoc);
    const bpAudit = (await pool.query(`SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'blueprint.version.edit' AND resource_id = $1`, [draftId])).rows[0].n;
    expect(bpAudit).toBe(1);

    // One audit row for the call, with the batch, the hash and the key's hash (never the key).
    const audit = (await remapAudits(w.serviceId)).filter((m) => m.batchId === batchId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toEqual(expect.objectContaining({
      address: MODEL, action: 'replace', target: { value: 'w-new' }, currentVersion: 2, previewHash: preview.body.previewHash,
      idempotencyKeyHash: sha256(key), itemCount: applied.body.counts.actionable,
    }));
    expect(JSON.stringify(audit[0])).not.toContain(key);

    // The group is gone for what was remapped.
    const after = await rest(admin.bearer, 'GET', `/services/${w.serviceId}/drift?group=${encodeURIComponent(`${w.serviceId}|${MODEL}`)}&limit=200`);
    const left = after.status === 404 ? [] : after.body.items.map((i: any) => `${i.holder.kind}|${i.holder.id}`);
    expect(left).toEqual([`blueprintDraft|${reviewId}`]);

    // Replay with the same key: the first answer, nothing written again.
    const snap = await snapshot();
    const replay = await rest({ ...admin.cookieHeader, 'Idempotency-Key': key }, 'POST', remapPath(w.serviceId, false),
      { ...REPLACE, expectedPreviewHash: preview.body.previewHash });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(applied.body);
    expect(await snapshot()).toBe(snap);
    expect((await remapAudits(w.serviceId)).filter((m) => m.batchId === batchId)).toHaveLength(1);
    for (const t of readOnly) expect(await clearedEntries(t)).toHaveLength(1);
    const stored = (await pool.query(`SELECT COUNT(*)::int AS n FROM operation_idempotency_records WHERE operation = 'connector.drift.remap' AND idempotency_key = $1`, [key])).rows[0].n;
    expect(stored).toBe(1);
  });

  it('pending change requests go stale', async () => {
    const stepUp = await stepUpService.mint(admin.id, 'approval.decide', pendingApproval, 'password');
    const decided = await rest(admin.cookieHeader, 'POST', `/approvals/${pendingApproval}/approve`, { stepUpToken: stepUp.token });
    expect([decided.status, decided.body?.code]).toEqual([409, 'EDIT_STALE']);
  });

  it('the apply is a login-session act; the MCP tool and the CLI preview without writing', async () => {
    const before = await snapshot();
    const bearerApply = await rest({ ...admin.bearer, 'Idempotency-Key': `ol4-${crypto.randomUUID()}` }, 'POST', remapPath(w.serviceId, false),
      { ...REPLACE, expectedPreviewHash: sha256('x') });
    expect([bearerApply.status, bearerApply.body?.code]).toEqual([403, 'SESSION_ONLY']);
    const noKey = await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, false), { ...REPLACE, expectedPreviewHash: sha256('x') });
    expect([noKey.status, noKey.body?.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    const mcp = await mcpCall(admin.bearer, 'relayhall_connector_drift_remap_preview', { serviceId: w.serviceId, address: MODEL, action: 'replace', target: { value: 'w-new' } });
    expect(mcp.isError).toBe(false);
    expect(mcp.text).toContain('Remap preview');
    expect(mcp.text).toContain('not_a_draft');
    const cli = await cliRun(admin.token, ['drift', 'remap', '--connector', w.serviceId, '--address', MODEL, '--action', 'replace', '--value', 'w-new', '--dry-run']);
    expect([cli.code, cli.stderr]).toEqual([0, '']);
    expect(cli.stdout).toContain('previewHash');
    expect(cli.stdout).toContain('not_a_draft');
    // The CLI apply refuses a credential before it calls (a login session only).
    const cliApply = await cliRun(admin.token, ['drift', 'remap', '--connector', w.serviceId, '--address', MODEL, '--action', 'replace', '--value', 'w-new',
      '--expect', sha256('x'), '--idempotency-key', `ol4-${crypto.randomUUID()}`]);
    expect(cliApply.code).not.toBe(0);
    expect(await snapshot()).toBe(before);
    // Refusals of the body.
    expect((await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, true), { address: MODEL, action: 'repin' })).body.code).toBe('REMAP_ACTION_INVALID');
    expect((await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, true), { address: 'version:1', action: 'clear' })).body.code).toBe('REMAP_ACTION_INVALID');
    expect((await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, true), { ...REPLACE, extra: 1 })).body.code).toBe('UNKNOWN_FIELD');
    expect((await rest(admin.cookieHeader, 'POST', remapPath(w.serviceId, true), { address: MODEL, action: 'clear', target: { value: 'x' } })).body.code).toBe('REMAP_TARGET_INVALID');
  });

  it('C3: a free unit input value is in no preview, no hash input, no audit row and no timeline row', async () => {
    const SENTINEL = `SENTINEL-${crypto.randomBytes(8).toString('hex')}`;
    const v = await makeConnector(admin, 'c3', W_V1);
    const tid = await workerTask(admin, v, 'w-new', `${marker} c3`, { tone: 'cool' });
    await pool.query(
      `UPDATE task_role_profiles SET unit_ref = 'flow:ol4', unit_inputs = $2::jsonb WHERE task_id = $1 AND role = 'implementer'`,
      [tid, JSON.stringify({ notes: SENTINEL, mode: 'a' })]);
    expect(await publish(v.serviceId, W_V2, admin.id)).toBe(2);
    const address = 'unitInput:flow:ol4.notes';
    const body = { address, action: 'clear' };

    // A typed value is never a remap target (C3).
    const typed = await rest(admin.cookieHeader, 'POST', remapPath(v.serviceId, true), { address, action: 'replace', target: { value: 'typed by a person' } });
    expect([typed.status, typed.body?.code]).toEqual([422, 'REMAP_TARGET_INVALID']);

    // The writer's own refusal is the item's reason, as the single edit would give it: unit dispatch is off.
    const off = await rest(admin.cookieHeader, 'POST', remapPath(v.serviceId, true), body);
    expect(off.status).toBe(200);
    expect(off.body.items).toEqual([expect.objectContaining({ eligibility: 'ineligible', reason: 'connector_tool_disabled' })]);
    expect(off.text).not.toContain(SENTINEL);
    await pool.query(
      `INSERT INTO connector_tool_settings (service_id, is_enabled, owner_principal_id, updated_by_principal_id) VALUES ($1, TRUE, $2, $2)
       ON CONFLICT (service_id) DO UPDATE SET is_enabled = TRUE`,
      [v.serviceId, admin.id]);

    const preview = await rest(admin.cookieHeader, 'POST', remapPath(v.serviceId, true), body);
    expect(preview.status).toBe(200);
    expect(preview.body.items).toHaveLength(1);
    expect(preview.body.items[0]).toEqual(expect.objectContaining({ eligibility: 'actionable', before: expect.objectContaining({ field: 'unitInputs', key: 'notes' }) }));
    expect(preview.text).not.toContain(SENTINEL);
    // The hash input, rebuilt from what the server hashed: it IS the preimage, and it holds no value.
    const request = parseRemapBody(body);
    const input = remapHashInput(v.serviceId, request, 2, {}, preview.body.items);
    expect(sha256(input)).toBe(preview.body.previewHash);
    expect(input).not.toContain(SENTINEL);
    const mcp = await mcpCall(admin.bearer, 'relayhall_connector_drift_remap_preview', { serviceId: v.serviceId, ...body, response_format: 'detailed' });
    expect(mcp.isError).toBe(false);
    expect(mcp.text).not.toContain(SENTINEL);

    const applied = await rest({ ...admin.cookieHeader, 'Idempotency-Key': `ol4-${crypto.randomUUID()}` }, 'POST', remapPath(v.serviceId, false),
      { ...body, expectedPreviewHash: preview.body.previewHash });
    expect([applied.status, applied.text.slice(0, 300)]).toEqual([200, expect.any(String)]);
    expect(applied.text).not.toContain(SENTINEL);
    const held = (await pool.query(`SELECT unit_inputs FROM task_role_profiles WHERE task_id = $1 AND role = 'implementer'`, [tid])).rows[0].unit_inputs;
    expect(held).toEqual({ mode: 'a' });
    const audits = await remapAudits(v.serviceId);
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(SENTINEL);
    const allAudit = (await pool.query(`SELECT metadata::text AS m FROM audit_events WHERE resource_id IN ($1, $2)`, [v.serviceId, tid])).rows.map((r: any) => r.m).join('\n');
    expect(allAudit).not.toContain(SENTINEL);
    const timeline = (await pool.query(`SELECT content, metadata::text AS m FROM task_stream_entries WHERE task_id = $1`, [tid])).rows.map((r: any) => `${r.content}${r.m}`).join('\n');
    expect(timeline).not.toContain(SENTINEL);
  });
});
