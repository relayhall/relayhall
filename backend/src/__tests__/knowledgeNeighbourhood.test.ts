/**
 * Notes design v1.2 §6 (slice D-3): the core relay of a note's neighbourhood,
 * GET /knowledge-contents/neighbourhood, and its planes.
 *
 * `dialKnowledgeSource` is mocked (the real socket path is drilled in
 * kw1KnowledgeOutboundPolicy.test.ts); the source's own walk, scope filter and
 * byte-identical no-disclosure drill run in RelayBrain's live suite. What is
 * measured here is what the core sends, what it releases and what it refuses:
 * - the order of the get: unseal, arms, pinned compartment mode, the CURRENT
 *   descriptor's notes block, then the dial; every refusal before the dial
 *   dials nothing;
 * - NO DISCLOSURE at the core: every note leaves as a sealed handle (no raw
 *   ref anywhere in the answer), the cursor is sealed and bound to its start
 *   handle, and a Report or Task link the caller cannot read is dropped with
 *   no marker: the answer equals, field for field, the answer the source gives
 *   without it; a refusal for a hidden note and for an absent one are the same;
 * - the source's answer is validated field by field before anything is sealed;
 * - planes (E537): the route rides the /knowledge-contents mount and its
 *   knowledge-contents:read rule; the CLI sends the same GET and prints its
 *   answer unchanged (cli/test_knowledge.py); the MCP tool
 *   relayhall_knowledge_note_links (the name design v1.2 gives, ratified E498)
 *   composes the same GET, applies the same authority and the same concealed
 *   refusal, and its answer inside the untrusted fence is REST's body, byte
 *   for byte.
 */
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));
jest.mock('../services/KnowledgeDialClient', () => ({
  dialKnowledgeSource: jest.fn(),
}));
jest.mock('../services/KnowledgeBoardAdapter', () => ({
  ...jest.requireActual('../services/KnowledgeBoardAdapter'),
  readBoardObject: jest.fn(),
}));

import crypto from 'crypto';
import express from 'express';
import http from 'http';
import { pool } from '../db/connection';
import { dialKnowledgeSource } from '../services/KnowledgeDialClient';
import { readBoardObject } from '../services/KnowledgeBoardAdapter';
import {
  sealKnowledgeHandle, unsealKnowledgeHandle, resetKnowledgeHandleKeysetCache,
} from '../services/KnowledgeHandleSealer';
import {
  executeKnowledgeNeighbourhood, knowledgeNeighbourhoodUrl, validateNeighbourhoodAnswer,
} from '../services/KnowledgeNeighbourhoodExecutor';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import { validateDescriptor } from '../utils/serviceDescriptor';
import { requiredScopeFor } from '../utils/scopeMap';
import { MCP_TOOLS, toolByName } from '../mcp/registry';
import { errorFromRest } from '../mcp/shape';
import * as rest from '../mcp/rest';
import { knowledgeContentsRouter } from '../routes/knowledge';
import { readShippedSource } from './support/moduleMutation';

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COMP = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const START = 'note/' + '1'.repeat(32);
const NEAR = 'note/' + '2'.repeat(32);
const FAR = 'note/' + '3'.repeat(32);
const REPORT = '44444444-4444-4444-8444-444444444444';
const HIDDEN_REPORT = '55555555-5555-4555-8555-555555555555';
const TASK = '66666666-6666-4666-8666-666666666666';
const ENTRY = '77777777-7777-4777-8777-777777777777';
const CATEGORIES = ['relaybrain:note-moc', 'relaybrain:note-note'];
const FILTER = normalizeKnowledgeFilter(['docs']);

const KEY = crypto.randomBytes(32).toString('base64');
const ASSERTION_KEY = (crypto.generateKeyPairSync('ed25519').privateKey
  .export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

let currentDescriptor: Record<string, unknown>;
let sourceRow: Record<string, unknown>;

const v2Block = (extra: Record<string, unknown> = {}) => ({
  options: [], knowledgeSource: { classes: [{ key: 'docs', content: 'docs' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: CATEGORIES, ...extra },
});

beforeEach(async () => {
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: KEY });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
  delete process.env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS;
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: ASSERTION_KEY });
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'brain/core': { bearer: 'core-to-brain-fixture-token' } });
  resetKnowledgeHandleKeysetCache();
  currentDescriptor = v2Block({ notes: { protocol_version: 1, neighbourhood: true } });
  sourceRow = {
    id: SOURCE, slug: 'brain', status: 'published', retired_at: null,
    knowledge_query_endpoint: 'https://brain.example.com/knowledge/search',
    knowledge_get_endpoint: 'https://brain.example.com/knowledge/get',
    knowledge_claims_mode: 'asserted', knowledge_subject_mode: 'pairwise',
    knowledge_relevant_groups: [], knowledge_allowed_networks: [],
    knowledge_core_credential_ref: 'brain/core',
  };
  (pool.query as jest.Mock).mockImplementation(async (text: string, params?: unknown[]) => {
    const p = params ?? [];
    if (text.includes('FROM services s')) return { rows: String(p[0]) === SOURCE ? [{ ...sourceRow, descriptor: currentDescriptor }] : [] };
    if (text.includes('SELECT descriptor FROM service_descriptor_versions')) return { rows: [{ descriptor: v2Block() }] };
    if (text.includes('INSERT INTO knowledge_assertion_jti')) return { rows: [{ jti: String(p[0]) }] };
    return { rows: [] };
  });
  const repo = await import('../services/AuthorizationRepository');
  jest.spyOn(repo.authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  (dialKnowledgeSource as jest.Mock).mockReset();
  (readBoardObject as jest.Mock).mockReset();
  (readBoardObject as jest.Mock).mockImplementation(async (_req: unknown, ref: string) => (
    ref === `report:${HIDDEN_REPORT}` ? null : { content: 'x', compartment: ref.startsWith('report:') ? 'reports' : 'tasks' }));
});

const request = () => ({
  principal: { id: ACCOUNT, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
  userId: 'holder', credentialId: 'cred-1', scopes: ['knowledge-contents:read'],
  authorizationActor: { principalId: ACCOUNT, handle: 'holder', role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
}) as never;

const handle = (ref = START, c = COMP) => sealKnowledgeHandle({ s: SOURCE, dv: 1, c, r: ref, f: FILTER });
const read = (input: Record<string, unknown>) => executeKnowledgeNeighbourhood(request(), input as never, { issuer: 'https://board.example/api' });
const note = (ref: string, compartment = COMP, category = 'relaybrain:note-note') => ({
  ref, title: `note ${ref.slice(-4)}`, contentKind: 'docs', category, compartment: { id: compartment, label: 'project' },
});
const page = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'neighbourhood',
  start: { ...note(START), references: [{ kind: 'report', id: REPORT, revision: 'a'.repeat(64) }, { kind: 'task', id: TASK, revision: ENTRY }] },
  nodes: [{ ...note(NEAR, OTHER), depth: 1, linked: true, backlinked: false }, { ...note(FAR), depth: 2, linked: false, backlinked: true }],
  truncated: false, retrieval: { status: 'complete', reasons: [] },
  ...changes,
});
function sourceAnswers(body: unknown, status = 200): void {
  (dialKnowledgeSource as jest.Mock).mockResolvedValue({ ok: true, status, headers: {}, body: JSON.stringify(body), peerAddress: '93.184.216.34' });
}
const sent = () => {
  const call = (dialKnowledgeSource as jest.Mock).mock.calls[0][0] as { url: string; body: string };
  return { url: call.url, body: JSON.parse(call.body) as Record<string, unknown> };
};
/** The answer with every sealed token opened (minus its mint time) and the audit reference dropped. */
function opened(answer: Record<string, unknown>): unknown {
  return JSON.parse(JSON.stringify(answer, (key, value) => {
    if (key === 'auditRef') return undefined;
    if ((key === 'handle' || key === 'after') && typeof value === 'string') {
      const { iat: _iat, ...rest } = unsealKnowledgeHandle(value, key === 'after' ? 'neighbourhood' : undefined);
      return rest;
    }
    return value;
  }));
}

describe('the relay', () => {
  it('relays the start note and releases every note as a sealed handle, never a raw ref', async () => {
    sourceAnswers(page());
    const outcome = await read({ handle: handle(), depth: '2' });
    expect(outcome.ok).toBe(true);
    expect(sent().url).toBe('https://brain.example.com/knowledge/notes/neighbourhood');
    const body = sent().body;
    expect(body).toMatchObject({ protocol_version: 2, ref: START, compartment_id: COMP, filter: FILTER, depth: 2 });
    expect(body).not.toHaveProperty('after');
    expect(typeof body.assertion).toBe('string');
    const text = JSON.stringify(outcome);
    for (const ref of [START, NEAR, FAR]) expect(text).not.toContain(ref);
    if (!outcome.ok) throw new Error('refused');
    expect(unsealKnowledgeHandle(outcome.start.handle)).toMatchObject({ s: SOURCE, dv: 1, c: COMP, r: START, f: FILTER });
    expect(outcome.nodes.map((n) => [unsealKnowledgeHandle(n.handle).r, unsealKnowledgeHandle(n.handle).c, n.depth, n.linked, n.backlinked]))
      .toEqual([[NEAR, OTHER, 1, true, false], [FAR, COMP, 2, false, true]]);
    expect(outcome.start.references).toEqual([{ kind: 'report', id: REPORT, revision: 'a'.repeat(64) }, { kind: 'task', id: TASK, revision: ENTRY }]);
    expect(outcome).not.toHaveProperty('after');
    expect(outcome.truncated).toBe(false);
  });

  it('drops a Report or Task link the caller cannot read, with no marker: the answer is the one without it', async () => {
    const withHidden = page();
    (withHidden.start as { references: unknown[] }).references.splice(1, 0, { kind: 'report', id: HIDDEN_REPORT, revision: 'b'.repeat(64) });
    sourceAnswers(withHidden);
    const hidden = await read({ handle: handle(), depth: '2' }) as unknown as Record<string, unknown>;
    sourceAnswers(page());
    const absent = await read({ handle: handle(), depth: '2' }) as unknown as Record<string, unknown>;
    expect([hidden.ok, absent.ok]).toEqual([true, true]);
    expect(JSON.stringify(hidden)).not.toContain(HIDDEN_REPORT);
    expect(opened(hidden)).toEqual(opened(absent));
    expect(readBoardObject as jest.Mock).toHaveBeenCalledWith(expect.anything(), `report:${HIDDEN_REPORT}`, 'reports');
  });

  it('seals the cursor, binds it to its start handle and sends the raw cursor only to the source', async () => {
    const nodes = Array.from({ length: 24 }, (_, i) => ({ ...note('note/' + (i + 16).toString(16).padStart(32, '0')), depth: 1, linked: true, backlinked: false }));
    const last = nodes[23].ref;
    sourceAnswers(page({ nodes, truncated: true, after: `1:${last}` }));
    const first = await read({ handle: handle() });
    if (!first.ok || !first.after) throw new Error('no cursor');
    expect(first.after).not.toContain(last);
    expect(unsealKnowledgeHandle(first.after, 'neighbourhood')).toMatchObject({ s: SOURCE, c: COMP, r: START, a: `1:${last}` });
    (dialKnowledgeSource as jest.Mock).mockClear();
    sourceAnswers(page({ nodes: [{ ...note('note/' + 'f'.repeat(32)), depth: 1, linked: true, backlinked: false }] }));
    expect((await read({ handle: handle(), after: first.after })).ok).toBe(true);
    expect(sent().body.after).toBe(`1:${last}`);
    // a cursor of another note continues nothing, and is refused before any dial
    (dialKnowledgeSource as jest.Mock).mockClear();
    expect(await read({ handle: handle(NEAR), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await read({ handle: handle(), after: handle() })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await read({ handle: handle(), depth: '3' })).toMatchObject({ ok: false, refused: 'invalid_depth' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a hidden start note and an absent one are refused alike, and as a concealed source is', async () => {
    const refusal = { protocol_version: 2, status: 'refused', code: 'refused' };
    sourceAnswers(refusal);
    const hidden = await read({ handle: handle() });
    sourceAnswers(refusal);
    const absent = await read({ handle: handle('note/' + '9'.repeat(32)) });
    sourceAnswers({ error: 'refused' }, 403);
    const forbidden = await read({ handle: handle() });
    for (const outcome of [hidden, absent, forbidden]) expect(outcome).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    (dialKnowledgeSource as jest.Mock).mockClear();
    expect(await read({ handle: handle() })).toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a source that cannot answer the read yet (its capability function not installed: 503) is source_unavailable, nothing released', async () => {
    // RelayBrain in capability mode before its proposal 0020 is installed answers the route 503 unavailable
    // (tests/test_note_neighbourhood.py, test_a_store_without_the_neighbourhood_function_answers_unavailable).
    sourceAnswers({ error: 'unavailable' }, 503);
    const outcome = await read({ handle: handle() });
    expect(outcome).toMatchObject({ ok: false, refused: 'source_unavailable', code: 'source_unavailable' });
    expect(JSON.stringify(outcome)).not.toContain(START);
  });

  it('dials only a source whose CURRENT descriptor declares the read, in asserted mode, on a known path', async () => {
    for (const change of [
      () => { currentDescriptor = v2Block(); },
      () => { sourceRow.knowledge_claims_mode = 'none'; },
      () => { sourceRow.knowledge_get_endpoint = 'https://brain.example.com/other'; },
    ]) {
      currentDescriptor = v2Block({ notes: { protocol_version: 1, neighbourhood: true } });
      sourceRow.knowledge_claims_mode = 'asserted';
      sourceRow.knowledge_get_endpoint = 'https://brain.example.com/knowledge/get';
      change();
      (dialKnowledgeSource as jest.Mock).mockClear();
      expect(await read({ handle: handle() })).toMatchObject({ ok: false, refused: 'not_supported', code: 'not_supported' });
      expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    }
    expect(await read({ handle: sealKnowledgeHandle({ s: SOURCE, dv: 1, c: 'corpus', r: START }) }))
      .toMatchObject({ ok: false, refused: 'handle_version_unsupported' });
    expect(await read({ handle: 'garbage' })).toMatchObject({ ok: false, refused: 'handle_malformed' });
  });

  it('derives the neighbourhood URL from the get or search path only', () => {
    expect(knowledgeNeighbourhoodUrl('https://h.example/prefix/knowledge/get')).toBe('https://h.example/prefix/knowledge/notes/neighbourhood');
    expect(knowledgeNeighbourhoodUrl('https://h.example/knowledge/search?x=1')).toBe('https://h.example/knowledge/notes/neighbourhood');
    for (const bad of ['https://h.example/get', 'https://h.example/knowledge/get/extra', 'not a url']) expect(knowledgeNeighbourhoodUrl(bad)).toBeNull();
  });
});

describe('the source answer is validated before anything is sealed', () => {
  const payload = { v: 2, s: SOURCE, dv: 1, c: COMP, r: START, iat: 0, f: FILTER };
  const valid = (answer: Record<string, unknown>, depth = 2, after?: string) => validateNeighbourhoodAnswer(answer, payload, depth, after, CATEGORIES);
  it('accepts the page and refuses every malformed variant', () => {
    expect(valid(page())).not.toBeNull();
    const nodes = page().nodes as Array<Record<string, unknown>>;
    const cases: Array<Record<string, unknown>> = [
      { extra: 1 },
      { status: 'content' },
      { start: { ...note(NEAR), references: [] } },
      { start: { ...note(START, OTHER), references: [] } },
      { start: { ...note(START), references: [{ kind: 'attachment', id: REPORT, revision: 'a'.repeat(64) }] } },
      { start: { ...note(START), references: [{ kind: 'report', id: REPORT, revision: ENTRY }] } },
      { nodes: [{ ...nodes[0], contentKind: 'code' }] },
      { nodes: [{ ...nodes[0], category: 'topic:general' }] },
      { nodes: [{ ...nodes[0], depth: 3 }] },
      { nodes: [{ ...nodes[0], linked: false, backlinked: false }] },
      { nodes: [nodes[1], nodes[0]] },
      { nodes: [nodes[0], nodes[0]] },
      { nodes: [{ ...nodes[0], ref: START }] },
      { nodes: [{ ...nodes[0], ref: 'doc/raw' }] },
      { nodes: [{ ...nodes[0], count: 3 }] },
      { truncated: true },
      { after: `1:${NEAR}` },
      { nodes: Array.from({ length: 25 }, (_, i) => ({ ...nodes[0], ref: 'note/' + (i + 16).toString(16).padStart(32, '0') })) },
    ];
    for (const change of cases) expect(valid(page(change))).toBeNull();
    expect(valid(page(), 1)).toBeNull();                       // a depth-2 node for a depth-1 read
    expect(valid(page(), 2, `1:${NEAR}`)).toBeNull();          // the page must continue strictly after the cursor
  });
  it('honours the category narrowing of the handle', () => {
    const narrowed = { ...payload, f: normalizeKnowledgeFilter(['docs'], ['relaybrain:note-moc']) };
    expect(validateNeighbourhoodAnswer(page(), narrowed, 2, undefined, CATEGORIES)).toBeNull();
  });
});

describe('vault answers (knowledge views design v5 section 2.3, slice S2, amendment v6 item b)', () => {
  const VAULT_START = 'kf:knowledge/shared/start%20note.md';
  const VAULT_NEAR = 'kf:knowledge/shared/near.md';
  const VAULT_FAR = 'kf:knowledge/shared/zz-far.md'; // the page order is (depth, ref)
  const VAULT_CATEGORIES = ['kf:shared', 'kf:project'];
  const vaultNote = (ref: string, compartment = COMP, category = 'kf:shared') => ({
    ref, title: `vault ${ref.slice(-8)}`, contentKind: 'docs', category, compartment: { id: compartment, label: 'Knowledge Fabric: shared' },
  });
  const vaultPage = (changes: Record<string, unknown> = {}) => ({
    protocol_version: 2, status: 'neighbourhood',
    start: { ...vaultNote(VAULT_START), references: [] },
    nodes: [{ ...vaultNote(VAULT_NEAR), depth: 1, linked: true, backlinked: false }, { ...vaultNote(VAULT_FAR, OTHER, 'kf:project'), depth: 1, linked: false, backlinked: true }],
    truncated: false, retrieval: { status: 'complete', reasons: [] },
    ...changes,
  });
  beforeEach(() => {
    currentDescriptor = v2Block({ categories: VAULT_CATEGORIES, notes: { protocol_version: 1, neighbourhood: true, links: true, list: true } });
  });

  it('seals vault refs like native ones: no raw ref leaves, each handle opens to its own ref and compartment', async () => {
    sourceAnswers(vaultPage());
    const outcome = await read({ handle: handle(VAULT_START) });
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    const text = JSON.stringify(outcome);
    for (const ref of [VAULT_START, VAULT_NEAR, VAULT_FAR, 'knowledge/']) expect(text).not.toContain(ref);
    expect(sent().body).toMatchObject({ ref: VAULT_START, compartment_id: COMP, depth: 1 });
    expect(outcome.nodes.map((n) => [unsealKnowledgeHandle(n.handle).r, unsealKnowledgeHandle(n.handle).c])).toEqual([[VAULT_NEAR, COMP], [VAULT_FAR, OTHER]]);
  });

  it('treats a vault cursor as opaque: a partial page of fewer than 24 may be truncated, its cursor is sealed, bound and relayed unread', async () => {
    // RelayBrain's vault cursor names the last CONSIDERED candidate: a refused confirm read drops a node, so the
    // cursor need not name the last released one and the page need not be full.
    const cursor = `1:${'kf:knowledge/shared/zz-last-considered.md'}`;
    sourceAnswers(vaultPage({ truncated: true, after: cursor, retrieval: { status: 'partial', reasons: ['acl-stale'] } }));
    const first = await read({ handle: handle(VAULT_START) });
    if (!first.ok || !first.after) throw new Error('no cursor');
    expect(first.after).not.toContain('zz-last');
    expect(first.retrieval).toEqual({ status: 'partial', reasons: ['acl-stale'] });
    expect(unsealKnowledgeHandle(first.after, 'neighbourhood')).toMatchObject({ r: VAULT_START, a: cursor });
    (dialKnowledgeSource as jest.Mock).mockClear();
    sourceAnswers(vaultPage({ nodes: [] }));
    expect((await read({ handle: handle(VAULT_START), after: first.after })).ok).toBe(true);
    expect(sent().body.after).toBe(cursor);
    // Bound to its handle: the same cursor with another note continues nothing, and nothing is dialled.
    (dialKnowledgeSource as jest.Mock).mockClear();
    expect(await read({ handle: handle(VAULT_NEAR), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    // A links cursor is another domain: it never continues a neighbourhood.
    const linksCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: COMP, r: VAULT_START, f: FILTER, domain: 'links', a: 'o:23' });
    expect(await read({ handle: handle(VAULT_START), after: linksCursor })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('names the source\'s not_available_yet (the link index update) and conceals every other source refusal', async () => {
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
    expect(await read({ handle: handle(VAULT_START) })).toMatchObject({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
    // Anything else the source calls its refusal, or the same code with a field more, is the concealed one.
    for (const refusal of [{ protocol_version: 2, status: 'refused', code: 'refused' }, { protocol_version: 2, status: 'refused', code: 'not_available_yet', count: 3 },
      { protocol_version: 2, status: 'refused', code: 'no_such_note' }]) {
      sourceAnswers(refusal);
      expect(await read({ handle: handle(VAULT_START) })).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
    }
  });

  it('refuses a vault answer that mixes in a native ref, a truncated page without a cursor, a cursor with a space, or a page of 25', () => {
    const payload = { v: 2, s: SOURCE, dv: 1, c: COMP, r: VAULT_START, iat: 0, f: FILTER };
    const valid = (answer: Record<string, unknown>) => validateNeighbourhoodAnswer(answer, payload, 1, undefined, VAULT_CATEGORIES);
    expect(valid(vaultPage())).not.toBeNull();
    expect(valid(vaultPage({ truncated: true, after: 'opaque-cursor' }))).not.toBeNull();
    const nodes = vaultPage().nodes as Array<Record<string, unknown>>;
    for (const change of [
      { nodes: [{ ...nodes[0], ref: NEAR }] },
      { nodes: [{ ...nodes[0], ref: 'kf:<script>' }] },
      { truncated: true },
      { truncated: true, after: 'has space' },
      { truncated: true, after: 'x'.repeat(1025) },
      { after: 'opaque-cursor' },
      { nodes: Array.from({ length: 25 }, (_, i) => ({ ...nodes[0], ref: `kf:knowledge/shared/n${String(i).padStart(2, '0')}.md` })) },
    ]) expect(valid(vaultPage(change))).toBeNull();
    // A native start keeps every native rule: a vault ref beside it is refused.
    const nativePayload = { ...payload, r: START };
    expect(validateNeighbourhoodAnswer(page({ nodes: [{ ...note(START), ref: VAULT_NEAR, depth: 1, linked: true, backlinked: false }] }), nativePayload, 1, undefined, CATEGORIES)).toBeNull();
  });

  it('a native cursor still names its own last node and its depth, checked before any dial', async () => {
    currentDescriptor = v2Block({ notes: { protocol_version: 1, neighbourhood: true } });
    const forged = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: COMP, r: START, f: FILTER, domain: 'neighbourhood', a: 'opaque-cursor' });
    const deeper = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: COMP, r: START, f: FILTER, domain: 'neighbourhood', a: `2:${NEAR}` });
    (dialKnowledgeSource as jest.Mock).mockClear();
    expect(await read({ handle: handle(), after: forged })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await read({ handle: handle(), after: deeper, depth: '1' })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });
});

describe('the descriptor declares the read', () => {
  const descriptor = (notes: unknown) => ({ ...v2Block({ notes }) });
  it('accepts exactly {protocol_version: 1, neighbourhood: true} on a v2 block', () => {
    expect(validateDescriptor(descriptor({ protocol_version: 1, neighbourhood: true })).knowledgeSource?.notes)
      .toEqual({ protocol_version: 1, neighbourhood: true });
    for (const bad of [true, {}, { protocol_version: 2, neighbourhood: true }, { protocol_version: 1, neighbourhood: false }, { protocol_version: 1, neighbourhood: true, x: 1 }]) {
      expect(() => validateDescriptor(descriptor(bad))).toThrow();
    }
    expect(() => validateDescriptor({ options: [], knowledgeSource: { classes: [{ key: 'docs', content: 'docs' }], compartments: ['corpus'], notes: { protocol_version: 1, neighbourhood: true } } })).toThrow();
  });
  it('accepts the vault notes door flags (knowledge views design v5 section 2.3, V1): each optional, each exactly true, at least one', () => {
    expect(validateDescriptor(descriptor({ protocol_version: 1, list: true, links: true, neighbourhood: true })).knowledgeSource?.notes)
      .toEqual({ protocol_version: 1, neighbourhood: true, links: true, list: true });
    expect(validateDescriptor(descriptor({ protocol_version: 1, links: true })).knowledgeSource?.notes)
      .toEqual({ protocol_version: 1, links: true });
    // KV-5 round 2: the vault source declares links and list, and no neighbourhood.
    expect(validateDescriptor(descriptor({ protocol_version: 1, list: true, links: true })).knowledgeSource?.notes)
      .toEqual({ protocol_version: 1, links: true, list: true });
    expect(validateDescriptor({ ...v2Block() }).knowledgeSource?.notes).toBeUndefined();
    for (const bad of [{ protocol_version: 1 }, { protocol_version: 1, links: false }, { protocol_version: 1, list: 'yes' },
      { protocol_version: 1, links: true, stats: true }, { protocol_version: 2, links: true }, { protocol_version: 1, neighbourhood: true, list: 1 }]) {
      expect(() => validateDescriptor(descriptor(bad))).toThrow();
    }
  });
});

describe('planes (E537)', () => {
  it('REST: the route rides the knowledge-contents mount and its read rule', () => {
    expect(requiredScopeFor('GET', '/knowledge-contents/neighbourhood')).toBe('knowledge-contents:read');
    expect(readShippedSource('routes/knowledge.ts')).toContain("knowledgeContentsRouter.get('/neighbourhood'");
  });
  it('MCP: relayhall_knowledge_note_links is registered under the ratified name and composes one GET of the route', async () => {
    const tool = toolByName('relayhall_knowledge_note_links')!;
    expect([tool.plane, tool.scope, tool.readOnly]).toEqual(['work', 'knowledge-contents:read', true]);
    expect(MCP_TOOLS.map((candidate) => candidate.name)).toContain('relayhall_knowledge_note_links');
    const spy = jest.spyOn(rest, 'board').mockResolvedValue({ success: true });
    await tool.handler({ handle: 'h.k', depth: 2, after: 'c.k' }, {} as never);
    expect(spy).toHaveBeenCalledWith({}, { method: 'GET', path: '/knowledge-contents/neighbourhood', query: { handle: 'h.k', depth: '2', after: 'c.k' }, requiredScope: 'knowledge-contents:read' });
    spy.mockRestore();
  });
});

describe('planes (E537): MCP and REST over the same router', () => {
  let server: http.Server;
  let baseUrl = '';
  let caller: Record<string, unknown> = {};
  const fetchRoute = (path: string): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    }).on('error', reject);
  });
  beforeAll((done) => {
    const app = express();
    app.use((req, _res, next) => { Object.assign(req, caller); next(); });
    app.use('/knowledge-contents', knowledgeContentsRouter);
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
      done();
    });
  });
  afterAll((done) => { server.close(() => done()); });
  beforeEach(() => {
    caller = request() as unknown as Record<string, unknown>;
    // Sealing draws a random IV, the receipt a random id and the handle its mint second: fixed here, so the two
    // planes' answers to one question can be compared byte for byte.
    jest.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => Buffer.alloc(size, 7)) as never);
    jest.spyOn(crypto, 'randomUUID').mockReturnValue('99999999-9999-4999-8999-999999999999');
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 30));
    // The MCP board seam, pointed at the same router with the same caller: a 2xx is the body, anything else the tool error.
    jest.spyOn(rest, 'board').mockImplementation((async (ctx: { toolName: string }, call: { method: string; path: string; query: Record<string, string>; requiredScope?: string }) => {
      expect(call.method).toBe('GET');
      const answer = await fetchRoute(`${call.path}?${new URLSearchParams(call.query).toString()}`);
      if (answer.status >= 200 && answer.status < 300) return JSON.parse(answer.text);
      throw errorFromRest(ctx.toolName, answer.status, JSON.parse(answer.text), call.requiredScope);
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());
  const viaRest = (input: Record<string, string>) => fetchRoute(`/knowledge-contents/neighbourhood?${new URLSearchParams(input).toString()}`);
  async function viaMcp(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    try {
      return { text: await toolByName('relayhall_knowledge_note_links')!.handler(args, { authorization: 'Bearer rh_dev_fixture', toolName: 'relayhall_knowledge_note_links' } as never), isError: false };
    } catch (e) {
      return { text: (e as Error).message, isError: true };
    }
  }
  /** The body inside the untrusted-data fence of a tool answer. */
  const fenced = (text: string): string => {
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^--- untrusted data from /);
    expect(lines[lines.length - 1]).toBe('--- end untrusted data ---');
    return lines.slice(2, -2).join('\n');
  };

  it('the same page: MCP answers the REST body byte for byte inside the untrusted fence', async () => {
    const h = handle();
    sourceAnswers(page());
    const restAnswer = await viaRest({ handle: h, depth: '2' });
    sourceAnswers(page());
    const mcpAnswer = await viaMcp({ handle: h, depth: 2 });
    expect(restAnswer.status).toBe(200);
    expect(JSON.parse(restAnswer.text).ok).toBe(true);
    expect(mcpAnswer.isError).toBe(false);
    expect(fenced(mcpAnswer.text)).toBe(restAnswer.text);
    for (const ref of [START, NEAR, FAR]) expect(mcpAnswer.text).not.toContain(ref);
  });

  it('a source without the read installed is unavailable on both planes, by the same code', async () => {
    sourceAnswers({ error: 'unavailable' }, 503);
    const restAnswer = await viaRest({ handle: handle() });
    sourceAnswers({ error: 'unavailable' }, 503);
    const mcpAnswer = await viaMcp({ handle: handle() });
    expect([restAnswer.status, JSON.parse(restAnswer.text).code]).toEqual([403, 'source_unavailable']);
    expect(mcpAnswer.isError).toBe(true);
    expect(mcpAnswer.text).toContain('source_unavailable');
  });

  it('the same concealed refusal: a hidden note, an absent one and a caller outside the source, on both planes', async () => {
    const refusal = { protocol_version: 2, status: 'refused', code: 'refused' };
    const outcomes: Array<{ rest: { status: number; text: string }; mcp: { text: string; isError: boolean } }> = [];
    for (const h of [handle(), handle('note/' + '9'.repeat(32))]) {
      sourceAnswers(refusal);
      const restAnswer = await viaRest({ handle: h });
      sourceAnswers(refusal);
      outcomes.push({ rest: restAnswer, mcp: await viaMcp({ handle: h }) });
    }
    for (const outcome of outcomes) {
      expect(outcome.rest.status).toBe(403);
      expect(JSON.parse(outcome.rest.text)).toMatchObject({ success: false, code: 'refused' });
      // The tool error carries the route's own refusal code, not a failure of the tool itself.
      expect(outcome.mcp.isError).toBe(true);
      expect(outcome.mcp.text).toContain('refused');
      expect(outcome.mcp.text).not.toMatch(/Cannot read|undefined|TypeError/);
    }
    expect(outcomes[1].rest.text).toBe(outcomes[0].rest.text);
    expect(outcomes[1].mcp.text).toBe(outcomes[0].mcp.text);
    // A caller the arms refuse: refused on both planes, and nothing is dialled.
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    (dialKnowledgeSource as jest.Mock).mockClear();
    const restAnswer = await viaRest({ handle: handle() });
    const mcpAnswer = await viaMcp({ handle: handle() });
    expect([restAnswer.status, JSON.parse(restAnswer.text).code]).toEqual([403, 'refused']);
    expect(mcpAnswer.isError).toBe(true);
    expect(mcpAnswer.text).toContain('refused');
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('HTTP door (GET /knowledge-contents/neighbourhood?depth=2) relays source-filtered non-full graphs cleanly without 403/placeholders', async () => {
    const vaultStart = 'kf:knowledge/shared/centre.md';
    const vaultPlain = 'kf:knowledge/shared/plain.md';
    currentDescriptor = v2Block({ categories: ['kf:shared'], notes: { protocol_version: 1, neighbourhood: true, links: true, backlinks: true, list: true } });
    const h = handle(vaultStart);
    const filteredDepth2 = {
      protocol_version: 2,
      status: 'neighbourhood',
      start: { ref: vaultStart, title: 'Centre note', contentKind: 'docs', category: 'kf:shared', compartment: { id: COMP, label: 'Shared' }, references: [] },
      nodes: [{
        ref: vaultPlain,
        title: 'Plain neighbour',
        contentKind: 'docs',
        category: 'kf:shared',
        compartment: { id: COMP, label: 'Shared' },
        depth: 1,
        linked: true,
        backlinked: false,
      }],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    };
    sourceAnswers(filteredDepth2);
    const restAnswer = await viaRest({ handle: h, depth: '2' });
    expect(restAnswer.status).toBe(200);
    const parsed = JSON.parse(restAnswer.text);
    expect(parsed).toMatchObject({ ok: true, status: 'neighbourhood', truncated: false, retrieval: { status: 'complete', reasons: [] } });
    expect(parsed.nodes).toHaveLength(1);
    expect(parsed.nodes[0].title).toBe('Plain neighbour');
    expect(restAnswer.text).not.toContain('Topic hub');
    expect(restAnswer.text).not.toContain(vaultPlain);
  });
});
