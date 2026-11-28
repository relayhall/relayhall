/**
 * Knowledge views design v5 sections 2.3 and 5 (slice S2, link browsing), as
 * amended by v6 items a, b, d and f: the core relay of a note's OUTGOING LINKS,
 * GET /knowledge-contents/links, and its planes.
 *
 * `dialKnowledgeSource` is mocked here (knowledgeLinksRealProcess.test.ts dials
 * a RelayBrain double in its own process over a real socket). What is measured
 * here is what the core sends, what it releases and what it refuses:
 * - the order of the get: unseal, arms, pinned compartment mode, the CURRENT
 *   descriptor's `notes.links` flag, then the dial; every refusal before the
 *   dial dials nothing;
 * - NO DISCLOSURE at the core: every note leaves as a sealed handle (no raw ref
 *   anywhere in the answer), `raw` and the titles are the source's, relayed
 *   unchanged and never re-resolved, the cursor is sealed (domain 'links'),
 *   opaque and bound to its start handle; a hidden start note, an absent one
 *   and a refusing source are one `refused`;
 * - the bound: at most 24 links, so with the start note at most 25 refs; a
 *   forged answer of 25 links (26 refs) is refused before anything is sealed;
 * - planes (E537): the route rides the /knowledge-contents mount and its
 *   knowledge-contents:read rule; the CLI sends the same GET
 *   (cli/test_knowledge.py); MCP relayhall_knowledge_note_links with view
 *   "outgoing" composes the same GET, and its answer inside the untrusted fence
 *   is REST's body, byte for byte.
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
import {
  sealKnowledgeHandle, unsealKnowledgeHandle, resetKnowledgeHandleKeysetCache,
} from '../services/KnowledgeHandleSealer';
import { executeKnowledgeLinks, validateLinksAnswer, KNOWLEDGE_LINKS_PAGE } from '../services/KnowledgeLinksExecutor';
import { knowledgeNotesUrl } from '../services/KnowledgeNotesRelay';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import { requiredScopeFor } from '../utils/scopeMap';
import { toolByName } from '../mcp/registry';
import { errorFromRest } from '../mcp/shape';
import * as rest from '../mcp/rest';
import { knowledgeContentsRouter } from '../routes/knowledge';
import { readShippedSource } from './support/moduleMutation';

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SHARED = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const START = 'kf:knowledge/shared/start.md';
const ROADMAP = 'kf:knowledge/shared/roadmap.md';
const PLAN = 'kf:knowledge/projects/x/plan.md';
const CATEGORIES = ['kf:project', 'kf:shared', 'kf:source'];
const FILTER = normalizeKnowledgeFilter(['docs']);

const KEY = crypto.randomBytes(32).toString('base64');
const ASSERTION_KEY = (crypto.generateKeyPairSync('ed25519').privateKey
  .export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

let currentDescriptor: Record<string, unknown>;
let sourceRow: Record<string, unknown>;

const v2Block = (extra: Record<string, unknown> = {}) => ({
  options: [], knowledgeSource: { classes: [{ key: 'documents', content: 'mixed' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: CATEGORIES, ...extra },
});
const VAULT_NOTES = { protocol_version: 1, neighbourhood: true, links: true, list: true };

beforeEach(async () => {
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: KEY });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
  delete process.env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS;
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: ASSERTION_KEY });
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'brain/core': { bearer: 'core-to-brain-fixture-token' } });
  resetKnowledgeHandleKeysetCache();
  currentDescriptor = v2Block({ notes: VAULT_NOTES });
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
  principal: { id: ACCOUNT, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
  userId: 'holder', credentialId: 'cred-1', scopes: ['knowledge-contents:read'],
  authorizationActor: { principalId: ACCOUNT, handle: 'holder', role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
}) as never;

const handle = (ref = START, c = SHARED) => sealKnowledgeHandle({ s: SOURCE, dv: 1, c, r: ref, f: FILTER });
const read = (input: Record<string, unknown>) => executeKnowledgeLinks(request(), input as never, { issuer: 'https://board.example/api' });
const read_ = read;
const note = (ref: string, compartment = SHARED, category = 'kf:shared') => ({
  ref, title: `title of ${ref.slice(ref.lastIndexOf('/') + 1)}`, contentKind: 'docs', category, compartment: { id: compartment, label: 'Knowledge Fabric: shared' },
});
const linksPage = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'links',
  start: note(START),
  links: [{ ...note(ROADMAP), raw: 'roadmap|the plan' }, { ...note(PLAN, PROJECT, 'kf:project'), raw: 'projects/x/plan' }],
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
      const { iat: _iat, ...restOfToken } = unsealKnowledgeHandle(value, key === 'after' ? 'links' : undefined);
      return restOfToken;
    }
    return value;
  }));
}

describe('the outgoing links relay', () => {
  it('dials the source\'s links read with the handle\'s note and filter, and releases every note as a sealed handle', async () => {
    sourceAnswers(linksPage());
    const outcome = await read({ handle: handle() });
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    expect(sent().url).toBe('https://brain.example.com/knowledge/notes/links');
    const body = sent().body;
    expect(Object.keys(body).sort()).toEqual(['assertion', 'compartment_id', 'filter', 'protocol_version', 'ref']);
    expect(body).toMatchObject({ protocol_version: 2, ref: START, compartment_id: SHARED, filter: FILTER });
    const text = JSON.stringify(outcome);
    for (const ref of [START, ROADMAP, PLAN]) expect(text).not.toContain(ref);
    expect(unsealKnowledgeHandle(outcome.start.handle)).toMatchObject({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER });
    expect(outcome.links.map((l) => [unsealKnowledgeHandle(l.handle).r, unsealKnowledgeHandle(l.handle).c, l.raw, l.title, l.category]))
      .toEqual([[ROADMAP, SHARED, 'roadmap|the plan', 'title of roadmap.md', 'kf:shared'], [PLAN, PROJECT, 'projects/x/plan', 'title of plan.md', 'kf:project']]);
    expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'links', 'ok', 'protocol_version', 'retrieval', 'sourceId', 'start', 'status', 'truncated']);
    // Slice N1: the note's id sits beside its handle.
    expect(Object.keys(outcome.links[0])).toEqual(['handle', 'noteId', 'raw', 'title', 'contentKind', 'category', 'compartment']);
  });

  it('relays the source\'s answer and adds nothing: an entry without raw stays without it, and the core never resolves a name', async () => {
    // The source withholds raw for curator and retired-start links (design v5 section 2.2): the core does not
    // put it back, guess it, or look the target up by its title.
    sourceAnswers(linksPage({ links: [note(ROADMAP)] }));
    const outcome = await read({ handle: handle() });
    if (!outcome.ok) throw new Error('refused');
    expect(outcome.links).toHaveLength(1);
    expect(outcome.links[0]).not.toHaveProperty('raw');
    expect(dialKnowledgeSource as jest.Mock).toHaveBeenCalledTimes(1);
    expect(readShippedSource('services/KnowledgeLinksExecutor.ts')).not.toMatch(/knowledge-queries|executeKnowledgeQuery|executeKnowledgeGet/);
  });

  it('seals the cursor in its own domain, binds it to its start handle and sends the raw cursor only to the source', async () => {
    const links = Array.from({ length: 24 }, (_, i) => ({ ...note(`kf:knowledge/shared/n${String(i).padStart(2, '0')}.md`), raw: `n${i}` }));
    sourceAnswers(linksPage({ links, truncated: true, after: 'o:31' }));
    const first = await read({ handle: handle() });
    if (!first.ok || !first.after) throw new Error('no cursor');
    expect(first.after).not.toContain('o:31');
    expect(unsealKnowledgeHandle(first.after, 'links')).toMatchObject({ s: SOURCE, c: SHARED, r: START, a: 'o:31', domain: 'links' });
    (dialKnowledgeSource as jest.Mock).mockClear();
    sourceAnswers(linksPage({ links: [] }));
    expect((await read({ handle: handle(), after: first.after })).ok).toBe(true);
    expect(sent().body.after).toBe('o:31');
    (dialKnowledgeSource as jest.Mock).mockClear();
    // A cursor of another note, a handle as a cursor, and a neighbourhood cursor continue nothing; nothing is dialled.
    expect(await read({ handle: handle(ROADMAP), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await read({ handle: handle(), after: handle() })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    const neighbourhoodCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'neighbourhood', a: 'o:31' });
    expect(await read({ handle: handle(), after: neighbourhoodCursor })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a hidden start note, an absent one and a refusing source are one concealed refusal; a caller outside the source is never dialled', async () => {
    const refusal = { protocol_version: 2, status: 'refused', code: 'refused' };
    sourceAnswers(refusal);
    const hidden = await read({ handle: handle(PLAN, PROJECT) });
    sourceAnswers(refusal);
    const absent = await read({ handle: handle('kf:knowledge/shared/never-written.md') });
    sourceAnswers({ error: 'refused' }, 403);
    const forbidden = await read({ handle: handle() });
    for (const outcome of [hidden, absent, forbidden]) expect(outcome).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
    expect(Object.keys(hidden).sort()).toEqual(Object.keys(absent).sort());
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    (dialKnowledgeSource as jest.Mock).mockClear();
    expect(await read({ handle: handle() })).toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a source whose link index is not present answers not_available_yet: named, nothing released, the same for a hidden and an absent start', async () => {
    // KV-5 review (steering note for dc72ced5): the vault source serves outgoing links only with its link index;
    // without it, it answers not_available_yet to every reader alike, before it reads the start note.
    const outcomes = [];
    for (const h of [handle(), handle(PLAN, PROJECT), handle('kf:knowledge/shared/never-written.md')]) {
      sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
      outcomes.push(await read({ handle: h }));
    }
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
      expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'code', 'ok', 'refused']);
    }
  });

  it('a source without the links index (503) is source_unavailable, and nothing is released', async () => {
    sourceAnswers({ error: 'unavailable' }, 503);
    const outcome = await read({ handle: handle() });
    expect(outcome).toMatchObject({ ok: false, refused: 'source_unavailable', code: 'source_unavailable' });
    expect(JSON.stringify(outcome)).not.toContain(START);
  });

  it('dials only a source whose CURRENT descriptor declares links, in asserted mode, on a known path', async () => {
    for (const change of [
      () => { currentDescriptor = v2Block({ notes: { protocol_version: 1, neighbourhood: true } }); },
      () => { currentDescriptor = v2Block(); },
      () => { sourceRow.knowledge_claims_mode = 'none'; },
      () => { sourceRow.knowledge_get_endpoint = 'https://brain.example.com/other'; },
    ]) {
      currentDescriptor = v2Block({ notes: VAULT_NOTES });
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

  it.each([
    ['none', undefined, { links: false, neighbourhood: false }],
    ['links only', { protocol_version: 1, links: true }, { links: true, neighbourhood: false }],
    ['links and list (the vault source after KV-5 round 2)', { protocol_version: 1, links: true, list: true }, { links: true, neighbourhood: false }],
    ['all three', VAULT_NOTES, { links: true, neighbourhood: true }],
    ['neighbourhood only (the native store)', { protocol_version: 1, neighbourhood: true }, { links: false, neighbourhood: true }],
  ])('each read follows its own flag: %s', async (_label, notes, dials) => {
    currentDescriptor = notes ? v2Block({ notes }) : v2Block();
    const { executeKnowledgeNeighbourhood } = await import('../services/KnowledgeNeighbourhoodExecutor');
    for (const read of ['links', 'neighbourhood'] as const) {
      (dialKnowledgeSource as jest.Mock).mockClear();
      sourceAnswers(read === 'links' ? linksPage() : { protocol_version: 2, status: 'refused', code: 'not_available_yet' });
      const outcome = read === 'links'
        ? await read_({ handle: handle() })
        : await executeKnowledgeNeighbourhood(request(), { handle: handle() } as never, { issuer: 'https://board.example/api' });
      if (dials[read]) {
        expect((dialKnowledgeSource as jest.Mock).mock.calls.map(([call]) => (call as { url: string }).url)).toEqual([`https://brain.example.com/knowledge/notes/${read}`]);
        expect(outcome).toMatchObject(read === 'links' ? { ok: true } : { ok: false, refused: 'not_available_yet' });
      } else {
        expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({ ok: false, refused: 'not_supported', code: 'not_supported' });
      }
    }
  });

  it('derives the links URL from the get or search path only', () => {
    expect(knowledgeNotesUrl('https://h.example/prefix/knowledge/get', 'links')).toBe('https://h.example/prefix/knowledge/notes/links');
    expect(knowledgeNotesUrl('https://h.example/knowledge/search?x=1', 'links')).toBe('https://h.example/knowledge/notes/links');
    for (const bad of ['https://h.example/get', 'https://h.example/knowledge/get/extra', 'not a url']) expect(knowledgeNotesUrl(bad, 'links')).toBeNull();
  });

  it('a hidden target and a link to nothing are one state: the source leaves both out, and the answers are equal', async () => {
    // The source's answer with a hidden project-X target and a dangling link is the answer without them (design v5
    // section 2.2; RelayBrain's own suites measure that half). The core adds nothing that could tell them apart.
    sourceAnswers(linksPage({ links: [{ ...note(ROADMAP), raw: 'roadmap' }] }));
    const withHidden = await read({ handle: handle() }) as unknown as Record<string, unknown>;
    sourceAnswers(linksPage({ links: [{ ...note(ROADMAP), raw: 'roadmap' }] }));
    const without = await read({ handle: handle() }) as unknown as Record<string, unknown>;
    expect(opened(withHidden)).toEqual(opened(without));
  });
});

describe('the source answer is validated before anything is sealed', () => {
  const payload = { v: 2, s: SOURCE, dv: 1, c: SHARED, r: START, iat: 0, f: FILTER };
  const valid = (answer: Record<string, unknown>) => validateLinksAnswer(answer, payload, CATEGORIES);
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...note(`kf:knowledge/shared/n${String(i).padStart(2, '0')}.md`), raw: `n${i}` }));

  it('accepts a page of 24 links (25 refs with the start note) and refuses 25 links (26 refs) before release', async () => {
    expect(KNOWLEDGE_LINKS_PAGE).toBe(24);
    expect(valid(linksPage({ links: many(24) }))).not.toBeNull();
    expect(valid(linksPage({ links: many(25) }))).toBeNull();
    sourceAnswers(linksPage({ links: many(25) }));
    const forged = await read({ handle: handle() });
    expect(forged).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(forged)).not.toMatch(/kf:|n24|title of/);
  });

  it('accepts the page and refuses every malformed variant', () => {
    expect(valid(linksPage())).not.toBeNull();
    expect(valid(linksPage({ truncated: true, after: 'o:7', retrieval: { status: 'partial', reasons: ['acl-stale'] } }))).not.toBeNull();
    const links = linksPage().links as Array<Record<string, unknown>>;
    for (const change of [
      { extra: 1 },
      { status: 'neighbourhood' },
      { start: note(ROADMAP) },
      // Review round 1 (B12): a start of ANOTHER ref that is not among the links, so only the start-ref check refuses it.
      { start: note('kf:knowledge/shared/elsewhere.md') },
      { start: note(START, PROJECT) },
      { start: { ...note(START), references: [] } },
      { links: [{ ...links[0], contentKind: 'code' }] },
      { links: [{ ...links[0], category: 'topic:general' }] },
      { links: [{ ...links[0], ref: START }] },
      { links: [links[0], links[0]] },
      { links: [{ ...links[0], ref: 'note/' + '1'.repeat(32) }] },
      { links: [{ ...links[0], ref: 'kf:a`b' }] },
      { links: [{ ...links[0], raw: '' }] },
      { links: [{ ...links[0], raw: 7 }] },
      { links: [{ ...links[0], raw: 'x'.repeat(1025) }] },
      { links: [{ ...links[0], count: 3 }] },
      { links: [{ ...links[0], summary: 'hub summary' }] },
      { links: [{ ...links[0], compartment: { id: 'shared' } }] },
      { links: 'none' },
      { truncated: true },
      { truncated: true, after: 'has space' },
      { after: 'o:1' },
      { retrieval: { status: 'mostly' } },
    ]) expect(valid(linksPage(change))).toBeNull();
    expect(valid(linksPage({ links: [{ ...links[0], raw: 'é'.repeat(1024) }] }))).not.toBeNull();
  });

  it('honours the category narrowing of the handle', () => {
    const narrowed = { ...payload, f: normalizeKnowledgeFilter(['docs'], ['kf:shared']) };
    expect(validateLinksAnswer(linksPage(), narrowed, CATEGORIES)).toBeNull();
    expect(validateLinksAnswer(linksPage({ links: [linksPage().links[0]] }), narrowed, CATEGORIES)).not.toBeNull();
  });
});

describe('planes (E537)', () => {
  it('REST: the route rides the knowledge-contents mount and its read rule', () => {
    expect(requiredScopeFor('GET', '/knowledge-contents/links')).toBe('knowledge-contents:read');
    expect(readShippedSource('routes/knowledge.ts')).toContain("knowledgeContentsRouter.get('/links'");
  });
  it('MCP: view "outgoing" composes one GET of the links route; depth is refused with it; the default view is unchanged', async () => {
    const tool = toolByName('relayhall_knowledge_note_links')!;
    const spy = jest.spyOn(rest, 'board').mockResolvedValue({ success: true });
    await tool.handler({ handle: 'h.k', view: 'outgoing', after: 'c.k' }, {} as never);
    expect(spy).toHaveBeenLastCalledWith({}, { method: 'GET', path: '/knowledge-contents/links', query: { handle: 'h.k', after: 'c.k' }, requiredScope: 'knowledge-contents:read' });
    await tool.handler({ handle: 'h.k', view: 'neighbourhood', depth: 2 }, {} as never);
    expect(spy).toHaveBeenLastCalledWith({}, { method: 'GET', path: '/knowledge-contents/neighbourhood', query: { handle: 'h.k', depth: '2' }, requiredScope: 'knowledge-contents:read' });
    spy.mockClear();
    await expect(tool.handler({ handle: 'h.k', view: 'outgoing', depth: 1 }, {} as never)).rejects.toThrow(/depth applies only/);
    // Backlinks and graph design v1 (G3) made `backlinks` a view (knowledgeBacklinks.test.ts); any other view is refused.
    await expect(tool.handler({ handle: 'h.k', view: 'edges' }, {} as never)).rejects.toThrow(/view must be/);
    expect(spy).not.toHaveBeenCalled();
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
    jest.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => Buffer.alloc(size, 7)) as never);
    jest.spyOn(crypto, 'randomUUID').mockReturnValue('99999999-9999-4999-8999-999999999999');
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 12));
    jest.spyOn(rest, 'board').mockImplementation((async (ctx: { toolName: string }, call: { method: string; path: string; query: Record<string, string>; requiredScope?: string }) => {
      expect(call.method).toBe('GET');
      const answer = await fetchRoute(`${call.path}?${new URLSearchParams(call.query).toString()}`);
      if (answer.status >= 200 && answer.status < 300) return JSON.parse(answer.text);
      throw errorFromRest(ctx.toolName, answer.status, JSON.parse(answer.text), call.requiredScope);
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());
  const viaRest = (input: Record<string, string>) => fetchRoute(`/knowledge-contents/links?${new URLSearchParams(input).toString()}`);
  async function viaMcp(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    try {
      return { text: await toolByName('relayhall_knowledge_note_links')!.handler(args, { authorization: 'Bearer rh_dev_fixture', toolName: 'relayhall_knowledge_note_links' } as never), isError: false };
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

  it('the same page: MCP view outgoing answers the REST body byte for byte inside the untrusted fence', async () => {
    const h = handle();
    sourceAnswers(linksPage({ truncated: true, after: 'o:1' }));
    const restAnswer = await viaRest({ handle: h });
    sourceAnswers(linksPage({ truncated: true, after: 'o:1' }));
    const mcpAnswer = await viaMcp({ handle: h, view: 'outgoing' });
    expect(restAnswer.status).toBe(200);
    expect(mcpAnswer.isError).toBe(false);
    expect(fenced(mcpAnswer.text)).toBe(restAnswer.text);
    for (const ref of [START, ROADMAP, PLAN, 'o:1']) expect(mcpAnswer.text).not.toContain(ref);
  });

  it('the same concealed refusal on both planes for a hidden note and an absent one', async () => {
    const refusal = { protocol_version: 2, status: 'refused', code: 'refused' };
    const outcomes: Array<{ rest: { status: number; text: string }; mcp: { text: string; isError: boolean } }> = [];
    for (const h of [handle(PLAN, PROJECT), handle('kf:knowledge/shared/never-written.md')]) {
      sourceAnswers(refusal);
      const restAnswer = await viaRest({ handle: h });
      sourceAnswers(refusal);
      outcomes.push({ rest: restAnswer, mcp: await viaMcp({ handle: h, view: 'outgoing' }) });
    }
    for (const outcome of outcomes) {
      expect(outcome.rest.status).toBe(403);
      expect(JSON.parse(outcome.rest.text)).toMatchObject({ success: false, code: 'refused' });
      expect(outcome.mcp.isError).toBe(true);
      expect(outcome.mcp.text).toContain('refused');
    }
    expect(outcomes[1].rest.text).toBe(outcomes[0].rest.text);
    expect(outcomes[1].mcp.text).toBe(outcomes[0].mcp.text);
  });

  it('a source declaring links and list without neighbourhood: view outgoing answers on both planes, the neighbourhood view is not_supported on both', async () => {
    currentDescriptor = v2Block({ notes: { protocol_version: 1, links: true, list: true } });
    sourceAnswers(linksPage());
    const restLinks = await viaRest({ handle: handle() });
    sourceAnswers(linksPage());
    const mcpLinks = await viaMcp({ handle: handle(), view: 'outgoing' });
    expect(restLinks.status).toBe(200);
    expect(fenced(mcpLinks.text)).toBe(restLinks.text);
    (dialKnowledgeSource as jest.Mock).mockClear();
    const restNeighbourhood = await fetchRoute(`/knowledge-contents/neighbourhood?${new URLSearchParams({ handle: handle() }).toString()}`);
    const mcpNeighbourhood = await viaMcp({ handle: handle() });
    expect([restNeighbourhood.status, JSON.parse(restNeighbourhood.text).code]).toEqual([403, 'not_supported']);
    expect(mcpNeighbourhood.isError).toBe(true);
    expect(mcpNeighbourhood.text).toContain('not_supported');
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('the neighbourhood view names not_available_yet on both planes', async () => {
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
    const restAnswer = await fetchRoute(`/knowledge-contents/neighbourhood?${new URLSearchParams({ handle: handle() }).toString()}`);
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
    const mcpAnswer = await viaMcp({ handle: handle() });
    expect([restAnswer.status, JSON.parse(restAnswer.text).code]).toEqual([403, 'not_available_yet']);
    expect(mcpAnswer.isError).toBe(true);
    expect(mcpAnswer.text).toContain('not_available_yet');
  });
});
