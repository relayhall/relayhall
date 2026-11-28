/**
 * RB-11 Governor v0 — the core door, the parts that are properties of CODE
 * rather than of a database (card `b796067e`; ratified design C.3, C.12, D-8,
 * ruling E97 with answers E1 and E2). The database half — the fail-closed
 * audit, the route ceiling, the relay and the read-back — is measured in
 * `knowledgeWriteDoorLive`.
 *
 *  - the vocabulary amendment and census C3: exactly one route family names
 *    `knowledge-contents:write`, and the read and write scopes never satisfy
 *    each other;
 *  - E2 at the mint seam: mintable onto an Agent, never excluded, never past
 *    the parent's own set;
 *  - the WRITE producer set: the write signer refuses anything the write
 *    evaluator did not mint, the read signer refuses write evaluations, and the
 *    header and claims are the ratified write shape;
 *  - the write arm set: the explicit scope arm and the write predicate;
 *  - the descriptor write block and the write predicate's truth table;
 *  - the caller-input contract (C.16) and the verb URL;
 *  - the three MCP tools: what each composes, and the commit's retry token.
 */
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

import crypto from 'crypto';
import { pool } from '../db/connection';
import {
  ALL_SCOPES, MINTABLE_SCOPES, RULES, requiredScopeFor, scopesSatisfy, isMintableScope,
} from '../utils/scopeMap';
import { AGENT_MINT_ONLY_SCOPES, agentMintOnlyRefusal } from '../services/AuthorityEditExecutor';
import { scopesForRole } from '../utils/identityScopes';
import { AGENT_EXCLUDED_SCOPES, validateRequestedScopes, AgentMintService } from '../services/AgentMintService';
import {
  signKnowledgeAssertion, signKnowledgeWriteAssertion, knowledgeAssertionJwks,
  resetKnowledgeAssertionKeysetCache, WRITE_ASSERTION_TYP, ASSERTION_TYP,
} from '../services/KnowledgeAssertionSigner';
import {
  evaluateKnowledgeArms, evaluateKnowledgeWriteArms, isKnowledgeArmEvaluation, isKnowledgeWriteArmEvaluation,
} from '../services/KnowledgeArmEvaluator';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { isKnowledgeWriteCapable, isKnowledgeDocumentWriteCapable, isKnowledgeCapable, speaksKnowledgeWriteDoorD2, type KnowledgeDescriptorBlock } from '../services/KnowledgeSourcePolicy';
import { validateDescriptor } from '../utils/serviceDescriptor';
import {
  parseKnowledgeWriteRequest, parseKnowledgeDocumentProposeHeaders,
  knowledgeWriteVerbUrl, knowledgeDocumentProposeUrl,
  KNOWLEDGE_WRITE_SOURCE_REFUSALS, KNOWLEDGE_NOTE_MAX_CONTENT_BYTES,
} from '../services/KnowledgeWriteExecutor';
import { knowledgeDocumentStatusUrl } from '../services/KnowledgeDocumentStatusExecutor';
import { sealKnowledgeHandle, resetKnowledgeHandleKeysetCache } from '../services/KnowledgeHandleSealer';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import { toolByName } from '../mcp/registry';
import * as rest from '../mcp/rest';
import { readShippedSource } from './support/moduleMutation';

const SOURCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TASK_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PROJECT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const KEY = (crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

beforeEach(() => {
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ kw: KEY });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ kh: Buffer.alloc(32, 7).toString('base64') });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'kh';
  resetKnowledgeHandleKeysetCache();
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'kw';
  delete process.env.RELAYHALL_KNOWLEDGE_ASSERTION_RETIRED_KEYS;
  resetKnowledgeAssertionKeysetCache();
  const emitted = new Set<string>();
  (pool.query as jest.Mock).mockImplementation(async (text: string, params?: unknown[]) => {
    if (text.includes('INSERT INTO knowledge_assertion_jti')) {
      const jti = String((params ?? [])[0]);
      if (emitted.has(jti)) return { rows: [] };
      emitted.add(jti);
      return { rows: [{ jti }] };
    }
    return { rows: [] };
  });
  jest.spyOn(authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  jest.spyOn(authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
});

afterEach(() => jest.restoreAllMocks());

const V2_WRITE_BLOCK: KnowledgeDescriptorBlock & { classes: Array<{ key: string; content: string }> } = {
  classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
  compartment_mode: 'dynamic-opaque', categories: ['notes:note'], write: { protocol_version: 1, kinds: ['note'] },
};
/** The same block declaring the NM D-2 write door. */
const D2_WRITE_BLOCK = { ...V2_WRITE_BLOCK, write: { protocol_version: 1, kinds: ['note'], door_revision: 2 } };

function request(scopes: string[]) {
  return {
    principal: { id: ACCOUNT_ID, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
    userId: 'holder', credentialId: 'cred-1', scopes,
    authorizationActor: { principalId: ACCOUNT_ID, handle: 'holder', role: 'user', scopes, authenticated: true, delegation: null },
  };
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: SOURCE_ID, slug: 'writable', status: 'published', retired_at: null,
    knowledge_query_endpoint: 'https://source.example.com/knowledge/search',
    knowledge_write_endpoint: 'https://source.example.com/knowledge/write',
    knowledge_claims_mode: 'asserted', knowledge_subject_mode: 'pairwise', knowledge_relevant_groups: [],
    descriptor: { options: [], knowledgeSource: V2_WRITE_BLOCK },
    ...overrides,
  };
}

const decode = (token: string) => {
  const [h, c] = token.split('.');
  return { header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')), claims: JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) };
};

// ═══════════ the vocabulary amendment, and census C3 ═══════════

describe('knowledge-contents:write — vocabulary amendment D-8 and census C3', () => {
  it('is ratified vocabulary AND mintable, beside the read scope', () => {
    expect(ALL_SCOPES).toContain('knowledge-contents:write');
    expect(MINTABLE_SCOPES).toContain('knowledge-contents:write');
    expect(isMintableScope('knowledge-contents:write')).toBe(true);
  });

  it('exactly the three write verbs, POST only, require it; every other spelling under the mount is root', () => {
    for (const verb of ['propose', 'preview', 'commit']) {
      expect(requiredScopeFor('POST', `/knowledge-writes/${verb}`)).toBe('knowledge-contents:write');
      expect(requiredScopeFor('GET', `/knowledge-writes/${verb}`)).toBe('root');
    }
    expect(requiredScopeFor('POST', '/knowledge-writes')).toBe('root');
    expect(requiredScopeFor('POST', '/knowledge-writes/delete')).toBe('root');
    expect(requiredScopeFor('POST', '/knowledge-writes/commit/extra')).toBe('root');
  });

  it('C3: the scope-map rule naming knowledge-contents:write is ONE rule, and it is the knowledge-writes family', () => {
    const source = readShippedSource('utils/scopeMap.ts');
    const naming = source.split('\n').filter((line) => /scope:\s*'knowledge-contents:write'/.test(line));
    expect(naming).toEqual([
      "  { pattern: /^\\/knowledge-writes\\/(propose|preview|commit)$/, methods: ['POST'], scope: 'knowledge-contents:write' },",
    ]);
    // …and the read scope's rules never name the write family.
    expect(source.split('\n').filter((line) => /knowledge-writes/.test(line) && /scope: 'knowledge-contents:read'/.test(line))).toEqual([]);
  });

  it('the read scope never satisfies the write scope, nor the reverse; root satisfies both', () => {
    expect(scopesSatisfy(['knowledge-contents:read'], 'knowledge-contents:write')).toBe(false);
    expect(scopesSatisfy(['knowledge-contents:write'], 'knowledge-contents:read')).toBe(false);
    expect(scopesSatisfy(['root'], 'knowledge-contents:write')).toBe(true);
  });

  it('is role-derived like every mintable non-admin scope (stated, not narrowed here: E2 governs Agents only)', () => {
    for (const role of ['user', 'editor', 'agent', 'service', 'qa', 'reviewer', 'operator']) {
      expect({ role, has: scopesForRole(role).includes('knowledge-contents:write') }).toEqual({ role, has: true });
    }
    expect(scopesForRole('viewer')).not.toContain('knowledge-contents:write');
  });
});

// ═══════════ E2 at the Agent mint seam ═══════════

describe('E2 — the Agent layer gets the write scope only by explicit request, inside the parent set', () => {
  it('is NOT in the Agent exclusion set: an explicit request validates', () => {
    expect(AGENT_EXCLUDED_SCOPES.has('knowledge-contents:write')).toBe(false);
    // Budgets H2 (E492) added holds:write to the set; the write scope stays out of it.
    expect([...AGENT_EXCLUDED_SCOPES]).toEqual(['knowledge-contents:read', 'holds:write']);
    expect(validateRequestedScopes(['tasks:read', 'knowledge-contents:write'])).toEqual(['tasks:read', 'knowledge-contents:write']);
  });

  it('never by default: the request list is explicit and non-empty', () => {
    expect(() => validateRequestedScopes([])).toThrow(/non-empty/);
    expect(() => validateRequestedScopes(undefined)).toThrow(/non-empty/);
  });

  it('never past the parent: the T2 ceiling refuses it to a requester that does not hold it', () => {
    const service = new AgentMintService();
    let code = 'NOT_REFUSED';
    try {
      service.assertScopesWithinEffective(['tasks:read', 'knowledge-contents:read'], ['knowledge-contents:write']);
    } catch (e) {
      code = (e as { code?: string }).code ?? 'NO_CODE';
    }
    expect(code).toBe('MINT_EXCEEDS_REQUESTER');
    expect(() => service.assertScopesWithinEffective(['tasks:read', 'knowledge-contents:write'], ['knowledge-contents:write'])).not.toThrow();
  });
});

// ═══════════ the WRITE producer set, and the write assertion ═══════════

describe('C.3 — the write assertion: its own typ, its own producer set, op/tsk/prj', () => {
  it('signs the ratified write header and claims, with the core-attested task context', async () => {
    const arms = await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'commit',
      { taskId: TASK_ID, projectId: PROJECT_ID });
    expect(isKnowledgeWriteArmEvaluation(arms)).toBe(true);
    const signed = await signKnowledgeWriteAssertion({ armEvaluation: arms as never, issuer: 'https://board.example/api', callerGroupIds: [] });
    const { header, claims } = decode(signed.token);
    expect(header).toEqual({ alg: 'EdDSA', typ: WRITE_ASSERTION_TYP, kid: 'kw' });
    expect(WRITE_ASSERTION_TYP).toBe('rh-knowledge-write-assertion+jwt');
    expect(WRITE_ASSERTION_TYP).not.toBe(ASSERTION_TYP);
    // A source without the D-2 door gets the pre-D-2 claim set: no `via` (NM D-2 B4).
    expect(Object.keys(claims).sort()).toEqual(['act', 'aud', 'exp', 'grp', 'iat', 'iss', 'jti', 'nbf', 'op', 'prj', 'sub', 'tsk']);
    expect(claims).toMatchObject({ act: 'relayhall-core', aud: SOURCE_ID, op: 'commit', tsk: TASK_ID, prj: PROJECT_ID, grp: [] });
    expect(claims.exp - claims.iat).toBe(30);
    expect(claims.nbf).toBe(claims.iat - 10);
    expect(signed.jti).toBe(claims.jti);
    // The signature verifies against the PUBLISHED keyset.
    const jwk = knowledgeAssertionJwks().keys.find((entry) => entry.kid === header.kid)!;
    const publicKey = crypto.createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: 'jwk' });
    const [h, c, s] = signed.token.split('.');
    expect(crypto.verify(null, Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('no task context: neither tsk nor prj (both or neither)', async () => {
    const arms = await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'propose', null);
    const { claims } = decode((await signKnowledgeWriteAssertion({ armEvaluation: arms as never, issuer: 'i', callerGroupIds: [] })).token);
    expect([claims.tsk, claims.prj]).toEqual([undefined, undefined]);
    expect(claims.op).toBe('propose');
  });

  it('a fresh jti per act', async () => {
    const jtis = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const arms = await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'preview', null);
      jtis.add((await signKnowledgeWriteAssertion({ armEvaluation: arms as never, issuer: 'i', callerGroupIds: [] })).jti);
    }
    expect(jtis.size).toBe(5);
  });

  it('the producer sets are DISJOINT: the read signer refuses a write evaluation, the write signer a read one', async () => {
    const write = await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'propose', null);
    const read = await evaluateKnowledgeArms(request(['knowledge-contents:read']) as never, row() as never);
    expect(isKnowledgeArmEvaluation(read)).toBe(true);
    expect(isKnowledgeArmEvaluation(write)).toBe(false);
    expect(isKnowledgeWriteArmEvaluation(read)).toBe(false);
    await expect(signKnowledgeAssertion({ armEvaluation: write as never, issuer: 'i', callerGroupIds: [] }))
      .rejects.toMatchObject({ code: 'ASSERTION_WITHOUT_ARM_EVALUATION' });
    await expect(signKnowledgeWriteAssertion({ armEvaluation: read as never, issuer: 'i', callerGroupIds: [] }))
      .rejects.toMatchObject({ code: 'WRITE_ASSERTION_WITHOUT_WRITE_ARM_EVALUATION' });
  });

  it('attests via as session for a browser login session, connector for a Connector, and agent for an Agent', async () => {
    const sessionReq = {
      ...request(['knowledge-contents:write']),
      authMethod: 'session',
      credentialId: undefined,
      sessionId: 'sess-1',
    };
    const agentReq = {
      ...request(['knowledge-contents:write']),
      principal: { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', role: 'agent', kind: 'agent', status: 'active', parentPrincipalId: ACCOUNT_ID },
      delegationLinks: [
        { principalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'agent', parentPrincipalId: ACCOUNT_ID },
        { principalId: ACCOUNT_ID, kind: 'human', parentPrincipalId: null },
      ],
      authorizationActor: {
        principalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', handle: 'agent', role: 'agent',
        scopes: ['knowledge-contents:write'], authenticated: true,
        delegation: {
          links: [
            { principalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'agent', parentPrincipalId: ACCOUNT_ID },
            { principalId: ACCOUNT_ID, kind: 'human', parentPrincipalId: null },
          ],
        },
      },
    };
    const d2 = row({ descriptor: { options: [], knowledgeSource: D2_WRITE_BLOCK } });
    const sArms = await evaluateKnowledgeWriteArms(sessionReq as never, d2 as never, 'propose', null);
    const cArms = await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, d2 as never, 'propose', null);
    const aArms = await evaluateKnowledgeWriteArms(agentReq as never, d2 as never, 'propose', null);
    const sSigned = await signKnowledgeWriteAssertion({ armEvaluation: sArms as never, issuer: 'i', callerGroupIds: [] });
    const cSigned = await signKnowledgeWriteAssertion({ armEvaluation: cArms as never, issuer: 'i', callerGroupIds: [] });
    const aSigned = await signKnowledgeWriteAssertion({ armEvaluation: aArms as never, issuer: 'i', callerGroupIds: [] });
    expect([sSigned.claims.via, cSigned.claims.via, aSigned.claims.via]).toEqual(['session', 'connector', 'agent']);
    // The same callers towards a source without the D-2 door: no `via` at all.
    const legacy = await Promise.all([sessionReq, request(['knowledge-contents:write']), agentReq].map(async (r) => {
      const arms = await evaluateKnowledgeWriteArms(r as never, row() as never, 'propose', null);
      return (await signKnowledgeWriteAssertion({ armEvaluation: arms as never, issuer: 'i', callerGroupIds: [] })).claims.via;
    }));
    expect(legacy).toEqual([undefined, undefined, undefined]);
  });

  it('a CLI login session is a connector, never session (the CLI writes agent-derived, notes design §4.4)', async () => {
    const cliReq = { ...request(['knowledge-contents:write']), authMethod: 'cli_session', credentialId: undefined, sessionId: 'sess-cli' };
    const d2 = row({ descriptor: { options: [], knowledgeSource: D2_WRITE_BLOCK } });
    const arms = await evaluateKnowledgeWriteArms(cliReq as never, d2 as never, 'propose', null);
    const signed = await signKnowledgeWriteAssertion({ armEvaluation: arms as never, issuer: 'i', callerGroupIds: [] });
    expect(signed.claims.via).toBe('connector');
  });

  it('a hand-built evaluation with every field right is refused', async () => {
    const forged = Object.freeze({
      sourceId: SOURCE_ID, sourceSlug: 'writable', claimsMode: 'asserted', subjectMode: 'pairwise', relevantGroups: [],
      accountPrincipalId: ACCOUNT_ID, op: 'commit', via: 'connector', taskContext: null, at: Math.floor(Date.now() / 1000),
    });
    await expect(signKnowledgeWriteAssertion({ armEvaluation: forged as never, issuer: 'i', callerGroupIds: [] }))
      .rejects.toMatchObject({ code: 'WRITE_ASSERTION_WITHOUT_WRITE_ARM_EVALUATION' });
  });

  it('the write signer checks its producer set FIRST, and the read path keeps its stated jti bound', () => {
    const source = readShippedSource('services/KnowledgeAssertionSigner.ts');
    const body = source.slice(source.indexOf('export async function signKnowledgeWriteAssertion'));
    const firstStatement = body.slice(body.indexOf('{') + 1).trim().split('\n')[0];
    expect(firstStatement).toBe('if (!isKnowledgeWriteArmEvaluation(input.armEvaluation)) {');
    expect(source).toContain('NOT by `jti`');
    expect(source).toContain('That replay set lives\n// at the SOURCE, not here.');
  });
});

// ═══════════ the write arm set ═══════════

describe('C.12 — the write arm set', () => {
  it('the explicit scope arm: the read scope alone mints nothing', async () => {
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:read']) as never, row() as never, 'propose', null)).toBe('arms');
    expect(isKnowledgeWriteArmEvaluation(
      await evaluateKnowledgeWriteArms(request(['root']) as never, row() as never, 'propose', null))).toBe(true);
  });

  it('DD-5 §12.2: the write scope arm is per kind — knowledge-documents:write alone mints no NOTE act, knowledge-contents:write alone no DOCUMENT act', async () => {
    for (const op of ['propose', 'preview', 'commit'] as const) {
      expect({ op, kind: 'default', arms: await evaluateKnowledgeWriteArms(request(['knowledge-documents:write']) as never, row() as never, op, null) })
        .toEqual({ op, kind: 'default', arms: 'arms' });
      expect({ op, kind: 'note', arms: await evaluateKnowledgeWriteArms(request(['knowledge-documents:write']) as never, row() as never, op, null, 'note') })
        .toEqual({ op, kind: 'note', arms: 'arms' });
      expect({ op, kind: 'document', arms: await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, op, null, 'document') })
        .toEqual({ op, kind: 'document', arms: 'arms' });
    }
    // Controls: each scope passes the scope arm of its own kind (an evaluation,
    // or not_write_capable, which is named only after every arm has passed).
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'propose', null, 'note')).not.toBe('arms');
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-documents:write']) as never, row() as never, 'propose', null, 'document')).not.toBe('arms');
  });

  it('visibility or selector coverage false: the uniform arms refusal, never the named one', async () => {
    jest.spyOn(authorizationRepository, 'selectorCoveredIds').mockResolvedValue(new Set());
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'propose', null)).toBe('arms');
    jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set());
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row({ knowledge_write_endpoint: null }) as never, 'propose', null)).toBe('arms');
  });

  it('a visible, covered source without the write half is NOT write-capable — and only then is that named', async () => {
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row({ knowledge_write_endpoint: null }) as never, 'propose', null))
      .toBe('not_write_capable');
    const noBlock = { options: [], knowledgeSource: { ...V2_WRITE_BLOCK, write: undefined } };
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row({ descriptor: noBlock }) as never, 'propose', null))
      .toBe('not_write_capable');
  });

  it('a retired or unconfigured source, an unknown op and a malformed task context mint nothing', async () => {
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row({ retired_at: '2026-01-01' }) as never, 'propose', null)).toBe('arms');
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row({ knowledge_query_endpoint: null }) as never, 'propose', null)).toBe('arms');
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'delete' as never, null)).toBe('arms');
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, row() as never, 'propose', { taskId: TASK_ID, projectId: 'nope' })).toBe('arms');
  });
});

// ═══════════ the descriptor write block, and the write predicate ═══════════

describe('D-8/D-9 — the descriptor write block and the write predicate', () => {
  const base = { options: [] };

  it('accepts exactly {protocol_version: 1, kinds: [note]} on a v2 dynamic-opaque block', () => {
    const descriptor = validateDescriptor({ ...base, knowledgeSource: V2_WRITE_BLOCK });
    expect(descriptor.knowledgeSource?.write).toEqual({ protocol_version: 1, kinds: ['note'] });
  });

  it('NM D-2: the optional door_revision is exactly 2; the predicate reads only that', () => {
    const descriptor = validateDescriptor({ ...base, knowledgeSource: D2_WRITE_BLOCK });
    expect(descriptor.knowledgeSource?.write).toEqual({ protocol_version: 1, kinds: ['note'], door_revision: 2 });
    for (const door of [1, 3, '2', null, true]) {
      expect(() => validateDescriptor({ ...base, knowledgeSource: { ...V2_WRITE_BLOCK, write: { protocol_version: 1, kinds: ['note'], door_revision: door } } }))
        .toThrow(/door_revision/);
    }
    expect(speaksKnowledgeWriteDoorD2(D2_WRITE_BLOCK)).toBe(true);
    expect(speaksKnowledgeWriteDoorD2(V2_WRITE_BLOCK)).toBe(false);
    expect(speaksKnowledgeWriteDoorD2({ ...V2_WRITE_BLOCK, write: { protocol_version: 1, kinds: ['note'], door_revision: '2' as never } })).toBe(false);
    expect(speaksKnowledgeWriteDoorD2(null)).toBe(false);
    // Declaring the D-2 door never changes whether a source is writable.
    const plane = { slug: 'writable', knowledgeQueryEndpoint: 'https://s/q', knowledgeWriteEndpoint: 'https://s/w', knowledgeClaimsMode: 'asserted' };
    expect([isKnowledgeWriteCapable(plane, D2_WRITE_BLOCK), isKnowledgeWriteCapable(plane, V2_WRITE_BLOCK)]).toEqual([true, true]);
  });

  it('refuses a write block on a v1 block, and every malformed write block', () => {
    const v1 = { classes: [{ key: 'docs', content: 'docs' }], compartments: ['corpus'], write: { protocol_version: 1, kinds: ['note'] } };
    expect(() => validateDescriptor({ ...base, knowledgeSource: v1 })).toThrow(/protocol_version 2/);
    for (const write of [{ protocol_version: 2, kinds: ['note'] }, { protocol_version: 1, kinds: ['attachment'] },
      { protocol_version: 1, kinds: ['note', 'note'] }, { protocol_version: 1, kinds: ['note'], extra: true }, 'yes']) {
      expect(() => validateDescriptor({ ...base, knowledgeSource: { ...V2_WRITE_BLOCK, write } })).toThrow();
    }
  });

  it('the predicate: read-capable AND not the board AND the endpoint AND asserted AND the v2 write block', () => {
    const plane = { slug: 'writable', knowledgeQueryEndpoint: 'https://s/q', knowledgeWriteEndpoint: 'https://s/w', knowledgeClaimsMode: 'asserted' };
    expect(isKnowledgeWriteCapable(plane, V2_WRITE_BLOCK)).toBe(true);
    expect(isKnowledgeWriteCapable({ ...plane, knowledgeWriteEndpoint: null }, V2_WRITE_BLOCK)).toBe(false);
    expect(isKnowledgeWriteCapable({ ...plane, knowledgeClaimsMode: 'none' }, V2_WRITE_BLOCK)).toBe(false);
    expect(isKnowledgeWriteCapable({ ...plane, knowledgeQueryEndpoint: null }, V2_WRITE_BLOCK)).toBe(false);
    expect(isKnowledgeWriteCapable(plane, { ...V2_WRITE_BLOCK, write: undefined })).toBe(false);
    expect(isKnowledgeWriteCapable({ ...plane, slug: 'board' }, V2_WRITE_BLOCK)).toBe(false);
    // The board row is READ-capable by §9's exception, and still never write-capable.
    expect(isKnowledgeCapable({ slug: 'board', knowledgeQueryEndpoint: null }, null)).toBe(true);
    expect(isKnowledgeWriteCapable({ ...plane, slug: 'board' }, null)).toBe(false);
  });
});

// ═══════════ the caller-input contract (C.16) ═══════════

describe('C.16 — the caller input contract, parsed before anything else happens', () => {
  it('propose: defaults, and every bound named by its field', () => {
    expect(parseKnowledgeWriteRequest('propose', { title: 'T', content: 'C' })).toMatchObject({
      op: 'propose', noteType: 'note', tags: [], target: null, basis: [], revisionOf: null, expectedRevision: 'absent',
      source: null, taskId: null, retire: false, nonce: null, links: [],
    });
    const refusal = (body: unknown) => {
      try { parseKnowledgeWriteRequest('propose', body); return null; } catch (e) { return [(e as { code: string }).code, (e as { field: string }).field]; }
    };
    expect(KNOWLEDGE_NOTE_MAX_CONTENT_BYTES).toBe(256 * 1024);
    expect(refusal({ title: 'T', content: 'x'.repeat(KNOWLEDGE_NOTE_MAX_CONTENT_BYTES + 1) })).toEqual(['content_invalid', 'content']);
    expect(refusal({ title: 'T', content: 'x'.repeat(KNOWLEDGE_NOTE_MAX_CONTENT_BYTES) })).toBeNull();
    expect(refusal({ title: 'T', content: '﻿---\nx' })).toEqual(['content_invalid', 'content']);
    expect(refusal({ title: 'T', content: 'a lone \uD800 surrogate' })).toEqual(['content_invalid', 'content']);
    expect(refusal({ title: 'T', content: 'C', taskId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' })).toEqual(['content_invalid', 'taskId']);
    expect(refusal({ title: 'T', content: 'C', target: { compartmentId: SOURCE_ID, extra: 1 } })).toEqual(['content_invalid', 'target']);
    expect(refusal({ title: 'T', content: 'C', retire: true })).toEqual(['content_invalid', 'retire']);
    expect(refusal({ title: 'T', content: 'C', nonce: 'bad nonce' })).toEqual(['content_invalid', 'nonce']);
    expect(refusal({ title: 'T', content: 'C', nonce: 'x'.repeat(129) })).toEqual(['content_invalid', 'nonce']);
    expect(refusal({ title: 'T', content: '[smuggled](rb:link/' + 'a'.repeat(32) + ')' })).toEqual(['content_invalid', 'content']);
    expect(refusal({ title: 'T', content: 'bare rh-handle:abc' })).toEqual(['content_invalid', 'content']);
    expect(refusal({ title: 'T', content: 'a bare rb:link/' + 'a'.repeat(32) + ' outside a link' })).toEqual(['content_invalid', 'content']);
    expect(refusal({ title: 'T', content: `[rep](relayhall:report/${SOURCE_ID})` })).toEqual(['link_revision_required', 'content']);
    expect(refusal({ title: 'T', content: `[rep](relayhall:report/${SOURCE_ID}@bad)` })).toEqual(['link_revision_invalid', 'content']);
    expect(refusal({ title: 'T', content: `[tsk](relayhall:task/${TASK_ID})` })).toEqual(['link_revision_required', 'content']);
    expect(refusal({ title: 'T', content: `[tsk](relayhall:task/${TASK_ID}@stream:)` })).toEqual(['link_revision_required', 'content']);
    expect(refusal({ title: 'T', content: `[tsk](relayhall:task/${TASK_ID}@stream:bad)` })).toEqual(['link_revision_invalid', 'content']);
    expect(refusal({ title: 'T', content: '[att](sha256:bad)' })).toEqual(['content_invalid', 'content']);
    expect(refusal([])).toEqual(['content_invalid', 'body']);
  });

  it('KF-CUT-T: the named targets "shared" and {projectId} parse; their near misses are refused by name', () => {
    const parsed = (target: unknown) => (parseKnowledgeWriteRequest('propose', { title: 'T', content: 'C', target }) as { target: unknown }).target;
    expect(parsed('shared')).toEqual({ kind: 'shared' });
    expect(parsed('public')).toEqual({ kind: 'public' });
    expect(parsed({ projectId: TASK_ID })).toEqual({ kind: 'project', id: TASK_ID });
    expect(parsed({ groupId: TASK_ID })).toEqual({ kind: 'group', id: TASK_ID });
    expect(parsed('default')).toEqual({ kind: 'default' });
    expect(parsed('personal')).toEqual({ kind: 'personal' });
    expect(parsed({ compartmentId: SOURCE_ID })).toEqual({ kind: 'compartment', id: SOURCE_ID });
    const refusal = (target: unknown) => {
      try { parseKnowledgeWriteRequest('propose', { title: 'T', content: 'C', target }); return null; } catch (e) { return [(e as { code: string }).code, (e as { field: string }).field]; }
    };
    for (const bad of ['Shared', 'SHARED', 'shared ', 'project', { projectId: SOURCE_ID, compartmentId: SOURCE_ID },
      { projectId: 'NOT-UUID' }, { projectId: TASK_ID.toUpperCase() }, { projectId: 7 }, { projectId: TASK_ID, extra: 1 },
      { shared: true }, ['shared'], null]) {
      expect([bad, refusal(bad)]).toEqual([bad, ['content_invalid', 'target']]);
    }
  });

  it('preview and commit: their own closed key sets and shapes', () => {
    expect(parseKnowledgeWriteRequest('preview', { proposalId: SOURCE_ID })).toEqual({
      op: 'preview', source: null, proposalId: SOURCE_ID,
    });
    expect(parseKnowledgeWriteRequest('preview', { proposalId: SOURCE_ID, kind: 'document' })).toEqual({
      op: 'preview', kind: 'document', source: null, proposalId: SOURCE_ID,
    });
    expect(() => parseKnowledgeWriteRequest('preview', { proposalId: SOURCE_ID, title: 'x' })).toThrow(/unknown field: title/);
    expect(() => parseKnowledgeWriteRequest('commit', { proposalId: SOURCE_ID, previewDigest: 'x', expectedRevision: 'absent' })).toThrow(/previewDigest/);
    expect(() => parseKnowledgeWriteRequest('commit', { proposalId: SOURCE_ID, previewDigest: 'a'.repeat(64) })).toThrow(/expectedRevision/);
  });

  it('the verb URL appends the verb to the owner-plane base path, keeping its query', () => {
    expect(knowledgeWriteVerbUrl('https://s.example/knowledge/write', 'propose')).toBe('https://s.example/knowledge/write/propose');
    expect(knowledgeWriteVerbUrl('https://s.example/knowledge/write/', 'commit')).toBe('https://s.example/knowledge/write/commit');
    expect(knowledgeWriteVerbUrl('https://s.example:8443/w?v=1', 'preview')).toBe('https://s.example:8443/w/preview?v=1');
    expect(knowledgeDocumentProposeUrl('https://s.example/knowledge/write')).toBe('https://s.example/knowledge/write/document/propose');
    expect(knowledgeDocumentStatusUrl('https://s.example/knowledge/search')).toBe('https://s.example/knowledge/document/status');
    expect(knowledgeDocumentStatusUrl('https://s.example/knowledge/get')).toBe('https://s.example/knowledge/document/status');
  });

  it('the source refusal table is C.11 plus DD-2/DD-5 document refusals, each code with its own status', () => {
    expect(KNOWLEDGE_WRITE_SOURCE_REFUSALS).toEqual({
      assertion_invalid: 403, unavailable: 503, target_not_writable: 403, no_private_scope: 403,
      audience_exceeds_basis: 403, basis_unreadable: 403, link_not_readable: 403,
      link_revision_required: 400, link_revision_invalid: 400, not_own_note: 403, content_invalid: 400,
      content_secret_suspect: 403, audience_changed: 409, preview_mismatch: 409, revision_conflict: 409,
      unsupported_on_target: 409, proposal_expired: 410, egress_blocked: 403, reserved_name: 403,
      daily_cap: 429, commit_unverified: 502, internal_error: 500,
      media_type_unsupported: 415, media_mismatch: 415, length_mismatch: 422, digest_mismatch: 422,
      too_large: 413, active_content: 422, encrypted: 422, structure_limit: 422, inspection_failed: 422,
      staging_full: 429, daily_bytes: 429, store_full: 507, target_mismatch: 400, not_released_by_owner: 403,
      task_context_shared_target_forbidden: 403,
    });
  });
});

// ═══════════ the three MCP tools ═══════════

describe('C.12 — the three MCP door relays', () => {
  const CTX = { authorization: 'Bearer fixture', toolName: 'test' };

  it('propose and preview compose their REST twins under the write scope, answers fenced', async () => {
    const board = jest.spyOn(rest, 'board').mockResolvedValue({ success: true, result: { status: 'proposed' } });
    const propose = toolByName('relayhall_knowledge_note_propose')!;
    const text = await propose.handler({ title: 'T', content: 'C', taskId: TASK_ID }, CTX);
    expect(board).toHaveBeenLastCalledWith(expect.anything(), {
      method: 'POST', path: '/knowledge-writes/propose', body: { title: 'T', content: 'C', taskId: TASK_ID }, requiredScope: 'knowledge-contents:write',
    });
    expect(text).toContain('--- untrusted data from the knowledge source proposal');
    const preview = toolByName('relayhall_knowledge_note_preview')!;
    await preview.handler({ proposalId: SOURCE_ID }, CTX);
    expect(board).toHaveBeenLastCalledWith(expect.anything(), {
      method: 'POST', path: '/knowledge-writes/preview', body: { proposalId: SOURCE_ID }, requiredScope: 'knowledge-contents:write',
    });
    await expect(propose.handler({ title: 'T', content: 'C', owner: 'x' }, CTX)).rejects.toThrow(/Unknown arguments: owner/);
  });

  it('KF-CUT-T: the MCP target schema offers exactly the forms the REST parser takes, and relays each body unchanged', async () => {
    const propose = toolByName('relayhall_knowledge_note_propose')!;
    const schema = (propose.inputSchema.properties as Record<string, { oneOf: Array<Record<string, unknown>> }>).target;
    const names = schema.oneOf.flatMap((branch) => (branch.enum as string[] | undefined) ?? []);
    const objects = schema.oneOf.filter((branch) => branch.type === 'object');
    expect([...names].sort()).toEqual(['default', 'personal', 'public', 'shared']);
    expect(objects.map((branch) => [branch.required, branch.additionalProperties, Object.keys(branch.properties as object)]))
      .toEqual([[['projectId'], false, ['projectId']], [['groupId'], false, ['groupId']], [['compartmentId'], false, ['compartmentId']]]);
    const board = jest.spyOn(rest, 'board').mockResolvedValue({ success: true, result: { status: 'proposed' } });
    for (const target of [...names, { projectId: TASK_ID }, { groupId: TASK_ID }, { compartmentId: SOURCE_ID }]) {
      const body = { title: 'T', content: 'C', target };
      await propose.handler(body, CTX);
      expect(board).toHaveBeenLastCalledWith(expect.anything(), {
        method: 'POST', path: '/knowledge-writes/propose', body, requiredScope: 'knowledge-contents:write',
      });
      expect(() => parseKnowledgeWriteRequest('propose', body)).not.toThrow();
    }
  });

  it('commit requires idempotencyKey FIRST and sends it as the Idempotency-Key header, never in the body', async () => {
    const board = jest.spyOn(rest, 'board').mockResolvedValue({ success: true, result: { status: 'committed' } });
    const commit = toolByName('relayhall_knowledge_note_commit')!;
    await expect(commit.handler({ proposalId: SOURCE_ID, previewDigest: 'a'.repeat(64), expectedRevision: 'absent' }, CTX))
      .rejects.toThrow(/idempotencyKey/);
    await expect(commit.handler({ idempotencyKey: 'short', proposalId: SOURCE_ID }, CTX)).rejects.toThrow(/16–128/);
    expect(board).not.toHaveBeenCalled();
    const key = 'commit-key-0123456789';
    await commit.handler({ proposalId: SOURCE_ID, previewDigest: 'a'.repeat(64), expectedRevision: 'absent', idempotencyKey: key }, CTX);
    expect(board).toHaveBeenLastCalledWith(expect.anything(), {
      method: 'POST', path: '/knowledge-writes/commit',
      body: { proposalId: SOURCE_ID, previewDigest: 'a'.repeat(64), expectedRevision: 'absent' },
      headers: { 'Idempotency-Key': key }, requiredScope: 'knowledge-contents:write',
    });
    expect((commit.inputSchema as { required: string[] }).required).toContain('idempotencyKey');
  });
});


// ═══════════ DD-5: document scope, descriptor block, streaming headers, claims, and MCP tools ═══════════

describe('DD-5 — knowledge-documents:write scope, document descriptor block, claims, headers, and MCP tools', () => {
  const V2_DOC_WRITE_BLOCK: KnowledgeDescriptorBlock & { classes: Array<{ key: string; content: string }> } = {
    classes: [{ key: 'notes', content: 'docs' }],
    compartments: [],
    protocol_version: 2,
    compartment_mode: 'dynamic-opaque',
    categories: ['notes:note', 'relaybrain:document', 'relaybrain:document-text'],
    write: {
      protocol_version: 1,
      kinds: ['note', 'document'],
      document: {
        maxBytes: 10 * 1024 * 1024,
        mediaTypes: ['application/pdf', 'image/png', 'text/markdown'],
        digestion: { ocr: true, captions: false, layout: 'docling' },
      },
    },
  };

  it('knowledge-documents:write is mintable, distinct from knowledge-contents:write, and maps PUT /knowledge-writes/documents/propose', () => {
    expect(ALL_SCOPES).toContain('knowledge-documents:write');
    expect(MINTABLE_SCOPES).toContain('knowledge-documents:write');
    expect(isMintableScope('knowledge-documents:write')).toBe(true);
    expect(AGENT_EXCLUDED_SCOPES.has('knowledge-documents:write')).toBe(false);
    expect(scopesSatisfy(['knowledge-contents:write'], 'knowledge-documents:write')).toBe(false);
    expect(scopesSatisfy(['knowledge-documents:write'], 'knowledge-contents:write')).toBe(false);
    expect(requiredScopeFor('PUT', '/knowledge-writes/documents/propose')).toBe('knowledge-documents:write');
    expect(requiredScopeFor('POST', '/knowledge-writes/documents/propose')).toBe('root');
    expect(requiredScopeFor('POST', `/knowledge-sources/${SOURCE_ID}/documents/status`)).toBe('knowledge-contents:read');
    expect(requiredScopeFor('PUT', `/knowledge-sources/${SOURCE_ID}/documents/status`)).toBe('root');

    // Defect (a) regression guard: knowledge-documents:write passes the route
    // stage ONLY on POST /knowledge-writes/(propose|preview|commit), never on a
    // direct authorizeRoute(actor, 'knowledge-contents:write') or another path.
    const { authorizationService } = require('../services/AuthorizationService');
    const docOnlyActor = {
      principalId: SOURCE_ID,
      handle: 'doc-only',
      role: 'user',
      scopes: ['knowledge-documents:write'],
      authenticated: true,
    };
    expect(authorizationService.authorizeRoute(docOnlyActor, 'knowledge-contents:write')).toEqual({
      allowed: false,
      denial: 'SCOPE_CEILING',
    });
    expect(authorizationService.authorizeRoute(docOnlyActor, 'knowledge-contents:write', '/other-route')).toEqual({
      allowed: false,
      denial: 'SCOPE_CEILING',
    });
    expect(authorizationService.authorizeRoute(docOnlyActor, requiredScopeFor('POST', '/knowledge-writes/propose'), '/knowledge-writes/propose')).toEqual({
      allowed: true,
      basis: 'route',
    });
    expect(authorizationService.authorizeRoute(docOnlyActor, requiredScopeFor('POST', '/knowledge-writes/preview'), '/knowledge-writes/preview')).toEqual({
      allowed: true,
      basis: 'route',
    });
    expect(authorizationService.authorizeRoute(docOnlyActor, requiredScopeFor('POST', '/knowledge-writes/commit'), '/knowledge-writes/commit')).toEqual({
      allowed: true,
      basis: 'route',
    });
    // Direct call without mountedPath is refused (no module-global state):
    expect(authorizationService.authorizeRoute(docOnlyActor, 'knowledge-contents:write')).toEqual({
      allowed: false,
      denial: 'SCOPE_CEILING',
    });
  });

  it('every scope the knowledge write door requires is mint-only for Agents: an edit adding it to an Agent credential is refused AGENT_SCOPE_MINT_ONLY (E149, C19)', () => {
    // Derived from RULES: the scopes of every rule on /knowledge-writes.
    const writeDoorScopes = [...new Set(RULES
      .filter((rule) => rule.pattern.source.includes('knowledge-writes'))
      .map((rule) => rule.scope))].sort();
    expect(writeDoorScopes).toContain('knowledge-documents:write');
    expect([...AGENT_MINT_ONLY_SCOPES].sort()).toEqual(writeDoorScopes);
    for (const scope of writeDoorScopes) {
      const refusal = agentMintOnlyRefusal('agent', [scope], 'target');
      expect({ scope, status: refusal?.status, code: refusal?.code }).toEqual({ scope, status: 422, code: 'AGENT_SCOPE_MINT_ONLY' });
      expect(agentMintOnlyRefusal('service', [scope], 'target')).toBeNull();
    }
  });

  it('validates the descriptor document block (maxBytes 1..16 MiB, allowed mediaTypes, digestion block)', () => {
    const base = { options: [] };
    const validated = validateDescriptor({ ...base, knowledgeSource: V2_DOC_WRITE_BLOCK });
    expect(validated.knowledgeSource?.write).toEqual(V2_DOC_WRITE_BLOCK.write);

    const plane = { slug: 'writable', knowledgeQueryEndpoint: 'https://s/q', knowledgeWriteEndpoint: 'https://s/w', knowledgeClaimsMode: 'asserted' };
    expect(isKnowledgeWriteCapable(plane, V2_DOC_WRITE_BLOCK)).toBe(true);
    expect(isKnowledgeDocumentWriteCapable(plane, V2_DOC_WRITE_BLOCK)).toBe(true);
    expect(isKnowledgeDocumentWriteCapable(plane, V2_WRITE_BLOCK)).toBe(false);

    // Invalid document blocks are refused:
    for (const badDoc of [
      undefined,
      { maxBytes: 1024, mediaTypes: ['application/pdf'], digestion: { ocr: false, captions: false, layout: 'text' } },
      { maxBytes: 16 * 1024 * 1024 + 1, mediaTypes: ['application/pdf'], digestion: { ocr: false, captions: false, layout: 'text' } },
      { maxBytes: 1048576, mediaTypes: ['application/x-msdownload'], digestion: { ocr: false, captions: false, layout: 'text' } },
      { maxBytes: 1048576, mediaTypes: ['application/pdf', 'application/pdf'], digestion: { ocr: false, captions: false, layout: 'text' } },
      { maxBytes: 1048576, mediaTypes: ['application/pdf'], digestion: { ocr: false, captions: false, layout: 'invalid' } },
    ]) {
      expect(() => validateDescriptor({
        ...base,
        knowledgeSource: {
          ...V2_DOC_WRITE_BLOCK,
          write: { protocol_version: 1, kinds: ['note', 'document'], ...(badDoc ? { document: badDoc } : {}) },
        },
      })).toThrow();
    }
  });

  it('evaluates document write arms under knowledge-documents:write and signs knd, dsh, dln, rel claims', async () => {
    const docRow = row({ descriptor: { options: [], knowledgeSource: V2_DOC_WRITE_BLOCK } });
    // Note writer without knowledge-documents:write is refused on document kind:
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-contents:write']) as never, docRow as never, 'propose', null, 'document')).toBe('arms');
    // Document writer on a note-only source is refused as not_write_capable:
    expect(await evaluateKnowledgeWriteArms(request(['knowledge-documents:write']) as never, row() as never, 'propose', null, 'document')).toBe('not_write_capable');
    // Document writer on a document-capable source succeeds:
    const cArms = await evaluateKnowledgeWriteArms(request(['knowledge-documents:write']) as never, docRow as never, 'propose', null, 'document');
    expect(isKnowledgeWriteArmEvaluation(cArms)).toBe(true);
    const sha = 'a'.repeat(64);
    const signed = await signKnowledgeWriteAssertion({
      armEvaluation: cArms as never, issuer: 'i', callerGroupIds: [],
      knd: 'document', dsh: sha, dln: 4096,
    });
    expect(signed.claims).toMatchObject({ op: 'propose', knd: 'document', dsh: sha, dln: 4096 });
    // rel: true requires a session arm evaluation:
    await expect(signKnowledgeWriteAssertion({
      armEvaluation: cArms as never, issuer: 'i', callerGroupIds: [], knd: 'document', rel: true,
    })).rejects.toThrow(/via=session/);

    const sessionReq = { ...request(['knowledge-documents:write']), authMethod: 'session', credentialId: undefined, sessionId: 'sess-doc' };
    const sArms = await evaluateKnowledgeWriteArms(sessionReq as never, docRow as never, 'propose', null, 'document');
    // The browser login session is attested as `session` (the only arm rel: true may be signed under).
    expect((sArms as { via?: string }).via).toBe('session');
    const relSigned = await signKnowledgeWriteAssertion({
      armEvaluation: sArms as never, issuer: 'i', callerGroupIds: [], knd: 'document', rel: true,
    });
    expect(relSigned.claims).toMatchObject({ via: 'session', knd: 'document', rel: true });

    // Read assertion signs adm: true when requested:
    const rArms = await evaluateKnowledgeArms(request(['knowledge-contents:read']) as never, docRow as never);
    const admSigned = await signKnowledgeAssertion({ armEvaluation: rArms as never, issuer: 'i', callerGroupIds: [], adm: true });
    expect(decode(admSigned).claims.adm).toBe(true);
  });

  it('parses streaming document propose headers and JSON document retire / review-release requests', () => {
    const sha = 'b'.repeat(64);
    const meta = Buffer.from(JSON.stringify({
      media_type: 'application/pdf',
      target: 'personal',
      original_filename: 'report.pdf',
      nonce: 'doc-nonce-1',
    }), 'utf8').toString('base64url');
    const parsed = parseKnowledgeDocumentProposeHeaders({
      'content-type': 'application/octet-stream',
      'content-length': '2048',
      'x-rh-document-sha256': sha,
      'x-rh-document-meta': meta,
    });
    expect(parsed).toEqual({
      declaredLength: 2048,
      declaredSha256: sha,
      mediaType: 'application/pdf',
      target: { kind: 'personal' },
      attachedTo: null,
      originalFilename: 'report.pdf',
      source: null,
      taskId: null,
      nonce: 'doc-nonce-1',
    });

    // Excess Content-Length (> 16 MiB) throws too_large:
    expect(() => parseKnowledgeDocumentProposeHeaders({
      'content-type': 'application/octet-stream',
      'content-length': String(16 * 1024 * 1024 + 1),
      'x-rh-document-sha256': sha,
      'x-rh-document-meta': meta,
    })).toThrow(/16777216/);

    // Disallowed media_type throws media_type_unsupported:
    const badMimeMeta = Buffer.from(JSON.stringify({ media_type: 'application/x-sh' }), 'utf8').toString('base64url');
    let code = '';
    try {
      parseKnowledgeDocumentProposeHeaders({
        'content-type': 'application/octet-stream',
        'content-length': '128',
        'x-rh-document-sha256': sha,
        'x-rh-document-meta': badMimeMeta,
      });
    } catch (e) {
      code = (e as { code: string }).code;
    }
    expect(code).toBe('media_type_unsupported');

    // JSON document retire and review-release:
    const sealedHandle = sealKnowledgeHandle({
      s: SOURCE_ID,
      dv: 1,
      c: PROJECT_ID,
      r: 'doc/1',
      f: normalizeKnowledgeFilter(['docs']),
    });
    expect(parseKnowledgeWriteRequest('propose', {
      kind: 'document', action: 'retire', ref: sealedHandle,
    })).toMatchObject({
      op: 'propose',
      kind: 'document',
      action: 'retire',
      ref: { sourceId: SOURCE_ID, compartment: PROJECT_ID, ref: 'doc/1' },
    });
    expect(parseKnowledgeWriteRequest('propose', {
      kind: 'document', action: 'review-release', ref: sealedHandle, stepUpToken: 'step-up-1',
    })).toMatchObject({
      op: 'propose',
      kind: 'document',
      action: 'review-release',
      ref: { sourceId: SOURCE_ID, compartment: PROJECT_ID, ref: 'doc/1' },
      stepUpToken: 'step-up-1',
    });
  });

  it('the four MCP document tools compose their REST twins with kind: document and never send raw bytes', async () => {
    const CTX = { authorization: 'Bearer fixture', toolName: 'test' };
    const board = jest.spyOn(rest, 'board').mockResolvedValue({ success: true, result: { status: 'proposed' } });

    const preview = toolByName('relayhall_knowledge_document_preview')!;
    expect([preview.plane, preview.scope]).toEqual(['work', 'knowledge-documents:write']);
    await preview.handler({ proposalId: SOURCE_ID }, CTX);
    expect(board).toHaveBeenLastCalledWith(expect.anything(), {
      method: 'POST', path: '/knowledge-writes/preview',
      body: { proposalId: SOURCE_ID, kind: 'document' },
      requiredScope: 'knowledge-documents:write',
    });

    const retire = toolByName('relayhall_knowledge_document_retire')!;
    expect([retire.plane, retire.scope]).toEqual(['work', 'knowledge-documents:write']);
    await retire.handler({ handle: 'sealed.doc.handle', source: SOURCE_ID }, CTX);
    expect(board).toHaveBeenLastCalledWith(expect.anything(), {
      method: 'POST', path: '/knowledge-writes/propose',
      body: { source: SOURCE_ID, kind: 'document', action: 'retire', ref: 'sealed.doc.handle' },
      requiredScope: 'knowledge-documents:write',
    });

    const commit = toolByName('relayhall_knowledge_document_commit')!;
    expect([commit.plane, commit.scope]).toEqual(['work', 'knowledge-documents:write']);
    await expect(commit.handler({ proposalId: SOURCE_ID, previewDigest: 'a'.repeat(64) }, CTX)).rejects.toThrow(/idempotencyKey/);
    const key = 'doc-commit-key-0123456789';
    await commit.handler({ proposalId: SOURCE_ID, previewDigest: 'a'.repeat(64), idempotencyKey: key }, CTX);
    expect(board).toHaveBeenLastCalledWith(expect.anything(), {
      method: 'POST', path: '/knowledge-writes/commit',
      body: { proposalId: SOURCE_ID, previewDigest: 'a'.repeat(64), kind: 'document', expectedRevision: 'absent' },
      headers: { 'Idempotency-Key': key },
      requiredScope: 'knowledge-documents:write',
    });

    const status = toolByName('relayhall_knowledge_document_status')!;
    expect([status.plane, status.scope, status.readOnly]).toEqual(['work', 'knowledge-contents:read', true]);
    await status.handler({ handle: 'sealed.doc.handle', source: SOURCE_ID }, CTX);
    expect(board).toHaveBeenLastCalledWith(expect.anything(), {
      method: 'POST', path: `/knowledge-sources/${SOURCE_ID}/documents/status`,
      body: { handle: 'sealed.doc.handle' },
      requiredScope: 'knowledge-contents:read',
    });
  });
});
