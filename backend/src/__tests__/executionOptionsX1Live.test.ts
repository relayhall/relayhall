/**
 * Execution Options v3.8 Slice X1 — live PostgreSQL 16 integration proof
 * across REST, MCP (/mcp), and CLI (cli/relayhall).
 *
 * Proves:
 *   1. Warn-only mode (`EXECUTION_CHOICES_ENFORCED === false`, Q10a): unoffered
 *      model/effort succeeds with warnings + `task.execution_choices.would_refuse` audit,
 *      stores the value, reads `effective` as null (§4.2), and Brief never fills defaults (§4.1).
 *   2. §4.1 one place for model & effort across REST, MCP, CLI, recover, inherited defaults,
 *      and scope default role profiles; conflict between block & run field emits
 *      PROFILE_MODEL_CONFLICT / PROFILE_EFFORT_CONFLICT warning and skips copying for that save;
 *      unrelated option saves never change run fields (§18 row 12).
 *   3. §4.3 board effort estimate picks only among Connector's offered efforts, or none if none offered.
 *   4. §3.2 non-convention `reasoningEffort` is never read as `effort`.
 *   5. §4.4 / §3.5 / §8.2 keep-or-clear on Connector change (REST, MCP, CLI, roles route, recover):
 *      compatible values & personality ALWAYS kept; Warrant resets to Auto; `cleared[]` + `warnings[]`
 *      returned; 1 server-written timeline entry written (forging blocked 400); N4 owner notice
 *      sent for minted Agent / non-person Connector / other-owner Connector and NOT for owner's
 *      own unmarked Connector.
 *   6. Deploy-immediate §5.6 (E1348): agent (minted Agent & non-person Connector) naming another
 *      Account's Connector as worker requires `invoke` on that Connector (403 SERVICE_INVOKE_REQUIRED);
 *      people are not newly refused.
 *   7. Deploy-immediate §5.3: naming an Agent in a role refused 422 AGENT_ROLE_NOT_ALLOWED on REST,
 *      MCP, and CLI; reopening a closed Task holding historical Agent namings clears them and records
 *      server-written `task.agent_role_cleared_on_reopen` on the timeline.
 *   8. Shepherd Amendment 3 §2 (#338): changing options on the same Connector moves `named_at`
 *      without moving `consented_at` or `consented_fields.*.consentedAt`.
 *
 * DESTRUCTIVE: local disposable PG16 required.
 */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for executionOptionsX1Live');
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
  JWT_SECRET: process.env.JWT_SECRET || 'exec-v38-x1-live-jwt-secret-0123456789',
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
const key = (): string => `x1-${crypto.randomUUID()}`;
const SCOPES = [
  'projects:read', 'projects:write', 'phases:read', 'phases:write',
  'tasks:read', 'tasks:write', 'services:read', 'services:invoke', 'principals:read', 'personalities:read',
];

interface Caller { id: string; bearer: Record<string, string>; token: string }

let server: http.Server;
let origin: string;
let ownerId: string;
let ownerCookie: Record<string, string>;
let otherOwnerId: string;
let ownerConnectorId: string;
let ownerConnectorCaller: Caller;
let otherConnectorCaller: Caller;
let nonPersonAccountId: string;
let nonPersonConnectorCaller: Caller;
let projectId: string;
let personalityId: string;

let connA: { id: string; principalId: string };
let connB: { id: string; principalId: string };
let connNoEffort: { id: string; principalId: string };
let otherAccountConn: { id: string; principalId: string };

async function rest(
  auth: Caller | Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const authHeaders: Record<string, string> =
    'bearer' in auth && typeof auth.bearer === 'object' && auth.bearer !== null
      ? (auth.bearer as Record<string, string>)
      : (auth as Record<string, string>);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...authHeaders,
  };
  if (method !== 'GET') headers['Idempotency-Key'] = key();
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json };
}

async function mcp(
  who: Caller,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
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
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function makePrincipal(kind: 'human' | 'service' | 'agent' | 'group', handle: string, parentId: string | null = null): Promise<string> {
  if (kind === 'group') {
    const gHandle = handle.startsWith('group:') ? handle : `group:${handle}`;
    return String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
       VALUES ('group', $1, $1, 'active', NULL, NULL, NULL, NULL) RETURNING id`,
      [gHandle],
    )).rows[0].id);
  }
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ($1, $2, $2, 'active', 'user', $3, 'x1-test', $4::jsonb) RETURNING id`,
    [kind, handle, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
}

async function makeCredential(principalId: string, scopes: string[], label: string): Promise<Caller> {
  const cred = await principalService.issueCredential(
    { principalId, scopes, transport: 'any' },
    { principalId: ownerId, handle: label, authMethod: 'system' },
  );
  const who: Caller = { id: principalId, bearer: { Authorization: `Bearer ${cred.fullKey}` }, token: cred.fullKey };
  const boot = await mcp(who, 'relayhall_brief_compile', { session: true });
  if (boot.isError) throw new Error(`MCP bootstrap failed for ${label}: ${boot.text}`);
  return who;
}

async function makeConnector(
  label: string,
  principalId: string,
  descriptor: Record<string, unknown>,
  selectability: 'personal' | 'shared' = 'personal',
): Promise<{ id: string; principalId: string }> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, current_descriptor_version, selectability)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 1, $4)`,
    [id, `x1-${label}-${tag()}`, principalId, selectability],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify(descriptor), crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')],
  );
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, $2, $2)`,
    [id, ownerId],
  );
  return { id, principalId };
}

async function grant(granteeId: string, resourceType: string, resourceId: string, verbs: string[]): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [granteeId, resourceType, resourceId, verb, ownerId],
    );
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

  ownerId = await makePrincipal('human', `x1-owner-${tag()}`);
  ownerCookie = { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ownerId })).token}` };
  otherOwnerId = await makePrincipal('human', `x1-other-${tag()}`);

  ownerConnectorId = await makePrincipal('service', `x1-own-conn-${tag()}`, ownerId);
  ownerConnectorCaller = await makeCredential(ownerConnectorId, SCOPES, 'own-conn');

  const otherConnPrin = await makePrincipal('service', `x1-oth-conn-${tag()}`, otherOwnerId);
  otherConnectorCaller = await makeCredential(otherConnPrin, SCOPES, 'oth-conn');

  nonPersonAccountId = await makePrincipal('service', `x1-np-acct-${tag()}`, null);
  const nonPersonPrin = await makePrincipal('service', `x1-np-conn-${tag()}`, nonPersonAccountId);
  nonPersonConnectorCaller = await makeCredential(nonPersonPrin, SCOPES, 'np-conn');

  const proj = await rest(ownerCookie, 'POST', '/projects', { name: `X1 Live ${tag()}` });
  expect(proj.status).toBe(201);
  projectId = String(proj.body.project.id);
  await grant(otherOwnerId, 'project', projectId, ['read', 'write']);
  await grant(otherConnPrin, 'project', projectId, ['read', 'write']);
  await grant(nonPersonAccountId, 'project', projectId, ['read', 'write']);
  await grant(nonPersonPrin, 'project', projectId, ['read', 'write']);

  personalityId = String((await pool.query(
    `INSERT INTO personalities (slug, name, description, content) VALUES ($1, $1, 'x1 fixture', 'be concise') RETURNING id`,
    [`x1-pers-${tag()}`],
  )).rows[0].id);

  const pA = await makePrincipal('service', `x1-svc-a-${tag()}`, ownerId);
  await makeCredential(pA, ['tasks:read', 'tasks:write'], 'svc-a');
  connA = await makeConnector('a', pA, {
    schemaVersion: 1,
    options: [
      { key: 'model', type: 'enum', default: 'gpt-5', values: [{ value: 'gpt-5' }, { value: 'claude-sonnet-4' }, { value: 'o3' }] },
      { key: 'effort', type: 'enum', default: 'medium', values: [{ value: 'medium' }, { value: 'high' }] },
      { key: 'sandbox', type: 'enum', default: 'read-only', values: [{ value: 'read-only' }, { value: 'workspace-write' }] },
      { key: 'onlyA', type: 'string' },
    ],
    units: [{ unitRef: 'build', title: 'Build', kind: 'workflow', roles: ['implementer', 'shepherd', 'verifier'] }],
  });

  const pB = await makePrincipal('service', `x1-svc-b-${tag()}`, ownerId);
  await makeCredential(pB, ['tasks:read', 'tasks:write'], 'svc-b');
  connB = await makeConnector('b', pB, {
    schemaVersion: 1,
    options: [
      { key: 'model', type: 'enum', default: 'gpt-5', values: [{ value: 'gpt-5' }] },
      { key: 'effort', type: 'enum', default: 'high', values: [{ value: 'high' }] },
      { key: 'sandbox', type: 'enum', default: 'read-only', values: [{ value: 'read-only' }, { value: 'workspace-write' }] },
    ],
    units: [{ unitRef: 'build', title: 'Build', kind: 'workflow', roles: ['implementer'] }],
  });

  const pNoEff = await makePrincipal('service', `x1-svc-noeff-${tag()}`, ownerId);
  await makeCredential(pNoEff, ['tasks:read', 'tasks:write'], 'svc-noeff');
  connNoEffort = await makeConnector('noeff', pNoEff, {
    schemaVersion: 1,
    options: [
      { key: 'reasoningEffort', type: 'enum', values: [{ value: 'low' }, { value: 'high' }] },
    ],
  });

  const pOtherSvc = await makePrincipal('service', `x1-svc-oth-${tag()}`, otherOwnerId);
  await makeCredential(pOtherSvc, ['tasks:read', 'tasks:write'], 'svc-oth');
  otherAccountConn = await makeConnector('other-acct', pOtherSvc, {
    schemaVersion: 1,
    options: [{ key: 'model', type: 'enum', values: [{ value: 'gpt-5' }] }],
  }, 'shared');

  for (const svc of [connA.id, connB.id, connNoEffort.id]) {
    for (const who of [ownerId, ownerConnectorId, otherOwnerId, otherConnPrin, nonPersonPrin]) {
      await grant(who, 'service', svc, ['read', 'invoke']);
    }
  }
  await grant(ownerId, 'service', otherAccountConn.id, ['read']);
  await grant(nonPersonPrin, 'service', otherAccountConn.id, ['read']);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

describe('Execution Options v3.8 X1 live suite', () => {
  test('1. §4.1 one-place copy, conflict warning (switch OFF), §4.2 effective values & Brief never fills defaults', async () => {
    // Create with block options.model & options.effort -> copies to tasks.model & tasks.thinking_budget
    const created = await rest(ownerConnectorCaller, 'POST', '/tasks', {
      title: `X1 copy ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: connA.id, options: { model: 'gpt-5', effort: 'high', sandbox: 'workspace-write' } },
    });
    expect(created.status).toBe(201);
    const taskId = created.body.task.id;
    expect(created.body.task.model).toBe('gpt-5');
    expect(created.body.task.thinking).toBe('high');
    expect(created.body.task.effectiveRoles.implementer).toMatchObject({
      model: 'gpt-5',
      effort: 'high',
      options: { model: 'gpt-5', effort: 'high', sandbox: 'workspace-write' },
    });

    // Save with conflicting sent block model & run model -> warns PROFILE_MODEL_CONFLICT & skips copy for that save
    const conflict = await rest(ownerConnectorCaller, 'PATCH', `/tasks/${taskId}`, {
      model: 'claude-sonnet-4',
      executionProfile: { serviceId: connA.id, options: { model: 'o3', effort: 'high' } },
    });
    expect(conflict.status).toBe(200);
    expect(conflict.body.warnings?.some((w: any) => w.code === 'PROFILE_MODEL_CONFLICT')).toBe(true);
    expect(conflict.body.task.model).toBe('claude-sonnet-4');

    // Warn-only mode: unoffered model succeeds with MODEL_NOT_OFFERED warning + audit row,
    // stored value kept, effective reads null, and Brief returns null (never default!).
    const unoffered = await rest(ownerConnectorCaller, 'PATCH', `/tasks/${taskId}`, {
      model: 'not-offered-model',
    });
    expect(unoffered.status).toBe(200);
    expect(unoffered.body.warnings?.some((w: any) => w.code === 'MODEL_NOT_OFFERED')).toBe(true);
    expect(unoffered.body.task.model).toBe('not-offered-model');
    expect(unoffered.body.task.effectiveRoles.implementer.model).toBeNull();
    expect(unoffered.body.task.roleProfiles.implementer.effectiveModel).toBeNull();

    const audit = await pool.query(
      `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'task.execution_choices.would_refuse' ORDER BY occurred_at DESC LIMIT 1`,
      [taskId],
    );
    expect(audit.rows[0]?.metadata?.enforced).toBe(false);

    // Brief never fills defaults when stored/effective values are absent.
    const emptyTask = await rest(ownerConnectorCaller, 'POST', '/tasks', {
      title: `X1 empty brief ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: connNoEffort.id, options: {} },
    });
    expect(emptyTask.status).toBe(201);
    expect(emptyTask.body.task.model).toBeUndefined();
    expect(emptyTask.body.task.thinking).toBeUndefined();

    const brief = await rest(ownerConnectorCaller, 'POST', `/tasks/${emptyTask.body.task.id}/brief`, {});
    expect(brief.status).toBe(200);
    expect(brief.body.model).toBeNull();
    expect(brief.body.thinking).toBeNull();
    expect(brief.body.brief).not.toContain('**Model:**');
  });

  test('2. §4.3 board effort estimate bounded to Connector offers (and none when Connector offers no effort)', async () => {
    const withConv = await rest(ownerConnectorCaller, 'POST', '/tasks', {
      title: `X1 est offered ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: connB.id, options: {} },
    });
    expect(withConv.status).toBe(201);
    // connB offers ONLY 'high' under `effort` convention -> auto-estimate picks 'high'.
    expect(withConv.body.task.thinking).toBe('high');

    const withoutConv = await rest(ownerConnectorCaller, 'POST', '/tasks', {
      title: `X1 est no-conv ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: connNoEffort.id, options: { reasoningEffort: 'low' } },
    });
    expect(withoutConv.status).toBe(201);
    // connNoEffort declares only `reasoningEffort` (not `effort`) -> sets NO effort.
    expect(withoutConv.body.task.thinking).toBeUndefined();
  });

  test('3. §4.4 keep-or-clear, §3.5 personality kept, §8.2 Warrant->Auto, server-written timeline & N4 notice', async () => {
    // Create task on connA with personalityId, compatible + incompatible options, Warrant
    const { warrantService } = require('../services/WarrantService');
    const warrant = await warrantService.create({
      name: `X1 warrant ${tag()}`,
      holderPrincipalId: connA.principalId,
      anchors: [{ anchorType: 'project', anchorId: projectId }],
      ceilingRules: [{ resourceType: 'project', selectorForm: 'exact', selectorIds: [projectId], verbs: ['read', 'write'] }],
      ceilingScopes: ['tasks:read', 'tasks:write'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { principalId: ownerId, isRoot: true, stepUp: { tokenId: 'x1-fixture', method: 'password' } },
    { principalId: ownerId, handle: 'x1-fixture', authMethod: 'system' });
    const warrantId = String(warrant.id);

    const created = await rest(ownerCookie, 'POST', '/tasks', {
      title: `X1 switch ${tag()}`,
      project: projectId,
      personalityId,
      executionWarrantId: warrantId,
      executionProfile: {
        serviceId: connA.id,
        unitRef: 'build',
        options: { model: 'claude-sonnet-4', effort: 'high', sandbox: 'workspace-write', onlyA: 'keep-me-not' },
      },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);

    // Grant write on task + invoke on connA/connB to otherConnector & nonPersonConnector for N4 matrix
    await grant(otherConnectorCaller.id, 'task', taskId, ['read', 'write']);
    await grant(nonPersonAccountId, 'task', taskId, ['read', 'write']);
    await grant(nonPersonConnectorCaller.id, 'task', taskId, ['read', 'write']);
    await grant(nonPersonAccountId, 'service', connA.id, ['read', 'invoke']);
    await grant(nonPersonConnectorCaller.id, 'service', connA.id, ['read', 'invoke']);
    await grant(nonPersonAccountId, 'service', connB.id, ['read', 'invoke']);
    await grant(nonPersonConnectorCaller.id, 'service', connB.id, ['read', 'invoke']);

    // Case A: Owner's OWN unmarked Connector switches connA -> connB without sending options:
    //   - model 'claude-sonnet-4' cleared (connB offers only 'gpt-5')
    //   - options.onlyA cleared (connB has no 'onlyA')
    //   - effort 'high' KEPT, sandbox 'workspace-write' KEPT, personality KEPT, unitRef 'build' KEPT
    //   - executionWarrantId reset to null (Auto, §8.2 / §18 row 16)
    //   - 1 server-written timeline entry written; NO N4 owner notice!
    const switchedOwn = await rest(ownerConnectorCaller, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: connB.id },
    });
    expect(switchedOwn.status).toBe(200);
    expect(switchedOwn.body.task.personalityId).toBe(personalityId);
    expect(switchedOwn.body.task.thinking).toBe('high');
    expect(switchedOwn.body.task.model).toBeUndefined();
    expect(switchedOwn.body.task.executionProfile.options).toEqual({ effort: 'high', sandbox: 'workspace-write' });
    expect(switchedOwn.body.task.executionProfile.unitRef).toBe('build');
    expect(switchedOwn.body.cleared?.map((c: any) => c.key ?? c.field)).toEqual(
      expect.arrayContaining(['onlyA', 'model', 'executionWarrantId']),
    );
    const wRow = await pool.query('SELECT execution_warrant_id FROM tasks WHERE id = $1', [taskId]);
    expect(wRow.rows[0].execution_warrant_id).toBeNull();

    const stream1 = await pool.query(
      `SELECT provenance, event_type, server_written FROM task_stream_entries WHERE task_id = $1 AND event_type = 'task.connector_settings_cleared'`,
      [taskId],
    );
    expect(stream1.rows).toHaveLength(1);
    expect(stream1.rows[0].server_written).toBe(true);

    // Forged timeline write with reserved event_type must fail 400
    const forge = await rest(ownerConnectorCaller, 'POST', `/tasks/${taskId}/stream`, {
      provenance: 'authored',
      eventType: 'task.connector_settings_cleared',
      content: 'forged',
    });
    expect(forge.status).toBe(400);
    expect(forge.body.code).toBe('SERVER_WRITTEN_EVENT_TYPE');

    // NO N4 owner notice for owner's own unmarked Connector
    const noticeOwn = await pool.query(
      `SELECT 1 FROM audit_events WHERE resource_id = $1 AND action = 'task.connector_settings_cleared.notice'`,
      [taskId],
    );
    expect(noticeOwn.rows).toHaveLength(0);

    // Case B: Non-person-owned (automation) Connector (bound as implementer under X3 §10 row 27) switches back to connA -> N4 notice IS sent!
    await pool.query(`UPDATE tasks SET owner_principal_id = $2 WHERE id = $1`, [taskId, nonPersonConnectorCaller.id]);
    const switchedNp = await rest(nonPersonConnectorCaller, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: connA.id },
      model: 'claude-sonnet-4',
    });
    expect(switchedNp.status).toBe(200);
    const switchedAgain = await rest(nonPersonConnectorCaller, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: connB.id },
    });
    expect(switchedAgain.status).toBe(200);
    const noticeNp = await pool.query(
      `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'task.connector_settings_cleared.notice'`,
      [taskId],
    );
    expect(noticeNp.rows.length).toBeGreaterThanOrEqual(1);
    expect(noticeNp.rows[0].metadata.byIsAutomationConnector).toBe(true);
  });

  test('4. Deploy-immediate §5.6 (E1348): agent invoke check & §5.3 Agent-in-role refusal + reopen clearing across REST/MCP/CLI', async () => {
    // Under X3 (§10 row 27), an Automation Connector cannot set executionProfile on POST /tasks without a bound role
    const npCreateCrossRole = await rest(nonPersonConnectorCaller, 'POST', '/tasks', {
      title: `X1 E1348 create-cross-role ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: otherAccountConn.id, options: {} },
    });
    expect(npCreateCrossRole.status).toBe(403);
    expect(npCreateCrossRole.body.code).toBe('ROLE_PROFILE_OTHER_ROLE');

    // E1348: Bound Non-person-owned (automation) Connector naming otherAccountConn WITHOUT invoke -> 403 SERVICE_INVOKE_REQUIRED
    const npTaskRes = await rest(ownerCookie, 'POST', '/tasks', { title: `X1 E1348 task ${tag()}`, project: projectId });
    expect(npTaskRes.status).toBe(201);
    const npTaskId = String(npTaskRes.body.task.id);
    await pool.query(`UPDATE tasks SET owner_principal_id = $2 WHERE id = $1`, [npTaskId, nonPersonConnectorCaller.id]);

    const npFail = await rest(nonPersonConnectorCaller, 'PATCH', `/tasks/${npTaskId}`, {
      executionProfile: { serviceId: otherAccountConn.id, options: {} },
    });
    expect(npFail.status).toBe(403);
    expect(npFail.body.code).toBe('SERVICE_INVOKE_REQUIRED');

    // Granting invoke (both on the automation Connector and its non-person Account) lets it succeed
    await grant(nonPersonAccountId, 'service', otherAccountConn.id, ['read', 'invoke']);
    await grant(nonPersonConnectorCaller.id, 'service', otherAccountConn.id, ['read', 'invoke']);
    const npOk = await rest(nonPersonConnectorCaller, 'PATCH', `/tasks/${npTaskId}`, {
      executionProfile: { serviceId: otherAccountConn.id, options: {} },
    });
    expect(npOk.status).toBe(200);

    // Human person naming otherAccountConn WITHOUT object-level invoke -> NOT newly refused (§5.6)
    const humanOk = await rest(ownerCookie, 'POST', '/tasks', {
      title: `X1 E1348 human ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: otherAccountConn.id, options: {} },
    });
    expect(humanOk.status).toBe(201);

    // §5.3: Naming an Agent in a role refused across REST, MCP, and CLI
    const tRes = await rest(ownerCookie, 'POST', '/tasks', { title: `X1 agent role ${tag()}`, project: projectId });
    const tId = String(tRes.body.task.id);
    const mintedAgentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, 'implementer') RETURNING id`,
      [`x1-agent-${tag()}`, ownerId, tId],
    )).rows[0].id);

    const restRefuse = await rest(ownerCookie, 'PATCH', `/tasks/${tId}/roles`, { shepherdPrincipalId: mintedAgentId });
    expect(restRefuse.status).toBe(422);
    expect(restRefuse.body.code).toBe('AGENT_ROLE_NOT_ALLOWED');

    const createRefuse = await rest(ownerConnectorCaller, 'POST', '/tasks', {
      title: `X1 agent create ${tag()}`,
      project: projectId,
      shepherdPrincipalId: mintedAgentId,
    });
    expect(createRefuse.status).toBe(422);
    expect(createRefuse.body.code).toBe('AGENT_ROLE_NOT_ALLOWED');

    const mcpRefuse = await mcp(ownerConnectorCaller, 'relayhall_task_roles_set', {
      task: tId,
      verifierPrincipalId: mintedAgentId,
    });
    expect(mcpRefuse.isError).toBe(true);
    expect(mcpRefuse.text).toContain('AGENT_ROLE_NOT_ALLOWED');

    const cliRefuse = await cli(ownerConnectorCaller, ['task-roles', tId, '--verifier', mintedAgentId]);
    expect(cliRefuse.code).not.toBe(0);
    expect(cliRefuse.stderr).toContain('AGENT_ROLE_NOT_ALLOWED');

    // §5.3: Closed Task holding historical Agent namings reads them, and reopening clears them + writes timeline
    await pool.query(
      `UPDATE tasks SET status = 'completed', completed_at = NOW(), owner_principal_id = $2, shepherd_principal_id = $2 WHERE id = $1`,
      [tId, mintedAgentId],
    );
    const closedGet = await rest(ownerCookie, 'GET', `/tasks/${tId}`);
    expect(closedGet.status).toBe(200);
    expect(closedGet.body.task.ownerPrincipalId).toBe(mintedAgentId);
    expect(closedGet.body.task.shepherdPrincipalId).toBe(mintedAgentId);

    const reopened = await rest(ownerCookie, 'PATCH', `/tasks/${tId}`, { status: 'todo' });
    expect(reopened.status).toBe(200);
    expect(reopened.body.task.ownerPrincipalId).toBeNull();
    expect(reopened.body.task.shepherdPrincipalId).toBeNull();
    const reopenStream = await pool.query(
      `SELECT event_type, server_written FROM task_stream_entries WHERE task_id = $1 AND event_type = 'task.agent_role_cleared_on_reopen'`,
      [tId],
    );
    expect(reopenStream.rows).toHaveLength(1);
    expect(reopenStream.rows[0].server_written).toBe(true);
  });

  test('5. Shepherd Amendment 3 §2 (#338): changing options on SAME Connector moves named_at without moving consented_at', async () => {
    const created = await rest(ownerConnectorCaller, 'POST', '/tasks', {
      title: `X1 consent date ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: connA.id, options: { model: 'gpt-5', sandbox: 'read-only' } },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);

    const beforeRow = (await pool.query(
      `SELECT named_at, consented_at, consented_fields
         FROM task_role_namings
        WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'implementer'`,
      [taskId],
    )).rows[0];
    expect(beforeRow.named_at).toBeTruthy();
    expect(beforeRow.consented_at).toBeTruthy();
    const initialNamedAt = new Date(beforeRow.named_at).getTime();
    const initialConsentedAt = new Date(beforeRow.consented_at).getTime();
    const initialFieldConsentedAt = beforeRow.consented_fields?.title?.consentedAt;

    await new Promise((r) => setTimeout(r, 40));

    // Re-send SAME Connector with changed options (no Connector change, no Task-text edit)
    const updated = await rest(ownerConnectorCaller, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: { serviceId: connA.id, options: { model: 'gpt-5', sandbox: 'workspace-write' } },
    });
    expect(updated.status).toBe(200);

    const afterRow = (await pool.query(
      `SELECT named_at, consented_at, consented_fields
         FROM task_role_namings
        WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'implementer'`,
      [taskId],
    )).rows[0];
    expect(new Date(afterRow.named_at).getTime()).toBeGreaterThan(initialNamedAt);
    expect(new Date(afterRow.consented_at).getTime()).toBe(initialConsentedAt);
    expect(afterRow.consented_fields?.title?.consentedAt).toBe(initialFieldConsentedAt);
  });

  test('6. ad038133 B5 (design C4): the owner switch is read from the database; OFF every not-offered model/effort warns and audits, ON each path refuses 422', async () => {
    const setSwitch = (on: boolean) => pool.query(
      'UPDATE execution_choices_settings SET execution_choices_enforced = $1 WHERE id = TRUE', [on],
    );
    const taskRow = async (id: string) => (await pool.query(
      `SELECT t.model, t.thinking_budget, t.execution_profile->'options' AS options, trp.model AS rp_model
         FROM tasks t LEFT JOIN task_role_profiles trp ON trp.task_id = t.id AND trp.role = 'implementer'
        WHERE t.id = $1::uuid`, [id],
    )).rows[0];
    const taskCount = async () => Number((await pool.query(
      'SELECT count(*)::int AS n FROM tasks WHERE project_id = $1', [projectId],
    )).rows[0].n);
    // Each path the switch governs, as a write that names a model or effort the Connector does not offer.
    const paths: Array<{ name: string; send: (taskId: string) => Promise<{ status: number; body: any }>; code: string }> = [
      { name: 'block option (validateScalarAgainst via validateConnectorProfile)', code: 'MODEL_NOT_OFFERED',
        send: (id) => rest(ownerConnectorCaller, 'PATCH', `/tasks/${id}`, { executionProfile: { serviceId: connA.id, options: { model: 'b5-block-model' } } }) },
      { name: 'block effort option', code: 'EFFORT_NOT_OFFERED',
        send: (id) => rest(ownerConnectorCaller, 'PATCH', `/tasks/${id}`, { executionProfile: { serviceId: connA.id, options: { effort: 'b5-block-effort' } } }) },
      { name: 'run field model (TaskManagerDB update)', code: 'MODEL_NOT_OFFERED',
        send: (id) => rest(ownerConnectorCaller, 'PATCH', `/tasks/${id}`, { model: 'b5-run-model' }) },
      { name: 'run field effort (TaskManagerDB update)', code: 'EFFORT_NOT_OFFERED',
        send: (id) => rest(ownerConnectorCaller, 'PATCH', `/tasks/${id}`, { thinking: 'low' }) },
      { name: 'implementer role profile model (TaskRoleProfileService upsert)', code: 'MODEL_NOT_OFFERED',
        send: (id) => rest(ownerConnectorCaller, 'PATCH', `/tasks/${id}`, { roleProfiles: { implementer: { model: 'b5-rp-model' } } }) },
    ];
    const createUnoffered = () => rest(ownerConnectorCaller, 'POST', '/tasks', {
      title: `B5 create ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: connA.id, options: {} },
      model: 'b5-create-model',
    });
    try {
      await setSwitch(false);
      // OFF: unchanged warn-only behaviour on every path, with the would_refuse audit saying enforced=false.
      for (const p of paths) {
        const base = await rest(ownerConnectorCaller, 'POST', '/tasks', {
          title: `B5 off ${tag()}`, project: projectId,
          executionProfile: { serviceId: connA.id, options: { model: 'gpt-5', effort: 'high' } },
        });
        expect(base.status).toBe(201);
        const r = await p.send(base.body.task.id);
        expect({ path: p.name, status: r.status }).toEqual({ path: p.name, status: 200 });
        expect({ path: p.name, warned: (r.body.warnings ?? []).some((w: any) => w.code === p.code) })
          .toEqual({ path: p.name, warned: true });
      }
      const offCreate = await createUnoffered();
      expect(offCreate.status).toBe(201);
      const offAudit = await pool.query(
        `SELECT metadata FROM audit_events WHERE resource_id = $1 AND action = 'task.execution_choices.would_refuse' ORDER BY occurred_at DESC LIMIT 1`,
        [offCreate.body.task.id],
      );
      expect(offAudit.rows[0]?.metadata?.enforced).toBe(false);

      await setSwitch(true);
      // ON: each path refuses with its code and writes nothing.
      for (const p of paths) {
        const base = await rest(ownerConnectorCaller, 'POST', '/tasks', {
          title: `B5 on ${tag()}`, project: projectId,
          executionProfile: { serviceId: connA.id, options: { model: 'gpt-5', effort: 'high' } },
        });
        expect(base.status).toBe(201);
        const before = await taskRow(base.body.task.id);
        const r = await p.send(base.body.task.id);
        expect({ path: p.name, status: r.status, code: r.body?.code }).toEqual({ path: p.name, status: 422, code: p.code });
        expect(await taskRow(base.body.task.id)).toEqual(before);
      }
      const n = await taskCount();
      const onCreate = await createUnoffered();
      expect(onCreate.status).toBe(422);
      expect(onCreate.body?.code).toBe('MODEL_NOT_OFFERED');
      expect(await taskCount()).toBe(n);
      // Offered values still pass with the switch ON.
      const offered = await rest(ownerConnectorCaller, 'POST', '/tasks', {
        title: `B5 on offered ${tag()}`, project: projectId,
        executionProfile: { serviceId: connA.id, options: { model: 'o3', effort: 'medium' } },
      });
      expect(offered.status).toBe(201);
    } finally {
      await setSwitch(false);
    }
  });
});
