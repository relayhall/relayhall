jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

import crypto from 'crypto';
import os from 'os';
import { pool } from '../db/connection';
import { KnowledgeFixtureSource } from './support/knowledgeFixtureSource';
import { executeKnowledgeQuery } from '../services/KnowledgeFanoutExecutor';
import { validateSourceResults } from '../services/KnowledgeResultValidator';
import { resetKnowledgeAssertionKeysetCache } from '../services/KnowledgeAssertionSigner';
import { resetKnowledgeHandleKeysetCache, unsealKnowledgeHandle } from '../services/KnowledgeHandleSealer';
import { authorizationRepository } from '../services/AuthorizationRepository';

const COMP = '00000000-0000-4000-8000-000000000001';
const SOURCE_ID = 'a1111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = 'b1111111-1111-4111-8111-111111111111';
const ISSUER = 'https://relayhall.test';

const baseRow = (overrides: Record<string, unknown> = {}) => ({
  ref: 'kf:attachment/drv_bbbbbbbbbbbbbbbbbbbbbbbbbb',
  title: 'standup.wav',
  snippet: 'Transcript mentions invoice 4711',
  contentKind: 'docs',
  category: 'kf:attachment',
  compartment: { id: COMP, label: 'Shared' },
  score: 0.9,
  ...overrides,
});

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

describe('MM-8 kf:attachment original validation & sealing', () => {
  const fixture = new KnowledgeFixtureSource('kf-attachment-sealing-fixture');
  let fixtureHost = '';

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
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({
      h1: crypto.randomBytes(32).toString('base64'),
    });
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
    process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({
      'kf/core': { bearer: 'core-to-kf-token' },
    });
    resetKnowledgeAssertionKeysetCache();
    resetKnowledgeHandleKeysetCache();
    fixture.requests.length = 0;
  });

  it('validateSourceResults accepts valid kf:attachment original ref mapped onto docs', () => {
    const res = validateSourceResults({
      protocolVersion: 2,
      limit: 10,
      requestedKinds: ['code', 'docs'],
      declaredCompartments: [COMP],
      declaredCategories: ['kf:attachment', 'kf:shared'],
      raw: { results: [baseRow({ original: 'kf:attachment/att_aaaaaaaaaaaaaaaaaaaaaaaaaa' })] },
    });
    expect(res.invalid).toBe(false);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.originalRef).toBe('kf:attachment/att_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(res.results[0]?.contentKind).toBe('docs');
  });

  it('validateSourceResults rejects malformed kf:attachment original refs and wrong contentKind or category', () => {
    const bad = [
      baseRow({ original: 'doc/0123456789abcdef0123456789abcdef' }),
      baseRow({ original: 'kf:attachment/att_short' }),
      baseRow({ original: 'kf:attachment/att_aaaaaaaaaaaaaaaaaaaaaaaaaa', category: 'kf:shared' }),
      baseRow({ original: 'kf:attachment/att_aaaaaaaaaaaaaaaaaaaaaaaaaa', contentKind: 'code' }),
    ];
    for (const row of bad) {
      const res = validateSourceResults({
        protocolVersion: 2,
        limit: 10,
        requestedKinds: ['code', 'docs'],
        declaredCompartments: [COMP],
        declaredCategories: ['kf:attachment', 'kf:shared'],
        raw: { results: [row] },
      });
      expect(res.invalid).toBe(true);
      expect(res.results).toHaveLength(0);
    }
  });

  it('executeKnowledgeQuery seals hit.original onto a docs-filtered handle only when kf:attachment is declared', async () => {
    let sourceCategories: string[] = ['kf:shared', 'kf:attachment'];
    const descriptor = () => ({
      options: [],
      knowledgeSource: {
        protocol_version: 2,
        compartment_mode: 'dynamic-opaque',
        classes: [{ key: 'docs', content: 'docs' }],
        compartments: [],
        categories: sourceCategories,
      },
    });
    const row = () => ({
      id: SOURCE_ID,
      slug: 'kf',
      name: 'Knowledge Fabric',
      status: 'published',
      retired_at: null,
      knowledge_query_endpoint: `https://${fixtureHost}:${fixture.port}/knowledge/query`,
      knowledge_get_endpoint: null,
      knowledge_claims_mode: 'asserted',
      knowledge_subject_mode: 'pairwise',
      knowledge_relevant_groups: ['group-1'],
      knowledge_allowed_networks: [`${fixtureHost}/32`],
      knowledge_core_credential_ref: 'kf/core',
      current_descriptor_version: 1,
      descriptor: descriptor(),
    });

    (pool.query as jest.Mock).mockImplementation(async (text: string) => {
      if (text.includes('FROM services s')) return { rows: [row()] };
      if (text.includes('FROM service_descriptor_versions WHERE service_id')) return { rows: [{ descriptor: descriptor() }] };
      if (text.includes('INSERT INTO knowledge_assertion_jti')) return { rows: [{ jti: 'jti-1' }] };
      return { rows: [] };
    });
    jest.spyOn(authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
    jest.spyOn(authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));

    fixture.behaviour = {
      status: 200,
      body: JSON.stringify({
        protocol_version: 2,
        retrieval: { status: 'complete', reasons: [] },
        results: [baseRow({ original: 'kf:attachment/att_aaaaaaaaaaaaaaaaaaaaaaaaaa' })],
      }),
    };

    const caller = {
      principal: { id: ACCOUNT_ID, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
      userId: 'holder',
      credentialId: 'cred-1',
      scopes: ['knowledge-contents:read'],
      authorizationActor: {
        principalId: ACCOUNT_ID,
        handle: 'holder',
        role: 'user',
        scopes: ['knowledge-contents:read'],
        authenticated: true,
        delegation: null,
      },
    };

    const res = await executeKnowledgeQuery(
      caller as never,
      { protocol_version: 2, q: 'invoice', kinds: ['docs'], limitPerSource: 8, timeoutMs: 3000 } as never,
      { issuer: ISSUER, callerGroupIds: ['group-1'], trustAnchors: [fixture.certificate.cert] },
    );

    expect(res.coverage.answered).toEqual([SOURCE_ID]);
    expect(res.groups).toHaveLength(1);
    const emitted = res.groups[0].results[0];
    expect(emitted.category).toBe('kf:attachment');
    expect(typeof emitted.original).toBe('string');
    const unsealedOrig = unsealKnowledgeHandle(emitted.original!);
    expect(unsealedOrig?.r).toBe('kf:attachment/att_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(unsealedOrig?.c).toBe(COMP);
    expect(unsealedOrig?.f?.kinds).toEqual(['docs']);

    sourceCategories = ['kf:shared'];
    const blocked = await executeKnowledgeQuery(
      caller as never,
      { protocol_version: 2, q: 'invoice', kinds: ['docs'], limitPerSource: 8, timeoutMs: 3000 } as never,
      { issuer: ISSUER, callerGroupIds: ['group-1'], trustAnchors: [fixture.certificate.cert] },
    );
    expect(blocked.coverage.invalidResults).toContain(SOURCE_ID);
    expect(blocked.groups.flatMap((g) => g.results)).toHaveLength(0);
  });
});
