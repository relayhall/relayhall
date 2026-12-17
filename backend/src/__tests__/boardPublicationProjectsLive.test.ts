/**
 * RB-12 (Task 05127ab9): Live PostgreSQL 16 proof for Project (`relayhall-project`)
 * Board publication eligibility, migration 260 (`object_kind` CHECK + `project_charters`
 * authz-bump trigger), Phase/Charter content-digest invalidation, and fail-closed
 * hidden/archived withdrawals.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!requireLiveDatabase('boardPublicationProjectsLive', TEST_DB_URL, process.env)) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for boardPublicationProjectsLive; it never skips');
}
const parsed = new URL(TEST_DB_URL!);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));

const { privateKey: PUB_PRIV } = crypto.generateKeyPairSync('ed25519');
const { privateKey: BRK_PRIV } = crypto.generateKeyPairSync('ed25519');

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: process.env.JWT_SECRET || 'board-pub-projects-live-jwt-0123456',
  RELAYHALL_CREDENTIAL_KEYS:
    process.env.RELAYHALL_CREDENTIAL_KEYS || JSON.stringify({ k1: crypto.randomBytes(32).toString('base64') }),
  RELAYHALL_CREDENTIAL_ACTIVE_KEY: process.env.RELAYHALL_CREDENTIAL_ACTIVE_KEY || 'k1',
  RELAYHALL_BOARD_PUBLICATION_KEYS: JSON.stringify({
    'bp-pub-live': (PUB_PRIV.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64'),
  }),
  RELAYHALL_BOARD_PUBLICATION_ACTIVE_KEY: 'bp-pub-live',
  RELAYHALL_BOARD_PUBLICATION_RETIRED_KEYS: '',
  RELAYHALL_BOARD_BROKER_KEYS: JSON.stringify({
    'bp-brk-live': (BRK_PRIV.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64'),
  }),
  RELAYHALL_BOARD_BROKER_ACTIVE_KEY: 'bp-brk-live',
  RELAYHALL_BOARD_BROKER_RETIRED_KEYS: '',
});
delete process.env.BOOT_CHECK;

/* eslint-disable @typescript-eslint/no-var-requires */
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { boardPublicationRouter } = require('../routes/boardPublication');
const { stepUpService } = require('../services/StepUpService');
const { grantService } = require('../services/GrantService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { serviceRegistry } = require('../services/ServiceRegistry');
const { apiErrorHandler } = require('../utils/apiErrors');

jest.setTimeout(60_000);

describe('Board publication project kind (live PostgreSQL 16)', () => {
  let server: http.Server;
  let baseUrl = '';
  let adminId = '';
  let adminCookie = '';
  let readerId = '';
  let readerCookie = '';
  let sourceId = '';
  let connectorPrincipalId = '';
  let projectId = '';
  const deploymentId = `dep-rb12-live-${crypto.randomUUID().slice(0, 8)}`;

  async function callApi(method: string, path: string, body?: unknown, cookie = adminCookie) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        cookie,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/board-publication', authMiddleware, sharedAuthorizationMiddleware, boardPublicationRouter);
    app.use(apiErrorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const suffix = crypto.randomUUID().slice(0, 8);
    adminId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, 'RB12 Admin', 'active', 'admin')
       RETURNING id::text AS id`,
      [`rb12_admin_${suffix}`],
    )).rows[0].id);
    const adminSession = await loginSessionService.mint({ principalId: adminId, authMethod: 'password' });
    adminCookie = `${SESSION_COOKIE_NAME}=${adminSession.token}`;

    readerId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, 'RB12 Reader', 'active', 'user')
       RETURNING id::text AS id`,
      [`rb12_reader_${suffix}`],
    )).rows[0].id);
    const readerSession = await loginSessionService.mint({ principalId: readerId, authMethod: 'password' });
    readerCookie = `${SESSION_COOKIE_NAME}=${readerSession.token}`;

    const svc = await serviceRegistry.register(
      {
        kind: 'connector',
        name: `RB12 Source ${suffix}`,
        slug: `rb12-svc-${suffix}`,
        description: 'RB12 knowledge source',
        telemetryTier: 'full',
        ownerAccountId: adminId,
        descriptor: { options: [], telemetry: { tier: 'full', products: ['claude-code'] } },
      },
      adminId,
    );
    sourceId = svc.id;
    await pool.query(`UPDATE services SET status = 'published', delivery_mode = 'poll' WHERE id = $1`, [svc.id]);
    connectorPrincipalId = String(
      (await pool.query(`SELECT principal_id::text AS pid FROM services WHERE id = $1`, [svc.id])).rows[0].pid,
    );

    const proj = await pool.query(
      `INSERT INTO projects (name, description, goal, status, is_hidden, visibility, owner_principal_id)
       VALUES ($1, 'Project overview text', 'Reach RB-12 live milestone', 'active', FALSE, 'private', $2)
       RETURNING id`,
      [`RB12 Live Project ${suffix}`, adminId],
    );
    projectId = proj.rows[0].id;

    await pool.query(
      `INSERT INTO phases (project_id, name, goal, status, position, restricted_access)
       VALUES
         ($1, 'Phase 1', 'First phase goal', 'in-progress', 0, FALSE),
         ($1, 'Phase 2', 'Archived phase goal', 'archived', 1, FALSE),
         ($1, 'Phase 3', 'Restricted phase goal', 'todo', 2, TRUE)`,
      [projectId],
    );

    await pool.query(
      `INSERT INTO project_charters (project_id, content, content_hash, version, updated_by_principal_id)
       VALUES ($1, '# Charter v1\n\nLive rules.', 'hash-v1', 1, $2)`,
      [projectId, adminId],
    );
  });

  afterAll(async () => {
    await pool.query('DELETE FROM board_publication_deployments WHERE deployment_id = $1', [deploymentId]).catch(() => undefined);
    if (projectId) await pool.query('DELETE FROM projects WHERE id = $1', [projectId]).catch(() => undefined);
    if (sourceId) await pool.query('DELETE FROM services WHERE id = $1', [sourceId]).catch(() => undefined);
    if (connectorPrincipalId) await pool.query('DELETE FROM principals WHERE id = $1', [connectorPrincipalId]).catch(() => undefined);
    if (readerId) await pool.query('DELETE FROM principals WHERE id = $1', [readerId]).catch(() => undefined);
    if (adminId) await pool.query('DELETE FROM principals WHERE id = $1', [adminId]).catch(() => undefined);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('publishes approved projects with phases/charter, bumps authz_generation on charter edit, and enforces current access', async () => {
    const stepUp = await stepUpService.mint(adminId, 'board.publication.configure', deploymentId, 'password');

    const configured = await callApi('PUT', `/board-publication/deployments/${deploymentId}`, {
      sourceId,
      connectorPrincipalId,
      enabled: true,
      approvedProjectIds: [projectId],
      compartmentMap: { [projectId]: projectId },
      stepUpToken: stepUp.token,
    });
    if (configured.status !== 200) {
      throw new Error(`configured failed ${configured.status}: ${JSON.stringify(configured.json)}`);
    }
    expect(configured.json.deployment.enabled).toBe(true);

    const cap = await callApi('POST', `/board-publication/contract?deploymentId=${deploymentId}`);
    expect(cap.status).toBe(200);

    const dec1 = await callApi('POST', `/board-publication/decisions/project/${projectId}`, {
      deploymentId,
      capabilityToken: cap.json.capabilityToken,
    });
    expect(dec1.status).toBe(200);
    expect(dec1.json.boardPublication.decision).toBe('publish');
    expect(dec1.json.boardPublication.kind).toBe('project');
    expect(dec1.json.projection.phases).toHaveLength(1);
    expect(dec1.json.projection.phases[0]).toMatchObject({ name: 'Phase 1', goal: 'First phase goal' });
    expect(dec1.json.projection.charter).toMatchObject({ content: '# Charter v1\n\nLive rules.', version: 1 });

    // Persist verification in board_publication_heads with kind = 'project'.
    const headRow = await pool.query(
      `SELECT object_kind, last_decision, source_revision FROM board_publication_heads
        WHERE deployment_id = $1 AND object_kind = 'project' AND object_id = $2`,
      [deploymentId, projectId],
    );
    expect(headRow.rows).toHaveLength(1);
    expect(headRow.rows[0].last_decision).toBe('publish');
    const rev1 = headRow.rows[0].source_revision;

    // Charter update triggers authz_generation bump via migration 260 trigger and changes sourceRevision.
    const genBefore = (await pool.query(
      'SELECT authz_generation FROM board_publication_deployments WHERE deployment_id = $1',
      [deploymentId],
    )).rows[0].authz_generation;

    await pool.query(
      `UPDATE project_charters SET content = '# Charter v2\n\nAmended.', content_hash = 'hash-v2', version = 2, updated_at = NOW() WHERE project_id = $1`,
      [projectId],
    );
    const genAfter = (await pool.query(
      'SELECT authz_generation FROM board_publication_deployments WHERE deployment_id = $1',
      [deploymentId],
    )).rows[0].authz_generation;
    expect(Number(genAfter)).toBeGreaterThan(Number(genBefore));

    const dec2 = await callApi('POST', `/board-publication/decisions/project/${projectId}`, {
      deploymentId,
      capabilityToken: cap.json.capabilityToken,
    });
    expect(dec2.status).toBe(200);
    expect(dec2.json.boardPublication.sourceRevision).not.toBe(rev1);

    // Non-member reader gets fail-closed 403 not_authorized on private project until granted read access.
    const deniedBroker = await callApi('POST', '/board-publication/broker/get', {
      deploymentId,
      kind: 'project',
      objectId: projectId,
      expectedRevision: dec2.json.boardPublication.sourceRevision,
    }, readerCookie);
    expect(deniedBroker).toEqual({ status: 403, json: { success: false, refused: 'not_authorized' } });

    await grantService.create(
      { granteeId: readerId, resourceType: 'project', resourceId: projectId, verb: 'read' },
      { handle: 'rb12-live-test', authMethod: 'system' },
    );
    const allowedBroker = await callApi('POST', '/board-publication/broker/get', {
      deploymentId,
      kind: 'project',
      objectId: projectId,
      expectedRevision: dec2.json.boardPublication.sourceRevision,
    }, readerCookie);
    expect(allowedBroker.status).toBe(200);
    expect(allowedBroker.json.ok).toBe(true);
    expect(allowedBroker.json.projection.charter.version).toBe(2);

    // Hiding the project immediately causes broker/get to withdraw fail-closed.
    await pool.query('UPDATE projects SET is_hidden = TRUE WHERE id = $1', [projectId]);
    const hiddenBroker = await callApi('POST', '/board-publication/broker/get', {
      deploymentId,
      kind: 'project',
      objectId: projectId,
      expectedRevision: dec2.json.boardPublication.sourceRevision,
    }, readerCookie);
    expect(hiddenBroker.status).toBe(403);
    expect(hiddenBroker.json.refused).toBe('not_authorized');
  });
});
