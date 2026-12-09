import crypto from 'crypto';
import http from 'http';
import express from 'express';
import { pool } from '../db/connection';
import codeMapRouter, { CODEMAP_LOCATOR_BANNER, CODEMAP_TRUTH_BASIS } from '../routes/codeMap';
import knowledgeRepositoriesRouter from '../routes/knowledgeRepositories';
import { codeMapRelayService } from '../services/CodeMapRelayService';
import { knowledgeRepositoryService, KnowledgeRepositoryError } from '../services/KnowledgeRepositoryService';
import * as dialClient from '../services/KnowledgeDialClient';
import * as armEvaluator from '../services/KnowledgeArmEvaluator';
import * as assertionSigner from '../services/KnowledgeAssertionSigner';
import { issueKnowledgeErasureApplyContext } from '../services/KnowledgeErasureApplyContext';
import { applyRepositoryTarget } from '../services/KnowledgeRepositoryChangeTargets';
import { resetKnowledgeAssertionKeysetCache, signKnowledgeErasureOrder } from '../services/KnowledgeAssertionSigner';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const SERVICE_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_ID = '33333333-3333-4333-8333-333333333333';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';

function makeCodeMapServiceRow(categories: string[] = ['relaybrain:codemap']) {
  return {
    id: SERVICE_ID,
    slug: 'rb-1',
    status: 'published',
    retired_at: null,
    knowledge_query_endpoint: 'https://rb.example.test/knowledge/search',
    knowledge_get_endpoint: 'https://rb.example.test/knowledge/get',
    knowledge_claims_mode: 'asserted',
    knowledge_subject_mode: 'direct',
    knowledge_relevant_groups: [],
    knowledge_allowed_networks: [],
    knowledge_core_credential_ref: null,
    current_descriptor_version: 1,
    knowledge_endpoint_trust: 'default',
    knowledge_endpoint_certificate_pem: null,
    knowledge_endpoint_certificate_sha256: null,
    descriptor: { knowledgeSource: { protocol_version: 2, categories } },
  };
}

function makeApp(actorOverrides: Record<string, unknown> = {}) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.principal = {
      id: ACCOUNT_ID,
      accountId: ACCOUNT_ID,
      kind: 'human',
      type: 'human',
      status: 'active',
      parentPrincipalId: null,
      scopes: ['knowledge-repositories:read'],
      ...actorOverrides,
    };
    req.scopes = ['knowledge-repositories:read'];
    req.authMethod = 'session';
    req.sessionId = 'sess-1';
    req.authorization = {
      authenticated: true,
      principalId: ACCOUNT_ID,
      scopes: ['knowledge-repositories:read'],
    };
    next();
  });
  app.use('/code-map', codeMapRouter);
  app.use('/knowledge-repositories', knowledgeRepositoriesRouter);
  return app;
}

async function fetchJson(
  app: express.Express,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      ...(body !== undefined
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text), text };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function getJson(app: express.Express, path: string): Promise<{ status: number; body: any; text: string }> {
  return fetchJson(app, 'GET', path);
}

describe('CodeMap RM-4 Core Relay & 0014 Erasure Order', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    resetKnowledgeAssertionKeysetCache();
  });

  it('Drill 1 (I-6): mapReadable 404 concealment across all 5 routes with ZERO outbound dials', async () => {
    const app = makeApp();
    const mapSpy = jest
      .spyOn(knowledgeRepositoryService, 'mapReadable')
      .mockRejectedValue(new KnowledgeRepositoryError(404, 'REPOSITORY_NOT_FOUND', 'No such knowledge repository'));
    const dialSpy = jest.spyOn(dialClient, 'dialKnowledgeSource');

    const paths = [
      `/code-map/repos/${REPO_ID}/status`,
      `/code-map/repos/${REPO_ID}/search?q=auth`,
      `/code-map/repos/${REPO_ID}/nodes/node-1/neighborhood?hops=1`,
      `/code-map/repos/${REPO_ID}/path?src=a&dst=b`,
      `/code-map/repos/${REPO_ID}/file?path=src/index.ts`,
    ];

    const bodies: string[] = [];
    for (const p of paths) {
      const res = await getJson(app, p);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('REPOSITORY_NOT_FOUND');
      bodies.push(res.text);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(mapSpy).toHaveBeenCalledTimes(5);
    expect(dialSpy).not.toHaveBeenCalled();
  });

  it('Returns 503 CODEMAP_EXTENSION_NOT_ENABLED when Service descriptor lacks relaybrain:codemap', async () => {
    const app = makeApp();
    jest.spyOn(knowledgeRepositoryService, 'mapReadable').mockResolvedValue({
      id: REPO_ID,
      service_id: SERVICE_ID,
      state: 'active',
    } as any);
    jest.spyOn(pool, 'query' as any).mockResolvedValue({
      rows: [makeCodeMapServiceRow(['relaybrain:note'])],
    } as any);
    const dialSpy = jest.spyOn(dialClient, 'dialKnowledgeSource');

    const res = await getJson(app, `/code-map/repos/${REPO_ID}/status`);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('CODEMAP_EXTENSION_NOT_ENABLED');
    expect(res.body.truth_basis).toBe(CODEMAP_TRUTH_BASIS);
    expect(dialSpy).not.toHaveBeenCalled();
  });

  it('Q1+Q3+N3: Relays POST /knowledge/codemap/status, strips N3 error fields for non-admins, and syncs state', async () => {
    const app = makeApp();
    jest.spyOn(knowledgeRepositoryService, 'mapReadable').mockResolvedValue({
      id: REPO_ID,
      service_id: SERVICE_ID,
      state: 'active',
    } as any);
    const querySpy = jest.spyOn(pool, 'query' as any).mockImplementation((sql: any) => {
      const s = String(sql);
      if (s.includes('FROM services')) {
        return Promise.resolve({
          rows: [makeCodeMapServiceRow(['relaybrain:codemap'])],
        }) as any;
      }
      return Promise.resolve({ rows: [] }) as any;
    });
    jest.spyOn(armEvaluator, 'evaluateKnowledgeArms').mockResolvedValue({ ok: true } as any);
    jest.spyOn(assertionSigner, 'signKnowledgeAssertion').mockResolvedValue('signed.jwt.token');
    const dialSpy = jest.spyOn(dialClient, 'dialKnowledgeSource').mockResolvedValue({
      ok: true,
      status: 200,
      body: JSON.stringify({
        sync_state: 'ready',
        default_branch_resolved: 'main',
        prescan_redacted_count: 3,
        last_error_code: 'GIT_TIMEOUT',
        last_error_redacted: 'redacted detail',
      }),
    } as any);

    const res = await getJson(app, `/code-map/repos/${REPO_ID}/status`);
    expect(res.status).toBe(200);
    expect(res.body.truth_basis).toBe(CODEMAP_TRUTH_BASIS);
    expect(res.body.locator_banner).toBe(CODEMAP_LOCATOR_BANNER);
    expect(res.body.sync_state).toBe('ready');
    // N3: non-admin must not receive detailed error fields
    expect(res.body.prescan_redacted_count).toBeUndefined();
    expect(res.body.last_error_code).toBeUndefined();
    expect(res.body.last_error_redacted).toBeUndefined();
    expect(dialSpy).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://rb.example.test/knowledge/codemap/status',
      method: 'POST',
    }));
    expect(querySpy.mock.calls.some(([sql]) => String(sql).includes('knowledge_repository_sync_state'))).toBe(true);
  });

  it('Q4=A: knowledge.repository_erase signs 7-day rh-knowledge-erasure-order+jwt with rsh=sha256(repo:<id>)', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const derB64 = (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64');
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'rm4-test-k1';
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ 'rm4-test-k1': derB64 });
    resetKnowledgeAssertionKeysetCache();

    const mockClient = {
      query: jest.fn().mockImplementation((sql: string) => {
        if (String(sql).includes('knowledge_repositories')) {
          return Promise.resolve({ rows: [{ id: REPO_ID, service_id: SERVICE_ID, state: 'unregistered' }] });
        }
        if (String(sql).includes('audit_events')) {
          return Promise.resolve({ rows: [{ id: 'audit-1', occurred_at: new Date().toISOString(), action: 'knowledge.repository.erasure.order', outcome: 'success' }] });
        }
        return Promise.resolve({ rows: [{ jti: 'jti-1' }] });
      }),
    };
    const ctx = issueKnowledgeErasureApplyContext({
      targetType: 'knowledge.repository_erase',
      approvalId: APPROVAL_ID,
      client: mockClient as any,
    });
    const expectedRsh = crypto.createHash('sha256').update(`repo:${REPO_ID}`).digest('hex');
    const signed = await signKnowledgeErasureOrder({
      applyContext: ctx,
      issuer: 'https://board.example.test/api',
      sourceId: SERVICE_ID,
      refSha256: expectedRsh,
    });
    expect(signed.claims.rsh).toBe(expectedRsh);
    expect(signed.claims.exp - signed.claims.iat).toBe(7 * 86400);
    expect(signed.kid).toBe('rm4-test-k1');

    // Also verify applyRepositoryTarget integration
    jest.spyOn(knowledgeRepositoryService, 'readable').mockResolvedValue({
      id: REPO_ID,
      service_id: SERVICE_ID,
      state: 'unregistered',
    } as any);
    const ctx2 = issueKnowledgeErasureApplyContext({
      targetType: 'knowledge.repository_erase',
      approvalId: APPROVAL_ID,
      client: mockClient as any,
    });
    const eraseInput = (extra: Record<string, unknown>) => ({
      targetType: 'knowledge.repository_erase',
      targetId: REPO_ID,
      approved: {},
      deciderPrincipalId: ACCOUNT_ID,
      actor: { handle: 'admin', principalId: ACCOUNT_ID, authMethod: 'session' } as any,
      evidence: { tokenId: 'tok-1', method: 'totp', approvalId: APPROVAL_ID },
      ...extra,
    });
    // B3: no issuer on the deciding request -> refused, as note erase refuses; never a placeholder issuer.
    await expect(applyRepositoryTarget(mockClient as any, eraseInput({ erasureApplyContext: ctx2, deciderRequest: { authorization: null } }) as any))
      .rejects.toMatchObject({ status: 503, code: 'KNOWLEDGE_ASSERTION_ISSUER_MISSING' });
    const ctx3 = issueKnowledgeErasureApplyContext({
      targetType: 'knowledge.repository_erase',
      approvalId: APPROVAL_ID,
      client: mockClient as any,
    });
    const applied = await applyRepositoryTarget(mockClient as any, eraseInput({
      erasureApplyContext: ctx3, deciderRequest: { authorization: null, assertionIssuer: 'https://board.example.test/api' },
    }) as any);
    // B2: the effect carries the order's ids, never the token; the token travels separately.
    const order = (applied.effect as any).order;
    expect(order).not.toHaveProperty('signedOrder');
    expect(order).toMatchObject({ requestId: APPROVAL_ID, sourceId: SERVICE_ID, repositoryId: REPO_ID, refSha256: expectedRsh, kid: 'rm4-test-k1' });
    expect(applied.signedOrder).toEqual(expect.any(String));
    expect(JSON.stringify(applied.effect)).not.toContain(String(applied.signedOrder));
    const claims = JSON.parse(Buffer.from(String(applied.signedOrder).split('.')[1], 'base64url').toString('utf8'));
    expect(claims).toMatchObject({ iss: 'https://board.example.test/api', rsh: expectedRsh, rid: APPROVAL_ID });
    // B3: the order audit row is written, without the token.
    const auditCall = (mockClient.query as jest.Mock).mock.calls.find(([sql]: [string]) => String(sql).includes('audit_events'));
    expect(auditCall).toBeDefined();
    expect(JSON.stringify(auditCall)).toContain('knowledge.repository.erasure.order');
    expect(JSON.stringify(auditCall)).not.toContain(String(applied.signedOrder));
  });

  it('RM-4 leftovers: triggerRebuild logs failures safely without throwing, and discover uses consistent 503 wording', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const querySpy = jest.spyOn(pool, 'query' as any).mockRejectedValueOnce(new Error('db down'));
    await expect(codeMapRelayService.triggerRebuild(SERVICE_ID, REPO_ID)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[CodeMap] triggerRebuild hint failed:'));

    querySpy.mockResolvedValue({ rows: [makeCodeMapServiceRow(['relaybrain:codemap'])] } as any);
    const dialSpy = jest.spyOn(dialClient, 'dialKnowledgeSource').mockResolvedValueOnce({
      ok: false,
      failure: 'timedOut',
    } as any);
    await expect(codeMapRelayService.triggerRebuild(SERVICE_ID, REPO_ID)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[CodeMap] triggerRebuild dial failed:'));

    dialSpy.mockResolvedValueOnce({ ok: true, status: 503, body: '' } as any);
    await expect(codeMapRelayService.triggerRebuild(SERVICE_ID, REPO_ID)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[CodeMap] triggerRebuild upstream returned error:'));

    // Consistent discover 503 wording when extension is disabled or returns 503
    querySpy.mockResolvedValueOnce({ rows: [makeCodeMapServiceRow(['relaybrain:note'])] } as any);
    await expect(
      codeMapRelayService.discover(SERVICE_ID, {
        credentialName: 'c',
        orgName: 'org',
        providerType: 'forgejo',
        forgeHost: {},
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'CODEMAP_EXTENSION_NOT_ENABLED',
      message: 'The CodeMap extension is not enabled for this knowledge Service',
    });

    querySpy.mockResolvedValueOnce({ rows: [makeCodeMapServiceRow(['relaybrain:codemap'])] } as any);
    dialSpy.mockResolvedValueOnce({ ok: true, status: 503, body: '' } as any);
    await expect(
      codeMapRelayService.discover(SERVICE_ID, {
        credentialName: 'c',
        orgName: 'org',
        providerType: 'forgejo',
        forgeHost: {},
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'CODEMAP_EXTENSION_NOT_ENABLED',
      message: 'The CodeMap extension is not enabled for this knowledge Service',
    });

    jest.spyOn(knowledgeRepositoryService, 'discover').mockRejectedValueOnce(
      new KnowledgeRepositoryError(
        503,
        'CODEMAP_EXTENSION_NOT_ENABLED',
        'The CodeMap extension is not enabled for this knowledge Service',
      ),
    );
    const discoverRes = await fetchJson(
      makeApp({ scopes: ['knowledge-repositories:write'] }),
      'POST',
      `/knowledge-repositories/forge-credentials/${SERVICE_ID}/discover`,
      { orgName: 'org' },
    );
    expect(discoverRes.status).toBe(503);
    expect(discoverRes.body).toMatchObject({
      success: false,
      error: 'Unavailable',
      code: 'CODEMAP_EXTENSION_NOT_ENABLED',
      message: 'The CodeMap extension is not enabled for this knowledge Service',
    });
  });
});
