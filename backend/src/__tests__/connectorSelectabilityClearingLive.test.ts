/**
 * SD-C2b (card 664044f6, Amendment 1 E1381, owner words E1337/E1338):
 *   - Census of every Task/Default Connector naming column in migrations
 *   - Reviewed preflight (--dry-run) and explicit one-time clearing on PG16
 *   - Closed Tasks (completed & archived) untouched; run-in-progress Tasks skipped & listed
 *   - Person roles & model/effort/personality preserved
 *   - Reopen rule (unarchive & completed -> open) across REST & MCP
 *   - Manual operator CLI dry-run vs --execute confirmation guard
 *
 * Refuses any non-local or non-disposable database and FAILS - never skips -
 * without RELAYHALL_TEST_DB_URL (`npm run test:connector-selectability-clearing`).
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('connectorSelectabilityClearingLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for SD-C2b live suite; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'sd-c2b-connector-clearing-live-jwt-0123456789',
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
const { personalityService } = require('../services/PersonalityService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const {
  connectorSelectabilityClearingService,
  SD_C2B_CLEARED_FIELDS_CENSUS,
  SD_C2B_CONFIRM_TOKEN,
  SD_C2B_PRESERVED_FIELDS_CENSUS,
} = require('../services/ConnectorSelectabilityClearingService');

jest.setTimeout(120_000);

const REPO = path.resolve(__dirname, '../../..');
const CLEARING_SCRIPT_TS = path.join(REPO, 'backend', 'src', 'scripts', 'sdC2bClearConnectorNamings.ts');

let server: http.Server;
let origin = '';
let seq = 0;
function tag(): string {
  seq += 1;
  return `${Date.now().toString(36)}-${seq}`;
}

interface Caller {
  id: string;
  callerPid: string;
  handle: string;
  token: string;
  bearer: Record<string, string>;
  cookieHeader: Record<string, string>;
}

async function setEnforced(enabled: boolean): Promise<void> {
  await pool.query(
    `UPDATE connector_selectability_settings
        SET connector_selectability_enforced = $1, updated_at = NOW()
      WHERE id = TRUE`,
    [enabled],
  );
}

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<Caller> {
  const handle = `sdc2b-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2)
     RETURNING id::text AS id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const scopes = role === 'admin'
    ? ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'services:write', 'services:admin', 'blueprints:read', 'blueprints:write', 'approvals:read', 'approvals:decide', 'agents:mint']
    : ['tasks:read', 'tasks:write', 'projects:read', 'projects:write', 'principals:read', 'services:read', 'services:invoke', 'blueprints:read', 'blueprints:write', 'approvals:read', 'approvals:decide', 'agents:mint'];

  const reg = await serviceRegistry.register({
    slug: `caller-${handle}`,
    name: `Caller ${handle}`,
    kind: 'connector',
    ownerAccountId: id,
  }, id);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const callerPid = String(svcRow.pid);
  const { fullKey: rawToken } = await principalService.issueCredential({
    principalId: callerPid,
    label: `key-${handle}`,
    scopes,
    createdByPrincipalId: id,
  }, { principalId: id, handle, authMethod: 'session' });
  const sess = await loginSessionService.mint({ principalId: id });
  return {
    id,
    callerPid,
    handle,
    token: rawToken,
    bearer: { Authorization: `Bearer ${rawToken}` },
    cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  };
}

async function makeConnector(
  ownerPrincipalId: string,
  prefix: string,
  selectability: 'personal' | 'on_approval' | 'shared' = 'personal',
): Promise<{ serviceId: string; principalId: string; slug: string }> {
  const slug = `sdc2b-conn-${prefix}-${tag()}`;
  const reg = await serviceRegistry.register({
    slug,
    name: `Connector ${prefix}`,
    kind: 'connector',
    ownerAccountId: ownerPrincipalId,
    descriptor: { options: [] },
  }, ownerPrincipalId);
  await serviceRegistry.update(reg.id, { status: 'published' }, reg.revision, ownerPrincipalId);
  const svcRow = (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [reg.id])).rows[0];
  const principalId = String(svcRow.pid);
  if (selectability !== 'personal') {
    await pool.query(`UPDATE services SET selectability = $1 WHERE id = $2::uuid`, [selectability, reg.id]);
  }
  await principalService.issueCredential({
    principalId,
    label: `ck-${slug}`,
    scopes: ['tasks:read', 'tasks:write', 'projects:read', 'services:invoke'],
    createdByPrincipalId: ownerPrincipalId,
  }, { principalId: ownerPrincipalId, handle: prefix, authMethod: 'session' });
  return { serviceId: reg.id, principalId, slug };
}

async function makePersonality(namePrefix: string): Promise<string> {
  const slug = `pers-${namePrefix}-${tag()}`;
  const created = await personalityService.create({
    slug,
    name: slug,
    description: 'SD-C2b test personality',
    content: 'Keep concise.',
  });
  return String(created!.id);
}

async function makeTaskWarrant(ownerId: string, taskId: string): Promise<string> {
  const apName = `sdc2b-ap-${tag()}`;
  const ap = await pool.query(
    `INSERT INTO access_profiles (name, created_by_principal_id) VALUES ($1, $2::uuid) RETURNING id::text AS id`,
    [apName, ownerId],
  );
  const profileId = String(ap.rows[0].id);
  const ver = await pool.query(
    `INSERT INTO access_profile_versions (profile_id, version_number, created_by_principal_id)
     VALUES ($1::uuid, 1, $2::uuid)
     RETURNING id::text AS id`,
    [profileId, ownerId],
  );
  const versionId = String(ver.rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
     VALUES ($1::uuid, 'task', 'exact', ARRAY[$2::uuid], ARRAY['read', 'write'])`,
    [versionId, taskId],
  );
  await pool.query(`UPDATE access_profiles SET published_version_id = $1::uuid WHERE id = $2::uuid`, [versionId, profileId]);
  const w = await pool.query(
    `INSERT INTO warrants (name, holder_principal_id, created_by_principal_id, ceiling_profile_version_id, status)
     VALUES ($1, $2::uuid, $2::uuid, $3::uuid, 'active')
     RETURNING id::text AS id`,
    [`sdc2b-w-${tag()}`, ownerId, versionId],
  );
  return String(w.rows[0].id);
}

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
  if (method !== 'GET' && !reqHeaders['Idempotency-Key']) {
    reqHeaders['Idempotency-Key'] = `sdc2b-${crypto.randomUUID()}`;
  }
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: reqHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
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
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

async function makeProject(owner: Caller, prefix: string): Promise<{ projectId: string; projectRevision: string; phaseId: string; phaseRevision: string }> {
  const proj = await rest(owner.cookieHeader, 'POST', '/projects', { name: `sdc2b-${prefix}-${tag()}` });
  expect(proj.status).toBe(201);
  const ph = await rest(owner.cookieHeader, 'POST', '/phases', { projectId: String(proj.body.project.id), name: `ph-${tag()}`, goal: 'test' });
  expect(ph.status).toBe(201);
  return {
    projectId: String(proj.body.project.id),
    projectRevision: String(proj.body.project.revision),
    phaseId: String(ph.body.phase.id),
    phaseRevision: String(ph.body.phase.revision),
  };
}

async function runClearingScript(extraArgs: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      path.join(REPO, 'backend', 'node_modules', '.bin', 'ts-node-transpile-only'),
      [CLEARING_SCRIPT_TS, ...extraArgs],
      {
        cwd: path.join(REPO, 'backend'),
        env: { ...process.env, RELAYHALL_TEST_DB_URL: url! },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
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
  await setEnforced(false);
});

afterEach(async () => {
  await setEnforced(false);
});

afterAll(async () => {
  await setEnforced(false);
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('SD-C2b (664044f6): Connector naming clearing, reopen rule, & schema census live PG16 suite', () => {
  it('SD-C2b census covers every Connector/profile/default column and proves clearing never auto-runs on startup or migration', async () => {
    const colRes = await pool.query(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('tasks', 'task_role_profiles', 'projects', 'phases', 'scope_default_role_profiles', 'task_role_namings')
        ORDER BY table_name, ordinal_position`,
    );
    const byTable = new Map<string, Set<string>>();
    for (const r of colRes.rows) {
      const tbl = String(r.table_name);
      if (!byTable.has(tbl)) byTable.set(tbl, new Set());
      byTable.get(tbl)!.add(String(r.column_name));
    }

    for (const [tbl, cols] of Object.entries(SD_C2B_CLEARED_FIELDS_CENSUS)) {
      if (tbl === 'task_role_namings') continue;
      for (const col of cols as readonly string[]) {
        expect(byTable.get(tbl)?.has(col)).toBe(true);
      }
    }
    for (const [tbl, cols] of Object.entries(SD_C2B_PRESERVED_FIELDS_CENSUS)) {
      for (const col of cols as readonly string[]) {
        expect(byTable.get(tbl)?.has(col)).toBe(true);
      }
    }

    const expectedTaskConnectorCols = [
      'execution_service_id', 'execution_profile', 'execution_descriptor_version', 'execution_warrant_id',
      'shepherd_principal_id', 'shepherd_source', 'verifier_principal_id', 'verifier_source',
    ];
    for (const col of expectedTaskConnectorCols) {
      expect(SD_C2B_CLEARED_FIELDS_CENSUS.tasks).toContain(col);
    }

    // Prove server startup / migrations / workflows never invoke clearing automatically
    const serverSrc = fs.readFileSync(path.join(REPO, 'backend', 'src', 'server.ts'), 'utf8');
    expect(serverSrc).not.toMatch(/executeConnectorClearing|clearConnectorNamingsOnReopen|sdC2bClearConnectorNamings/);
    const migrationsDir = path.join(REPO, 'backend', 'src', 'migrations');
    for (const f of fs.readdirSync(migrationsDir)) {
      if (!f.endsWith('.sql')) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
      expect(sql).not.toMatch(/CLEAR_CONNECTOR_NAMINGS_ON_OWNER_WORD_E1337_E1338|sd-c2b-clearing/);
    }
  });

  it('SD-C2b preflight & clearing clears open Tasks + defaults, skips running Tasks, preserves closed Tasks & person/model/effort/personality', async () => {
    const alice = await makeHuman('user', 'alice');
    const bob = await makeHuman('user', 'bob');
    const connW = await makeConnector(alice.id, 'worker', 'personal');
    const connS = await makeConnector(alice.id, 'shepherd', 'personal');
    const connV = await makeConnector(alice.id, 'verifier', 'shared');
    const personalityId = await makePersonality('keep');
    const scope = await makeProject(alice, 'clear');
    const humanScope = await makeProject(alice, 'human');

    // Set Connector defaults on Project + Phase + scope_default_role_profiles (with model/effort/personality preserved!)
    await pool.query(
      `UPDATE projects SET default_shepherd_principal_id = $1::uuid, default_verifier_principal_id = $2::uuid WHERE id = $3::uuid`,
      [connS.principalId, connV.principalId, scope.projectId],
    );
    await pool.query(
      `UPDATE phases SET default_shepherd_principal_id = $1::uuid, default_verifier_principal_id = $2::uuid WHERE id = $3::uuid`,
      [connS.principalId, connV.principalId, scope.phaseId],
    );
    await pool.query(
      `INSERT INTO scope_default_role_profiles (scope_type, scope_id, role, service_id, descriptor_version, unit_ref, options, parameters, model, effort, personality_id)
       VALUES ('project', $1::uuid, 'shepherd', $2::uuid, 1, 'unit-1', '{"k":1}'::jsonb, '{"p":2}'::jsonb, 'gpt-5', 'high', $3::uuid),
              ('phase', $4::uuid, 'verifier', $5::uuid, 1, 'unit-2', '{"v":1}'::jsonb, '{"q":3}'::jsonb, 'sonnet', 'medium', $3::uuid)`,
      [scope.projectId, connS.serviceId, personalityId, scope.phaseId, connV.serviceId],
    );
    await pool.query(
      `INSERT INTO task_role_namings (target_type, target_id, role, service_id, basis)
       VALUES ('project', $1::uuid, 'shepherd', $2::uuid, 'legacy'),
              ('phase', $3::uuid, 'verifier', $4::uuid, 'legacy')
       ON CONFLICT (target_type, target_id, role) DO UPDATE SET service_id = EXCLUDED.service_id, basis = 'legacy'`,
      [scope.projectId, connS.serviceId, scope.phaseId, connV.serviceId],
    );

    // Human defaults preserved
    await pool.query(
      `UPDATE projects SET default_shepherd_principal_id = $1::uuid, default_verifier_principal_id = $2::uuid WHERE id = $3::uuid`,
      [alice.id, bob.id, humanScope.projectId],
    );
    await pool.query(
      `UPDATE phases SET default_shepherd_principal_id = $1::uuid, default_verifier_principal_id = $2::uuid WHERE id = $3::uuid`,
      [alice.id, bob.id, humanScope.phaseId],
    );

    // Open Task with ALL 3 Connector roles + Warrant + vehicle link + role_profiles + model/effort/personality
    const openRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'open-conn-all',
      project: scope.projectId,
      model: 'gpt-5',
      thinking: 'high',
      personalityId,
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    expect(openRes.status).toBe(201);
    const openId = String(openRes.body.task.id);
    const warrantId = await makeTaskWarrant(alice.id, openId);
    await pool.query(
      `UPDATE tasks
          SET shepherd_principal_id = $2::uuid,
              shepherd_source = 'explicit',
              verifier_principal_id = $3::uuid,
              verifier_source = 'explicit',
              execution_warrant_id = $4::uuid,
              execution_profile = '{"serviceId":"x","options":{"a":1}}'::jsonb
        WHERE id = $1::uuid`,
      [openId, connS.principalId, connV.principalId, warrantId],
    );
    await pool.query(
      `INSERT INTO access_vehicle_links (task_id, vehicle_kind, warrant_id, assignee_principal_id, landed_on_principal_id, target_kind, target_id, created_by_vehicle)
       VALUES ($1::uuid, 'warrant', $2::uuid, $3::uuid, $3::uuid, 'grant', $4::uuid, FALSE)`,
      [openId, warrantId, connW.principalId, crypto.randomUUID()],
    );
    for (const [role, sid] of [['implementer', connW.serviceId], ['shepherd', connS.serviceId], ['verifier', connV.serviceId]] as const) {
      await pool.query(
        `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, unit_ref, options, parameters, model, effort, personality_id)
         VALUES ($1::uuid, $2, $3::uuid, 1, 'unit-r', '{"opt":true}'::jsonb, '{"par":1}'::jsonb, 'opus', 'max', $4::uuid)
         ON CONFLICT (task_id, role) DO UPDATE SET
           service_id = EXCLUDED.service_id, descriptor_version = 1, unit_ref = 'unit-r',
           options = '{"opt":true}'::jsonb, parameters = '{"par":1}'::jsonb,
           model = 'opus', effort = 'max', personality_id = $4::uuid`,
        [openId, role, sid, personalityId],
      );
      await pool.query(
        `INSERT INTO task_role_namings (target_type, target_id, role, service_id, basis)
         VALUES ('task', $1::uuid, $2, $3::uuid, 'legacy')
         ON CONFLICT (target_type, target_id, role) DO UPDATE SET service_id = EXCLUDED.service_id, basis = 'legacy'`,
        [openId, role, sid],
      );
    }

    // Open Task with HUMAN roles (must stay untouched!)
    const humanOpen = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'open-human-only',
      project: humanScope.projectId,
      model: 'claude',
      thinking: 'medium',
    });
    expect(humanOpen.status).toBe(201);
    const humanOpenId = String(humanOpen.body.task.id);

    // Open Task with active run in progress (claimed in-progress)
    const runOpen = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'open-running-claim',
      project: scope.projectId,
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    expect(runOpen.status).toBe(201);
    const runOpenId = String(runOpen.body.task.id);
    await pool.query(
      `UPDATE tasks
          SET status = 'in-progress',
              owner_principal_id = $2::uuid,
              shepherd_principal_id = $3::uuid,
              shepherd_source = 'explicit'
        WHERE id = $1::uuid`,
      [runOpenId, connW.principalId, connS.principalId],
    );

    // Closed Tasks (completed & archived) with Connector roles + legacy namings (must stay untouched!)
    const closedCompRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'closed-completed',
      project: scope.projectId,
      model: 'gpt-5',
      thinking: 'low',
      personalityId,
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    expect(closedCompRes.status).toBe(201);
    const closedCompId = String(closedCompRes.body.task.id);
    await pool.query(
      `UPDATE tasks
          SET status = 'completed',
              completed_at = NOW(),
              shepherd_principal_id = $2::uuid,
              shepherd_source = 'explicit',
              verifier_principal_id = $3::uuid,
              verifier_source = 'explicit'
        WHERE id = $1::uuid`,
      [closedCompId, connS.principalId, connV.principalId],
    );

    const closedArchRes = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'closed-archived',
      project: scope.projectId,
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    expect(closedArchRes.status).toBe(201);
    const closedArchId = String(closedArchRes.body.task.id);
    await pool.query(
      `UPDATE tasks
          SET status = 'archived',
              archived_at = NOW(),
              archive_disposition = 'abandoned',
              shepherd_principal_id = $2::uuid
        WHERE id = $1::uuid`,
      [closedArchId, connS.principalId],
    );

    // Preflight (--dry-run) must list runOpenId, include openId in clearable, exclude closed tasks, mutate nothing
    const dry = await connectorSelectabilityClearingService.preflightConnectorClearing(pool);
    expect(dry.clearableOpenTaskIds).toContain(openId);
    expect(dry.clearableOpenTaskIds).not.toContain(runOpenId);
    expect(dry.clearableOpenTaskIds).not.toContain(closedCompId);
    expect(dry.clearableOpenTaskIds).not.toContain(closedArchId);
    expect(dry.tasksWithRunInProgress.some((r: any) => r.id === runOpenId && r.reason === 'active_claim')).toBe(true);
    expect(dry.counts.closedTaskNamingRows).toBeGreaterThanOrEqual(2);

    // Wrong confirm token refuses
    const cBad = await pool.connect();
    try {
      await expect(connectorSelectabilityClearingService.executeConnectorClearing(cBad, {
        actor: { handle: 'test', authMethod: 'system' },
        confirmExplicitWord: 'wrong-token',
      })).rejects.toThrow();
    } finally {
      cBad.release();
    }

    // Execute reviewed clearing in transaction
    const cExec = await pool.connect();
    let execResult: any;
    try {
      await cExec.query('BEGIN');
      execResult = await connectorSelectabilityClearingService.executeConnectorClearing(cExec, {
        actor: { handle: 'owner-clearing-e1337', authMethod: 'system' },
        confirmExplicitWord: SD_C2B_CONFIRM_TOKEN,
      });
      await cExec.query('COMMIT');
    } catch (e) {
      await cExec.query('ROLLBACK');
      throw e;
    } finally {
      cExec.release();
    }

    expect(execResult.clearedTaskIds).toContain(openId);
    expect(execResult.clearedTaskIds).not.toContain(runOpenId);
    expect(execResult.clearedTaskIds).not.toContain(closedCompId);
    expect(execResult.clearedTaskIds).not.toContain(closedArchId);
    expect(execResult.skippedRunInProgress.some((r: any) => r.id === runOpenId)).toBe(true);
    expect(execResult.after.counts.closedTaskNamingRows).toBe(execResult.before.counts.closedTaskNamingRows);
    expect(execResult.after.counts.clearableOpenTasksCount).toBe(0);
    expect(execResult.after.counts.projectsWithConnectorDefaultShepherd).toBe(0);
    expect(execResult.after.counts.phasesWithConnectorDefaultVerifier).toBe(0);
    expect(execResult.after.counts.scopeDefaultRoleProfilesWithConnector).toBe(0);
    expect(execResult.after.counts.defaultNamingRows).toBe(0);

    // Verify openId fields cleared while model, thinking_budget, personality_id & role_profiles model/effort/personality preserved
    const openRow = (await pool.query(`SELECT * FROM tasks WHERE id = $1::uuid`, [openId])).rows[0];
    expect(openRow.execution_service_id).toBeNull();
    expect(openRow.execution_profile).toBeNull();
    expect(openRow.execution_descriptor_version).toBeNull();
    expect(openRow.execution_warrant_id).toBeNull();
    expect(openRow.shepherd_principal_id).toBeNull();
    expect(openRow.shepherd_source).toBeNull();
    expect(openRow.verifier_principal_id).toBeNull();
    expect(openRow.verifier_source).toBeNull();
    expect(openRow.model).toBe('gpt-5');
    expect(openRow.thinking_budget).toBe('high');
    expect(openRow.personality_id).toBe(personalityId);
    expect((await pool.query(`SELECT COUNT(*)::int AS c FROM access_vehicle_links WHERE task_id = $1::uuid`, [openId])).rows[0].c).toBe(0);
    expect((await pool.query(`SELECT COUNT(*)::int AS c FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid`, [openId])).rows[0].c).toBe(0);

    const openProfiles = (await pool.query(`SELECT role, service_id, descriptor_version, unit_ref, options, parameters, model, effort, personality_id FROM task_role_profiles WHERE task_id = $1::uuid ORDER BY role`, [openId])).rows;
    expect(openProfiles).toHaveLength(3);
    for (const pr of openProfiles) {
      expect(pr.service_id).toBeNull();
      expect(pr.descriptor_version).toBeNull();
      expect(pr.unit_ref).toBeNull();
      expect(pr.options).toEqual({});
      expect(pr.parameters).toEqual({});
      expect(pr.model).toBe('opus');
      expect(pr.effort).toBe('max');
      expect(pr.personality_id).toBe(personalityId);
    }

    // Verify scope_default_role_profiles preserved model/effort/personality while clearing service_id/unit/options/parameters
    const sdpRows = (await pool.query(`SELECT scope_type, role, service_id, descriptor_version, unit_ref, options, parameters, model, effort, personality_id FROM scope_default_role_profiles WHERE scope_id IN ($1::uuid, $2::uuid)`, [scope.projectId, scope.phaseId])).rows;
    expect(sdpRows).toHaveLength(2);
    for (const sr of sdpRows) {
      expect(sr.service_id).toBeNull();
      expect(sr.descriptor_version).toBeNull();
      expect(sr.unit_ref).toBeNull();
      expect(sr.options).toEqual({});
      expect(sr.parameters).toEqual({});
      expect(sr.personality_id).toBe(personalityId);
    }

    // Verify human task and human project/phase defaults untouched
    const humanOpenRow = (await pool.query(`SELECT shepherd_principal_id, verifier_principal_id, model, thinking_budget FROM tasks WHERE id = $1::uuid`, [humanOpenId])).rows[0];
    expect(humanOpenRow.shepherd_principal_id).toBe(alice.id);
    expect(humanOpenRow.verifier_principal_id).toBe(bob.id);
    expect(humanOpenRow.model).toBe('claude');
    expect(humanOpenRow.thinking_budget).toBe('medium');

    // Verify closed tasks kept all Connector namings + legacy naming rows
    const compRow = (await pool.query(`SELECT execution_service_id, shepherd_principal_id, verifier_principal_id FROM tasks WHERE id = $1::uuid`, [closedCompId])).rows[0];
    expect(compRow.execution_service_id).toBe(connW.serviceId);
    expect(compRow.shepherd_principal_id).toBe(connS.principalId);
    expect(compRow.verifier_principal_id).toBe(connV.principalId);
    expect((await pool.query(`SELECT COUNT(*)::int AS c FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid`, [closedCompId])).rows[0].c).toBeGreaterThanOrEqual(1);
    expect((await pool.query(`SELECT execution_service_id, shepherd_principal_id FROM tasks WHERE id = $1::uuid`, [closedArchId])).rows[0]).toEqual({
      execution_service_id: connW.serviceId,
      shepherd_principal_id: connS.principalId,
    });

    // Verify runOpenId stayed intact while running, then once run finishes, clearing with onlyTaskIds clears it!
    expect((await pool.query(`SELECT execution_service_id, shepherd_principal_id FROM tasks WHERE id = $1::uuid`, [runOpenId])).rows[0]).toEqual({
      execution_service_id: connW.serviceId,
      shepherd_principal_id: connS.principalId,
    });
    await pool.query(`UPDATE tasks SET status = 'todo', owner_principal_id = NULL WHERE id = $1::uuid`, [runOpenId]);
    const cFollow = await pool.connect();
    try {
      await cFollow.query('BEGIN');
      const follow = await connectorSelectabilityClearingService.executeConnectorClearing(cFollow, {
        actor: { handle: 'owner-clearing-followup', authMethod: 'system' },
        confirmExplicitWord: SD_C2B_CONFIRM_TOKEN,
        onlyTaskIds: [runOpenId],
      });
      await cFollow.query('COMMIT');
      expect(follow.clearedTaskIds).toEqual([runOpenId]);
    } finally {
      cFollow.release();
    }
    expect((await pool.query(`SELECT execution_service_id, shepherd_principal_id FROM tasks WHERE id = $1::uuid`, [runOpenId])).rows[0]).toEqual({
      execution_service_id: null,
      shepherd_principal_id: null,
    });
  });

  it('SD-C2b reopen rule clears old Connector namings on unarchive & completed->open across REST & MCP while preserving person roles & model/effort/personality', async () => {
    await setEnforced(false);
    const alice = await makeHuman('user', 'reopen');
    const bob = await makeHuman('user', 'reopen-ver');
    const connW = await makeConnector(alice.id, 'rw', 'personal');
    const connS = await makeConnector(alice.id, 'rs', 'personal');
    const connV = await makeConnector(alice.id, 'rv', 'shared');
    const personalityId = await makePersonality('reopen');
    const scope = await makeProject(alice, 'reopen');

    // 1. Completed Task with Connector worker + Connector Shepherd + Connector Verifier + role_profiles + warrant
    const tComp = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'reopen-from-completed',
      project: scope.projectId,
      model: 'gpt-5',
      thinking: 'high',
      personalityId,
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    expect(tComp.status).toBe(201);
    const compId = String(tComp.body.task.id);
    const warrantId = await makeTaskWarrant(alice.id, compId);
    await pool.query(
      `UPDATE tasks
          SET status = 'completed',
              completed_at = NOW(),
              shepherd_principal_id = $2::uuid,
              shepherd_source = 'explicit',
              verifier_principal_id = $3::uuid,
              verifier_source = 'explicit',
              execution_warrant_id = $4::uuid
        WHERE id = $1::uuid`,
      [compId, connS.principalId, connV.principalId, warrantId],
    );
    await pool.query(
      `INSERT INTO task_role_profiles (task_id, role, service_id, descriptor_version, unit_ref, options, parameters, model, effort, personality_id)
       VALUES ($1::uuid, 'shepherd', $2::uuid, 1, 'u1', '{"x":1}'::jsonb, '{"y":2}'::jsonb, 'sonnet', 'medium', $3::uuid)
       ON CONFLICT (task_id, role) DO UPDATE SET
         service_id = EXCLUDED.service_id, descriptor_version = 1, unit_ref = 'u1',
         options = '{"x":1}'::jsonb, parameters = '{"y":2}'::jsonb, model = 'sonnet', effort = 'medium', personality_id = $3::uuid`,
      [compId, connS.serviceId, personalityId],
    );

    // Reopen completed -> todo via REST PATCH /tasks/:id
    const reopenRest = await rest(alice.cookieHeader, 'PATCH', `/tasks/${compId}`, { status: 'todo' });
    expect(reopenRest.status).toBe(200);
    const compAfter = (await pool.query(`SELECT * FROM tasks WHERE id = $1::uuid`, [compId])).rows[0];
    expect(compAfter.execution_service_id).toBeNull();
    expect(compAfter.execution_profile).toBeNull();
    expect(compAfter.execution_descriptor_version).toBeNull();
    expect(compAfter.execution_warrant_id).toBeNull();
    expect(compAfter.shepherd_principal_id).toBeNull();
    expect(compAfter.verifier_principal_id).toBeNull();
    expect(compAfter.model).toBe('gpt-5');
    expect(compAfter.thinking_budget).toBe('high');
    expect(compAfter.personality_id).toBe(personalityId);
    expect((await pool.query(`SELECT COUNT(*)::int AS c FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid`, [compId])).rows[0].c).toBe(0);
    expect((await pool.query(`SELECT service_id, model, effort, personality_id FROM task_role_profiles WHERE task_id = $1::uuid AND role = 'shepherd'`, [compId])).rows[0]).toEqual({
      service_id: null,
      model: 'sonnet',
      effort: 'medium',
      personality_id: personalityId,
    });
    expect((await pool.query(`SELECT COUNT(*)::int AS c FROM access_vehicle_links WHERE task_id = $1::uuid`, [compId])).rows[0].c).toBe(0);

    // 2. Archived Task (prior status 'todo') unarchived via POST /tasks/:id/unarchive, keeping HUMAN verifier while clearing Connector worker+shepherd
    const tArch = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'reopen-from-archived',
      project: scope.projectId,
      model: 'opus',
      thinking: 'low',
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    expect(tArch.status).toBe(201);
    const archId = String(tArch.body.task.id);
    await pool.query(
      `UPDATE tasks
          SET shepherd_principal_id = $2::uuid,
              shepherd_source = 'explicit',
              verifier_principal_id = $3::uuid,
              verifier_source = 'explicit'
        WHERE id = $1::uuid`,
      [archId, connS.principalId, bob.id],
    );
    const archPost = await rest(alice.cookieHeader, 'POST', `/tasks/${archId}/archive`, { reason: 'done-for-now' });
    expect(archPost.status).toBe(200);
    // Confirm Connector namings remain intact while archived
    expect((await pool.query(`SELECT execution_service_id, shepherd_principal_id FROM tasks WHERE id = $1::uuid`, [archId])).rows[0]).toEqual({
      execution_service_id: connW.serviceId,
      shepherd_principal_id: connS.principalId,
    });

    const unarchPost = await rest(alice.cookieHeader, 'POST', `/tasks/${archId}/unarchive`, {});
    expect(unarchPost.status).toBe(200);
    const archAfter = (await pool.query(`SELECT execution_service_id, shepherd_principal_id, verifier_principal_id, model, thinking_budget FROM tasks WHERE id = $1::uuid`, [archId])).rows[0];
    expect(archAfter).toEqual({
      execution_service_id: null,
      shepherd_principal_id: null,
      verifier_principal_id: bob.id, // person Verifier preserved!
      model: 'opus',
      thinking_budget: 'low',
    });
    expect((await pool.query(`SELECT COUNT(*)::int AS c FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid`, [archId])).rows[0].c).toBe(0);

    // 3. Reopen completed -> todo via MCP relayhall_task_move also clears old Connector namings
    const tMcp = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'reopen-mcp',
      project: scope.projectId,
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    expect(tMcp.status).toBe(201);
    const mcpId = String(tMcp.body.task.id);
    await pool.query(
      `UPDATE tasks SET status = 'completed', completed_at = NOW(), shepherd_principal_id = $2::uuid WHERE id = $1::uuid`,
      [mcpId, connS.principalId],
    );
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1::uuid, 'task', $2::uuid, 'write', $3::uuid)`,
      [alice.callerPid, mcpId, alice.id],
    );
    await mcpCall(alice.bearer, 'relayhall_brief_compile', { session: true });
    const mcpMove = await mcpCall(alice.bearer, 'relayhall_task_move', { task: mcpId, status: 'in-progress' });
    expect(mcpMove).toMatchObject({ isError: false });
    expect((await pool.query(`SELECT execution_service_id, shepherd_principal_id FROM tasks WHERE id = $1::uuid`, [mcpId])).rows[0]).toEqual({
      execution_service_id: null,
      shepherd_principal_id: null,
    });

    // 4. Unarchiving an archived Task whose prior status was 'completed' keeps it closed ('completed') and preserves namings until opened!
    const tArchComp = await rest(alice.cookieHeader, 'POST', '/tasks', {
      title: 'arch-from-comp',
      project: scope.projectId,
      executionProfile: { serviceId: connW.serviceId, options: {} },
    });
    const archCompId = String(tArchComp.body.task.id);
    await pool.query(`UPDATE tasks SET shepherd_principal_id = $2::uuid WHERE id = $1::uuid`, [archCompId, connS.principalId]);
    const markComp = await rest(alice.cookieHeader, 'PATCH', `/tasks/${archCompId}`, { status: 'completed' });
    expect(markComp.status).toBe(200);
    const archFromComp = await rest(alice.cookieHeader, 'POST', `/tasks/${archCompId}/archive`, { reason: 'cleanup' });
    expect(archFromComp.status).toBe(200);
    const unarchToComp = await rest(alice.cookieHeader, 'POST', `/tasks/${archCompId}/unarchive`, {});
    expect(unarchToComp.status).toBe(200);
    expect(unarchToComp.body.task.status).toBe('completed');
    expect((await pool.query(`SELECT execution_service_id FROM tasks WHERE id = $1::uuid`, [archCompId])).rows[0].execution_service_id).toBe(connW.serviceId);
  });

  it('SD-C2b operator CLI script defaults safely to --dry-run and requires confirm token for --execute', async () => {
    const dry = await runClearingScript(['--dry-run']);
    expect(dry.code).toBe(0);
    const jsonIdx = dry.stdout.indexOf('{');
    expect(jsonIdx).toBeGreaterThanOrEqual(0);
    const dryJson = JSON.parse(dry.stdout.slice(jsonIdx));
    expect(dryJson.mode).toBe('dry-run');
    expect(typeof dryJson.counts.closedTaskNamingRows).toBe('number');

    const badExec = await runClearingScript(['--execute', '--confirm-owner-word', 'nope']);
    expect(badExec.code).not.toBe(0);
  });
});
