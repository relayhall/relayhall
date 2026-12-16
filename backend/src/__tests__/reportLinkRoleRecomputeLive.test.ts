/**
 * Track 10B: Live PostgreSQL 16 verification for Task Report linking across both
 * `POST /reports` (`task_ids`), `PATCH /reports/:id` (`task_ids`), and
 * `POST /tasks/:id/report-links` when a Task carries assigned role rows in
 * `access_vehicle_links`.
 *
 * Verifies:
 *  1. When a Task has an active assigned Connector (`implementer`) whose original
 *     assigner credential/chain has since expired or been revoked (or is missing),
 *     an authorized linker can link Reports via `POST /reports`, `PATCH /reports/:id`,
 *     and `POST /tasks/:id/report-links` with 201/200 (never HTTP 500), while zero
 *     new Report grants are conferred onto the unprovable holder (`grant.reference_skipped`).
 *  2. When a Task also has a stale Agent `access_vehicle_links` row under a revoked
 *     Warrant (`skipVehicleDetach`), Report linking succeeds while an active role
 *     holder with a live assigner still receives read access and the disabled Agent
 *     receives nothing.
 *  3. If `AccessVehicleService.recompute` throws a typed `AssignmentAccessError`,
 *     `POST /reports`, `PATCH /reports/:id`, and `POST /tasks/:id/report-links`
 *     propagate the structured non-500 refusal cleanly and roll back the write.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('reportLinkRoleRecomputeLive', TEST_DB_URL, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for reportLinkRoleRecomputeLive; it never skips');
}
const parsed = new URL(TEST_DB_URL!);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'report-link-recompute-live-jwt-012345',
  RELAYHALL_CREDENTIAL_KEYS:
    process.env.RELAYHALL_CREDENTIAL_KEYS || JSON.stringify({ k1: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_CREDENTIAL_ACTIVE_KEY: process.env.RELAYHALL_CREDENTIAL_ACTIVE_KEY || 'k1',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { registerProtectedRoutes } = require('../routeRegistry');
const { accessVehicleService, AssignmentAccessError } = require('../services/AccessVehicleService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { apiErrorHandler } = require('../utils/apiErrors');

jest.setTimeout(60_000);

describe('Task Report link recompute & error mapping (live PostgreSQL 16)', () => {
  let server: http.Server;
  let baseUrl = '';
  let ownerId = '';
  let ownerCookie = '';
  let projectId = '';
  let implConnectorId = '';
  let implServiceId = '';

  async function api(
    cookie: string,
    method: string,
    reqPath: string,
    body?: Record<string, unknown>,
    idem?: string,
  ) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        ...(idem ? { 'Idempotency-Key': idem } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  }

  beforeAll(async () => {
    const tag = crypto.randomBytes(4).toString('hex');
    ownerId = String(
      (
        await pool.query(
          `INSERT INTO principals (kind, handle, display_name, status, role)
           VALUES ('human', $1, 'Recompute Owner', 'active', 'user')
           RETURNING id::text AS id`,
          [`rl-owner-${tag}`],
        )
      ).rows[0].id,
    );
    ownerCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ownerId })).token}`;

    projectId = String(
      (
        await pool.query(
          `INSERT INTO projects (name, description, owner_principal_id)
           VALUES ($1, 'Recompute test project', $2::uuid)
           RETURNING id::text AS id`,
          [`rl-proj-${tag}`, ownerId],
        )
      ).rows[0].id,
    );

    const svc = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `Recompute Impl ${tag}`,
        slug: `rl-impl-${tag}`,
        description: 'Implementer connector',
        telemetryTier: 'full',
        ownerAccountId: ownerId,
        descriptor: { options: [], telemetry: { tier: 'full', products: ['claude-code'] } },
      },
      ownerId,
    );
    implServiceId = svc.id;
    await pool.query(`UPDATE services SET status = 'published', delivery_mode = 'poll' WHERE id = $1`, [svc.id]);
    implConnectorId = String(
      (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1`, [svc.id])).rows[0].pid,
    );
    await principalService.issueCredential(
      {
        principalId: implConnectorId,
        scopes: ['tasks:read', 'tasks:write', 'reports:read', 'reports:write'],
        transport: 'any',
        label: 'impl-key',
      },
      { handle: 'test', authMethod: 'system' },
    );

    const app = express();
    app.use(express.json());
    const protectedRouter = express.Router();
    protectedRouter.use(authMiddleware, sharedAuthorizationMiddleware);
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => protectedRouter.use(mountPath, ...handlers));
    app.use('/', protectedRouter);
    app.use(apiErrorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 30_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('allows POST /reports(task_ids), PATCH /reports/:id, and POST /tasks/:id/report-links when assigned role assigner is no longer live without escalating grants', async () => {
    const tag = crypto.randomBytes(4).toString('hex');
    // Create an ephemeral delegating connector under ownerId that assigns implementer, then loses its live credential
    const ephemAssignerSvc = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `Ephem Assigner ${tag}`,
        slug: `rl-assigner-${tag}`,
        description: 'Ephemeral assigner connector',
        telemetryTier: 'none',
        ownerAccountId: ownerId,
      },
      ownerId,
    );
    const ephemAssignerId = String(
      (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1`, [ephemAssignerSvc.id])).rows[0]
        .pid,
    );
    const ephemCred = await principalService.issueCredential(
      {
        principalId: ephemAssignerId,
        scopes: ['tasks:read', 'tasks:write', 'tasks:shepherd', 'services:read', 'services:invoke', 'principals:read'],
        transport: 'any',
        label: 'ephem-assigner-key',
      },
      { handle: 'test', authMethod: 'system' },
    );
    await pool.query(`UPDATE principals SET own_expression = '{"scopes":"parent","objects":"parent"}'::jsonb WHERE id = $1`, [
      ephemAssignerId,
    ]);

    const taskRes = await api(
      ownerCookie,
      'POST',
      '/tasks',
      {
        title: `Recompute dead assigner ${tag}`,
        description: 'Test task',
        projectId,
        shepherdPrincipalId: ephemAssignerId,
      },
      crypto.randomUUID(),
    );
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.json.task.id);

    // Grant the ephemeral Shepherd write on the task and invoke on the worker Connector (plus ownerId in its delegation chain)
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES
         ('principal', $1::uuid, 'task', $2::uuid, 'write', $3::uuid),
         ('principal', $1::uuid, 'service', $4::uuid, 'invoke', $3::uuid),
         ('principal', $3::uuid, 'service', $4::uuid, 'invoke', $3::uuid)`,
      [ephemAssignerId, taskId, ownerId, implServiceId],
    );

    // Assign implementer via the ephemeral assigner
    const ephemRes = await fetch(`${baseUrl}/tasks/${taskId}/roles`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ephemCred.fullKey}` },
      body: JSON.stringify({ implementerPrincipalId: implConnectorId }),
    });
    if (ephemRes.status !== 200) {
      throw new Error(`Expected 200 from PATCH /tasks/:id/roles, got ${ephemRes.status}: ${await ephemRes.text()}`);
    }

    // Revoke the ephemeral assigner's credential -> grantorChain.alive becomes false
    await pool.query(`UPDATE principal_credentials SET revoked_at = NOW() WHERE principal_id = $1`, [ephemAssignerId]);

    // 1. POST /reports with task_ids succeeds (never 500 REPORT_CREATE_FAILED)
    const createReport = await api(
      ownerCookie,
      'POST',
      '/reports',
      {
        title: `Post link ${tag}`,
        content: 'Linked at create',
        project_id: projectId,
        task_ids: [taskId],
        acknowledgeShepherd: true,
      },
      crypto.randomUUID(),
    );
    expect(createReport.status).toBe(201);
    const reportId1 = String(createReport.json.report.id);

    // 2. Standalone report + POST /tasks/:id/report-links succeeds (never 500 TASK_ELEMENT_FAILURE)
    const standalone1 = await api(
      ownerCookie,
      'POST',
      '/reports',
      {
        title: `Door link ${tag}`,
        content: 'Linked via report-links door',
        project_id: projectId,
      },
      crypto.randomUUID(),
    );
    expect(standalone1.status).toBe(201);
    const reportId2 = String(standalone1.json.report.id);

    const doorLink = await api(
      ownerCookie,
      'POST',
      `/tasks/${taskId}/report-links`,
      { reportId: reportId2, acknowledgeShepherd: true },
      crypto.randomUUID(),
    );
    expect(doorLink.status).toBe(201);

    // 3. PATCH /reports/:id adding task_ids also succeeds
    const standalone2 = await api(
      ownerCookie,
      'POST',
      '/reports',
      {
        title: `Patch link ${tag}`,
        content: 'Linked via patch',
        project_id: projectId,
      },
      crypto.randomUUID(),
    );
    expect(standalone2.status).toBe(201);
    const reportId3 = String(standalone2.json.report.id);

    const patchLink = await api(ownerCookie, 'PATCH', `/reports/${reportId3}`, {
      task_ids: [taskId],
      acknowledgeShepherd: true,
    });
    expect(patchLink.status).toBe(200);

    // Non-escalation: implConnectorId received NO automatic read grant on the newly linked reports,
    // and grant.reference_skipped audit rows were recorded.
    const grantsRes = await pool.query(
      `SELECT resource_id::text AS id FROM grants
        WHERE grantee_id = $1::uuid AND resource_type = 'report' AND resource_id = ANY($2::uuid[])`,
      [implConnectorId, [reportId1, reportId2, reportId3]],
    );
    expect(grantsRes.rows).toEqual([]);

    const skippedAudit = await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_events
        WHERE action = 'grant.reference_skipped' AND resource_type = 'report'
          AND resource_id = ANY($1::text[])`,
      [[reportId1, reportId2, reportId3]],
    );
    expect(Number(skippedAudit.rows[0].n)).toBeGreaterThanOrEqual(3);
  });

  it('allows Report linking when a stale Agent role link remains under a revoked Warrant while preserving live role conferral', async () => {
    const tag = crypto.randomBytes(4).toString('hex');
    const taskRes = await api(
      ownerCookie,
      'POST',
      '/tasks',
      {
        title: `Stale agent warrant ${tag}`,
        description: 'Task with live implementer and stale revoked-warrant agent link',
        projectId,
        implementerPrincipalId: implConnectorId,
      },
      crypto.randomUUID(),
    );
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.json.task.id);

    // Create a profile + warrant + disabled minted Agent carrying a stale role access_vehicle_link
    const profId = String(
      (
        await pool.query(
          `INSERT INTO access_profiles (name, created_by_principal_id) VALUES ($1, $2::uuid) RETURNING id::text AS id`,
          [`stale-prof-${tag}`, ownerId],
        )
      ).rows[0].id,
    );
    const verId = String(
      (
        await pool.query(
          `INSERT INTO access_profile_versions (profile_id, version_number, created_by_principal_id)
           VALUES ($1::uuid, 1, $2::uuid) RETURNING id::text AS id`,
          [profId, ownerId],
        )
      ).rows[0].id,
    );
    await pool.query(
      `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
       VALUES ($1::uuid, 'task', 'exact', ARRAY[$2::uuid], ARRAY['read','write'])`,
      [verId, taskId],
    );
    await pool.query(`UPDATE access_profiles SET published_version_id = $2::uuid WHERE id = $1::uuid`, [profId, verId]);
    const warrantId = String(
      (
        await pool.query(
          `INSERT INTO warrants (name, holder_principal_id, created_by_principal_id, status, ceiling_profile_version_id, revoked_at)
           VALUES ($1, $2::uuid, $3::uuid, 'revoked', $4::uuid, NOW())
           RETURNING id::text AS id`,
          [`stale-w-${tag}`, implConnectorId, ownerId, verId],
        )
      ).rows[0].id,
    );
    const agentId = String(
      (
        await pool.query(
          `INSERT INTO principals (kind, handle, status, parent_principal_id, bound_task_id, bound_task_role, minted_under_warrant_id)
           VALUES ('agent', $1, 'disabled', $2::uuid, $3::uuid, 'verifier', $4::uuid)
           RETURNING id::text AS id`,
          [`stale-ag-${tag}`, implConnectorId, taskId, warrantId],
        )
      ).rows[0].id,
    );
    const agentGrantId = String(
      (
        await pool.query(
          `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id, provenance)
           VALUES ('principal', $1::uuid, 'task', $2::uuid, 'read', $3::uuid, 'assignment:grant')
           RETURNING id::text AS id`,
          [agentId, taskId, ownerId],
        )
      ).rows[0].id,
    );
    await pool.query(
      `INSERT INTO access_vehicle_links
         (task_id, assignee_principal_id, landed_on_principal_id, vehicle_kind, target_kind, target_id, created_by_vehicle, created_by_principal_id, role)
       VALUES ($1::uuid, $2::uuid, $2::uuid, 'role', 'grant', $3::uuid, TRUE, $4::uuid, 'verifier')`,
      [taskId, agentId, agentGrantId, ownerId],
    );

    const linked = await api(
      ownerCookie,
      'POST',
      '/reports',
      {
        title: `Live + stale ${tag}`,
        content: 'Should succeed for live implementer and skip stale agent',
        project_id: projectId,
        task_ids: [taskId],
      },
      crypto.randomUUID(),
    );
    expect(linked.status).toBe(201);
    const reportId = String(linked.json.report.id);

    // Live implementer with live owner assigner STILL gets read on the report
    const implGrant = await pool.query(
      `SELECT 1 FROM grants WHERE grantee_id = $1::uuid AND resource_type = 'report' AND resource_id = $2::uuid AND verb = 'read'`,
      [implConnectorId, reportId],
    );
    expect(implGrant.rows).toHaveLength(1);

    // Disabled stale agent receives NO read grant on the report
    const agentReportGrant = await pool.query(
      `SELECT 1 FROM grants WHERE grantee_id = $1::uuid AND resource_type = 'report' AND resource_id = $2::uuid`,
      [agentId, reportId],
    );
    expect(agentReportGrant.rows).toHaveLength(0);
  });

  it('maps thrown AssignmentAccessError on POST /reports, PATCH /reports/:id, and POST /tasks/:id/report-links to its status/code rather than HTTP 500', async () => {
    const tag = crypto.randomBytes(4).toString('hex');
    const taskRes = await api(
      ownerCookie,
      'POST',
      '/tasks',
      { title: `Error map ${tag}`, description: 'Task', projectId },
      crypto.randomUUID(),
    );
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.json.task.id);

    const standalone = await api(
      ownerCookie,
      'POST',
      '/reports',
      { title: `Error map report ${tag}`, content: 'Body', project_id: projectId },
      crypto.randomUUID(),
    );
    expect(standalone.status).toBe(201);
    const reportId = String(standalone.json.report.id);

    const spy = jest
      .spyOn(accessVehicleService, 'recompute')
      .mockRejectedValue(new AssignmentAccessError(403, 'ROLE_EXCEEDS_ASSIGNER', 'simulated assigner refusal'));

    try {
      const postRes = await api(
        ownerCookie,
        'POST',
        '/reports',
        { title: `Should fail cleanly ${tag}`, content: 'Body', project_id: projectId, task_ids: [taskId] },
        crypto.randomUUID(),
      );
      expect(postRes.status).toBe(403);
      expect(postRes.json?.code).toBe('ROLE_EXCEEDS_ASSIGNER');

      const linkRes = await api(
        ownerCookie,
        'POST',
        `/tasks/${taskId}/report-links`,
        { reportId },
        crypto.randomUUID(),
      );
      expect(linkRes.status).toBe(403);
      expect(linkRes.json?.code).toBe('ROLE_EXCEEDS_ASSIGNER');

      const patchRes = await api(ownerCookie, 'PATCH', `/reports/${reportId}`, { task_ids: [taskId] });
      expect(patchRes.status).toBe(403);
      expect(patchRes.json?.code).toBe('ROLE_EXCEEDS_ASSIGNER');
    } finally {
      spy.mockRestore();
    }
  });
});
