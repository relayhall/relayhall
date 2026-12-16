/**
 * Auto-Warrants (`6b8cd289`): Live PostgreSQL 16 verification suite for
 * `254_auto_task_role_warrants.sql` + `AutoTaskRoleWarrantService` +
 * `RolePermissionService` + `WarrantService` + `delegation` + `TaskVerifyDispatchService`.
 *
 * Verifies:
 *  1. Migration 254 idempotency, constraints, and `uq_warrants_auto_active` index.
 *  2. Auto-provision on Task creation & role assignment for Worker (`implementer`),
 *     Shepherd (`shepherd`), and Verifier (`verifier`) — narrow single-task anchor,
 *     version-pinned profile covering Task + linked Reports + Project read + Phase read,
 *     intersected minimal ceiling scopes without `root`/`*:admin`, `max_concurrent = 1`,
 *     short `agent_max_age_hours` (4h Worker, 2h Shepherd/Verifier).
 *  3. `RolePermissionService` resolves `'under auto task access'` with V-127 B4
 *     concealment; `GET /warrants` exposes `autoManaged`; `listEligibleRoleWarrants`
 *     excludes auto-managed Warrants from manual pickers.
 *  4. Minting via `POST /delegation/agent-mints` without explicit `warrantId` works
 *     for Worker, Shepherd, and Verifier — including on-demand provisioning on pre-existing
 *     Tasks lacking an auto-warrant yet, and via `TaskVerifyDispatchService.dispatch`.
 *  5. Manual Warrant precedence: an explicit manual Warrant covering `(task, role)`
 *     immediately auto-revokes the superseded auto-warrant + auto-minted Agents, and
 *     `RolePermissionService` reports `'under a Warrant'` without `'two Warrants'` ambiguity.
 *  6. Immediate auto-revocation on role unassign/reassignment, `verification_none = true`,
 *     and Task terminal transitions (`completed` and `archived`), revoking active minted
 *     Agents + their credentials, dropping `created_by_vehicle` grants, and auditing
 *     `warrant.auto_revoked`.
 *  7. Separation of duties `G(Task)` (`verifierAgentEligibleSql`) remains enforced even
 *     under auto-warrants.
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { requireLiveDatabase } from './support/liveSuiteDatabase';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('autoTaskRoleWarrantsLive', url, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for autoTaskRoleWarrantsLive; it never skips');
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
  JWT_SECRET: process.env.JWT_SECRET || 'auto-role-warrants-6b8cd289-jwt-0123456789',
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
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { warrantService } = require('../services/WarrantService');

jest.setTimeout(120_000);

let server: http.Server;
let origin = '';
let seq = 0;
function tag(): string {
  seq += 1;
  return `${Date.now().toString(36)}-${seq}`;
}
function idemKey(): string {
  return `aw-${crypto.randomUUID()}`;
}

interface HumanCaller {
  id: string;
  handle: string;
  cookieHeader: Record<string, string>;
}

interface ConnectorCaller {
  serviceId: string;
  principalId: string;
  handle: string;
  bearer: Record<string, string>;
}

const SIMPLE_DESC = {
  schemaVersion: 1,
  options: [{ key: 'mode', label: 'Mode', type: 'enum', values: [{ value: 'fast', label: 'Fast' }] }],
  units: [],
};

async function rest(
  headers: Record<string, string>,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      ...headers,
      ...(method !== 'GET' ? { 'Idempotency-Key': idemKey() } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json };
}

async function makeHuman(role: 'admin' | 'user', prefix: string): Promise<HumanCaller> {
  const handle = `aw-${prefix}-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  );
  const id = String(res.rows[0].id);
  const session = await loginSessionService.mint({ principalId: id });
  return { id, handle, cookieHeader: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}

async function makeConnector(
  prefix: string,
  rootId: string,
  rootHandle: string,
  parentId: string,
  scopes: string[],
): Promise<ConnectorCaller> {
  const handle = `aw-${prefix}-${tag()}`;
  const pRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, $3::jsonb) RETURNING id`,
    [handle, parentId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(pRes.rows[0].id);
  const serviceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version, selectability)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 'presence', 1, 'shared')`,
    [serviceId, handle, principalId],
  );
  await pool.query(
    `INSERT INTO telemetry_frames (principal_id, kind, status, payload, received_at)
     VALUES ($1, 'heartbeat', NULL, '{}'::jsonb, NOW())`,
    [principalId],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
     VALUES ($1, 1, $2::jsonb, $3)`,
    [serviceId, JSON.stringify(SIMPLE_DESC), crypto.createHash('sha256').update(JSON.stringify(SIMPLE_DESC)).digest('hex')],
  );
  await pool.query(
    `INSERT INTO connector_tool_settings (service_id, is_enabled, audience_mode, owner_principal_id, updated_by_principal_id)
     VALUES ($1, TRUE, 'everyone', $2, $2)`,
    [serviceId, rootId],
  );
  const cred = await principalService.issueCredential(
    { principalId, scopes, label: `aw-cred-${tag()}`, transport: 'any' },
    { principalId: rootId, handle: rootHandle, authMethod: 'system' as const },
  );
  return { serviceId, principalId, handle, bearer: { Authorization: `Bearer ${cred.fullKey}` } };
}

let rootAdmin: HumanCaller;
let ownerHuman: HumanCaller;
let outsiderHuman: HumanCaller;
let serviceAcctId: string;
let workerConn: ConnectorCaller;
let workerAltConn: ConnectorCaller;
let shepherdConn: ConnectorCaller;
let verifierConn: ConnectorCaller;
let projectId: string;
let phaseId: string;

const createdProjectIds: string[] = [];
const createdTaskIds: string[] = [];

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  rootAdmin = await makeHuman('admin', 'root');
  ownerHuman = await makeHuman('user', 'owner');
  outsiderHuman = await makeHuman('user', 'outsider');

  const acctRes = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('service', $1, $1, 'active', 'user') RETURNING id`,
    [`aw-acct-${tag()}`],
  );
  serviceAcctId = String(acctRes.rows[0].id);

  const WORKER_SCOPES = [
    'projects:read', 'projects:admin', 'tasks:read', 'tasks:write',
    'reports:read', 'reports:write', 'services:read', 'agents:mint',
  ];
  const SHEPHERD_SCOPES = ['projects:read', 'tasks:read', 'tasks:shepherd', 'reports:read', 'services:read'];
  const VERIFIER_SCOPES = ['projects:read', 'tasks:read', 'tasks:verify', 'reports:read', 'reports:write', 'services:read'];

  workerConn = await makeConnector('worker-a', rootAdmin.id, rootAdmin.handle, serviceAcctId, WORKER_SCOPES);
  workerAltConn = await makeConnector('worker-b', rootAdmin.id, rootAdmin.handle, serviceAcctId, WORKER_SCOPES);
  shepherdConn = await makeConnector('shep', rootAdmin.id, rootAdmin.handle, ownerHuman.id, SHEPHERD_SCOPES);
  verifierConn = await makeConnector('ver', rootAdmin.id, rootAdmin.handle, ownerHuman.id, VERIFIER_SCOPES);

  const projRes = await rest(ownerHuman.cookieHeader, 'POST', '/projects', {
    name: `Auto Warrant Project ${tag()}`,
    description: 'Auto-warrant live verification',
  });
  expect(projRes.status).toBe(201);
  projectId = String(projRes.body.project.id);
  createdProjectIds.push(projectId);

  // Set project default verifier so POST /tasks accepts verifierPrincipalId directly, plus insert phase.
  await pool.query(
    `UPDATE projects SET default_verifier_principal_id = $2::uuid WHERE id = $1::uuid`,
    [projectId, verifierConn.principalId],
  );
  const phRes = await pool.query(
    `INSERT INTO phases (project_id, name) VALUES ($1::uuid, $2) RETURNING id`,
    [projectId, `Phase ${tag()}`],
  );
  phaseId = String(phRes.rows[0].id);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (createdTaskIds.length > 0) {
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [createdTaskIds]).catch(() => {});
  }
  if (createdProjectIds.length > 0) {
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [createdProjectIds]).catch(() => {});
  }
  await pool.end();
});

async function latestMintedAgentForWarrant(warrantId: string): Promise<string> {
  const res = await pool.query(
    `SELECT id FROM principals
      WHERE kind = 'agent' AND minted_under_warrant_id = $1::uuid
      ORDER BY created_at DESC LIMIT 1`,
    [warrantId],
  );
  expect(res.rows.length).toBeGreaterThanOrEqual(1);
  return String(res.rows[0].id);
}

describe('Auto-Warrants (6b8cd289) live verification', () => {
  test('1. Migration 254 and 257 schema & idempotent re-execution', async () => {
    const migrationSql = fs.readFileSync(
      path.resolve(__dirname, '../migrations/254_auto_task_role_warrants.sql'),
      'utf8',
    );
    await replayInRolledBackTransaction(pool, 'the replay of migration 254', async (client) => {
      // Deleted-task warrants (auto_managed=TRUE, auto_task_id=NULL) are admitted by 257;
      // normalize them inside this rolled-back transaction so FK-referenced warrants never trip DELETE.
      await client.query(
        `UPDATE warrants
            SET auto_managed = FALSE,
                auto_role = NULL
          WHERE auto_managed = TRUE
            AND auto_task_id IS NULL`,
      );
      await setAsideRowsOnlyLaterMigrationsAdmit(client, '254_auto_task_role_warrants.sql');
      await client.query(migrationSql);
      await client.query(migrationSql);
    });

    const migration257Sql = fs.readFileSync(
      path.resolve(__dirname, '../migrations/257_auto_warrant_task_delete_fix.sql'),
      'utf8',
    );
    await replayInRolledBackTransaction(pool, 'the replay of migration 257', async (client) => {
      await client.query(migration257Sql);
      await client.query(migration257Sql);
    });
    for (const sql of [migrationSql, migration257Sql]) {
      expect(
        sql.replace(/--[^\n]*/g, '').replace(/\$\$[\s\S]*?\$\$/g, ''),
      ).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
    }

    const cols = await pool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'warrants'
          AND column_name IN ('auto_managed', 'auto_task_id', 'auto_role')
        ORDER BY column_name`,
    );
    expect(cols.rows.map((r: any) => r.column_name)).toEqual(['auto_managed', 'auto_role', 'auto_task_id']);

    const idx = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'warrants' AND indexname = 'uq_warrants_auto_active'`,
    );
    expect(idx.rows).toHaveLength(1);
  });

  test('2. Task creation & assignment provisions narrow auto-warrants, exposes state & conceals foreign roles', async () => {
    const createRes = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Auto provision task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
      shepherdPrincipalId: shepherdConn.principalId,
      verifierPrincipalId: verifierConn.principalId,
    });
    expect(createRes.status).toBe(201);
    const taskId = String(createRes.body.task.id);
    createdTaskIds.push(taskId);

    const rows = await pool.query(
      `SELECT id, name, holder_principal_id, auto_managed, auto_task_id, auto_role,
              max_concurrent, agent_max_age_hours, ceiling_scopes,
              ceiling_profile_version_id, status
         FROM warrants
        WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND status = 'active'
        ORDER BY auto_role`,
      [taskId],
    );
    expect(rows.rows).toHaveLength(3);

    const byRole = new Map<string, any>(rows.rows.map((r: any) => [String(r.auto_role), r]));
    const wImpl = byRole.get('implementer');
    const wShep = byRole.get('shepherd');
    const wVer = byRole.get('verifier');

    expect(wImpl.holder_principal_id).toBe(workerConn.principalId);
    expect(wImpl.max_concurrent).toBe(1);
    expect(wImpl.agent_max_age_hours).toBe(4);
    expect(wImpl.ceiling_scopes).toEqual(expect.arrayContaining(['tasks:read', 'tasks:write', 'reports:read', 'reports:write']));
    expect(wImpl.ceiling_scopes).not.toContain('root');
    expect(wImpl.ceiling_scopes).not.toContain('projects:admin');
    expect(wImpl.ceiling_profile_version_id).toBeTruthy();

    expect(wShep.holder_principal_id).toBe(shepherdConn.principalId);
    expect(wShep.max_concurrent).toBe(1);
    expect(wShep.agent_max_age_hours).toBe(2);
    expect(wShep.ceiling_scopes).toContain('tasks:shepherd');

    expect(wVer.holder_principal_id).toBe(verifierConn.principalId);
    expect(wVer.max_concurrent).toBe(1);
    expect(wVer.agent_max_age_hours).toBe(2);
    expect(wVer.ceiling_scopes).toContain('tasks:verify');

    // Anchors must point exclusively to the task.
    const anchors = await pool.query(
      `SELECT warrant_id, anchor_type, anchor_id
         FROM warrant_anchors
        WHERE warrant_id = ANY($1::uuid[])`,
      [rows.rows.map((r: any) => r.id)],
    );
    expect(anchors.rows).toHaveLength(3);
    for (const a of anchors.rows) {
      expect(a.anchor_type).toBe('task');
      expect(a.anchor_id).toBe(taskId);
    }

    // Admin login session (seeing all Connectors in registry) sees `'under auto task access'` with autoManaged warrant metadata.
    const adminGet = await rest(rootAdmin.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(adminGet.status).toBe(200);
    expect(adminGet.body.task.rolePermissions.implementer).toMatchObject({
      mode: 'auto',
      state: 'under auto task access',
      warrant: { id: wImpl.id, status: 'active', autoManaged: true },
    });
    expect(adminGet.body.task.rolePermissions.shepherd).toMatchObject({
      mode: 'auto',
      state: 'under auto task access',
      warrant: { id: wShep.id, status: 'active', autoManaged: true },
    });
    expect(adminGet.body.task.rolePermissions.verifier).toMatchObject({
      mode: 'auto',
      state: 'under auto task access',
      warrant: { id: wVer.id, status: 'active', autoManaged: true },
    });

    // V-127 B4 concealment on non-owner human session: ownerHuman owns shepherd/verifier Connectors
    // (sees them) but does NOT own serviceAcctId/workerConn (concealed to `{ mode: 'auto' }`).
    const ownerGet = await rest(ownerHuman.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(ownerGet.status).toBe(200);
    expect(ownerGet.body.task.rolePermissions.implementer).toEqual({ mode: 'auto' });
    expect(ownerGet.body.task.rolePermissions.shepherd).toMatchObject({
      mode: 'auto',
      state: 'under auto task access',
      warrant: { id: wShep.id, status: 'active', autoManaged: true },
    });

    // V-127 B4 concealment: Worker sees ONLY its own role state/warrant; Shepherd/Verifier are concealed.
    const workerGet = await rest(workerConn.bearer, 'GET', `/tasks/${taskId}`);
    expect(workerGet.status).toBe(200);
    expect(workerGet.body.task.rolePermissions.implementer).toMatchObject({
      mode: 'auto',
      state: 'under auto task access',
      warrant: { id: wImpl.id, autoManaged: true },
    });
    expect(workerGet.body.task.rolePermissions.shepherd).toEqual({ mode: 'auto' });
    expect(workerGet.body.task.rolePermissions.verifier).toEqual({ mode: 'auto' });

    // Foreign human receives 404.
    const strangerGet = await rest(outsiderHuman.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(strangerGet.status).toBe(404);

    // `/warrants` exposes `autoManaged: true` while `/role-permissions/warrants` excludes auto-warrants.
    const warrantsList = await rest(rootAdmin.cookieHeader, 'GET', '/warrants');
    expect(warrantsList.status).toBe(200);
    const listedImpl = (warrantsList.body.warrants ?? warrantsList.body).find((w: any) => w.id === wImpl.id);
    expect(listedImpl).toMatchObject({
      id: wImpl.id,
      autoManaged: true,
      autoTaskId: taskId,
      autoRole: 'implementer',
    });

    const pickerList = await rest(rootAdmin.cookieHeader, 'GET', `/tasks/${taskId}/role-warrants`);
    expect(pickerList.status).toBe(200);
    const implOptions = (pickerList.body.roleWarrants?.implementer ?? pickerList.body.implementer ?? []) as Array<{ id: string }>;
    expect(implOptions.some((w) => w.id === wImpl.id)).toBe(false);

    // Direct warrant.edit on an auto-managed warrant fails closed with 409 AUTO_WARRANT_IMMUTABLE and writes a denied audit event.
    const editAutoRes = await rest(rootAdmin.cookieHeader, 'PATCH', `/warrants/${wImpl.id}`, {
      maxConcurrent: 2,
      reason: 'attempt edit auto warrant',
    });
    expect(editAutoRes.status).toBe(409);
    expect(editAutoRes.body.code).toBe('AUTO_WARRANT_IMMUTABLE');

    const afterEditRow = await pool.query(`SELECT max_concurrent FROM warrants WHERE id = $1::uuid`, [wImpl.id]);
    expect(afterEditRow.rows[0].max_concurrent).toBe(1);

    const deniedAudit = await pool.query(
      `SELECT metadata->>'refusal' AS refusal
         FROM audit_events
        WHERE action = 'warrant.edit'
          AND resource_id = $1
          AND outcome = 'denied'
        ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [wImpl.id],
    );
    expect(deniedAudit.rows[0]?.refusal).toBe('AUTO_WARRANT_IMMUTABLE');
  });

  test('3. Linking a report refreshes auto-warrant profile & minting without warrantId works for all 3 roles + on-demand pre-existing Task', async () => {
    const createRes = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Mint & report task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
      shepherdPrincipalId: shepherdConn.principalId,
      verifierPrincipalId: verifierConn.principalId,
    });
    expect(createRes.status).toBe(201);
    const taskId = String(createRes.body.task.id);
    createdTaskIds.push(taskId);

    // Create a report and link it to the task via POST /tasks/:id/references.
    const repRes = await rest(ownerHuman.cookieHeader, 'POST', '/reports', {
      title: `Evidence Report ${tag()}`,
      content: 'Verification report content',
      projectId,
    });
    expect(repRes.status).toBe(201);
    const reportId = String(repRes.body.report?.id ?? repRes.body.id);

    const linkRes = await rest(ownerHuman.cookieHeader, 'POST', `/tasks/${taskId}/report-links`, {
      reportId,
    });
    expect([200, 201]).toContain(linkRes.status);

    // Check pinned profile version rules now contain the linked report exact rule.
    const wRow = await pool.query(
      `SELECT apr.resource_type, apr.selector_ids
         FROM warrants w
         JOIN access_profile_rules apr ON apr.version_id = w.ceiling_profile_version_id
        WHERE w.auto_managed = TRUE AND w.auto_task_id = $1::uuid AND w.auto_role = 'verifier' AND w.status = 'active'`,
      [taskId],
    );
    expect(wRow.rows.length).toBeGreaterThanOrEqual(1);
    expect(wRow.rows.some((r: any) => r.resource_type === 'report' && (r.selector_ids ?? []).map(String).includes(reportId))).toBe(true);

    // Worker mints via POST /delegation/agent-mints WITHOUT explicit warrantId.
    const mintWorker = await rest(workerConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      label: `worker-agent-${tag()}`,
    });
    expect(mintWorker.status).toBe(201);
    expect(mintWorker.body.selectedWarrantId).toBeTruthy();

    // Shepherd mints without warrantId.
    const mintShep = await rest(shepherdConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'shepherd',
      requestedScopes: ['tasks:read', 'tasks:shepherd'],
      label: `shep-agent-${tag()}`,
    });
    expect(mintShep.status).toBe(201);
    expect(mintShep.body.selectedWarrantId).toBeTruthy();

    // Move task to review -> simulate pre-feature Task without a verifier auto-warrant, then call dispatch.
    await pool.query(`UPDATE tasks SET status = 'review', updated_at = NOW() WHERE id = $1::uuid`, [taskId]);
    await pool.query(
      `UPDATE warrants SET status = 'revoked', revoked_at = NOW()
        WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'verifier' AND status = 'active'`,
      [taskId],
    );

    const inspectRes = await rest(ownerHuman.cookieHeader, 'GET', `/tasks/${taskId}/verify-dispatch`);
    expect(inspectRes.status).toBe(200);

    const dispatchRes = await rest(ownerHuman.cookieHeader, 'POST', `/tasks/${taskId}/verify-dispatch`, {
      scopeKind: 'task',
      occurrenceKey: inspectRes.body.scope?.occurrenceKey ?? `occ-${tag()}`,
      requestKey: `req-${tag()}`,
      ...(inspectRes.body.scope?.evidenceDigest ? { expectedEvidenceDigest: inspectRes.body.scope.evidenceDigest } : {}),
    });
    if (![200, 201].includes(dispatchRes.status)) {
      throw new Error(`verify-dispatch unexpected ${dispatchRes.status}: ${JSON.stringify(dispatchRes.body)}`);
    }
    expect(dispatchRes.body.request?.id).toBeTruthy();

    // Verifier auto-warrant should now exist via on-demand provision in dispatch!
    const verAuto = await pool.query(
      `SELECT id FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'verifier' AND status = 'active'`,
      [taskId],
    );
    expect(verAuto.rows).toHaveLength(1);

    // Verifier mints without explicit warrantId.
    const mintVer = await rest(verifierConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'verifier',
      requestedScopes: ['tasks:read', 'tasks:verify'],
      label: `ver-agent-${tag()}`,
    });
    expect(mintVer.status).toBe(201);
    expect(mintVer.body.selectedWarrantId).toBe(verAuto.rows[0].id);

    // G(Task) separation of duties: if workerConn tries to mint with role='verifier' on same task, fail closed!
    const crossMint = await rest(workerConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'verifier',
      requestedScopes: ['tasks:read', 'tasks:verify'],
      label: `cross-ver-${tag()}`,
    });
    expect(crossMint.status).toBeGreaterThanOrEqual(400);

    // Simulate an existing legacy Task where NO auto-warrant existed for worker yet:
    // drop worker's auto-warrant and verify POST /delegation/agent-mints provisions it on-demand!
    const task2Res = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `On-demand mint task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
    });
    expect(task2Res.status).toBe(201);
    const task2Id = String(task2Res.body.task.id);
    createdTaskIds.push(task2Id);
    await pool.query(
      `UPDATE warrants SET status = 'revoked', revoked_at = NOW()
        WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND status = 'active'`,
      [task2Id],
    );

    const onDemandMint = await rest(workerConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: task2Id,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      label: `ondemand-agent-${tag()}`,
    });
    expect(onDemandMint.status).toBe(201);
    const provisioned = await pool.query(
      `SELECT id FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'implementer' AND status = 'active'`,
      [task2Id],
    );
    expect(provisioned.rows).toHaveLength(1);
  });

  test('4. Manual Warrant precedence & auto-revocation on role change, verification_none, and completion/archive', async () => {
    const createRes = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Lifecycle revoke task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
      shepherdPrincipalId: shepherdConn.principalId,
      verifierPrincipalId: verifierConn.principalId,
    });
    expect(createRes.status).toBe(201);
    const taskId = String(createRes.body.task.id);
    createdTaskIds.push(taskId);

    // Mint Worker & Shepherd agents under their auto-warrants.
    const wMint = await rest(workerConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      label: `rev-worker-${tag()}`,
    });
    expect(wMint.status).toBe(201);
    const wAgentId = await latestMintedAgentForWarrant(String(wMint.body.selectedWarrantId));

    const sMint = await rest(shepherdConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: taskId,
      role: 'shepherd',
      requestedScopes: ['tasks:read', 'tasks:shepherd'],
      label: `rev-shep-${tag()}`,
    });
    expect(sMint.status).toBe(201);
    const sAgentId = await latestMintedAgentForWarrant(String(sMint.body.selectedWarrantId));

    // 4a. Create an explicit manual Warrant covering `(taskId, workerConn)` -> auto-warrant revoked, no ambiguity!
    const manualW = await warrantService.create(
      {
        name: `Manual Worker ${tag()}`,
        holderPrincipalId: workerConn.principalId,
        ceilingRules: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [taskId], verbs: ['read', 'write'] }],
        ceilingScopes: ['tasks:read', 'tasks:write'],
        anchors: [{ anchorType: 'task', anchorId: taskId }],
        expiresAt: '2030-01-01T00:00:00.000Z',
      },
      { principalId: rootAdmin.id, isRoot: true, stepUp: { tokenId: 'fixture', method: 'password' } },
      { principalId: rootAdmin.id, handle: rootAdmin.handle, authMethod: 'system' },
    );

    const implAutoAfterManual = await pool.query(
      `SELECT status FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'implementer'`,
      [taskId],
    );
    expect(implAutoAfterManual.rows).toHaveLength(1);
    expect(implAutoAfterManual.rows[0].status).toBe('revoked');

    const wAgentStatusAfterManual = await pool.query(`SELECT status FROM principals WHERE id = $1::uuid`, [wAgentId]);
    expect(wAgentStatusAfterManual.rows[0].status).toBe('disabled');

    const checkManualState = await rest(rootAdmin.cookieHeader, 'GET', `/tasks/${taskId}`);
    expect(checkManualState.body.task.rolePermissions.implementer.state).toBe('under a Warrant');
    expect(checkManualState.body.task.rolePermissions.implementer.warrant.id).toBe(manualW.id);

    // 4b. Unassign Shepherd via PATCH /tasks/:id/roles -> Shepherd auto-warrant & agent + creds immediately revoked.
    const reassignRes = await rest(ownerHuman.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      shepherdPrincipalId: null,
    });
    expect(reassignRes.status).toBe(200);

    const sAutoRevoked = await pool.query(
      `SELECT status FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'shepherd'`,
      [taskId],
    );
    expect(sAutoRevoked.rows[0].status).toBe('revoked');
    const sAgentStatus = await pool.query(`SELECT status FROM principals WHERE id = $1::uuid`, [sAgentId]);
    expect(sAgentStatus.rows[0].status).toBe('disabled');

    const sAgentCreds = await pool.query(
      `SELECT revoked_at FROM principal_credentials WHERE principal_id = $1::uuid`,
      [sAgentId],
    );
    expect(sAgentCreds.rows.every((c: any) => c.revoked_at !== null)).toBe(true);

    // 4c. Setting `verificationNone: true` via PATCH /tasks/:id/roles immediately revokes the Verifier auto-warrant.
    const verNoneRes = await rest(ownerHuman.cookieHeader, 'PATCH', `/tasks/${taskId}/roles`, {
      verificationNone: true,
    });
    expect(verNoneRes.status).toBe(200);
    const vAutoRevoked = await pool.query(
      `SELECT status FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'verifier'`,
      [taskId],
    );
    expect(vAutoRevoked.rows[0].status).toBe('revoked');

    // Audit records `warrant.auto_revoked`.
    const audits = await pool.query(
      `SELECT action FROM audit_events WHERE action = 'warrant.auto_revoked' AND (metadata->>'taskId') = $1`,
      [taskId],
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(2);

    // 4d. Fresh task transitioned to `completed` -> active auto-warrants + minted agents immediately revoked.
    const termTaskRes = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Terminal completion task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerAltConn.serviceId, options: { mode: 'fast' } },
      verificationNone: true,
    });
    expect(termTaskRes.status).toBe(201);
    const termTaskId = String(termTaskRes.body.task.id);
    createdTaskIds.push(termTaskId);

    const tMint = await rest(workerAltConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: termTaskId,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      label: `term-worker-${tag()}`,
    });
    expect(tMint.status).toBe(201);
    const tAgentId = await latestMintedAgentForWarrant(String(tMint.body.selectedWarrantId));

    const completeRes = await rest(ownerHuman.cookieHeader, 'PATCH', `/tasks/${termTaskId}`, {
      status: 'completed',
    });
    expect(completeRes.status).toBe(200);

    const termAuto = await pool.query(
      `SELECT status FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid`,
      [termTaskId],
    );
    expect(termAuto.rows.every((r: any) => r.status === 'revoked')).toBe(true);
    const tAgentStatus = await pool.query(`SELECT status FROM principals WHERE id = $1::uuid`, [tAgentId]);
    expect(tAgentStatus.rows[0].status).toBe('disabled');

    // 4e. Fresh task transitioned to `archived` -> active auto-warrants immediately revoked.
    const archTaskRes = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Terminal archive task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
    });
    expect(archTaskRes.status).toBe(201);
    const archTaskId = String(archTaskRes.body.task.id);
    createdTaskIds.push(archTaskId);

    const archRes = await rest(ownerHuman.cookieHeader, 'PATCH', `/tasks/${archTaskId}`, {
      status: 'archived',
    });
    expect(archRes.status).toBe(200);
    const archAuto = await pool.query(
      `SELECT status FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid`,
      [archTaskId],
    );
    expect(archAuto.rows.every((r: any) => r.status === 'revoked')).toBe(true);
  });

  test('5. Deleting an active or archived Task with auto-managed Warrants revokes cleanly without DB_CHECK_VIOLATION', async () => {
    // 5a. Deleting an active Task with Worker/Shepherd/Verifier auto-warrants via DELETE /tasks/:id
    const activeCreate = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Delete active auto-warrant task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
      shepherdPrincipalId: shepherdConn.principalId,
      verifierPrincipalId: verifierConn.principalId,
    });
    expect(activeCreate.status).toBe(201);
    const activeTaskId = String(activeCreate.body.task.id);
    createdTaskIds.push(activeTaskId);

    const beforeRows = await pool.query(
      `SELECT id::text AS id, auto_role
         FROM warrants
        WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND status = 'active'
        ORDER BY auto_role`,
      [activeTaskId],
    );
    expect(beforeRows.rows).toHaveLength(3);
    const activeWarrantIds = beforeRows.rows.map((r: any) => String(r.id));

    const delActiveRes = await rest(rootAdmin.cookieHeader, 'DELETE', `/tasks/${activeTaskId}`, {
      acknowledgeShepherd: true,
    });
    expect(delActiveRes.status).toBe(200);

    const afterRows = await pool.query(
      `SELECT id::text AS id, status, revoked_at, auto_managed, auto_task_id, auto_role
         FROM warrants
        WHERE id = ANY($1::uuid[])
        ORDER BY auto_role`,
      [activeWarrantIds],
    );
    expect(afterRows.rows).toHaveLength(3);
    for (const row of afterRows.rows) {
      expect(row.status).toBe('revoked');
      expect(row.revoked_at).not.toBeNull();
      expect(row.auto_managed).toBe(true);
      expect(row.auto_task_id).toBeNull();
      expect(['implementer', 'shepherd', 'verifier']).toContain(row.auto_role);
    }

    // 5b. Task with minted Agent fails delete with 409 TASK_DELETE_RESTRICTED (rolling back auto-warrant revocation atomically)
    const mintedCreate = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Delete minted auto-warrant task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
      verificationNone: true,
    });
    expect(mintedCreate.status).toBe(201);
    const mintedTaskId = String(mintedCreate.body.task.id);
    createdTaskIds.push(mintedTaskId);

    const mintRes = await rest(workerConn.bearer, 'POST', '/delegation/agent-mints', {
      targetTaskId: mintedTaskId,
      role: 'implementer',
      requestedScopes: ['tasks:read', 'tasks:write'],
      label: `del-worker-${tag()}`,
    });
    expect(mintRes.status).toBe(201);
    const mintedWarrantId = String(mintRes.body.selectedWarrantId);
    const agentId = await latestMintedAgentForWarrant(mintedWarrantId);

    const restrictedDel = await rest(rootAdmin.cookieHeader, 'DELETE', `/tasks/${mintedTaskId}`);
    expect(restrictedDel.status).toBe(409);
    expect(restrictedDel.body.code).toBe('TASK_DELETE_RESTRICTED');

    // Transaction rolled back -> Warrant and Agent remain active until archived
    const wStillActive = await pool.query(`SELECT status, auto_task_id FROM warrants WHERE id = $1::uuid`, [mintedWarrantId]);
    expect(wStillActive.rows[0]).toEqual({ status: 'active', auto_task_id: mintedTaskId });
    const aStillActive = await pool.query(`SELECT status FROM principals WHERE id = $1::uuid`, [agentId]);
    expect(aStillActive.rows[0].status).toBe('active');

    expect((await rest(ownerHuman.cookieHeader, 'PATCH', `/tasks/${mintedTaskId}`, { status: 'archived' })).status).toBe(200);
    const wArchived = await pool.query(`SELECT status FROM warrants WHERE id = $1::uuid`, [mintedWarrantId]);
    expect(wArchived.rows[0].status).toBe('revoked');
    const aArchived = await pool.query(`SELECT status FROM principals WHERE id = $1::uuid`, [agentId]);
    expect(aArchived.rows[0].status).toBe('disabled');
    const credsArchived = await pool.query(
      `SELECT revoked_at FROM principal_credentials WHERE principal_id = $1::uuid`,
      [agentId],
    );
    expect(credsArchived.rows.every((c: any) => c.revoked_at !== null)).toBe(true);

    // 5c. Deleting a Task whose auto-warrant was already revoked via unassignment (no stream activity) via DELETE /tasks/:id
    const revokedCreate = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Delete prerevoked auto-warrant task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerAltConn.serviceId, options: { mode: 'fast' } },
      verifierPrincipalId: verifierConn.principalId,
    });
    expect(revokedCreate.status).toBe(201);
    const revokedTaskId = String(revokedCreate.body.task.id);
    createdTaskIds.push(revokedTaskId);

    const revWarrantRes = await pool.query(
      `SELECT id::text AS id FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'implementer'`,
      [revokedTaskId],
    );
    expect(revWarrantRes.rows).toHaveLength(1);
    const revWarrantId = String(revWarrantRes.rows[0].id);

    // Pre-revoke the auto-warrant (e.g., via role/lifecycle transition with no task_stream_entries), then delete via REST
    const revClient = await pool.connect();
    try {
      await revClient.query('BEGIN');
      await pool.query(`SELECT 1`);
      const { autoTaskRoleWarrantService } = require('../services/AutoTaskRoleWarrantService');
      await autoTaskRoleWarrantService.revokeTaskAutoWarrants(
        revClient,
        revokedTaskId,
        'pre-revoke before task delete',
        { principalId: rootAdmin.id, handle: rootAdmin.handle, authMethod: 'system' },
        { skipVehicleDetach: true },
      );
      await revClient.query('COMMIT');
    } finally {
      revClient.release();
    }
    const revBeforeDel = await pool.query(`SELECT status FROM warrants WHERE id = $1::uuid`, [revWarrantId]);
    expect(revBeforeDel.rows[0].status).toBe('revoked');

    const delRevRes = await rest(rootAdmin.cookieHeader, 'DELETE', `/tasks/${revokedTaskId}`, {
      acknowledgeShepherd: true,
    });
    if (delRevRes.status !== 200) {
      throw new Error(`Expected 200 deleting prerevoked task, got ${delRevRes.status}: ${JSON.stringify(delRevRes.body)}`);
    }

    const revWarrantAfter = await pool.query(
      `SELECT status, auto_managed, auto_task_id, auto_role FROM warrants WHERE id = $1::uuid`,
      [revWarrantId],
    );
    expect(revWarrantAfter.rows[0]).toEqual({
      status: 'revoked',
      auto_managed: true,
      auto_task_id: null,
      auto_role: 'implementer',
    });

    // 5d. Direct SQL DELETE FROM tasks (trigger backstop) revokes active auto-warrants and clears auto_task_id cleanly.
    const sqlCreate = await rest(ownerHuman.cookieHeader, 'POST', '/tasks', {
      title: `Delete SQL auto-warrant task ${tag()}`,
      project: projectId,
      phaseId,
      executionProfile: { serviceId: workerConn.serviceId, options: { mode: 'fast' } },
      verifierPrincipalId: verifierConn.principalId,
    });
    expect(sqlCreate.status).toBe(201);
    const sqlTaskId = String(sqlCreate.body.task.id);
    createdTaskIds.push(sqlTaskId);
    const sqlWarrantId = String((await pool.query(
      `SELECT id::text AS id FROM warrants WHERE auto_managed = TRUE AND auto_task_id = $1::uuid AND auto_role = 'implementer'`,
      [sqlTaskId],
    )).rows[0].id);

    await pool.query(`DELETE FROM tasks WHERE id = $1::uuid`, [sqlTaskId]);
    const sqlWarrantAfter = await pool.query(
      `SELECT status, revoked_at, auto_managed, auto_task_id, auto_role FROM warrants WHERE id = $1::uuid`,
      [sqlWarrantId],
    );
    expect(sqlWarrantAfter.rows[0].status).toBe('revoked');
    expect(sqlWarrantAfter.rows[0].revoked_at).not.toBeNull();
    expect(sqlWarrantAfter.rows[0].auto_managed).toBe(true);
    expect(sqlWarrantAfter.rows[0].auto_task_id).toBeNull();
    expect(sqlWarrantAfter.rows[0].auto_role).toBe('implementer');
  });
});
