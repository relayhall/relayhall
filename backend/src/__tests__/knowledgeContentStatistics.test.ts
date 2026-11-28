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
} from '../services/KnowledgeContentStatistics';
import { resetKnowledgeAssertionKeysetCache } from '../services/KnowledgeAssertionSigner';
import { dialKnowledgeSource } from '../services/KnowledgeDialClient';
import { buildOpenApiSpec } from '../openapi/spec';
import { requiredScopeFor } from '../utils/scopeMap';
import { toolByName } from '../mcp/registry';
import { delegationService } from '../services/DelegationService';

const query = pool.query as jest.Mock;
const listQueryable = listQueryableSources as jest.Mock;
const getCallerGroups = callerGroupIds as jest.Mock;
const dial = dialKnowledgeSource as jest.Mock;

const BOARD_ID = '00000000-0000-4000-8000-0000000000b0';
const RB_ID = '9540495c-426d-4864-8d1c-fe54efa922aa';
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
  name: slug === 'relaybrain' ? 'RelayBrain PROD' : `Source ${slug}`,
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
            name: id === RB_ID ? 'RelayBrain PROD' : 'Source hidden',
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
        sourceName: 'RelayBrain PROD',
        audience: 'estate',
        supported: true,
        broker: { reachable: true, vaultNotes: { total: 10529 } },
        digestion: { available: true, digested: 42 },
      });
      expect(dial).toHaveBeenCalledTimes(1);
      const sent = dial.mock.calls[0][0] as { url: string; body: string; headers: Record<string, string> };
      expect(sent.url).toBe('https://rb.example.org/gateway/knowledge/stats');
      expect(sent.headers.authorization).toBe('Bearer channel-secret');
      expect(JSON.parse(sent.body)).toEqual({ protocol_version: 2, audience: 'estate' });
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
  it('returns supported: false for inProcess board source, 404, or not_supported without faking zeros', async () => {
    auth = ADMIN_SESSION;
    const boardRes = await request(`/knowledge-source-content-statistics/${BOARD_ID}`);
    expect(boardRes.status).toBe(200);
    expect(boardRes.body).toEqual({
      success: true,
      schemaVersion: CONTENT_STATISTICS_SCHEMA,
      sourceId: BOARD_ID,
      sourceName: 'Source board',
      audience: 'estate',
      supported: false,
    });
    expect(dial).not.toHaveBeenCalled();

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

describe('OpenAPI & MCP contract parity', () => {
  it('documents GET /knowledge-source-content-statistics/{id} and exposes relayhall_knowledge_content_statistics_get on introspection plane', () => {
    const spec = buildOpenApiSpec() as { paths: Record<string, Record<string, unknown>> };
    expect(spec.paths['/knowledge-source-content-statistics/{id}']).toBeDefined();
    expect(Object.keys(spec.paths['/knowledge-source-content-statistics/{id}']).filter((k) => !k.startsWith('x-'))).toEqual(['get']);

    const tool = toolByName('relayhall_knowledge_content_statistics_get');
    expect(tool).toBeDefined();
    expect(tool!.plane).toBe('introspection');
    expect(tool!.scope).toBe(requiredScopeFor('GET', `/knowledge-source-content-statistics/${RB_ID}`));
  });
});
