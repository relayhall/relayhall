/**
 * X4 — Execution Options v3.8 §3.6, §4.4, §6.2–§6.4, §10 rows 13, 26, 28, 29, 30 (live PG16):
 *   - Migration 227_role_profile_unit_inputs.sql replay (`task_role_profiles.unit_inputs`, `scope_default_role_profiles.unit_inputs`)
 *   - §3.6 (E1367/N3): Unit allowed ONLY in role(s) declared (default ['implementer']), enforced for people and agents alike across REST, MCP, CLI, and Project/Phase defaults
 *   - §6.2 + §6.4: `unitInputs` validated (type, choice, required, `availableWhen`), text inputs NOT refused on secret patterns, and input values NEVER copied into audit/events (keys only)
 *   - §4.4 (E1356): Connector change keeps compatible `unitRef` + `unitInputs`, clears incompatible ones without value leakage
 *   - §6.3 (E1357/E1403 + Amendment 3 §2): changing unit or inputs counts as naming the Connector again:
 *       * personal = owner login or unmarked owner Connector; NEVER moves `consented_at`
 *       * marked Automation Connector or minted Agent asks via on-approval proposal (`task.connector_selection`) or refuses `AGENT_UNIT_INPUT_REQUEST_REQUIRED` on `shared`
 *       * proposals & approvals carry `unitRef` + `unitInputs` and approving same-Connector unit/inputs NEVER moves `consented_at`
 *       * invoke authority checked across role paths
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:execution-units-x4`).
 */
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { replayInRolledBackTransaction } from './support/migrationReplay';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('executionUnitsAndInputsLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for X4 live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'x4-unit-inputs-live-jwt-0123456789',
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
const { warrantService } = require('../services/WarrantService');
const { taskContentConsentService } = require('../services/TaskContentConsentService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(120_000);

let server: http.Server;
let origin = '';
let seq = 0;
function tag(): string {
  seq += 1;
  return `${Date.now().toString(36)}-${seq}`;
}

interface Caller {
  id: string;
  handle: string;
  connectorPrincipalId: string;
  rawToken: string;
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}

const createdProjectIds: string[] = [];
const createdTaskIds: string[] = [];

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<Caller> {
  const handle = `x4-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2)
     RETURNING id::text AS id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const reg = await serviceRegistry.register({
    slug: `x4caller-${handle}`,
    name: `X4 Caller ${handle}`,
    kind: 'connector',
    ownerAccountId: id,
  }, id);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const { fullKey: rawToken } = await principalService.issueCredential({
    principalId: String(svcRow.pid),
    label: 'caller-key',
    scopes: ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'services:write', 'services:admin', 'agents:mint'],
    createdByPrincipalId: id,
  }, { principalId: id, handle, authMethod: 'session' });
  const sess = await loginSessionService.mint({ principalId: id });
  return {
    id,
    handle,
    connectorPrincipalId: String(svcRow.pid),
    rawToken,
    bearer: { Authorization: `Bearer ${rawToken}` },
    cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  };
}

async function grantDirect(
  granteeId: string,
  resourceType: 'project' | 'phase' | 'service' | 'task',
  resourceId: string,
  verbs: readonly string[],
  grantedById: string,
): Promise<void> {
  for (const verb of verbs) {
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, $2, $3::uuid, $4, $5::uuid)
       ON CONFLICT DO NOTHING`,
      [granteeId, resourceType, resourceId, verb, grantedById],
    );
  }
}

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (method !== 'GET' && !reqHeaders['Idempotency-Key']) {
    reqHeaders['Idempotency-Key'] = `x4-${crypto.randomUUID()}`;
  }
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

async function mcpCall(headers: Record<string, string>, toolName: string, args: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  const body = (await res.json()) as Record<string, any>;
  if (body.error) return { isError: true, status: res.status, text: body.error.message, body };
  const text = String(body.result?.content?.[0]?.text ?? '');
  return { isError: Boolean(body.result?.isError), text, status: res.status, body };
}

function runCli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliPath = path.resolve(__dirname, '../../../cli/relayhall');
  return new Promise((resolve) => {
    execFile(
      'python3',
      [cliPath, '--api', origin, '--token', token, '--yes', ...args],
      {
        env: { ...process.env, RELAYHALL_API_URL: origin, RELAYHALL_TOKEN: token, RELAYHALL_KEY: token },
        timeout: 20_000,
      },
      (err, stdout, stderr) => {
        const code = typeof (err as any)?.code === 'number' ? (err as any).code : (err ? 1 : 0);
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

async function makeConnectorWithDesc(ownerId: string, label: string, descriptor: any, opts?: { automationMarked?: boolean; selectability?: 'personal' | 'on_approval' | 'shared' }) {
  const reg = await serviceRegistry.register({
    slug: `x4-${label.toLowerCase()}-${tag()}`,
    name: `X4 ${label}`,
    kind: 'connector',
    ownerAccountId: ownerId,
    ...(opts?.automationMarked !== undefined ? { automationMarked: opts.automationMarked } : {}),
    descriptor,
  }, ownerId);
  await serviceRegistry.update(reg.id, { status: 'published' }, reg.revision, ownerId);
  if (opts?.selectability) {
    await pool.query(`UPDATE services SET selectability = $2 WHERE id = $1::uuid`, [reg.id, opts.selectability]);
  }
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const principalId = String(svcRow.pid);
  const { fullKey } = await principalService.issueCredential({
    principalId,
    label: `${label}-key`,
    scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:read', 'services:invoke', 'agents:mint'],
    createdByPrincipalId: ownerId,
  }, { principalId: ownerId, handle: ownerId, authMethod: 'session' });
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, $2, $2)
     ON CONFLICT (service_id) DO UPDATE SET is_enabled = TRUE`,
    [reg.id, ownerId],
  );
  await grantDirect(ownerId, 'service', reg.id, ['read', 'invoke'], ownerId);
  return { id: reg.id, slug: reg.slug, principalId, bearer: { Authorization: `Bearer ${fullKey}` }, token: fullKey };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      origin = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  try {
    await pool.query(`UPDATE connector_selectability_settings SET connector_selectability_enforced = FALSE WHERE id = TRUE`);
    await pool.query(`UPDATE execution_choices_settings SET execution_choices_enforced = FALSE WHERE id = TRUE`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }
});

describe('X4 — Unit roles (§3.6), unitInputs (§6.2/§6.4), keep-or-clear (§4.4), and Shepherd delta naming (§6.3/E1403) (live PG16)', () => {
  test('migration 227 replays idempotently, §3.6 unit roles & §6.2/§6.4 unitInputs parity across REST, MCP, CLI & §4.4 no-leakage clearing', async () => {
    const sql227 = fs.readFileSync(
      path.resolve(__dirname, '../migrations/227_role_profile_unit_inputs.sql'),
      'utf8',
    );
    expect(sql227.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
    await replayInRolledBackTransaction(pool, 'migration-227-replay', async (client) => {
      await client.query(sql227);
    });
    const cols = await pool.query(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND column_name = 'unit_inputs'
          AND table_name IN ('task_role_profiles', 'scope_default_role_profiles')
        ORDER BY table_name`,
    );
    expect(cols.rows.map((r: any) => r.table_name)).toEqual(['scope_default_role_profiles', 'task_role_profiles']);

    const alice = await makeHuman('user', 'u4-alice');
    const descA = {
      options: [
        { key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'fast', label: 'Fast' }, { value: 'deep', label: 'Deep' }] },
      ],
      units: [
        {
          unitRef: 'build-it',
          kind: 'workflow',
          title: 'Build It (default implementer only)',
          inputs: [
            { key: 'target', label: 'Target', type: 'string', required: true },
            {
              key: 'trace',
              label: 'Trace',
              type: 'string',
              availableWhen: [{ setting: 'mode', in: ['deep'] }],
            },
          ],
        },
        {
          unitRef: 'review-it',
          kind: 'workflow',
          title: 'Review It (shepherd/verifier)',
          roles: ['shepherd', 'verifier'],
          inputs: [
            { key: 'rubric', label: 'Rubric', type: 'string', required: true },
          ],
        },
      ],
    };
    const connA = await makeConnectorWithDesc(alice.id, 'connA', descA);
    const descB = {
      options: [{ key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'fast', label: 'Fast' }] }],
      units: [
        {
          unitRef: 'build-it',
          kind: 'workflow',
          title: 'Build It on B',
          inputs: [{ key: 'target', label: 'Target', type: 'string', required: true }],
        },
      ],
    };
    const connB = await makeConnectorWithDesc(alice.id, 'connB', descB);

    const projRes = await rest(alice.cookieHeader, 'POST', '/projects', { name: `x4-proj-${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.body.project.id);
    const projRev = String(projRes.body.project.revision);
    createdProjectIds.push(projectId);
    await grantDirect(alice.connectorPrincipalId, 'project', projectId, ['read', 'write'], alice.id);
    await grantDirect(alice.connectorPrincipalId, 'service', connA.id, ['read', 'invoke'], alice.id);
    await grantDirect(alice.connectorPrincipalId, 'service', connB.id, ['read', 'invoke'], alice.id);

    // §3.6: Setting worker-only unit on Shepherd default role profile is refused 422 UNIT_ROLE_NOT_ALLOWED
    const badDefault = await rest({ ...alice.cookieHeader, 'If-Match': projRev }, 'PUT', `/projects/${projectId}/default-role-profiles/shepherd`, {
      serviceId: connA.id,
      unitRef: 'build-it',
      unitInputs: { target: 'app' },
    });
    expect(badDefault.status).toBe(422);
    expect(badDefault.body.code).toBe('UNIT_ROLE_NOT_ALLOWED');

    // Valid Shepherd unit + inputs on Project default role profile
    const goodDefault = await rest({ ...alice.cookieHeader, 'If-Match': projRev }, 'PUT', `/projects/${projectId}/default-role-profiles/shepherd`, {
      serviceId: connA.id,
      unitRef: 'review-it',
      unitInputs: { rubric: 'security-checklist' },
    });
    expect(goodDefault.status).toBe(200);
    expect(goodDefault.body.profile.unitRef).toBe('review-it');
    expect(goodDefault.body.profile.unitInputs).toEqual({ rubric: 'security-checklist' });

    // REST POST /tasks: §3.6 blocks 'review-it' on implementer, §6.2 blocks unavailable 'trace' on mode='fast'
    const badImplRole = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `X4 Bad Impl Role ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: connA.id, unitRef: 'review-it', unitInputs: { rubric: 'ok' }, options: {} },
    });
    expect(badImplRole.status).toBe(422);
    expect(badImplRole.body.code).toBe('UNIT_ROLE_NOT_ALLOWED');

    const badAvail = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `X4 Bad Avail ${tag()}`,
      project: projectId,
      executionProfile: {
        serviceId: connA.id,
        unitRef: 'build-it',
        unitInputs: { target: 'app', trace: 'blocked' },
        options: { mode: 'fast' },
      },
    });
    expect(badAvail.status).toBe(422);
    expect(badAvail.body.code).toBe('UNIT_INPUT_NOT_AVAILABLE');

    // §6.4: secret-looking text input value accepted without refusal across MCP too!
    const boot = await mcpCall(alice.bearer, 'relayhall_brief_compile', { session: true });
    if (boot.isError) throw new Error(`MCP bootstrap failed: ${boot.text}`);
    const mcpCreated = await mcpCall(alice.bearer, 'relayhall_task_create', {
      idempotencyKey: `x4-mcp-${tag()}`,
      title: `X4 MCP Create ${tag()}`,
      project: projectId,
      executionProfile: {
        serviceId: connA.id,
        unitRef: 'build-it',
        unitInputs: { target: 'sk-live-secret-input-val', trace: 'ghp_secretValueInUnitInput123456' },
        options: { mode: 'deep' },
      },
      roleProfiles: {
        shepherd: { serviceId: connA.id, unitRef: 'review-it', unitInputs: { rubric: 'strict-audit' } },
      },
    });
    if (mcpCreated.isError) throw new Error(`mcpCreated failed: ${mcpCreated.text}`);
    expect(mcpCreated).toMatchObject({ isError: false });
    const mcpTaskId = String((await pool.query(`SELECT id::text AS id FROM tasks WHERE project_id = $1::uuid ORDER BY created_at DESC LIMIT 1`, [projectId])).rows[0].id);
    createdTaskIds.push(mcpTaskId);

    const readAfterMcp = await rest(alice.cookieHeader, 'GET', `/tasks/${mcpTaskId}`);
    expect(readAfterMcp.status).toBe(200);
    expect(readAfterMcp.body.task.executionProfile.unitInputs).toEqual({
      target: 'sk-live-secret-input-val',
      trace: 'ghp_secretValueInUnitInput123456',
    });
    expect(readAfterMcp.body.task.roleProfiles.implementer.unitInputs).toEqual({
      target: 'sk-live-secret-input-val',
      trace: 'ghp_secretValueInUnitInput123456',
    });
    expect(readAfterMcp.body.task.roleProfiles.shepherd.unitInputs).toEqual({
      rubric: 'strict-audit',
    });

    // CLI parity: create + read via cli/relayhall --unit-input & --role-profile unit-input.*
    const cliCreate = await runCli(alice.rawToken, [
      'create', `X4 CLI Task ${tag()}`,
      '--project', projectId,
      '--service', connA.id,
      '--unit', 'build-it',
      '--option', 'mode=deep',
      '--unit-input', 'target=cli-target',
      '--unit-input', 'trace=cli-trace',
      '--role-profile', `shepherd:service=${connA.id},unit=review-it,unit-input.rubric=cli-rubric`,
      '--no-subtasks',
    ]);
    if (cliCreate.code !== 0) throw new Error(`cliCreate failed (${cliCreate.code}): ${cliCreate.stderr}\n${cliCreate.stdout}`);
    expect(cliCreate).toMatchObject({ code: 0 });
    const cliMatch = /ID: ([0-9a-f-]{36})/.exec(cliCreate.stdout);
    expect(cliMatch).not.toBeNull();
    const cliTaskId = cliMatch![1];
    createdTaskIds.push(cliTaskId);
    const cliCreatedRead = await rest(alice.cookieHeader, 'GET', `/tasks/${cliTaskId}`);
    expect(cliCreatedRead.status).toBe(200);
    expect(cliCreatedRead.body.task.executionProfile.unitInputs).toEqual({ target: 'cli-target', trace: 'cli-trace' });
    expect(cliCreatedRead.body.task.roleProfiles.shepherd.unitInputs).toEqual({ rubric: 'cli-rubric' });

    // §4.4 (E1356) & §6.4: Connector change connA -> connB keeps `build-it` + `target`, clears `trace`, NEVER logs `ghp_secretValueInUnitInput123456`
    const switchConn = await rest(alice.cookieHeader, 'PATCH', `/tasks/${mcpTaskId}`, {
      executionProfile: { serviceId: connB.id },
    });
    expect(switchConn.status).toBe(200);
    expect(switchConn.body.task.executionProfile.unitRef).toBe('build-it');
    expect(switchConn.body.task.executionProfile.unitInputs).toEqual({ target: 'sk-live-secret-input-val' });
    const clearedKeys = (switchConn.body.cleared ?? []).filter((c: any) => c.field === 'unitInputs').map((c: any) => c.key);
    expect(clearedKeys).toContain('trace');

    const streamRows = (await pool.query(`SELECT content, metadata FROM task_stream_entries WHERE task_id = $1::uuid`, [mcpTaskId])).rows;
    const auditRows = (await pool.query(`SELECT metadata FROM audit_events WHERE resource_id = $1`, [mcpTaskId])).rows;
    const serializedEvidence = JSON.stringify({ streamRows, auditRows, cleared: switchConn.body.cleared });
    expect(serializedEvidence).not.toContain('ghp_secretValueInUnitInput123456');
    expect(serializedEvidence).not.toContain('sk-live-secret-input-val');
  });

  test('§6.3 (E1357/E1403 + Amendment 3 §2): direct for owner & unmarked owner Connector, approval-gated for marked Connector & Agent, never moves consented_at', async () => {
    const admin = await makeHuman('admin', 'x4-adm');
    const alice = await makeHuman('user', 'x4-alice2');
    const bob = await makeHuman('user', 'x4-bob2');

    // Turn both Shepherd delta & executionChoices switches ON using admin session + step-up
    const suSel = await stepUpService.mint(admin.id, 'service.selectability.enforce', 'connector-selectability-settings', 'password');
    expect((await rest(admin.cookieHeader, 'PUT', '/services/selectability/settings', {
      connectorSelectabilityEnforced: true,
      stepUpToken: suSel.token,
    })).status).toBe(200);
    const suExec = await stepUpService.mint(admin.id, 'service.execution_choices.enforce', 'execution-choices-settings', 'password');
    expect((await rest(admin.cookieHeader, 'PUT', '/services/execution-choices/settings', {
      executionChoicesEnforced: true,
      stepUpToken: suExec.token,
    })).status).toBe(200);

    const shepDesc = {
      options: [],
      units: [
        {
          unitRef: 'shepherd-unit',
          kind: 'workflow',
          title: 'Shepherd Unit',
          roles: ['shepherd'],
          inputs: [{ key: 'note', label: 'Note', type: 'string', required: true }],
        },
        {
          unitRef: 'shepherd-unit-2',
          kind: 'workflow',
          title: 'Shepherd Unit 2',
          roles: ['shepherd'],
          inputs: [{ key: 'note', label: 'Note', type: 'string', required: true }],
        },
      ],
    };
    const workerDesc = {
      options: [],
      units: [
        {
          unitRef: 'work-unit',
          kind: 'workflow',
          title: 'Work Unit',
          roles: ['implementer'],
          inputs: [{ key: 'step', label: 'Step', type: 'string', required: true }],
        },
        {
          unitRef: 'work-unit-2',
          kind: 'workflow',
          title: 'Work Unit 2',
          roles: ['implementer'],
          inputs: [{ key: 'step', label: 'Step', type: 'string', required: true }],
        },
      ],
    };

    const aliceShepPersonal = await makeConnectorWithDesc(alice.id, 'shep-pers', shepDesc, { automationMarked: false, selectability: 'personal' });
    const aliceUnmarkedConn = await makeConnectorWithDesc(alice.id, 'unmarked', workerDesc, { automationMarked: false, selectability: 'personal' });
    const aliceMarkedConn = await makeConnectorWithDesc(alice.id, 'marked', workerDesc, { automationMarked: true, selectability: 'personal' });
    const bobOnApproval = await makeConnectorWithDesc(bob.id, 'bob-appr', shepDesc, { automationMarked: false, selectability: 'on_approval' });
    const bobShared = await makeConnectorWithDesc(bob.id, 'bob-sh', { options: [], units: [...shepDesc.units, ...workerDesc.units] }, { automationMarked: false, selectability: 'shared' });

    const projRes = await rest(alice.cookieHeader, 'POST', '/projects', { name: `x4-p2-${tag()}` });
    const projectId = String(projRes.body.project.id);
    createdProjectIds.push(projectId);

    // Grant Alice read+invoke on bobOnApproval & bobShared
    await grantDirect(alice.id, 'service', bobOnApproval.id, ['read', 'invoke'], bob.id);
    await grantDirect(aliceUnmarkedConn.principalId, 'service', bobOnApproval.id, ['read', 'invoke'], bob.id);
    await grantDirect(alice.id, 'service', bobShared.id, ['read', 'invoke'], bob.id);
    await grantDirect(aliceMarkedConn.principalId, 'service', bobShared.id, ['read', 'invoke'], bob.id);

    // Task 1: Alice names aliceShepPersonal (personal) with initial unit + input; consent recorded at T0
    const taskRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `X4 Consent & E1403 ${tag()}`,
      project: projectId,
      shepherdPrincipalId: aliceShepPersonal.principalId,
      executionProfile: { serviceId: aliceUnmarkedConn.id, unitRef: 'work-unit', unitInputs: { step: 'init' }, options: {} },
      roleProfiles: {
        shepherd: { serviceId: aliceShepPersonal.id, unitRef: 'shepherd-unit', unitInputs: { note: 'v1' } },
      },
    });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.body.task.id);
    createdTaskIds.push(taskId);
    await grantDirect(aliceUnmarkedConn.principalId, 'task', taskId, ['read', 'write'], alice.id);
    await grantDirect(aliceUnmarkedConn.principalId, 'project', projectId, ['read', 'write'], alice.id);
    await grantDirect(aliceUnmarkedConn.principalId, 'service', aliceShepPersonal.id, ['read', 'invoke'], alice.id);
    await grantDirect(aliceMarkedConn.principalId, 'task', taskId, ['read', 'write'], alice.id);
    await grantDirect(aliceMarkedConn.principalId, 'project', projectId, ['read', 'write'], alice.id);
    await grantDirect(aliceMarkedConn.principalId, 'service', aliceShepPersonal.id, ['read', 'invoke'], alice.id);
    await grantDirect(aliceMarkedConn.principalId, 'service', aliceUnmarkedConn.id, ['read', 'invoke'], alice.id);

    await pool.query('BEGIN');
    await taskContentConsentService.recordFullConsentWithin(pool, {
      taskId,
      role: 'shepherd',
      serviceId: aliceShepPersonal.id,
      consentedByPrincipalId: alice.id,
      consentedAt: '2026-12-01T00:00:00.000Z',
    });
    await pool.query('COMMIT');
    const t0Row = (await pool.query(
      `SELECT consented_at FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'shepherd'`,
      [taskId],
    )).rows[0];
    const t0Iso = new Date(t0Row.consented_at).toISOString();

    // Wait 20ms and have Alice's UNMARKED Connector update shepherd unit & inputs (without re-sending serviceId!) -> 200 & consented_at stays untouched!
    await new Promise((r) => setTimeout(r, 20));
    const unmarkedEdit = await rest(aliceUnmarkedConn.bearer, 'PATCH', `/tasks/${taskId}`, {
      acknowledgeShepherd: true,
      roleProfiles: {
        shepherd: { unitRef: 'shepherd-unit-2', unitInputs: { note: 'by-unmarked-conn' } },
      },
    });
    expect(unmarkedEdit.status).toBe(200);
    expect(unmarkedEdit.body.task.roleProfiles.shepherd.unitRef).toBe('shepherd-unit-2');
    expect(unmarkedEdit.body.task.roleProfiles.shepherd.unitInputs).toEqual({ note: 'by-unmarked-conn' });
    const afterUnmarkedRow = (await pool.query(
      `SELECT consented_at FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'shepherd'`,
      [taskId],
    )).rows[0];
    expect(new Date(afterUnmarkedRow.consented_at).toISOString()).toBe(t0Iso);

    // Alice's MARKED Automation Connector changing unit/inputs on its OWN bound role (Alice's personal Connector) -> MUST ASK (202 pendingApproval)!
    const taskMarkedRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `X4 Marked Own Role ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: aliceMarkedConn.id, unitRef: 'work-unit', unitInputs: { step: 'init' }, options: {} },
    });
    expect(taskMarkedRes.status).toBe(201);
    const taskMarkedId = String(taskMarkedRes.body.task.id);
    createdTaskIds.push(taskMarkedId);
    await grantDirect(aliceMarkedConn.principalId, 'task', taskMarkedId, ['read', 'write'], alice.id);
    await grantDirect(aliceMarkedConn.principalId, 'service', aliceMarkedConn.id, ['read', 'invoke'], alice.id);
    await pool.query('BEGIN');
    await taskContentConsentService.recordFullConsentWithin(pool, {
      taskId: taskMarkedId,
      role: 'implementer',
      serviceId: aliceMarkedConn.id,
      consentedByPrincipalId: alice.id,
      consentedAt: '2026-12-01T00:00:00.000Z',
    });
    await pool.query('COMMIT');
    const t0MarkedIso = new Date((await pool.query(
      `SELECT consented_at FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'implementer'`,
      [taskMarkedId],
    )).rows[0].consented_at).toISOString();

    const markedProposal = await rest(aliceMarkedConn.bearer, 'PATCH', `/tasks/${taskMarkedId}`, {
      acknowledgeShepherd: true,
      executionProfile: { serviceId: aliceMarkedConn.id, unitRef: 'work-unit-2', unitInputs: { step: 'marked-needs-ok' }, options: {} },
    });
    expect(markedProposal.status).toBe(202);
    const markedApprId = String(markedProposal.body.pendingApproval.approvalId);
    const apprRow = (await pool.query(`SELECT change_spec FROM approvals WHERE id = $1::uuid`, [markedApprId])).rows[0];
    expect(apprRow.change_spec.requested.profile.unitRef).toBe('work-unit-2');
    expect(apprRow.change_spec.requested.profile.unitInputs).toEqual({ step: 'marked-needs-ok' });

    // Owner Alice approves the same-Connector unit/inputs proposal (without even re-consenting Task text!) -> applies & consented_at stays t0MarkedIso!
    const suApprove = await stepUpService.mint(alice.id, 'approval.decide', markedApprId, 'password');
    const decideOk = await rest(alice.cookieHeader, 'POST', `/approvals/${markedApprId}/approve`, {
      stepUpToken: suApprove.token,
    });
    expect(decideOk.status).toBe(200);
    const afterApproveRead = await rest(alice.cookieHeader, 'GET', `/tasks/${taskMarkedId}`);
    expect(afterApproveRead.body.task.executionProfile.unitRef).toBe('work-unit-2');
    expect(afterApproveRead.body.task.executionProfile.unitInputs).toEqual({ step: 'marked-needs-ok' });
    const afterApproveConsent = (await pool.query(
      `SELECT consented_at FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid AND role = 'implementer'`,
      [taskMarkedId],
    )).rows[0];
    expect(new Date(afterApproveConsent.consented_at).toISOString()).toBe(t0MarkedIso);

    // Minted Agent on Alice's personal Connector changing worker unit/inputs -> MUST ASK (202 pendingApproval); on bobShared -> 403 AGENT_UNIT_INPUT_REQUEST_REQUIRED
    const wRes = await warrantService.create({
      name: `x4-w-${tag()}`,
      holderPrincipalId: aliceUnmarkedConn.principalId,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      anchors: [{ anchorType: 'project', anchorId: projectId }],
      ceilingRules: [
        { resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] },
        { resourceType: 'project', selectorForm: 'exact', selectorIds: [projectId], verbs: ['read', 'write'] },
        { resourceType: 'service', selectorForm: 'exact', selectorIds: [aliceUnmarkedConn.id], verbs: ['read', 'invoke'] },
        { resourceType: 'service', selectorForm: 'exact', selectorIds: [bobShared.id], verbs: ['read', 'invoke'] },
      ],
      ceilingScopes: ['tasks:read', 'tasks:write', 'services:read', 'services:invoke'],
    }, {
      principalId: alice.id,
      isRoot: false,
      sessionScopes: ['tasks:read', 'tasks:write', 'services:read', 'services:invoke', 'projects:read', 'projects:write'],
      stepUp: { tokenId: 't', method: 'password' },
    }, { principalId: alice.id, handle: alice.handle, authMethod: 'session' });
    const mintRes = await rest(aliceUnmarkedConn.bearer, 'POST', `/delegation/agent-mints`, {
      targetTaskId: taskId,
      warrantId: wRes.id,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write', 'services:read', 'services:invoke'],
      requestedRules: [
        { resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] },
        { resourceType: 'service', selectorForm: 'exact', selectorIds: [aliceUnmarkedConn.id], verbs: ['read', 'invoke'] },
      ],
    });
    expect(mintRes.status).toBe(201);
    const agentBearer = { Authorization: `Bearer ${mintRes.body.pack.secretOnce}` };

    const agentPersonal = await rest(agentBearer, 'PATCH', `/tasks/${taskId}`, {
      acknowledgeShepherd: true,
      executionProfile: { serviceId: aliceUnmarkedConn.id, unitRef: 'work-unit', unitInputs: { step: 'by-agent' }, options: {} },
    });
    expect(agentPersonal.status).toBe(202);
    expect(agentPersonal.body.pendingApproval.role).toBe('implementer');

    // Marked Automation Connector changing unit/inputs on a shared Connector (own bound implementer role) -> 403 AGENT_UNIT_INPUT_REQUEST_REQUIRED
    await pool.query(`UPDATE connector_tool_settings SET audience_mode = 'everyone' WHERE service_id = $1::uuid`, [bobShared.id]);
    const taskShRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: `X4 Shared Task ${tag()}`,
      project: projectId,
      executionProfile: { serviceId: bobShared.id, unitRef: 'work-unit', unitInputs: { step: 'init' }, options: {} },
    });
    expect(taskShRes.status).toBe(201);
    const taskShId = String(taskShRes.body.task.id);
    createdTaskIds.push(taskShId);
    await grantDirect(aliceMarkedConn.principalId, 'task', taskShId, ['read', 'write'], alice.id);
    await pool.query(`UPDATE tasks SET owner_principal_id = $2::uuid WHERE id = $1::uuid`, [taskShId, aliceMarkedConn.principalId]);
    const markedShared = await rest(aliceMarkedConn.bearer, 'PATCH', `/tasks/${taskShId}`, {
      acknowledgeShepherd: true,
      executionProfile: { serviceId: bobShared.id, unitRef: 'work-unit-2', unitInputs: { step: 'blocked-agent' }, options: {} },
    });
    expect(markedShared.status).toBe(403);
    expect(markedShared.body.code).toBe('AGENT_UNIT_INPUT_REQUEST_REQUIRED');
  });
});
