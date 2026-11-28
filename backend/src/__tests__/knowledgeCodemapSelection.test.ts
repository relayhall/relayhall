/**
 * CodeMap v2, slice RM-1b (owner ruling E961(b); CQ4, Q3 option A; selector
 * amendment v1.7; build note R2-N1): the `"codemap"` opt-in on the wire of
 * POST /knowledge-queries, measured on a real TLS fixture source.
 *
 *   - no token: the request is the v1.6 request (no include_codemap, no
 *     codemap_only) and the CodeMap category is removed from the categories
 *     the source is asked to search (R2-N1), so prose search never meets code;
 *   - `["codemap"]` alone: include_codemap and codemap_only, and only the
 *     CodeMap category; a Service that does not declare it is not asked;
 *   - `["codemap", <id>]`: include_codemap without codemap_only, the CodeMap
 *     category beside the prose ones.
 */
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

import crypto from 'crypto';
import os from 'os';
import { pool } from '../db/connection';
import { KnowledgeFixtureSource } from './support/knowledgeFixtureSource';
import { executeKnowledgeQuery, KNOWLEDGE_CODEMAP_CATEGORY } from '../services/KnowledgeFanoutExecutor';
import { resetKnowledgeAssertionKeysetCache } from '../services/KnowledgeAssertionSigner';
import { resetKnowledgeHandleKeysetCache } from '../services/KnowledgeHandleSealer';
import { authorizationRepository } from '../services/AuthorizationRepository';

const SOURCE_ID = 'a2222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = 'b2222222-2222-4222-8222-222222222222';
const ISSUER = 'https://relayhall.test';

function keypair(): string {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  return (privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');
}

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

describe('CodeMap v2 RM-1b: the "codemap" opt-in on the source wire (selector amendment v1.7, R2-N1)', () => {
  const fixture = new KnowledgeFixtureSource('codemap-selection-fixture');
  let fixtureHost = '';
  let sourceCategories: string[] = [];

  const caller = {
    principal: { id: ACCOUNT_ID, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
    userId: 'holder', credentialId: 'cred-1', scopes: ['knowledge-contents:read'],
    authorizationActor: { principalId: ACCOUNT_ID, handle: 'holder', role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
  };

  const run = (extra: Record<string, unknown>) => executeKnowledgeQuery(
    caller as never,
    { protocol_version: 2, q: 'symbol', kinds: ['code', 'docs'], limitPerSource: 8, timeoutMs: 3000, ...extra } as never,
    { issuer: ISSUER, callerGroupIds: ['group-1'], trustAnchors: [fixture.certificate.cert] },
  );
  const lastBody = (): Record<string, any> => JSON.parse(fixture.requests[fixture.requests.length - 1].body);

  beforeAll(async () => {
    const addr = firstExternalIpv4();
    expect(addr).not.toBeNull();
    fixtureHost = addr as string;
    await fixture.start(fixtureHost);
  });

  afterAll(async () => {
    await fixture.stop();
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: keypair() });
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
    delete process.env.RELAYHALL_KNOWLEDGE_ASSERTION_RETIRED_KEYS;
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: crypto.randomBytes(32).toString('base64') });
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
    process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'rb/core': { bearer: 'core-to-rb-token' } });
    resetKnowledgeAssertionKeysetCache();
    resetKnowledgeHandleKeysetCache();
    fixture.requests.length = 0;
    const descriptor = () => ({
      options: [],
      knowledgeSource: {
        protocol_version: 2, compartment_mode: 'dynamic-opaque',
        classes: [{ key: 'notes', content: 'docs' }, { key: 'code', content: 'code' }], compartments: [], categories: sourceCategories,
      },
    });
    const row = () => ({
      id: SOURCE_ID, slug: 'rb', name: 'RelayBrain', status: 'published', retired_at: null,
      knowledge_query_endpoint: `https://${fixtureHost}:${fixture.port}/knowledge/search`, knowledge_get_endpoint: null,
      knowledge_claims_mode: 'asserted', knowledge_subject_mode: 'pairwise', knowledge_relevant_groups: ['group-1'],
      knowledge_allowed_networks: [`${fixtureHost}/32`], knowledge_core_credential_ref: 'rb/core', current_descriptor_version: 1,
      descriptor: descriptor(),
    });
    (pool.query as jest.Mock).mockImplementation(async (text: string) => {
      if (text.includes('FROM services s')) return { rows: [row()] };
      if (text.includes('FROM service_descriptor_versions WHERE service_id')) return { rows: [{ descriptor: descriptor() }] };
      if (text.includes('INSERT INTO knowledge_assertion_jti')) return { rows: [{ jti: crypto.randomUUID() }] };
      return { rows: [] };
    });
    jest.spyOn(authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
    jest.spyOn(authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
    fixture.behaviour = {
      status: 200,
      body: JSON.stringify({ protocol_version: 2, retrieval: { status: 'complete', reasons: [] }, results: [] }),
    };
  });

  it('no token: the v1.6 request, and the CodeMap category is never asked for (R2-N1)', async () => {
    sourceCategories = ['rb:note', KNOWLEDGE_CODEMAP_CATEGORY];
    const res = await run({});
    expect(res.coverage.answered).toEqual([SOURCE_ID]);
    const body = lastBody();
    expect(['include_codemap' in body, 'codemap_only' in body]).toEqual([false, false]);
    expect(body.filter.categories).toEqual(['rb:note']);
    // Narrowing by Service id alone is unchanged too.
    await run({ sources: [SOURCE_ID] });
    expect(['include_codemap' in lastBody(), lastBody().filter.categories]).toEqual([false, ['rb:note']]);
  });

  it('["codemap"] alone: include_codemap and codemap_only, the CodeMap category only; a Service without it is not asked', async () => {
    sourceCategories = ['rb:note', KNOWLEDGE_CODEMAP_CATEGORY];
    await run({ codemap: { include: true, only: true } });
    const body = lastBody();
    expect([body.include_codemap, body.codemap_only, body.filter.categories]).toEqual([true, true, [KNOWLEDGE_CODEMAP_CATEGORY]]);
    sourceCategories = ['rb:note'];
    fixture.requests.length = 0;
    const res = await run({ codemap: { include: true, only: true } });
    expect(fixture.requests).toHaveLength(0);
    expect(res.coverage.answered).toEqual([]);
  });

  it('["codemap", <id>]: include_codemap without codemap_only, prose and code categories', async () => {
    sourceCategories = ['rb:note', KNOWLEDGE_CODEMAP_CATEGORY];
    await run({ sources: [SOURCE_ID], codemap: { include: true, only: false } });
    const body = lastBody();
    expect([body.include_codemap, body.codemap_only]).toEqual([true, false]);
    // No narrowing by category: every declared category is searched, the CodeMap one included.
    expect(body.filter.categories).toBeUndefined();
    // A narrowed request keeps the CodeMap category beside the prose ones it names.
    await run({ sources: [SOURCE_ID], codemap: { include: true, only: false }, categories: ['rb:note', KNOWLEDGE_CODEMAP_CATEGORY] });
    expect([...lastBody().filter.categories].sort()).toEqual(['rb:note', KNOWLEDGE_CODEMAP_CATEGORY].sort());
    await run({ sources: [SOURCE_ID], codemap: { include: true, only: false }, categories: ['rb:note'] });
    expect(lastBody().filter.categories).toEqual(['rb:note']);
  });

  it('a source without the CodeMap category is asked exactly as before, with or without the token beside its id', async () => {
    sourceCategories = ['rb:note'];
    await run({});
    const plain = lastBody();
    expect(['include_codemap' in plain, plain.filter.categories]).toEqual([false, undefined]);
  });
});
