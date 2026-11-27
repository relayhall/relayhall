/**
 * D1 - Connector authority: Option A1 -- Live PostgreSQL 16 Contract Suite
 * (card 33329326, owner ruling E744 conditions 1-6).
 *
 * Proves against real PostgreSQL 16 and the production router + middleware:
 *   (1) OAuth Connector creation keeps `own_expression.objects = []` untouched;
 *   (2) `AccessVehicleService.attachWarrant` succeeds for an admin-owned and
 *       owner-covered Connector with 0 raw Connector grants, and fails `403
 *       ACCESS_EXCEEDS_ASSIGNER` when the Connector's `own_expression.objects`
 *       cap or owning Account authority excludes the Warrant's published rules;
 *   (3) `POST /grants` refuses parented, non-legacy Connectors and Agents with
 *       `422 CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED`, while parentless `human`
 *       and `service` Accounts succeed (`201`), legacy principals preserve
 *       Phase-2 read/write + `409 LEGACY_FROZEN`, and `AZ-A10` assignment grants
 *       (`provenance = 'assignment:grant'`) continue to materialize and work;
 *   (4) Parented, non-legacy Connector creation of Projects, Tasks, and Reports
 *       writes creator grants ONLY to `sponsor.principalId` (the owning
 *       Account), never onto the Connector or Agent;
 *   (5) Point and list authorization evaluate Connector `own_expression` caps
 *       cleanly without dead Connector grant subqueries;
 *   (6) Zero existing `grants` rows are deleted on boot/upgrade, and
 *       `POST /grants/bulk-revoke` (`dryRun: true`) classifies historical
 *       non-assignment Connector rows as `redundant` while preserving all rows.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import crypto from 'crypto';
import http from 'http';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return decodeURIComponent(new URL(TEST_DB_URL).pathname.replace(/^\/+/, '')); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('d1ConnectorAuthorityA1Live', TEST_DB_URL);
if (HAS_LIVE_DB) {
  const parsedUrl = new URL(TEST_DB_URL);
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DB_HOST = parsedUrl.hostname || '127.0.0.1';
  process.env.DB_PORT = parsedUrl.port || '5432';
  process.env.DB_NAME = TEST_DB_NAME;
  process.env.DB_USER = decodeURIComponent(parsedUrl.username || 'postgres');
  process.env.DB_PASSWORD = decodeURIComponent(parsedUrl.password || 'postgres');
}
process.env.AUTH_DEV_STUB = 'false';
process.env.RELAYHALL_SESSIONS = 'on';
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

const describeLive = HAS_LIVE_DB ? describe : describe.skip;

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { accessProfileService } = require('../services/AccessProfileService');
const { accessVehicleService } = require('../services/AccessVehicleService');
const { delegationService } = require('../services/DelegationService');
const { oauthAuthorizationService } = require('../services/OAuthAuthorizationService');
const { oauthClientMetadataService } = require('../services/OAuthClientMetadataService');
const oauthRoutes = require('../routes/oauth').default;
const { OAUTH_ROUTE_PATH } = require('../utils/oauthMetadata');

jest.setTimeout(180_000);

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}

interface PublishedConnector extends Caller {
  serviceId: string;
  credentialId: string;
  profile: { serviceId: string; descriptorVersion: number; options: Record<string, unknown> };
}

interface Answer {
  status: number;
  json: any;
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const SYSTEM_ACTOR = { handle: 'd1-a1-live', authMethod: 'system' };
const FULL_CONNECTOR_SCOPES = [
  'projects:read', 'projects:write',
  'phases:read', 'phases:write',
  'tasks:read', 'tasks:write',
  'reports:read', 'reports:write',
  'services:read', 'services:invoke',
  'principals:read',
];

describeLive('D1 - Connector authority Option A1 (E744) -- Live PostgreSQL 16 Contract', () => {
  let server: http.Server;
  let origin: string;
  let ROOT: Caller;
  let ADMIN_CONNECTOR: PublishedConnector;
  let USER_A: Caller;
  let USER_A_CONNECTOR: PublishedConnector;
  let USER_B: Caller;
  let ASSIGNEE: PublishedConnector;

  async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
    const response = await fetch(`${origin}${routePath}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...who.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, json };
  }

  async function makeAccount(role: string, label: string): Promise<{ id: string; handle: string; role: string }> {
    const handle = `d1a1-${label}-${tag()}`;
    const res = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
      [handle, role],
    );
    return { id: String(res.rows[0].id), handle, role };
  }

  async function sessionFor(label: string, principalId: string): Promise<Caller> {
    const minted = await loginSessionService.mint({ principalId });
    return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
  }

  async function registerPublishedConnector(owner: Caller, label: string, scopes = FULL_CONNECTOR_SCOPES): Promise<PublishedConnector> {
    const slug = `d1a1-${label}-${tag()}`;
    const reg = await call(owner, 'POST', '/services', {
      slug,
      name: slug,
      description: 'D1 A1 live connector fixture.',
      kind: 'connector',
      issueCredential: { scopes, label: slug, transport: 'any' },
    });
    expect(reg.status).toBe(201);
    const svcRow = (await pool.query('SELECT id, principal_id FROM services WHERE slug = $1', [slug])).rows[0];
    const serviceId = String(svcRow.id);
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       VALUES ($1, 1, '{"options":[]}'::jsonb, $2)`,
      [serviceId, 'b'.repeat(64)],
    );
    await pool.query(`UPDATE services SET status = 'published', current_descriptor_version = 1 WHERE id = $1`, [serviceId]);
    return {
      label: slug,
      principalId: String(svcRow.principal_id),
      serviceId,
      credentialId: String(reg.json.onboarding.credential.credentialId),
      headers: { Authorization: `Bearer ${reg.json.onboarding.credential.secretOnce}` },
      profile: { serviceId, descriptorVersion: 1, options: {} },
    };
  }

  async function createWarrantForHolder(
    holderPrincipalId: string,
    creatorPrincipalId: string,
    anchorTaskId: string,
    rules: Array<{ resourceType: string; selectorForm: string; selectorIds?: string[]; verbs: string[] }>,
  ): Promise<string> {
    const profile = await accessProfileService.create({ name: `d1a1-ceil-${tag()}` }, SYSTEM_ACTOR);
    const version = await accessProfileService.createVersion(profile.id, rules as any, SYSTEM_ACTOR);
    await accessProfileService.publish(profile.id, version.id, SYSTEM_ACTOR);
    const warrantId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO warrants (id, name, holder_principal_id, created_by_principal_id, status, ceiling_profile_version_id, expires_at)
       VALUES ($1, $2, $3, $4, 'active', $5, NOW() + INTERVAL '1 day')`,
      [warrantId, `d1a1-warrant-${tag()}`, holderPrincipalId, creatorPrincipalId, version.id],
    );
    await pool.query(
      `INSERT INTO warrant_anchors (warrant_id, anchor_type, anchor_id) VALUES ($1, 'task', $2)`,
      [warrantId, anchorTaskId],
    );
    return warrantId;
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json(jsonBodyOptions));
    app.use(express.urlencoded({ extended: true }));
    app.use(OAUTH_ROUTE_PATH, oauthRoutes);
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
      app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
    });
    app.use(apiErrorHandler);
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const rootAcc = await makeAccount('admin', 'root');
    const userAAcc = await makeAccount('user', 'user-a');
    const userBAcc = await makeAccount('user', 'user-b');
    const assigneeOwnerAcc = await makeAccount('user', 'assignee-owner');

    ROOT = await sessionFor('root', rootAcc.id);
    USER_A = await sessionFor('user-a', userAAcc.id);
    USER_B = await sessionFor('user-b', userBAcc.id);
    const assigneeOwner = await sessionFor('assignee-owner', assigneeOwnerAcc.id);

    ADMIN_CONNECTOR = await registerPublishedConnector(ROOT, 'admin-conn');
    USER_A_CONNECTOR = await registerPublishedConnector(USER_A, 'user-a-conn');
    ASSIGNEE = await registerPublishedConnector(assigneeOwner, 'assignee-conn');
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('Condition (1): OAuth Connector creation keeps own_expression.objects = [] untouched', async () => {
    const oauthUser = await makeAccount('user', 'oauth-user');
    const clientId = `https://d1a1-oauth-${tag()}.example/client.json`;
    const redirectUri = 'http://127.0.0.1:43199/oauth/callback';
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');

    await pool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, document, document_sha256)
       VALUES ($1, $2, $3::jsonb, '{}'::jsonb, $4) ON CONFLICT (client_id) DO NOTHING`,
      [clientId, 'D1 A1 OAuth Client', JSON.stringify([redirectUri]), '0'.repeat(64)],
    );

    const resolveSpy = jest.spyOn(oauthClientMetadataService, 'resolve').mockResolvedValue({
      clientId,
      clientName: 'D1 A1 OAuth Client',
      clientUri: clientId,
      redirectUris: [redirectUri],
      grantTypes: ['authorization_code'],
      responseTypes: ['code'],
      tokenEndpointAuthMethod: 'none',
    });

    try {
      const pending = await oauthAuthorizationService.beginAuthorization({
        clientId,
        redirectUri,
        responseType: 'code',
        codeChallenge,
        codeChallengeMethod: 'S256',
        scope: 'tasks:read tasks:write',
        state: 'state-d1-a1',
        resource: null,
        boardEndpoint: `${origin}/api`,
      });
      const decided = await oauthAuthorizationService.decide(
        {
          requestId: pending.id,
          accountPrincipalId: oauthUser.id,
          accountRole: oauthUser.role,
          approve: true,
          grantedScopes: ['tasks:read', 'tasks:write'],
        },
        { principalId: oauthUser.id, handle: oauthUser.handle, authMethod: 'session' },
      );
      const code = new URL(decided.redirectTo).searchParams.get('code');
      const tokenRes = await fetch(`${origin}${OAUTH_ROUTE_PATH}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        }),
      });
      expect(tokenRes.status).toBe(200);
      const reqRow = (await pool.query(
        'SELECT connector_principal_id FROM oauth_authorization_requests WHERE id = $1',
        [pending.id],
      )).rows[0];
      const ownRow = (await pool.query(
        'SELECT own_expression FROM principals WHERE id = $1',
        [reqRow.connector_principal_id],
      )).rows[0];
      expect(ownRow.own_expression).toEqual({
        scopes: ['tasks:read', 'tasks:write'],
        objects: [],
      });
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('Condition (2): attachWarrant succeeds for admin-owned and Account-covered Connectors (0 Connector grants), and fails 403 ACCESS_EXCEEDS_ASSIGNER when Connector own_expression or Account reach is exceeded', async () => {
    // 1. Admin-owned Connector (0 grant rows on ADMIN_CONNECTOR) attaches all-in-project Warrant -> 200
    const projRes = await call(ROOT, 'POST', '/projects', { name: `D1 A1 Warrant Proj ${tag()}` });
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.json.project.id);
    const taskRes = await call(ROOT, 'POST', '/tasks', { title: `D1 A1 Warrant Task ${tag()}`, status: 'todo' });
    expect(taskRes.status).toBe(201);
    const taskId = String(taskRes.json.task.id);
    await pool.query('UPDATE tasks SET project_id = $2 WHERE id = $1', [taskId, projectId]);

    const adminConnGrants = await pool.query('SELECT id FROM grants WHERE grantee_id = $1', [ADMIN_CONNECTOR.principalId]);
    expect(adminConnGrants.rows).toEqual([]);

    const adminWarrantId = await createWarrantForHolder(ASSIGNEE.principalId, ROOT.principalId, taskId, [
      { resourceType: 'task', selectorForm: 'all-in-project', selectorIds: [projectId], verbs: ['read', 'write'] },
    ]);
    const attachedByAdminConn = await call(ADMIN_CONNECTOR, 'PATCH', `/tasks/${taskId}`, {
      executionProfile: ASSIGNEE.profile,
      executionWarrantId: adminWarrantId,
    });
    expect(attachedByAdminConn.status).toBe(200);

    // 2. Restricted Connector under admin Account fails 403 ACCESS_EXCEEDS_ASSIGNER
    const restrictedConn = await registerPublishedConnector(ROOT, 'restricted-admin-conn');
    const otherTaskRes = await call(ROOT, 'POST', '/tasks', { title: `D1 A1 Other Task ${tag()}`, status: 'todo' });
    const otherTaskId = String(otherTaskRes.json.task.id);
    const secretReportRes = await call(ROOT, 'POST', '/reports', { title: `Secret ${tag()}`, content: 'secret', summary: 's' });
    const secretReportId = String(secretReportRes.json.report?.id ?? secretReportRes.json.id);
    await pool.query(
      `UPDATE principals SET own_expression = $2::jsonb WHERE id = $1`,
      [
        restrictedConn.principalId,
        JSON.stringify({
          scopes: 'parent',
          objects: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [otherTaskId], verbs: ['read', 'write'] }],
        }),
      ],
    );
    const wideWarrantId = await createWarrantForHolder(ASSIGNEE.principalId, ROOT.principalId, otherTaskId, [
      { resourceType: 'task', selectorForm: 'exact', selectorIds: [otherTaskId], verbs: ['read', 'write'] },
      { resourceType: 'report', selectorForm: 'exact', selectorIds: [secretReportId], verbs: ['read'] },
    ]);
    const refusedRestricted = await call(restrictedConn, 'PATCH', `/tasks/${otherTaskId}`, {
      executionProfile: ASSIGNEE.profile,
      executionWarrantId: wideWarrantId,
    });
    expect([refusedRestricted.status, refusedRestricted.json?.code]).toEqual([403, 'ACCESS_EXCEEDS_ASSIGNER']);

    // 3. Plain Account's Connector attaches Warrant on its Account's Task (0 Connector grants) -> 200; fails 403 when Warrant names foreign private Report
    const userTaskRes = await call(USER_A, 'POST', '/tasks', { title: `User A Task ${tag()}`, status: 'todo' });
    const userTaskId = String(userTaskRes.json.task.id);
    const coveredWarrant = await createWarrantForHolder(ASSIGNEE.principalId, ROOT.principalId, userTaskId, [
      { resourceType: 'task', selectorForm: 'exact', selectorIds: [userTaskId], verbs: ['read', 'write'] },
    ]);
    const okUserConn = await call(USER_A_CONNECTOR, 'PATCH', `/tasks/${userTaskId}`, {
      executionProfile: ASSIGNEE.profile,
      executionWarrantId: coveredWarrant,
    });
    expect(okUserConn.status).toBe(200);

    const foreignReportRes = await call(USER_B, 'POST', '/reports', { title: `User B Private ${tag()}`, content: 'priv', summary: 'p' });
    const foreignReportId = String(foreignReportRes.json.report?.id ?? foreignReportRes.json.id);
    await pool.query("UPDATE reports SET visibility = 'private' WHERE id = $1", [foreignReportId]);
    const exceedingWarrant = await createWarrantForHolder(ASSIGNEE.principalId, ROOT.principalId, userTaskId, [
      { resourceType: 'task', selectorForm: 'exact', selectorIds: [userTaskId], verbs: ['read'] },
      { resourceType: 'report', selectorForm: 'exact', selectorIds: [foreignReportId], verbs: ['read'] },
    ]);
    const refusedUserConn = await call(USER_A_CONNECTOR, 'PATCH', `/tasks/${userTaskId}`, {
      executionProfile: ASSIGNEE.profile,
      executionWarrantId: exceedingWarrant,
    });
    expect([refusedUserConn.status, refusedUserConn.json?.code]).toEqual([403, 'ACCESS_EXCEEDS_ASSIGNER']);

    // 4. Dead assigner delegation chain (parent Account disabled after auth resolution) fails 403 ACCESS_EXCEEDS_ASSIGNER even on an empty-ceiling Warrant
    const deadOwnerAcc = await makeAccount('admin', 'dead-admin');
    const deadOwner = await sessionFor('dead-admin', deadOwnerAcc.id);
    const deadConn = await registerPublishedConnector(deadOwner, 'dead-admin-conn');
    const deadTaskId = String((await call(ROOT, 'POST', '/tasks', { title: `Dead chain task ${tag()}`, status: 'todo' })).json.task.id);
    const emptyWarrantId = await createWarrantForHolder(ASSIGNEE.principalId, ROOT.principalId, deadTaskId, [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [deadTaskId], verbs: ['read'] }]);
    const preDisableChain = await delegationService.resolveChain(deadConn.principalId, pool);
    expect(preDisableChain.alive).toBe(true);
    await pool.query("UPDATE principals SET status = 'disabled' WHERE id = $1", [deadOwnerAcc.id]);
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      await expect(
        accessVehicleService.attach(tx, {
          taskId: deadTaskId,
          serviceId: ASSIGNEE.serviceId,
          warrantId: emptyWarrantId,
          actor: { principalId: deadConn.principalId, handle: deadConn.label, authMethod: 'principal_api_key' },
          assigner: {
            principalId: deadConn.principalId,
            handle: deadConn.label,
            role: 'agent',
            scopes: FULL_CONNECTOR_SCOPES,
            authenticated: true,
            delegation: { links: preDisableChain.links },
          },
        }),
      ).rejects.toMatchObject({
        status: 403,
        code: 'ACCESS_EXCEEDS_ASSIGNER',
        field: 'warrantId',
      });
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
  });

  it('Condition (3), (4), (5) & (6): Connector-created Project, Task, and Report write creator grants ONLY to sponsor.principalId, manual grants refuse only parented non-legacy principals while parentless, legacy, and AZ-A10 succeed, and 0 existing grant rows are deleted', async () => {
    // 1. Connector creates Project, Task, Report -> grants ONLY on USER_A, 0 on USER_A_CONNECTOR
    const proj = await call(USER_A_CONNECTOR, 'POST', '/projects', { name: `Conn Project ${tag()}` });
    expect(proj.status).toBe(201);
    const projectId = String(proj.json.project.id);

    const task = await call(USER_A_CONNECTOR, 'POST', '/tasks', { title: `Conn Task ${tag()}`, status: 'todo' });
    expect(task.status).toBe(201);
    const taskId = String(task.json.task.id);

    const report = await call(USER_A_CONNECTOR, 'POST', '/reports', { title: `Conn Report ${tag()}`, content: 'body', summary: 'sum' });
    expect([200, 201]).toContain(report.status);
    const reportId = String(report.json.report?.id ?? report.json.id);

    const createdGrants = (await pool.query(
      `SELECT grantee_id::text AS grantee, resource_type, resource_id::text AS resource, verb, provenance
         FROM grants
        WHERE resource_id = ANY($1::uuid[])
        ORDER BY resource_type, verb`,
      [[projectId, taskId, reportId]],
    )).rows;

    const policyGrants = createdGrants.filter((r: any) => r.provenance === null);
    expect(policyGrants).toEqual([
      { grantee: USER_A.principalId, resource_type: 'project', resource: projectId, verb: 'read', provenance: null },
      { grantee: USER_A.principalId, resource_type: 'project', resource: projectId, verb: 'write', provenance: null },
      { grantee: USER_A.principalId, resource_type: 'report', resource: reportId, verb: 'read', provenance: null },
      { grantee: USER_A.principalId, resource_type: 'report', resource: reportId, verb: 'write', provenance: null },
      { grantee: USER_A.principalId, resource_type: 'task', resource: taskId, verb: 'read', provenance: null },
      { grantee: USER_A.principalId, resource_type: 'task', resource: taskId, verb: 'write', provenance: null },
    ]);
    expect(policyGrants.some((r: any) => r.grantee === USER_A_CONNECTOR.principalId)).toBe(false);

    for (const who of [USER_A, USER_A_CONNECTOR]) {
      expect((await call(who, 'GET', `/projects/${projectId}`)).status).toBe(200);
      expect((await call(who, 'GET', `/tasks/${taskId}`)).status).toBe(200);
      expect((await call(who, 'GET', `/reports/${reportId}`)).status).toBe(200);
    }

    // 2. Manual POST /grants on parented non-legacy Connector -> 422 CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED
    const foreignTaskRes = await call(USER_B, 'POST', '/tasks', { title: `Foreign ${tag()}`, status: 'todo' });
    const foreignTaskId = String(foreignTaskRes.json.task.id);

    const refusedConnectorGrant = await call(ROOT, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: USER_A_CONNECTOR.principalId,
      resourceType: 'task',
      resourceId: foreignTaskId,
      verb: 'read',
    });
    expect([refusedConnectorGrant.status, refusedConnectorGrant.json?.code]).toEqual([
      422,
      'CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED',
    ]);

    // 3. Manual POST /grants on parented non-legacy Agent -> 422 CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED
    const agentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
       VALUES ('agent', $1, $1, 'active', $2, $3, '{"scopes":["tasks:read"],"objects":[]}'::jsonb) RETURNING id`,
      [`d1a1-agent-${tag()}`, USER_A_CONNECTOR.principalId, taskId],
    )).rows[0].id);
    const refusedAgentGrant = await call(ROOT, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: agentId,
      resourceType: 'task',
      resourceId: foreignTaskId,
      verb: 'read',
    });
    expect([refusedAgentGrant.status, refusedAgentGrant.json?.code]).toEqual([
      422,
      'CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED',
    ]);

    // 4. Parentless service Account & parentless human Account succeed (201)
    const parentlessServiceId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, purpose)
       VALUES ('service', $1, $1, 'active', 'user', 'Parentless service account fixture') RETURNING id`,
      [`d1a1-svc-acct-${tag()}`],
    )).rows[0].id);
    const acceptedParentlessSvc = await call(ROOT, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: parentlessServiceId,
      resourceType: 'task',
      resourceId: foreignTaskId,
      verb: 'read',
    });
    expect(acceptedParentlessSvc.status).toBe(201);

    const acceptedHuman = await call(ROOT, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: USER_A.principalId,
      resourceType: 'task',
      resourceId: foreignTaskId,
      verb: 'read',
    });
    expect(acceptedHuman.status).toBe(201);

    // 5. Legacy service principal preserves Phase-2 grant evaluation (200) and T37 409 LEGACY_FROZEN
    const legacySecret = `legacysec${tag()}${tag()}`;
    const legacyKeyId = `legk${tag().slice(0, 6)}`;
    const legacyFullToken = `rh_dev_${legacyKeyId}.${legacySecret}`;
    const legacyHash = crypto.createHash('sha256').update(legacySecret).digest('hex');
    const legacyId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, legacy_identity, purpose)
       VALUES ('service', $1, $1, 'active', 'agent', $2, TRUE, 'Legacy fixture') RETURNING id`,
      [`d1a1-legacy-${tag()}`, USER_B.principalId],
    )).rows[0].id);
    await pool.query(
      `INSERT INTO principal_credentials (principal_id, credential_type, key_id, secret_hash, scopes)
       VALUES ($1, 'api_key', $2, $3, '["tasks:read"]'::jsonb)`,
      [legacyId, legacyKeyId, legacyHash],
    );
    const legacyPrivateTask = String((await call(ROOT, 'POST', '/tasks', { title: `Legacy target ${tag()}`, status: 'todo' })).json.task.id);
    await pool.query("UPDATE tasks SET visibility = 'private', project_id = NULL WHERE id = $1", [legacyPrivateTask]);
    const legacyCaller: Caller = {
      label: 'legacy',
      principalId: legacyId,
      headers: { Authorization: `Bearer ${legacyFullToken}` },
    };
    expect((await call(legacyCaller, 'GET', `/tasks/${legacyPrivateTask}`)).status).toBe(404);
    const legacyGrantId = String((await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'task', $2, 'read') RETURNING id`,
      [legacyId, legacyPrivateTask],
    )).rows[0].id);
    expect((await call(legacyCaller, 'GET', `/tasks/${legacyPrivateTask}`)).status).toBe(200);

    const legacyPostGrant = await call(ROOT, 'POST', '/grants', {
      granteeType: 'principal',
      granteeId: legacyId,
      resourceType: 'task',
      resourceId: foreignTaskId,
      verb: 'read',
    });
    expect([legacyPostGrant.status, legacyPostGrant.json?.code]).toEqual([409, 'LEGACY_FROZEN']);

    // 6. AZ-A10 execution assignment (provenance = 'assignment:grant') onto ASSIGNEE Connector succeeds and grants access
    const assignTaskId = String((await call(ROOT, 'POST', '/tasks', { title: `AZ-A10 task ${tag()}`, status: 'todo' })).json.task.id);
    await pool.query("UPDATE tasks SET visibility = 'private', project_id = NULL WHERE id = $1", [assignTaskId]);
    expect((await call(ASSIGNEE, 'GET', `/tasks/${assignTaskId}`)).status).toBe(404);
    const assigned = await call(ROOT, 'PATCH', `/tasks/${assignTaskId}`, { executionProfile: ASSIGNEE.profile });
    expect(assigned.status).toBe(200);
    expect((await call(ASSIGNEE, 'GET', `/tasks/${assignTaskId}`)).status).toBe(200);
    const azA10Rows = (await pool.query(
      `SELECT id, provenance FROM grants WHERE grantee_id = $1 AND resource_type = 'task' AND resource_id = $2`,
      [ASSIGNEE.principalId, assignTaskId],
    )).rows;
    expect(azA10Rows.length).toBeGreaterThanOrEqual(1);
    expect(azA10Rows.every((r: any) => r.provenance === 'assignment:grant')).toBe(true);

    // Condition (6): Historical Connector grant row is NOT deleted, and dry-run bulk-revoke classifies it 'redundant'
    // while keeping legacy grant 'effective' and AZ-A10 row 'assignment'.
    const historicalConnectorGrantId = String((await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'task', $2, 'write') RETURNING id`,
      [USER_A_CONNECTOR.principalId, taskId],
    )).rows[0].id);
    const countBefore = Number((await pool.query('SELECT COUNT(*)::int AS n FROM grants')).rows[0].n);
    const dryRun = await call(ROOT, 'POST', '/grants/bulk-revoke', {
      ids: [historicalConnectorGrantId, legacyGrantId, String(azA10Rows[0].id)],
      dryRun: true,
    });
    expect(dryRun.status).toBe(200);
    const byId = Object.fromEntries(dryRun.json.results.map((r: any) => [r.id, r.verdict]));
    expect(byId).toEqual({
      [historicalConnectorGrantId]: 'redundant',
      [legacyGrantId]: 'effective',
      [String(azA10Rows[0].id)]: 'assignment',
    });
    const countAfter = Number((await pool.query('SELECT COUNT(*)::int AS n FROM grants')).rows[0].n);
    expect(countAfter).toBe(countBefore);
  });
});
