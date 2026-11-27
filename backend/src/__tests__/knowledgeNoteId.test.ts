/**
 * Stable note id design v2 (slice N1): the `noteId` beside every content
 * handle, and the page counter sealed into every page cursor (Q4 D, check notes
 * R1 and R2).
 *
 * `dialKnowledgeSource` is mocked, as in knowledgeBacklinks.test.ts. Measured:
 * - the pinned derivation, recomputed here from its written definition (HKDF
 *   info, empty salt, 32 bytes; HMAC over the pinned JSON; 16 bytes; `nid1_`),
 *   not from the module's constants;
 * - one note by two routes (neighbourhood and backlinks, list and links), two
 *   filters and two descriptor versions gives one id for one principal; two
 *   principals get two ids; a request without a principal gets no id on any
 *   handle; a cursor never carries one;
 * - an id is never an input: `nid1_…` is refused on every handle and cursor
 *   input with the generic answers, on the executors and on REST and MCP;
 * - concealment: a refusal carries no id and is the same with or without a
 *   principal; a hidden note's page equals the page without it;
 * - the counter: each cursor names its page; a cursor without one counts as
 *   page 0 (R1); a cursor at the cap is refused as `cursor_limit` before
 *   anything is dialled, alike for every note and caller (R2); a source that
 *   alternates two cursors stops at the cap; a source that hands back the
 *   cursor it was given is a protocol error; an older reader of a newer cursor
 *   finds only one new named field.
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
  sealKnowledgeHandle, unsealKnowledgeHandle, resetKnowledgeHandleKeysetCache, KNOWLEDGE_CURSOR_PAGE_CAP,
} from '../services/KnowledgeHandleSealer';
import {
  computeKnowledgeNoteId, deriveKnowledgeNoteIdKey, knowledgeNoteId, knowledgeNoteIdReader, KNOWLEDGE_NOTE_ID_PATTERN,
} from '../services/KnowledgeNoteId';
import { executeKnowledgeBacklinks, knowledgeBacklinksBinding } from '../services/KnowledgeBacklinksExecutor';
import { executeKnowledgeLinks } from '../services/KnowledgeLinksExecutor';
import { executeKnowledgeNeighbourhood, sealSourceNote } from '../services/KnowledgeNeighbourhoodExecutor';
import { executeKnowledgeNotesList, knowledgeNotesListBinding, knowledgeNotesListFilter } from '../services/KnowledgeNotesListExecutor';
import { executeKnowledgeEdges } from '../services/KnowledgeEdgesExecutor';
import { executeKnowledgeGet } from '../services/KnowledgeGetExecutor';
import { executeKnowledgeDocumentStatus } from '../services/KnowledgeDocumentStatusExecutor';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import { toolByName } from '../mcp/registry';
import { errorFromRest } from '../mcp/shape';
import * as rest from '../mcp/rest';
import { knowledgeContentsRouter, knowledgeNotesRouter } from '../routes/knowledge';

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_ACCOUNT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SHARED = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const START = 'kf:knowledge/shared/start.md';
const ROADMAP = 'kf:knowledge/shared/roadmap.md';
const PLAN = 'kf:knowledge/projects/x/plan.md';
const CATEGORIES = ['kf:project', 'kf:shared', 'kf:source'];
const FILTER = normalizeKnowledgeFilter(['docs']);
const NARROW_FILTER = normalizeKnowledgeFilter(['docs'], ['kf:shared']);
const GRAPH_NOTES = { protocol_version: 1, neighbourhood: true, links: true, list: true, backlinks: true, edges: true };
const AN_ID = 'nid1_AAAAAAAAAAAAAAAAAAAAAA';
/** The list's default filter for this source's current block (no archive declared). */
const LIST_FILTER = knowledgeNotesListFilter({ categories: CATEGORIES }, undefined) as ReturnType<typeof normalizeKnowledgeFilter>;
const ISSUER = { issuer: 'https://board.example/api' };

const KEY = crypto.randomBytes(32).toString('base64');
const OTHER_KEY = crypto.randomBytes(32).toString('base64');
const ASSERTION_KEY = (crypto.generateKeyPairSync('ed25519').privateKey
  .export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

let currentDescriptor: Record<string, unknown>;
let currentVersion: number;
let principal: string | null = ACCOUNT;

const v2Block = (extra: Record<string, unknown> = {}) => ({
  options: [], knowledgeSource: { classes: [{ key: 'documents', content: 'mixed' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: CATEGORIES, ...extra },
});

function useKey(key: string): void {
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: key });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
  resetKnowledgeHandleKeysetCache();
}

beforeEach(async () => {
  useKey(KEY);
  delete process.env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS;
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: ASSERTION_KEY });
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'brain/core': { bearer: 'core-to-brain-fixture-token' } });
  principal = ACCOUNT;
  currentDescriptor = v2Block({ notes: GRAPH_NOTES });
  currentVersion = 1;
  const sourceRow = {
    id: SOURCE, slug: 'brain', status: 'published', retired_at: null,
    knowledge_query_endpoint: 'https://brain.example.com/knowledge/search',
    knowledge_get_endpoint: 'https://brain.example.com/knowledge/get',
    knowledge_claims_mode: 'asserted', knowledge_subject_mode: 'pairwise',
    knowledge_relevant_groups: [], knowledge_allowed_networks: [],
    knowledge_core_credential_ref: 'brain/core',
  };
  (pool.query as jest.Mock).mockImplementation(async (text: string, params?: unknown[]) => {
    const p = params ?? [];
    if (text.includes('FROM services s')) {
      return { rows: String(p[0]).toLowerCase() === SOURCE ? [{ ...sourceRow, current_descriptor_version: currentVersion, descriptor: currentDescriptor }] : [] };
    }
    if (text.includes('SELECT descriptor FROM service_descriptor_versions')) return { rows: [{ descriptor: currentDescriptor }] };
    if (text.includes('INSERT INTO knowledge_assertion_jti')) return { rows: [{ jti: String(p[0]) }] };
    return { rows: [] };
  });
  const repo = await import('../services/AuthorizationRepository');
  jest.spyOn(repo.authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  (dialKnowledgeSource as jest.Mock).mockReset();
});

/**
 * A request as the auth middleware leaves it: with the acting principal, or
 * (legacy, `null`) without one. The legacy shape is refused by the arms before
 * any content is released under this harness, so `''` stands for "the
 * authorization actor passes, but the request carries no principal id": the
 * only way to watch an answer that IS released without a reader.
 */
const request = () => (principal === null
  ? {
    userId: 'service_account', scopes: ['knowledge-contents:read'],
    authorizationActor: { principalId: null, handle: 'service_account', role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
  }
  : {
    principal: { id: principal, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
    userId: 'holder', credentialId: 'cred-1', scopes: ['knowledge-contents:read'],
    authorizationActor: { principalId: principal || ACCOUNT, handle: 'holder', role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
  }) as never;

const handle = (ref = START, c = SHARED, extra: Record<string, unknown> = {}) => sealKnowledgeHandle({ s: SOURCE, dv: 1, c, r: ref, f: FILTER, ...extra });
const note = (ref: string, compartment = SHARED, category = 'kf:shared') => ({
  ref, title: `title of ${ref.slice(ref.lastIndexOf('/') + 1)}`, contentKind: 'docs', category, compartment: { id: compartment, label: 'Knowledge Fabric: shared' },
});
const COMPLETE = { status: 'complete', reasons: [] };
const backlinksPage = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'backlinks', start: note(START), backlinks: [note(ROADMAP), note(PLAN, PROJECT, 'kf:project')],
  truncated: false, retrieval: COMPLETE, ...changes,
});
const linksPage = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'links', start: note(START), links: [{ ...note(ROADMAP), raw: 'roadmap' }],
  truncated: false, retrieval: COMPLETE, ...changes,
});
const neighbourhoodPage = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'neighbourhood', start: { ...note(START), references: [] },
  // The page order is (depth, ref).
  nodes: [{ ...note(PLAN, PROJECT, 'kf:project'), depth: 1, linked: false, backlinked: true }, { ...note(ROADMAP), depth: 1, linked: true, backlinked: false }],
  truncated: false, retrieval: COMPLETE, ...changes,
});
const listPage = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'list', notes: [note(ROADMAP), note(PLAN, PROJECT, 'kf:project')],
  truncated: false, retrieval: COMPLETE, ...changes,
});
function sourceAnswers(body: unknown, status = 200): void {
  (dialKnowledgeSource as jest.Mock).mockResolvedValue({ ok: true, status, headers: {}, body: JSON.stringify(body), peerAddress: '93.184.216.34' });
}
const backlinks = (input: Record<string, unknown>) => executeKnowledgeBacklinks(request(), input as never, ISSUER);
const links = (input: Record<string, unknown>) => executeKnowledgeLinks(request(), input as never, ISSUER);
const neighbourhood = (input: Record<string, unknown>) => executeKnowledgeNeighbourhood(request(), input as never, ISSUER);
const list = (input: Record<string, unknown> = {}) => executeKnowledgeNotesList(request(), { sourceId: SOURCE, ...input } as never, ISSUER);

/** Every `noteId`-shaped field anywhere in an answer, by path. */
function idFields(value: unknown, path = '$', out: Record<string, string> = {}): Record<string, string> {
  if (Array.isArray(value)) value.forEach((entry, i) => idFields(entry, `${path}[${i}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (/NoteId$|^noteId$/.test(key)) out[`${path}.${key}`] = String(entry);
      else idFields(entry, `${path}.${key}`, out);
    }
  }
  return out;
}

/** The pinned derivation, written out from the design's own words. */
function expectedId(handleKeyBase64: string, principalId: string, sourceId: string, ref: string): string {
  const idKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(handleKeyBase64, 'base64'), Buffer.alloc(0), Buffer.from('relayhall/knowledge-note-id/v1', 'utf8'), 32));
  const mac = crypto.createHmac('sha256', idKey).update(JSON.stringify([1, 'note-id', principalId, sourceId.toLowerCase(), ref]), 'utf8').digest();
  return `nid1_${mac.subarray(0, 16).toString('base64url')}`;
}

describe('the id itself (design section 3)', () => {
  it('is the pinned HKDF and HMAC, 27 characters, with the source id lowercased and the ref untouched', () => {
    const id = knowledgeNoteId(ACCOUNT, SOURCE, START) as string;
    expect(id).toBe(expectedId(KEY, ACCOUNT, SOURCE, START));
    expect(id).toHaveLength(27);
    expect(id).toMatch(KNOWLEDGE_NOTE_ID_PATTERN);
    expect(id).not.toContain('.');
    expect(knowledgeNoteId(ACCOUNT, SOURCE.toUpperCase(), START)).toBe(id);
    expect(knowledgeNoteId(ACCOUNT, SOURCE, 'kf:knowledge/shared/Start.md')).not.toBe(id);
    expect(knowledgeNoteId(OTHER_ACCOUNT, SOURCE, START)).not.toBe(id);
    expect(knowledgeNoteId(null, SOURCE, START)).toBeNull();
  });

  it('two handle keys give two id keys, and the id key is never the AES key', () => {
    const a = deriveKnowledgeNoteIdKey(Buffer.from(KEY, 'base64'));
    const b = deriveKnowledgeNoteIdKey(Buffer.from(OTHER_KEY, 'base64'));
    expect(a).toHaveLength(32);
    expect(a.equals(b)).toBe(false);
    expect(a.equals(Buffer.from(KEY, 'base64'))).toBe(false);
    // The raw handle key never keys the HMAC.
    const rawKeyed = `nid1_${crypto.createHmac('sha256', Buffer.from(KEY, 'base64')).update(JSON.stringify([1, 'note-id', ACCOUNT, SOURCE, START]), 'utf8').digest().subarray(0, 16).toString('base64url')}`;
    expect(knowledgeNoteId(ACCOUNT, SOURCE, START)).not.toBe(rawKeyed);
    expect(computeKnowledgeNoteId(a, ACCOUNT, SOURCE, START)).toBe(knowledgeNoteId(ACCOUNT, SOURCE, START));
    // A rotation (a new active key, a keyset reload) moves every id once.
    const before = knowledgeNoteId(ACCOUNT, SOURCE, START);
    useKey(OTHER_KEY);
    expect(knowledgeNoteId(ACCOUNT, SOURCE, START)).toBe(expectedId(OTHER_KEY, ACCOUNT, SOURCE, START));
    expect(knowledgeNoteId(ACCOUNT, SOURCE, START)).not.toBe(before);
  });

  it('the reader is the acting principal only: no principal, no reader (no fallback to the legacy user id)', () => {
    expect(knowledgeNoteIdReader({ principal: { id: ACCOUNT }, userId: 'holder' } as never)).toBe(ACCOUNT);
    expect(knowledgeNoteIdReader({ userId: 'service_account' } as never)).toBeNull();
    expect(knowledgeNoteIdReader({ userId: 'reports_reader', principal: { id: '' } } as never)).toBeNull();
  });
});

describe('ids beside every content handle (design sections 5 and 6)', () => {
  it('one note by two routes, two filters and two descriptor versions gives one id for one principal', async () => {
    sourceAnswers(neighbourhoodPage());
    const viaNeighbourhood = await neighbourhood({ handle: handle() });
    sourceAnswers(backlinksPage());
    const viaBacklinks = await backlinks({ handle: handle() });
    sourceAnswers(linksPage());
    const viaLinks = await links({ handle: handle(START, SHARED, { f: NARROW_FILTER }) });
    currentVersion = 4;
    sourceAnswers(listPage());
    const viaList = await list({});
    sourceAnswers(backlinksPage());
    const viaNewVersion = await backlinks({ handle: handle(START, SHARED, { dv: 4 }) });
    [viaNeighbourhood, viaBacklinks, viaLinks, viaList, viaNewVersion].forEach((outcome, i) => { if (!outcome.ok) throw new Error(`answer ${i} refused ${outcome.refused}`); });
    if (!viaNeighbourhood.ok || !viaBacklinks.ok || !viaLinks.ok || !viaList.ok || !viaNewVersion.ok) return;
    const roadmap = expectedId(KEY, ACCOUNT, SOURCE, ROADMAP);
    const plan = expectedId(KEY, ACCOUNT, SOURCE, PLAN);
    const start = expectedId(KEY, ACCOUNT, SOURCE, START);
    expect(viaNeighbourhood.start.noteId).toBe(start);
    expect(viaNeighbourhood.nodes.map((n) => n.noteId)).toEqual([plan, roadmap]);
    expect(viaBacklinks.start.noteId).toBe(start);
    expect(viaBacklinks.backlinks.map((n) => n.noteId)).toEqual([roadmap, plan]);
    expect(viaLinks.start.noteId).toBe(start);
    expect(viaLinks.links.map((n) => n.noteId)).toEqual([roadmap]);
    expect(viaList.notes.map((n) => n.noteId)).toEqual([roadmap, plan]);
    expect(viaNewVersion.backlinks.map((n) => n.noteId)).toEqual([roadmap, plan]);
    // ...while every handle of them is a different string.
    const handles = [viaNeighbourhood.nodes[1].handle, viaBacklinks.backlinks[0].handle, viaLinks.links[0].handle, viaList.notes[0].handle];
    expect(new Set(handles).size).toBe(handles.length);
    // The id sits right after the handle it names.
    expect(Object.keys(viaLinks.links[0]).slice(0, 3)).toEqual(['handle', 'noteId', 'raw']);
  });

  it('two principals get two ids for the same note', async () => {
    sourceAnswers(backlinksPage());
    const mine = await backlinks({ handle: handle() });
    principal = OTHER_ACCOUNT;
    sourceAnswers(backlinksPage());
    const theirs = await backlinks({ handle: handle() });
    if (!mine.ok || !theirs.ok) throw new Error('refused');
    mine.backlinks.forEach((entry, i) => expect(entry.noteId).not.toBe(theirs.backlinks[i].noteId));
    expect(theirs.backlinks[0].noteId).toBe(expectedId(KEY, OTHER_ACCOUNT, SOURCE, ROADMAP));
  });

  it('a request without a principal gets no id on any handle of any answer', async () => {
    const run = async () => {
      const answers: unknown[] = [];
      sourceAnswers(neighbourhoodPage());
      answers.push(await neighbourhood({ handle: handle() }));
      sourceAnswers(backlinksPage());
      answers.push(await backlinks({ handle: handle() }));
      sourceAnswers(linksPage());
      answers.push(await links({ handle: handle() }));
      sourceAnswers(listPage());
      answers.push(await list({}));
      return answers;
    };
    // The legacy shape (no principal at all) and a principal without an id: the arms release nothing
    // (KnowledgeArmEvaluator requires the actor's principal id to equal req.principal.id), and no id appears.
    for (const who of [null, '']) {
      principal = who;
      for (const answer of await run()) {
        expect(answer).toMatchObject({ ok: false });
        expect(idFields(answer)).toEqual({});
      }
    }
    // The emission rule itself, beside the arms: a note sealed for no reader carries no id.
    const payload = { v: 2, s: SOURCE, dv: 1, c: SHARED, r: START, iat: 0, f: FILTER };
    const sealedForNobody = sealSourceNote(payload, note(ROADMAP), null);
    expect(Object.keys(sealedForNobody)).toEqual(['handle', 'title', 'contentKind', 'category', 'compartment']);
    expect(Object.keys(sealSourceNote(payload, note(ROADMAP), ACCOUNT))).toEqual(['handle', 'noteId', 'title', 'contentKind', 'category', 'compartment']);
  });

  it('a cursor never carries an id, and the edges answer gains none', async () => {
    sourceAnswers(backlinksPage({ truncated: true, after: 'knowledge/shared/zz.md' }));
    const page = await backlinks({ handle: handle() });
    if (!page.ok) throw new Error('refused');
    expect(Object.keys(idFields(page)).every((path) => !path.startsWith('$.after'))).toBe(true);
    expect(unsealKnowledgeHandle(page.after as string, 'backlinks')).not.toHaveProperty('noteId');
    sourceAnswers({ protocol_version: 2, status: 'edges', edges: [{ from: START, to: ROADMAP }], retrieval: COMPLETE });
    const edges = await executeKnowledgeEdges(request(), { handles: [handle(), handle(ROADMAP)] }, ISSUER);
    expect(edges.ok).toBe(true);
    expect(idFields(edges)).toEqual({});
  });
});

describe('concealment (design section 5)', () => {
  it('a refusal carries no id, keeps its exact former shape, and is the same answer for two principals', async () => {
    const refusal = { protocol_version: 2, status: 'refused', code: 'refused' };
    const shapes: unknown[] = [];
    for (const who of [ACCOUNT, OTHER_ACCOUNT]) {
      principal = who;
      sourceAnswers(refusal);
      const outcome = await backlinks({ handle: handle(PLAN, PROJECT) });
      expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'code', 'ok', 'refused']);
      expect(idFields(outcome)).toEqual({});
      const { auditRef: _a, ...rest } = outcome as unknown as Record<string, unknown>;
      shapes.push(rest);
    }
    expect(shapes[0]).toEqual(shapes[1]);
  });

  it('a page from which the source left a hidden note out equals the page that never had it, ids included', async () => {
    const opened = (answer: unknown) => JSON.parse(JSON.stringify(answer, (key, value) => {
      if (key === 'auditRef') return undefined;
      if (key === 'handle' && typeof value === 'string') { const { iat: _i, ...p } = unsealKnowledgeHandle(value); return p; }
      return value;
    }));
    sourceAnswers(backlinksPage({ backlinks: [note(ROADMAP)] }));
    const withHidden = await backlinks({ handle: handle() });
    sourceAnswers(backlinksPage({ backlinks: [note(ROADMAP)] }));
    const without = await backlinks({ handle: handle() });
    expect(opened(withHidden)).toEqual(opened(without));
  });
});

describe('an id is never an input (design sections 3 and 5)', () => {
  it('every handle input refuses it as handle_malformed and every cursor input as invalid_cursor, before anything is dialled', async () => {
    const ok = handle();
    const outcomes: Array<[string, unknown, string]> = [
      ['get handle', await executeKnowledgeGet(request(), { handle: AN_ID }, ISSUER), 'handle_malformed'],
      ['neighbourhood handle', await neighbourhood({ handle: AN_ID }), 'handle_malformed'],
      ['neighbourhood after', await neighbourhood({ handle: ok, after: AN_ID }), 'invalid_cursor'],
      ['links handle', await links({ handle: AN_ID }), 'handle_malformed'],
      ['links after', await links({ handle: ok, after: AN_ID }), 'invalid_cursor'],
      ['backlinks handle', await backlinks({ handle: AN_ID }), 'handle_malformed'],
      ['backlinks after', await backlinks({ handle: ok, after: AN_ID }), 'invalid_cursor'],
      ['list after', await list({ after: AN_ID }), 'invalid_cursor'],
      ['edges handles', await executeKnowledgeEdges(request(), { handles: [ok, AN_ID] }, ISSUER), 'handle_malformed'],
      ['document status handle', await executeKnowledgeDocumentStatus(request(), { sourceIdParam: SOURCE, body: { handle: AN_ID } }, ISSUER), 'handle_malformed'],
    ];
    for (const [where, outcome, refused] of outcomes) expect({ where, outcome }).toMatchObject({ where, outcome: { ok: false, refused } });
    // The same answer garbage gets.
    expect(await links({ handle: ok, after: 'garbage' })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // A get continuation refuses it as any garbage (after the source is found; nothing is dialled).
    expect(await executeKnowledgeGet(request(), { handle: ok, continuation: AN_ID }, ISSUER)).toMatchObject({ ok: false, refused: 'invalid_continuation' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });
});

describe('the page counter (Q4 D, R1, R2)', () => {
  const binding = () => knowledgeBacklinksBinding(principal ?? 'service_account');
  const backlinksCursor = (a: string, p?: number) => sealKnowledgeHandle({
    s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'backlinks', a, b: binding(), ...(p !== undefined ? { p } : {}),
  });

  it('each cursor names the page it reads: the first page mints page 1, the next page 2', async () => {
    sourceAnswers(linksPage({ truncated: true, after: 'o:1' }));
    const first = await links({ handle: handle() });
    if (!first.ok || !first.after) throw new Error('no cursor');
    expect(unsealKnowledgeHandle(first.after, 'links').p).toBe(1);
    sourceAnswers(linksPage({ truncated: true, after: 'o:2' }));
    const second = await links({ handle: handle(), after: first.after });
    if (!second.ok || !second.after) throw new Error('no cursor');
    expect(unsealKnowledgeHandle(second.after, 'links').p).toBe(2);
  });

  it('R1: a cursor without a counter (an older core) is read as page 0, and the next cursor names page 1', async () => {
    sourceAnswers(backlinksPage({ truncated: true, after: 'B' }));
    const next = await backlinks({ handle: handle(), after: backlinksCursor('A') });
    if (!next.ok || !next.after) throw new Error(`refused ${(next as { refused?: string }).refused}`);
    expect(unsealKnowledgeHandle(next.after, 'backlinks').p).toBe(1);
  });

  it('R2: a cursor at the cap is refused as cursor_limit, alike for every note and caller, before anything is dialled', async () => {
    expect(KNOWLEDGE_CURSOR_PAGE_CAP).toBe(1000);
    sourceAnswers(backlinksPage({ truncated: true, after: 'B' }));
    const last = await backlinks({ handle: handle(), after: backlinksCursor('A', KNOWLEDGE_CURSOR_PAGE_CAP - 1) });
    if (!last.ok || !last.after) throw new Error('the last page under the cap is read');
    expect(unsealKnowledgeHandle(last.after, 'backlinks').p).toBe(KNOWLEDGE_CURSOR_PAGE_CAP);
    (dialKnowledgeSource as jest.Mock).mockClear();
    const shapes: unknown[] = [];
    for (const who of [ACCOUNT, OTHER_ACCOUNT]) {
      principal = who;
      const atCap = await backlinks({ handle: handle(), after: backlinksCursor('A', KNOWLEDGE_CURSOR_PAGE_CAP) });
      expect(atCap).toMatchObject({ ok: false, refused: 'cursor_limit', code: 'cursor_limit' });
      const { auditRef: _a, ...rest } = atCap as unknown as Record<string, unknown>;
      shapes.push(rest);
    }
    principal = ACCOUNT;
    // A hidden note's walk gets the same named answer: the cap says nothing about the note.
    const hiddenCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: PROJECT, r: PLAN, f: FILTER, domain: 'backlinks', a: 'A', b: binding(), p: KNOWLEDGE_CURSOR_PAGE_CAP });
    const hidden = await backlinks({ handle: handle(PLAN, PROJECT), after: hiddenCursor });
    const { auditRef: _h, ...hiddenRest } = hidden as unknown as Record<string, unknown>;
    shapes.push(hiddenRest);
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[2]).toEqual(shapes[0]);
    // The same code on the other three reads.
    const linksCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'links', a: 'o:1', p: KNOWLEDGE_CURSOR_PAGE_CAP });
    expect(await links({ handle: handle(), after: linksCursor })).toMatchObject({ ok: false, refused: 'cursor_limit' });
    const neighbourhoodCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'neighbourhood', a: 'opaque', p: KNOWLEDGE_CURSOR_PAGE_CAP + 5 });
    expect(await neighbourhood({ handle: handle(), after: neighbourhoodCursor })).toMatchObject({ ok: false, refused: 'cursor_limit' });
    const listBinding = knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title' });
    const listCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: '', r: '', f: LIST_FILTER, domain: 'list', a: 'x', b: listBinding, p: KNOWLEDGE_CURSOR_PAGE_CAP });
    expect(await list({ after: listCursor })).toMatchObject({ ok: false, refused: 'cursor_limit' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a malformed counter is a tampered cursor: refused as invalid_cursor', async () => {
    for (const p of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await backlinks({ handle: handle(), after: backlinksCursor('A', p) })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    }
    // A counter is never sealed into a content handle.
    expect(unsealKnowledgeHandle(sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, p: 7 }))).not.toHaveProperty('p');
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a source that alternates two cursors (A, B, A, B, ...) stops at the cap', async () => {
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      sourceAnswers(backlinksPage({ truncated: true, after: pages % 2 === 0 ? 'A' : 'B' }));
      const outcome = await backlinks({ handle: handle(), ...(cursor ? { after: cursor } : {}) });
      if (!outcome.ok) {
        expect(outcome).toMatchObject({ refused: 'cursor_limit' });
        break;
      }
      pages += 1;
      cursor = outcome.after;
      if (pages > KNOWLEDGE_CURSOR_PAGE_CAP + 1) throw new Error('the walk did not stop');
    }
    expect(pages).toBe(KNOWLEDGE_CURSOR_PAGE_CAP);
  }, 120000);

  it('a source that hands back the cursor it was given is a protocol error, on every page read', async () => {
    sourceAnswers(backlinksPage({ truncated: true, after: 'A' }));
    expect(await backlinks({ handle: handle(), after: backlinksCursor('A', 3) })).toMatchObject({ ok: false, refused: 'source_protocol_error' });
    sourceAnswers(linksPage({ truncated: true, after: 'o:1' }));
    const linksCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'links', a: 'o:1', p: 1 });
    expect(await links({ handle: handle(), after: linksCursor })).toMatchObject({ ok: false, refused: 'source_protocol_error' });
    sourceAnswers(neighbourhoodPage({ truncated: true, after: 'opaque' }));
    const neighbourhoodCursor = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'neighbourhood', a: 'opaque', p: 1 });
    expect(await neighbourhood({ handle: handle(), after: neighbourhoodCursor })).toMatchObject({ ok: false, refused: 'source_protocol_error' });
    sourceAnswers(listPage({ truncated: true, after: 'x' }));
    const listCursor = sealKnowledgeHandle({
      s: SOURCE, dv: 1, c: '', r: '', f: LIST_FILTER, domain: 'list', a: 'x', b: knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title' }), p: 1,
    });
    expect(await list({ after: listCursor })).toMatchObject({ ok: false, refused: 'source_protocol_error' });
    // A different next cursor is read on.
    sourceAnswers(backlinksPage({ truncated: true, after: 'B' }));
    expect((await backlinks({ handle: handle(), after: backlinksCursor('A', 3) })).ok).toBe(true);
  });

  it('rollback: a newer cursor differs from an older one by the one named field p, which an older reader never reads', async () => {
    sourceAnswers(backlinksPage({ truncated: true, after: 'A' }));
    const page = await backlinks({ handle: handle() });
    if (!page.ok || !page.after) throw new Error('no cursor');
    // Open it as any reader holding the key would: AES-256-GCM, the kid as AAD.
    const [body, kid] = [page.after.slice(0, page.after.lastIndexOf('.')), page.after.slice(page.after.lastIndexOf('.') + 1)];
    const raw = Buffer.from(body, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(KEY, 'base64'), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(kid, 'utf8'));
    decipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as Record<string, unknown>;
    const older = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'backlinks', a: 'A', b: binding() });
    const olderPayload = unsealKnowledgeHandle(older, 'backlinks') as unknown as Record<string, unknown>;
    expect(Object.keys(payload).filter((key) => !(key in olderPayload))).toEqual(['p']);
    expect(Object.keys(olderPayload).filter((key) => !(key in payload))).toEqual([]);
  });
});

describe('planes (E537): REST and MCP over the same router', () => {
  let server: http.Server;
  let baseUrl = '';
  const fetchRoute = (path: string): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    }).on('error', reject);
  });
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, request() as unknown as Record<string, unknown>); next(); });
    app.use('/knowledge-contents', knowledgeContentsRouter);
    app.use('/knowledge-notes', knowledgeNotesRouter);
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
      done();
    });
  });
  afterAll((done) => { server.close(() => done()); });
  beforeEach(() => {
    jest.spyOn(rest, 'board').mockImplementation((async (ctx: { toolName: string }, call: { path: string; query?: Record<string, string>; requiredScope?: string }) => {
      const answer = await fetchRoute(`${call.path}?${new URLSearchParams(call.query).toString()}`);
      if (answer.status >= 200 && answer.status < 300) return JSON.parse(answer.text);
      throw errorFromRest(ctx.toolName, answer.status, JSON.parse(answer.text), call.requiredScope);
    }) as never);
  });
  afterEach(() => { (rest.board as unknown as jest.SpyInstance).mockRestore(); });
  const viaMcp = async (tool: string, args: Record<string, unknown>) => {
    try {
      return { text: await toolByName(tool)!.handler(args, { authorization: 'Bearer rh_dev_fixture', toolName: tool } as never), isError: false };
    } catch (e) {
      return { text: (e as Error).message, isError: true };
    }
  };

  it('REST answers carry the id; the id is refused as a handle and as a cursor on REST and MCP', async () => {
    sourceAnswers(backlinksPage());
    const page = await fetchRoute(`/knowledge-contents/backlinks?${new URLSearchParams({ handle: handle() }).toString()}`);
    expect(page.status).toBe(200);
    expect(JSON.parse(page.text).backlinks[0].noteId).toBe(expectedId(KEY, ACCOUNT, SOURCE, ROADMAP));
    for (const [path, query, code] of [
      ['/knowledge-contents/backlinks', { handle: AN_ID }, 'handle_malformed'],
      ['/knowledge-contents/links', { handle: handle(), after: AN_ID }, 'invalid_cursor'],
      ['/knowledge-contents/neighbourhood', { handle: AN_ID }, 'handle_malformed'],
      ['/knowledge-notes', { sourceId: SOURCE, after: AN_ID }, 'invalid_cursor'],
    ] as Array<[string, Record<string, string>, string]>) {
      const answer = await fetchRoute(`${path}?${new URLSearchParams(query).toString()}`);
      expect([path, answer.status, JSON.parse(answer.text).code]).toEqual([path, 403, code]);
    }
    for (const [tool, args, code] of [
      ['relayhall_knowledge_note_links', { handle: AN_ID, view: 'backlinks' }, 'handle_malformed'],
      ['relayhall_knowledge_note_links', { handle: handle(), view: 'outgoing', after: AN_ID }, 'invalid_cursor'],
      ['relayhall_knowledge_note_list', { source: SOURCE, after: AN_ID }, 'invalid_cursor'],
    ] as Array<[string, Record<string, unknown>, string]>) {
      const answer = await viaMcp(tool, args);
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain(code);
    }
    const cap = sealKnowledgeHandle({ s: SOURCE, dv: 1, c: SHARED, r: START, f: FILTER, domain: 'links', a: 'o:1', p: KNOWLEDGE_CURSOR_PAGE_CAP });
    const limited = await fetchRoute(`/knowledge-contents/links?${new URLSearchParams({ handle: handle(), after: cap }).toString()}`);
    expect([limited.status, JSON.parse(limited.text).code]).toEqual([403, 'cursor_limit']);
    const mcpLimited = await viaMcp('relayhall_knowledge_note_links', { handle: handle(), view: 'outgoing', after: cap });
    expect(mcpLimited.isError).toBe(true);
    expect(mcpLimited.text).toContain('cursor_limit');
  });
});
