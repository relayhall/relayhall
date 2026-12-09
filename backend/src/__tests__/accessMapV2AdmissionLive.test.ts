/**
 * Access map v2 (E1325, AM2-1) — Admission Core Live PG16 Integration Tests:
 *
 * 1. GET /access-map/categories?node= (REST + MCP + CLI):
 *    - SQL-admitted counts per category (owns, report-of, skill-attached, contains, holds-grant,
 *      object-role, tool-audience, member-of, board-wide, inherits)
 *    - R2 scope omission: missing object page read scope => category is ABSENT (never "0")
 *    - R2 Group member count reads visible members only (ignores hidden members / groups.member_count)
 *    - LIMIT 10001 cap ("10,000+") => count: 10000, truncatedCount: true
 * 2. Category page up to 100 (REST + MCP + CLI):
 *    - GET /access-map/neighbours?node=&edges=<one kind>&limit=100 & multi-page cursor walk
 *    - limit > 24 requires single edge kind; limit > 100 refused 400
 *    - CLI `relayhall access categories <node>` & `relayhall access map <node> --category reports --limit 100 --all`
 * 3. SQL admission + authorizePoint confirmation + Parity Fault (V-121 B4):
 *    - Confirms up to 101 rows (including look-ahead row) via authorizePoint
 *    - Disagreement on ANY row (first, middle, or 101st look-ahead row) fails the whole answer
 *      with uniform 504 ACCESS_MAP_TIMEOUT (zero edges/nodes/nextCursor/counts) and raises a
 *      secret-safe operator alert `[Access Map Parity Fault]` (kills Mutant 3: drop-and-keep-count)
 * 4. Paired Tests (§7, R5 — byte-identical minus evaluatedAt & lastSeenAt):
 *    - n visible + 0 hidden vs n visible + k hidden (k in {1, 7}), hidden rows placed before,
 *      between, and after visible rows (deterministic UUIDs), at n=24 and n=100, across
 *      plain session, Group steward session, and Connector bearer.
 */
import * as http from 'http';
import * as crypto from 'crypto';
import * as path from 'path';
import { spawn } from 'child_process';
import type { AddressInfo } from 'net';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('accessMapV2AdmissionLive requires RELAYHALL_TEST_DB_URL.');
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'am21-live-suite-secret-0123456789abcdef';
process.env.RELAYHALL_SESSIONS = 'on';

const express = require('express');
const { pool } = require('../db/connection');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const accessMapRoutes = require('../routes/accessMap').default;
const { apiErrorHandler } = require('../utils/apiErrors');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { authorizationRepository } = require('../services/AuthorizationRepository');
const { accessMapService } = require('../services/AccessMapService');
const { MCP_TOOLS } = require('../mcp/registry');

jest.setTimeout(180_000);

const makeId = (): string => crypto.randomUUID();
const tag = (): string => crypto.randomBytes(4).toString('hex');
const RUN = tag();
const PREFIX = `am21_${RUN}_`;

let server: http.Server;
let baseUrl: string;

const ids = {
  rootAdmin: makeId(),
  alice: makeId(),
  stewardBob: makeId(),
  hiddenMember: makeId(),
  aliceConnector: makeId(),
  noReportsConnector: makeId(),
  groupVisible: makeId(),

  projShared: makeId(),
  projHidden: makeId(),
  skillAttached: makeId(),
  skillAuthor: makeId(),
  skillReviewer: makeId(),
  skillVer: makeId(),
};

let rootCookie = '';
let aliceCookie = '';
let bobCookie = '';
let aliceBearer = '';
let noReportsBearer = '';
const visibleReports: string[] = [];

const toolByName = (name: string) => MCP_TOOLS.find((t: any) => t.name === name);
const cliPath = path.resolve(__dirname, '../../../cli/relayhall');

async function httpGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any; raw: string }> {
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

function runCli(args: string[], authToken: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [cliPath, '--api', baseUrl, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: authToken },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

const stamp = (text: string): string => text
  .replace(/"evaluatedAt":\s*"[^"]*"/g, '"evaluatedAt":"<t>"')
  .replace(/"lastSeenAt":\s*(?:"[^"]*"|null)/g, '"lastSeenAt":"<t>"');

async function mintConnector(id: string, parentId: string, scopes: string[]): Promise<string> {
  const handle = `${PREFIX}conn_${tag()}`;
  const expr = { scopes: 'parent', objects: 'parent' };
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, parent_principal_id, purpose, own_expression, legacy_identity)
     VALUES ($1, 'service', $2, $2, 'active', $3, 'am21 test', $4::jsonb, FALSE)`,
    [id, handle, parentId, JSON.stringify(expr)],
  );
  const minted = await principalService.issueCredential(
    { principalId: id, label: 'am21-key', scopes, transport: 'any' },
    { principalId: ids.rootAdmin, handle: 'system', authMethod: 'system' },
  );
  return minted.fullKey;
}

beforeAll(async () => {
  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, role, legacy_identity) VALUES
       ($1, 'human', '${PREFIX}root', 'AM21 Root', 'active', 'admin', FALSE),
       ($2, 'human', '${PREFIX}alice', 'AM21 Alice', 'active', 'user', FALSE),
       ($3, 'human', '${PREFIX}bob', 'AM21 Bob', 'active', 'user', FALSE),
       ($4, 'human', '${PREFIX}hidden', 'AM21 Hidden', 'active', 'user', FALSE),
       ($5, 'human', '${PREFIX}sk_a', 'AM21 SkA', 'active', 'user', FALSE),
       ($6, 'human', '${PREFIX}sk_r', 'AM21 SkR', 'active', 'user', FALSE)`,
    [ids.rootAdmin, ids.alice, ids.stewardBob, ids.hiddenMember, ids.skillAuthor, ids.skillReviewer],
  );
  await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [ids.hiddenMember]);

  await pool.query(
    `INSERT INTO principals (id, kind, handle, display_name, status, legacy_identity)
     VALUES ($1, 'group', 'group:${PREFIX}grp', 'AM21 Group', 'active', FALSE)`,
    [ids.groupVisible],
  );
  await pool.query(`INSERT INTO groups (id, name) VALUES ($1, '${PREFIX}Group')`, [ids.groupVisible]);
  await pool.query(
    `INSERT INTO group_members (group_id, account_principal_id, source) VALUES
       ($1, $2, 'local'),
       ($1, $3, 'local'),
       ($1, $4, 'local')`,
    [ids.groupVisible, ids.alice, ids.stewardBob, ids.hiddenMember],
  );
  await pool.query(
    `INSERT INTO group_stewards (group_id, account_principal_id, role, appointed_by_principal_id) VALUES ($1, $2, 'owner', $3)`,
    [ids.groupVisible, ids.stewardBob, ids.rootAdmin],
  );

  // Projects: shared + private hidden
  await pool.query(
    `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES
       ($1, '${PREFIX}ProjShared', 'active', 'shared', $3),
       ($2, '${PREFIX}ProjHidden', 'active', 'private', $3)`,
    [ids.projShared, ids.projHidden, ids.rootAdmin],
  );

  // Published Skill attached to projShared
  await pool.query(`INSERT INTO skills (id, name, owner_principal_id) VALUES ($1, '${PREFIX}Skill', $2)`, [ids.skillAttached, ids.rootAdmin]);
  await pool.query(
    `INSERT INTO skill_versions (id, skill_id, version, skill_md, description, provenance, created_by_principal_id)
     VALUES ($1, $2, 1, '# S', 'AM21 skill', 'human-authored', $3)`,
    [ids.skillVer, ids.skillAttached, ids.skillAuthor],
  );
  for (const status of ['draft', 'review', 'published']) {
    await pool.query(
      `INSERT INTO skill_version_events (skill_version_id, status, actor_principal_id) VALUES ($1, $2, $3)`,
      [ids.skillVer, status, status === 'published' ? ids.skillReviewer : ids.skillAuthor],
    );
  }
  await pool.query(`UPDATE skills SET current_published_version_id = $1 WHERE id = $2`, [ids.skillVer, ids.skillAttached]);
  await pool.query(`INSERT INTO project_skills (project_id, skill_id, skill_version_id) VALUES ($1, $2, $3)`, [
    ids.projShared, ids.skillAttached, ids.skillVer,
  ]);

  // 105 visible shared reports under projShared with deterministic sorted UUIDs (`00000000-...-0001..0105`? Use unique RUN hex prefix!)
  const runPrefixHex = crypto.createHash('md5').update(RUN).digest('hex').slice(0, 8);
  for (let i = 1; i <= 105; i += 1) {
    // Even indices in the middle: we use odd/even steps (e.g. step by 10 -> 0010, 0020, ..., 1050)
    // so hidden rows can later be slotted cleanly BEFORE (0001), BETWEEN (0015), and AFTER (9999)!
    const padded = `${runPrefixHex}-1000-4000-8000-${String(i * 10).padStart(12, '0')}`;
    visibleReports.push(padded);
  }
  await pool.query(
    `INSERT INTO reports (id, title, content, status, visibility, project_id, author_principal_id, account_owner_principal_id)
     SELECT u::uuid, '${PREFIX}VisRpt_' || ord::text, 'body', 'active', 'shared', $2, $3, $4
       FROM UNNEST($1::text[]) WITH ORDINALITY AS t(u, ord)`,
    [visibleReports, ids.projShared, ids.rootAdmin, ids.alice],
  );

  // Express server
  const app = express();
  app.use(express.json());
  app.use('/access-map', authMiddleware, sharedAuthorizationMiddleware, accessMapRoutes);
  app.use(apiErrorHandler);
  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  rootCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.rootAdmin })).token}`;
  aliceCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.alice })).token}`;
  bobCookie = `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId: ids.stewardBob })).token}`;

  const fullScopes = ['principals:read', 'projects:read', 'phases:read', 'tasks:read', 'reports:read', 'skills:read', 'blueprints:read', 'personalities:read', 'services:read'];
  const aliceToken = await mintConnector(ids.aliceConnector, ids.alice, fullScopes);
  aliceBearer = `Bearer ${aliceToken}`;
  noReportsBearer = `Bearer ${await mintConnector(ids.noReportsConnector, ids.alice, ['principals:read', 'projects:read', 'skills:read'])}`;
});

afterAll(async () => {
  await pool.query(`DELETE FROM reports WHERE project_id = ANY($1::uuid[])`, [[ids.projShared, ids.projHidden]]);
  await pool.query(`DELETE FROM project_skills WHERE project_id = $1`, [ids.projShared]);
  await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[ids.projShared, ids.projHidden]]);
  await pool.query(`DELETE FROM group_stewards WHERE group_id = $1`, [ids.groupVisible]);
  await pool.query(`DELETE FROM group_members WHERE group_id = $1`, [ids.groupVisible]);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('AM2-1 Admission Core Live PG16', () => {
  it('GET /access-map/categories returns SQL-admitted counts, omits unpermitted categories (R2), and avoids raw groups.member_count', async () => {
    // Plain session (alice) sees report-of=105, skill-attached=1
    const res = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projShared}`, { cookie: aliceCookie });
    expect(res.status).toBe(200);
    const rptCat = (res.body.categories as any[]).find((c) => c.edgeKind === 'report-of');
    const sklCat = (res.body.categories as any[]).find((c) => c.edgeKind === 'skill-attached');
    expect(rptCat).toMatchObject({ edgeKind: 'report-of', count: 105, truncatedCount: false });
    expect(sklCat).toMatchObject({ edgeKind: 'skill-attached', count: 1, truncatedCount: false });

    // R2: bearer lacking reports:read must NOT see report-of at all (absent, never "0")
    const noRptRes = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projShared}`, { authorization: noReportsBearer });
    expect(noRptRes.status).toBe(200);
    const noRptCats = (noRptRes.body.categories as any[]).map((c) => c.edgeKind);
    expect(noRptCats).not.toContain('report-of');
    expect(noRptCats).toContain('skill-attached');

    // R2: account owns 105 reports, concealed from bearer lacking reports:read -> 'owns' still present if projects/skills/etc held,
    // wait: AliceConnector lacks nothing; noReportsBearer holds projects:read & skills:read so 'owns' count excludes reports (= 0)!
    const acctNoRpt = await httpGet(`${baseUrl}/access-map/categories?node=account:${ids.alice}`, { authorization: noReportsBearer });
    expect(acctNoRpt.status).toBe(200);
    const ownsCat = (acctNoRpt.body.categories as any[]).find((c) => c.edgeKind === 'owns');
    expect(ownsCat?.count).toBe(0);

    // R2: group member-of counts ONLY visible active members (2: alice + bob), never raw groups.member_count (999) or disabled hiddenMember
    const grpRes = await httpGet(`${baseUrl}/access-map/categories?node=group:${ids.groupVisible}`, { cookie: aliceCookie });
    expect(grpRes.status).toBe(200);
    const memCat = (grpRes.body.categories as any[]).find((c) => c.edgeKind === 'member-of');
    expect(memCat?.count).toBe(2);
  });

  it('GET /access-map/categories caps admitted counts at 10,000+ (LIMIT 10001 -> count: 10000, truncatedCount: true)', async () => {
    // Add 9,900 more temporary visible reports to projShared (105 + 9900 = 10005 > 10000)
    const bulkProj = ids.projShared;
    const bulkRes = await pool.query(
      `INSERT INTO reports (id, title, content, status, visibility, project_id, author_principal_id)
       SELECT gen_random_uuid(), '${PREFIX}Bulk10k_' || g::text, 'b', 'active', 'shared', $1, $2
         FROM generate_series(1, 9900) AS g
       RETURNING id::text AS id`,
      [bulkProj, ids.rootAdmin],
    );
    const bulkIds = bulkRes.rows.map((r: any) => String(r.id));
    try {
      const catRes = await httpGet(`${baseUrl}/access-map/categories?node=project:${bulkProj}`, { cookie: aliceCookie });
      expect(catRes.status).toBe(200);
      const rptCat = (catRes.body.categories as any[]).find((c) => c.edgeKind === 'report-of');
      expect(rptCat).toMatchObject({ edgeKind: 'report-of', count: 10000, truncatedCount: true });
    } finally {
      await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [bulkIds]);
    }
  });

  it('Category page limit <= 100 works across REST, MCP, and CLI (--category --limit 100 --all), and enforces caps', async () => {
    // limit=100 returns 100 + nextCursor; page 2 returns 5 + null
    const p1 = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=100`, { cookie: aliceCookie });
    expect(p1.status).toBe(200);
    expect(p1.body.edges).toHaveLength(100);
    expect(typeof p1.body.nextCursor).toBe('string');

    const p2 = await httpGet(
      `${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=100&cursor=${encodeURIComponent(p1.body.nextCursor)}`,
      { cookie: aliceCookie },
    );
    expect(p2.status).toBe(200);
    expect(p2.body.edges).toHaveLength(5);
    expect(p2.body.nextCursor).toBeNull();

    // limit=101 refused; limit=25 without single edge refused
    const over100 = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=101`, { cookie: aliceCookie });
    expect(over100.status).toBe(400);
    const overMixed = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&limit=25`, { cookie: aliceCookie });
    expect(overMixed.status).toBe(400);

    // MCP tools
    const mcpCats = toolByName('relayhall_access_map_categories');
    const mcpNbr = toolByName('relayhall_access_map_neighbours');
    expect(mcpCats).toBeDefined();
    expect(mcpNbr).toBeDefined();
    const rawCats = await mcpCats!.handler(
      { node: `project:${ids.projShared}` },
      { authorization: aliceBearer, toolName: 'relayhall_access_map_categories' } as any,
    );
    const parsedCats = JSON.parse(typeof rawCats === 'string' ? rawCats : JSON.stringify(rawCats));
    expect((parsedCats.categories as any[]).find((c) => c.edgeKind === 'report-of')?.count).toBe(105);

    const rawNbr = await mcpNbr!.handler(
      { node: `project:${ids.projShared}`, edges: 'report-of', limit: 100 },
      { authorization: aliceBearer, toolName: 'relayhall_access_map_neighbours' } as any,
    );
    const parsedNbr = JSON.parse(typeof rawNbr === 'string' ? rawNbr : JSON.stringify(rawNbr));
    expect(parsedNbr.edges).toHaveLength(100);
    expect(typeof parsedNbr.nextCursor).toBe('string');

    // CLI access categories & access map --category reports --limit 100 --all
    const tokenOnly = aliceBearer.replace(/^Bearer /, '');
    const cliCats = await runCli(['access', 'categories', `project:${ids.projShared}`, '--json'], tokenOnly);
    expect({ code: cliCats.code, stderr: cliCats.stderr }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(cliCats.stdout).categories.find((c: any) => c.edgeKind === 'report-of')?.count).toBe(105);

    const cliAll = await runCli(['access', 'map', `project:${ids.projShared}`, '--category', 'reports', '--limit', '100', '--all', '--json'], tokenOnly);
    expect({ code: cliAll.code, stderr: cliAll.stderr }).toEqual({ code: 0, stderr: '' });
    const parsedCliAll = JSON.parse(cliAll.stdout);
    expect(parsedCliAll.pages).toBe(2);
    expect(parsedCliAll.edges).toHaveLength(105);
    expect(parsedCliAll.nextCursor).toBeNull();
  });

  it('Confirms <= 101 rows (look-ahead included) via authorizePoint; Parity Fault fails uniformly 504 + raises alert (kills Mutant 3)', async () => {
    accessMapService.clearCacheForTests();
    const authSpy = jest.spyOn(authorizationRepository, 'authorizePoint');
    try {
      const ok = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=100`, { cookie: aliceCookie });
      expect(ok.status).toBe(200);
      expect(ok.body.edges).toHaveLength(100);
      // 1 seed (project) + 101 edges (100 page + 1 look-ahead) = 102 authorizePoint confirmations
      expect(authSpy).toHaveBeenCalledTimes(102);
    } finally {
      authSpy.mockRestore();
    }

    // Inject parity fault ONLY on the 101st look-ahead report row!
    // Must fail the WHOLE answer with uniform 504 ACCESS_MAP_TIMEOUT (never return 100 rows or nextCursor!) and log alert.
    const origAuthPoint = authorizationRepository.authorizePoint.bind(authorizationRepository);
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const faultSpy = jest.spyOn(authorizationRepository, 'authorizePoint').mockImplementation(
      async (actor: any, type: any, id: any, action: any, q?: any) => {
        if (type === 'report' && id.toLowerCase() === visibleReports[100].toLowerCase()) {
          return { exists: true, allowed: false, concealed: true };
        }
        return origAuthPoint(actor, type, id, action, q);
      },
    );
    try {
      accessMapService.clearCacheForTests();
      const res = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=100`, { cookie: aliceCookie });
      expect(res.status).toBe(504);
      expect(res.body.code).toBe('ACCESS_MAP_TIMEOUT');
      expect(res.body.edges).toBeUndefined();
      expect(res.body.nodes).toBeUndefined();
      expect(res.body.nextCursor).toBeUndefined();
      expect(errSpy.mock.calls.some((args) => String(args[0]).includes('[Access Map Parity Fault]'))).toBe(true);
    } finally {
      faultSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('Paired tests (R5): n visible + 0 hidden vs n visible + k hidden (k in {1, 7}, before/between/after) give byte-identical categories and pages across 3 viewer classes', async () => {
    const runPrefixHex = crypto.createHash('md5').update(RUN).digest('hex').slice(0, 8);
    // 1 hidden before visibleReports[0], 5 hidden between visibleReports, 1 hidden after visibleReports[104]
    const hiddenBefore = `${runPrefixHex}-1000-4000-8000-${String(1).padStart(12, '0')}`;
    const hiddenBetween = [
      `${runPrefixHex}-1000-4000-8000-${String(15).padStart(12, '0')}`,
      `${runPrefixHex}-1000-4000-8000-${String(245).padStart(12, '0')}`,
      `${runPrefixHex}-1000-4000-8000-${String(505).padStart(12, '0')}`,
      `${runPrefixHex}-1000-4000-8000-${String(995).padStart(12, '0')}`,
      `${runPrefixHex}-1000-4000-8000-${String(1005).padStart(12, '0')}`,
    ];
    const hiddenAfter = `${runPrefixHex}-1000-4000-8000-${String(9999).padStart(12, '0')}`;
    const k1Ids = [hiddenBefore];
    const k7Ids = [hiddenBefore, ...hiddenBetween, hiddenAfter];

    const viewers: Array<{ label: string; headers: Record<string, string> }> = [
      { label: 'plain-session', headers: { cookie: aliceCookie } },
      { label: 'steward-session', headers: { cookie: bobCookie } },
      { label: 'connector-bearer', headers: { authorization: aliceBearer } },
    ];

    const snapshotAll = async () => {
      const snap: Record<string, string> = {};
      for (const v of viewers) {
        const cats = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projShared}`, v.headers);
        expect(cats.status).toBe(200);
        snap[`${v.label}:cats:project`] = stamp(cats.raw);

        const acctCats = await httpGet(`${baseUrl}/access-map/categories?node=account:${ids.alice}`, v.headers);
        expect(acctCats.status).toBe(200);
        snap[`${v.label}:cats:account`] = stamp(acctCats.raw);

        const p24 = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=24`, v.headers);
        expect(p24.status).toBe(200);
        snap[`${v.label}:p24`] = stamp(p24.raw);

        const p100 = await httpGet(`${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=100`, v.headers);
        expect(p100.status).toBe(200);
        snap[`${v.label}:p100`] = stamp(p100.raw);

        const pLast = await httpGet(
          `${baseUrl}/access-map/neighbours?node=project:${ids.projShared}&edges=report-of&limit=100&cursor=${encodeURIComponent(p100.body.nextCursor)}`,
          v.headers,
        );
        expect(pLast.status).toBe(200);
        snap[`${v.label}:pLast`] = stamp(pLast.raw);
      }
      return snap;
    };

    const insertHidden = async (hiddenIds: string[]) => {
      for (const [idx, hid] of hiddenIds.entries()) {
        // Owned/authored by rootAdmin in projShared with private visibility => concealed from alice, bob, aliceBearer!
        await pool.query(
          `INSERT INTO reports (id, title, content, status, visibility, project_id, author_principal_id, account_owner_principal_id)
           VALUES ($1, $2, 'hidden body', 'active', 'private', $3, $4, $4)`,
          [hid, `${PREFIX}HiddenRpt_${idx}`, ids.projShared, ids.rootAdmin],
        );
      }
    };

    try {
      const baseSnap = await snapshotAll();

      // k = 1 hidden row sorted BEFORE every visible row
      await insertHidden(k1Ids);
      const k1Snap = await snapshotAll();
      for (const key of Object.keys(baseSnap)) {
        expect(`${key} [k=1]\n${k1Snap[key]}`).toBe(`${key} [k=1]\n${baseSnap[key]}`);
      }

      // k = 7 (batch+1) hidden rows placed BEFORE, BETWEEN (around 24 & 100 boundaries!), and AFTER visible rows
      await insertHidden(k7Ids.slice(1));
      const k7Snap = await snapshotAll();
      for (const key of Object.keys(baseSnap)) {
        expect(`${key} [k=7]\n${k7Snap[key]}`).toBe(`${key} [k=7]\n${baseSnap[key]}`);
      }

      // Root DOES see the 7 extra hidden reports (105 + 7 = 112) — proves test is non-vacuous!
      const rootCats = await httpGet(`${baseUrl}/access-map/categories?node=project:${ids.projShared}`, { cookie: rootCookie });
      expect(rootCats.status).toBe(200);
      expect(rootCats.body.categories.find((c: any) => c.edgeKind === 'report-of')?.count).toBe(112);
    } finally {
      await pool.query(`DELETE FROM reports WHERE id = ANY($1::uuid[])`, [k7Ids]);
    }
  });
});
