/**
 * KV-S8 — Second Brain content & document digestion statistics:
 * GET /knowledge-source-content-statistics/:id, KnowledgeContentStatistics.ts,
 * OpenAPI, and MCP tool relayhall_knowledge_content_statistics_get.
 */
jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../routes/knowledge', () => {
  const actual = jest.requireActual('../routes/knowledge');
  return { ...actual, listQueryableSources: jest.fn(), callerGroupIds: jest.fn() };
});
jest.mock('../services/KnowledgeDialClient', () => ({
  dialKnowledgeSource: jest.fn(),
}));

import crypto from 'crypto';
import express from 'express';
import http from 'http';
import { pool } from '../db/connection';
import { callerGroupIds, listQueryableSources } from '../routes/knowledge';
import { knowledgeSourceService } from '../services/KnowledgeSourceService';
import { knowledgeContentStatisticsRouter } from '../routes/knowledgeContentStatistics';
import {
  CONTENT_STATISTICS_SCHEMA,
  knowledgeStatsUrl,
  validateEstateStatsResponse,
  validateOwnStatsResponse,
  validateProcessing,
} from '../services/KnowledgeContentStatistics';
import { resetKnowledgeAssertionKeysetCache } from '../services/KnowledgeAssertionSigner';
import { dialKnowledgeSource } from '../services/KnowledgeDialClient';
import { buildOpenApiSpec } from '../openapi/spec';
import { requiredScopeFor } from '../utils/scopeMap';
import { toolByName } from '../mcp/registry';
import * as mcpRest from '../mcp/rest';
import { BOARD_SEARCH_INDEX_DEFS } from '../services/KnowledgeBoardStatistics';
import { delegationService } from '../services/DelegationService';

const query = pool.query as jest.Mock;
const listQueryable = listQueryableSources as jest.Mock;
const getCallerGroups = callerGroupIds as jest.Mock;
const dial = dialKnowledgeSource as jest.Mock;

const BOARD_ID = '00000000-0000-4000-8000-0000000000b0';
const RB_ID = '00000000-0000-4000-8000-0000000000c1';
const HIDDEN_ID = '33333333-0000-4000-8000-0000000000a3';
const ACCOUNT_ADMIN = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ACCOUNT_READER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const CONNECTOR = '0e0e0e0e-0000-4000-8000-00000000000e';
const GROUP_REL = '11111111-1111-4111-8111-111111111111';
const GROUP_OTHER = '22222222-2222-4222-8222-222222222222';

const ASSERTION_KEY = (crypto.generateKeyPairSync('ed25519').privateKey
  .export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

const SOURCE = (id: string, slug: string) => ({
  id,
  slug,
  name: slug === 'relaybrain' ? 'RelayBrain Primary' : `Source ${slug}`,
  description: '',
  inProcess: slug === 'board',
});

const SESSION = (role: string, principalId: string | null, extra: Record<string, unknown> = {}) => ({
  authMethod: 'session',
  scopes: ['knowledge-contents:read', 'services:read'],
  userId: `u-${role}`,
  sessionId: `sess-${role}`,
  sessionRole: role,
  principal: principalId
    ? { id: principalId, handle: `u-${role}`, role, kind: 'human', status: 'active', parentPrincipalId: null }
    : undefined,
  authorizationActor: principalId
    ? { principalId, handle: `u-${role}`, role, scopes: ['knowledge-contents:read', 'services:read'], authenticated: true, delegation: null }
    : { principalId: null, handle: 'anon', role, scopes: [], authenticated: false, delegation: null },
  ...extra,
});

const ADMIN_SESSION = SESSION('admin', ACCOUNT_ADMIN);
const ROOT_SESSION = SESSION('admin', ACCOUNT_ADMIN, { scopes: ['root', 'services:read'] });
const READER_SESSION = SESSION('editor', ACCOUNT_READER);
const NO_PRINCIPAL_SESSION = SESSION('editor', null);
const API_KEY = { authMethod: 'legacy_api_key', scopes: ['root'], userId: 'api-key', principal: undefined };

const ACCOUNT_ROLES: Record<string, string> = { [ACCOUNT_ADMIN]: 'admin', [ACCOUNT_READER]: 'user' };
const bearerOf = (
  accountId: string,
  role: string,
  scopes = ['knowledge-contents:read', 'services:read'],
  main = false,
) => ({
  authMethod: 'principal_api_key',
  scopes,
  userId: 'connector',
  credentialId: 'cred-1',
  sessionRole: null,
  main,
  principal: { id: CONNECTOR, handle: 'connector', kind: 'service', status: 'active', parentPrincipalId: accountId, role },
  delegationLinks: [
    { principalId: CONNECTOR, kind: 'service', parentPrincipalId: accountId, role: null },
    { principalId: accountId, kind: 'human', parentPrincipalId: null, role: ACCOUNT_ROLES[accountId] ?? 'user' },
  ],
  authorizationActor: { principalId: CONNECTOR, handle: 'connector', role, scopes, authenticated: true, delegation: null },
});

const ESTATE_ANSWER = {
  protocol_version: 2,
  audience: 'estate',
  broker: {
    reachable: true,
    asOf: '2026-11-16T16:00:00Z',
    vaultNotes: {
      total: 10529,
      bySource: { clawboard: 5107, relayhall: 3800, 'nim-archive': 181, 'content-engine': 104, documents: 6 },
      byTier: { shared: 398, public: 12, groups: 25, projects: 14, personal: 919 },
    },
    vectors: {
      ledgerNotes: 9671,
      ledgerChunks: 109303,
      livePoints: 112276,
      byTier: {
        kf_shared: { notes: 398, chunks: 1042, livePoints: 1042 },
        kf_public: { notes: 12, chunks: 36, livePoints: 36 },
        kf_groups: { notes: 25, chunks: 80, livePoints: 80 },
        kf_projects: { notes: 14, chunks: 52, livePoints: 52 },
        kf_sources: { notes: 9340, chunks: 105406, livePoints: 105406 },
        users_total: { notes: 917, chunks: 2803, livePoints: 5776 },
      },
    },
    retrievalEval: { hybridMrr: 0.752, recallAt5: 0.914, evalDate: '2026-07-21' },
    storage: { usedBytes: 2362232012, totalBytes: 33822867456, usedPercent: 7 },
    sync: { ok: true, couchdbUp: true, daemonUp: true, couchdbVaultSizeBytes: 369623040 },
    gitSnapshot: { ok: true, ageSeconds: 420, lastAt: '2026-11-16T15:53:00Z' },
    backup: { ok: true, ageSeconds: 39600, lastAt: '2026-11-16T05:00:00Z' },
    restoreTest: { ok: true, ageSeconds: 115200, lastAt: '2026-11-15T08:00:00Z' },
    privacyCanary: { clean: true, ageSeconds: 10800, lastAt: '2026-11-16T13:00:00Z' },
    pipelines: [
      { id: 'clawboard', label: 'ClawBoard connector', ageSeconds: 420, lastRunAt: '2026-11-16T15:53:00Z', items: 3811, status: 'ok' },
      { id: 'content_engine', label: 'Content Engine', ageSeconds: 1641600, lastRunAt: null, items: 99, status: 'ok' },
    ],
    vaultHealth: {
      brokenLinks: 806,
      missingFrontmatter: 187,
      staleNotes: 2057,
      duplicates: 4,
      notesScanned: 10510,
      orphans: 584,
      wikilinkEdges: 21291,
    },
    notesOverTime: [
      { date: '2026-10-19', notes: 8700, orphans: 540 },
      { date: '2026-11-16', notes: 10529, orphans: 584 },
    ],
  },
  digestion: { available: true, digested: 42, working: 2, reviewPaused: 1, failed: 0 },
};

const OWN_ANSWER = {
  protocol_version: 2,
  audience: 'own',
  indexComplete: true,
  indexUpdatedAt: '2026-11-16T15:55:00Z',
  readable: {
    notes: 420,
    mocs: 18,
    documents: 7,
    wikilinkEdges: 1120,
    orphans: 14,
    byTier: { shared: 300, public: 10, groups: 20, projects: 12, personal: 5, sources: 73 },
  },
  digestion: { available: true, digested: 5, working: 1, reviewPaused: 0, failed: 1 },
};

const v2Block = () => ({
  options: [],
  knowledgeSource: {
    classes: [{ key: 'documents', content: 'mixed' }],
    compartments: [],
    protocol_version: 2,
    compartment_mode: 'dynamic-opaque',
    categories: ['kf:shared', 'kf:project'],
  },
});

let auth: Record<string, unknown>;
let server: http.Server;
let baseUrl: string;

function request(path: string): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let body: unknown = null;
        try { body = JSON.parse(text); } catch { body = text; }
        resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
      });
    }).on('error', reject);
  });
}

beforeAll((done) => {
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, auth); next(); });
  app.use('/knowledge-source-content-statistics', knowledgeContentStatisticsRouter);
  server = app.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    done();
  });
});

afterAll((done) => { server.close(() => done()); });

beforeEach(async () => {
  jest.restoreAllMocks();
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: ASSERTION_KEY });
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'rb/core': { bearer: 'channel-secret' } });
  resetKnowledgeAssertionKeysetCache();

  query.mockReset();
  listQueryable.mockReset();
  getCallerGroups.mockReset();
  dial.mockReset();

  getCallerGroups.mockResolvedValue([GROUP_REL, GROUP_OTHER]);
  jest.spyOn(knowledgeSourceService, 'listKnowledgeCapableSources').mockResolvedValue([
    SOURCE(BOARD_ID, 'board'),
    SOURCE(RB_ID, 'relaybrain'),
    SOURCE(HIDDEN_ID, 'hidden'),
  ] as never);
  listQueryable.mockResolvedValue([SOURCE(BOARD_ID, 'board'), SOURCE(RB_ID, 'relaybrain')]);
  jest.spyOn(delegationService, 'resolveChain').mockImplementation((async (principalId: string) => {
    const who = auth as { main?: boolean; principal?: { parentPrincipalId?: string | null } };
    const account = String(who.principal?.parentPrincipalId ?? '');
    const link = (id: string, kind: string, parent: string | null, extra: Record<string, unknown> = {}) => ({
      principalId: id, kind, role: kind === 'human' ? (ACCOUNT_ROLES[id] ?? 'user') : null, status: 'active',
      parentPrincipalId: parent, boundTaskId: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 1,
      ownerControlAccountId: null, ...extra,
    });
    return {
      alive: true,
      deadReason: null,
      links: [
        link(principalId, 'service', account, { ownerControlAccountId: who.main ? account : null }),
        link(account, 'human', null),
      ],
    };
  }) as never);

  const repo = await import('../services/AuthorizationRepository');
  jest.spyOn(repo.authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));

  query.mockImplementation(async (sql: string, params?: unknown[]) => {
    const p = params ?? [];
    if (sql.includes('FROM services s')) {
      const id = String(p[0] ?? '').toLowerCase();
      if (id === BOARD_ID) {
        return {
          rows: [{
            id: BOARD_ID, slug: 'board', name: 'Source board', status: 'published', retired_at: null,
            knowledge_query_endpoint: null, knowledge_get_endpoint: null,
            knowledge_claims_mode: 'none', knowledge_subject_mode: 'pairwise',
            knowledge_relevant_groups: [], knowledge_allowed_networks: [],
            knowledge_core_credential_ref: null, knowledge_endpoint_trust: 'default',
            knowledge_endpoint_certificate_pem: null, knowledge_endpoint_certificate_sha256: null,
            current_descriptor_version: 1, descriptor: v2Block(),
          }],
        };
      }
      if (id === RB_ID || id === HIDDEN_ID) {
        return {
          rows: [{
            id, slug: id === RB_ID ? 'relaybrain' : 'hidden',
            name: id === RB_ID ? 'RelayBrain Primary' : 'Source hidden',
            status: 'published', retired_at: null,
            knowledge_query_endpoint: 'https://rb.example.org/gateway/knowledge/search',
            knowledge_get_endpoint: 'https://rb.example.org/gateway/knowledge/get',
            knowledge_claims_mode: 'asserted', knowledge_subject_mode: 'pairwise',
            knowledge_relevant_groups: [GROUP_REL],
            knowledge_allowed_networks: [],
            knowledge_core_credential_ref: 'rb/core',
            knowledge_endpoint_trust: 'default',
            knowledge_endpoint_certificate_pem: null,
            knowledge_endpoint_certificate_sha256: null,
            current_descriptor_version: 5,
            descriptor: v2Block(),
          }],
        };
      }
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO knowledge_assertion_jti')) return { rows: [{ jti: String(p[0]) }] };
    if (sql.includes('pg_extension')) return { rows: [{ has_trgm: true }] };
    if (sql.includes('FROM pg_class c')) {
      return {
        rows: BOARD_SEARCH_INDEX_DEFS.map((def) => ({ name: def.name, valid: true })),
      };
    }
    if (sql.includes('AS total_reports') && sql.includes('AS total_tasks')) {
      return { rows: [{ total_reports: 8, total_tasks: 14, total_skills: 5 }] };
    }
    if (sql.includes('pinned_count') && sql.includes('FROM reports')) {
      return { rows: [{ active_count: 8, archived_count: 2, pinned_count: 3, searchable_count: 7 }] };
    }
    if (sql.includes('todo_count') && sql.includes('FROM tasks')) {
      return {
        rows: [{
          active_count: 14,
          todo_count: 5,
          in_progress_count: 3,
          review_count: 2,
          completed_count: 3,
          stuck_count: 1,
          searchable_count: 14,
        }],
      };
    }
    if (sql.includes('archived_count') && sql.includes('FROM projects')) {
      return { rows: [{ active_count: 4, archived_count: 1 }] };
    }
    if (sql.includes('COUNT(*)::int AS total_count') && sql.includes('FROM skills')) {
      return { rows: [{ total_count: 5 }] };
    }
    if (sql.includes('readable_board AS')) {
      if (sql.includes('AS result_kind')) {
        return {
          rows: [
            { result_kind: 'baseline', prior_baseline: 20, new_count: 0 },
            { result_kind: 'kind', kind_key: 'task', total_count: 14, window_count: 5 },
            { result_kind: 'kind', kind_key: 'report', total_count: 8, window_count: 3 },
            { result_kind: 'kind', kind_key: 'project', total_count: 4, window_count: 1 },
            { result_kind: 'author', author_key: ACCOUNT_ADMIN, author_id: ACCOUNT_ADMIN, author_label: 'Admin', total_count: 26, window_count: 9 },
            { result_kind: 'project', project_key: '__unassigned__', project_label: 'Unassigned', total_count: 26, window_count: 9 },
          ],
        };
      }
      if (sql.includes('AS prior_baseline')) {
        return { rows: [{ prior_baseline: 20, bucket_date: null, new_count: 0 }] };
      }
      if (sql.includes('u.kind_key AS key')) {
        return {
          rows: [
            { key: 'task', total_count: 14, window_count: 5 },
            { key: 'report', total_count: 8, window_count: 3 },
            { key: 'project', total_count: 4, window_count: 1 },
          ],
        };
      }
      if (sql.includes('MAX(u.author_id) AS author_id')) {
        return {
          rows: [{ key: ACCOUNT_ADMIN, author_id: ACCOUNT_ADMIN, label: 'Admin', total_count: 26, window_count: 9 }],
        };
      }
      return {
        rows: [{ key: '__unassigned__', label: 'Unassigned', total_count: 26, window_count: 9 }],
      };
    }
    return { rows: [] };
  });

  dial.mockResolvedValue({ ok: true, status: 200, headers: {}, body: JSON.stringify(ESTATE_ANSWER), peerAddress: '93.184.216.34' });
});

describe('knowledgeStatsUrl', () => {
  it('replaces /knowledge/get or /knowledge/search with /knowledge/stats and rejects unexpected paths', () => {
    expect(knowledgeStatsUrl('https://rb.example.org/knowledge/get')).toBe('https://rb.example.org/knowledge/stats');
    expect(knowledgeStatsUrl('https://rb.example.org/gw/knowledge/search?x=1')).toBe('https://rb.example.org/gw/knowledge/stats');
    expect(knowledgeStatsUrl('https://rb.example.org/other/path')).toBeNull();
    expect(knowledgeStatsUrl('not-a-url')).toBeNull();
  });
});

describe('GET /knowledge-source-content-statistics/:id — audience & concealment', () => {
  it('refuses legacy API keys and unresolved principal sessions before any dial', async () => {
    auth = API_KEY;
    const apiRes = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(apiRes.status).toBe(403);
    expect(apiRes.body.code).toBe('KNOWLEDGE_STATISTICS_REQUIRES_SESSION');

    auth = NO_PRINCIPAL_SESSION;
    const noPrincipal = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(noPrincipal.status).toBe(403);
    expect(noPrincipal.body.code).toBe('PRINCIPAL_REQUIRED');
    expect(dial).not.toHaveBeenCalled();
  });

  it('returns estate statistics for administrator session, root session, and administrator bearer without assertion', async () => {
    for (const caller of [ADMIN_SESSION, ROOT_SESSION, bearerOf(ACCOUNT_ADMIN, 'admin', ['services:read'], true)]) {
      dial.mockClear();
      auth = caller;
      const res = await request(`/knowledge-source-content-statistics/${RB_ID}`);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body).toMatchObject({
        success: true,
        schemaVersion: CONTENT_STATISTICS_SCHEMA,
        sourceId: RB_ID,
        sourceName: 'RelayBrain Primary',
        audience: 'estate',
        supported: true,
        broker: { reachable: true, vaultNotes: { total: 10529 } },
        digestion: { available: true, digested: 42 },
      });
      expect(dial).toHaveBeenCalledTimes(1);
      const sent = dial.mock.calls[0][0] as { url: string; body: string; headers: Record<string, string> };
      expect(sent.url).toBe('https://rb.example.org/gateway/knowledge/stats');
      expect(sent.headers.authorization).toBe('Bearer channel-secret');
      expect(JSON.parse(sent.body)).toEqual({
        protocol_version: 2, stats_version: 3, audience: 'estate',
        growth: { granularity: 'day', windowDays: 90 }, processing: true,
      });
    }
  });

  it('returns own statistics for non-admin session and non-admin bearer with signed assertion & filter, ignoring ?audience=estate', async () => {
    dial.mockResolvedValue({ ok: true, status: 200, headers: {}, body: JSON.stringify(OWN_ANSWER), peerAddress: '93.184.216.34' });
    for (const caller of [READER_SESSION, bearerOf(ACCOUNT_READER, 'user'), bearerOf(ACCOUNT_ADMIN, 'admin', ['knowledge-contents:read', 'services:read'], false)]) {
      dial.mockClear();
      auth = caller;
      const res = await request(`/knowledge-source-content-statistics/${RB_ID}?audience=estate`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        schemaVersion: CONTENT_STATISTICS_SCHEMA,
        sourceId: RB_ID,
        audience: 'own',
        supported: true,
        indexComplete: true,
        readable: { notes: 420, mocs: 18, documents: 7 },
        digestion: { available: true, digested: 5, failed: 1 },
      });
      expect(res.body.broker).toBeUndefined();
      const sent = JSON.parse(dial.mock.calls[0][0].body);
      expect(sent.protocol_version).toBe(2);
      expect(sent.audience).toBe('own');
      expect(sent.filter).toEqual({ version: 2, kinds: ['docs'] });
      expect(typeof sent.assertion).toBe('string');
      const [, payloadB64] = String(sent.assertion).split('.');
      const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      expect(claims.aud).toBe(RB_ID);
      expect(claims.grp).toEqual([GROUP_REL]);
    }
  });

  it('conceals hidden, unknown, non-UUID, and missing-knowledge-contents:read sources behind identical 404 without dialing', async () => {
    auth = READER_SESSION;
    const hidden = await request(`/knowledge-source-content-statistics/${HIDDEN_ID}`);
    const unknown = await request('/knowledge-source-content-statistics/44444444-0000-4000-8000-0000000000ff');
    const malformed = await request('/knowledge-source-content-statistics/not-a-uuid');

    auth = bearerOf(ACCOUNT_READER, 'user', ['services:read']);
    const withoutReadScope = await request(`/knowledge-source-content-statistics/${RB_ID}`);

    for (const res of [hidden, unknown, malformed, withoutReadScope]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, error: 'No such knowledge source', code: 'KNOWLEDGE_SOURCE_NOT_FOUND', message: 'No such knowledge source' });
    }
    expect(dial).not.toHaveBeenCalled();
  });
});

describe('GET /knowledge-source-content-statistics/:id — degradation & fail-closed validation', () => {
  it('returns live board KPIs, created_at growth, and Q8 audience-split pg_trgm searchCoverage for inProcess board source', async () => {
    auth = SESSION('admin', ACCOUNT_ADMIN, {
      scopes: ['knowledge-contents:read', 'services:read', 'reports:read', 'tasks:read', 'projects:read', 'skills:read'],
      authorizationActor: {
        principalId: ACCOUNT_ADMIN,
        handle: 'u-admin',
        role: 'admin',
        scopes: ['knowledge-contents:read', 'services:read', 'reports:read', 'tasks:read', 'projects:read', 'skills:read'],
        authenticated: true,
        delegation: null,
      },
    });
    const estateBoardRes = await request(`/knowledge-source-content-statistics/${BOARD_ID}`);
    expect(estateBoardRes.status).toBe(200);
    expect(estateBoardRes.body).toMatchObject({
      success: true,
      schemaVersion: CONTENT_STATISTICS_SCHEMA,
      sourceId: BOARD_ID,
      sourceName: 'Source board',
      inProcess: true,
      audience: 'estate',
      supported: true,
      board: {
        available: true,
        kpis: {
          reports: { active: 8, archived: 2, pinned: 3 },
          tasks: { active: 14, todo: 5, inProgress: 3, review: 2, completed: 3, stuck: 1 },
          projects: { active: 4, archived: 1 },
          skills: { total: 5 },
        },
        searchCoverage: {
          engine: 'pg_trgm',
          extensionInstalled: true,
          overallCoverageRatio: 1,
        },
      },
    });
    expect(estateBoardRes.body.board.searchCoverage.indexes).toHaveLength(BOARD_SEARCH_INDEX_DEFS.length);
    expect(estateBoardRes.body.board.growth.facets.noteTypes.map((f: any) => f.key)).toContain('task');
    expect(dial).not.toHaveBeenCalled();

    auth = READER_SESSION;
    const ownBoardRes = await request(`/knowledge-source-content-statistics/${BOARD_ID}`);
    expect(ownBoardRes.status).toBe(200);
    expect(ownBoardRes.body.audience).toBe('own');
    expect(ownBoardRes.body.board.kpis.reports.archived).toBeUndefined();
    expect(ownBoardRes.body.board.kpis.projects.archived).toBeUndefined();
    expect(ownBoardRes.body.board.searchCoverage.indexes).toBeUndefined();
    expect(ownBoardRes.body.board.searchCoverage.overallCoverageRatio).toBeUndefined();
    for (const comp of ownBoardRes.body.board.searchCoverage.compartments) {
      expect(comp.totalActiveCount).toBeUndefined();
      expect(comp.coverageRatio).toBeUndefined();
    }
    expect(dial).not.toHaveBeenCalled();

    auth = ADMIN_SESSION;

    dial.mockResolvedValueOnce({ ok: true, status: 404, headers: {}, body: '', peerAddress: '93.184.216.34' });
    const fourOhFour = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(fourOhFour.status).toBe(200);
    expect(fourOhFour.body.supported).toBe(false);

    dial.mockResolvedValueOnce({
      ok: true, status: 200, headers: {},
      body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'not_supported' }),
      peerAddress: '93.184.216.34',
    });
    const notSupported = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(notSupported.status).toBe(200);
    expect(notSupported.body.supported).toBe(false);
  });

  it('preserves broker.reachable: false on estate and indexComplete: false on own, and returns 503 when upstream is unreachable', async () => {
    auth = ADMIN_SESSION;
    dial.mockResolvedValueOnce({
      ok: true, status: 200, headers: {},
      body: JSON.stringify({
        protocol_version: 2,
        audience: 'estate',
        broker: { reachable: false, asOf: null },
        digestion: { available: false },
      }),
      peerAddress: '93.184.216.34',
    });
    const brokerDown = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(brokerDown.status).toBe(200);
    expect(brokerDown.body.broker).toEqual({ reachable: false, asOf: null });

    dial.mockResolvedValueOnce({ ok: false, failure: 'timedOut', reason: 'timeout' });
    const timedOut = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(timedOut.status).toBe(503);
    expect(timedOut.body.code).toBe('SOURCE_UNAVAILABLE');

    auth = READER_SESSION;
    dial.mockResolvedValueOnce({
      ok: true, status: 200, headers: {},
      body: JSON.stringify({
        protocol_version: 2,
        audience: 'own',
        indexComplete: false,
        indexUpdatedAt: null,
        readable: null,
        digestion: { available: true, digested: 1, working: 0, reviewPaused: 0, failed: 0 },
      }),
      peerAddress: '93.184.216.34',
    });
    const building = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(building.status).toBe(200);
    expect(building.body).toMatchObject({ supported: true, indexComplete: false, readable: null });
  });

  it('fails closed (502 SOURCE_PROTOCOL_ERROR) if own contains estate/broker fields or if any stats string contains / or .md', async () => {
    auth = READER_SESSION;
    dial.mockResolvedValueOnce({
      ok: true, status: 200, headers: {},
      body: JSON.stringify({ ...OWN_ANSWER, broker: { reachable: true } }),
      peerAddress: '93.184.216.34',
    });
    const leakedBroker = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(leakedBroker.status).toBe(502);
    expect(leakedBroker.body.code).toBe('SOURCE_PROTOCOL_ERROR');

    auth = ADMIN_SESSION;
    const withSlash = structuredClone(ESTATE_ANSWER);
    withSlash.broker.pipelines[0].label = 'knowledge/shared';
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(withSlash), peerAddress: '93.184.216.34' });
    expect((await request(`/knowledge-source-content-statistics/${RB_ID}`)).status).toBe(502);

    const withMd = structuredClone(ESTATE_ANSWER);
    withMd.broker.pipelines[0].status = 'secret.md';
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(withMd), peerAddress: '93.184.216.34' });
    expect((await request(`/knowledge-source-content-statistics/${RB_ID}`)).status).toBe(502);

    expect(validateOwnStatsResponse({ ...OWN_ANSWER, extra: 1 })).toBeNull();
    expect(validateOwnStatsResponse({ ...OWN_ANSWER, indexComplete: false, readable: OWN_ANSWER.readable })).toBeNull();
    expect(validateEstateStatsResponse({ ...ESTATE_ANSWER, broker: { ...ESTATE_ANSWER.broker, unknown: 1 } })).toBeNull();
  });
});


  it('supports native RelayBrain stats_version 2 estate response and falls back cleanly on 400 from legacy sources', async () => {
    auth = ADMIN_SESSION;

    // 1) Legacy source rejects stats_version: 3 (with and without the processing block) with 400 -> Core retries
    //    without the block, then stats_version: 2, and returns byte-identical estate answer.
    dial
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_request' }), peerAddress: '93.184.216.34' })
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_request' }), peerAddress: '93.184.216.34' })
      .mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(ESTATE_ANSWER), peerAddress: '93.184.216.34' });
    const fallbackRes = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(fallbackRes.status).toBe(200);
    expect(dial).toHaveBeenCalledTimes(3);
    expect(JSON.parse(dial.mock.calls[0][0].body)).toEqual({ protocol_version: 2, stats_version: 3, audience: 'estate', growth: { granularity: 'day', windowDays: 90 }, processing: true });
    expect(JSON.parse(dial.mock.calls[1][0].body)).toEqual({ protocol_version: 2, stats_version: 3, audience: 'estate', growth: { granularity: 'day', windowDays: 90 } });
    expect(JSON.parse(dial.mock.calls[2][0].body)).toEqual({ protocol_version: 2, stats_version: 2, audience: 'estate' });
    expect(fallbackRes.body.broker).toEqual(ESTATE_ANSWER.broker);
    expect(fallbackRes.body.native).toBeUndefined();

    // 2) Standalone RelayBrain native stats_version: 2 payload with broker.reachable: false
    dial.mockReset();
    const nativePayload = {
      protocol_version: 2,
      stats_version: 2,
      audience: 'estate',
      broker: { reachable: false, asOf: null },
      native: {
        available: true,
        notes: {
          total: 24,
          mocs: 3,
          documents: 5,
          links: 19,
          orphans: 2,
          byTier: { shared: 12, public: 2, groups: 4, projects: 3, personal: 3 },
        },
        vectors: {
          available: true,
          activeGeneration: 'gen-1',
          modelId: 'bge-m3',
          dimensions: 1024,
          indexedItems: 24,
          chunks: 88,
          projections: 24,
        },
        storage: { casObjects: 5, casBytes: 1048576 },
      },
      digestion: { available: true, digested: 5, working: 0, reviewPaused: 0, failed: 0 },
    };
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(nativePayload), peerAddress: '93.184.216.34' });
    const nativeRes = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(nativeRes.status).toBe(200);
    expect(nativeRes.body.native).toEqual(nativePayload.native);
    expect(nativeRes.body.broker).toEqual({ reachable: false, asOf: null });
  });

describe('E1126 — RelayBrain e5c454f3 exact stats_version: 2 answers (stats_door._handle_estate_v2 / _handle_own_v2)', () => {
  // Byte-for-byte the JSON RelayBrain's turnkey PG estate emits (json.dumps(..., separators=(",", ":"))),
  // as pinned by fix-e1126-rb in RelayBrain tests/test_stats_door.py StatsV2ContractTests (#484): the
  // keyword-only estate answer is exactly the 401 bytes the clean-room gateway logged and Core rejected.
  const RB_V2_ESTATE_BODY = '{"protocol_version":2,"stats_version":2,"audience":"estate","nativeStore":{"available":true,'
    + '"asOf":"2026-11-29T03:30:55Z","notes":4,"mocs":1,"documents":2,"wikilinkEdges":3,"compartments":9,'
    + '"vectors":{"activeGeneration":false,"dimensions":null,"metric":null,"indexed":false,"projectionsCount":0,"coverageRatio":0.0}},'
    + '"digestion":{"available":true,"working":1,"digested":2,"reviewPaused":0,"failed":0}}';
  const RB_V2_ESTATE_VECTORS_BODY = '{"protocol_version":2,"stats_version":2,"audience":"estate","nativeStore":{"available":true,'
    + '"asOf":"2026-11-29T03:30:55Z","notes":24,"mocs":3,"documents":5,"wikilinkEdges":19,"compartments":9,'
    + '"vectors":{"activeGeneration":true,"dimensions":1024,"metric":"cosine","indexed":true,"projectionsCount":12,"coverageRatio":0.75}},'
    + '"digestion":{"available":true,"working":1,"digested":4,"reviewPaused":0,"failed":0}}';
  const RB_V2_ESTATE_NO_PG_BODY = '{"protocol_version":2,"stats_version":2,"audience":"estate","nativeStore":{"available":false},'
    + '"digestion":{"available":true,"working":3,"digested":3,"reviewPaused":1,"failed":1}}';
  const RB_V2_ESTATE_NO_PG_NO_DIGEST_BODY = '{"protocol_version":2,"stats_version":2,"audience":"estate",'
    + '"nativeStore":{"available":false},"digestion":{"available":false}}';
  const RB_V2_OWN_BODY = '{"protocol_version":2,"stats_version":2,"audience":"own","indexComplete":true,'
    + '"indexUpdatedAt":"2026-11-29T03:20:01Z","readable":{"notes":5,"mocs":1,"documents":2,"wikilinkEdges":3,"orphans":1,'
    + '"byTier":{"note":2,"moc":1,"document":2}},"digestion":{"available":true,"working":0,"digested":2,"reviewPaused":0,"failed":0}}';
  const RB_V2_OWN_EMPTY_BODY = '{"protocol_version":2,"stats_version":2,"audience":"own","indexComplete":true,"indexUpdatedAt":null,'
    + '"readable":{"notes":0,"mocs":0,"documents":0,"wikilinkEdges":0,"orphans":0,"byTier":{}},'
    + '"digestion":{"available":true,"working":0,"digested":0,"reviewPaused":0,"failed":0}}';
  const answer = (body: string, status = 200) => ({ ok: true, status, headers: {}, body, peerAddress: '93.184.216.34' });

  it('accepts the exact turnkey estate answer (no broker block) as native stats instead of 502 SOURCE_PROTOCOL_ERROR', async () => {
    auth = ADMIN_SESSION;
    dial.mockReset();
    expect(Buffer.byteLength(RB_V2_ESTATE_BODY, 'utf8')).toBe(401);
    dial.mockResolvedValueOnce(answer(RB_V2_ESTATE_BODY));
    const res = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(res.status).toBe(200);
    expect(dial).toHaveBeenCalledTimes(1);
    expect(JSON.parse(dial.mock.calls[0][0].body)).toEqual({ protocol_version: 2, stats_version: 3, audience: 'estate', growth: { granularity: 'day', windowDays: 90 }, processing: true });
    expect(res.body).toEqual({
      success: true,
      schemaVersion: CONTENT_STATISTICS_SCHEMA,
      sourceId: RB_ID,
      sourceName: 'RelayBrain Primary',
      supported: true,
      audience: 'estate',
      broker: { reachable: false, asOf: null },
      native: {
        available: true,
        asOf: '2026-11-29T03:30:55Z',
        notes: { total: 4, mocs: 1, documents: 2, links: 3, orphans: null, byTier: null, compartments: 9 },
        vectors: {
          available: false,
          activeGeneration: null,
          modelId: null,
          dimensions: null,
          indexedItems: null,
          chunks: null,
          projections: 0,
          metric: null,
          coverageRatio: 0,
        },
      },
      digestion: { available: true, digested: 2, working: 1, reviewPaused: 0, failed: 0 },
    });
  });

  it('maps indexed vectors and keeps unreported fields null (never faked zeros)', () => {
    const v = validateEstateStatsResponse(JSON.parse(RB_V2_ESTATE_VECTORS_BODY));
    expect(v).not.toBeNull();
    expect(v?.native?.notes).toEqual({ total: 24, mocs: 3, documents: 5, links: 19, orphans: null, byTier: null, compartments: 9 });
    expect(v?.native?.vectors).toEqual({
      available: true, activeGeneration: null, modelId: null, dimensions: 1024,
      indexedItems: null, chunks: null, projections: 12, metric: 'cosine', coverageRatio: 0.75,
    });
    expect(v?.digestion).toEqual({ available: true, digested: 4, working: 1, reviewPaused: 0, failed: 0 });
  });

  it('fails closed on any drift from the exact v2 estate contract', () => {
    const base = JSON.parse(RB_V2_ESTATE_VECTORS_BODY);
    const mutate = (fn: (o: any) => void) => { const o = structuredClone(base); fn(o); return validateEstateStatsResponse(o); };
    expect(mutate((o) => { o.broker = { reachable: false, asOf: null }; })).toBeNull();
    expect(mutate((o) => { o.native = { available: false }; })).toBeNull();
    expect(mutate((o) => { o.extra = 1; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.extra = 1; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.vectors.extra = 1; })).toBeNull();
    expect(mutate((o) => { delete o.nativeStore.vectors; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.notes = -1; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.compartments = 1.5; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.vectors.indexed = 'yes'; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.vectors.coverageRatio = 1.5; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.vectors.metric = 'cos/ine'; })).toBeNull();
    expect(mutate((o) => { o.nativeStore.asOf = 'vault/secret.md'; })).toBeNull();
    expect(mutate((o) => { o.nativeStore = { available: false, notes: 0 }; })).toBeNull();
    expect(mutate((o) => { o.stats_version = 3; })).toBeNull();
  });

  it('turnkey v2 answer without a PG store re-asks with the legacy v1 body so kf-broker estate stats stay intact', async () => {
    auth = ADMIN_SESSION;
    dial.mockReset();
    dial
      .mockResolvedValueOnce(answer(RB_V2_ESTATE_NO_PG_BODY))
      .mockResolvedValueOnce(answer(JSON.stringify(ESTATE_ANSWER)));
    const res = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(res.status).toBe(200);
    expect(dial).toHaveBeenCalledTimes(2);
    expect(JSON.parse(dial.mock.calls[0][0].body)).toEqual({ protocol_version: 2, stats_version: 3, audience: 'estate', growth: { granularity: 'day', windowDays: 90 }, processing: true });
    expect(JSON.parse(dial.mock.calls[1][0].body)).toEqual({ protocol_version: 2, audience: 'estate' });
    expect(res.body.broker).toEqual(ESTATE_ANSWER.broker);
    expect(res.body.native).toBeUndefined();

    // Legacy re-ask failing keeps the honest v2 answer (native unavailable, digestion relayed).
    dial.mockReset();
    dial
      .mockResolvedValueOnce(answer(RB_V2_ESTATE_NO_PG_BODY))
      .mockResolvedValueOnce(answer(JSON.stringify({ error: 'unavailable' }), 503));
    const kept = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(kept.status).toBe(200);
    expect(kept.body.broker).toEqual({ reachable: false, asOf: null });
    expect(kept.body.native).toEqual({ available: false });
    expect(kept.body.digestion).toEqual({ available: true, digested: 3, working: 3, reviewPaused: 1, failed: 1 });

    // RelayBrain's exact no-PG answer (digestion unavailable too) with a legacy source that 400s the v1 re-ask.
    dial.mockReset();
    dial
      .mockResolvedValueOnce(answer(RB_V2_ESTATE_NO_PG_NO_DIGEST_BODY))
      .mockResolvedValueOnce(answer(JSON.stringify({ error: 'invalid_request' }), 400));
    const bare = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(bare.status).toBe(200);
    expect(bare.body.native).toEqual({ available: false });
    expect(bare.body.digestion).toEqual({ available: false });
  });

  it('accepts the exact own v2 answer whose byTier is a note-type map (or {}) as byNoteType', async () => {
    const own = validateOwnStatsResponse(JSON.parse(RB_V2_OWN_BODY));
    expect(own).toEqual({
      audience: 'own',
      indexComplete: true,
      indexUpdatedAt: '2026-11-29T03:20:01Z',
      readable: { notes: 5, mocs: 1, documents: 2, wikilinkEdges: 3, orphans: 1, byTier: null, byNoteType: { note: 2, moc: 1, document: 2 } },
      digestion: { available: true, digested: 2, working: 0, reviewPaused: 0, failed: 0 },
    });
    expect(validateOwnStatsResponse(JSON.parse(RB_V2_OWN_EMPTY_BODY))?.readable)
      .toEqual({ notes: 0, mocs: 0, documents: 0, wikilinkEdges: 0, orphans: 0, byTier: null, byNoteType: {} });

    // Legacy (no stats_version) answers must still carry all six compartment tiers.
    const legacy = JSON.parse(RB_V2_OWN_BODY);
    delete legacy.stats_version;
    expect(validateOwnStatsResponse(legacy)).toBeNull();
    // Note-type keys stay slug-bounded; broker/estate keys stay forbidden.
    const badKey = JSON.parse(RB_V2_OWN_BODY);
    badKey.readable.byTier = { 'a/b': 1 };
    expect(validateOwnStatsResponse(badKey)).toBeNull();
    const withBroker = JSON.parse(RB_V2_OWN_BODY);
    withBroker.broker = { reachable: false };
    expect(validateOwnStatsResponse(withBroker)).toBeNull();
    // v2 vault fallback (no PG source) with all six compartment tiers keeps byTier.
    const vault = JSON.parse(RB_V2_OWN_BODY);
    vault.readable.byTier = { shared: 1, public: 0, groups: 0, projects: 1, personal: 1, sources: 0 };
    expect(validateOwnStatsResponse(vault)?.readable?.byTier).toEqual(vault.readable.byTier);
    expect(validateOwnStatsResponse(vault)?.readable?.byNoteType).toBeUndefined();
  });
});

describe('OpenAPI & MCP contract parity (E537 4 planes)', () => {
  it('documents /all and /{id} in OpenAPI and exposes relayhall_knowledge_content_statistics_get with default all', async () => {
    const spec = buildOpenApiSpec() as { paths: Record<string, Record<string, unknown>> };
    expect(spec.paths['/knowledge-source-content-statistics/all']).toBeDefined();
    expect(spec.paths['/knowledge-source-content-statistics/{id}']).toBeDefined();
    expect(Object.keys(spec.paths['/knowledge-source-content-statistics/{id}']).filter((k) => !k.startsWith('x-'))).toEqual(['get']);

    const tool = toolByName('relayhall_knowledge_content_statistics_get');
    expect(tool).toBeDefined();
    expect(tool!.plane).toBe('introspection');
    expect(tool!.scope).toBe(requiredScopeFor('GET', `/knowledge-source-content-statistics/${RB_ID}`));
    expect(tool!.scope).toBe(requiredScopeFor('GET', '/knowledge-source-content-statistics/all'));
    expect((tool!.inputSchema as { required?: string[] }).required).toEqual([]);

    const captured: Array<{ method: string; path: string }> = [];
    auth = ADMIN_SESSION;
    const boardSpy = jest.spyOn(mcpRest, 'board').mockImplementation((async (_ctx: unknown, call: { method: string; path: string }) => {
      captured.push({ method: call.method, path: call.path });
      const allRes = await request('/knowledge-source-content-statistics/all');
      return allRes.body as Record<string, unknown>;
    }) as never);
    const text = await tool!.handler(
      { windowDays: 30, granularity: 'day' },
      { authorization: 'Bearer mock', toolName: tool!.name },
    );
    boardSpy.mockRestore();
    expect(captured).toEqual([{ method: 'GET', path: '/knowledge-source-content-statistics/all?granularity=day&windowDays=30' }]);
    expect(text).toContain('All sources [audience: estate]');
    expect(text).toContain('Source board');
  });
});

describe('GET /knowledge-source-content-statistics/all — All sources aggregator (E1549 Slice 2)', () => {
  it('aggregates board and online external source into 1 aligned overview without N+1 fan-out from client', async () => {
    auth = SESSION('admin', ACCOUNT_ADMIN, {
      scopes: ['knowledge-contents:read', 'services:read', 'reports:read', 'tasks:read', 'projects:read', 'skills:read'],
      authorizationActor: {
        principalId: ACCOUNT_ADMIN,
        handle: 'u-admin',
        role: 'admin',
        scopes: ['knowledge-contents:read', 'services:read', 'reports:read', 'tasks:read', 'projects:read', 'skills:read'],
        authenticated: true,
        delegation: null,
      },
    });
    const res = await request('/knowledge-source-content-statistics/all');
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('all');
    expect(res.body.audience).toBe('estate');
    expect(res.body.combined).toMatchObject({
      sourcesTotal: 3,
      sourcesOnline: 3,
      sourcesUnavailable: 0,
      boardReports: 8,
      boardTasks: 14,
      boardProjects: 4,
      boardSkills: 5,
      externalNotes: 10529 * 2,
    });
    expect(res.body.growth.series).toHaveLength(3);
    expect(res.body.sources[0].inProcess).toBe(true);
  });

  it('counts Board mirrors for the source and avoids duplicating them in the searchable total', async () => {
    auth = ADMIN_SESSION;
    const pipelines = ['board', 'notes', 'documents'].map((name) => ({
      name, queued: 0, running: 0, retrying: 0, failed: 0, done: 0, completedLastHour: 0, secondsPerItem: 2, etaSeconds: 0, oldestPendingAt: null,
    }));
    dial.mockResolvedValue({
      ok: true, status: 200, headers: {}, peerAddress: '93.184.216.34',
      body: JSON.stringify({
        protocol_version: 2, stats_version: 3, audience: 'estate',
        nativeStore: { available: true, asOf: '2026-12-11T12:00:00Z', notes: 3, mocs: 0, documents: 1, wikilinkEdges: 0, orphans: 0, compartments: 2, byTier: {}, byNoteType: {}, storage: { casObjects: 1, casBytes: 1 }, vectors: { activeGeneration: null, dimensions: null, metric: null, indexedItems: 0, chunks: 0, projectionsCount: 0, coverageRatio: 0 } },
        digestion: { available: true, digested: 1, working: 0, reviewPaused: 0, failed: 0 },
        processing: {
          available: true, updatedAt: '2026-12-11T12:00:00Z', stale: false, state: 'idle', pending: 0, etaSeconds: 0, pipelines,
          inventory: { items: 19, chunks: 60, vectors: 60, byCategory: [
            { category: 'relaybrain:document', items: 1, chunks: 8, vectors: 8 },
            { category: 'relaybrain:note', items: 3, chunks: 6, vectors: 6 },
            { category: 'relayhall:report', items: 5, chunks: 23, vectors: 23 },
            { category: 'relayhall:task', items: 10, chunks: 23, vectors: 23 },
          ] },
          items: [], itemsTruncated: false,
        },
      }),
    });
    const res = await request('/knowledge-source-content-statistics/all');
    expect(res.status).toBe(200);
    const external = res.body.sources.filter((s: any) => !s.inProcess && s.status === 'ok');
    expect(external.length).toBeGreaterThan(0);
    for (const s of external) {
      expect(s).toMatchObject({ notesCount: 3, documentsCount: 1, mirroredCount: 15, summaryCount: 19 });
    }
    // A source without processing still contributes the same logical object count.
    const withoutProcessing = JSON.parse((await dial.mock.results[0].value).body);
    delete withoutProcessing.processing;
    dial.mockResolvedValue({ ok: true, status: 200, headers: {}, peerAddress: '93.184.216.34', body: JSON.stringify(withoutProcessing) });
    const plain = await request('/knowledge-source-content-statistics/all');
    expect(res.body.combined.searchableObjects).toBe(plain.body.combined.searchableObjects);
  });

  it('degrades unavailable external sources honestly (null external totals, status: unavailable) while keeping board live', async () => {
    auth = READER_SESSION;
    dial.mockResolvedValue({ ok: false, error: 'connect ECONNREFUSED' });
    const res = await request('/knowledge-source-content-statistics/all');
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('all');
    expect(res.body.audience).toBe('own');
    expect(res.body.combined.externalNotes).toBeNull();
    expect(res.body.combined.externalDocuments).toBeNull();
    expect(res.body.combined.externalSourcesUnavailable).toBe(1);
    const rbEntry = res.body.sources.find((s: any) => s.sourceId === RB_ID);
    expect(rbEntry.status).toBe('unavailable');
    expect(rbEntry.summaryCount).toBeNull();
    const boardEntry = res.body.sources.find((s: any) => s.sourceId === BOARD_ID);
    expect(boardEntry.status).toBe('ok');
  });

  it('rejects invalid query values on /all with 400 INVALID_QUERY_VALUE', async () => {
    auth = ADMIN_SESSION;
    expect((await request('/knowledge-source-content-statistics/all?windowDays=14')).status).toBe(400);
    expect((await request('/knowledge-source-content-statistics/all?project=not-a-uuid')).status).toBe(400);
    expect((await request('/knowledge-source-content-statistics/all?kind=bad/kind')).status).toBe(400);
  });
});

describe('67d069c5 (Overview v2) — stats_version: 3 estate, own Q8 isolation, growth filters, and v3->v2->v1 fallback', () => {
  const COMP_ID = '55555555-5555-4555-8555-555555555555';
  const GROWTH = {
    granularity: 'week',
    windowDays: 365,
    priorBaselineTotal: 100,
    buckets: [
      {
        bucketDate: '2026-12-01',
        newNotes: 4,
        newDocuments: 2,
        newTotal: 6,
        cumulativeNotes: 84,
        cumulativeDocuments: 22,
        cumulativeTotal: 106,
      },
    ],
    facets: {
      compartments: [{ id: COMP_ID, label: 'Homelab Infra', kind: 'project', count: 14 }],
      noteTypes: [{ key: 'moc', label: 'Topic map', category: 'moc', count: 3 }],
      authors: [{ key: 'u-1', displayName: 'Paulina', count: 14 }],
    },
  };

  it('validates and relays full nativeStore v3 estate answer with growth query forwarding', async () => {
    auth = ADMIN_SESSION;
    const v3Estate = {
      protocol_version: 2,
      stats_version: 3,
      audience: 'estate',
      nativeStore: {
        available: true,
        asOf: '2026-12-08T22:00:00Z',
        notes: 120,
        mocs: 12,
        documents: 24,
        wikilinkEdges: 310,
        orphans: 5,
        compartments: 8,
        byTier: { shared: 60, projects: 40, personal: 15, groups: 5 },
        byNoteType: { note: 84, moc: 12, document: 24 },
        storage: { casObjects: 148, casBytes: 12_582_912 },
        vectors: {
          activeGeneration: '9a2f1e08',
          modelId: 'bge-m3',
          dimensions: 1024,
          metric: 'cosine',
          indexedItems: 118,
          chunks: 6840,
          projectionsCount: 6840,
          coverageRatio: 0.983,
        },
        growth: GROWTH,
      },
      digestion: { available: true, digested: 22, working: 1, reviewPaused: 1, failed: 0 },
    };
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(v3Estate), peerAddress: '93.184.216.34' });

    const res = await request(`/knowledge-source-content-statistics/${RB_ID}?granularity=week&windowDays=365&compartment=${COMP_ID}&noteType=moc&author=u-1`);
    expect(res.status).toBe(200);
    expect(JSON.parse(dial.mock.calls[0][0].body)).toEqual({
      protocol_version: 2,
      stats_version: 3,
      audience: 'estate',
      growth: {
        granularity: 'week',
        windowDays: 365,
        compartment: COMP_ID,
        noteType: 'moc',
        author: 'u-1',
      },
      processing: true,
    });
    expect(res.body.native).toMatchObject({
      available: true,
      notes: {
        total: 120,
        orphans: 5,
        byTier: { shared: 60, public: 0, groups: 5, projects: 40, personal: 15 },
        byNoteType: { note: 84, moc: 12, document: 24 },
      },
      storage: { casObjects: 148, casBytes: 12_582_912 },
      vectors: {
        available: true,
        activeGeneration: '9a2f1e08',
        modelId: 'bge-m3',
        indexedItems: 118,
        chunks: 6840,
        coverageRatio: 0.983,
      },
      growth: GROWTH,
    });
  });

  it('keeps processing aggregate-only and isolates an invalid optional block', async () => {
    auth = ADMIN_SESSION;
    const processing = {
      available: true,
      updatedAt: '2026-12-11T11:55:07Z',
      stale: false,
      state: 'working',
      pending: 3,
      etaSeconds: 42,
      pipelines: [
        { name: 'board', queued: 2, running: 1, retrying: 0, failed: 0, done: 45, completedLastHour: 15, secondsPerItem: 0.47, etaSeconds: 42, oldestPendingAt: '2026-12-11T11:54:00Z' },
        { name: 'notes', queued: 0, running: 0, retrying: 0, failed: 0, done: 3, completedLastHour: 0, secondsPerItem: 2, etaSeconds: 0, oldestPendingAt: null },
        { name: 'documents', queued: 0, running: 0, retrying: 0, failed: 0, done: 0, completedLastHour: 0, secondsPerItem: 60, etaSeconds: 0, oldestPendingAt: null },
      ],
      inventory: { items: 18, chunks: 52, vectors: 52, byCategory: [{ category: 'relayhall:report', items: 5, chunks: 23, vectors: 23 }] },
      items: [{ kind: 'report', id: 'c18d9e38-d9e9-4c26-bc7b-8388b0770637', version: 1, updatedAt: '2026-12-11T11:24:27Z', chunks: 2, vectors: 2 }],
      itemsTruncated: false,
    };
    const estate = {
      protocol_version: 2,
      stats_version: 3,
      audience: 'estate',
      nativeStore: { available: true, asOf: '2026-12-08T22:00:00Z', notes: 3, mocs: 0, documents: 0, wikilinkEdges: 0, orphans: 0, compartments: 1, byTier: {}, byNoteType: {}, storage: { casObjects: 1, casBytes: 1 }, vectors: { activeGeneration: null, dimensions: null, metric: null, indexedItems: 0, chunks: 0, projectionsCount: 0, coverageRatio: 0 } },
      digestion: { available: true, digested: 0, working: 0, reviewPaused: 0, failed: 0 },
      processing,
    };
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(estate), peerAddress: '93.184.216.34' });
    const res = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(res.status).toBe(200);
    expect(res.body.processing).toEqual({ ...processing, items: [] });

    auth = ROOT_SESSION;
    const draftRef = processing.items[0].id;
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify({
      ...estate, processing: { ...processing, itemsTruncated: true, items: [
        { ...processing.items[0], title: 'Legacy preview row' },
        { kind: 'note', id: 'ab'.repeat(16), version: 1 },
      ] },
    }), peerAddress: '93.184.216.34' });
    const mixedVersion = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(mixedVersion.status).toBe(200);
    expect(mixedVersion.body.processing).toEqual({ ...processing, items: [], itemsTruncated: false });
    expect(JSON.stringify(mixedVersion.body)).not.toContain(draftRef);
    expect(JSON.parse(dial.mock.calls.at(-1)![0].body)).not.toHaveProperty('processing_board_items');

    const tampered = (change: (p: any) => void) => {
      const copy = structuredClone(estate) as any;
      change(copy.processing);
      return validateEstateStatsResponse(copy);
    };
    expect(tampered((p) => { delete p.items; delete p.itemsTruncated; })?.processing)
      .toEqual({ ...processing, items: [] });
    expect(tampered((p) => { p.items = { unknownShape: 'legacy/file/path' }; })?.processing)
      .toEqual({ ...processing, items: [] });
    expect(tampered((p) => { p.pipelines.reverse(); })?.processing).toEqual({ available: false, reason: 'invalid' });
    expect(tampered((p) => { p.pending = -1; })?.processing).toEqual({ available: false, reason: 'invalid' });
    expect(validateProcessing({ available: false, reason: 'missing' })).toEqual({ available: false, reason: 'missing' });
    expect(tampered((p) => { p.inventory.byCategory[0].items = 1.5; })?.native).toBeDefined();
  });

  it('rejects invalid growth query params with 400 INVALID_QUERY_VALUE before dialing', async () => {
    auth = ADMIN_SESSION;
    expect((await request(`/knowledge-source-content-statistics/${RB_ID}?granularity=hour`)).status).toBe(400);
    expect((await request(`/knowledge-source-content-statistics/${RB_ID}?windowDays=14`)).status).toBe(400);
    expect((await request(`/knowledge-source-content-statistics/${RB_ID}?compartment=not-a-uuid`)).status).toBe(400);
    expect((await request(`/knowledge-source-content-statistics/${RB_ID}?noteType=bad/type`)).status).toBe(400);
    expect(dial).not.toHaveBeenCalled();
  });

  it('falls back through v3 -> 400 -> v3 without processing -> 400 -> v2 -> 400 -> v1 legacy estate cleanly', async () => {
    auth = ADMIN_SESSION;
    dial
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: '{}', peerAddress: '93.184.216.34' })
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: '{}', peerAddress: '93.184.216.34' })
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: '{}', peerAddress: '93.184.216.34' })
      .mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(ESTATE_ANSWER), peerAddress: '93.184.216.34' });
    const res = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(res.status).toBe(200);
    expect(dial).toHaveBeenCalledTimes(4);
    expect(JSON.parse(dial.mock.calls[0][0].body)).toMatchObject({ stats_version: 3, processing: true });
    expect(JSON.parse(dial.mock.calls[1][0].body).stats_version).toBe(3);
    expect(JSON.parse(dial.mock.calls[1][0].body).processing).toBeUndefined();
    expect(JSON.parse(dial.mock.calls[2][0].body).stats_version).toBe(2);
    expect(JSON.parse(dial.mock.calls[3][0].body).stats_version).toBeUndefined();
    expect(res.body.broker).toEqual(ESTATE_ANSWER.broker);
  });

  it('validates Q8-scoped own v3 readable answer and refuses storage or vectors side-channels on own', async () => {
    auth = READER_SESSION;
    const v3Own = {
      protocol_version: 2,
      stats_version: 3,
      audience: 'own',
      indexComplete: true,
      indexUpdatedAt: '2026-12-08T22:00:00Z',
      readable: {
        notes: 14,
        mocs: 2,
        documents: 4,
        wikilinkEdges: 11,
        orphans: 1,
        compartments: 3,
        byTier: { shared: 6, projects: 5, personal: 3 },
        byNoteType: { note: 8, moc: 2, document: 4 },
        growth: GROWTH,
      },
      digestion: { available: true, digested: 4, working: 0, reviewPaused: 0, failed: 0 },
    };
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(v3Own), peerAddress: '93.184.216.34' });

    const res = await request(`/knowledge-source-content-statistics/${RB_ID}`);
    expect(res.status).toBe(200);
    expect(res.body.readable).toMatchObject({
      notes: 14,
      compartments: 3,
      byTier: { shared: 6, public: 0, groups: 0, projects: 5, personal: 3, sources: 0 },
      byNoteType: { note: 8, moc: 2, document: 4 },
      growth: GROWTH,
    });

    // Q8: own response carrying storage or vectors must fail closed.
    const badStorage = JSON.parse(JSON.stringify(v3Own));
    badStorage.readable.storage = { casObjects: 1, casBytes: 100 };
    expect(validateOwnStatsResponse(badStorage)).toBeNull();
    const badVectors = JSON.parse(JSON.stringify(v3Own));
    badVectors.readable.vectors = { activeGeneration: '9a2f1e08' };
    expect(validateOwnStatsResponse(badVectors)).toBeNull();
  });

  it('46034d41 parity: accepts sparse byTier, repositories/other tiers, group/repository kinds, dotted noteTypes, and GGUF modelId on estate + own', async () => {
    const compGroup = '66666666-6666-4666-8666-666666666666';
    const compRepo = '77777777-7777-4777-8777-777777777777';
    const liveGrowth = {
      granularity: 'day',
      windowDays: 90,
      priorBaselineTotal: 11600,
      buckets: [
        {
          bucketDate: '2026-12-08',
          newNotes: 41,
          newDocuments: 14,
          newTotal: 55,
          cumulativeNotes: 11641,
          cumulativeDocuments: 14,
          cumulativeTotal: 11655,
        },
      ],
      facets: {
        compartments: [
          { id: COMP_ID, label: 'Shared Base', kind: 'base', count: 3034 },
          { id: compGroup, label: 'Ops Team', kind: 'group', count: 42 },
          { id: compRepo, label: 'RelayHall Repo', kind: 'repository', count: 18 },
        ],
        noteTypes: [
          { key: 'relayhall-report-snapshot', label: 'Report snapshot', category: 'report', count: 120 },
          { key: 'Release.v2', label: 'Release v2', category: 'release', count: 9 },
        ],
        authors: [
          { key: 'u-1', displayName: 'Paulina', count: 100 },
        ],
      },
    };

    auth = ADMIN_SESSION;
    const liveEstate = {
      protocol_version: 2,
      stats_version: 3,
      audience: 'estate',
      nativeStore: {
        available: true,
        asOf: '2026-12-09T03:45:00Z',
        notes: 11655,
        mocs: 210,
        documents: 640,
        wikilinkEdges: 9420,
        orphans: 12,
        compartments: 14,
        byTier: { shared: 3034, personal: 922, projects: 7699 },
        byNoteType: { canonical: 10, 'document-import': 220, 'relayhall-report-snapshot': 120, 'Release.v2': 9 },
        storage: { casObjects: 1850, casBytes: 98_000_000 },
        vectors: {
          activeGeneration: '3cc9226f',
          modelId: 'bge-m3-GGUF',
          dimensions: 1024,
          metric: 'cosine',
          indexed: true,
          indexedItems: 11600,
          chunks: 84200,
          projectionsCount: 84200,
          coverageRatio: 0.995,
        },
        growth: liveGrowth,
      },
      digestion: { available: true, digested: 635, working: 3, reviewPaused: 1, failed: 1 },
    };
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(liveEstate), peerAddress: '93.184.216.34' });
    const estateRes = await request(`/knowledge-source-content-statistics/${RB_ID}?noteType=Release.v2`);
    expect(estateRes.status).toBe(200);
    expect(estateRes.body.native.notes.byTier).toEqual({
      shared: 3034, public: 0, groups: 0, projects: 7699, personal: 922, repositories: 0, other: 0,
    });
    expect(estateRes.body.native.growth.facets.compartments.map((c: any) => c.kind)).toEqual(['base', 'group', 'repository']);

    // Unknown byTier key and unknown compartment kind must still fail closed on estate & own.
    const badEstateTier = structuredClone(liveEstate);
    (badEstateTier.nativeStore.byTier as any).rogue = 1;
    expect(validateEstateStatsResponse(badEstateTier)).toBeNull();
    const badKind = structuredClone(liveEstate);
    badKind.nativeStore.growth.facets.compartments[0].kind = 'admin';
    expect(validateEstateStatsResponse(badKind)).toBeNull();

    // Own v3 with repositories + other + sparse omission + group/repository compartment kinds.
    auth = READER_SESSION;
    const liveOwn = {
      protocol_version: 2,
      stats_version: 3,
      audience: 'own',
      indexComplete: true,
      indexUpdatedAt: '2026-12-09T03:45:00Z',
      readable: {
        notes: 11715,
        mocs: 210,
        documents: 640,
        wikilinkEdges: 9420,
        orphans: 12,
        compartments: 14,
        byTier: { shared: 3034, personal: 922, projects: 7699, repositories: 18, other: 42 },
        byNoteType: { canonical: 10, 'document-import': 220, 'Release.v2': 9 },
        growth: liveGrowth,
      },
      digestion: { available: true, digested: 635, working: 3, reviewPaused: 1, failed: 1 },
    };
    dial.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(liveOwn), peerAddress: '93.184.216.34' });
    const ownRes = await request(`/knowledge-source-content-statistics/${RB_ID}?noteType=Release.v2`);
    expect(ownRes.status).toBe(200);
    expect(ownRes.body.readable.byTier).toEqual({
      shared: 3034, public: 0, groups: 0, projects: 7699, personal: 922, sources: 0, repositories: 18, other: 42,
    });
    expect(ownRes.body.readable.growth.facets.compartments.map((c: any) => c.kind)).toEqual(['base', 'group', 'repository']);
  });
});

describe('Task 72ed3810: admin ?audience=own scope pairing and Board publication Off status', () => {
  it('allows admin to request ?audience=own with full §5.2 reader assertion while locking non-admin to own', async () => {
    auth = ADMIN_SESSION;
    dial.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {},
      body: JSON.stringify({
        protocol_version: 2,
        stats_version: 3,
        audience: 'own',
        indexComplete: true,
        indexUpdatedAt: '2026-12-12T23:14:51Z',
        readable: {
          notes: 42,
          mocs: 2,
          documents: 1,
          wikilinkEdges: 30,
          orphans: 3,
          compartments: 2,
          byTier: null,
          byNoteType: { note: 41, document: 1 },
          graphPredicateVersion: 'rb_v3',
          connectivityFilterSupported: true,
        },
        digestion: { available: true, digested: 1, working: 0, reviewPaused: 0, failed: 0 },
      }),
      peerAddress: '93.184.216.34',
    });

    const adminOwnRes = await request(`/knowledge-source-content-statistics/${RB_ID}?audience=own`);
    expect(adminOwnRes.status).toBe(200);
    expect(adminOwnRes.body.audience).toBe('own');
    expect(adminOwnRes.body.readable.orphans).toBe(3);
    expect(adminOwnRes.body.readable.connectivityFilterSupported).toBe(true);
    const sentBody = JSON.parse(dial.mock.calls[0][0].body);
    expect(sentBody.audience).toBe('own');
    expect(typeof sentBody.assertion).toBe('string');

    // Non-admin asking for ?audience=estate still stays strictly on own
    auth = READER_SESSION;
    dial.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {},
      body: JSON.stringify({
        protocol_version: 2,
        audience: 'own',
        indexComplete: true,
        indexUpdatedAt: '2026-12-12T23:14:51Z',
        readable: { notes: 5, mocs: 1, documents: 0, wikilinkEdges: 2, orphans: 1, byTier: { shared: 5, public: 0, groups: 0, projects: 0, personal: 0, sources: 0 } },
        digestion: { available: true, digested: 0, working: 0, reviewPaused: 0, failed: 0 },
      }),
      peerAddress: '93.184.216.34',
    });
    const readerAttempt = await request(`/knowledge-source-content-statistics/${RB_ID}?audience=estate`);
    expect(readerAttempt.status).toBe(200);
    expect(readerAttempt.body.audience).toBe('own');
  });

  it('includes explicit boardPublication off status on Board overview', async () => {
    auth = ADMIN_SESSION;
    const boardRes = await request(`/knowledge-source-content-statistics/${BOARD_ID}`);
    expect(boardRes.status).toBe(200);
    expect(boardRes.body.board.boardPublication).toMatchObject({
      enabled: false,
      state: 'off',
      contractTaskId: '778bb8e5-31af-48f7-a036-081325fed4af',
      designReportId: '21e3ecbe-cf28-4eeb-b437-44ce3db5ce49',
      lastSuccessfulSyncAt: null,
      pendingChanges: null,
    });
  });
});
