/**
 * Focused unit tests for KnowledgeDocumentStatusExecutor `digestion_state` validation:
 * accepts `stored-only:[a-z0-9-]+` alongside `queued|done|quarantined|absent:[a-z0-9-]+`,
 * and fails closed (`source_protocol_error`) on malformed values.
 */
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));
jest.mock('../services/KnowledgeDialClient', () => ({
  dialKnowledgeSource: jest.fn(),
}));

import crypto from 'crypto';
import { pool } from '../db/connection';
import { dialKnowledgeSource } from '../services/KnowledgeDialClient';
import { sealKnowledgeHandle, resetKnowledgeHandleKeysetCache } from '../services/KnowledgeHandleSealer';
import { executeKnowledgeDocumentStatus } from '../services/KnowledgeDocumentStatusExecutor';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SHARED = '11111111-1111-4111-8111-111111111111';
const DOC_REF = 'kf:knowledge/shared/audio-proof.wav';
const FILTER = normalizeKnowledgeFilter(['docs']);
const ISSUER = { issuer: 'https://board.example/api' };

const KEY = crypto.randomBytes(32).toString('base64');
const ASSERTION_KEY = (crypto.generateKeyPairSync('ed25519').privateKey
  .export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

const descriptor = {
  options: [],
  knowledgeSource: {
    classes: [{ key: 'documents', content: 'mixed' }],
    compartments: [],
    protocol_version: 2,
    compartment_mode: 'dynamic-opaque',
    categories: ['kf:shared', 'kf:source'],
  },
};

function makeRequest() {
  return {
    principal: { id: ACCOUNT, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
    userId: 'holder',
    credentialId: 'cred-1',
    scopes: ['knowledge-contents:read'],
    authorizationActor: {
      principalId: ACCOUNT,
      handle: 'holder',
      role: 'user',
      scopes: ['knowledge-contents:read'],
      authenticated: true,
      delegation: null,
    },
  } as never;
}

describe('KnowledgeDocumentStatusExecutor digestion_state pattern', () => {
  beforeEach(async () => {
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: KEY });
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
    delete process.env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS;
    resetKnowledgeHandleKeysetCache();
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: ASSERTION_KEY });
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
    process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({
      'brain/core': { bearer: 'core-to-brain-fixture-token' },
    });

    const sourceRow = {
      id: SOURCE,
      slug: 'brain',
      status: 'published',
      retired_at: null,
      knowledge_query_endpoint: 'https://brain.example.com/knowledge/search',
      knowledge_get_endpoint: 'https://brain.example.com/knowledge/get',
      knowledge_claims_mode: 'asserted',
      knowledge_subject_mode: 'pairwise',
      knowledge_relevant_groups: [],
      knowledge_allowed_networks: [],
      knowledge_core_credential_ref: 'brain/core',
      current_descriptor_version: 1,
      descriptor,
    };

    (pool.query as jest.Mock).mockImplementation(async (text: string, params?: unknown[]) => {
      const p = params ?? [];
      if (text.includes('FROM services s')) {
        return { rows: String(p[0]).toLowerCase() === SOURCE ? [sourceRow] : [] };
      }
      if (text.includes('SELECT descriptor FROM service_descriptor_versions')) {
        return { rows: [{ descriptor }] };
      }
      if (text.includes('INSERT INTO knowledge_assertion_jti')) {
        return { rows: [{ jti: String(p[0]) }] };
      }
      return { rows: [] };
    });

    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
    (dialKnowledgeSource as jest.Mock).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    'stored-only:transcription-off',
    'stored-only:ocr-daily-cap',
    'stored-only:archive',
    'stored-only:legacy-office',
    'stored-only:spend-cap',
    'stored-only:transcription-daily-cap',
    'queued',
    'done',
    'quarantined',
    'absent:parse-error',
    'absent:empty-result',
  ])('accepts valid digestion_state %s', async (state) => {
    (dialKnowledgeSource as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: JSON.stringify({
        protocol_version: 2,
        status: 'document_status',
        digestion_state: state,
        truncated: false,
      }),
    });

    const handle = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: DOC_REF, f: FILTER });
    const outcome = await executeKnowledgeDocumentStatus(
      makeRequest(),
      { sourceIdParam: SOURCE, body: { handle } },
      ISSUER,
    );

    expect(outcome).toMatchObject({
      ok: true,
      protocol_version: 2,
      status: 'document_status',
      sourceId: SOURCE,
      digestion_state: state,
      truncated: false,
    });
  });

  it.each([
    ['empty stored-only reason', 'stored-only:'],
    ['uppercase stored-only reason', 'stored-only:TRANSCRIPTION-OFF'],
    ['underscore in stored-only reason', 'stored-only:transcription_off'],
    ['whitespace in stored-only reason', 'stored-only:transcription off'],
    ['extra colon in stored-only reason', 'stored-only:a:b'],
    ['path punctuation in stored-only reason', 'stored-only:../escape'],
    ['underscore prefix', 'stored_only:transcription-off'],
    ['bare stored-only without reason', 'stored-only'],
    ['empty absent reason', 'absent:'],
    ['uppercase absent reason', 'absent:Parse-Error'],
    ['unknown bare state', 'unknown-state'],
    ['empty string', ''],
    ['non-string number', 123],
  ])('fails closed with source_protocol_error on malformed digestion_state (%s)', async (_label, badState) => {
    (dialKnowledgeSource as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: JSON.stringify({
        protocol_version: 2,
        status: 'document_status',
        digestion_state: badState,
        truncated: false,
      }),
    });

    const handle = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: DOC_REF, f: FILTER });
    const outcome = await executeKnowledgeDocumentStatus(
      makeRequest(),
      { sourceIdParam: SOURCE, body: { handle } },
      ISSUER,
    );

    expect(outcome).toMatchObject({
      ok: false,
      refused: 'source_protocol_error',
    });
  });
});
