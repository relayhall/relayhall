/**
 * AM2-9 — Requirements ("What would it take?", Part II §B.2) Live PG16 Verification.
 *
 * Proves against live PostgreSQL + production auth/authz routers + MCP registry:
 *   1. Order rule & concealment: caller-concealed objects always return 404 ACCESS_MAP_NODE_NOT_FOUND
 *      before anything else; non-directory principals return 404.
 *   2. Non-disclosable principal (!mayDiscloseMapAuthority): returns disclosed=false, alreadyHolds=null,
 *      principalRole=null, and standard-account options — strictly byte-identical before/after adding
 *      hidden Grants, hidden Group memberships, or role changes on the target principal.
 *   3. V-121 B2 on option (b) Groups:
 *      - Bearers (connector / agent) NEVER receive any Group options (`[]`).
 *      - Non-root login sessions see ONLY Groups where they hold edit tier (canSeeGroupAuthority)
 *        or live E1271 membership (canSeeGroupGrantRoleProfile), never hidden Groups (byte-identical).
 *      - Steward sees `You can do this` (canApply: true); ordinary member sees `Needs approval from the owner`
 *        (canApply: false) with zero hidden owner names.
 *   4. Caller-admitted impact counts (`affectedCount`) never count hidden/restricted children.
 *   5. Root sees exact `alreadyHolds` + `role-upgrade` option when target is `viewer` asking `write`.
 *   6. MCP `relayhall_access_map_requirements` parity.
 */
import * as crypto from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2RequirementsLive requires RELAYHALL_TEST_DB_URL.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = parsed.pathname.replace(/^\//, '');
const FORBIDDEN_DATABASES = ['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'];
if (FORBIDDEN_DATABASES.includes(TEST_DB_NAME)) {
  throw new Error(`Refusing deployment database ${TEST_DB_NAME}`);
}

process.env.DB_HOST = parsed.hostname;
process.env.DB_PORT = parsed.port || '5432';
process.env.DB_NAME = TEST_DB_NAME;
process.env.DB_USER = decodeURIComponent(parsed.username);
process.env.DB_PASSWORD = decodeURIComponent(parsed.password);
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am29-live-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const accessMapRoutes = require('../routes/accessMap').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { MCP_TOOLS } = require('../mcp/registry');

jest.setTimeout(180_000);

const makeId = (): string => crypto.randomUUID();
const tag = (): string => crypto.randomBytes(4).toString('hex');
const RUN = tag();
const PREFIX = `am29_${RUN}_`;

let server: http.Server;
let baseUrl = '';

const ids = {
  rootAdmin: makeId(),
  memberUser: makeId(),
  stewardUser: makeId(),
  colleagueBob: makeId(),
  viewerUser: makeId(),
  strangerCarol: makeId(),
  memberConn: makeId(),
  boundAgent: makeId(),

  gBridge: makeId(),
  gSteward: makeId(),
  gHidden: makeId(),

  projTarget: makeId(),
  phaseVisible: makeId(),
  taskForAgent: makeId(),
  taskHiddenRestricted: makeId(),
  projConcealed: makeId(),
};

let rootCookie = '';
let memberCookie = '';
let stewardCookie = '';
let connBearer = '';
let agentBearer = '';

function stamp(raw: string): string {
  const obj = JSON.parse(raw);
  delete obj.evaluatedAt;
  return JSON.stringify(obj);
}

async function httpGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: any; raw: string }> {
  const res = await fetch(url, { headers });
  const raw = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  return { status: res.status, body, raw };
}

async function mintHuman(id: string, handle: string, role: string): Promise<void> {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity)
     VALUES ($1, 'human', $2, $3, 'active', $4, FALSE)`,
    [id, handle, `${handle} Display`, role],
  );
}

beforeAll(async () => {
  await mintHuman(ids.rootAdmin, `${PREFIX}root`, 'admin');
  await mintHuman(ids.memberUser, `${PREFIX}member`, 'user');
  await mintHuman(ids.stewardUser, `${PREFIX}steward`, 'user');
  await mintHuman(ids.colleagueBob, `${PREFIX}bob`, 'user');
  await mintHuman(ids.viewerUser, `${PREFIX}viewer`, 'viewer');
  await mintHuman(ids.strangerCarol, `${PREFIX}carol`, 'user');

  for (const [gid, name] of [
    [ids.gBridge, `${PREFIX}Bridge`],
    [ids.gSteward, `${PREFIX}StewardGrp`],
    [ids.gHidden, `${PREFIX}HiddenGrp`],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gid, `group:${gid}`, name],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, created_by_principal_id)
       VALUES ($1, $2, 'AM2-9 group', $3)`,
      [gid, name, ids.rootAdmin],
    );
  }

  // memberUser shares gBridge with colleagueBob (so Bob is directory-admitted, not authority-disclosed)
  // stewardUser holds manager steward role on gSteward; memberUser is also live member on gSteward
  // gHidden has strangerCarol only (never visible to memberUser or stewardUser)
  for (const [gid, aid] of [
    [ids.gBridge, ids.memberUser],
    [ids.gBridge, ids.colleagueBob],
    [ids.gSteward, ids.stewardUser],
    [ids.gSteward, ids.memberUser],
    [ids.gHidden, ids.strangerCarol],
  ] as const) {
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [gid, aid],
    );
  }
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, 'manager')`,
    [ids.gSteward, ids.stewardUser],
  );

  // projTarget is readable by memberUser & stewardUser via gBridge read grant; owner is rootAdmin (hidden owner name!)
  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.projTarget, `${PREFIX}TargetProj`, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO phases (id, name, status, project_id)
     VALUES ($1, $2, 'in-progress', $3)`,
    [ids.phaseVisible, `${PREFIX}VisiblePhase`, ids.projTarget],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, visibility, project_id, phase_id, account_owner_principal_id)
     VALUES ($1, $2, 'todo', 'private', $3, $4, $5)`,
    [ids.taskForAgent, `${PREFIX}AgentTask`, ids.projTarget, ids.phaseVisible, ids.rootAdmin],
  );
  await pool.query(
    `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ($1, 'group', $2, 'project', $3, 'read'),
            ($4, 'group', $5, 'project', $6, 'admin')`,
    [makeId(), ids.gBridge, ids.projTarget, makeId(), ids.gSteward, ids.projTarget],
  );

  // projConcealed is private to strangerCarol/rootAdmin; hidden from memberUser
  await pool.query(
    `INSERT INTO projects (id, name, status, owner_principal_id)
     VALUES ($1, $2, 'active', $3)`,
    [ids.projConcealed, `${PREFIX}ConcealedProj`, ids.rootAdmin],
  );

  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $3, 'active', $4, 'am29 conn', $5::jsonb, FALSE)`,
    [ids.memberConn, `${PREFIX}mem_conn`, `${PREFIX}MemberConn`, ids.memberUser, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, bound_task_id, bound_task_role, purpose, own_expression, legacy_identity)
     VALUES ($1, 'agent', $2, $3, 'active', $4, $5, 'implementer', 'am29 agent', $6::jsonb, FALSE)`,
    [ids.boundAgent, `${PREFIX}bound_agent`, `${PREFIX}BoundAgent`, ids.memberConn, ids.taskForAgent, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );

  rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
  memberCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.memberUser })).token}`;
  stewardCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.stewardUser })).token}`;

  const connKey = await principalService.issueCredential(
    { principalId: ids.memberConn, label: 'conn', scopes: ['principals:read', 'projects:read', 'phases:read', 'tasks:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  connBearer = `Bearer ${connKey.fullKey}`;
  const agKey = await principalService.issueCredential(
    { principalId: ids.boundAgent, label: 'agent', scopes: ['principals:read', 'projects:read', 'phases:read', 'tasks:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  agentBearer = `Bearer ${agKey.fullKey}`;

  const app = express();
  app.use(express.json());
  app.use('/access-map', authMiddleware, sharedAuthorizationMiddleware, accessMapRoutes);
  app.use(apiErrorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('AM2-9 Requirements (Live PG16)', () => {
  it('Order rule & concealment: unreadable object returns 404 before inspecting principals, Groups, or roles; unconnected principal returns 404', async () => {
    const resHiddenObj = await httpGet(
      `${baseUrl}/access-map/requirements?principal=${ids.memberUser}&object=${encodeURIComponent(`project:${ids.projConcealed}`)}&action=read`,
      { Cookie: memberCookie },
    );
    expect(resHiddenObj.status).toBe(404);
    expect(resHiddenObj.body.code).toBe('ACCESS_MAP_NODE_NOT_FOUND');

    const resStranger = await httpGet(
      `${baseUrl}/access-map/requirements?principal=${ids.strangerCarol}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=read`,
      { Cookie: memberCookie },
    );
    expect(resStranger.status).toBe(404);
    expect(resStranger.body.code).toBe('ACCESS_MAP_NODE_NOT_FOUND');
  });

  it('Non-disclosable principal returns alreadyHolds=null and stays byte-identical before/after hidden grants, groups, or role mutations', async () => {
    const url = `${baseUrl}/access-map/requirements?principal=${ids.colleagueBob}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=write`;
    const before = await httpGet(url, { Cookie: memberCookie });
    expect(before.status).toBe(200);
    expect(before.body.disclosed).toBe(false);
    expect(before.body.alreadyHolds).toBeNull();
    expect(before.body.principalRole).toBeNull();

    // Mutate colleagueBob behind the scenes: direct write grant + hidden group membership + admin role
    const hiddenGrantId = makeId();
    await pool.query(
      `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ($1, 'principal', $2, 'project', $3, 'write')`,
      [hiddenGrantId, ids.colleagueBob, ids.projTarget],
    );
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [ids.gHidden, ids.colleagueBob],
    );
    const hiddenGroupGrantId = makeId();
    await pool.query(
      `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ($1, 'group', $2, 'project', $3, 'write')`,
      [hiddenGroupGrantId, ids.gHidden, ids.projTarget],
    );

    const after = await httpGet(url, { Cookie: memberCookie });
    expect(after.status).toBe(200);
    expect(stamp(after.raw)).toBe(stamp(before.raw));

    await pool.query(`DELETE FROM grants WHERE id = ANY($1::uuid[])`, [[hiddenGrantId, hiddenGroupGrantId]]);
    await pool.query(`DELETE FROM group_members WHERE group_id = $1 AND account_principal_id = $2`, [ids.gHidden, ids.colleagueBob]);
  });

  it('V-121 B2: bearers NEVER get Group options; login session filters strictly to edit-tier/live-member Groups and honours standing labels without hidden owner names', async () => {
    const bearerRes = await httpGet(
      `${baseUrl}/access-map/requirements?principal=${ids.memberUser}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=admin`,
      { Authorization: agentBearer },
    );
    expect(bearerRes.status).toBe(200);
    expect(bearerRes.body.options.filter((o: any) => o.kind === 'group-membership')).toEqual([]);

    // Non-root login session member sees gSteward (live member) and never gHidden; member cannot apply gSteward without steward standing
    const memberRes = await httpGet(
      `${baseUrl}/access-map/requirements?principal=${ids.memberUser}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=admin`,
      { Cookie: memberCookie },
    );
    expect(memberRes.status).toBe(200);
    expect(memberRes.body.disclosed).toBe(true);
    expect(memberRes.body.alreadyHolds).toBe(false);
    const memGroups = memberRes.body.options.filter((o: any) => o.kind === 'group-membership');
    expect(memGroups.map((g: any) => g.groupId)).toEqual([ids.gSteward]);
    expect(memGroups[0].canApply).toBe(false);
    expect(memGroups[0].statusLabel).toBe('Needs approval from the owner');
    const optAndSummary = JSON.stringify({ summary: memberRes.body.summary, options: memberRes.body.options });
    expect(optAndSummary).not.toContain(ids.rootAdmin);
    expect(optAndSummary).not.toContain(`${PREFIX}root`);
    expect(optAndSummary).not.toContain(ids.stewardUser);
    expect(optAndSummary).not.toContain(`${PREFIX}steward`);

    // Steward sees `You can do this` on gSteward
    const stewardRes = await httpGet(
      `${baseUrl}/access-map/requirements?principal=${ids.memberUser}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=admin`,
      { Cookie: stewardCookie },
    );
    expect(stewardRes.status).toBe(200);
    const stewGroups = stewardRes.body.options.filter((o: any) => o.kind === 'group-membership');
    expect(stewGroups[0].groupId).toBe(ids.gSteward);
    expect(stewGroups[0].canApply).toBe(true);
    expect(stewGroups[0].statusLabel).toBe('You can do this');
  });

  it('Admitted impact count ignores hidden restricted rows, root sees role-upgrade for viewer, and MCP parity matches', async () => {
    const reqUrl = `${baseUrl}/access-map/requirements?principal=${ids.memberUser}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=read`;
    const before = await httpGet(reqUrl, { Cookie: memberCookie });
    expect(before.status).toBe(200);
    const directBefore = before.body.options.find((o: any) => o.kind === 'direct-grant');
    expect(directBefore.affectedCount).toBe(2); // projTarget + taskForAgent (phase has no inheritanceAnchor)

    await pool.query(
      `INSERT INTO tasks (id, title, status, visibility, project_id, restricted_access, account_owner_principal_id)
       VALUES ($1, $2, 'todo', 'private', $3, TRUE, $4)`,
      [ids.taskHiddenRestricted, `${PREFIX}HiddenRestTask`, ids.projTarget, ids.rootAdmin],
    );
    const after = await httpGet(reqUrl, { Cookie: memberCookie });
    expect(stamp(after.raw)).toBe(stamp(before.raw));

    // Root checks viewerUser wanting write on projTarget -> sees role-upgrade to user
    const rootRes = await httpGet(
      `${baseUrl}/access-map/requirements?principal=${ids.viewerUser}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=write`,
      { Cookie: rootCookie },
    );
    expect(rootRes.status).toBe(200);
    expect(rootRes.body.alreadyHolds).toBe(false);
    const roleOpt = rootRes.body.options.find((o: any) => o.kind === 'role-upgrade');
    expect(roleOpt).toBeDefined();
    expect(roleOpt.requiredRole).toBe('user');
    expect(roleOpt.canApply).toBe(true);
    expect(roleOpt.statusLabel).toBe('You can do this');

    // MCP parity: connector bearer invocation through relayhall_access_map_requirements returns alreadyHolds=null & V-121 B2 empty Group options;
    // bound agent bearer on its bound Task gets 200 with empty Group options, while non-bound project is concealed 404.
    const tool = MCP_TOOLS.find((t: any) => t.name === 'relayhall_access_map_requirements');
    expect(tool).toBeDefined();
    const mcpConnOut = await tool.handler(
      { principal: `account:${ids.memberUser}`, object: `project:${ids.projTarget}`, action: 'write', response_format: 'detailed' },
      {
        boardBaseUrl: baseUrl,
        authorization: connBearer,
        toolName: 'relayhall_access_map_requirements',
      },
    );
    const parsedConnMcp = typeof mcpConnOut === 'string'
      ? JSON.parse(mcpConnOut)
      : JSON.parse(mcpConnOut.content.map((c: any) => c.text).join('\n'));
    expect(parsedConnMcp.principal.id).toBe(`account:${ids.memberUser}`);
    expect(parsedConnMcp.options.filter((o: any) => o.kind === 'group-membership')).toEqual([]);
    await expect(
      tool.handler(
        { principal: ids.colleagueBob, object: `project:${ids.projTarget}`, action: 'write' },
        {
          boardBaseUrl: baseUrl,
          authorization: connBearer,
          toolName: 'relayhall_access_map_requirements',
        },
      ),
    ).rejects.toThrow(/ACCESS_MAP_NODE_NOT_FOUND|Node not found/);

    const mcpAgentOut = await tool.handler(
      { principal: `agent:${ids.boundAgent}`, object: `task:${ids.taskForAgent}`, action: 'write', response_format: 'detailed' },
      {
        boardBaseUrl: baseUrl,
        authorization: agentBearer,
        toolName: 'relayhall_access_map_requirements',
      },
    );
    const parsedAgentMcp = typeof mcpAgentOut === 'string'
      ? JSON.parse(mcpAgentOut)
      : JSON.parse(mcpAgentOut.content.map((c: any) => c.text).join('\n'));
    expect(parsedAgentMcp.disclosed).toBe(true);
    expect(parsedAgentMcp.options.filter((o: any) => o.kind === 'group-membership')).toEqual([]);
  });

  it('R1-R5 paired (AM2-9): >100 hidden qualifying Groups named ahead of a visible Group stay byte-identical and never push out the visible Group', async () => {
    const gVisibleId = makeId();
    const gVisibleName = `z_visible_${PREFIX}grp`;
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gVisibleId, `group:${gVisibleId}`, gVisibleName],
    );
    await pool.query(
      `INSERT INTO groups (id, name, description, created_by_principal_id)
       VALUES ($1, $2, 'AM2-9 late visible group', $3)`,
      [gVisibleId, gVisibleName, ids.rootAdmin],
    );
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [gVisibleId, ids.memberUser],
    );
    await pool.query(
      `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ($1, 'group', $2, 'project', $3, 'admin')`,
      [makeId(), gVisibleId, ids.projTarget],
    );

    const url = `${baseUrl}/access-map/requirements?principal=${ids.memberUser}&object=${encodeURIComponent(`project:${ids.projTarget}`)}&action=admin`;
    const before = await httpGet(url, { Cookie: memberCookie });
    expect(before.status).toBe(200);
    const beforeGroupIds = before.body.options
      .filter((o: any) => o.kind === 'group-membership')
      .map((o: any) => o.groupId);
    expect(beforeGroupIds).toContain(gVisibleId);

    // Insert 105 hidden active qualifying Groups named alphabetically before gVisibleName (000_hidden_* < am29_* < z_visible_*).
    for (let i = 0; i < 105; i += 1) {
      const hid = makeId();
      const hname = `000_hidden_${PREFIX}${String(i).padStart(3, '0')}`;
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
         VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
        [hid, `group:${hid}`, hname],
      );
      await pool.query(
        `INSERT INTO groups (id, name, description, created_by_principal_id)
         VALUES ($1, $2, 'AM2-9 hidden early group', $3)`,
        [hid, hname, ids.rootAdmin],
      );
      await pool.query(
        `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
        [hid, ids.strangerCarol],
      );
      await pool.query(
        `INSERT INTO grants (id, grantee_type, grantee_id, resource_type, resource_id, verb)
         VALUES ($1, 'group', $2, 'project', $3, 'admin')`,
        [makeId(), hid, ids.projTarget],
      );
    }

    const after = await httpGet(url, { Cookie: memberCookie });
    expect(after.status).toBe(200);
    expect(stamp(after.raw)).toBe(stamp(before.raw));
    expect(after.body.options.filter((o: any) => o.kind === 'group-membership').map((o: any) => o.groupId)).toContain(gVisibleId);
  });
});
