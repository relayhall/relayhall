/**
 * Backlinks and graph design v1 sections 3.4 and 3.5 (slice G3): the core
 * relays of a note's BACKLINKS (GET /knowledge-contents/backlinks) and of the
 * EDGES among held notes (POST /knowledge-contents/edges), the descriptor flags
 * they follow, and their planes.
 *
 * `dialKnowledgeSource` is mocked here (knowledgeBacklinksRealProcess.test.ts
 * dials a RelayBrain double in its own process over a real socket). Measured:
 * - the order of the get: unseal, arms, pinned compartment mode, the CURRENT
 *   descriptor's own flag (`notes.backlinks`, `notes.edges`), then the dial;
 *   every refusal before the dial dials nothing, and a caller outside the
 *   source never learns whether it declares the read;
 * - concealment: a hidden start, an absent one, an unknown source and a source
 *   refusal are one `refused`; `not_available_yet` is named only for the exact
 *   three-key answer;
 * - no disclosure: every note leaves sealed; the backlinks cursor is sealed in
 *   domain 'backlinks', bound to the start handle and the caller; an edges
 *   answer names only handles the caller sent;
 * - bounds: at most 24 backlinks; at most 25 handles; a forged answer is
 *   refused before anything is released;
 * - the descriptor: `backlinks` and `edges` are accepted exactly as `true`; a
 *   descriptor that declares neither validates and behaves exactly as before;
 * - planes (E537): REST and MCP answer the same bytes; the CLI is
 *   cli/test_knowledge.py.
 */
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));
jest.mock('../services/KnowledgeDialClient', () => ({
  dialKnowledgeSource: jest.fn(),
}));

import crypto from 'crypto';
import express from 'express';
import http from 'http';
import { pool } from '../db/connection';
import { dialKnowledgeSource } from '../services/KnowledgeDialClient';
import { sealKnowledgeHandle, unsealKnowledgeHandle, resetKnowledgeHandleKeysetCache } from '../services/KnowledgeHandleSealer';
import {
  executeKnowledgeBacklinks, validateBacklinksAnswer, knowledgeBacklinksBinding, KNOWLEDGE_BACKLINKS_PAGE,
} from '../services/KnowledgeBacklinksExecutor';
import { executeKnowledgeEdges, validateEdgesAnswer, KNOWLEDGE_EDGES_MAX_HANDLES } from '../services/KnowledgeEdgesExecutor';
import { executeKnowledgeLinks } from '../services/KnowledgeLinksExecutor';
import { executeKnowledgeNeighbourhood } from '../services/KnowledgeNeighbourhoodExecutor';
import { KNOWLEDGE_NOTES_READS, knowledgeNotesUrl } from '../services/KnowledgeNotesRelay';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import { validateDescriptor, DESCRIPTOR_NOTES_FLAGS } from '../utils/serviceDescriptor';
import { requiredScopeFor } from '../utils/scopeMap';
import { toolByName } from '../mcp/registry';
import { errorFromRest } from '../mcp/shape';
import * as rest from '../mcp/rest';
import { knowledgeContentsRouter } from '../routes/knowledge';
import { readShippedSource } from './support/moduleMutation';

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_SOURCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_ACCOUNT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SHARED = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const START = 'kf:knowledge/shared/start.md';
const ROADMAP = 'kf:knowledge/shared/roadmap.md';
const PLAN = 'kf:knowledge/projects/x/plan.md';
const CATEGORIES = ['kf:project', 'kf:shared', 'kf:source'];
const FILTER = normalizeKnowledgeFilter(['docs']);
const GRAPH_NOTES = { protocol_version: 1, neighbourhood: true, links: true, list: true, backlinks: true, edges: true };

const KEY = crypto.randomBytes(32).toString('base64');
const ASSERTION_KEY = (crypto.generateKeyPairSync('ed25519').privateKey
  .export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

let currentDescriptor: Record<string, unknown>;
let sourceRow: Record<string, unknown>;
let principal = ACCOUNT;

const v2Block = (extra: Record<string, unknown> = {}) => ({
  options: [], knowledgeSource: { classes: [{ key: 'documents', content: 'mixed' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: CATEGORIES, ...extra },
});

beforeEach(async () => {
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: KEY });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
  delete process.env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS;
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: ASSERTION_KEY });
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'brain/core': { bearer: 'core-to-brain-fixture-token' } });
  resetKnowledgeHandleKeysetCache();
  principal = ACCOUNT;
  currentDescriptor = v2Block({ notes: GRAPH_NOTES });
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
});

const request = () => ({
  principal: { id: principal, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
  userId: 'holder', credentialId: 'cred-1', scopes: ['knowledge-contents:read'],
  authorizationActor: { principalId: principal, handle: 'holder', role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
}) as never;

const handle = (ref = START, c = SHARED, extra: Record<string, unknown> = {}) => sealKnowledgeHandle({ s: SOURCE, dv: 1, c, r: ref, f: FILTER, ...extra });
const backlinks = (input: Record<string, unknown>) => executeKnowledgeBacklinks(request(), input as never, { issuer: 'https://board.example/api' });
const edges = (handles: unknown) => executeKnowledgeEdges(request(), { handles }, { issuer: 'https://board.example/api' });
const note = (ref: string, compartment = SHARED, category = 'kf:shared') => ({
  ref, title: `title of ${ref.slice(ref.lastIndexOf('/') + 1)}`, contentKind: 'docs', category, compartment: { id: compartment, label: 'Knowledge Fabric: shared' },
});
const backlinksPage = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'backlinks',
  start: note(START),
  backlinks: [note(ROADMAP), note(PLAN, PROJECT, 'kf:project')],
  truncated: false, retrieval: { status: 'complete', reasons: [] },
  ...changes,
});
function sourceAnswers(body: unknown, status = 200): void {
  (dialKnowledgeSource as jest.Mock).mockResolvedValue({ ok: true, status, headers: {}, body: JSON.stringify(body), peerAddress: '93.184.216.34' });
}
const sent = (i = 0) => {
  const call = (dialKnowledgeSource as jest.Mock).mock.calls[i][0] as { url: string; body: string };
  return { url: call.url, body: JSON.parse(call.body) as Record<string, unknown> };
};
const NOT_YET = { protocol_version: 2, status: 'refused', code: 'not_available_yet' };

describe('the backlinks relay', () => {
  it('dials the source\'s backlinks read with the handle\'s note and filter, and releases every note as a sealed handle', async () => {
    sourceAnswers(backlinksPage());
    const outcome = await backlinks({ handle: handle() });
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    expect(sent().url).toBe('https://brain.example.com/knowledge/notes/backlinks');
    expect(Object.keys(sent().body).sort()).toEqual(['assertion', 'compartment_id', 'filter', 'protocol_version', 'ref']);
    expect(sent().body).toMatchObject({ protocol_version: 2, ref: START, compartment_id: SHARED, filter: FILTER });
    for (const ref of [START, ROADMAP, PLAN]) expect(JSON.stringify(outcome)).not.toContain(ref);
    expect(outcome.backlinks.map((b) => [unsealKnowledgeHandle(b.handle).r, unsealKnowledgeHandle(b.handle).c, b.title]))
      .toEqual([[ROADMAP, SHARED, 'title of roadmap.md'], [PLAN, PROJECT, 'title of plan.md']]);
    expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'backlinks', 'ok', 'protocol_version', 'retrieval', 'sourceId', 'start', 'status', 'truncated']);
    // Slice N1: the note's id sits beside its handle.
    expect(Object.keys(outcome.backlinks[0])).toEqual(['handle', 'noteId', 'title', 'contentKind', 'category', 'compartment']);
  });

  it('seals the cursor in its own domain, binds it to the start handle and the caller, and sends the raw cursor only to the source', async () => {
    sourceAnswers(backlinksPage({ truncated: true, after: 'knowledge/shared/zz top.md' }));
    const first = await backlinks({ handle: handle() });
    if (!first.ok || !first.after) throw new Error('no cursor');
    expect(first.after).not.toContain('zz top');
    expect(unsealKnowledgeHandle(first.after, 'backlinks')).toMatchObject({
      s: SOURCE, c: SHARED, r: START, a: 'knowledge/shared/zz top.md', domain: 'backlinks', b: knowledgeBacklinksBinding(ACCOUNT),
    });
    (dialKnowledgeSource as jest.Mock).mockClear();
    sourceAnswers(backlinksPage());
    expect((await backlinks({ handle: handle(), after: first.after })).ok).toBe(true);
    expect(sent().body.after).toBe('knowledge/shared/zz top.md');
    (dialKnowledgeSource as jest.Mock).mockClear();
    // Another note, another filter, a handle, a links cursor, another caller: nothing continues, nothing is dialled.
    expect(await backlinks({ handle: handle(ROADMAP), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await backlinks({ handle: handle(START, SHARED, { f: normalizeKnowledgeFilter(['docs'], ['kf:shared']) }), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await backlinks({ handle: handle(), after: handle() })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    const linksCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'links', a: 'o:3' });
    expect(await backlinks({ handle: handle(), after: linksCursor })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    principal = OTHER_ACCOUNT;
    expect(await backlinks({ handle: handle(), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // A backlinks cursor is no links cursor either.
    principal = ACCOUNT;
    expect(await executeKnowledgeLinks(request(), { handle: handle(), after: first.after }, { issuer: 'https://board.example/api' })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
  });

  it('a hidden start note, an absent one and a refusing source are one concealed refusal; a caller outside the source is never dialled', async () => {
    const refusal = { protocol_version: 2, status: 'refused', code: 'refused' };
    sourceAnswers(refusal);
    const hidden = await backlinks({ handle: handle(PLAN, PROJECT) });
    sourceAnswers(refusal);
    const absent = await backlinks({ handle: handle('kf:knowledge/shared/never-written.md') });
    sourceAnswers({ error: 'refused' }, 403);
    const forbidden = await backlinks({ handle: handle() });
    // Any other source refusal code is concealed the same way.
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'hidden_backlinks' });
    const named = await backlinks({ handle: handle() });
    for (const outcome of [hidden, absent, forbidden, named]) expect(outcome).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    (dialKnowledgeSource as jest.Mock).mockClear();
    // The access check runs before the flag: an outsider gets `refused` even from a source that declares no backlinks.
    for (const notes of [GRAPH_NOTES, { protocol_version: 1, links: true }]) {
      currentDescriptor = v2Block({ notes });
      expect(await backlinks({ handle: handle() })).toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
    }
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // An unknown source is the same refusal.
    expect(await backlinks({ handle: sealKnowledgeHandle({ s: OTHER_SOURCE, dv: 1, c: SHARED, r: START, f: FILTER }) }))
      .toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
  });

  it('not_available_yet is named only for the exact three-key answer, and is the same for a hidden and an absent start', async () => {
    for (const h of [handle(), handle(PLAN, PROJECT), handle('kf:knowledge/shared/never-written.md')]) {
      sourceAnswers(NOT_YET);
      const outcome = await backlinks({ handle: h });
      expect(outcome).toMatchObject({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
      expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'code', 'ok', 'refused']);
    }
    sourceAnswers({ ...NOT_YET, backlinks: [] });
    expect(await backlinks({ handle: handle() })).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
  });

  it('a forged page of 25 backlinks (26 refs) is refused before release', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => note(`kf:knowledge/shared/n${String(i).padStart(2, '0')}.md`));
    expect(KNOWLEDGE_BACKLINKS_PAGE).toBe(24);
    sourceAnswers(backlinksPage({ backlinks: many(25) }));
    const forged = await backlinks({ handle: handle() });
    expect(forged).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(forged)).not.toMatch(/kf:|n24|title of/);
    sourceAnswers(backlinksPage({ backlinks: many(24) }));
    expect((await backlinks({ handle: handle() })).ok).toBe(true);
  });
});

describe('the backlinks answer is validated before anything is sealed', () => {
  const payload = { v: 2, s: SOURCE, dv: 1, c: SHARED, r: START, iat: 0, f: FILTER };
  const valid = (answer: Record<string, unknown>) => validateBacklinksAnswer(answer, payload, CATEGORIES);
  it('accepts the page and refuses every malformed variant', () => {
    expect(valid(backlinksPage())).not.toBeNull();
    expect(valid(backlinksPage({ truncated: true, after: 'knowledge/shared/a b.md', retrieval: { status: 'partial', reasons: ['ingest-stale'] } }))).not.toBeNull();
    const entries = backlinksPage().backlinks as Array<Record<string, unknown>>;
    for (const change of [
      { extra: 1 },
      { status: 'links' },
      { total: 3 },
      { start: note(ROADMAP) },
      { start: note(START, PROJECT) },
      { start: { ...note(START), raw: 'start' } },
      { backlinks: [{ ...entries[0], raw: 'roadmap' }] },
      { backlinks: [{ ...entries[0], snippet: 'body text' }] },
      { backlinks: [{ ...entries[0], count: 2 }] },
      { backlinks: [{ ...entries[0], contentKind: 'code' }] },
      { backlinks: [{ ...entries[0], category: 'topic:general' }] },
      { backlinks: [{ ...entries[0], ref: START }] },
      { backlinks: [entries[0], entries[0]] },
      { backlinks: [{ ...entries[0], ref: 'note/' + '1'.repeat(32) }] },
      { backlinks: [{ ...entries[0], compartment: { id: 'shared' } }] },
      { backlinks: 'none' },
      { truncated: true },
      { truncated: true, after: 'tab\there' },
      { truncated: true, after: 'é' },
      { truncated: true, after: 'x'.repeat(2049) },
      { after: 'knowledge/shared/a.md' },
      { retrieval: { status: 'mostly' } },
    ]) expect(valid(backlinksPage(change))).toBeNull();
  });
  it('honours the category narrowing of the handle (E869: a seed without the archive admits no archive note)', () => {
    const narrowed = { ...payload, f: normalizeKnowledgeFilter(['docs'], ['kf:shared']) };
    expect(validateBacklinksAnswer(backlinksPage(), narrowed, CATEGORIES)).toBeNull();
    expect(validateBacklinksAnswer(backlinksPage({ backlinks: [backlinksPage().backlinks[0]] }), narrowed, CATEGORIES)).not.toBeNull();
  });
});

describe('the edges relay', () => {
  const edgesAnswer = (list: Array<{ from: string; to: string }>, changes: Record<string, unknown> = {}) => ({
    protocol_version: 2, status: 'edges', edges: list, retrieval: { status: 'complete', reasons: [] }, ...changes,
  });

  it('sends the refs of the held handles with their filter, and answers each edge as two of the handles sent', async () => {
    const held = [handle(), handle(ROADMAP), handle(PLAN, PROJECT)];
    sourceAnswers(edgesAnswer([{ from: START, to: ROADMAP }, { from: PLAN, to: START }]));
    const outcome = await edges(held);
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    expect(sent().url).toBe('https://brain.example.com/knowledge/notes/edges');
    expect(Object.keys(sent().body).sort()).toEqual(['assertion', 'filter', 'protocol_version', 'refs']);
    expect(sent().body).toMatchObject({ refs: [START, ROADMAP, PLAN], filter: FILTER });
    expect(outcome.edges).toEqual([{ from: held[0], to: held[1] }, { from: held[2], to: held[0] }]);
    expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'edges', 'ok', 'protocol_version', 'retrieval', 'sourceId', 'status']);
    for (const ref of [START, ROADMAP, PLAN]) expect(JSON.stringify(outcome)).not.toContain(ref);
  });

  it('two handles of one note are one ref; the edge names the first handle sent', async () => {
    const one = handle();
    const again = handle();
    sourceAnswers(edgesAnswer([{ from: ROADMAP, to: START }]));
    const outcome = await edges([one, handle(ROADMAP), again]);
    if (!outcome.ok) throw new Error('refused');
    expect(sent().body.refs).toEqual([START, ROADMAP]);
    expect(outcome.edges).toEqual([{ from: expect.any(String), to: one }]);
  });

  it('refuses the caller\'s own input before anything is dialled: count, malformed, two sources, versions, filters or families', async () => {
    for (const [input, refused] of [
      [[], 'invalid_handles'],
      ['not a list', 'invalid_handles'],
      [Array.from({ length: KNOWLEDGE_EDGES_MAX_HANDLES + 1 }, (_, i) => handle(`kf:knowledge/shared/n${i}.md`)), 'invalid_handles'],
      [[handle(), 'garbage'], 'handle_malformed'],
      [[handle(), sealKnowledgeHandle({ s: SOURCE, dv: 1, c: 'corpus', r: START })], 'handle_version_unsupported'],
      [[handle(), sealKnowledgeHandle({ s: OTHER_SOURCE, dv: 1, c: SHARED, r: ROADMAP, f: FILTER })], 'invalid_handles'],
      [[handle(), sealKnowledgeHandle({ s: SOURCE, dv: 2, c: SHARED, r: ROADMAP, f: FILTER })], 'invalid_handles'],
      [[handle(), handle(ROADMAP, SHARED, { f: normalizeKnowledgeFilter(['docs'], ['kf:shared']) })], 'invalid_handles'],
      [[handle(), handle('note/' + 'a'.repeat(32))], 'invalid_handles'],
    ] as Array<[unknown, string]>) {
      expect(await edges(input)).toMatchObject({ ok: false, refused });
    }
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // 25 handles is the bound, and is dialled.
    expect(KNOWLEDGE_EDGES_MAX_HANDLES).toBe(25);
    sourceAnswers(NOT_YET);
    expect(await edges(Array.from({ length: 25 }, (_, i) => handle(`kf:knowledge/shared/n${i}.md`)))).toMatchObject({ ok: false, refused: 'not_available_yet' });
    expect(dialKnowledgeSource as jest.Mock).toHaveBeenCalledTimes(1);
    expect((sent().body.refs as string[])).toHaveLength(25);
  });

  it('an outsider and an unknown source are one concealed refusal and are never dialled; not_available_yet is named', async () => {
    sourceAnswers(NOT_YET);
    expect(await edges([handle(), handle(ROADMAP)])).toMatchObject({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
    sourceAnswers({ error: 'refused' }, 403);
    expect(await edges([handle(), handle(ROADMAP)])).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
    (dialKnowledgeSource as jest.Mock).mockClear();
    expect(await edges([sealKnowledgeHandle({ s: OTHER_SOURCE, dv: 1, c: SHARED, r: START, f: FILTER })]))
      .toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    currentDescriptor = v2Block({ notes: { protocol_version: 1, links: true } });
    expect(await edges([handle()])).toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('an edge to a note the core did not send, a self edge, a repeat or an extra field is refused before release', async () => {
    const sentRefs = [START, ROADMAP];
    const valid = (answer: Record<string, unknown>) => validateEdgesAnswer(answer, sentRefs);
    expect(valid(edgesAnswer([{ from: START, to: ROADMAP }, { from: ROADMAP, to: START }]))).not.toBeNull();
    expect(valid(edgesAnswer([], { retrieval: { status: 'partial', reasons: ['ingest-stale'] } }))).not.toBeNull();
    for (const answer of [
      edgesAnswer([{ from: START, to: PLAN }]),
      edgesAnswer([{ from: START, to: START }]),
      edgesAnswer([{ from: START, to: ROADMAP }, { from: START, to: ROADMAP }]),
      edgesAnswer([{ from: START, to: ROADMAP, raw: 'roadmap' } as never]),
      edgesAnswer([{ from: START, to: ROADMAP }], { nodes: [] }),
      edgesAnswer([{ from: START, to: ROADMAP }], { status: 'links' }),
      { protocol_version: 2, status: 'edges', edges: [] },
    ]) expect(valid(answer as Record<string, unknown>)).toBeNull();
    sourceAnswers(edgesAnswer([{ from: START, to: PLAN }]));
    const forged = await edges([handle(), handle(ROADMAP)]);
    expect(forged).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(forged)).not.toContain('kf:');
  });
});

describe('each read follows its own descriptor flag', () => {
  const readers = {
    backlinks: () => backlinks({ handle: handle() }),
    edges: () => edges([handle(), handle(ROADMAP)]),
    links: () => executeKnowledgeLinks(request(), { handle: handle() }, { issuer: 'https://board.example/api' }),
    neighbourhood: () => executeKnowledgeNeighbourhood(request(), { handle: handle() } as never, { issuer: 'https://board.example/api' }),
  };
  it.each([
    ['none', undefined, []],
    ['links and list (the vault source today)', { protocol_version: 1, links: true, list: true }, ['links']],
    ['backlinks only', { protocol_version: 1, backlinks: true }, ['backlinks']],
    ['edges only', { protocol_version: 1, edges: true }, ['edges']],
    ['everything (the vault source after G2)', GRAPH_NOTES, ['backlinks', 'edges', 'links', 'neighbourhood']],
    ['neighbourhood only (the native store)', { protocol_version: 1, neighbourhood: true }, ['neighbourhood']],
  ])('%s', async (_label, notes, dials) => {
    currentDescriptor = notes ? v2Block({ notes }) : v2Block();
    for (const [read, run] of Object.entries(readers)) {
      (dialKnowledgeSource as jest.Mock).mockClear();
      sourceAnswers(NOT_YET);
      const outcome = await run();
      if ((dials as string[]).includes(read)) {
        expect((dialKnowledgeSource as jest.Mock).mock.calls.map(([call]) => (call as { url: string }).url)).toEqual([`https://brain.example.com/knowledge/notes/${read}`]);
        expect(outcome).toMatchObject({ ok: false, refused: 'not_available_yet' });
      } else {
        expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({ ok: false, refused: 'not_supported', code: 'not_supported' });
      }
    }
  });
  it('the read names and their source paths live in one place', () => {
    expect(KNOWLEDGE_NOTES_READS).toEqual(['neighbourhood', 'links', 'list', 'backlinks', 'edges']);
    expect(DESCRIPTOR_NOTES_FLAGS).toEqual(KNOWLEDGE_NOTES_READS);
    expect(knowledgeNotesUrl('https://h.example/prefix/knowledge/get', 'backlinks')).toBe('https://h.example/prefix/knowledge/notes/backlinks');
    expect(knowledgeNotesUrl('https://h.example/knowledge/search', 'edges')).toBe('https://h.example/knowledge/notes/edges');
  });
});

describe('the descriptor declares the reads', () => {
  const descriptor = (notes: unknown) => ({ ...v2Block({ notes }) });
  it('accepts backlinks and edges, each exactly true when present, in the normalised order', () => {
    expect(validateDescriptor(descriptor({ protocol_version: 1, edges: true, backlinks: true, list: true, links: true, neighbourhood: true })).knowledgeSource?.notes)
      .toEqual({ protocol_version: 1, neighbourhood: true, links: true, list: true, backlinks: true, edges: true });
    expect(Object.keys(validateDescriptor(descriptor({ protocol_version: 1, edges: true, backlinks: true, links: true })).knowledgeSource?.notes ?? {}))
      .toEqual(['protocol_version', 'links', 'backlinks', 'edges']);
    expect(validateDescriptor(descriptor({ protocol_version: 1, backlinks: true })).knowledgeSource?.notes).toEqual({ protocol_version: 1, backlinks: true });
    expect(validateDescriptor(descriptor({ protocol_version: 1, edges: true })).knowledgeSource?.notes).toEqual({ protocol_version: 1, edges: true });
    for (const bad of [{ protocol_version: 1, backlinks: false }, { protocol_version: 1, edges: 'yes' }, { protocol_version: 1, links: true, backlinks: 1 },
      { protocol_version: 1, links: true, clusters: true }, { protocol_version: 1, links: true, stats: true }, { protocol_version: 2, backlinks: true }]) {
      expect(() => validateDescriptor(descriptor(bad))).toThrow();
    }
  });
  it('a descriptor that declares nothing new validates exactly as before (pin)', () => {
    for (const notes of [
      { protocol_version: 1, neighbourhood: true },
      { protocol_version: 1, links: true, list: true },
      { protocol_version: 1, list: true, links: true, neighbourhood: true },
    ]) {
      const out = validateDescriptor(descriptor(notes)).knowledgeSource?.notes as unknown as Record<string, unknown>;
      expect(out).toEqual(notes);
      expect(out).not.toHaveProperty('backlinks');
      expect(out).not.toHaveProperty('edges');
    }
    expect(validateDescriptor({ ...v2Block() }).knowledgeSource?.notes).toBeUndefined();
  });
});

describe('planes (E537)', () => {
  it('REST: both routes ride the knowledge-contents mount and its read rule; POST only for edges', () => {
    expect(requiredScopeFor('GET', '/knowledge-contents/backlinks')).toBe('knowledge-contents:read');
    expect(requiredScopeFor('POST', '/knowledge-contents/edges')).toBe('knowledge-contents:read');
    expect(requiredScopeFor('POST', '/knowledge-contents/backlinks')).not.toBe('knowledge-contents:read');
    expect(requiredScopeFor('POST', '/knowledge-contents/edges/x')).not.toBe('knowledge-contents:read');
    const routes = readShippedSource('routes/knowledge.ts');
    expect(routes).toContain("knowledgeContentsRouter.get('/backlinks'");
    expect(routes).toContain("knowledgeContentsRouter.post('/edges'");
  });
  it('MCP: view "backlinks" composes one GET of the backlinks route, depth is refused with it; the edges tool composes one POST', async () => {
    const spy = jest.spyOn(rest, 'board').mockResolvedValue({ success: true });
    await toolByName('relayhall_knowledge_note_links')!.handler({ handle: 'h.k', view: 'backlinks', after: 'c.k' }, {} as never);
    expect(spy).toHaveBeenLastCalledWith({}, { method: 'GET', path: '/knowledge-contents/backlinks', query: { handle: 'h.k', after: 'c.k' }, requiredScope: 'knowledge-contents:read' });
    await toolByName('relayhall_knowledge_note_edges')!.handler({ handles: ['a.k', 'b.k'] }, {} as never);
    expect(spy).toHaveBeenLastCalledWith({}, { method: 'POST', path: '/knowledge-contents/edges', body: { handles: ['a.k', 'b.k'] }, requiredScope: 'knowledge-contents:read' });
    spy.mockClear();
    await expect(toolByName('relayhall_knowledge_note_links')!.handler({ handle: 'h.k', view: 'backlinks', depth: 1 }, {} as never)).rejects.toThrow(/depth applies only/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('planes (E537): MCP and REST over the same router', () => {
  let server: http.Server;
  let baseUrl = '';
  let caller: Record<string, unknown> = {};
  const fetchRoute = (method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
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
    jest.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => Buffer.alloc(size, 7)) as never);
    jest.spyOn(crypto, 'randomUUID').mockReturnValue('99999999-9999-4999-8999-999999999999');
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 13));
    jest.spyOn(rest, 'board').mockImplementation((async (ctx: { toolName: string }, call: { method: 'GET' | 'POST'; path: string; query?: Record<string, string>; body?: unknown; requiredScope?: string }) => {
      const answer = call.method === 'GET'
        ? await fetchRoute('GET', `${call.path}?${new URLSearchParams(call.query).toString()}`)
        : await fetchRoute('POST', call.path, call.body);
      if (answer.status >= 200 && answer.status < 300) return JSON.parse(answer.text);
      throw errorFromRest(ctx.toolName, answer.status, JSON.parse(answer.text), call.requiredScope);
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());
  async function viaMcp(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    try {
      return { text: await toolByName(tool)!.handler(args, { authorization: 'Bearer rh_dev_fixture', toolName: tool } as never), isError: false };
    } catch (e) {
      return { text: (e as Error).message, isError: true };
    }
  }
  const fenced = (text: string): string => {
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^--- untrusted data from /);
    expect(lines[lines.length - 1]).toBe('--- end untrusted data ---');
    return lines.slice(2, -2).join('\n');
  };

  it('backlinks: MCP view backlinks answers the REST body byte for byte inside the untrusted fence', async () => {
    const h = handle();
    sourceAnswers(backlinksPage({ truncated: true, after: 'knowledge/shared/roadmap.md' }));
    const restAnswer = await fetchRoute('GET', `/knowledge-contents/backlinks?${new URLSearchParams({ handle: h }).toString()}`);
    sourceAnswers(backlinksPage({ truncated: true, after: 'knowledge/shared/roadmap.md' }));
    const mcpAnswer = await viaMcp('relayhall_knowledge_note_links', { handle: h, view: 'backlinks' });
    expect(restAnswer.status).toBe(200);
    expect(mcpAnswer.isError).toBe(false);
    expect(fenced(mcpAnswer.text)).toBe(restAnswer.text);
    for (const ref of [START, ROADMAP, PLAN, 'knowledge/shared']) expect(mcpAnswer.text).not.toContain(ref);
  });

  it('edges: MCP answers the REST body byte for byte; a body with another field is refused on REST', async () => {
    const held = [handle(), handle(ROADMAP)];
    const answer = { protocol_version: 2, status: 'edges', edges: [{ from: START, to: ROADMAP }], retrieval: { status: 'complete', reasons: [] } };
    sourceAnswers(answer);
    const restAnswer = await fetchRoute('POST', '/knowledge-contents/edges', { handles: held });
    sourceAnswers(answer);
    const mcpAnswer = await viaMcp('relayhall_knowledge_note_edges', { handles: held });
    expect(restAnswer.status).toBe(200);
    expect(fenced(mcpAnswer.text)).toBe(restAnswer.text);
    (dialKnowledgeSource as jest.Mock).mockClear();
    const extra = await fetchRoute('POST', '/knowledge-contents/edges', { handles: held, refs: [START] });
    expect([extra.status, JSON.parse(extra.text).code]).toEqual([403, 'invalid_handles']);
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('the same concealed refusal on both planes for a hidden note and an absent one', async () => {
    const refusal = { protocol_version: 2, status: 'refused', code: 'refused' };
    const outcomes: Array<{ rest: { status: number; text: string }; mcp: { text: string; isError: boolean } }> = [];
    for (const h of [handle(PLAN, PROJECT), handle('kf:knowledge/shared/never-written.md')]) {
      sourceAnswers(refusal);
      const restAnswer = await fetchRoute('GET', `/knowledge-contents/backlinks?${new URLSearchParams({ handle: h }).toString()}`);
      sourceAnswers(refusal);
      outcomes.push({ rest: restAnswer, mcp: await viaMcp('relayhall_knowledge_note_links', { handle: h, view: 'backlinks' }) });
    }
    for (const outcome of outcomes) {
      expect(outcome.rest.status).toBe(403);
      expect(JSON.parse(outcome.rest.text)).toMatchObject({ success: false, code: 'refused' });
      expect(outcome.mcp.isError).toBe(true);
    }
    expect(outcomes[1].rest.text).toBe(outcomes[0].rest.text);
    expect(outcomes[1].mcp.text).toBe(outcomes[0].mcp.text);
  });
});
