/**
 * RH-20 (`a573fa3e`): Live PostgreSQL 16 verification for
 * `evaluateTaskPublicationEligibility`, `evaluateReportPublicationEligibility`,
 * and `BoardPublicationService` routes (`POST /board-publication/decisions/:kind/:id`,
 * `POST /board-publication/reconcile`, `POST /board-publication/broker/get`).
 *
 * Proves that `evaluateTaskPublicationEligibility` aggregates ordered subtasks from
 * `subtasks(task_id, index, title, status)` rather than selecting the non-existent
 * `tasks.subtasks` column (`DB_UNDEFINED_COLUMN` / HTTP 500), and validates
 * `BoardPublicationEligibility.ts` & `BoardPublicationService.ts` queries against
 * real migrated PostgreSQL 16 (`database/init.sql` + `npm run migrate`).
 */
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('boardPublicationEligibilityLive', TEST_DB_URL, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for boardPublicationEligibilityLive; it never skips');
}
const parsed = new URL(TEST_DB_URL!);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));

function makeEd25519Base64(): string {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  return (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'dev-rh20-board-pub-jwt-0123456789abcdef',
  RELAYHALL_CREDENTIAL_KEYS:
    process.env.RELAYHALL_CREDENTIAL_KEYS || JSON.stringify({ k1: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_CREDENTIAL_ACTIVE_KEY: process.env.RELAYHALL_CREDENTIAL_ACTIVE_KEY || 'k1',
  RELAYHALL_BOARD_PUBLICATION_KEYS:
    process.env.RELAYHALL_BOARD_PUBLICATION_KEYS || JSON.stringify({ 'bp-pub-live-1': makeEd25519Base64() }),
  RELAYHALL_BOARD_PUBLICATION_ACTIVE_KEY: process.env.RELAYHALL_BOARD_PUBLICATION_ACTIVE_KEY || 'bp-pub-live-1',
  RELAYHALL_BOARD_PUBLICATION_RETIRED_KEYS: '',
  RELAYHALL_BOARD_BROKER_KEYS:
    process.env.RELAYHALL_BOARD_BROKER_KEYS || JSON.stringify({ 'bp-brk-live-1': makeEd25519Base64() }),
  RELAYHALL_BOARD_BROKER_ACTIVE_KEY: process.env.RELAYHALL_BOARD_BROKER_ACTIVE_KEY || 'bp-brk-live-1',
  RELAYHALL_BOARD_BROKER_RETIRED_KEYS: '',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { registerProtectedRoutes } = require('../routeRegistry');
const {
  evaluateReportPublicationEligibility,
  evaluateTaskPublicationEligibility,
} = require('../services/BoardPublicationEligibility');
const { BoardPublicationService } = require('../services/BoardPublicationService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { apiErrorHandler } = require('../utils/apiErrors');

jest.setTimeout(60_000);

describe('BoardPublicationEligibility & BoardPublicationService (live PostgreSQL 16)', () => {
  let server: http.Server;
  let baseUrl = '';
  let adminCookie = '';
  let adminId = '';
  let connectorPrincipalId = '';
  let sourceServiceId = '';
  let projectId = '';
  let phaseId = '';
  let depTaskId = '';
  let taskWithSubtasksId = '';
  let taskWithReportRefId = '';
  let reportId = '';
  let deploymentId = '';

  beforeAll(async () => {
    const tag = crypto.randomBytes(4).toString('hex');
    deploymentId = `rh20-live-${tag}`;

    adminId = (
      await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, role)
         VALUES ('human', $1, 'RH20 Live Admin', 'active', 'admin')
         RETURNING id::text AS id`,
        [`rh20-admin-${tag}`],
      )
    ).rows[0].id;

    const adminSess = await loginSessionService.mint({ principalId: adminId });
    adminCookie = `${SESSION_COOKIE_NAME}=${adminSess.token}`;

    const svc = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `RH20 Board Connector ${tag}`,
        slug: `rh20-bp-${tag}`,
        description: 'Live PG16 test board publication connector',
        telemetryTier: 'none',
        ownerAccountId: adminId,
      },
      adminId,
    );
    sourceServiceId = svc.id;
    await pool.query(`UPDATE services SET status = 'published' WHERE id = $1::uuid`, [sourceServiceId]);
    connectorPrincipalId = String(
      (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid`, [sourceServiceId])).rows[0].pid,
    );

    projectId = (
      await pool.query(
        `INSERT INTO projects (name, description, status, visibility, owner_principal_id)
         VALUES ($1, 'RH20 live test project', 'active', 'shared', $2::uuid)
         RETURNING id::text AS id`,
        [`RH20 Project ${tag}`, adminId],
      )
    ).rows[0].id;

    phaseId = (
      await pool.query(
        `INSERT INTO phases (project_id, name, goal, status, position, restricted_access)
         VALUES ($1::uuid, 'Execution', 'Execute clean queries', 'in-progress', 1, FALSE)
         RETURNING id::text AS id`,
        [projectId],
      )
    ).rows[0].id;

    // Prerequisite task (zero subtasks)
    depTaskId = (
      await pool.query(
        `INSERT INTO tasks (
           title, description, status, priority, tags, definition_of_done,
           project_id, phase_id, visibility, restricted_access,
           creator_principal_id, account_owner_principal_id
         ) VALUES (
           'Prerequisite Task', 'Prerequisite task with no subtasks', 'completed', 'normal', ARRAY['prereq']::text[], '["Done"]'::jsonb,
           $1::uuid, $2::uuid, 'private', FALSE,
           $3::uuid, $3::uuid
         ) RETURNING id::text AS id`,
        [projectId, phaseId, adminId],
      )
    ).rows[0].id;

    // Primary eligible task with subtasks inserted out of order to prove ORDER BY s.index
    taskWithSubtasksId = (
      await pool.query(
        `INSERT INTO tasks (
           title, description, status, priority, tags, definition_of_done,
           project_id, phase_id, visibility, restricted_access,
           creator_principal_id, account_owner_principal_id
         ) VALUES (
           'Task With Subtasks', 'Task carrying ordered subtasks', 'in-progress', 'high', ARRAY['rh20', 'pilot']::text[], '["All queries pass PG16"]'::jsonb,
           $1::uuid, $2::uuid, 'private', FALSE,
           $3::uuid, $3::uuid
         ) RETURNING id::text AS id`,
        [projectId, phaseId, adminId],
      )
    ).rows[0].id;

    await pool.query(
      `INSERT INTO subtasks (task_id, index, title, status)
       VALUES
         ($1::uuid, 1, 'Second ordered step', 'in-progress'),
         ($1::uuid, 0, 'First ordered step', 'completed')`,
      [taskWithSubtasksId],
    );

    await pool.query(
      `INSERT INTO task_dependencies (task_id, depends_on_task_id)
       VALUES ($1::uuid, $2::uuid)`,
      [taskWithSubtasksId, depTaskId],
    );

    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id)
       VALUES ($1::uuid, 'phase', $2::uuid, 'Phase link', $3::uuid)`,
      [taskWithSubtasksId, phaseId, adminId],
    );

    // Secondary task referencing a report to exercise report-reference SQL path in PG16
    taskWithReportRefId = (
      await pool.query(
        `INSERT INTO tasks (
           title, description, status, priority, tags, definition_of_done,
           project_id, phase_id, visibility, restricted_access,
           creator_principal_id, account_owner_principal_id
         ) VALUES (
           'Task Referencing Report', 'Exercises task_references(report) query against PG16', 'todo', 'normal', ARRAY[]::text[], '[]'::jsonb,
           $1::uuid, $2::uuid, 'private', FALSE,
           $3::uuid, $3::uuid
         ) RETURNING id::text AS id`,
        [projectId, phaseId, adminId],
      )
    ).rows[0].id;

    reportId = (
      await pool.query(
        `INSERT INTO reports (
           title, summary, content, tags, project_id, task_ids, status, visibility,
           auto_promoted, source_task_id, author_principal_id, account_owner_principal_id
         ) VALUES (
           'RH20 Live Report', 'Summary', 'Detailed live content', ARRAY['rh20']::text[],
           $1::uuid, ARRAY[$2::uuid], 'active', 'default',
           FALSE, $2::uuid, $3::uuid, $3::uuid
         ) RETURNING id::text AS id`,
        [projectId, depTaskId, adminId],
      )
    ).rows[0].id;

    await pool.query(
      `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id)
       VALUES ($1::uuid, 'report', $2::uuid, 'Report link', $3::uuid)`,
      [taskWithReportRefId, reportId, adminId],
    );

    await pool.query(
      `INSERT INTO board_publication_deployments (
         deployment_id, source_id, connector_principal_id, enabled,
         approved_project_ids, compartment_map
       ) VALUES ($1, $2::uuid, $3::uuid, TRUE, $4::uuid[], $5::jsonb)`,
      [
        deploymentId,
        sourceServiceId,
        connectorPrincipalId,
        [projectId],
        JSON.stringify({ [projectId]: projectId }),
      ],
    );

    const app = express();
    app.use(express.json());
    const protectedRouter = express.Router();
    protectedRouter.use(authMiddleware, sharedAuthorizationMiddleware);
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => protectedRouter.use(mountPath, ...handlers));
    app.use('/api', protectedRouter);
    app.use(apiErrorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 30_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (deploymentId) {
      await pool.query(`DELETE FROM board_publication_deployments WHERE deployment_id = $1`, [deploymentId]).catch(() => undefined);
    }
    if (reportId) {
      await pool.query(`DELETE FROM reports WHERE id = $1::uuid`, [reportId]).catch(() => undefined);
    }
    const tids = [taskWithSubtasksId, taskWithReportRefId, depTaskId].filter(Boolean);
    if (tids.length > 0) {
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [tids]).catch(() => undefined);
    }
    if (phaseId) {
      await pool.query(`DELETE FROM phases WHERE id = $1::uuid`, [phaseId]).catch(() => undefined);
    }
    if (projectId) {
      await pool.query(`DELETE FROM projects WHERE id = $1::uuid`, [projectId]).catch(() => undefined);
    }
    if (sourceServiceId) {
      await pool.query(`DELETE FROM services WHERE id = $1::uuid`, [sourceServiceId]).catch(() => undefined);
    }
    const pids = [connectorPrincipalId, adminId].filter(Boolean);
    if (pids.length > 0) {
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [pids]).catch(() => undefined);
    }
    await pool.end();
  });

  it('evaluates Task (with ordered subtasks, dependencies, and references) and Report eligibility against real PG16', async () => {
    const service = new BoardPublicationService(pool);
    const config = await service.getDeployment(deploymentId);
    expect(config).not.toBeNull();

    const emptySubtasksOutcome = await evaluateTaskPublicationEligibility(depTaskId, config!, pool);
    expect(emptySubtasksOutcome.eligible).toBe(true);
    if (emptySubtasksOutcome.eligible && emptySubtasksOutcome.projection.kind === 'task') {
      expect(emptySubtasksOutcome.projection.subtasks).toEqual([]);
    }

    const taskOutcomeBefore = await evaluateTaskPublicationEligibility(taskWithSubtasksId, config!, pool);
    if (!taskOutcomeBefore.eligible || taskOutcomeBefore.projection.kind !== 'task') {
      throw new Error(`Expected eligible task projection, got: ${JSON.stringify(taskOutcomeBefore)}`);
    }
    expect(taskOutcomeBefore.projection.subtasks).toEqual([
      { text: 'First ordered step', status: 'completed' },
      { text: 'Second ordered step', status: 'in-progress' },
    ]);
    expect(taskOutcomeBefore.projection.tags).toEqual(['rh20', 'pilot']);
    expect(taskOutcomeBefore.projection.definitionOfDone).toEqual(['All queries pass PG16']);

    // Task referencing a migration-206 private report executes task_references join cleanly on PG16.
    const refReportOutcome = await evaluateTaskPublicationEligibility(taskWithReportRefId, config!, pool);
    expect(refReportOutcome.eligible).toBe(false);
    if (!refReportOutcome.eligible) {
      expect(refReportOutcome.reason).toBe('restricted_or_cross_project_ref_report:non_default_visibility');
    }

    // Report eligibility query executes cleanly on PG16 (trigger 206 sets new visibility='private').
    const reportOutcome = await evaluateReportPublicationEligibility(reportId, config!, pool);
    expect(reportOutcome.eligible).toBe(false);
    if (!reportOutcome.eligible) {
      expect(reportOutcome.reason).toBe('non_default_visibility');
    }

    // Mutate a subtask row in PG16 and confirm digest & sourceRevision advance cleanly.
    await pool.query(
      `UPDATE subtasks SET status = 'completed' WHERE task_id = $1::uuid AND index = 1`,
      [taskWithSubtasksId],
    );
    const taskOutcomeAfter = await evaluateTaskPublicationEligibility(taskWithSubtasksId, config!, pool);
    if (!taskOutcomeAfter.eligible || taskOutcomeAfter.projection.kind !== 'task') {
      throw new Error(`Expected eligible task projection after update, got: ${JSON.stringify(taskOutcomeAfter)}`);
    }
    expect(taskOutcomeAfter.projection.subtasks).toEqual([
      { text: 'First ordered step', status: 'completed' },
      { text: 'Second ordered step', status: 'completed' },
    ]);
    expect(taskOutcomeAfter.payloadDigest).not.toBe(taskOutcomeBefore.payloadDigest);
    expect(taskOutcomeAfter.sourceRevision).not.toBe(taskOutcomeBefore.sourceRevision);
  });

  it('serves POST /api/board-publication/decisions/task/:id, /reconcile, and /broker/get with HTTP 200 and ordered subtasks', async () => {
    const contractRes = await fetch(`${baseUrl}/api/board-publication/contract`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({ deploymentId }),
    });
    const contractJson = (await contractRes.json()) as any;
    expect(contractRes.status).toBe(200);
    expect(contractJson.success).toBe(true);
    const capToken = String(contractJson.capabilityToken);

    const decisionRes = await fetch(`${baseUrl}/api/board-publication/decisions/task/${taskWithSubtasksId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({ deploymentId, capabilityToken: capToken }),
    });
    const decisionJson = (await decisionRes.json()) as any;
    expect(decisionRes.status).toBe(200);
    expect(decisionJson.success).toBe(true);
    expect(decisionJson.boardPublication.decision).toBe('publish');
    expect(decisionJson.projection.subtasks).toEqual([
      { text: 'First ordered step', status: 'completed' },
      { text: 'Second ordered step', status: 'completed' },
    ]);

    const reportDecisionRes = await fetch(`${baseUrl}/api/board-publication/decisions/report/${reportId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({ deploymentId, capabilityToken: capToken }),
    });
    const reportDecisionJson = (await reportDecisionRes.json()) as any;
    expect(reportDecisionRes.status).toBe(200);
    expect(reportDecisionJson.success).toBe(true);
    expect(reportDecisionJson.boardPublication.decision).toBe('withdraw');

    const reconcileRes = await fetch(`${baseUrl}/api/board-publication/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        deploymentId,
        capabilityToken: capToken,
        afterSeq: 0,
        limit: 10,
        knownRefs: [
          { kind: 'task', objectId: taskWithSubtasksId },
          { kind: 'report', objectId: reportId },
        ],
      }),
    });
    const reconcileJson = (await reconcileRes.json()) as any;
    expect(reconcileRes.status).toBe(200);
    expect(reconcileJson.success).toBe(true);
    const reconciledTask = reconcileJson.decisions.find((d: any) => d.decision.objectId === taskWithSubtasksId);
    expect(reconciledTask?.projection?.subtasks).toEqual([
      { text: 'First ordered step', status: 'completed' },
      { text: 'Second ordered step', status: 'completed' },
    ]);

    const brokerRes = await fetch(`${baseUrl}/api/board-publication/broker/get`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        deploymentId,
        kind: 'task',
        objectId: taskWithSubtasksId,
      }),
    });
    const brokerJson = (await brokerRes.json()) as any;
    expect(brokerRes.status).toBe(200);
    expect(brokerJson.success).toBe(true);
    expect(brokerJson.ok).toBe(true);
    expect(brokerJson.projection.subtasks).toEqual([
      { text: 'First ordered step', status: 'completed' },
      { text: 'Second ordered step', status: 'completed' },
    ]);
  });
});
