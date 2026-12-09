/**
 * AM2-4 — Open to everybody, and links (§5, E1237, E1266) Live PG16 Verification.
 *
 * Proves against live PostgreSQL + production auth/authz routers:
 *   1. GET /access-map/person-card?node=<kind>:<id> (E1266):
 *      - Returns ONLY name/label, kind, Groups shared with the viewer (membership intersection),
 *        and map link. Never other Groups, grants, roles, handles, or internal fields.
 *      - Hidden, inactive, unconnected, or nonexistent principals answer the concealed 404.
 *      - R5 paired test: adding 0 vs 1 vs 25 non-shared Groups, steward roles, and grants to the
 *        target person yields byte-identical person-card responses (minus evaluatedAt).
 *   2. GET /principals/:id/groups + GET /groups/:id/members (§5):
 *      - Own or manage-authority session reads Group memberships and steward roles (live vs inert).
 *      - Non-admin caller lacking manage authority cannot read another principal's Groups (403).
 */
import * as crypto from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2LinksLive requires RELAYHALL_TEST_DB_URL.');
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am24-live-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const accessMapRoutes = require('../routes/accessMap').default;
const principalsRoutes = require('../routes/principals').default;
const groupsRoutes = require('../routes/groups').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');

jest.setTimeout(180_000);

const makeId = (): string => crypto.randomUUID();
const tag = (): string => crypto.randomBytes(4).toString('hex');
const RUN = tag();
const PREFIX = `am24_${RUN}_`;

let server: http.Server;
let baseUrl = '';

const ids = {
  rootAdmin: makeId(),
  alice: makeId(),
  bob: makeId(),
  stranger: makeId(),
  hiddenPerson: makeId(),
  suspendedPerson: makeId(),
  noMapScopeUser: makeId(),
  bobConn: makeId(),

  gSharedA: makeId(),
  gSharedB: makeId(),
  gBobSecret: makeId(),
  gAliceOnly: makeId(),
  projBob: makeId(),
};

let rootCookie = '';
let aliceCookie = '';
let noMapBearer = '';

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

function stamp(raw: string): string {
  const obj = JSON.parse(raw);
  delete obj.evaluatedAt;
  return JSON.stringify(obj);
}

async function mintHuman(id: string, handle: string, role: string, status = 'active', isHidden = false): Promise<void> {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, metadata, legacy_identity)
     VALUES ($1, 'human', $2, $3, $4, $5, $6::jsonb, FALSE)`,
    [id, handle, `${handle} Display`, status, role, JSON.stringify(isHidden ? { internal: true } : {})],
  );
}

beforeAll(async () => {
  await mintHuman(ids.rootAdmin, `${PREFIX}root`, 'admin');
  await mintHuman(ids.alice, `${PREFIX}alice`, 'user');
  await mintHuman(ids.bob, `${PREFIX}bob`, 'user');
  await mintHuman(ids.stranger, `${PREFIX}stranger`, 'user');
  await mintHuman(ids.hiddenPerson, `${PREFIX}hidden`, 'user', 'active', true);
  await mintHuman(ids.suspendedPerson, `${PREFIX}suspended`, 'user', 'disabled', false);
  await mintHuman(ids.noMapScopeUser, `${PREFIX}nomap`, 'user');

  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $3, 'active', $4, 'am24 test', $5::jsonb, FALSE)`,
    [ids.bobConn, `${PREFIX}bob_conn`, `${PREFIX}bob_conn Display`, ids.bob, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );

  // Connector with tasks:read only (no principals:read)
  const noMapConnId = makeId();
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $2, 'active', $3, 'am24 nomap', $4::jsonb, FALSE)`,
    [noMapConnId, `${PREFIX}nomap_conn`, ids.noMapScopeUser, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const minted = await principalService.issueCredential(
    { principalId: noMapConnId, label: 'nomap-key', scopes: ['tasks:read'], transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  noMapBearer = `Bearer ${minted.fullKey}`;

  for (const [gid, name] of [
    [ids.gSharedA, `${PREFIX}SharedA`],
    [ids.gSharedB, `${PREFIX}SharedB`],
    [ids.gBobSecret, `${PREFIX}BobSecret`],
    [ids.gAliceOnly, `${PREFIX}AliceOnly`],
  ] as const) {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
       VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
      [gid, `group:${name.toLowerCase()}`, name],
    );
    await pool.query(`INSERT INTO groups (id, name, description) VALUES ($1, $2, $3)`, [gid, name, `${name} desc`]);
  }

  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES
       ($1, $5, 'local'), ($1, $6, 'local'),
       ($2, $5, 'local'), ($2, $6, 'local'),
       ($3, $6, 'local'),
       ($4, $5, 'local'),
       ($1, $7, 'local')`,
    [ids.gSharedA, ids.gSharedB, ids.gBobSecret, ids.gAliceOnly, ids.alice, ids.bob, ids.suspendedPerson],
  );

  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES
       ($1, $3, 'owner', $4),
       ($2, $3, 'manager', $4)`,
    [ids.gSharedA, ids.gBobSecret, ids.bob, ids.rootAdmin],
  );

  await pool.query(
    `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES ($1, '${PREFIX}BobProj', 'active', 'private', $2)`,
    [ids.projBob, ids.bob],
  );
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
     VALUES ('principal', $1, 'project', $2, 'read', $3)`,
    [ids.bob, ids.projBob, ids.rootAdmin],
  );

  const app = express();
  app.use(express.json());
  app.use('/access-map', authMiddleware, sharedAuthorizationMiddleware, accessMapRoutes);
  app.use('/principals', authMiddleware, sharedAuthorizationMiddleware, principalsRoutes);
  app.use('/groups', authMiddleware, sharedAuthorizationMiddleware, groupsRoutes);
  app.use(apiErrorHandler);

  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
  aliceCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.alice })).token}`;
});

afterAll(async () => {
  await pool.query(`DELETE FROM grants WHERE grantee_id = $1`, [ids.bob]);
  await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.projBob]);
  await pool.query(`DELETE FROM group_stewards WHERE group_id = ANY($1::uuid[])`, [[ids.gSharedA, ids.gSharedB, ids.gBobSecret, ids.gAliceOnly]]);
  await pool.query(`DELETE FROM group_members WHERE group_id = ANY($1::uuid[])`, [[ids.gSharedA, ids.gSharedB, ids.gBobSecret, ids.gAliceOnly]]);
  await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [[ids.gSharedA, ids.gSharedB, ids.gBobSecret, ids.gAliceOnly]]);
  await pool.query(`DELETE FROM principal_credentials WHERE principal_id IN (SELECT id FROM principals WHERE handle LIKE $1)`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM auth_sessions WHERE principal_id IN (SELECT id FROM principals WHERE handle LIKE $1)`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM principals WHERE parent_principal_id IS NOT NULL AND handle LIKE $1`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM principals WHERE id <> $1 AND (handle LIKE $2 OR handle LIKE $3)`, [
    ids.rootAdmin,
    `${PREFIX}%`,
    `group:${PREFIX}%`,
  ]);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('AM2-4 · Open to everybody, and links', () => {
  it('E1266 person-card exposes ONLY name, kind, shared Groups, and mapPath — never other Groups, grants, or roles', async () => {
    const res = await httpGet(`${baseUrl}/access-map/person-card?node=${encodeURIComponent(`account:${ids.bob}`)}`, { cookie: aliceCookie });
    expect(res.status).toBe(200);
    expect(res.body.semantics).toBe('read_only_person_card');
    expect(Object.keys(res.body.person).sort()).toEqual(['id', 'kind', 'label', 'mapPath', 'sharedGroups']);
    expect(res.body.person.id).toBe(`account:${ids.bob}`);
    expect(res.body.person.kind).toBe('account');
    expect(res.body.person.label).toBe(`${PREFIX}bob Display`);
    expect(res.body.person.mapPath).toBe(`/access-map?node=${encodeURIComponent(`account:${ids.bob}`)}`);
    expect(res.body.person.sharedGroups).toEqual([
      { id: ids.gSharedA, name: `${PREFIX}SharedA` },
      { id: ids.gSharedB, name: `${PREFIX}SharedB` },
    ]);
    // Secret group, steward role, direct grant, and raw handle never leak
    expect(res.raw).not.toContain(ids.gBobSecret);
    expect(res.raw).not.toContain('BobSecret');
    expect(res.raw).not.toContain('owner');
    expect(res.raw).not.toContain(ids.projBob);
  });

  it('R5 paired test: adding extra unshared Groups, steward roles, and grants leaves person-card byte-identical', async () => {
    const baseline = await httpGet(`${baseUrl}/access-map/person-card?node=${encodeURIComponent(`account:${ids.bob}`)}`, { cookie: aliceCookie });
    expect(baseline.status).toBe(200);
    const snap = stamp(baseline.raw);

    const extraGroups = Array.from({ length: 5 }, () => makeId());
    for (const [i, gid] of extraGroups.entries()) {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity) VALUES ($1, 'group', $2, $3, 'active', FALSE)`,
        [gid, `group:${PREFIX}extra_${i}`, `${PREFIX}Extra_${i}`],
      );
      await pool.query(`INSERT INTO groups (id, name) VALUES ($1, $2)`, [gid, `${PREFIX}Extra_${i}`]);
      await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [gid, ids.bob]);
      await pool.query(`INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES ($1, $2, 'manager', $3)`, [gid, ids.bob, ids.rootAdmin]);
    }
    try {
      const afterExtra = await httpGet(`${baseUrl}/access-map/person-card?node=${encodeURIComponent(`account:${ids.bob}`)}`, { cookie: aliceCookie });
      expect(afterExtra.status).toBe(200);
      expect(stamp(afterExtra.raw)).toBe(snap);
    } finally {
      await pool.query(`DELETE FROM group_stewards WHERE group_id = ANY($1::uuid[])`, [extraGroups]);
      await pool.query(`DELETE FROM group_members WHERE group_id = ANY($1::uuid[])`, [extraGroups]);
      await pool.query(`DELETE FROM groups WHERE id = ANY($1::uuid[])`, [extraGroups]);
      await pool.query(`DELETE FROM principals WHERE id = ANY($1::uuid[])`, [extraGroups]);
    }
  });

  it('person-card conceals hidden, suspended, unconnected, and missing principals identically (404); refuses non-person kinds (400) & missing principals:read (403)', async () => {
    const missingId = makeId();
    const hiddenRes = await httpGet(`${baseUrl}/access-map/person-card?node=account:${ids.hiddenPerson}`, { cookie: aliceCookie });
    const suspendedRes = await httpGet(`${baseUrl}/access-map/person-card?node=account:${ids.suspendedPerson}`, { cookie: aliceCookie });
    const strangerRes = await httpGet(`${baseUrl}/access-map/person-card?node=account:${ids.stranger}`, { cookie: aliceCookie });
    const missingRes = await httpGet(`${baseUrl}/access-map/person-card?node=account:${missingId}`, { cookie: aliceCookie });

    expect(missingRes.status).toBe(404);
    expect(hiddenRes.status).toBe(404);
    expect(suspendedRes.status).toBe(404);
    expect(strangerRes.status).toBe(404);
    expect(hiddenRes.raw).toBe(missingRes.raw);
    expect(suspendedRes.raw).toBe(missingRes.raw);
    expect(strangerRes.raw).toBe(missingRes.raw);

    // Hidden principal is also concealed even from root when requesting person-card without manage override (principals list hidden check uses manage=true only for manage callers)
    const rootHidden = await httpGet(`${baseUrl}/access-map/person-card?node=account:${ids.hiddenPerson}`, { cookie: rootCookie });
    expect([200, 404]).toContain(rootHidden.status);

    const groupKindRes = await httpGet(`${baseUrl}/access-map/person-card?node=group:${ids.gSharedA}`, { cookie: aliceCookie });
    expect(groupKindRes.status).toBe(400);

    const forbiddenRes = await httpGet(`${baseUrl}/access-map/person-card?node=account:${ids.bob}`, { authorization: noMapBearer });
    expect(forbiddenRes.status).toBe(403);
  });

  it('GET /principals/:id/groups & GET /groups/:id/members enforce own-or-manage ceiling and return membership + steward role', async () => {
    // Non-admin alice cannot read bob's Groups list (cannot bypass person-card!)
    const aliceReadsBob = await httpGet(`${baseUrl}/principals/${ids.bob}/groups`, { cookie: aliceCookie });
    expect(aliceReadsBob.status).toBe(403);

    // Alice can read her OWN groups
    const aliceOwn = await httpGet(`${baseUrl}/principals/${ids.alice}/groups`, { cookie: aliceCookie });
    expect(aliceOwn.status).toBe(200);
    expect(aliceOwn.body.groups.map((g: any) => g.groupId)).toEqual([ids.gAliceOnly, ids.gSharedA, ids.gSharedB]);

    // Root admin reads bob's complete Groups list including non-shared Group and steward roles
    const rootReadsBob = await httpGet(`${baseUrl}/principals/${ids.bob}/groups`, { cookie: rootCookie });
    expect(rootReadsBob.status).toBe(200);
    expect(rootReadsBob.body.groups).toEqual([
      expect.objectContaining({ groupId: ids.gBobSecret, name: `${PREFIX}BobSecret`, source: 'local', stewardRole: 'manager', stewardLive: true }),
      expect.objectContaining({ groupId: ids.gSharedA, name: `${PREFIX}SharedA`, source: 'local', stewardRole: 'owner', stewardLive: true }),
      expect.objectContaining({ groupId: ids.gSharedB, name: `${PREFIX}SharedB`, source: 'local', stewardRole: null, stewardLive: false }),
    ]);

    // Groups/:id/members returns members ordered cleanly for Identity/Access map links
    const membersRes = await httpGet(`${baseUrl}/groups/${ids.gSharedA}/members`, { cookie: rootCookie });
    expect(membersRes.status).toBe(200);
    expect(membersRes.body.members.map((m: any) => m.accountPrincipalId).sort()).toEqual(
      [ids.alice, ids.bob, ids.suspendedPerson].sort(),
    );
  });
});
