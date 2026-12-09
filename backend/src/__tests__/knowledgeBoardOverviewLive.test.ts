/**
 * E1549 Slice 2 — RelayHall Board-Source Overview Statistics, Q8 isolation,
 * assigned-only outpost promotion ACL parity, and E537 4-plane parity over a
 * REAL PostgreSQL 16 database and the PRODUCTION router + MCP endpoint.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for knowledgeBoardOverviewLive.test.ts');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Refusing non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `kbo-live-${crypto.randomBytes(12).toString('hex')}`;

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { BOARD_SEARCH_INDEX_DEFS } = require('../services/KnowledgeBoardStatistics');

jest.setTimeout(180_000);

const tag = () => crypto.randomBytes(4).toString('hex');
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

let server: http.Server;
let origin: string;

interface Caller {
  principalId: string;
  headers: Record<string, string>;
}

async function reqJson(who: Caller, method: string, path: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json };
}

async function createUser(handlePrefix: string, role: 'admin' | 'user', scopes: string[]): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`${handlePrefix}-${tag()}`, `${handlePrefix} Display`, role],
  );
  const principalId = String(res.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  void scopes;
  return {
    principalId,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${minted.token}`,
    },
  };
}

async function createConnector(accountId: string, scopes: string[]): Promise<Caller> {
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $2, 'active', $3, 'kbo-live connector', $4::jsonb) RETURNING id`,
    [`kbo-conn-${tag()}`, 'KBO Live Connector', accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(res.rows[0].id);
  const cred = await principalService.issueCredential(
    { principalId, scopes, transport: 'mcp', expiresAt: new Date(Date.now() + 3600_000) },
    { handle: 'kbo-live-fixture', authMethod: 'system' },
  );
  return {
    principalId,
    headers: {
      Authorization: `Bearer ${cred.fullKey}`,
    },
  };
}

async function assignExactProfile(
  principalId: string,
  rules: Array<{ resourceType: string; ids: string[]; verbs: string[] }>,
) {
  const prof = await pool.query(
    `INSERT INTO access_profiles (name, description) VALUES ($1, 'kbo-live') RETURNING id`,
    [`kbo-prof-${tag()}`],
  );
  const profileId = String(prof.rows[0].id);
  const ver = await pool.query(
    `INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id`,
    [profileId],
  );
  const versionId = String(ver.rows[0].id);
  for (const r of rules) {
    await pool.query(
      `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
       VALUES ($1, $2, 'exact', $3::uuid[], $4::text[])`,
      [versionId, r.resourceType, r.ids, r.verbs],
    );
  }
  await pool.query(`UPDATE access_profiles SET published_version_id = $1 WHERE id = $2`, [versionId, profileId]);
  await pool.query(
    `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
    [profileId, principalId],
  );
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
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('E1549 Slice 2 live PG16 proof — Board overview stats, Q8 isolation, outpost ACLs, and /all parity', () => {
  it('computes live board KPIs, 213 pg_trgm indexes, assigned-only outpost visibility, forged-filter zero-oracle, and /all + MCP parity', async () => {
    const admin = await createUser('kbo-admin', 'admin', [
      'services:read', 'knowledge-contents:read', 'reports:read', 'tasks:read', 'projects:read', 'skills:read',
    ]);
    const reader = await createUser('kbo-reader', 'user', [
      'services:read', 'knowledge-contents:read', 'reports:read', 'tasks:read', 'projects:read', 'skills:read',
    ]);

    // Ensure built-in board service exists and an offline external service exists
    let boardId: string;
    const existingBoard = await pool.query(`SELECT id FROM services WHERE slug = 'board' LIMIT 1`);
    if (existingBoard.rows.length > 0) {
      boardId = String(existingBoard.rows[0].id);
    } else {
      const ins = await pool.query(
        `INSERT INTO services (slug, name, description, kind, status, retired_at)
         VALUES ('board', 'RelayHall', 'Built-in RelayHall board', 'service', 'published', NULL) RETURNING id`,
      );
      boardId = String(ins.rows[0].id);
    }

    const extRes = await pool.query(
      `INSERT INTO services (slug, name, description, kind, status, retired_at, knowledge_query_endpoint, knowledge_get_endpoint, knowledge_claims_mode, knowledge_subject_mode, knowledge_allowed_networks, knowledge_core_credential_ref, current_descriptor_version)
       VALUES ($1, 'Offline Second Brain', 'offline ext', 'service', 'published', NULL, 'https://127.0.0.1:19999/knowledge/search', 'https://127.0.0.1:19999/knowledge/get', 'asserted', 'pairwise', '{}'::text[], 'kbo/missing', 1)
       RETURNING id`,
      [`ext-${tag()}`],
    );
    const extId = String(extRes.rows[0].id);
    const desc = {
      options: [],
      knowledgeSource: {
        classes: [{ key: 'notes', content: 'docs' }],
        compartments: [],
        protocol_version: 2,
        compartment_mode: 'dynamic-opaque',
        categories: ['relaybrain:note'],
      },
    };
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
      [extId, JSON.stringify(desc), sha256(JSON.stringify(desc))],
    );

    // Measure shared-DB baseline readable by reader before seeding (so shared CI DBs stay self-isolating)
    await assignExactProfile(reader.principalId, [
      { resourceType: 'service', ids: [boardId, extId], verbs: ['read'] },
    ]);
    const baseReaderRes = await reqJson(reader, 'GET', `/knowledge-source-content-statistics/${boardId}`);
    expect(baseReaderRes.status).toBe(200);
    const baseReports = Number(baseReaderRes.json.board.kpis.reports.active);
    const baseTasks = Number(baseReaderRes.json.board.kpis.tasks.active);
    const baseProjects = Number(baseReaderRes.json.board.kpis.projects.active);

    // Seed Projects: 1 secret admin project, 1 reader project
    const secretProjRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id, visibility, status) VALUES ($1, $2, 'private', 'active') RETURNING id`,
      [`Secret Admin Project ${tag()}`, admin.principalId],
    );
    const secretProjectId = String(secretProjRes.rows[0].id);

    const readerProjRes = await pool.query(
      `INSERT INTO projects (name, owner_principal_id, visibility, status) VALUES ($1, $2, 'private', 'active') RETURNING id`,
      [`Reader Project ${tag()}`, reader.principalId],
    );
    const readerProjectId = String(readerProjRes.rows[0].id);

    // Seed Tasks: 1 in secret project, 2 in reader project (1 todo + 1 review)
    const secretTask = await pool.query(
      `INSERT INTO tasks (title, project_id, account_owner_principal_id, creator_principal_id, status, visibility)
       VALUES ($1, $2, $3, $3, 'todo', 'private') RETURNING id`,
      [`Secret Task ${tag()}`, secretProjectId, admin.principalId],
    );
    const secretTaskId = String(secretTask.rows[0].id);

    const readerTask = await pool.query(
      `INSERT INTO tasks (title, project_id, account_owner_principal_id, creator_principal_id, status, visibility)
       VALUES ($1, $2, $3, $3, 'todo', 'private') RETURNING id`,
      [`Reader Task ${tag()}`, readerProjectId, reader.principalId],
    );
    const readerTaskId = String(readerTask.rows[0].id);

    const unassignedTask = await pool.query(
      `INSERT INTO tasks (title, project_id, account_owner_principal_id, creator_principal_id, status, visibility)
       VALUES ($1, $2, $3, $3, 'review', 'private') RETURNING id`,
      [`Reader Outpost Task ${tag()}`, readerProjectId, reader.principalId],
    );
    const outpostTaskId = String(unassignedTask.rows[0].id);

    // Seed Reports:
    //  - 1 regular report in reader project (visible to reader)
    //  - 1 assigned-only promoted report on outpostTaskId (hidden from reader until assigned!)
    //  - 1 report in secret project (hidden from reader)
    const regRep = await pool.query(
      `INSERT INTO reports (title, summary, content, project_id, author_principal_id, status, pinned, auto_promoted)
       VALUES ('Reader Note', 'sum', 'body', $1, $2, 'active', TRUE, FALSE) RETURNING id`,
      [readerProjectId, reader.principalId],
    );
    const regularReportId = String(regRep.rows[0].id);

    const promotedRep = await pool.query(
      `INSERT INTO reports (title, summary, content, project_id, author_principal_id, status, pinned, auto_promoted, source_task_id, source_outpost_visibility_tier)
       VALUES ('Outpost Assigned Only', 'sum', 'body', $1, $2, 'active', FALSE, TRUE, $3, 'assigned-only') RETURNING id`,
      [readerProjectId, admin.principalId, outpostTaskId],
    );
    const promotedReportId = String(promotedRep.rows[0].id);

    const secretRep = await pool.query(
      `INSERT INTO reports (title, summary, content, project_id, author_principal_id, status, pinned, auto_promoted)
       VALUES ('Secret Report', 'sum', 'body', $1, $2, 'active', FALSE, FALSE) RETURNING id`,
      [secretProjectId, admin.principalId],
    );
    const secretReportId = String(secretRep.rows[0].id);

    // Grant reader exact access selector over board + extId + reader project/tasks/reports
    await assignExactProfile(reader.principalId, [
      { resourceType: 'service', ids: [boardId, extId], verbs: ['read'] },
      { resourceType: 'project', ids: [readerProjectId], verbs: ['read'] },
      { resourceType: 'task', ids: [readerTaskId, outpostTaskId], verbs: ['read'] },
      { resourceType: 'report', ids: [regularReportId, promotedReportId], verbs: ['read'] },
    ]);

    // 1. Estate view sees valid 213 pg_trgm indexes and all seeded objects
    const estateRes = await reqJson(admin, 'GET', `/knowledge-source-content-statistics/${boardId}`);
    expect(estateRes.status).toBe(200);
    expect(estateRes.json.inProcess).toBe(true);
    expect(estateRes.json.supported).toBe(true);
    expect(estateRes.json.audience).toBe('estate');
    expect(estateRes.json.board.searchCoverage.engine).toBe('pg_trgm');
    expect(estateRes.json.board.searchCoverage.extensionInstalled).toBe(true);
    expect(estateRes.json.board.searchCoverage.indexes).toHaveLength(BOARD_SEARCH_INDEX_DEFS.length);
    expect(estateRes.json.board.searchCoverage.indexes.every((idx: any) => idx.valid === true)).toBe(true);
    expect(estateRes.json.board.searchCoverage.overallCoverageRatio).toBe(1);
    expect(estateRes.json.board.kpis.reports.active).toBeGreaterThanOrEqual(3);

    // 2. Non-admin (`own`) view excludes secretProjectId AND excludes assigned-only outpost promotedReportId before assignment
    const ownBefore = await reqJson(reader, 'GET', `/knowledge-source-content-statistics/${boardId}`);
    expect(ownBefore.status).toBe(200);
    expect(ownBefore.json.audience).toBe('own');
    expect(ownBefore.json.board.kpis.reports.active - baseReports).toBe(1);
    expect(ownBefore.json.board.kpis.reports.archived).toBeUndefined();
    expect(ownBefore.json.board.kpis.tasks.active - baseTasks).toBe(2);
    expect(ownBefore.json.board.kpis.projects.active - baseProjects).toBe(1);
    expect(ownBefore.json.board.kpis.projects.archived).toBeUndefined();
    expect(ownBefore.json.board.searchCoverage.indexes).toBeUndefined();
    expect(ownBefore.json.board.searchCoverage.overallCoverageRatio).toBeUndefined();
    const projectLabels = ownBefore.json.board.growth.facets.compartments.map((c: any) => c.label);
    expect(projectLabels.some((l: string) => l.includes('Secret Admin Project'))).toBe(false);

    // Once reader is assigned on task_assignments, the assigned-only outpost report counts
    await pool.query(
      `INSERT INTO task_assignments (task_id, claimant_principal_id) VALUES ($1, $2)
       ON CONFLICT (task_id) DO UPDATE SET claimant_principal_id = EXCLUDED.claimant_principal_id`,
      [outpostTaskId, reader.principalId],
    );
    const ownAfterAssign = await reqJson(reader, 'GET', `/knowledge-source-content-statistics/${boardId}`);
    expect(ownAfterAssign.status).toBe(200);
    expect(ownAfterAssign.json.board.kpis.reports.active - baseReports).toBe(2);

    // 3. Forged filter on unreadable secretProjectId returns 200 with zero-filled buckets (no 403 oracle!)
    const forgedRes = await reqJson(reader, 'GET', `/knowledge-source-content-statistics/${boardId}?project=${secretProjectId}`);
    expect(forgedRes.status).toBe(200);
    const forgedAdded = forgedRes.json.board.growth.buckets.reduce((s: number, b: any) => s + b.newTotal, 0);
    expect(forgedAdded).toBe(0);
    expect(forgedRes.json.board.growth.priorBaselineTotal).toBe(0);

    // 4. GET /knowledge-source-content-statistics/all aggregates live board + unavailable external honestly
    const allRes = await reqJson(reader, 'GET', '/knowledge-source-content-statistics/all');
    expect(allRes.status).toBe(200);
    expect(allRes.json.mode).toBe('all');
    expect(allRes.json.audience).toBe('own');
    expect(allRes.json.combined.boardReports - baseReports).toBe(2);
    expect(allRes.json.combined.boardTasks - baseTasks).toBe(2);
    expect(allRes.json.combined.externalNotes).toBeNull();
    const extItem = allRes.json.sources.find((s: any) => s.sourceId === extId);
    expect(extItem.status).toBe('unavailable');
    const boardItem = allRes.json.sources.find((s: any) => s.sourceId === boardId);
    expect(boardItem.status).toBe('ok');

    // 5. E537 parity: Connector calling MCP relayhall_knowledge_content_statistics_get (default 'all') agrees with REST
    const conn = await createConnector(reader.principalId, [
      'services:read', 'knowledge-contents:read', 'reports:read', 'tasks:read', 'projects:read', 'skills:read',
    ]);
    await assignExactProfile(conn.principalId, [
      { resourceType: 'service', ids: [boardId, extId], verbs: ['read'] },
      { resourceType: 'project', ids: [readerProjectId], verbs: ['read'] },
      { resourceType: 'task', ids: [readerTaskId, outpostTaskId], verbs: ['read'] },
      { resourceType: 'report', ids: [regularReportId, promotedReportId], verbs: ['read'] },
    ]);
    const mcpAns = await reqJson(conn, 'POST', MCP_ROUTE_PATH, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'relayhall_knowledge_content_statistics_get', arguments: {} },
    });
    expect(mcpAns.status).toBe(200);
    const mcpText = String(mcpAns.json?.result?.content?.[0]?.text ?? '');
    expect(mcpText).toContain('All sources [audience: own]');
    // Connector is not itself assigned on outpostTaskId, so assigned-only promoted report stays concealed from conn
    expect(mcpText).toContain(`board: reports=${baseReports + 1}`);
    expect(mcpText).toContain('external: unavailable');

    // Assigning conn as verifier / claimant on outpostTaskId makes it count across MCP too (E537 parity)
    await pool.query(
      `UPDATE task_assignments SET verifier_principal_id = $2 WHERE task_id = $1`,
      [outpostTaskId, conn.principalId],
    );
    const mcpAnsAfter = await reqJson(conn, 'POST', MCP_ROUTE_PATH, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'relayhall_knowledge_content_statistics_get', arguments: {} },
    });
    expect(mcpAnsAfter.status).toBe(200);
    expect(String(mcpAnsAfter.json?.result?.content?.[0]?.text ?? '')).toContain(`board: reports=${baseReports + 2}`);

    expect(secretTaskId).toBeTruthy();
    expect(secretReportId).toBeTruthy();
  });
});
