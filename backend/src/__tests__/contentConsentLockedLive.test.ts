/**
 * CC-4 (card 15ca2b1d): Text locked while claimed (§3.4 Q4b / E1329, §3.7, §5, §8, E1382, E1383).
 *
 * Proves against real PG16, Express REST routes, MCP HTTP endpoint, and `cli/relayhall`:
 *  1. Active claim by an Agent of (or directly by) a `personal` or `on_approval` Connector locks
 *     all 11 sealed fields (title, description, notes, subtasks, definitionOfDone, constraints,
 *     links, tags, personality, project, phaseId) for anyone outside the claimed Connector owner's
 *     chain — including people, external agents, Task Account owner (E1383), and platform
 *     administrators + root (E1383) — with 409 TASK_TEXT_LOCKED_WHILE_CLAIMED and §3.7
 *     Connector/owner concealment.
 *  2. Batch door (PATCH /tasks/batch) returns per-row TASK_TEXT_LOCKED_WHILE_CLAIMED without
 *     failing unaffected Tasks or non-sealed status/priority updates.
 *  3. Claimed Connector owner's chain (owning human, claimed Connector, sibling Connector,
 *     claimant Agent) is never refused, and status moves, subtask status ticks, stream comments,
 *     guidance, role changes, park/arm/release/recover are never refused.
 *  4. Human claims, `shared` Connector claims (E1382), `connectorSelectabilityEnforced = FALSE`,
 *     and ended claims (`finish`/review, post-Review rejection to todo, `release`, `expireActiveLeases`)
 *     are never locked — and post-release edits save cleanly and hold under CC-3.
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:content-consent-locked`).
 */
import crypto from 'crypto';
import { execFile } from 'child_process';
import http from 'http';
import path from 'path';
import { promisify } from 'util';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const execFileAsync = promisify(execFile);

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('contentConsentLockedLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for CC-4 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'cc4-content-consent-locked-jwt-0123456789',
  RELAYHALL_DEPLOYMENT_ID: process.env.RELAYHALL_DEPLOYMENT_ID || crypto.randomUUID(),
  TASK_STREAM_REDACTION_HMAC_KEY:
    process.env.TASK_STREAM_REDACTION_HMAC_KEY || 'cc4-stream-redaction-hmac-test-key-0123456789abcdef',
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
const { ingressTransportMiddleware } = require('../utils/auditTransportContext');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { reviewDigest } = require('../utils/nativeReview');
const { taskOrchestrationService } = require('../services/TaskOrchestrationService');
const {
  taskContentConsentService,
  TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE,
} = require('../services/TaskContentConsentService');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(180_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');

interface Caller {
  id: string;
  headers: Record<string, string>;
  fullKey?: string;
}

let server: http.Server;
let origin: string;
let port: number;

async function rest(
  who: Caller | Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const auth = 'headers' in who ? (who as Caller).headers : (who as Record<string, string>);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...auth,
  };
  if (method !== 'GET' && !headers['Idempotency-Key']) {
    headers['Idempotency-Key'] = `cc4-${crypto.randomUUID()}`;
  }
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

async function mcpCall(
  bearerHeader: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; raw: any }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...bearerHeader,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const parsedBody = JSON.parse(text);
  const contentText = (parsedBody?.result?.content ?? [])
    .map((c: any) => String(c.text ?? ''))
    .join('\n');
  return {
    isError: Boolean(parsedBody?.result?.isError || parsedBody?.error),
    text: contentText || text,
    raw: parsedBody,
  };
}

async function runCli(
  fullKey: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const out = await execFileAsync('python3', [CLI_PATH, '--api', origin, '--token', fullKey, ...args], {
      env: { ...process.env, RELAYHALL_API_URL: origin, RELAYHALL_TOKEN: fullKey },
      timeout: 20_000,
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err: any) {
    return {
      code: typeof err?.code === 'number' ? err.code : 1,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? ''),
    };
  }
}

async function makeHuman(
  label: string,
  role: 'user' | 'operator' | 'admin' = 'user',
): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`cc4-${label}-${tag()}`, role],
  );
  const id = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: id });
  return {
    id,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

async function makeOperatorCaller(label: string): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', 'operator') RETURNING id`,
    [`cc4-op-${label}-${tag()}`],
  );
  const id = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: id });
  return {
    id,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

async function grantProject(granteeId: string, projectId: string, grantedBy: string, verb: 'read' | 'write' | 'admin'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'project', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, projectId, verb, grantedBy],
  );
}

async function grantTask(granteeId: string, taskId: string, grantedBy: string, verb: 'read' | 'write' | 'admin'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1::uuid, 'task', $2::uuid, $3, $4::uuid)
     ON CONFLICT DO NOTHING`,
    [granteeId, taskId, verb, grantedBy],
  );
}

async function makeConnector(
  label: string,
  ownerId: string | null,
  selectability: 'personal' | 'on_approval' | 'shared',
  options?: { taskLifecycleRole?: 'agent' | 'reviewer' | 'qa' | 'orchestrator' },
): Promise<{ serviceId: string; servicePrincipalId: string; handle: string; bearer: Caller; fullKey: string }> {
  const lifecycleRole = options?.taskLifecycleRole ?? 'user';
  const handle = `cc4-conn-${label}-${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $4, $2, 'cc4 connector', $3::jsonb)
     RETURNING id`,
    [handle, ownerId, JSON.stringify({ scopes: 'parent', objects: 'parent' }), lifecycleRole],
  );
  const servicePrincipalId = String(pRes.rows[0].id);
  const descriptor = { schemaVersion: 1, units: [{ ref: 'default', options: [] }] };
  const sRes = await pool.query(
    `INSERT INTO services (slug, name, kind, status, principal_id, current_descriptor_version, selectability, telemetry_tier)
     VALUES ($1, $1, 'connector', 'published', $2, 1, $3, 'none')
     RETURNING id`,
    [`cc4-svc-${label}-${tag()}`, servicePrincipalId, selectability],
  );
  const serviceId = String(sRes.rows[0].id);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify(descriptor), reviewDigest(descriptor)],
  );
  const cred = await principalService.issueCredential({
    principalId: servicePrincipalId,
    label: `cc4-conn-cred-${label}`,
    scopes: ['tasks:read', 'tasks:write', 'tasks:claim', 'tasks:shepherd', 'tasks:verify', 'projects:read', 'projects:write', 'services:read', 'services:invoke', 'approval.request'],
    transport: 'any',
  });
  return {
    serviceId,
    servicePrincipalId,
    handle,
    fullKey: cred.fullKey,
    bearer: { id: servicePrincipalId, fullKey: cred.fullKey, headers: { Authorization: `Bearer ${cred.fullKey}` } },
  };
}

async function makeAgentUnder(
  label: string,
  parentPrincipalId: string,
  boundTaskId: string,
  boundTaskRole: 'implementer' | 'shepherd' = 'implementer',
  role: 'user' | 'agent' | 'reviewer' | 'qa' | 'orchestrator' = 'user',
): Promise<Caller> {
  const aRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression)
     VALUES ('agent', $1, $1, 'active', $6, $2, $3, $4, 'cc4 bound agent', $5::jsonb)
     RETURNING id`,
    [
      `cc4-agent-${label}-${tag()}`,
      parentPrincipalId,
      boundTaskId,
      boundTaskRole,
      JSON.stringify({ scopes: 'parent', objects: 'parent' }),
      role,
    ],
  );
  const agentId = String(aRes.rows[0].id);
  const cred = await principalService.issueCredential({
    principalId: agentId,
    label: `cc4-agent-cred-${label}`,
    scopes: ['tasks:read', 'tasks:write', 'tasks:claim', 'projects:read', 'projects:write', 'services:read', 'services:invoke', 'reports:read', 'reports:write'],
    expiresAt: new Date(Date.now() + 3600_000),
    transport: 'any',
  });
  return { id: agentId, fullKey: cred.fullKey, headers: { Authorization: `Bearer ${cred.fullKey}` } };
}

async function setEnforced(value: boolean): Promise<void> {
  await pool.query(
    `UPDATE connector_selectability_settings
        SET connector_selectability_enforced = $1, updated_at = NOW()
      WHERE id = TRUE`,
    [value],
  );
}

async function createProject(ownerId: string, name: string): Promise<{ id: string; name: string }> {
  const projName = `${name}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO projects (name, owner_principal_id, visibility) VALUES ($1, $2::uuid, 'shared') RETURNING id`,
    [projName, ownerId],
  );
  return { id: String(res.rows[0].id), name: projName };
}

async function createPhase(projectId: string, name: string, position = 1): Promise<string> {
  const res = await pool.query(
    `INSERT INTO phases (project_id, name, position) VALUES ($1::uuid, $2, $3) RETURNING id`,
    [projectId, `${name}-${tag()}`, position],
  );
  return String(res.rows[0].id);
}

async function createPersonality(label: string): Promise<string> {
  const res = await pool.query(
    `INSERT INTO personalities (slug, name, description, category, content)
     VALUES ($1, $2, 'desc', 'engineering', $3) RETURNING id`,
    [`cc4-pers-${label}-${tag()}`, `CC4 Persona ${label}`, `Persona prompt ${label}`],
  );
  return String(res.rows[0].id);
}

async function confirmAllForRole(actor: Caller, taskId: string, role: 'implementer' | 'shepherd' | 'verifier'): Promise<void> {
  const snap = await taskContentConsentService.readSealedTaskSnapshot(pool, taskId);
  expect(snap).not.toBeNull();
  const res = await rest(actor, 'POST', `/tasks/${taskId}/content-confirm`, {
    role,
    consentDigests: snap!.fingerprints,
  });
  expect(res.status).toBe(200);
}

function assertLocked409(
  res: { status: number; body: any; text: string },
  taskId: string,
  expectedReaderConnector?: { serviceId: string; ownerPrincipalId: string } | null,
  forbiddenTokens: string[] = [],
): void {
  expect(res.status).toBe(409);
  expect(res.body?.code).toBe('TASK_TEXT_LOCKED_WHILE_CLAIMED');
  expect(res.body?.error).toBe(TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE);
  if (expectedReaderConnector) {
    expect(res.body?.details).toEqual({
      taskId: taskId.toLowerCase(),
      serviceId: expectedReaderConnector.serviceId.toLowerCase(),
      ownerPrincipalId: expectedReaderConnector.ownerPrincipalId.toLowerCase(),
    });
  } else {
    expect(res.body?.details).toEqual({ taskId: taskId.toLowerCase() });
    for (const tok of forbiddenTokens) {
      expect(res.text).not.toContain(tok);
    }
  }
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(ingressTransportMiddleware('api'));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  app.use(apiErrorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as any).port;
  origin = `http://127.0.0.1:${port}`;
  await setEnforced(true);
});

afterEach(async () => {
  await setEnforced(true);
});

afterAll(async () => {
  try {
    await setEnforced(false).catch(() => undefined);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    await pool.end();
  }
});

describe('CC-4 Text locked while claimed (15ca2b1d)', () => {
  test('CC-4 refuses all 11 sealed fields via REST/MCP/CLI across personal & on_approval claims for outsiders, Task owner, admin & root (E1383) with §3.7 concealment', async () => {
    const connOwner = await makeHuman('conn-owner', 'user');
    const taskOwner = await makeHuman('task-owner', 'user'); // E1383: Account owner outside Connector chain
    const outsiderUser = await makeHuman('outsider-user', 'user');
    const adminOutsider = await makeHuman('outsider-admin', 'admin'); // E1383: admin outside chain
    const operatorOutsider = await makeOperatorCaller('outsider'); // E1383: operator/admin session outside chain

    const svcPersonal = await makeConnector('personal', connOwner.id, 'personal');
    const svcOnApproval = await makeConnector('onapproval', connOwner.id, 'on_approval', { taskLifecycleRole: 'reviewer' });
    const svcExternal = await makeConnector('ext', outsiderUser.id, 'shared');
    const svcTaskOwnerCli = await makeConnector('to-cli', taskOwner.id, 'shared');

    const projA = await createProject(taskOwner.id, 'cc4-projA');
    const projB = await createProject(taskOwner.id, 'cc4-projB');
    const phaseA1 = await createPhase(projA.id, 'phaseA1', 1);
    const phaseA2 = await createPhase(projA.id, 'phaseA2', 2);
    const pers1 = await createPersonality('p1');
    const pers2 = await createPersonality('p2');

    for (const u of [connOwner, outsiderUser, adminOutsider, operatorOutsider]) {
      await grantProject(u.id, projA.id, taskOwner.id, 'admin');
      await grantProject(u.id, projB.id, taskOwner.id, 'admin');
    }

    const create1 = await rest(connOwner, 'POST', '/tasks', {
      title: 'Sealed Task 1',
      description: 'Original desc 1',
      notes: 'Original notes 1',
      definitionOfDone: ['Original DoD'],
      constraints: ['Original constraint'],
      links: [{ type: 'doc', title: 'Doc', url: 'https://example.com/1' }],
      tags: ['orig-tag'],
      personalityId: pers1,
      project: projA.name,
      phaseId: phaseA1,
      subtasks: [
        { text: 'Subtask alpha', status: 'empty' },
        { text: 'Subtask beta', status: 'empty' },
      ],
      executionProfile: { serviceId: svcPersonal.serviceId, descriptorVersion: 1 },
    });
    expect(create1.status).toBe(201);
    const taskId = String(create1.body.task.id);
    const subtask1Id = String(create1.body.task.subtasks[0].id);
    const subtask2Id = String(create1.body.task.subtasks[1].id);
    const verifiersRes = await pool.query(`SELECT id FROM tasks WHERE id = $1::uuid`, [taskId]);
    expect(verifiersRes.rows.length).toBe(1);

    await pool.query(`UPDATE tasks SET account_owner_principal_id = $2::uuid WHERE id = $1::uuid`, [taskId, taskOwner.id]);
    await grantTask(taskOwner.id, taskId, connOwner.id, 'admin');
    await grantTask(outsiderUser.id, taskId, taskOwner.id, 'admin');
    await grantTask(adminOutsider.id, taskId, taskOwner.id, 'admin');
    await grantTask(operatorOutsider.id, taskId, taskOwner.id, 'admin');
    await grantTask(svcExternal.servicePrincipalId, taskId, taskOwner.id, 'write');
    await grantTask(svcTaskOwnerCli.servicePrincipalId, taskId, taskOwner.id, 'admin');
    await confirmAllForRole(connOwner, taskId, 'implementer');

    // Claim via Agent of personal Connector
    const personalAgent = await makeAgentUnder('personal-impl', svcPersonal.servicePrincipalId, taskId, 'implementer', 'user');
    await grantProject(personalAgent.id, projA.id, taskOwner.id, 'write');
    await grantTask(personalAgent.id, taskId, taskOwner.id, 'write');

    const arm1 = await rest(taskOwner, 'PATCH', `/tasks/${taskId}`, { autoStart: true });
    expect(arm1.status).toBe(200);
    const claim1 = await rest(personalAgent, 'POST', `/tasks/${taskId}/claim`, {});
    expect(claim1.status).toBe(200);

    const forbidden = [svcPersonal.serviceId, svcPersonal.servicePrincipalId, svcPersonal.handle, connOwner.id];

    // GET /tasks/:id textLock visibility (§3.7)
    const ownerView = await rest(taskOwner, 'GET', `/tasks/${taskId}`);
    expect(ownerView.status).toBe(200);
    expect(ownerView.body.task.textLock).toEqual({
      locked: true,
      reason: TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE,
    });
    expect(JSON.stringify(ownerView.body.task.textLock)).not.toContain(svcPersonal.serviceId);

    const adminView = await rest(adminOutsider, 'GET', `/tasks/${taskId}`);
    expect(adminView.status).toBe(200);
    expect(adminView.body.task.textLock).toEqual({
      locked: true,
      reason: TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE,
      serviceId: svcPersonal.serviceId,
      ownerPrincipalId: connOwner.id,
    });

    // Test every sealed field on REST from Task Account owner (concealed!), admin session, root key, and external agent!
    const sealedPatches: Array<{ label: string; caller: Caller; body: Record<string, unknown>; adminVisible: boolean }> = [
      { label: 'title-taskOwner', caller: taskOwner, body: { title: 'Hijacked' }, adminVisible: false },
      { label: 'description-outsider', caller: outsiderUser, body: { description: 'Hijacked desc' }, adminVisible: false },
      { label: 'notes-admin', caller: adminOutsider, body: { notes: 'Admin edit' }, adminVisible: true },
      { label: 'dod-operator', caller: operatorOutsider, body: { definitionOfDone: ['Hijacked DoD'] }, adminVisible: true },
      { label: 'constraints-taskOwner', caller: taskOwner, body: { constraints: ['No lock'] }, adminVisible: false },
      { label: 'links-outsider', caller: outsiderUser, body: { links: [{ type: 'doc', title: 'Bad', url: 'https://evil.test' }] }, adminVisible: false },
      { label: 'tags-extAgent', caller: svcExternal.bearer, body: { tags: ['tamper'] }, adminVisible: false },
      { label: 'personalityId-admin', caller: adminOutsider, body: { personalityId: pers2 }, adminVisible: true },
      { label: 'roleProfile-personality-taskOwner', caller: taskOwner, body: { roleProfiles: { implementer: { personalityId: pers2 } } }, adminVisible: false },
      { label: 'project-move-taskOwner', caller: taskOwner, body: { project: projB.name, phaseId: null }, adminVisible: false },
      { label: 'phase-move-admin', caller: adminOutsider, body: { phaseId: phaseA2 }, adminVisible: true },
      {
        label: 'subtasks-replace-text-outsider',
        caller: outsiderUser,
        body: { subtasks: [{ id: subtask1Id, text: 'Tampered st1', status: 'empty' }, { id: subtask2Id, text: 'Subtask beta', status: 'empty' }] },
        adminVisible: false,
      },
    ];
    for (const tc of sealedPatches) {
      const r = await rest(tc.caller, 'PATCH', `/tasks/${taskId}`, tc.body);
      assertLocked409(
        r,
        taskId,
        tc.adminVisible ? { serviceId: svcPersonal.serviceId, ownerPrincipalId: connOwner.id } : null,
        tc.adminVisible ? [] : forbidden,
      );
    }

    // Dedicated sealed doors: POST /notes, POST /subtasks, POST /subtasks/reorder, PATCH /subtasks/by-id/:id/text
    assertLocked409(
      await rest(taskOwner, 'POST', `/tasks/${taskId}/notes`, { text: 'Appended note while locked' }),
      taskId,
      null,
      forbidden,
    );
    assertLocked409(
      await rest(adminOutsider, 'POST', `/tasks/${taskId}/subtasks`, { text: 'Added subtask' }),
      taskId,
      { serviceId: svcPersonal.serviceId, ownerPrincipalId: connOwner.id },
    );
    assertLocked409(
      await rest(outsiderUser, 'POST', `/tasks/${taskId}/subtasks/reorder`, { order: [subtask2Id, subtask1Id] }),
      taskId,
      null,
      forbidden,
    );
    assertLocked409(
      await rest(operatorOutsider, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${subtask1Id}/text`, { text: 'Renamed' }),
      taskId,
      { serviceId: svcPersonal.serviceId, ownerPrincipalId: connOwner.id },
    );

    // MCP transport must return TASK_TEXT_LOCKED_WHILE_CLAIMED cleanly with concealment (bootstrap credentials first)
    await mcpCall(svcExternal.bearer.headers, 'relayhall_brief_compile', { session: true });
    await mcpCall(svcTaskOwnerCli.bearer.headers, 'relayhall_brief_compile', { session: true });
    const mcpUpdate = await mcpCall(
      svcExternal.bearer.headers,
      'relayhall_task_update',
      { task: taskId, title: 'MCP Tamper' },
    );
    expect(mcpUpdate.isError).toBe(true);
    expect(mcpUpdate.text).toContain('TASK_TEXT_LOCKED_WHILE_CLAIMED');
    expect(mcpUpdate.text).not.toContain(svcPersonal.serviceId);

    const mcpSubAdd = await mcpCall(
      svcTaskOwnerCli.bearer.headers,
      'relayhall_subtask_create',
      { task: taskId, text: 'MCP Subtask', idempotencyKey: `cc4-mcp-${crypto.randomUUID()}` },
    );
    expect(mcpSubAdd.isError).toBe(true);
    expect(mcpSubAdd.text).toContain('TASK_TEXT_LOCKED_WHILE_CLAIMED');

    const mcpReorder = await mcpCall(
      svcExternal.bearer.headers,
      'relayhall_subtask_reorder',
      { task: taskId, order: [subtask2Id, subtask1Id], idempotencyKey: `cc4-mcp-${crypto.randomUUID()}` },
    );
    expect(mcpReorder.isError).toBe(true);
    expect(mcpReorder.text).toContain('TASK_TEXT_LOCKED_WHILE_CLAIMED');

    const mcpRename = await mcpCall(
      svcExternal.bearer.headers,
      'relayhall_subtask_update_text',
      { task: taskId, subtaskId: subtask1Id, text: 'MCP Rename', idempotencyKey: `cc4-mcp-${crypto.randomUUID()}` },
    );
    expect(mcpRename.isError).toBe(true);
    expect(mcpRename.text).toContain('TASK_TEXT_LOCKED_WHILE_CLAIMED');

    // CLI transport must exit non-zero and surface [TASK_TEXT_LOCKED_WHILE_CLAIMED]
    const cliUpd = await runCli(svcTaskOwnerCli.fullKey, ['update', taskId, '--title', 'CLI Tamper']);
    expect(cliUpd.code).not.toBe(0);
    expect(cliUpd.stderr).toContain('TASK_TEXT_LOCKED_WHILE_CLAIMED');
    expect(cliUpd.stderr).not.toContain(svcPersonal.serviceId);

    const cliSub = await runCli(svcExternal.fullKey, ['add-subtask', taskId, 'CLI Sub', '--idempotency-key', `cc4-cli-${crypto.randomUUID()}`]);
    expect(cliSub.code).not.toBe(0);
    expect(cliSub.stderr).toContain('TASK_TEXT_LOCKED_WHILE_CLAIMED');

    const cliMoveNotes = await runCli(svcExternal.fullKey, ['move', taskId, 'in-progress', '--notes', 'CLI move note', '--idempotency-key', `cc4-cli-${crypto.randomUUID()}`]);
    expect(cliMoveNotes.code).not.toBe(0);
    expect(cliMoveNotes.stderr).toContain('TASK_TEXT_LOCKED_WHILE_CLAIMED');

    // Confirm Task fields stayed 100% intact after all 409s
    const afterCheck = await rest(connOwner, 'GET', `/tasks/${taskId}`);
    expect(afterCheck.body.task.title).toBe('Sealed Task 1');
    expect(afterCheck.body.task.description).toBe('Original desc 1');
    expect(afterCheck.body.task.notes).toBe('Original notes 1');
    expect(afterCheck.body.task.project).toBe(projA.name);
    expect(afterCheck.body.task.phaseId).toBe(phaseA1);
    expect(afterCheck.body.task.personalityId).toBe(pers1);
    expect(afterCheck.body.task.tags).toEqual(['orig-tag']);
    expect(afterCheck.body.task.subtasks.map((s: any) => s.text)).toEqual(['Subtask alpha', 'Subtask beta']);

    // Direct claim by an on_approval Connector itself (without child Agent) also locks!
    const create2 = await rest(taskOwner, 'POST', '/tasks', {
      title: 'OnApproval Direct Claim',
      description: 'Desc 2',
      project: projA.name,
    });
    expect(create2.status).toBe(201);
    const task2Id = String(create2.body.task.id);
    // Grant direct ownership/naming via service account directly claiming
    await grantTask(svcOnApproval.servicePrincipalId, task2Id, taskOwner.id, 'write');
    await grantTask(outsiderUser.id, task2Id, taskOwner.id, 'admin');
    await grantTask(adminOutsider.id, task2Id, taskOwner.id, 'admin');
    const arm2 = await rest(taskOwner, 'PATCH', `/tasks/${task2Id}`, { autoStart: true });
    expect(arm2.status).toBe(200);
    const claim2 = await rest(svcOnApproval.bearer, 'POST', `/tasks/${task2Id}/claim`, {});
    expect(claim2.status).toBe(200);
    assertLocked409(
      await rest(taskOwner, 'PATCH', `/tasks/${task2Id}`, { title: 'Blocked 2' }),
      task2Id,
      null,
      [svcOnApproval.serviceId, connOwner.id],
    );
    assertLocked409(
      await rest(adminOutsider, 'PATCH', `/tasks/${task2Id}`, { title: 'Blocked 2 admin' }),
      task2Id,
      { serviceId: svcOnApproval.serviceId, ownerPrincipalId: connOwner.id },
    );
  });

  test('CC-4 batch door (PATCH /tasks/batch) reports per-row TASK_TEXT_LOCKED_WHILE_CLAIMED without failing unaffected tasks', async () => {
    const connOwner = await makeHuman('batch-co', 'user');
    const taskOwner = await makeHuman('batch-to', 'user');
    const adminOutsider = await makeHuman('batch-admin', 'admin');
    const svcPersonal = await makeConnector('batch', connOwner.id, 'personal');

    const proj = await createProject(taskOwner.id, 'cc4-batch');
    await grantProject(connOwner.id, proj.id, taskOwner.id, 'admin');
    await grantProject(adminOutsider.id, proj.id, taskOwner.id, 'admin');
    const tLockedRes = await rest(connOwner, 'POST', '/tasks', {
      title: 'Batch Locked',
      notes: 'Keep locked',
      tags: ['keep'],
      project: proj.name,
      executionProfile: { serviceId: svcPersonal.serviceId, descriptorVersion: 1 },
    });
    const tFreeRes = await rest(taskOwner, 'POST', '/tasks', {
      title: 'Batch Free',
      notes: 'Keep free',
      tags: ['free'],
      project: proj.name,
    });
    expect(tLockedRes.status).toBe(201);
    expect(tFreeRes.status).toBe(201);
    const tLockedId = String(tLockedRes.body.task.id);
    const tFreeId = String(tFreeRes.body.task.id);

    await pool.query(`UPDATE tasks SET account_owner_principal_id = $2::uuid WHERE id = $1::uuid`, [tLockedId, taskOwner.id]);
    await grantTask(taskOwner.id, tLockedId, connOwner.id, 'admin');
    await grantTask(adminOutsider.id, tLockedId, taskOwner.id, 'admin');
    await grantTask(adminOutsider.id, tFreeId, taskOwner.id, 'admin');
    await confirmAllForRole(connOwner, tLockedId, 'implementer');

    const agent = await makeAgentUnder('batch-ag', svcPersonal.servicePrincipalId, tLockedId, 'implementer', 'user');
    await grantTask(agent.id, tLockedId, taskOwner.id, 'write');
    expect((await rest(taskOwner, 'PATCH', `/tasks/${tLockedId}`, { autoStart: true })).status).toBe(200);
    expect((await rest(agent, 'POST', `/tasks/${tLockedId}/claim`, {})).status).toBe(200);

    // Task owner calls batch update of `notes`: locked task fails cleanly with concealed details, free task succeeds!
    const batchOwner = await rest(taskOwner, 'PATCH', '/tasks/batch', {
      ids: [tLockedId, tFreeId],
      updates: { notes: 'Batch edited note' },
    });
    expect(batchOwner.status).toBe(200);
    expect(batchOwner.body.succeeded).toBe(1);
    const lockedRowOwner = batchOwner.body.results.find((r: any) => r.id === tLockedId);
    const freeRowOwner = batchOwner.body.results.find((r: any) => r.id === tFreeId);
    expect(lockedRowOwner).toEqual({
      id: tLockedId,
      success: false,
      code: 'TASK_TEXT_LOCKED_WHILE_CLAIMED',
      error: TASK_TEXT_LOCKED_WHILE_CLAIMED_MESSAGE,
      details: { taskId: tLockedId.toLowerCase() },
    });
    expect(freeRowOwner).toEqual({ id: tFreeId, success: true });

    // Non-sealed batch update (`priority: 'high'`) succeeds for BOTH!
    const batchPriority = await rest(adminOutsider, 'PATCH', '/tasks/batch', {
      ids: [tLockedId, tFreeId],
      updates: { priority: 'high' },
    });
    expect(batchPriority.status).toBe(200);
    expect(batchPriority.body.succeeded).toBe(2);
  });

  test('CC-4 never refuses claimed Connector owner chain or unaffected status/tick/stream/guide/role/lifecycle acts', async () => {
    const connOwner = await makeHuman('chain-co', 'user');
    const outsider = await makeHuman('chain-out', 'admin');
    const shepherd = await makeHuman('chain-shep', 'user');
    const svcPersonal = await makeConnector('chain-p1', connOwner.id, 'personal');
    const svcSibling = await makeConnector('chain-p2', connOwner.id, 'on_approval');

    const proj = await createProject(connOwner.id, 'cc4-chain');
    await grantProject(outsider.id, proj.id, connOwner.id, 'admin');
    await grantProject(shepherd.id, proj.id, connOwner.id, 'write');

    const created = await rest(connOwner, 'POST', '/tasks', {
      title: 'Chain Editable Task',
      description: 'Init desc',
      notes: 'Init notes',
      subtasks: [{ text: 'First st', status: 'empty' }],
      project: proj.name,
      executionProfile: { serviceId: svcPersonal.serviceId, descriptorVersion: 1 },
    });
    expect(created.status).toBe(201);
    const taskId = String(created.body.task.id);
    const stId = String(created.body.task.subtasks[0].id);

    await grantTask(outsider.id, taskId, connOwner.id, 'admin');
    await grantTask(shepherd.id, taskId, connOwner.id, 'admin');
    await grantTask(svcSibling.servicePrincipalId, taskId, connOwner.id, 'write');
    await confirmAllForRole(connOwner, taskId, 'implementer');

    const agent = await makeAgentUnder('chain-ag', svcPersonal.servicePrincipalId, taskId, 'implementer', 'user');
    await grantTask(agent.id, taskId, connOwner.id, 'write');
    expect((await rest(connOwner, 'PATCH', `/tasks/${taskId}`, { autoStart: true })).status).toBe(200);
    expect((await rest(agent, 'POST', `/tasks/${taskId}/claim`, {})).status).toBe(200);

    // Owner chain sees textLock.locked = false
    for (const chainMember of [connOwner, svcPersonal.bearer, svcSibling.bearer, agent]) {
      const g = await rest(chainMember, 'GET', `/tasks/${taskId}`);
      expect(g.status).toBe(200);
      expect(g.body.task.textLock).toEqual({ locked: false });
    }

    // Owner chain edits succeed: human owner, claimant agent, sibling connector, claimed connector
    expect((await rest(connOwner, 'PATCH', `/tasks/${taskId}`, { title: 'Owner Edited' })).status).toBe(200);
    expect((await rest(agent, 'PATCH', `/tasks/${taskId}`, { description: 'Agent Edited Desc' })).status).toBe(200);
    expect((await rest(svcSibling.bearer, 'POST', `/tasks/${taskId}/notes`, { text: 'Sibling note' })).status).toBe(200);
    expect((await rest(svcPersonal.bearer, 'POST', `/tasks/${taskId}/subtasks`, { text: 'Chain added st' })).status).toBe(201);

    // Outsiders & admin CANNOT edit text, MUST SUCCEED on unaffected non-sealed acts:
    // status move, model/thinking change, subtask status tick (endpoint + PATCH with unchanged text),
    // stream comment, guidance, role change, park/arm, release!
    expect((await rest(outsider, 'PATCH', `/tasks/${taskId}`, { status: 'in-progress', priority: 'urgent', model: 'gpt-5', thinking: 'high' })).status).toBe(200);
    expect((await rest(outsider, 'PATCH', `/tasks/${taskId}/subtasks/by-id/${stId}/status`, { status: 'in-progress' })).status).toBe(200);

    // Subtask status tick via full-array PATCH leaving subtask text unchanged must NOT be refused
    const currentTask = (await rest(outsider, 'GET', `/tasks/${taskId}`)).body.task;
    const patchedSubtasks = currentTask.subtasks.map((s: any) =>
      s.id === stId ? { ...s, status: 'review' } : { ...s },
    );
    expect((await rest(outsider, 'PATCH', `/tasks/${taskId}`, { subtasks: patchedSubtasks })).status).toBe(200);

    expect((await rest(outsider, 'POST', `/tasks/${taskId}/stream`, { content: 'Non-text stream comment' })).status).toBe(201);
    expect((await rest(outsider, 'POST', `/tasks/${taskId}/guide`, { content: 'Guidance message' })).status).toBe(201);
    expect((await rest(outsider, 'PATCH', `/tasks/${taskId}/roles`, { shepherdPrincipalId: shepherd.id })).status).toBe(200);
    expect((await rest(outsider, 'PATCH', `/tasks/${taskId}`, { autoStart: false })).status).toBe(200);
    expect((await rest(outsider, 'PATCH', `/tasks/${taskId}`, { autoStart: true })).status).toBe(200);
  });

  test('CC-4 unlocks cleanly for human claims, shared Connector claims (E1382), enforced=false, finish/reject, release, and lease expiry, and post-release edit holds under CC-3', async () => {
    const connOwner = await makeHuman('end-co', 'user');
    const claimantHuman = await makeHuman('end-human', 'user');
    const outsider = await makeHuman('end-out', 'admin');

    const svcPersonal = await makeConnector('end-p', connOwner.id, 'personal');
    const svcShared = await makeConnector('end-sh', connOwner.id, 'shared', { taskLifecycleRole: 'reviewer' });
    const svcPersonalVerifier = await makeConnector('end-pv', connOwner.id, 'personal', { taskLifecycleRole: 'reviewer' });

    const proj = await createProject(connOwner.id, 'cc4-unlock');
    await grantProject(outsider.id, proj.id, connOwner.id, 'admin');
    await grantProject(claimantHuman.id, proj.id, connOwner.id, 'admin');

    // 1) Human claimant -> NEVER locked
    const tHuman = (await rest(connOwner, 'POST', '/tasks', {
      title: 'Human Claimed',
      project: proj.name,
      executionProfile: { serviceId: svcPersonal.serviceId, descriptorVersion: 1 },
    })).body.task;
    await grantTask(claimantHuman.id, tHuman.id, connOwner.id, 'admin');
    await grantTask(outsider.id, tHuman.id, connOwner.id, 'admin');
    await confirmAllForRole(connOwner, tHuman.id, 'implementer');
    expect((await rest(connOwner, 'PATCH', `/tasks/${tHuman.id}`, { autoStart: true })).status).toBe(200);
    expect((await rest(claimantHuman, 'POST', `/tasks/${tHuman.id}/claim`, {})).status).toBe(200);
    expect((await rest(outsider, 'PATCH', `/tasks/${tHuman.id}`, { title: 'Human Edited By Outsider' })).status).toBe(200);

    // 2) Shared Connector claim (E1382) even with a personal Verifier on the Task -> NEVER locked!
    const tSharedRes = await rest(connOwner, 'POST', '/tasks', {
      title: 'Shared Claimed',
      project: proj.name,
      executionProfile: { serviceId: svcShared.serviceId, descriptorVersion: 1 },
    });
    expect(tSharedRes.status).toBe(201);
    const tShared = tSharedRes.body.task;
    await grantTask(outsider.id, tShared.id, connOwner.id, 'admin');
    expect((await rest(connOwner, 'PATCH', `/tasks/${tShared.id}/roles`, {
      verifierPrincipalId: svcPersonalVerifier.servicePrincipalId,
    })).status).toBe(200);
    await confirmAllForRole(connOwner, tShared.id, 'verifier');
    const sharedAgent = await makeAgentUnder('shared-ag', svcShared.servicePrincipalId, tShared.id, 'implementer', 'user');
    await grantTask(sharedAgent.id, tShared.id, connOwner.id, 'write');
    expect((await rest(connOwner, 'PATCH', `/tasks/${tShared.id}`, { autoStart: true })).status).toBe(200);
    expect((await rest(sharedAgent, 'POST', `/tasks/${tShared.id}/claim`, {})).status).toBe(200);
    expect((await rest(outsider, 'GET', `/tasks/${tShared.id}`)).body.task.textLock).toEqual({ locked: false });
    expect((await rest(outsider, 'PATCH', `/tasks/${tShared.id}`, { title: 'Shared Updated OK' })).status).toBe(200);

    // 3) Finish -> Review unlocks; Review -> todo rejection stays unlocked before next claim!
    const tFinish = (await rest(connOwner, 'POST', '/tasks', {
      title: 'Finish Reject Unlock',
      project: proj.name,
      executionProfile: { serviceId: svcPersonal.serviceId, descriptorVersion: 1 },
    })).body.task;
    await grantTask(outsider.id, tFinish.id, connOwner.id, 'admin');
    await confirmAllForRole(connOwner, tFinish.id, 'implementer');
    const agFinish = await makeAgentUnder('fin-ag', svcPersonal.servicePrincipalId, tFinish.id, 'implementer', 'user');
    await grantTask(agFinish.id, tFinish.id, connOwner.id, 'write');
    expect((await rest(connOwner, 'PATCH', `/tasks/${tFinish.id}`, { autoStart: true })).status).toBe(200);
    expect((await rest(agFinish, 'POST', `/tasks/${tFinish.id}/claim`, {})).status).toBe(200);
    expect((await rest(agFinish, 'PATCH', `/tasks/${tFinish.id}`, { status: 'in-progress' })).status).toBe(200);
    assertLocked409(
      await rest(outsider, 'PATCH', `/tasks/${tFinish.id}`, { title: 'Locked during run' }),
      tFinish.id,
      { serviceId: svcPersonal.serviceId, ownerPrincipalId: connOwner.id },
    );

    const fin = await rest(agFinish, 'POST', `/tasks/${tFinish.id}/finish`, { report: { title: 'Finish Report', content: 'Finished implementation cleanly.' } });
    expect(fin.status).toBe(200);
    // In Review -> unlocked!
    expect((await rest(outsider, 'GET', `/tasks/${tFinish.id}`)).body.task.textLock).toEqual({ locked: false });
    // Rejected back to todo (owner_principal_id still populated, run ended) -> still unlocked before next claim!
    expect((await rest(outsider, 'PATCH', `/tasks/${tFinish.id}`, { status: 'todo' })).status).toBe(200);
    expect((await rest(outsider, 'GET', `/tasks/${tFinish.id}`)).body.task.textLock).toEqual({ locked: false });
    expect((await rest(outsider, 'PATCH', `/tasks/${tFinish.id}`, { title: 'Edited After Reject' })).status).toBe(200);

    // 4) Release unlocks -> post-release edit saves cleanly AND holds next claim under CC-3!
    const tRel = (await rest(connOwner, 'POST', '/tasks', {
      title: 'Release Unlock',
      project: proj.name,
      executionProfile: { serviceId: svcPersonal.serviceId, descriptorVersion: 1 },
    })).body.task;
    await grantTask(outsider.id, tRel.id, connOwner.id, 'admin');
    await confirmAllForRole(connOwner, tRel.id, 'implementer');
    const agRel = await makeAgentUnder('rel-ag', svcPersonal.servicePrincipalId, tRel.id, 'implementer', 'user');
    await grantTask(agRel.id, tRel.id, connOwner.id, 'write');
    expect((await rest(connOwner, 'PATCH', `/tasks/${tRel.id}`, { autoStart: true })).status).toBe(200);
    expect((await rest(agRel, 'POST', `/tasks/${tRel.id}/claim`, {})).status).toBe(200);
    assertLocked409(await rest(outsider, 'PATCH', `/tasks/${tRel.id}`, { title: 'Locked Before Release' }), tRel.id, { serviceId: svcPersonal.serviceId, ownerPrincipalId: connOwner.id });

    expect((await rest(agRel, 'POST', `/tasks/${tRel.id}/release`, { force: true })).status).toBe(200);
    expect((await rest(outsider, 'PATCH', `/tasks/${tRel.id}`, { title: 'Edited After Release' })).status).toBe(200);
    // Subsequent claim by protected Connector is now held by CC-3 until confirmed!
    const agRel2 = await makeAgentUnder('rel-ag2', svcPersonal.servicePrincipalId, tRel.id, 'implementer', 'user');
    await grantTask(agRel2.id, tRel.id, connOwner.id, 'write');
    const heldClaim = await rest(agRel2, 'POST', `/tasks/${tRel.id}/claim`, {});
    expect(heldClaim.status).toBe(409);
    expect(heldClaim.body?.code).toBe('TASK_CONTENT_UNCONFIRMED');

    // 5) Lease expiry (expireActiveLeases) unlocks!
    const svcPersonalOrch = await makeConnector('end-po', connOwner.id, 'personal', { taskLifecycleRole: 'reviewer' });
    const tExp = (await rest(connOwner, 'POST', '/tasks', {
      title: 'Lease Expiry Unlock',
      project: proj.name,
      executionProfile: { serviceId: svcPersonalOrch.serviceId, descriptorVersion: 1 },
    })).body.task;
    await grantTask(outsider.id, tExp.id, connOwner.id, 'admin');
    await confirmAllForRole(connOwner, tExp.id, 'implementer');
    expect((await rest(connOwner, 'PATCH', `/tasks/${tExp.id}`, { autoStart: true })).status).toBe(200);
    const tExpRow = (await rest(connOwner, 'GET', `/tasks/${tExp.id}`)).body.task;
    const orchClaim = await rest(svcPersonalOrch.bearer, 'POST', `/tasks/orchestration/${tExp.id}/claim`, {
      snapshotUpdatedAt: tExpRow.updated,
      harness: 'hermes',
      resourceKey: `cc4-res-${tag()}`,
      ttlSeconds: 60,
    });
    expect([200, 201]).toContain(orchClaim.status);
    assertLocked409(
      await rest(outsider, 'PATCH', `/tasks/${tExp.id}`, { title: 'Locked Under Active Lease' }),
      tExp.id,
      { serviceId: svcPersonalOrch.serviceId, ownerPrincipalId: connOwner.id },
    );
    await pool.query(`UPDATE task_execution_leases SET expires_at = NOW() - INTERVAL '5 seconds' WHERE task_id = $1::uuid`, [tExp.id]);
    const expiredCount = await taskOrchestrationService.expireActiveLeases();
    expect(expiredCount).toBeGreaterThanOrEqual(1);
    expect((await rest(outsider, 'PATCH', `/tasks/${tExp.id}`, { title: 'Unlocked After Lease Expiry' })).status).toBe(200);

    // 6) Flag off (connectorSelectabilityEnforced = FALSE) unlocks even an active personal claim!
    const tFlag = (await rest(connOwner, 'POST', '/tasks', {
      title: 'Flag Off Task',
      project: proj.name,
      executionProfile: { serviceId: svcPersonal.serviceId, descriptorVersion: 1 },
    })).body.task;
    await grantTask(outsider.id, tFlag.id, connOwner.id, 'admin');
    await confirmAllForRole(connOwner, tFlag.id, 'implementer');
    const agFlag = await makeAgentUnder('flag-ag', svcPersonal.servicePrincipalId, tFlag.id, 'implementer', 'user');
    await grantTask(agFlag.id, tFlag.id, connOwner.id, 'write');
    expect((await rest(connOwner, 'PATCH', `/tasks/${tFlag.id}`, { autoStart: true })).status).toBe(200);
    expect((await rest(agFlag, 'POST', `/tasks/${tFlag.id}/claim`, {})).status).toBe(200);
    assertLocked409(await rest(outsider, 'PATCH', `/tasks/${tFlag.id}`, { title: 'Locked With Flag On' }), tFlag.id, { serviceId: svcPersonal.serviceId, ownerPrincipalId: connOwner.id });

    await setEnforced(false);
    expect((await rest(outsider, 'PATCH', `/tasks/${tFlag.id}`, { title: 'Unlocked With Flag Off' })).status).toBe(200);
  });
});
