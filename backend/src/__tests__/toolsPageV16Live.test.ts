import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';

const testDbUrl = process.env.RELAYHALL_TEST_DB_URL;
if (!testDbUrl) throw new Error('RELAYHALL_TEST_DB_URL is required for toolsPageV16Live; it never skips');
const parsedDbUrl = new URL(testDbUrl);
const dbName = decodeURIComponent(parsedDbUrl.pathname.slice(1));
const isSafeLocalTestDb = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname) && /test|contract|fixture/i.test(dbName);
const isCiTestDb = process.env.CI === 'true' && parsedDbUrl.hostname === 'postgres' && dbName === 'relayhall_ci';
if (!isSafeLocalTestDb && !isCiTestDb) throw new Error(`Refusing non-local/non-test DB URL: ${parsedDbUrl.hostname}/${dbName}`);
process.env.DB_HOST = parsedDbUrl.hostname;
process.env.DB_PORT = parsedDbUrl.port || '5432';
process.env.DB_USER = decodeURIComponent(parsedDbUrl.username || 'relayhall');
process.env.DB_PASSWORD = decodeURIComponent(parsedDbUrl.password || 'relayhall');
process.env.DB_NAME = dbName;
process.env.RELAYHALL_SESSIONS = 'on';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-tools-v16-live-0123456789abcdef';

import { pool } from '../db/connection';
import { authMiddleware } from '../middleware/auth';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import { apiErrorHandler } from '../utils/apiErrors';
import { jsonBodyOptions } from '../utils/jsonBodyTypes';
import { registerProtectedRoutes } from '../routeRegistry';
import authRoutes from '../routes/auth';
import { MCP_TOOLS } from '../mcp/registry';
import { TOOL_AREA_BY_NAME } from '../mcp/toolHumanMetadata';
import { loginSessionService, SESSION_COOKIE_NAME } from '../services/LoginSessionService';
import { stepUpService } from '../services/StepUpService';
import { principalService } from '../services/PrincipalService';
import { TaskManagerDB } from '../services/TaskManagerDB';
import { dispatchMcpToolCall } from '../mcp/server';
import { TOOL_AREAS, type ToolArea } from '../utils/toolAreas';
import { toolRegistryService } from '../services/ToolRegistryService';

const RUN = crypto.randomBytes(3).toString('hex');
const PFX = `tpv16_${RUN}_`;

function uid(): string {
  return crypto.randomUUID();
}

async function reqJson(
  baseUrl: string,
  headers: Record<string, string>,
  method: string,
  relPath: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${baseUrl}${relPath}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

describe('Tools Page & Area-Audience Amendment v1.6 Live PG16 Suite (E1127-E1134)', () => {
  jest.setTimeout(60_000);

  let server: http.Server;
  let baseUrl = '';

  const ADMIN = { id: uid(), headers: {} as Record<string, string> };
  const ALICE = { id: uid(), headers: {} as Record<string, string>, bearer: '' };
  const BOB = { id: uid(), headers: {} as Record<string, string> };
  const CAROL = { id: uid(), headers: {} as Record<string, string>, bearer: '' };
  const DAVE = { id: uid(), headers: {} as Record<string, string> };
  const AGENT_ID = uid();
  const AGENT_PROJ_ID = uid();
  const AGENT_TASK_ID = uid();
  const DISABLED_USER_ID = uid();
  const GRP_TOOLS_ID = uid();
  const CREATED_IDS: {
    principals: string[];
    groups: string[];
    services: string[];
    projects: string[];
    tasks: string[];
  } = {
    principals: [ADMIN.id, ALICE.id, BOB.id, CAROL.id, DAVE.id, AGENT_ID, DISABLED_USER_ID],
    groups: [GRP_TOOLS_ID],
    services: [],
    projects: [AGENT_PROJ_ID],
    tasks: [AGENT_TASK_ID],
  };

  async function seedUser(id: string, handle: string, role: string, status: 'active' | 'disabled' = 'active') {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, role, status)
       VALUES ($1::uuid, 'human', $2, $3, $4, $5)`,
      [id, `${PFX}${handle}`, `${PFX}${handle}`, role, status],
    );
  }

  async function mintSessionHeaders(principalId: string): Promise<Record<string, string>> {
    const sess = await loginSessionService.mint({
      principalId,
    });
    return { Cookie: `${SESSION_COOKIE_NAME}=${sess.token}` };
  }

  async function mintMcpBearer(ownerAccountId: string, handleSuffix: string, scopes: string[]): Promise<string> {
    const connId = uid();
    CREATED_IDS.principals.push(connId);
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ($1::uuid, 'service', $2, $3, 'active', $4::uuid, 'v1.6 live MCP proof', $5::jsonb)`,
      [connId, `${PFX}conn_${handleSuffix}`, `${PFX}conn_${handleSuffix}`, ownerAccountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    );
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES
         ('principal', $1::uuid, 'project', NULL, 'read', $2::uuid),
         ('principal', $1::uuid, 'tool', NULL, 'read', $2::uuid),
         ('principal', $1::uuid, 'service', NULL, 'read', $2::uuid)
       ON CONFLICT DO NOTHING`,
      [connId, ADMIN.id],
    );
    const issued = await principalService.issueCredential({
      principalId: connId,
      scopes,
      transport: 'any',
      label: `${PFX}mcp`,
    });
    const bearer = `Bearer ${issued.fullKey}`;
    const bootRes = await dispatchMcpToolCall('relayhall_brief_compile', { session: true }, {
      authorization: bearer,
      toolName: 'relayhall_brief_compile',
    });
    if (bootRes.isError) throw new Error(`Failed to bootstrap MCP bearer: ${JSON.stringify(bootRes)}`);
    return bearer;
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json(jsonBodyOptions));
    app.use('/auth', authRoutes);
    registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
      app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
    });
    app.use(apiErrorHandler);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    await seedUser(ADMIN.id, 'admin', 'admin');
    await seedUser(ALICE.id, 'alice', 'editor');
    await seedUser(BOB.id, 'bob', 'editor');
    await seedUser(CAROL.id, 'carol', 'user');
    await seedUser(DAVE.id, 'dave', 'viewer');
    await seedUser(DISABLED_USER_ID, 'disabled', 'user', 'disabled');

    await pool.query(
      `INSERT INTO projects (id, name, owner_principal_id, status) VALUES ($1::uuid, $2, $3::uuid, 'active')`,
      [AGENT_PROJ_ID, `${PFX}agent_proj`, ALICE.id],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, status, project_id, account_owner_principal_id)
       VALUES ($1::uuid, $2, 'todo', $3::uuid, $4::uuid)`,
      [AGENT_TASK_ID, `${PFX}agent_task`, AGENT_PROJ_ID, ALICE.id],
    );
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, role, status, parent_principal_id, bound_task_id)
       VALUES ($1::uuid, 'agent', $2, $3, 'user', 'active', $4::uuid, $5::uuid)`,
      [AGENT_ID, `${PFX}agent`, `${PFX}agent`, ALICE.id, AGENT_TASK_ID],
    );

    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, role, status)
       VALUES ($1::uuid, 'group', $2, $3, NULL, 'active')`,
      [GRP_TOOLS_ID, `group:${GRP_TOOLS_ID}`, 'Tool Crew'],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description) VALUES ($1::uuid, $2, 'v1.6 live group')
       ON CONFLICT (id) DO NOTHING`,
      [GRP_TOOLS_ID, `${PFX}Tool Crew`],
    );
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id) VALUES ($1::uuid, $2::uuid), ($1::uuid, $3::uuid)`,
      [GRP_TOOLS_ID, BOB.id, CAROL.id],
    );

    ADMIN.headers = await mintSessionHeaders(ADMIN.id);
    ALICE.headers = await mintSessionHeaders(ALICE.id);
    BOB.headers = await mintSessionHeaders(BOB.id);
    CAROL.headers = await mintSessionHeaders(CAROL.id);
    DAVE.headers = await mintSessionHeaders(DAVE.id);

    // Explicitly grant services:read + projects:read + tools:read on ALICE and BOB; CAROL has service:read + service:invoke + project:read (NO tool:read wildcard) so unshared connectors are hidden until shared!
    for (const pId of [ALICE.id, BOB.id]) {
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
         VALUES
           ('principal', $1::uuid, 'tool', NULL, 'read', $2::uuid),
           ('principal', $1::uuid, 'service', NULL, 'read', $2::uuid),
           ('principal', $1::uuid, 'service', NULL, 'invoke', $2::uuid),
           ('principal', $1::uuid, 'project', NULL, 'read', $2::uuid)
         ON CONFLICT DO NOTHING`,
        [pId, ADMIN.id],
      );
    }
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES
         ('principal', $1::uuid, 'service', NULL, 'read', $2::uuid),
         ('principal', $1::uuid, 'service', NULL, 'invoke', $2::uuid),
         ('principal', $1::uuid, 'project', NULL, 'read', $2::uuid)
       ON CONFLICT DO NOTHING`,
      [CAROL.id, ADMIN.id],
    );
    // Grant DAVE only tool:read and service:read (NO service:invoke or tool:use) to test Two-Gate check
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES
         ('principal', $1::uuid, 'tool', NULL, 'read', $2::uuid),
         ('principal', $1::uuid, 'service', NULL, 'read', $2::uuid)
       ON CONFLICT DO NOTHING`,
      [DAVE.id, ADMIN.id],
    );

    ALICE.bearer = await mintMcpBearer(ALICE.id, 'alice', ['projects:read', 'tools:read', 'services:read', 'knowledge:read']);
    CAROL.bearer = await mintMcpBearer(CAROL.id, 'carol', ['projects:read', 'tools:read', 'services:read', 'knowledge:read']);
  });

  afterAll(async () => {
    // Restore all area audiences to everyone so sibling tests are clean
    await pool.query(`UPDATE tool_area_audiences SET audience_mode = 'everyone'`).catch(() => undefined);
    await pool.query(`DELETE FROM tool_area_audience_members`).catch(() => undefined);
    await pool.query(`UPDATE tool_registry_settings SET manager_group_principal_id = NULL WHERE singleton = TRUE`).catch(() => undefined);
    if (CREATED_IDS.tasks.length) {
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [CREATED_IDS.tasks]).catch(() => undefined);
    }
    if (CREATED_IDS.projects.length) {
      await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [CREATED_IDS.projects]).catch(() => undefined);
    }
    if (CREATED_IDS.services.length) {
      await pool.query(`DELETE FROM connector_tool_shares WHERE service_id = ANY($1::uuid[])`, [CREATED_IDS.services]).catch(() => undefined);
      await pool.query(`DELETE FROM connector_tool_settings WHERE service_id = ANY($1::uuid[])`, [CREATED_IDS.services]).catch(() => undefined);
      await pool.query(`DELETE FROM services WHERE id = ANY($1::uuid[])`, [CREATED_IDS.services]).catch(() => undefined);
    }
    await pool.query(`DELETE FROM group_members WHERE group_id = $1::uuid`, [GRP_TOOLS_ID]).catch(() => undefined);
    await pool.query(`DELETE FROM groups WHERE id = $1::uuid`, [GRP_TOOLS_ID]).catch(() => undefined);
    await pool.query(`DELETE FROM grants WHERE grantee_id = ANY($1::uuid[])`, [CREATED_IDS.principals]).catch(() => undefined);
    await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [CREATED_IDS.principals]).catch(() => undefined);
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool.end().catch(() => undefined);
  });

  it('migration 212_tools_page_v1_6.sql replays cleanly, is idempotent, and rejects invalid trigger/check rows', async () => {
    const sql212 = fs.readFileSync(
      path.join(__dirname, '../migrations/212_tools_page_v1_6.sql'),
      'utf8',
    );
    // Re-running 212 SQL must be idempotent
    await expect(pool.query(sql212)).resolves.toBeDefined();

    // All 8 areas exist and default to 'everyone'
    const areasRes = await pool.query(`SELECT area, audience_mode FROM tool_area_audiences ORDER BY area`);
    expect(areasRes.rows.map((r: any) => r.area).sort()).toEqual([...TOOL_AREAS].sort());
    expect(areasRes.rows.every((r: any) => r.audience_mode === 'everyone')).toBe(true);

    // Invalid area rejected (23514 check constraint)
    await expect(
      pool.query(`INSERT INTO tool_area_audiences (area, audience_mode) VALUES ('invalid_area', 'restricted')`),
    ).rejects.toThrow();

    // Trigger rejects agent or disabled principal in tool_area_audience_members
    await expect(
      pool.query(
        `INSERT INTO tool_area_audience_members (area, subject_type, subject_id) VALUES ('knowledge', 'account', $1::uuid)`,
        [AGENT_ID],
      ),
    ).rejects.toThrow();

    await expect(
      pool.query(
        `INSERT INTO tool_area_audience_members (area, subject_type, subject_id) VALUES ('knowledge', 'account', $1::uuid)`,
        [DISABLED_USER_ID],
      ),
    ).rejects.toThrow();
  });

  it('GET /api/tools returns 8 area summaries, human metadata, MCP/CLI examples, and filter support', async () => {
    const res = await reqJson(baseUrl, ADMIN.headers, 'GET', '/tools');
    expect(res.status).toBe(200);
    expect(res.json.areas).toHaveLength(8);
    const taskList = res.json.builtins.find((b: any) => b.name === 'relayhall_task_list');
    expect(taskList).toBeDefined();
    expect(taskList.area).toBe('tasks');
    expect(typeof taskList.humanTitle).toBe('string');
    expect(taskList.humanTitle.length).toBeGreaterThan(3);
    expect(typeof taskList.cliExample).toBe('string');
    expect(typeof taskList.mcpExample).toBe('string');
    expect(taskList.audienceMode).toBe('everyone');
    expect(taskList.audienceAllowed).toBe(true);

    // Filter by area & effect
    const filtered = await reqJson(baseUrl, ADMIN.headers, 'GET', '/tools?origin=builtin_operation&area=tasks&effect=read&q=task');
    expect(filtered.status).toBe(200);
    expect(filtered.json.builtins.length).toBeGreaterThan(0);
    expect(filtered.json.builtins.every((b: any) => b.area === 'tasks' && b.effect === 'read')).toBe(true);
    expect(filtered.json.connectors).toEqual([]);

    // Detail endpoint
    const detail = await reqJson(baseUrl, ADMIN.headers, 'GET', '/tools/relayhall_task_list');
    expect(detail.status).toBe(200);
    expect(detail.json.origin).toBe('builtin_operation');
    expect(detail.json.tool.humanTitle).toBe(taskList.humanTitle);
  });

  it('enforces area audience restriction on REST AND MCP while keeping /tools anti-lockout accessible', async () => {
    // Bearer cannot update area audience (TL7)
    const bearerAttempt = await reqJson(baseUrl, { Authorization: ALICE.bearer }, 'PUT', '/tools/areas/projects/audience', {
      audienceMode: 'restricted',
      members: [{ subjectType: 'account', subjectId: ALICE.id }],
    });
    expect(bearerAttempt.status).toBe(403);
    expect(bearerAttempt.json.code).toBe('BEARER_ACT_REQUIRES_SESSION');

    // Non-admin session cannot update area audience
    const nonAdmin = await reqJson(baseUrl, BOB.headers, 'PUT', '/tools/areas/projects/audience', {
      audienceMode: 'restricted',
      members: [{ subjectType: 'account', subjectId: ALICE.id }],
    });
    expect(nonAdmin.status).toBe(403);

    // Admin restricts 'projects' area to ALICE only
    const suArea = await stepUpService.mint(ADMIN.id, 'tool.area.audience', 'projects', 'password');
    const setRes = await reqJson(baseUrl, ADMIN.headers, 'PUT', '/tools/areas/projects/audience', {
      audienceMode: 'restricted',
      members: [{ subjectType: 'account', subjectId: ALICE.id }],
      stepUpToken: suArea.token,
    });
    expect(setRes.status).toBe(200);
    expect(setRes.json.area.audienceMode).toBe('restricted');

    // REST enforcement: CAROL is blocked from /projects with 403 TOOL_AREA_RESTRICTED, ALICE passes
    const carolProjects = await reqJson(baseUrl, CAROL.headers, 'GET', '/projects');
    expect(carolProjects.status).toBe(403);
    expect(carolProjects.json.code).toBe('TOOL_AREA_RESTRICTED');

    const aliceProjects = await reqJson(baseUrl, ALICE.headers, 'GET', '/projects');
    expect(aliceProjects.status).toBe(200);

    // Anti-lockout: CAROL can still load /tools and /tools/areas
    const carolTools = await reqJson(baseUrl, CAROL.headers, 'GET', '/tools/areas');
    expect(carolTools.status).toBe(200);
    const projectsAreaSummary = carolTools.json.areas.find((a: any) => a.area === 'projects');
    expect(projectsAreaSummary.allowedForMe).toBe(false);

    // MCP enforcement: CAROL calling relayhall_project_list is refused TOOL_AREA_RESTRICTED, ALICE passes
    const carolMcp = await dispatchMcpToolCall('relayhall_project_list', {}, {
      authorization: CAROL.bearer,
      toolName: 'relayhall_project_list',
    });
    expect(carolMcp.isError).toBe(true);
    expect(carolMcp.content[0].text).toContain('TOOL_AREA_RESTRICTED');

    const aliceMcp = await dispatchMcpToolCall('relayhall_project_list', {}, {
      authorization: ALICE.bearer,
      toolName: 'relayhall_project_list',
    });
    if (aliceMcp.isError) console.error('DEBUG aliceMcp:', aliceMcp.content);
    expect(aliceMcp.isError).not.toBe(true);

    // Restore projects area to 'everyone'
    const suRestore = await stepUpService.mint(ADMIN.id, 'tool.area.audience', 'projects', 'password');
    const restoreRes = await reqJson(baseUrl, ADMIN.headers, 'PUT', '/tools/areas/projects/audience', {
      audienceMode: 'everyone',
      members: [],
      stepUpToken: suRestore.token,
    });
    expect(restoreRes.status).toBe(200);
  });

  it('guided Add tool forbids bare URLs & unsafe outbound URLs, creates Connector disabled + restricted, and enforces include-only sharing + two-gate dispatch', async () => {
    // Appoint Tool Crew (GRP_TOOLS_ID) as Tool Managers Group so BOB (member) can also guide-create & share
    const suMgr = await stepUpService.mint(ADMIN.id, 'tool.manager_group.set', 'tool-registry-settings', 'password');
    const setMgr = await reqJson(baseUrl, ADMIN.headers, 'PUT', '/tools/settings/manager-group', {
      managerGroupPrincipalId: GRP_TOOLS_ID,
      stepUpToken: suMgr.token,
    });
    expect(setMgr.status).toBe(200);

    const slug = `${PFX}conn_guided`.slice(0, 48).replace(/_/g, '-');

    // Bare URL refused 422 BARE_URL_TOOL_FORBIDDEN
    const suBare = await stepUpService.mint(BOB.id, 'tool.connector.create', 'connector-create', 'password');
    const bareRes = await reqJson(baseUrl, BOB.headers, 'POST', '/tools/connectors', {
      slug: `${slug}-bare`,
      name: 'Bare URL Tool',
      description: 'Should be refused',
      bareUrl: true,
      endpointUrl: 'https://93.184.216.34/hook',
      stepUpToken: suBare.token,
    });
    expect(bareRes.status).toBe(422);
    expect(bareRes.json.code).toBe('BARE_URL_TOOL_FORBIDDEN');

    // Loopback/metadata IP rejected 422 OUTBOUND_URL_REJECTED
    const suSsrf = await stepUpService.mint(BOB.id, 'tool.connector.create', 'connector-create', 'password');
    const ssrfRes = await reqJson(baseUrl, BOB.headers, 'POST', '/tools/connectors', {
      slug: `${slug}-ssrf`,
      name: 'SSRF Connector',
      description: 'Unsafe address',
      kind: 'connector',
      deliveryMode: 'webhook',
      endpointUrl: 'http://169.254.169.254/latest/meta-data',
      stepUpToken: suSsrf.token,
    });
    expect(ssrfRes.status).toBe(422);
    expect(ssrfRes.json.code).toBe('OUTBOUND_URL_REJECTED');

    // Valid guided Connector created by Tool Manager BOB -> arrives disabled + restricted (0 shares)
    const suCreate = await stepUpService.mint(BOB.id, 'tool.connector.create', 'connector-create', 'password');
    const createRes = await reqJson(baseUrl, BOB.headers, 'POST', '/tools/connectors', {
      slug,
      name: 'Guided Connector Tool',
      description: 'Guided tool from test',
      kind: 'connector',
      area: 'knowledge',
      deliveryMode: 'webhook',
      endpointUrl: 'https://93.184.216.34/hook',
      ownerPrincipalId: BOB.id,
      visibilityTier: 'unrestricted',
      units: [
        {
          unitRef: 'sync.notes',
          kind: 'workflow',
          title: 'Sync Knowledge Notes',
          summary: 'Synchronize notes into workspace',
          roles: ['implementer'],
        },
      ],
      stepUpToken: suCreate.token,
    });
    if (createRes.status !== 201) console.error('DEBUG createRes:', createRes.status, createRes.json);
    expect(createRes.status).toBe(201);
    const serviceId = createRes.json.connector.serviceId;
    CREATED_IDS.services.push(serviceId);
    if (createRes.json.service?.principalId) {
      CREATED_IDS.principals.push(createRes.json.service.principalId);
    }
    expect(createRes.json.connector.isEnabled).toBe(false);
    expect(createRes.json.connector.audienceMode).toBe('restricted');
    expect(createRes.json.connector.shareCount).toBe(0);
    expect(createRes.json.connector.units[0].area).toBe('knowledge');

    // Publish the underlying service so dispatch checks reach ToolRegistryService gates (not SERVICE_NOT_ACTIVE)
    await pool.query(`UPDATE services SET status = 'published' WHERE id = $1::uuid`, [serviceId]);

    // CAROL (not owner, 0 shares) CANNOT see restricted connector in GET /tools or GET /tools/:slug
    const carolList = await reqJson(baseUrl, CAROL.headers, 'GET', '/tools');
    expect(carolList.json.connectors.some((c: any) => c.serviceId === serviceId)).toBe(false);
    const carolGet = await reqJson(baseUrl, CAROL.headers, 'GET', `/tools/${slug}`);
    expect(carolGet.status).toBe(404);

    // Enable the connector (as BOB owner/Tool Manager)
    const suEnable = await stepUpService.mint(BOB.id, 'tool.connector.enable', serviceId, 'password');
    const enableRes = await reqJson(baseUrl, BOB.headers, 'POST', `/tools/connectors/${serviceId}/enable`, {
      stepUpToken: suEnable.token,
    });
    expect(enableRes.status).toBe(200);
    expect((enableRes.json.connector ?? enableRes.json.settings)?.isEnabled).toBe(true);

    // Trigger rejects agent or non-human/group in connector_tool_shares
    await expect(
      pool.query(
        `INSERT INTO connector_tool_shares (service_id, subject_type, subject_id) VALUES ($1::uuid, 'account', $2::uuid)`,
        [serviceId, AGENT_ID],
      ),
    ).rejects.toThrow();

    // Unshared CAROL attempting unit dispatch via assertConnectorRunnable (via Task creation or service helper) is refused 403 CONNECTOR_TOOL_NOT_SHARED
    await expect(
      toolRegistryService.assertConnectorRunnable(
        pool,
        { authenticated: true, principalId: CAROL.id, role: 'user', scopes: ['services:invoke', 'tool:use'], kind: 'human' } as any,
        serviceId,
        'sync.notes',
      ),
    ).rejects.toMatchObject({ code: 'CONNECTOR_TOOL_NOT_SHARED' });

    // Share connector with GRP_TOOLS_ID (contains BOB & CAROL) and DAVE
    const suShare = await stepUpService.mint(BOB.id, 'tool.connector.share', serviceId, 'password');
    const shareRes = await reqJson(baseUrl, BOB.headers, 'PUT', `/tools/connectors/${serviceId}/shares`, {
      audienceMode: 'restricted',
      shares: [
        { subjectType: 'group', subjectId: GRP_TOOLS_ID },
        { subjectType: 'account', subjectId: DAVE.id },
      ],
      stepUpToken: suShare.token,
    });
    expect(shareRes.status).toBe(200);
    expect(shareRes.json.shareCount).toBe(2);

    // Capability flags for UI (B1): ADMIN + Tool Manager BOB get viewerCanAddTools=true, non-manager editor ALICE gets false;
    // Tool Manager / owner BOB + Tool Manager CAROL (in GRP_TOOLS_ID) get canManageShares=true on GET /tools and GET /tools/:slug.
    const adminList = await reqJson(baseUrl, ADMIN.headers, 'GET', '/tools');
    expect(adminList.json.viewerCanAddTools).toBe(true);
    const aliceList = await reqJson(baseUrl, ALICE.headers, 'GET', '/tools');
    expect(aliceList.json.viewerCanAddTools).toBe(false);
    const bobList = await reqJson(baseUrl, BOB.headers, 'GET', '/tools');
    expect(bobList.json.viewerCanAddTools).toBe(true);
    expect(bobList.json.connectors.find((c: any) => c.serviceId === serviceId)?.canManageShares).toBe(true);

    // CAROL now sees it in GET /tools and passes Gate 1 + Gate 2
    const carolListAfter = await reqJson(baseUrl, CAROL.headers, 'GET', '/tools');
    expect(carolListAfter.json.viewerCanAddTools).toBe(true);
    expect(carolListAfter.json.connectors.some((c: any) => c.serviceId === serviceId && c.sharedWithMe === true && c.canManageShares === true)).toBe(true);
    const carolDetail = await reqJson(baseUrl, CAROL.headers, 'GET', `/tools/connector:${slug}:sync.notes`);
    expect(carolDetail.status).toBe(200);
    expect(carolDetail.json.connector?.canManageShares).toBe(true);
    expect(carolDetail.json.unit?.cliExample).toContain(`--service ${slug} --unit sync.notes`);
    await expect(
      toolRegistryService.assertConnectorRunnable(
        pool,
        { authenticated: true, principalId: CAROL.id, role: 'user', scopes: ['services:invoke', 'tool:use'], kind: 'human' } as any,
        serviceId,
        'sync.notes',
      ),
    ).resolves.toBeUndefined();

    // TWO-GATE INVARIANT (E1131): DAVE IS in shares, but lacks credential/permission scopes (services:invoke / tool:use) -> MUST FAIL 403 TOOL_ACCESS_DENIED!
    await expect(
      toolRegistryService.assertConnectorRunnable(
        pool,
        { authenticated: true, principalId: DAVE.id, role: 'viewer', scopes: ['tools:read', 'services:read'], kind: 'human' } as any,
        serviceId,
        'sync.notes',
      ),
    ).rejects.toMatchObject({ code: 'TOOL_ACCESS_DENIED' });

    // Reviewer note #394 #2: Connector's own service principal resolves effective person via connector_tool_settings.owner_principal_id (BOB -> in GRP_TOOLS)
    const svcPrincipalId = createRes.json.service?.principalId as string;
    if (svcPrincipalId) {
      const allowedAsSvc = await toolRegistryService.isConnectorSharedWithActor(
        pool,
        { authenticated: true, principalId: svcPrincipalId, role: 'restricted', scopes: ['services:invoke'], kind: 'service' } as any,
        serviceId,
        'restricted',
        BOB.id,
      );
      expect(allowedAsSvc).toBe(true);
    }

    // Task claim unaffected invariant (E1033 Q5): disabling the connector does NOT stop TaskManagerDB.claimTask
    const suDisable = await stepUpService.mint(BOB.id, 'tool.connector.disable', serviceId, 'password');
    await reqJson(baseUrl, BOB.headers, 'POST', `/tools/connectors/${serviceId}/disable`, {
      stepUpToken: suDisable.token,
    });
    const projId = uid();
    CREATED_IDS.projects.push(projId);
    await pool.query(
      `INSERT INTO projects (id, name, owner_principal_id, status) VALUES ($1::uuid, $2, $3::uuid, 'active')`,
      [projId, `${PFX}proj`, ADMIN.id],
    );
    const tStd = await reqJson(baseUrl, ADMIN.headers, 'POST', '/tasks', {
      title: `${PFX}claim_ok`,
      projectId: projId,
      verificationNone: true,
      autoStart: true,
      executionProfile: { serviceId, descriptorVersion: 1, options: {} },
    });
    expect(tStd.status).toBe(201);
    CREATED_IDS.tasks.push(String(tStd.json.task.id));
    const taskMgr = new TaskManagerDB();
    const claimed = await taskMgr.claimTask(String(tStd.json.task.id), svcPrincipalId || BOB.id);
    expect(claimed).toBe('claimed');
  });

  it('Permission Map handles tool-area (pre-UUID parser) and tool nodes + tool-audience edges with assigned-only concealment', async () => {
    const serviceId = CREATED_IDS.services[0];
    expect(serviceId).toBeDefined();

    // Restrict knowledge area to GRP_TOOLS_ID
    const suArea = await stepUpService.mint(ADMIN.id, 'tool.area.audience', 'knowledge', 'password');
    await reqJson(baseUrl, ADMIN.headers, 'PUT', '/tools/areas/knowledge/audience', {
      audienceMode: 'restricted',
      members: [{ subjectType: 'group', subjectId: GRP_TOOLS_ID }],
      stepUpToken: suArea.token,
    });

    // Note #1 (#394): tool-area:knowledge MUST parse without tripping UUID validation!
    const areaMapRes = await reqJson(baseUrl, ADMIN.headers, 'GET', '/access-map/neighbours?node=tool-area:knowledge');
    expect(areaMapRes.status).toBe(200);
    expect(areaMapRes.json.node?.id).toBe('tool-area:knowledge');
    expect(areaMapRes.json.edges.some((e: any) => e.kind === 'tool-audience' && e.from === `group:${GRP_TOOLS_ID}`)).toBe(true);

    // tool:<serviceId> neighbours & why from ALICE (or BOB via group)
    const toolMapRes = await reqJson(baseUrl, ADMIN.headers, 'GET', `/access-map/neighbours?node=tool:${serviceId}`);
    expect(toolMapRes.status).toBe(200);
    expect(toolMapRes.json.edges.some((e: any) => e.kind === 'tool-audience' && e.from === `group:${GRP_TOOLS_ID}`)).toBe(true);

    const whyAreaRes = await reqJson(baseUrl, ADMIN.headers, 'GET', `/access-map/why?principal=${CAROL.id}&object=tool-area:knowledge`);
    expect(whyAreaRes.status).toBe(200);
    expect(JSON.stringify(whyAreaRes.json)).toContain('tool-audience');

    const whyRes = await reqJson(baseUrl, ADMIN.headers, 'GET', `/access-map/why?principal=${BOB.id}&object=tool:${serviceId}`);
    expect(whyRes.status).toBe(200);
    expect(JSON.stringify(whyRes.json)).toContain('tool-audience');

    // Concealment: ALICE (not owner, not shared on this serviceId!) gets 404 on restricted tool:<serviceId>
    // Wait: remove ALICE's service:read so she cannot see assigned-only / restricted connector metadata via service:read
    await pool.query(`DELETE FROM grants WHERE grantee_id = $1::uuid AND resource_type IN ('service', 'tool')`, [ALICE.id]);
    const aliceHidden = await reqJson(baseUrl, ALICE.headers, 'GET', `/access-map/neighbours?node=tool:${serviceId}`);
    expect(aliceHidden.status).toBe(404);
  });

  describe('E1149 full 149-tool REST & MCP area-restriction parity, never-blocked startup/whoami, and empty audience refusal (Live PG16)', () => {
    const UID1 = '00000000-0000-4000-8000-000000000001';
const UID2 = '00000000-0000-4000-8000-000000000002';

interface BuiltinToolParityEntry {
  readonly area: ToolArea;
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly restPath: string;
  readonly mcpArgs: Record<string, unknown>;
  readonly neverBlocked?: boolean;
}

const BUILTIN_TOOL_PARITY_MATRIX: Readonly<Record<string, BuiltinToolParityEntry>> = {
  relayhall_task_native_generation: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/native-executions/generations/${UID2}`, mcpArgs: { task: UID1, action: 'read', generationId: UID2 } },
  relayhall_task_native_execution: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/native-executions`, mcpArgs: { task: UID1, action: 'list' } },
  relayhall_task_native_review: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/native-reviews`, mcpArgs: { task: UID1, action: 'list' } },
  relayhall_service_review_requests: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/review-requests`, mcpArgs: { serviceId: UID1 } },
  relayhall_blueprint_list: { area: 'blueprints', method: 'GET', restPath: '/blueprints', mcpArgs: {} },
  relayhall_blueprint_get: { area: 'blueprints', method: 'GET', restPath: `/blueprints/${UID1}`, mcpArgs: { blueprintId: UID1 } },
  relayhall_blueprint_preview: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/instantiations/preview`, mcpArgs: { blueprintId: UID1, target: { mode: 'new-project' }, parameterValues: {} } },
  relayhall_blueprint_instantiate: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/instantiations`, mcpArgs: { blueprintId: UID1, target: { mode: 'new-project' }, parameterValues: {}, idempotencyKey: 'idem-000000000001' } },
  relayhall_blueprint_setup_preview: { area: 'blueprints', method: 'POST', restPath: `/instantiations/${UID1}/setup/preview`, mcpArgs: { instantiationId: UID1, warrantId: UID2 } },
  relayhall_blueprint_setup: { area: 'blueprints', method: 'POST', restPath: `/instantiations/${UID1}/setup`, mcpArgs: { instantiationId: UID1, warrantId: UID2, tasks: [{ id: UID1, revision: 'a'.repeat(32) }], confirmationHash: 'b'.repeat(64), idempotencyKey: 'idem-000000000002' } },
  relayhall_blueprint_validate: { area: 'blueprints', method: 'POST', restPath: '/blueprints/validate', mcpArgs: { document: {} } },
  relayhall_blueprint_create: { area: 'blueprints', method: 'POST', restPath: '/blueprints', mcpArgs: { document: {} } },
  relayhall_blueprint_version_create: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/versions`, mcpArgs: { blueprintId: UID1, document: {} } },
  relayhall_blueprint_draft_edit: { area: 'blueprints', method: 'PATCH', restPath: `/blueprints/${UID1}/versions/1`, mcpArgs: { blueprintId: UID1, version: 1, document: {} } },
  relayhall_blueprint_capture: { area: 'blueprints', method: 'POST', restPath: '/blueprints/capture', mcpArgs: { phaseId: UID1 } },
  relayhall_blueprint_import: { area: 'blueprints', method: 'POST', restPath: '/blueprints/import', mcpArgs: { document: {} } },
  relayhall_blueprint_export: { area: 'blueprints', method: 'GET', restPath: `/blueprints/${UID1}/versions/1/export`, mcpArgs: { blueprintId: UID1, version: 1 } },
  relayhall_blueprint_submit: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/versions/1/submit`, mcpArgs: { blueprintId: UID1, version: 1 } },
  relayhall_blueprint_withdraw: { area: 'blueprints', method: 'POST', restPath: `/blueprints/${UID1}/versions/1/withdraw`, mcpArgs: { blueprintId: UID1, version: 1 } },
  relayhall_blueprint_ledger: { area: 'blueprints', method: 'GET', restPath: `/blueprints/${UID1}/instantiations`, mcpArgs: { blueprintId: UID1 } },
  relayhall_principal_whoami: { area: 'access', method: 'GET', restPath: '/principals/me', mcpArgs: {}, neverBlocked: true },
  relayhall_access_preview: { area: 'access', method: 'GET', restPath: '/principals/me/effective-access', mcpArgs: {} },
  relayhall_access_object_get: { area: 'access', method: 'GET', restPath: `/object-access/project/${UID1}`, mcpArgs: { objectType: 'project', objectId: UID1 } },
  relayhall_access_map_categories: { area: 'access', method: 'GET', restPath: '/access-map/categories', mcpArgs: { node: `account:${UID1}` } },
  relayhall_access_map_neighbours: { area: 'access', method: 'GET', restPath: '/access-map/neighbours', mcpArgs: { node: `account:${UID1}` } },
  relayhall_access_map_why: { area: 'access', method: 'GET', restPath: '/access-map/why', mcpArgs: { principal: UID1, object: `project:${UID2}` } },
  relayhall_access_map_path: { area: 'access', method: 'GET', restPath: '/access-map/path', mcpArgs: { from: `account:${UID1}`, to: `project:${UID2}` } },
  relayhall_access_map_requirements: { area: 'access', method: 'GET', restPath: '/access-map/requirements', mcpArgs: { principal: UID1, object: `project:${UID2}` } },
  relayhall_access_map_search: { area: 'access', method: 'GET', restPath: '/access-map/search', mcpArgs: { q: 'demo' } },
  relayhall_access_map_simulate: { area: 'access', method: 'GET', restPath: '/access-map/simulate/summary', mcpArgs: { groupId: UID1 } },
  relayhall_warrant_list: { area: 'access', method: 'GET', restPath: '/delegation/warrants', mcpArgs: {} },
  relayhall_principal_list: { area: 'access', method: 'GET', restPath: '/principals', mcpArgs: {} },
  relayhall_usage_hold_get: { area: 'telemetry', method: 'GET', restPath: '/connector-holds/self', mcpArgs: {} },
  relayhall_usage_hold_list: { area: 'telemetry', method: 'GET', restPath: '/connector-holds', mcpArgs: {} },
  relayhall_usage_quota_report: { area: 'telemetry', method: 'POST', restPath: '/telemetry/quotas', mcpArgs: { schemaVersion: 'rh.usage-quota/1', sourceProduct: 'claude-code', provider: 'anthropic', providerAccountId: 'acct-1', label: 'Fixture', observedAt: '2026-12-05T00:00:00Z', status: 'not-reported', windows: [] } },
  relayhall_usage_quota_list: { area: 'telemetry', method: 'GET', restPath: '/telemetry/quotas', mcpArgs: {} },
  // F7-QUOTA S2 (card 5908f92c): effective limits and headroom, the caller's own by default.
  relayhall_quota_get: { area: 'access', method: 'GET', restPath: '/principals/me/quotas', mcpArgs: {} },
  relayhall_action_items_list: { area: 'rest', method: 'GET', restPath: '/notifications/actions/owner', mcpArgs: {} },
  relayhall_telemetry_presence_list: { area: 'telemetry', method: 'GET', restPath: '/telemetry/presence', mcpArgs: {} },
  relayhall_telemetry_sessions_list: { area: 'telemetry', method: 'GET', restPath: '/telemetry/sessions', mcpArgs: {} },
  relayhall_telemetry_session_get: { area: 'telemetry', method: 'GET', restPath: `/telemetry/sessions/${UID1}`, mcpArgs: { sessionRef: UID1, connectorPrincipalId: UID2 } },
  relayhall_telemetry_stats_get: { area: 'telemetry', method: 'GET', restPath: '/telemetry/stats', mcpArgs: {} },
  relayhall_telemetry_series_get: { area: 'telemetry', method: 'GET', restPath: '/telemetry/stats/series', mcpArgs: {} },
  relayhall_stats_subjects_list: { area: 'telemetry', method: 'GET', restPath: '/stats/subjects', mcpArgs: {} },
  relayhall_stats_work_get: { area: 'telemetry', method: 'GET', restPath: '/stats/work', mcpArgs: {} },
  relayhall_stats_compare_get: { area: 'telemetry', method: 'GET', restPath: `/stats/compare?subject=account:${UID1}&subject=account:${UID2}`, mcpArgs: { subject: [`account:${UID1}`, `account:${UID2}`] } },
  relayhall_connector_client_get: { area: 'rest', method: 'GET', restPath: '/connectors/client/status', mcpArgs: {} },
  relayhall_task_list: { area: 'tasks', method: 'GET', restPath: '/tasks', mcpArgs: {} },
  relayhall_task_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_task_graph: { area: 'tasks', method: 'GET', restPath: '/tasks/graph', mcpArgs: {} },
  relayhall_task_create: { area: 'tasks', method: 'POST', restPath: '/tasks', mcpArgs: { title: 'Parity check task', idempotencyKey: 'idem-000000000003' } },
  relayhall_task_account_owner_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/account-owner`, mcpArgs: { task: UID1 } },
  relayhall_task_account_owner_change: { area: 'tasks', method: 'PUT', restPath: `/tasks/${UID1}/account-owner`, mcpArgs: { task: UID1, accountOwnerPrincipalId: UID2, expectedAccountOwnerPrincipalId: null, expectedUpdatedAt: '2026-11-29T00:00:00.000Z', reason: 'Parity audit' } },
  relayhall_task_update: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, title: 'Updated' } },
  relayhall_task_dependency_add: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/dependencies`, mcpArgs: { id: UID1, dependsOnId: UID2 } },
  relayhall_task_dependency_remove: { area: 'tasks', method: 'DELETE', restPath: `/tasks/${UID1}/dependencies/${UID2}`, mcpArgs: { id: UID1, dependsOnId: UID2 } },
  relayhall_task_archive: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/archive`, mcpArgs: { id: UID1 } },
  relayhall_task_archive_bulk: { area: 'tasks', method: 'POST', restPath: '/tasks/bulk-archive', mcpArgs: { taskIds: [UID1], idempotencyKey: 'idem-000000000004' } },
  relayhall_task_restore: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/unarchive`, mcpArgs: { id: UID1 } },
  relayhall_task_unarchive_bulk: { area: 'tasks', method: 'POST', restPath: '/tasks/bulk-unarchive', mcpArgs: { taskIds: [UID1], idempotencyKey: 'idem-000000000018' } },
  relayhall_task_move: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, status: 'todo' } },
  relayhall_subtask_set: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/subtasks/by-id/${UID2}/status`, mcpArgs: { task: UID1, subtaskId: 'st-1', status: 'in-progress' } },
  relayhall_subtask_create: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/subtasks`, mcpArgs: { task: UID1, text: 'Check parity', idempotencyKey: 'idem-000000000005' } },
  relayhall_subtask_reorder: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/subtasks/reorder`, mcpArgs: { task: UID1, order: ['st-1'], idempotencyKey: 'idem-000000000006' } },
  relayhall_subtask_update_text: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/subtasks/by-id/st-1/text`, mcpArgs: { task: UID1, subtaskId: 'st-1', text: 'Renamed', idempotencyKey: 'idem-000000000007' } },
  relayhall_task_stream_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/stream`, mcpArgs: { task: UID1 } },
  relayhall_task_agent_writes_list: { area: 'tasks', method: 'GET', restPath: '/tasks/agent-writes', mcpArgs: {} },
  relayhall_task_session_activity_list: { area: 'tasks', method: 'GET', restPath: '/tasks/session-activity', mcpArgs: {} },
  relayhall_task_sessions_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/sessions`, mcpArgs: { task: UID1 } },
  relayhall_task_timeline_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/timeline`, mcpArgs: { task: UID1 } },
  relayhall_task_invoker_assertion_get: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/invoker-assertion`, mcpArgs: { task: UID1 } },
  relayhall_task_stream_append: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stream`, mcpArgs: { task: UID1, content: 'Progress' } },
  relayhall_task_report_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/reports`, mcpArgs: { task: UID1 } },
  relayhall_task_report_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/reports/${UID2}`, mcpArgs: { task: UID1, reportId: UID2 } },
  relayhall_task_report_reconcile: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/report-operations/idem-000000000008`, mcpArgs: { task: UID1, idempotencyKey: 'idem-000000000008', requestHash: 'a'.repeat(64) } },
  relayhall_task_report_save: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/reports`, mcpArgs: { task: UID1, idempotencyKey: 'idem-000000000009', title: 'Report', content: 'Body' } },
  relayhall_task_finish: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/finish`, mcpArgs: { id: UID1, idempotencyKey: 'idem-000000000010', handover: 'Done' } },
  relayhall_task_reference_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/references`, mcpArgs: { task: UID1 } },
  relayhall_task_reference_create: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/references`, mcpArgs: { task: UID1, kind: 'url', targetUri: 'https://example.com' } },
  relayhall_task_report_link: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/report-links`, mcpArgs: { task: UID1, reportId: UID2 } },
  relayhall_task_report_unlink: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/report-links/${UID2}/unlink`, mcpArgs: { task: UID1, reportId: UID2, reason: 'Superseded' } },
  relayhall_task_report_links_list: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/report-links`, mcpArgs: { task: UID1 } },
  relayhall_task_success_criteria_set: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/success-criteria`, mcpArgs: { task: UID1, criteria: ['Tests pass'] } },
  relayhall_review_run: { area: 'tasks', method: 'POST', restPath: `/tasks/reviewer/${UID1}/run`, mcpArgs: { id: UID1 } },
  relayhall_review_reject: { area: 'tasks', method: 'POST', restPath: `/tasks/reviewer/${UID1}/reject`, mcpArgs: { id: UID1, reason: 'Needs fix' } },
  relayhall_review_escalate: { area: 'tasks', method: 'POST', restPath: `/tasks/reviewer/${UID1}/escalate`, mcpArgs: { id: UID1, reason: 'Blocked' } },
  relayhall_subtask_escalate: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/subtasks/by-id/st-1/escalate`, mcpArgs: { task: UID1, subtaskId: 'st-1', reason: 'Blocked' } },
  relayhall_task_roles_set: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}/roles`, mcpArgs: { task: UID1, shepherdPrincipalId: UID2 } },
  relayhall_task_rearm: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/rearm`, mcpArgs: { task: UID1 } },
  relayhall_task_guide: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stream`, mcpArgs: { task: UID1, content: 'Guidance', idempotencyKey: 'idem-000000000011' } },
  relayhall_task_review_controls_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/review-controls`, mcpArgs: { task: UID1 } },
  relayhall_task_stuck_raise: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stuck-escalations`, mcpArgs: { task: UID1, reason: 'Blocked', question: 'Access?', evidence: '403', safeNextStep: 'Retry', requestKey: 'req-example-0001' } },
  relayhall_task_stuck_respond: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/stuck-escalations/${UID2}/response`, mcpArgs: { task: UID1, escalationId: UID2, response: 'Granted', requestKey: 'req-example-0001' } },
  relayhall_task_review_allowance_extend: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/review-limit/extensions`, mcpArgs: { task: UID1, additionalAttempts: 2, reason: 'Human approved', instruction: 'Add 2 attempts', expectedLimit: 3, requestKey: 'req-example-0001' } },
  relayhall_task_resume: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/resume`, mcpArgs: { task: UID1, guidance: 'Resume', requestKey: 'req-example-0001' } },
  relayhall_task_arm: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, idempotencyKey: 'idem-000000000012' } },
  relayhall_task_park: { area: 'tasks', method: 'PATCH', restPath: `/tasks/${UID1}`, mcpArgs: { id: UID1, idempotencyKey: 'idem-000000000013' } },
  relayhall_task_claim: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/claim`, mcpArgs: { id: UID1 } },
  relayhall_task_content_consent_get: { area: 'tasks', method: 'GET', restPath: `/tasks/${UID1}/content-consent`, mcpArgs: { task: UID1 } },
  relayhall_task_release: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/release`, mcpArgs: { id: UID1 } },
  relayhall_task_recover: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/recover`, mcpArgs: { id: UID1, executionProfile: { serviceId: UID2, descriptorVersion: 1, options: {} } } },
  relayhall_lease_claim: { area: 'tasks', method: 'POST', restPath: `/tasks/orchestration/${UID1}/claim`, mcpArgs: { id: UID1 } },
  relayhall_lease_renew: { area: 'tasks', method: 'POST', restPath: `/tasks/orchestration/${UID1}/lease/${UID2}/heartbeat`, mcpArgs: { id: UID1, leaseId: UID2 } },
  relayhall_lease_release: { area: 'tasks', method: 'POST', restPath: `/tasks/orchestration/${UID1}/lease/${UID2}/release`, mcpArgs: { id: UID1, leaseId: UID2 } },
  relayhall_brief_compile: { area: 'tasks', method: 'POST', restPath: `/tasks/${UID1}/brief`, mcpArgs: { taskId: UID1 } },
  relayhall_knowledge_source_search: { area: 'knowledge', method: 'POST', restPath: '/knowledge-queries', mcpArgs: { query: 'test' } },
  relayhall_knowledge_source_get: { area: 'knowledge', method: 'GET', restPath: '/knowledge-contents', mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_note_links: { area: 'knowledge', method: 'GET', restPath: '/knowledge-contents/neighbourhood', mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_note_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-notes', mcpArgs: { source: UID1 } },
  relayhall_knowledge_note_edges: { area: 'knowledge', method: 'POST', restPath: '/knowledge-contents/edges', mcpArgs: { handles: ['h-1'] } },
  relayhall_knowledge_note_propose: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/propose', mcpArgs: { source: UID1, title: 'Note', content: 'Body' } },
  relayhall_knowledge_note_preview: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/preview', mcpArgs: { proposalId: UID1 } },
  relayhall_knowledge_note_commit: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/commit', mcpArgs: { proposalId: UID1, previewDigest: 'a'.repeat(64), expectedRevision: 'absent', idempotencyKey: 'idem-000000000014' } },
  relayhall_knowledge_document_upload: {
    area: 'knowledge',
    method: 'PUT',
    restPath: '/knowledge-writes/documents/propose',
    mcpArgs: { mediaType: 'text/plain', sha256: 'a'.repeat(64), contentBase64: 'SGVsbG8=', source: UID1 },
  },
  relayhall_knowledge_document_preview: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/preview', mcpArgs: { proposalId: UID1 } },
  relayhall_knowledge_document_commit: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/commit', mcpArgs: { proposalId: UID1, previewDigest: 'a'.repeat(64), expectedRevision: 'absent', idempotencyKey: 'idem-000000000015' } },
  relayhall_knowledge_document_retire: { area: 'knowledge', method: 'POST', restPath: '/knowledge-writes/propose', mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_document_status: { area: 'knowledge', method: 'POST', restPath: `/knowledge-sources/${UID1}/documents/status`, mcpArgs: { handle: 'h-1' } },
  relayhall_knowledge_document_resolve: { area: 'knowledge', method: 'POST', restPath: `/knowledge-sources/${UID1}/documents/resolve`, mcpArgs: { sha256: 'a'.repeat(64) } },
  relayhall_knowledge_shared_writers_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-shared-writers', mcpArgs: { source: UID1 } },
  relayhall_knowledge_access_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-access/${UID1}`, mcpArgs: { source: UID1 } },
  relayhall_knowledge_statistics_get: { area: 'knowledge', method: 'GET', restPath: '/knowledge-source-statistics', mcpArgs: {} },
  relayhall_knowledge_content_statistics_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-content-statistics/${UID1}`, mcpArgs: { source: UID1 } },
  relayhall_knowledge_source_administration_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-source-administration', mcpArgs: {} },
  relayhall_knowledge_source_registration_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-source-registrations', mcpArgs: {} },
  relayhall_knowledge_source_registration_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-registrations/${UID1}`, mcpArgs: { serviceId: UID1 } },
  relayhall_knowledge_source_return_bundle_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-registrations/${UID1}/return-bundle`, mcpArgs: { serviceId: UID1 } },
  relayhall_knowledge_source_status_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-source-status/${UID1}`, mcpArgs: { source: UID1 } },
  relayhall_report_search: { area: 'rest', method: 'GET', restPath: '/reports', mcpArgs: {} },
  relayhall_report_get: { area: 'rest', method: 'GET', restPath: `/reports/${UID1}`, mcpArgs: { reportId: UID1 } },
  relayhall_reports_access_dry_run: { area: 'rest', method: 'GET', restPath: '/reports/access-dry-run', mcpArgs: {} },
  relayhall_report_create: { area: 'rest', method: 'POST', restPath: '/reports', mcpArgs: { title: 'Report', content: 'Body' } },
  relayhall_report_update: { area: 'rest', method: 'PATCH', restPath: `/reports/${UID1}`, mcpArgs: { reportId: UID1, summary: 'Updated' } },
  relayhall_report_restore: { area: 'rest', method: 'POST', restPath: `/reports/${UID1}/restore`, mcpArgs: { reportId: UID1 } },
  relayhall_project_list: { area: 'projects', method: 'GET', restPath: '/projects', mcpArgs: {} },
  relayhall_project_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_project_create: { area: 'projects', method: 'POST', restPath: '/projects', mcpArgs: { name: 'Proj' } },
  relayhall_project_update: { area: 'projects', method: 'PATCH', restPath: `/projects/${UID1}`, mcpArgs: { id: UID1, name: 'Proj 2' } },
  relayhall_project_archive: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/archive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_project_restore: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/unarchive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_project_resource_list: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/resources`, mcpArgs: { projectId: UID1 } },
  relayhall_project_resource_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/resources/${UID2}`, mcpArgs: { projectId: UID1, resourceId: UID2 } },
  relayhall_project_resource_create: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources`, mcpArgs: { projectId: UID1, kind: 'reference', name: 'Ref', details: { url: 'https://example.com', category: 'reference' } } },
  relayhall_project_resource_update: { area: 'projects', method: 'PATCH', restPath: `/projects/${UID1}/resources/${UID2}`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32), kind: 'reference', name: 'Ref 2' } },
  relayhall_project_resource_archive: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources/${UID2}/archive`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32) } },
  relayhall_project_resource_restore: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources/${UID2}/restore`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32) } },
  relayhall_project_resource_replace: { area: 'projects', method: 'POST', restPath: `/projects/${UID1}/resources/${UID2}/replace`, mcpArgs: { projectId: UID1, resourceId: UID2, revision: 'a'.repeat(32), idempotencyKey: 'idem-000000000016', kind: 'reference', name: 'Ref 3', details: { url: 'https://example.com', category: 'reference' } } },
  relayhall_project_context_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/context`, mcpArgs: { projectId: UID1 } },
  relayhall_charter_get: { area: 'projects', method: 'GET', restPath: `/projects/${UID1}/charter`, mcpArgs: { projectId: UID1 } },
  relayhall_phase_list: { area: 'phases', method: 'GET', restPath: '/phases', mcpArgs: {} },
  relayhall_phase_get: { area: 'phases', method: 'GET', restPath: `/phases/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_phase_create: { area: 'phases', method: 'POST', restPath: '/phases', mcpArgs: { name: 'Phase 1', projectId: UID1 } },
  relayhall_phase_update: { area: 'phases', method: 'PATCH', restPath: `/phases/${UID1}`, mcpArgs: { id: UID1, revision: 'a'.repeat(32), name: 'Phase 2' } },
  relayhall_phase_archive: { area: 'phases', method: 'POST', restPath: `/phases/${UID1}/archive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_phase_restore: { area: 'phases', method: 'POST', restPath: `/phases/${UID1}/unarchive`, mcpArgs: { id: UID1, revision: 'a'.repeat(32) } },
  relayhall_phase_reorder: { area: 'phases', method: 'POST', restPath: `/projects/${UID1}/phases/reorder`, mcpArgs: { projectId: UID1, order: [UID2], idempotencyKey: 'idem-000000000017' } },
  relayhall_skill_list: { area: 'rest', method: 'GET', restPath: '/skills', mcpArgs: {} },
  relayhall_skill_get: { area: 'rest', method: 'GET', restPath: `/skills/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_skill_file_get: { area: 'rest', method: 'GET', restPath: `/skills/${UID1}/versions/1/files/raw`, mcpArgs: { skillId: UID1, path: 'scripts/run.sh' } },
  relayhall_personality_list: { area: 'rest', method: 'GET', restPath: '/personalities', mcpArgs: {} },
  relayhall_tool_list: { area: 'rest', method: 'GET', restPath: '/tools', mcpArgs: {} },
  relayhall_tool_get: { area: 'rest', method: 'GET', restPath: '/tools/relayhall_task_list', mcpArgs: { idOrSlug: 'relayhall_task_list' } },
  relayhall_service_list: { area: 'rest', method: 'GET', restPath: '/services', mcpArgs: {} },
  relayhall_service_get: { area: 'rest', method: 'GET', restPath: `/services/${UID1}`, mcpArgs: { id: UID1 } },
  relayhall_service_descriptor_get: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/descriptor`, mcpArgs: { serviceId: UID1 } },
  relayhall_service_descriptor_history: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/descriptor/history`, mcpArgs: { serviceId: UID1 } },
  relayhall_service_descriptor_diff: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/descriptor/diff`, mcpArgs: { serviceId: UID1 } },
  relayhall_connector_drift_list: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/drift`, mcpArgs: { serviceId: UID1 } },
  relayhall_connector_drift_remap_preview: { area: 'rest', method: 'POST', restPath: `/services/${UID1}/drift/remap`, mcpArgs: { serviceId: UID1, address: 'model=old', action: 'clear' } },
  relayhall_service_selectability_settings_get: { area: 'rest', method: 'GET', restPath: '/services/selectability/settings', mcpArgs: {} },
  relayhall_service_execution_choices_settings_get: { area: 'rest', method: 'GET', restPath: '/services/execution-choices/settings', mcpArgs: {} },
  relayhall_service_invoker_disclosure_get: { area: 'rest', method: 'GET', restPath: `/services/${UID1}/invoker-disclosure`, mcpArgs: { serviceId: UID1 } },
  relayhall_agent_mint: { area: 'access', method: 'POST', restPath: '/delegation/agent-mints', mcpArgs: { action: 'file', warrantId: UID1, taskId: UID2, scopes: ['tasks:read'], reason: 'Testing parity across REST and MCP' } },
  relayhall_access_request: { area: 'access', method: 'GET', restPath: '/delegation/access-requests/preview', mcpArgs: { action: 'preview' } },
  relayhall_agent_reveal: { area: 'access', method: 'POST', restPath: `/credentials/${UID1}/reveal`, mcpArgs: { credentialId: UID1 } },
  relayhall_agent_revoke: { area: 'access', method: 'POST', restPath: `/credentials/${UID1}/revoke`, mcpArgs: { credentialId: UID1 } },
  relayhall_gateway_verify_identity: { area: 'rest', method: 'POST', restPath: '/gateway/verify', mcpArgs: { platformProvider: 'slack', workspaceId: 'ws-1', externalUserId: 'u-1' } },
  relayhall_gateway_confirm_link: { area: 'rest', method: 'POST', restPath: '/gateway/verifications/confirm', mcpArgs: { challengeId: UID1, confirmCode: 'ABCD', platformProvider: 'slack', workspaceId: 'ws-1', externalUserId: 'u-1' } },
  relayhall_gateway_access_check: { area: 'rest', method: 'POST', restPath: '/gateway/access-check', mcpArgs: { oboToken: 'rhob_test' } },
  relayhall_gateway_execute: { area: 'rest', method: 'POST', restPath: '/gateway/execute', mcpArgs: { oboToken: 'rhob_test', toolName: 'relayhall_task_list', arguments: {} } },
  relayhall_identity_links_list: { area: 'access', method: 'GET', restPath: '/identity-links/platform/me', mcpArgs: {} },
  relayhall_knowledge_repository_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-repositories', mcpArgs: {} },
  relayhall_knowledge_repository_get: { area: 'knowledge', method: 'GET', restPath: `/knowledge-repositories/${UID1}`, mcpArgs: { repositoryId: UID1 } },
  relayhall_knowledge_forge_list: { area: 'knowledge', method: 'GET', restPath: '/knowledge-repositories/forge-hosts', mcpArgs: {} },
  relayhall_knowledge_forge_discover: { area: 'knowledge', method: 'POST', restPath: `/knowledge-repositories/forge-credentials/${UID1}/discover`, mcpArgs: { credentialId: UID1 } },
  relayhall_knowledge_repository_register: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { change: {}, reason: 'Register repository for CodeMap parity check' } },
  relayhall_knowledge_repository_update: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, change: {}, reason: 'Update repository for CodeMap parity check' } },
  relayhall_knowledge_repository_attach: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, change: {}, reason: 'Attach repository for CodeMap parity check' } },
  relayhall_knowledge_repository_detach: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, change: {}, reason: 'Detach repository for CodeMap parity check' } },
  relayhall_knowledge_repository_rebuild: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, reason: 'Rebuild repository for CodeMap parity check' } },
  relayhall_knowledge_repository_unregister: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, reason: 'Unregister repository for CodeMap parity check' } },
  relayhall_knowledge_repository_erase: { area: 'access', method: 'POST', restPath: '/delegation/access-requests', mcpArgs: { repositoryId: UID1, reason: 'Erase repository for CodeMap parity check' } },
  relayhall_codemap_status: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/status`, mcpArgs: { repositoryId: UID1 } },
  relayhall_codemap_search: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/search`, mcpArgs: { repositoryId: UID1, q: 'auth' } },
  relayhall_codemap_neighborhood: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/nodes/node-1/neighborhood`, mcpArgs: { repositoryId: UID1, nodeId: 'node-1' } },
  relayhall_codemap_path: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/path`, mcpArgs: { repositoryId: UID1, fromNodeId: 'n1', toNodeId: 'n2' } },
  relayhall_codemap_file: { area: 'knowledge', method: 'GET', restPath: `/code-map/repos/${UID1}/file`, mcpArgs: { repositoryId: UID1, path: 'src/index.ts' } },
};


    it('refuses empty audience with 400 EMPTY_AREA_AUDIENCE on REST and ToolRegistryService', async () => {
      const su = await stepUpService.mint(ADMIN.id, 'tool.area.audience', 'projects', 'password');
      for (const payload of [
        { audienceMode: 'restricted', members: [], stepUpToken: su.token },
        { audienceMode: 'restricted', stepUpToken: su.token },
        { audienceMode: 'restricted', members: null, stepUpToken: su.token },
      ]) {
        const res = await reqJson(baseUrl, ADMIN.headers, 'PUT', '/tools/areas/projects/audience', payload);
        expect(res.status).toBe(400);
        expect(res.json.code).toBe('EMPTY_AREA_AUDIENCE');
      }
    });

    it('enforces exact REST and MCP TOOL_AREA_RESTRICTED parity for ALL 149 built-in tools across all 8 areas', async () => {
      const mcpNames = MCP_TOOLS.map((t) => t.name).sort();
      expect(Object.keys(BUILTIN_TOOL_PARITY_MATRIX).sort()).toEqual(mcpNames);

      for (const area of TOOL_AREAS) {
        // Restrict this single area to ALICE only (CAROL excluded)
        const su = await stepUpService.mint(ADMIN.id, 'tool.area.audience', area, 'password');
        const restrictRes = await reqJson(baseUrl, ADMIN.headers, 'PUT', `/tools/areas/${area}/audience`, {
          audienceMode: 'restricted',
          members: [{ subjectType: 'account', subjectId: ALICE.id }],
          stepUpToken: su.token,
        });
        expect(restrictRes.status).toBe(200);

        const toolsInArea = MCP_TOOLS.filter((t) => TOOL_AREA_BY_NAME[t.name] === area);
        expect(toolsInArea.length).toBeGreaterThan(0);

        for (const tool of toolsInArea) {
          const entry = BUILTIN_TOOL_PARITY_MATRIX[tool.name];
          expect(entry.area).toBe(area);

          if (entry.neverBlocked) {
            const carolRest = await reqJson(baseUrl, CAROL.headers, entry.method, entry.restPath);
            expect(carolRest.status).toBe(200);
            const carolMcp = await dispatchMcpToolCall(tool.name, entry.mcpArgs, {
              authorization: CAROL.bearer,
              toolName: tool.name,
            });
            expect(carolMcp.isError).not.toBe(true);
            continue;
          }

          // CAROL (excluded) MUST be refused TOOL_AREA_RESTRICTED on BOTH REST and MCP
          const body = ['POST', 'PUT', 'PATCH'].includes(entry.method) ? {} : undefined;
          const carolRest = await reqJson(baseUrl, CAROL.headers, entry.method, entry.restPath, body);
          expect(carolRest.status).toBe(403);
          expect(carolRest.json?.code).toBe('TOOL_AREA_RESTRICTED');

          const carolMcp = await dispatchMcpToolCall(tool.name, entry.mcpArgs, {
            authorization: CAROL.bearer,
            toolName: tool.name,
          });
          expect(carolMcp.isError).toBe(true);
          expect(String((carolMcp.content[0] as any)?.text ?? '')).toContain('TOOL_AREA_RESTRICTED');

          // ALICE (included) MUST NOT be refused TOOL_AREA_RESTRICTED on REST or MCP
          const aliceRest = await reqJson(baseUrl, ALICE.headers, entry.method, entry.restPath, body);
          expect(aliceRest.json?.code).not.toBe('TOOL_AREA_RESTRICTED');

          const aliceMcp = await dispatchMcpToolCall(tool.name, entry.mcpArgs, {
            authorization: ALICE.bearer,
            toolName: tool.name,
          });
          expect(String((aliceMcp.content[0] as any)?.text ?? '')).not.toContain('TOOL_AREA_RESTRICTED');
        }

        // Restore area to everyone
        const suRestore = await stepUpService.mint(ADMIN.id, 'tool.area.audience', area, 'password');
        const restoreRes = await reqJson(baseUrl, ADMIN.headers, 'PUT', `/tools/areas/${area}/audience`, {
          audienceMode: 'everyone',
          members: [],
          stepUpToken: suRestore.token,
        });
        expect(restoreRes.status).toBe(200);
      }
    }, 120_000);

    it('never blocks session start-up (/auth/*, /principals/me/brief, session brief) or who-am-I even when ALL 8 areas are restricted', async () => {
      for (const area of TOOL_AREAS) {
        const su = await stepUpService.mint(ADMIN.id, 'tool.area.audience', area, 'password');
        const restrictRes = await reqJson(baseUrl, ADMIN.headers, 'PUT', `/tools/areas/${area}/audience`, {
          audienceMode: 'restricted',
          members: [{ subjectType: 'account', subjectId: ALICE.id }],
          stepUpToken: su.token,
        });
        expect(restrictRes.status).toBe(200);
      }

      try {
        // who-am-I: REST GET /principals/me & MCP relayhall_principal_whoami
        const meRest = await reqJson(baseUrl, CAROL.headers, 'GET', '/principals/me');
        expect(meRest.status).toBe(200);
        expect(meRest.json?.principal?.id).toBe(CAROL.id);

        const meBearerRest = await reqJson(baseUrl, { Authorization: CAROL.bearer }, 'GET', '/principals/me');
        expect(meBearerRest.status).toBe(200);

        const meMcp = await dispatchMcpToolCall('relayhall_principal_whoami', {}, {
          authorization: CAROL.bearer,
          toolName: 'relayhall_principal_whoami',
        });
        expect(meMcp.isError).not.toBe(true);

        // Session start-up / bootstrap: REST POST /principals/me/brief & MCP relayhall_brief_compile({ session: true })
        const briefRest = await reqJson(baseUrl, { Authorization: CAROL.bearer }, 'POST', '/principals/me/brief', {});
        expect(briefRest.status).toBe(200);
        expect(briefRest.json?.success).toBe(true);

        const briefMcp = await dispatchMcpToolCall('relayhall_brief_compile', { session: true }, {
          authorization: CAROL.bearer,
          toolName: 'relayhall_brief_compile',
        });
        expect(briefMcp.isError).not.toBe(true);

        // Auth startup routes (/auth/login, /auth/session) are never blocked by area restrictions
        const loginRes = await reqJson(baseUrl, {}, 'POST', '/auth/login', { password: 'wrong-password-for-test' });
        expect(loginRes.status).not.toBe(403);
        expect(loginRes.json?.code).not.toBe('TOOL_AREA_RESTRICTED');

        const sessRes = await reqJson(baseUrl, {}, 'POST', '/auth/session', { account: 'carol', password: 'wrong' });
        expect(sessRes.json?.code).not.toBe('TOOL_AREA_RESTRICTED');

        // Non-session brief altitudes ARE blocked identically on REST & MCP
        for (const [args, path] of [
          [{ taskId: UID1 }, `/tasks/${UID1}/brief`],
          [{ phaseId: UID1 }, `/phases/${UID1}/brief`],
          [{ projectId: UID1 }, `/projects/${UID1}/brief`],
        ] as Array<[Record<string, unknown>, string]>) {
          const r = await reqJson(baseUrl, CAROL.headers, 'POST', path, {});
          expect(r.status).toBe(403);
          expect(r.json?.code).toBe('TOOL_AREA_RESTRICTED');
          const m = await dispatchMcpToolCall('relayhall_brief_compile', args, {
            authorization: CAROL.bearer,
            toolName: 'relayhall_brief_compile',
          });
          expect(m.isError).toBe(true);
          expect(String((m.content[0] as any)?.text ?? '')).toContain('TOOL_AREA_RESTRICTED');
        }
      } finally {
        for (const area of TOOL_AREAS) {
          const suRestore = await stepUpService.mint(ADMIN.id, 'tool.area.audience', area, 'password');
          await reqJson(baseUrl, ADMIN.headers, 'PUT', `/tools/areas/${area}/audience`, {
            audienceMode: 'everyone',
            members: [],
            stepUpToken: suRestore.token,
          });
        }
      }
    }, 60_000);
  });
});
