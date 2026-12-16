/**
 * Knowledge views design v5 sections 2.3 and 12 (slice S4, notes and
 * map-of-content browse), as amended by v6 items a, d, e and g: the core relay
 * of a source's NOTE LIST, GET /knowledge-notes, and its planes.
 *
 * `dialKnowledgeSource` is mocked here (knowledgeNotesListRealProcess.test.ts
 * dials a RelayBrain double in its own process over a real socket). What is
 * measured here is what the core sends, what it releases and what it refuses:
 * - the order of the get: the caller's input, the arms, the compartment mode of
 *   the CURRENT descriptor, its `notes.list` flag, the filter and the cursor
 *   binding, then the dial; every refusal before the dial dials nothing;
 * - NO DISCLOSURE at the core: every note leaves as a sealed handle (no raw ref
 *   anywhere), titles and snippets are the source's, relayed unchanged; the
 *   core never lists, sorts or resolves a note; a source the caller cannot
 *   query, an unknown one and a refusing source are one `refused`;
 * - THE CURSOR: sealed in domain 'list', opaque, bound to the source, the
 *   descriptor version, the filter, the narrowing and the caller; tampered,
 *   foreign, native-vs-vault and other-domain cursors continue nothing;
 * - the bound: at most 24 notes; a forged answer of 25 is refused before
 *   anything is sealed; hostile answers are protocol errors;
 * - the order is title or path only, never "updated" (v6 item e);
 * - every descriptor combination: list declared or not, with and without links,
 *   the native store (neighbourhood only) unchanged;
 * - planes (E537): REST and MCP over the same router, byte for byte.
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
import {
  executeKnowledgeNotesList, validateNotesListAnswer, validateOverviewCluster, knowledgeNotesListBinding, knowledgeNotesListFilter,
  KNOWLEDGE_NOTES_LIST_PAGE, KNOWLEDGE_NOTES_CLUSTER_CAP,
} from '../services/KnowledgeNotesListExecutor';
import { executeKnowledgeLinks } from '../services/KnowledgeLinksExecutor';
import { executeKnowledgeNeighbourhood } from '../services/KnowledgeNeighbourhoodExecutor';
import { normalizeKnowledgeFilter, knowledgeFilterHash } from '../services/KnowledgeV2';
import { requiredScopeFor } from '../utils/scopeMap';
import { toolByName } from '../mcp/registry';
import { errorFromRest } from '../mcp/shape';
import * as rest from '../mcp/rest';
import { knowledgeNotesRouter } from '../routes/knowledge';
import { readShippedSource, loadMutatedModule } from './support/moduleMutation';

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NATIVE_SOURCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SHARED = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const MOC = 'kf:knowledge/shared/hubs/moc-index.md';
const ROADMAP = 'kf:knowledge/shared/roadmap.md';
const PLAN = 'kf:knowledge/projects/x/plan.md';
const CATEGORIES = ['kf:archive', 'kf:project', 'kf:shared'];
const DEFAULT_FILTER = normalizeKnowledgeFilter(['docs'], ['kf:project', 'kf:shared']);

const KEY = crypto.randomBytes(32).toString('base64');
const ASSERTION_KEY = (crypto.generateKeyPairSync('ed25519').privateKey
  .export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

let currentDescriptor: Record<string, unknown>;
let currentVersion: number;
let sourceRow: Record<string, unknown>;

const v2Block = (extra: Record<string, unknown> = {}) => ({
  options: [], knowledgeSource: { classes: [{ key: 'documents', content: 'mixed' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: CATEGORIES, archiveCategories: ['kf:archive'], ...extra },
});
const VAULT_NOTES = { protocol_version: 1, links: true, list: true };

beforeEach(async () => {
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: KEY });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
  delete process.env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS;
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: ASSERTION_KEY });
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'brain/core': { bearer: 'core-to-brain-fixture-token' } });
  resetKnowledgeHandleKeysetCache();
  currentDescriptor = v2Block({ notes: VAULT_NOTES });
  currentVersion = 3;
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
    if (text.includes('FROM services s')) {
      if (String(p[0]) === SOURCE) return { rows: [{ ...sourceRow, current_descriptor_version: currentVersion, descriptor: currentDescriptor }] };
      if (String(p[0]) === NATIVE_SOURCE) return { rows: [{ ...sourceRow, id: NATIVE_SOURCE, slug: 'native', current_descriptor_version: 1, descriptor: v2Block({ notes: { protocol_version: 1, neighbourhood: true } }) }] };
      return { rows: [] };
    }
    if (text.includes('SELECT descriptor FROM service_descriptor_versions')) {
      return { rows: [{ descriptor: String(p[0]) === SOURCE && Number(p[1]) === currentVersion ? currentDescriptor : v2Block() }] };
    }
    if (text.includes('INSERT INTO knowledge_assertion_jti')) return { rows: [{ jti: String(p[0]) }] };
    return { rows: [] };
  });
  const repo = await import('../services/AuthorizationRepository');
  jest.spyOn(repo.authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  (dialKnowledgeSource as jest.Mock).mockReset();
});

const request = (account = ACCOUNT) => ({
  principal: { id: account, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
  userId: account, credentialId: 'cred-1', scopes: ['knowledge-contents:read'],
  authorizationActor: { principalId: account, handle: account, role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
}) as never;

const list = (input: Record<string, unknown>, account = ACCOUNT) => executeKnowledgeNotesList(request(account), { sourceId: SOURCE, ...input } as never, { issuer: 'https://board.example/api' });
const note = (ref: string, compartment = SHARED, category = 'kf:shared', extra: Record<string, unknown> = {}) => ({
  ref, title: `title of ${ref.slice(ref.lastIndexOf('/') + 1)}`, contentKind: 'docs', category, compartment: { id: compartment, label: 'Knowledge Fabric: shared' }, snippet: 'the first line', ...extra,
});
const listPage = (changes: Record<string, unknown> = {}) => ({
  protocol_version: 2, status: 'list',
  notes: [note(MOC, SHARED, 'kf:shared', { title: 'Topic hub', snippet: '' }), note(ROADMAP), note(PLAN, PROJECT, 'kf:project')],
  truncated: false, retrieval: { status: 'complete', reasons: [] },
  ...changes,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => note(`kf:knowledge/shared/n${String(i).padStart(2, '0')}.md`));
function sourceAnswers(body: unknown, status = 200): void {
  (dialKnowledgeSource as jest.Mock).mockResolvedValue({ ok: true, status, headers: {}, body: JSON.stringify(body), peerAddress: '93.184.216.34' });
}
const sent = (index = 0) => {
  const call = (dialKnowledgeSource as jest.Mock).mock.calls[index][0] as { url: string; body: string };
  return { url: call.url, body: JSON.parse(call.body) as Record<string, unknown> };
};
/** The answer with every sealed token opened (minus its mint time) and the audit reference dropped. */
function opened(answer: unknown): unknown {
  return JSON.parse(JSON.stringify(answer, (key, value) => {
    if (key === 'auditRef') return undefined;
    if ((key === 'handle' || key === 'after') && typeof value === 'string') {
      const { iat: _iat, ...restOfToken } = unsealKnowledgeHandle(value, key === 'after' ? 'list' : undefined);
      return restOfToken;
    }
    return value;
  }));
}
/** A source cursor uses RelayBrain's title/path shape and a marker outside the base64url alphabet. */
const SOURCE_CURSOR_MARKER = '[notes-list-cursor-fixture]';
const SOURCE_CURSOR_TITLE = `title of n23${SOURCE_CURSOR_MARKER}.md`;
const SOURCE_CURSOR_REF = `kf:knowledge/shared/n23${SOURCE_CURSOR_MARKER}.md`;
const SOURCE_CURSOR = JSON.stringify([SOURCE_CURSOR_TITLE, SOURCE_CURSOR_REF]);

function expectNoSourceCursorLeak(text: string): void {
  for (const value of [SOURCE_CURSOR_MARKER, SOURCE_CURSOR_TITLE, SOURCE_CURSOR_REF, SOURCE_CURSOR]) {
    expect(text).not.toContain(value);
  }
}

describe('the note list relay', () => {
  it('dials the source\'s list read with the default filter and the order, and releases every note as a sealed handle', async () => {
    sourceAnswers(listPage());
    const outcome = await list({});
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    expect(sent().url).toBe('https://brain.example.com/knowledge/notes/list');
    const body = sent().body;
    expect(Object.keys(body).sort()).toEqual(['assertion', 'filter', 'order', 'protocol_version']);
    // The default scope: notes are docs; the source's categories minus the archive it declares.
    expect(body).toMatchObject({ protocol_version: 2, filter: DEFAULT_FILTER, order: 'title' });
    const text = JSON.stringify(outcome);
    for (const ref of [MOC, ROADMAP, PLAN]) expect(text).not.toContain(ref);
    expect(outcome.notes.map((n) => [unsealKnowledgeHandle(n.handle).r, unsealKnowledgeHandle(n.handle).c, n.title, n.category, n.snippet]))
      .toEqual([[MOC, SHARED, 'Topic hub', 'kf:shared', ''], [ROADMAP, SHARED, 'title of roadmap.md', 'kf:shared', 'the first line'], [PLAN, PROJECT, 'title of plan.md', 'kf:project', 'the first line']]);
    // Each handle is pinned to the source's current version and the list's filter, so the get and links reads open it.
    expect(unsealKnowledgeHandle(outcome.notes[1].handle)).toMatchObject({ v: 2, s: SOURCE, dv: 3, f: DEFAULT_FILTER });
    expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'notes', 'ok', 'protocol_version', 'retrieval', 'sourceId', 'status', 'truncated']);
    // Slice N1: the note's id sits beside its handle.
    expect(Object.keys(outcome.notes[0])).toEqual(['handle', 'noteId', 'title', 'contentKind', 'category', 'compartment', 'snippet']);
  });

  it('sends exactly the narrowing given: compartment, category, type and order', async () => {
    sourceAnswers(listPage({ notes: [note(PLAN, PROJECT, 'kf:project')] }));
    const outcome = await list({ compartment: PROJECT, category: 'kf:project', type: 'moc', order: 'path' });
    expect(outcome.ok).toBe(true);
    expect(sent().body).toMatchObject({ compartment_id: PROJECT, note_type: 'moc', order: 'path', filter: normalizeKnowledgeFilter(['docs'], ['kf:project']) });
    expect(Object.keys(sent().body).sort()).toEqual(['assertion', 'compartment_id', 'filter', 'note_type', 'order', 'protocol_version']);
  });

  it('relays the source\'s answer and adds nothing: its order, its partial state, no count; the core never lists or reads a note', async () => {
    // The source's order is not the core's to change (a hub sorts as "Topic hub" for a reader who is not full).
    const reversed = listPage({ notes: [note(PLAN, PROJECT, 'kf:project'), note(ROADMAP)], retrieval: { status: 'partial', reasons: ['ingest-stale'] } });
    sourceAnswers(reversed);
    const outcome = await list({});
    if (!outcome.ok) throw new Error('refused');
    expect(outcome.notes.map((n) => unsealKnowledgeHandle(n.handle).r)).toEqual([PLAN, ROADMAP]);
    expect(outcome.retrieval).toEqual({ status: 'partial', reasons: ['ingest-stale'] });
    expect(JSON.stringify(outcome)).not.toMatch(/"(count|total|hidden|omitted)"/);
    expect(dialKnowledgeSource as jest.Mock).toHaveBeenCalledTimes(1);
    expect(readShippedSource('services/KnowledgeNotesListExecutor.ts')).not.toMatch(/knowledge-queries|executeKnowledgeQuery|executeKnowledgeGet|\.sort\(/);
  });

  it('the order is title or path, never "updated" (v6 item e); the caller\'s other input is checked before anything is dialled', async () => {
    for (const [input, refused] of [
      [{ order: 'updated' }, 'invalid_order'],
      [{ order: ['title', 'path'] }, 'invalid_order'],
      [{ type: 'moc<script>' }, 'invalid_type'],
      [{ type: 'x'.repeat(65) }, 'invalid_type'],
      [{ compartment: 'shared' }, 'invalid_compartment'],
      [{ category: 'Not A Category' }, 'invalid_category'],
      [{ sourceId: 'brain' }, 'invalid_source_id'],
      [{ sourceId: [SOURCE] }, 'invalid_source_id'],
      [{ after: 'garbage' }, 'invalid_cursor'],
    ] as Array<[Record<string, unknown>, string]>) {
      (dialKnowledgeSource as jest.Mock).mockClear();
      expect(await list(input)).toMatchObject({ ok: false, refused, code: refused });
      expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    }
  });

  it('a category the source does not declare now is refused after the arms, never dialled; a hidden source refuses first', async () => {
    expect(await list({ category: 'kf:sources' })).toMatchObject({ ok: false, refused: 'invalid_category' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // E869: an archive category is refused like an unknown one (the archive takes the search's opt-in; the list has none).
    expect(await list({ category: 'kf:archive' })).toMatchObject({ ok: false, refused: 'invalid_category' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // A current category is asked exactly.
    sourceAnswers(listPage({ notes: [] }));
    expect(await list({ category: 'kf:shared' })).toMatchObject({ ok: true });
    expect(sent().body.filter).toEqual(normalizeKnowledgeFilter(['docs'], ['kf:shared']));
    // For a source the caller cannot query, the category is never looked at: the one concealed refusal.
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    expect(await list({ category: 'kf:sources' })).toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
  });

  it('a source the caller cannot query and one that does not exist are one concealed refusal, never dialled; a refusing source is concealed the same way', async () => {
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    const hidden = await list({});
    const absent = await list({ sourceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    for (const outcome of [hidden, absent]) expect(outcome).toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
    const { auditRef: _a, ...hiddenRest } = hidden as unknown as Record<string, unknown>;
    const { auditRef: _b, ...absentRest } = absent as unknown as Record<string, unknown>;
    expect(hiddenRest).toEqual(absentRest);
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
    sourceAnswers({ error: 'refused' }, 403);
    expect(await list({})).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'refused' });
    expect(await list({})).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
  });

  it('a source whose link index is not present answers not_available_yet: named, nothing released; any other refusal shape is concealed', async () => {
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
    const outcome = await list({});
    expect(outcome).toMatchObject({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
    expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'code', 'ok', 'refused']);
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet', count: 3 });
    expect(await list({})).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
  });

  it('transport and outages are named and release nothing', async () => {
    sourceAnswers({ error: 'unavailable' }, 503);
    expect(await list({})).toMatchObject({ ok: false, refused: 'source_unavailable' });
    (dialKnowledgeSource as jest.Mock).mockResolvedValue({ ok: false, failure: 'timedOut' });
    expect(await list({})).toMatchObject({ ok: false, refused: 'source_timed_out' });
    (dialKnowledgeSource as jest.Mock).mockResolvedValue({ ok: true, status: 200, headers: {}, body: 'not json', peerAddress: '93.184.216.34' });
    expect(await list({})).toMatchObject({ ok: false, refused: 'source_protocol_error' });
  });

  it('a hidden note and an absent one are one state: the source leaves both out, and the core\'s answers are byte-equal', async () => {
    // RelayBrain's answer with a hidden project-X note is the answer without it (design v5 section 2.2; RelayBrain's
    // own suites and the real-process double measure that half). The core adds nothing that could tell them apart:
    // no count, no marker, the same cursor and the same order.
    const answer = listPage({ notes: [note(ROADMAP)], truncated: true, after: SOURCE_CURSOR });
    sourceAnswers(answer);
    const withHidden = await list({});
    sourceAnswers(answer);
    const without = await list({});
    expect(opened(withHidden)).toEqual(opened(without));
  });

  it('two callers given the same page get the same notes; only the cursor binding and the note ids differ (both are the caller\'s)', async () => {
    const answer = listPage({ truncated: true, after: SOURCE_CURSOR });
    sourceAnswers(answer);
    const first = opened(await list({}, ACCOUNT)) as Record<string, unknown>;
    sourceAnswers(answer);
    const second = opened(await list({}, OTHER)) as Record<string, unknown>;
    // Slice N1 (stable note id design v2, Q1 A): one note gives each principal its own id.
    const ids = (page: Record<string, unknown>) => (page.notes as Array<Record<string, unknown>>).map((n) => n.noteId);
    const withoutIds = (page: Record<string, unknown>) => (page.notes as Array<Record<string, unknown>>).map(({ noteId: _id, ...rest }) => rest);
    expect(withoutIds(first)).toEqual(withoutIds(second));
    ids(first).forEach((id, i) => expect(id).not.toEqual(ids(second)[i]));
    const { b: firstBinding, ...firstCursor } = first.after as Record<string, unknown>;
    const { b: secondBinding, ...secondCursor } = second.after as Record<string, unknown>;
    expect(firstCursor).toEqual(secondCursor);
    expect(firstBinding).not.toEqual(secondBinding);
  });
});

describe('the list cursor', () => {
  async function firstCursor(input: Record<string, unknown> = {}, account = ACCOUNT): Promise<string> {
    sourceAnswers(listPage({ notes: many(24), truncated: true, after: SOURCE_CURSOR }));
    const first = await list(input, account);
    if (!first.ok || !first.after) throw new Error('no cursor');
    (dialKnowledgeSource as jest.Mock).mockClear();
    return first.after;
  }

  it('is sealed in its own domain, opaque, and sends the raw cursor only to the source', async () => {
    const after = await firstCursor();
    expectNoSourceCursorLeak(after);
    expect(unsealKnowledgeHandle(after, 'list')).toMatchObject({
      v: 2, s: SOURCE, dv: 3, c: '', r: '', f: DEFAULT_FILTER, fh: knowledgeFilterHash(DEFAULT_FILTER), domain: 'list', a: SOURCE_CURSOR,
      b: knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title' }),
    });
    sourceAnswers(listPage({ notes: [] }));
    expect((await list({ after })).ok).toBe(true);
    expect(sent().body.after).toBe(SOURCE_CURSOR);
  });

  it('detects leaked fixture cursor data even inside a serialized response', () => {
    for (const value of [SOURCE_CURSOR_MARKER, SOURCE_CURSOR_TITLE, SOURCE_CURSOR_REF, SOURCE_CURSOR]) {
      expect(() => expectNoSourceCursorLeak(JSON.stringify({ after: value }))).toThrow();
    }
  });

  it('continues nothing for another list, filter, order, type, compartment or caller; nothing is dialled', async () => {
    const after = await firstCursor();
    for (const [input, account] of [
      [{ order: 'path' }, ACCOUNT],
      [{ type: 'moc' }, ACCOUNT],
      [{ compartment: SHARED }, ACCOUNT],
      [{ category: 'kf:shared' }, ACCOUNT],
      [{}, OTHER],
    ] as Array<[Record<string, unknown>, string]>) {
      expect(await list({ ...input, after }, account)).toMatchObject({ ok: false, refused: 'invalid_cursor', code: 'invalid_cursor' });
    }
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a cursor of the native source continues nothing on the vault source, and the vault\'s nothing on the native one', async () => {
    const vaultCursor = await firstCursor();
    const nativeCursor = sealKnowledgeHandle({ s: NATIVE_SOURCE, dv: 1, c: '', r: '', f: DEFAULT_FILTER, domain: 'list', a: '["a","note/' + '1'.repeat(32) + '"]', b: knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title' }) });
    expect(await list({ after: nativeCursor })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await list({ sourceId: NATIVE_SOURCE, after: vaultCursor })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('a handle, a links or neighbourhood cursor, a tampered or a forged cursor continue nothing', async () => {
    const after = await firstCursor();
    const handle = sealKnowledgeHandle({ s: SOURCE, dv: 3, c: SHARED, r: ROADMAP, f: DEFAULT_FILTER });
    const linksCursor = sealKnowledgeHandle({ s: SOURCE, dv: 3, c: SHARED, r: ROADMAP, f: DEFAULT_FILTER, domain: 'links', a: 'o:1' });
    const neighbourhoodCursor = sealKnowledgeHandle({ s: SOURCE, dv: 3, c: SHARED, r: ROADMAP, f: DEFAULT_FILTER, domain: 'neighbourhood', a: '1:kf:x' });
    const [body, kid] = after.split('.');
    const bytes = Buffer.from(body, 'base64url');
    bytes[bytes.length - 1] ^= 1;
    const tampered = `${bytes.toString('base64url')}.${kid}`;
    // A cursor sealed under another key with this key's id fails authentication.
    const otherKey = crypto.randomBytes(32).toString('base64');
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: otherKey });
    resetKnowledgeHandleKeysetCache();
    const forged = sealKnowledgeHandle({ s: SOURCE, dv: 3, c: '', r: '', f: DEFAULT_FILTER, domain: 'list', a: SOURCE_CURSOR, b: knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title' }) });
    process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: KEY });
    resetKnowledgeHandleKeysetCache();
    for (const cursor of [handle, linksCursor, neighbourhoodCursor, tampered, forged, `${after}x`, '', 7]) {
      expect(await list({ after: cursor })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    }
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // And a list cursor is not a handle anywhere else: the links read refuses it as a handle.
    const asHandle = await executeKnowledgeLinks(request(), { handle: after } as never, { issuer: 'https://board.example/api' });
    expect(asHandle).toMatchObject({ ok: false, refused: 'handle_tampered' });
  });

  it('a cursor of an earlier descriptor version or a changed default filter continues nothing, after the arms and before the dial', async () => {
    const after = await firstCursor();
    currentVersion = 4;
    expect(await list({ after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    currentVersion = 3;
    currentDescriptor = v2Block({ notes: VAULT_NOTES, archiveCategories: [] });
    expect(await list({ after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('the cursor advances even when every confirm read on a page refused: an empty truncated page relays its cursor', async () => {
    sourceAnswers(listPage({ notes: [], truncated: true, after: SOURCE_CURSOR, retrieval: { status: 'partial', reasons: ['ingest-stale'] } }));
    const outcome = await list({});
    if (!outcome.ok) throw new Error('refused');
    expect(outcome.notes).toEqual([]);
    expect(outcome.truncated).toBe(true);
    expect(unsealKnowledgeHandle(outcome.after!, 'list').a).toBe(SOURCE_CURSOR);
  });
});

describe('the source answer is validated before anything is sealed', () => {
  const valid = (answer: Record<string, unknown>, compartment?: string, filter = DEFAULT_FILTER) => validateNotesListAnswer(answer, filter, CATEGORIES, compartment);

  it('accepts a page of 24 notes and refuses 25 before release', async () => {
    expect(KNOWLEDGE_NOTES_LIST_PAGE).toBe(24);
    expect(valid(listPage({ notes: many(24) }))).not.toBeNull();
    expect(valid(listPage({ notes: many(25) }))).toBeNull();
    sourceAnswers(listPage({ notes: many(25) }));
    const forged = await list({});
    expect(forged).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(forged)).not.toMatch(/kf:|n24|title of/);
  });

  it('refuses every hostile or malformed variant as a protocol error', () => {
    expect(valid(listPage())).not.toBeNull();
    expect(valid(listPage({ truncated: true, after: SOURCE_CURSOR, retrieval: { status: 'partial', reasons: ['deadline', 'store-unavailable', 'acl-stale', 'ingest-stale'] } }))).not.toBeNull();
    const notes = listPage().notes as Array<Record<string, unknown>>;
    for (const change of [
      { extra: 1 },
      { count: 3 },
      { total: 30 },
      { status: 'links' },
      { protocol_version: 1 },
      { start: note(ROADMAP) },
      { notes: [{ ...notes[1], raw: 'roadmap' }] },
      { notes: [{ ...notes[1], summary: 'hub summary' }] },
      { notes: [{ ...notes[1], members: 5 }] },
      { notes: [{ ...notes[1], degree: 7 }] },
      { notes: [{ ...notes[1], aliases: ['x'] }] },
      { notes: [{ ...notes[1], contentKind: 'code' }] },
      { notes: [{ ...notes[1], category: 'topic:general' }] },
      { notes: [notes[1], notes[1]] },
      { notes: [notes[1], { ...notes[2], ref: 'note/' + '1'.repeat(32) }] },
      { notes: [{ ...notes[1], ref: 'note/' + '1'.repeat(32) }, notes[1]] },
      { notes: [{ ...notes[1], ref: 'kf:a`b' }] },
      { notes: [{ ...notes[1], title: 7 }] },
      { notes: [{ ...notes[1], title: 'x'.repeat(513) }] },
      { notes: [{ ...notes[1], snippet: 'x'.repeat(381) }] },
      { notes: [{ ...notes[1], snippet: { html: '<b>' } }] },
      { notes: [{ ...notes[1], compartment: { id: 'shared' } }] },
      { notes: [{ ...notes[1], compartment: { id: SHARED, label: 'x'.repeat(129) } }] },
      { notes: [{ ...notes[1], compartment: { id: SHARED, owner: 'someone' } }] },
      { notes: 'none' },
      { truncated: 'yes' },
      { truncated: true },
      { truncated: true, after: 'x'.repeat(2049) },
      { truncated: true, after: 'tab\there' },
      { truncated: true, after: 'café' },
      { truncated: true, after: 7 },
      { after: SOURCE_CURSOR },
      { retrieval: { status: 'partial', reasons: ['hidden-notes'] } },
      { retrieval: { status: 'complete', reasons: ['deadline'] } },
    ]) expect(valid(listPage(change))).toBeNull();
    // Bounds that hold: a title of 512 characters (astral ones counted once), a snippet of 380, a cursor of 2048.
    expect(valid(listPage({ notes: [{ ...notes[1], title: '😀'.repeat(512), snippet: 'é'.repeat(380) }] }))).not.toBeNull();
    expect(valid(listPage({ truncated: true, after: 'x'.repeat(2048) }))).not.toBeNull();
    // Markup in the source's text is not a protocol error: it is text, and every plane shows it as text.
    expect(valid(listPage({ notes: [{ ...notes[1], title: '<img src=x onerror=alert(1)>', snippet: '<script>alert(2)</script>' }] }))).not.toBeNull();
  });

  it('honours the caller\'s compartment and category narrowing', () => {
    expect(valid(listPage(), PROJECT)).toBeNull();
    expect(valid(listPage({ notes: [note(PLAN, PROJECT, 'kf:project')] }), PROJECT)).not.toBeNull();
    const shared = normalizeKnowledgeFilter(['docs'], ['kf:shared']);
    expect(valid(listPage(), undefined, shared)).toBeNull();
    expect(valid(listPage({ notes: [note(ROADMAP)] }), undefined, shared)).not.toBeNull();
  });

  it('the default filter is the source\'s categories minus its archive; a named category must be declared now', () => {
    expect(knowledgeNotesListFilter({ categories: CATEGORIES, archiveCategories: ['kf:archive'] }, undefined)).toEqual(DEFAULT_FILTER);
    expect(knowledgeNotesListFilter({ categories: CATEGORIES }, undefined)).toEqual(normalizeKnowledgeFilter(['docs']));
    expect(knowledgeNotesListFilter({ categories: ['kf:archive'], archiveCategories: ['kf:archive'] }, undefined)).toBe('not_supported');
    expect(knowledgeNotesListFilter({ categories: CATEGORIES, archiveCategories: ['kf:archive'] }, 'kf:archive')).toBe('invalid_category');
    expect(knowledgeNotesListFilter({ categories: CATEGORIES }, 'kf:archive')).toEqual(normalizeKnowledgeFilter(['docs'], ['kf:archive']));
    expect(knowledgeNotesListFilter({ categories: CATEGORIES, archiveCategories: ['kf:archive'] }, 'kf:sources')).toBe('invalid_category');
  });
});

describe('every descriptor combination: each read follows its own flag; the native store is unchanged', () => {
  const linksPage = () => ({
    protocol_version: 2, status: 'links', start: { ...note(ROADMAP), snippet: undefined }, links: [], truncated: false, retrieval: { status: 'complete', reasons: [] },
  });
  it.each([
    ['none', undefined, { list: false, links: false, neighbourhood: false }],
    ['list only', { protocol_version: 1, list: true }, { list: true, links: false, neighbourhood: false }],
    ['links only', { protocol_version: 1, links: true }, { list: false, links: true, neighbourhood: false }],
    ['links and list (the vault source)', { protocol_version: 1, links: true, list: true }, { list: true, links: true, neighbourhood: false }],
    ['all three', { protocol_version: 1, neighbourhood: true, links: true, list: true }, { list: true, links: true, neighbourhood: true }],
    ['neighbourhood only (the native store)', { protocol_version: 1, neighbourhood: true }, { list: false, links: false, neighbourhood: true }],
  ])('%s', async (_label, notes, dials) => {
    currentDescriptor = notes ? v2Block({ notes }) : v2Block();
    const handle = sealKnowledgeHandle({ s: SOURCE, dv: 3, c: SHARED, r: ROADMAP, f: DEFAULT_FILTER });
    for (const read of ['list', 'links', 'neighbourhood'] as const) {
      (dialKnowledgeSource as jest.Mock).mockClear();
      if (read === 'list') sourceAnswers(listPage());
      else if (read === 'links') sourceAnswers(JSON.parse(JSON.stringify(linksPage())));
      else sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
      const outcome = read === 'list'
        ? await list({})
        : read === 'links'
          ? await executeKnowledgeLinks(request(), { handle } as never, { issuer: 'https://board.example/api' })
          : await executeKnowledgeNeighbourhood(request(), { handle } as never, { issuer: 'https://board.example/api' });
      if (dials[read]) {
        expect((dialKnowledgeSource as jest.Mock).mock.calls.map(([call]) => (call as { url: string }).url)).toEqual([`https://brain.example.com/knowledge/notes/${read}`]);
        expect(outcome).toMatchObject(read === 'neighbourhood' ? { ok: false, refused: 'not_available_yet' } : { ok: true });
      } else {
        expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({ ok: false, refused: 'not_supported', code: 'not_supported' });
      }
    }
  });

  it('the native store (a source declaring the neighbourhood only) answers not_supported to a list, before any dial', async () => {
    expect(await list({ sourceId: NATIVE_SOURCE })).toMatchObject({ ok: false, refused: 'not_supported' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('dials only in asserted mode, on a known path, for a v2 dynamic-opaque current version', async () => {
    for (const change of [
      () => { sourceRow.knowledge_claims_mode = 'none'; },
      () => { sourceRow.knowledge_get_endpoint = 'https://brain.example.com/other'; },
    ]) {
      sourceRow.knowledge_claims_mode = 'asserted';
      sourceRow.knowledge_get_endpoint = 'https://brain.example.com/knowledge/get';
      change();
      (dialKnowledgeSource as jest.Mock).mockClear();
      expect(await list({})).toMatchObject({ ok: false, refused: 'not_supported' });
      expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    }
    sourceRow.knowledge_claims_mode = 'asserted';
    sourceRow.knowledge_get_endpoint = 'https://brain.example.com/knowledge/get';
    currentDescriptor = { options: [], knowledgeSource: { ...v2Block().knowledgeSource, compartment_mode: 'declared', notes: VAULT_NOTES } };
    expect(await list({})).toMatchObject({ ok: false, refused: 'not_authorized', code: 'refused' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });
});


describe('KV-G6b: overview cluster grouping (`group`), pre-G6a fallback, concealment & restored v5 §11 cluster mutants', () => {
  const GROUP_COMPARTMENT = '33333333-3333-4333-8333-333333333333';
  const mocCluster = (idx: number, compartment: string | null = SHARED) => ({
    clusterId: `cluster:moc:${crypto.createHash('sha256').update(`moc-${idx}`).digest('hex').slice(0, 24)}`,
    kind: 'moc' as const,
    label: `Topic Map ${idx}`,
    category: 'kf:shared',
    compartment,
  });

  it('validates `group` before dialling and binds cursors across ungrouped and grouped reads', async () => {
    for (const bad of ['', 'updated', 'MOC', 'author', 12, ['moc']]) {
      expect(await list({ group: bad })).toMatchObject({ ok: false, refused: 'invalid_group', code: 'invalid_group' });
    }
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();

    // Ungrouped binding remains byte-identical; grouped bindings never collide across group values or ungrouped lists.
    const ungroupedHash = knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title' });
    const mocHash = knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title', group: 'moc' });
    const compHash = knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title', group: 'compartment' });
    const catHash = knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title', group: 'category' });
    expect(new Set([ungroupedHash, mocHash, compHash, catHash]).size).toBe(4);

    sourceAnswers(listPage({
      clusters: [mocCluster(1)],
      truncatedClusters: false,
      notes: [note(MOC, SHARED, 'kf:shared', { title: 'Topic hub', snippet: '' })],
      truncated: true,
      after: SOURCE_CURSOR,
    }));
    const first = await list({ group: 'moc' });
    if (!first.ok || !first.after) throw new Error('expected grouped page cursor');
    expect(sent(0).body).toMatchObject({ group: 'moc', order: 'title', protocol_version: 2 });

    // Replaying the `group=moc` cursor without `group` or under another `group` refuses before any dial!
    (dialKnowledgeSource as jest.Mock).mockClear();
    expect(await list({ after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor', code: 'invalid_cursor' });
    expect(await list({ group: 'compartment', after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor', code: 'invalid_cursor' });
    expect(await list({ group: 'category', after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor', code: 'invalid_cursor' });
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('relays up to 60 synthetic clusters + up to 24 sealed notes across compartment, category and moc groupings', async () => {
    // 1. group=compartment (60 clusters, truncatedClusters: true, 0 notes)
    const sixtyCompartments = Array.from({ length: KNOWLEDGE_NOTES_CLUSTER_CAP }, (_, i) => {
      const id = `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`;
      return { clusterId: `cluster:compartment:${id}`, kind: 'compartment', label: `Area ${i + 1}`, category: null, compartment: id };
    });
    sourceAnswers({
      protocol_version: 2,
      status: 'list',
      clusters: sixtyCompartments,
      truncatedClusters: true,
      notes: [],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    });
    const compOut = await list({ group: 'compartment' });
    expect(compOut).toMatchObject({
      ok: true,
      clusters: sixtyCompartments,
      truncatedClusters: true,
      notes: [],
      truncated: false,
    });

    // 2. group=category
    const catClusters = [
      { clusterId: 'cluster:category:kf:shared', kind: 'category', label: 'Shared docs', category: 'kf:shared', compartment: null },
      { clusterId: 'cluster:category:kf:project', kind: 'category', label: 'Project docs', category: 'kf:project', compartment: null },
    ];
    sourceAnswers({
      protocol_version: 2,
      status: 'list',
      clusters: catClusters,
      truncatedClusters: false,
      notes: [],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    });
    const catOut = await list({ group: 'category' });
    expect(catOut).toMatchObject({ ok: true, clusters: catClusters, truncatedClusters: false, notes: [] });

    // 3. group=moc (clusters + 24 released notes with sealed handles and E918 noteIds)
    const twentyFourMocs = many(KNOWLEDGE_NOTES_LIST_PAGE);
    sourceAnswers({
      protocol_version: 2,
      status: 'list',
      clusters: [mocCluster(1), mocCluster(2, PROJECT)],
      truncatedClusters: false,
      notes: twentyFourMocs,
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    });
    const mocOut = await list({ group: 'moc' });
    if (!mocOut.ok) throw new Error(`refused ${mocOut.refused}`);
    expect(mocOut.clusters).toHaveLength(2);
    expect(mocOut.notes).toHaveLength(24);
    for (const c of mocOut.clusters ?? []) {
      expect(c.clusterId.startsWith('cluster:moc:')).toBe(true);
      expect(Object.keys(c)).not.toContain('handle');
      expect(Object.keys(c)).not.toContain('ref');
      expect(Object.keys(c)).not.toContain('noteId');
    }
    for (const n of mocOut.notes) {
      expect(n.noteId).toMatch(/^nid1_[A-Za-z0-9_-]{22}$/);
    }
  });

  it('CHECK-v2 Note 2: maps pre-G6a RelayBrain 400 invalid_request to source_protocol_error while keeping 503 source_unavailable', async () => {
    sourceAnswers({ error: 'invalid_request' }, 400);
    expect(await list({ group: 'compartment' })).toMatchObject({
      ok: false,
      refused: 'source_protocol_error',
      code: 'source_protocol_error',
    });

    sourceAnswers({ error: 'unavailable' }, 503);
    expect(await list({ group: 'compartment' })).toMatchObject({
      ok: false,
      refused: 'source_unavailable',
      code: 'source_unavailable',
    });
  });

  it('conceals hidden Project and hidden Group compartments identically across grouped answers', async () => {
    // Source omits both hidden Project (PROJECT) and hidden Group (GROUP_COMPARTMENT) clusters/notes for an outsider:
    // the core adds no count, no marker and no difference.
    const visibleAnswer = {
      protocol_version: 2,
      status: 'list',
      clusters: [{ clusterId: `cluster:compartment:${SHARED}`, kind: 'compartment', label: 'Shared', category: null, compartment: SHARED }],
      truncatedClusters: false,
      notes: [],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    };
    sourceAnswers(visibleAnswer);
    const withHiddenProjectAndGroup = await list({ group: 'compartment' });
    sourceAnswers(visibleAnswer);
    const withoutHidden = await list({ group: 'compartment' });
    expect(opened(withHiddenProjectAndGroup)).toEqual(opened(withoutHidden));
    expect(JSON.stringify(withHiddenProjectAndGroup)).not.toContain(PROJECT);
    expect(JSON.stringify(withHiddenProjectAndGroup)).not.toContain(GROUP_COMPARTMENT);
  });

  it('rejects all hostile/malformed cluster envelopes (v5 §11 & CHECK-v2 Note 3) and kills 100% of cluster validation mutants', async () => {
    const validCluster = mocCluster(1);
    const baseGrouped = {
      protocol_version: 2,
      status: 'list',
      clusters: [validCluster],
      truncatedClusters: false,
      notes: [],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    };

    // Baseline passes on shipped validator
    expect(validateNotesListAnswer(baseGrouped, DEFAULT_FILTER, CATEGORIES, undefined, 'moc')).not.toBeNull();

    const badCases: Array<[string, Record<string, unknown>, string | undefined, 'compartment' | 'category' | 'moc' | undefined]> = [
      ['> 60 clusters', { ...baseGrouped, clusters: Array.from({ length: 61 }, (_, i) => mocCluster(i)) }, undefined, 'moc'],
      ['clusters sent when group omitted', baseGrouped, undefined, undefined],
      ['truncatedClusters sent when group omitted', { protocol_version: 2, status: 'list', notes: [], truncated: false, truncatedClusters: false, retrieval: { status: 'complete', reasons: [] } }, undefined, undefined],
      ['clusters missing when group present', { protocol_version: 2, status: 'list', notes: [], truncated: false, retrieval: { status: 'complete', reasons: [] } }, undefined, 'moc'],
      ['cluster carries sealed handle', { ...baseGrouped, clusters: [{ ...validCluster, handle: 'kh.forged' }] }, undefined, 'moc'],
      ['cluster carries raw ref', { ...baseGrouped, clusters: [{ ...validCluster, ref: MOC }] }, undefined, 'moc'],
      ['cluster carries noteId', { ...baseGrouped, clusters: [{ ...validCluster, noteId: 'nid1_AAAAAAAAAAAAAAAAAAAAAA' }] }, undefined, 'moc'],
      ['cluster carries count/degree', { ...baseGrouped, clusters: [{ ...validCluster, count: 12 }] }, undefined, 'moc'],
      ['path-derived MOC clusterId (slash)', { ...baseGrouped, clusters: [{ ...validCluster, clusterId: 'cluster:moc:knowledge/shared/index.md' }] }, undefined, 'moc'],
      ['path-derived MOC clusterId (stem)', { ...baseGrouped, clusters: [{ ...validCluster, clusterId: 'cluster:moc:project-alpha-roadmap' }] }, undefined, 'moc'],
      ['overlong clusterId (> 200)', { ...baseGrouped, clusters: [{ ...validCluster, clusterId: 'cluster:moc:' + 'a'.repeat(195) }] }, undefined, 'moc'],
      ['empty cluster label', { ...baseGrouped, clusters: [{ ...validCluster, label: '   ' }] }, undefined, 'moc'],
      ['overlong cluster label (> 200)', { ...baseGrouped, clusters: [{ ...validCluster, label: 'L'.repeat(201) }] }, undefined, 'moc'],
      ['duplicate clusterId', { ...baseGrouped, clusters: [validCluster, validCluster] }, undefined, 'moc'],
      ['archive category on cluster', { ...baseGrouped, clusters: [{ ...validCluster, category: 'kf:archive' }] }, undefined, 'moc'],
      ['foreign compartment when caller narrowed compartment', { ...baseGrouped, clusters: [{ ...validCluster, compartment: PROJECT }] }, SHARED, 'moc'],
    ];

    for (const [label, candidate, comp, grp] of badCases) {
      expect({ label, out: validateNotesListAnswer(candidate, DEFAULT_FILTER, CATEGORIES, comp, grp) }).toEqual({ label, out: null });
    }

    // Programmatic source-mutation drill (`loadMutatedModule` over shipped `services/KnowledgeNotesListExecutor.ts` & `KnowledgeNotesRelay.ts`):
    // Every single mutant MUST be killed by our assertions above!
    type ExecutorMod = typeof import('../services/KnowledgeNotesListExecutor');
    const executorMutants: Array<{
      name: string;
      mutations: Array<{ find: string; replace: string }>;
      probe: (m: ExecutorMod) => boolean;
    }> = [
      {
        name: 'M1: allow > 60 clusters',
        mutations: [{
          find: 'export const KNOWLEDGE_NOTES_CLUSTER_CAP = 60;',
          replace: 'export const KNOWLEDGE_NOTES_CLUSTER_CAP = 61;',
        }],
        probe: (m) => m.validateNotesListAnswer({ ...baseGrouped, clusters: Array.from({ length: 61 }, (_, i) => mocCluster(i)) }, DEFAULT_FILTER, CATEGORIES, undefined, 'moc') === null,
      },
      {
        name: 'M2: allow handle/ref/count on cluster items',
        mutations: [{
          find: "const CLUSTER_KEYS = ['clusterId', 'kind', 'label', 'category', 'compartment', 'noteCount', 'documentCount', 'mocCount'] as const;",
          replace: "const CLUSTER_KEYS = ['clusterId', 'kind', 'label', 'category', 'compartment', 'noteCount', 'documentCount', 'mocCount', 'handle', 'ref', 'count'] as const;",
        }],
        probe: (m) =>
          m.validateOverviewCluster({ ...validCluster, handle: 'kh.x' }, 'moc', DEFAULT_FILTER, CATEGORIES, undefined) === null
          && m.validateOverviewCluster({ ...validCluster, ref: MOC }, 'moc', DEFAULT_FILTER, CATEGORIES, undefined) === null
          && m.validateOverviewCluster({ ...validCluster, count: 5 }, 'moc', DEFAULT_FILTER, CATEGORIES, undefined) === null,
      },
      {
        name: 'M3: allow path-derived stem in cluster:moc:<slug> (CHECK-v2 Note 3)',
        mutations: [{
          find: 'const OPAQUE_MOC_CLUSTER_ID_PATTERN = /^[0-9a-f]{12,64}$/;',
          replace: 'const OPAQUE_MOC_CLUSTER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;',
        }],
        probe: (m) => m.validateOverviewCluster({ ...validCluster, clusterId: 'cluster:moc:project-alpha-roadmap' }, 'moc', DEFAULT_FILTER, CATEGORIES, undefined) === null,
      },
      {
        name: 'M4: allow overlong clusterId (> 200)',
        mutations: [
          { find: 'export const KNOWLEDGE_CLUSTER_ID_MAX = 200;', replace: 'export const KNOWLEDGE_CLUSTER_ID_MAX = 500;' },
          { find: 'const OPAQUE_MOC_CLUSTER_ID_PATTERN = /^[0-9a-f]{12,64}$/;', replace: 'const OPAQUE_MOC_CLUSTER_ID_PATTERN = /^[0-9a-f]{12,300}$/;' },
        ],
        probe: (m) => m.validateOverviewCluster({ ...validCluster, clusterId: `cluster:moc:${'a'.repeat(256)}` }, 'moc', DEFAULT_FILTER, CATEGORIES, undefined) === null,
      },
      {
        name: 'M5: allow overlong cluster label (> 200)',
        mutations: [{
          find: 'export const KNOWLEDGE_CLUSTER_LABEL_MAX = 200;',
          replace: 'export const KNOWLEDGE_CLUSTER_LABEL_MAX = 500;',
        }],
        probe: (m) => m.validateOverviewCluster({ ...validCluster, label: 'L'.repeat(201) }, 'moc', DEFAULT_FILTER, CATEGORIES, undefined) === null,
      },
      {
        name: 'M6: allow duplicate clusterId',
        mutations: [{
          find: 'if (!checked || seenClusters.has(checked.clusterId)) return null;',
          replace: 'if (!checked) return null;',
        }],
        probe: (m) => m.validateNotesListAnswer({ ...baseGrouped, clusters: [validCluster, validCluster] }, DEFAULT_FILTER, CATEGORIES, undefined, 'moc') === null,
      },
      {
        name: 'M7: allow clusters when group is omitted',
        mutations: [{
          find: "  const keys = group === undefined\n    ? ['protocol_version', 'status', 'notes', 'truncated', 'retrieval', 'after']\n    : ['protocol_version', 'status', 'notes', 'truncated', 'retrieval', 'after', 'clusters', 'truncatedClusters', 'orphanCount', 'clusterEdges'];",
          replace: "  const keys = ['protocol_version', 'status', 'notes', 'truncated', 'retrieval', 'after', 'clusters', 'truncatedClusters', 'orphanCount', 'clusterEdges'];",
        }],
        probe: (m) => m.validateNotesListAnswer(baseGrouped, DEFAULT_FILTER, CATEGORIES, undefined, undefined) === null,
      },
      {
        name: 'M8: omit group from cursor binding',
        mutations: [{
          find: ': [1, input.caller, input.compartment ?? null, input.category ?? null, input.type ?? null, input.order, input.group];',
          replace: ': [1, input.caller, input.compartment ?? null, input.category ?? null, input.type ?? null, input.order];',
        }],
        probe: (m) => m.knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title', group: 'moc' }) !== m.knowledgeNotesListBinding({ caller: ACCOUNT, order: 'title' }),
      },
    ];

    expect(validateOverviewCluster(validCluster, 'moc', DEFAULT_FILTER, CATEGORIES, undefined)).toEqual(validCluster);
    let killed = 0;
    const shipped = require('../services/KnowledgeNotesListExecutor') as ExecutorMod;
    for (const mutant of executorMutants) {
      expect({ mutant: mutant.name, shipped: mutant.probe(shipped) }).toEqual({ mutant: mutant.name, shipped: true });
      const mutated = loadMutatedModule<ExecutorMod>('services/KnowledgeNotesListExecutor.ts', mutant.mutations);
      const survived = mutant.probe(mutated);
      expect({ mutant: mutant.name, survived }).toEqual({ mutant: mutant.name, survived: false });
      killed += 1;
    }

    // M9: Relay 400 -> source_unavailable instead of source_protocol_error (CHECK-v2 Note 2)
    type RelayMod = typeof import('../services/KnowledgeNotesRelay');
    const mutatedRelay = loadMutatedModule<RelayMod>('services/KnowledgeNotesRelay.ts', [{
      find: "  if (dialed.status === 400) { await audit('source_response_invalid'); return refuse('source_protocol_error'); }\n",
      replace: '',
    }]);
    sourceAnswers({ error: 'invalid_request' }, 400);
    const relayOut = await mutatedRelay.relayKnowledgeNotesList(
      request(),
      { sourceId: SOURCE, auditCompartment: '*', prepare: () => ({ ok: true, filter: DEFAULT_FILTER, body: { order: 'title', group: 'compartment' } }) },
      { issuer: 'https://board.example/api' },
    );
    expect(relayOut).toEqual({ ok: false, refused: 'source_unavailable' });
    killed += 1;

    expect(killed).toBe(executorMutants.length + 1);
  });
});

describe('KV-G7b: enriched cluster counts, orphanCount, clusterEdges & optional task subtask metadata', () => {
  const clusterA = {
    clusterId: `cluster:compartment:${SHARED}`,
    kind: 'compartment' as const,
    label: 'Shared Knowledge',
    category: null,
    compartment: SHARED,
    noteCount: 42,
    documentCount: 7,
    mocCount: 3,
  };
  const clusterB = {
    clusterId: `cluster:compartment:${PROJECT}`,
    kind: 'compartment' as const,
    label: 'Project X',
    category: null,
    compartment: PROJECT,
    noteCount: 15,
    documentCount: 0,
    mocCount: 1,
  };
  const baseGalaxy = {
    protocol_version: 2,
    status: 'list',
    clusters: [clusterA, clusterB],
    truncatedClusters: false,
    orphanCount: 19,
    clusterEdges: [{ from: clusterA.clusterId, to: clusterB.clusterId, weight: 8 }],
    notes: [],
    truncated: false,
    retrieval: { status: 'complete', reasons: [] },
  };

  it('passes through valid KV-G7b cluster counts, orphanCount and clusterEdges while preserving pre-G7a compatibility', async () => {
    sourceAnswers(baseGalaxy);
    const out = await list({ group: 'compartment' });
    expect(out).toMatchObject({
      ok: true,
      clusters: [clusterA, clusterB],
      orphanCount: 19,
      clusterEdges: [{ from: clusterA.clusterId, to: clusterB.clusterId, weight: 8 }],
    });

    // Pre-G7a answers omitting all G7b fields remain valid.
    const preG7a = {
      protocol_version: 2,
      status: 'list',
      clusters: [{ clusterId: clusterA.clusterId, kind: 'compartment', label: 'Shared Knowledge', category: null, compartment: SHARED }],
      truncatedClusters: false,
      notes: [],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    };
    sourceAnswers(preG7a);
    const preOut = await list({ group: 'compartment' });
    expect(preOut).toMatchObject({ ok: true });
    if (preOut.ok) {
      expect(preOut.orphanCount).toBeUndefined();
      expect(preOut.clusterEdges).toBeUndefined();
    }
  });

  it('fails closed (source_protocol_error) on out-of-range counts, invalid clusterEdges, extra fields, or G7b fields without group', async () => {
    const valid = (answer: Record<string, unknown>, grp?: 'compartment' | 'category' | 'moc') =>
      validateNotesListAnswer(answer, DEFAULT_FILTER, CATEGORIES, undefined, grp);
    expect(valid(baseGalaxy, 'compartment')).not.toBeNull();

    // 240 edges ok; 241 edges rejected.
    const manyClusters = Array.from({ length: 24 }, (_, i) => {
      const id = `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`;
      return { clusterId: `cluster:compartment:${id}`, kind: 'compartment' as const, label: `C${i}`, category: null, compartment: id, noteCount: 1 };
    });
    const allPairs: Array<{ from: string; to: string; weight: number }> = [];
    for (let i = 0; i < manyClusters.length; i += 1) {
      for (let j = i + 1; j < manyClusters.length; j += 1) {
        allPairs.push({ from: manyClusters[i].clusterId, to: manyClusters[j].clusterId, weight: 1 });
      }
    }
    expect(valid({ ...baseGalaxy, clusters: manyClusters, clusterEdges: allPairs.slice(0, 240) }, 'compartment')).not.toBeNull();
    expect(valid({ ...baseGalaxy, clusters: manyClusters, clusterEdges: allPairs.slice(0, 241) }, 'compartment')).toBeNull();

    const invalidCases: Array<[string, Record<string, unknown>, 'compartment' | undefined]> = [
      ['noteCount 0', { ...baseGalaxy, clusters: [{ ...clusterA, noteCount: 0 }, clusterB] }, 'compartment'],
      ['noteCount > 1_000_000', { ...baseGalaxy, clusters: [{ ...clusterA, noteCount: 1_000_001 }, clusterB] }, 'compartment'],
      ['noteCount float', { ...baseGalaxy, clusters: [{ ...clusterA, noteCount: 3.5 }, clusterB] }, 'compartment'],
      ['noteCount null', { ...baseGalaxy, clusters: [{ ...clusterA, noteCount: null }, clusterB] }, 'compartment'],
      ['documentCount negative', { ...baseGalaxy, clusters: [{ ...clusterA, documentCount: -1 }, clusterB] }, 'compartment'],
      ['mocCount > 1_000_000', { ...baseGalaxy, clusters: [{ ...clusterA, mocCount: 1_000_001 }, clusterB] }, 'compartment'],
      ['orphanCount negative', { ...baseGalaxy, orphanCount: -1 }, 'compartment'],
      ['orphanCount > 1_000_000', { ...baseGalaxy, orphanCount: 1_000_001 }, 'compartment'],
      ['orphanCount float', { ...baseGalaxy, orphanCount: 2.2 }, 'compartment'],
      ['orphanCount without group', { protocol_version: 2, status: 'list', orphanCount: 3, notes: [], truncated: false, retrieval: { status: 'complete', reasons: [] } }, undefined],
      ['clusterEdges without group', { protocol_version: 2, status: 'list', clusterEdges: [], notes: [], truncated: false, retrieval: { status: 'complete', reasons: [] } }, undefined],
      ['clusterEdge from >= to', { ...baseGalaxy, clusterEdges: [{ from: clusterB.clusterId, to: clusterA.clusterId, weight: 2 }] }, 'compartment'],
      ['clusterEdge self-loop', { ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: clusterA.clusterId, weight: 2 }] }, 'compartment'],
      ['clusterEdge unknown endpoint', { ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: 'cluster:compartment:99999999-9999-4999-8999-999999999999', weight: 2 }] }, 'compartment'],
      ['clusterEdge duplicate pair', { ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: clusterB.clusterId, weight: 1 }, { from: clusterA.clusterId, to: clusterB.clusterId, weight: 2 }] }, 'compartment'],
      ['clusterEdge weight 0', { ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: clusterB.clusterId, weight: 0 }] }, 'compartment'],
      ['clusterEdge weight > 1_000_000', { ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: clusterB.clusterId, weight: 1_000_001 }] }, 'compartment'],
      ['clusterEdge extra field', { ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: clusterB.clusterId, weight: 2, secret: true }] }, 'compartment'],
    ];

    for (const [label, candidate, grp] of invalidCases) {
      expect({ label, out: valid(candidate, grp) }).toEqual({ label, out: null });
    }

    sourceAnswers({ ...baseGalaxy, clusterEdges: [{ from: clusterB.clusterId, to: clusterA.clusterId, weight: 2 }] });
    expect(await list({ group: 'compartment' })).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
  });

  it('kills 100% of KV-G7b count & edge validation mutants', () => {
    type ExecutorMod = typeof import('../services/KnowledgeNotesListExecutor');
    const shipped = require('../services/KnowledgeNotesListExecutor') as ExecutorMod;
    const g7bMutants: Array<{
      name: string;
      mutations: Array<{ find: string; replace: string }>;
      probe: (m: ExecutorMod) => boolean;
    }> = [
      {
        name: 'M10: allow noteCount: 0 on cluster',
        mutations: [{
          find: 'const noteCount = validateOptionalBoundedInt(raw.noteCount, 1, KNOWLEDGE_NOTES_COUNT_MAX);',
          replace: 'const noteCount = validateOptionalBoundedInt(raw.noteCount, 0, KNOWLEDGE_NOTES_COUNT_MAX);',
        }],
        probe: (m) => m.validateOverviewCluster({ ...clusterA, noteCount: 0 }, 'compartment', DEFAULT_FILTER, CATEGORIES, undefined) === null,
      },
      {
        name: 'M11: allow > 240 clusterEdges',
        mutations: [{
          find: 'export const KNOWLEDGE_NOTES_CLUSTER_EDGES_CAP = 240;',
          replace: 'export const KNOWLEDGE_NOTES_CLUSTER_EDGES_CAP = 250;',
        }],
        probe: (m) => {
          const manyC = Array.from({ length: 24 }, (_, i) => {
            const id = `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`;
            return { clusterId: `cluster:compartment:${id}`, kind: 'compartment' as const, label: `C${i}`, category: null, compartment: id, noteCount: 1 };
          });
          const edges241: Array<{ from: string; to: string; weight: number }> = [];
          for (let i = 0; i < manyC.length && edges241.length < 241; i += 1) {
            for (let j = i + 1; j < manyC.length && edges241.length < 241; j += 1) {
              edges241.push({ from: manyC[i].clusterId, to: manyC[j].clusterId, weight: 1 });
            }
          }
          return m.validateNotesListAnswer({ ...baseGalaxy, clusters: manyC, clusterEdges: edges241 }, DEFAULT_FILTER, CATEGORIES, undefined, 'compartment') === null;
        },
      },
      {
        name: 'M12: skip from < to or cluster membership check on clusterEdges',
        mutations: [{
          find: 'if (!seenClusters.has(edge.from) || !seenClusters.has(edge.to) || !(edge.from < edge.to)) return null;',
          replace: 'if (false) return null;',
        }],
        probe: (m) =>
          m.validateNotesListAnswer({ ...baseGalaxy, clusterEdges: [{ from: clusterB.clusterId, to: clusterA.clusterId, weight: 2 }] }, DEFAULT_FILTER, CATEGORIES, undefined, 'compartment') === null
          && m.validateNotesListAnswer({ ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: 'cluster:compartment:99999999-9999-4999-8999-999999999999', weight: 2 }] }, DEFAULT_FILTER, CATEGORIES, undefined, 'compartment') === null,
      },
      {
        name: 'M13: allow duplicate clusterEdges pair',
        mutations: [{
          find: 'if (seenEdges.has(pairKey)) return null;',
          replace: 'if (false) return null;',
        }],
        probe: (m) => m.validateNotesListAnswer({ ...baseGalaxy, clusterEdges: [{ from: clusterA.clusterId, to: clusterB.clusterId, weight: 1 }, { from: clusterA.clusterId, to: clusterB.clusterId, weight: 2 }] }, DEFAULT_FILTER, CATEGORIES, undefined, 'compartment') === null,
      },
      {
        name: 'M14: allow orphanCount > 1_000_000',
        mutations: [{
          find: 'export const KNOWLEDGE_NOTES_COUNT_MAX = 1_000_000;',
          replace: 'export const KNOWLEDGE_NOTES_COUNT_MAX = 2_000_000;',
        }],
        probe: (m) => m.validateNotesListAnswer({ ...baseGalaxy, orphanCount: 1_000_001 }, DEFAULT_FILTER, CATEGORIES, undefined, 'compartment') === null,
      },
    ];

    for (const mutant of g7bMutants) {
      expect({ mutant: mutant.name, shipped: mutant.probe(shipped) }).toEqual({ mutant: mutant.name, shipped: true });
      const mutated = loadMutatedModule<ExecutorMod>('services/KnowledgeNotesListExecutor.ts', mutant.mutations);
      expect({ mutant: mutant.name, survived: mutant.probe(mutated) }).toEqual({ mutant: mutant.name, survived: false });
    }
  });

  it('enriches authorized task references with safe optional { title, status, subtaskCount, completedSubtaskCount } in KnowledgeBoardAdapter & KnowledgeNeighbourhoodExecutor', async () => {
    const { readBoardObject } = await import('../services/KnowledgeBoardAdapter');
    const TASK_ID = '66666666-6666-4666-8666-666666666666';
    const ENTRY_REV = '77777777-7777-4777-8777-777777777777';
    const REPORT_ID = '44444444-4444-4444-8444-444444444444';
    const callerReq = {
      principal: { id: ACCOUNT, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
      userId: ACCOUNT,
      credentialId: 'cred-1',
      scopes: ['knowledge-contents:read', 'tasks:read', 'reports:read'],
      authorizationActor: { principalId: ACCOUNT, handle: ACCOUNT, role: 'user', scopes: ['knowledge-contents:read', 'tasks:read', 'reports:read'], authenticated: true, delegation: null },
    } as never;

    const origImpl = (pool.query as jest.Mock).getMockImplementation();
    (pool.query as jest.Mock).mockImplementation(async (text: string, params?: unknown[]) => {
      if (text.includes('subtask_count')) {
        return { rows: [{ title: 'Ship KV-G7', status: 'in-progress', description: 'Task desc', subtask_count: 5, completed_subtask_count: 3 }] };
      }
      if (text.includes('FROM reports') || text.includes('r.title, r.content')) {
        return { rows: [{ title: 'Rep', content: 'Body' }] };
      }
      return origImpl ? origImpl(text, params) : { rows: [] };
    });

    const boardTask = await readBoardObject(callerReq, `task:${TASK_ID}`, 'tasks');
    expect(boardTask).toEqual({
      content: 'Task desc',
      compartment: 'tasks',
      title: 'Ship KV-G7',
      status: 'in-progress',
      subtaskCount: 5,
      completedSubtaskCount: 3,
    });

    currentDescriptor = v2Block({ notes: { protocol_version: 1, neighbourhood: true, links: true, list: true } });
    const h = sealKnowledgeHandle({ s: SOURCE, dv: 3, c: SHARED, r: ROADMAP, f: DEFAULT_FILTER });
    sourceAnswers({
      protocol_version: 2,
      status: 'neighbourhood',
      start: {
        ref: ROADMAP,
        title: 'title of roadmap.md',
        contentKind: 'docs',
        category: 'kf:shared',
        compartment: { id: SHARED, label: 'Knowledge Fabric: shared' },
        references: [
          { kind: 'task', id: TASK_ID, revision: ENTRY_REV },
          { kind: 'report', id: REPORT_ID, revision: 'a'.repeat(64) },
        ],
      },
      nodes: [],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    });

    const neigh = await executeKnowledgeNeighbourhood(callerReq, { handle: h }, { issuer: 'https://board.example/api' });
    if (!neigh.ok) throw new Error(`unexpected refusal ${neigh.refused}`);
    expect(neigh.start.references).toEqual([
      {
        kind: 'task',
        id: TASK_ID,
        revision: ENTRY_REV,
        title: 'Ship KV-G7',
        status: 'in-progress',
        subtaskCount: 5,
        completedSubtaskCount: 3,
      },
      {
        kind: 'report',
        id: REPORT_ID,
        revision: 'a'.repeat(64),
      },
    ]);
  });
});

describe('planes (E537)', () => {
  it('REST: the route has its own mount under the knowledge-contents:read rule, GET only', () => {
    expect(requiredScopeFor('GET', '/knowledge-notes')).toBe('knowledge-contents:read');
    expect(requiredScopeFor('POST', '/knowledge-notes')).not.toBe('knowledge-contents:read');
    expect(readShippedSource('routes/knowledge.ts')).toContain("knowledgeNotesRouter.get('/'");
    expect(readShippedSource('routeRegistry.ts')).toMatch(/path: '\/knowledge-notes',\s*router: knowledgeNotesRouter/);
  });
  it('MCP: relayhall_knowledge_note_list composes one GET of the list route with exactly the narrowing given', async () => {
    const tool = toolByName('relayhall_knowledge_note_list')!;
    expect([tool.plane, tool.scope, tool.readOnly]).toEqual(['work', 'knowledge-contents:read', true]);
    const spy = jest.spyOn(rest, 'board').mockResolvedValue({ success: true });
    await tool.handler({ source: SOURCE, order: 'path', type: 'moc', after: 'c.k' }, {} as never);
    expect(spy).toHaveBeenLastCalledWith({}, { method: 'GET', path: '/knowledge-notes', query: { sourceId: SOURCE, type: 'moc', order: 'path', after: 'c.k' }, requiredScope: 'knowledge-contents:read' });
    await tool.handler({ source: SOURCE }, {} as never);
    expect(spy).toHaveBeenLastCalledWith({}, { method: 'GET', path: '/knowledge-notes', query: { sourceId: SOURCE }, requiredScope: 'knowledge-contents:read' });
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
    app.use('/knowledge-notes', knowledgeNotesRouter);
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
    jest.spyOn(rest, 'board').mockImplementation((async (ctx: { toolName: string }, call: { method: string; path: string; query: Record<string, string>; requiredScope?: string }) => {
      expect(call.method).toBe('GET');
      const answer = await fetchRoute(`${call.path}?${new URLSearchParams(call.query).toString()}`);
      if (answer.status >= 200 && answer.status < 300) return JSON.parse(answer.text);
      throw errorFromRest(ctx.toolName, answer.status, JSON.parse(answer.text), call.requiredScope);
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());
  const viaRest = (input: Record<string, string>) => fetchRoute(`/knowledge-notes?${new URLSearchParams(input).toString()}`);
  async function viaMcp(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    try {
      return { text: await toolByName('relayhall_knowledge_note_list')!.handler(args, { authorization: 'Bearer rh_dev_fixture', toolName: 'relayhall_knowledge_note_list' } as never), isError: false };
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

  it('the same page: MCP answers the REST body byte for byte inside the untrusted fence; no raw ref or cursor on either', async () => {
    // Force the old false-positive substring inside a real sealed value. The
    // parity suite's afterEach restores the existing randomness mock.
    const cursorIv = Buffer.alloc(12, 7);
    Buffer.from('n23A', 'base64url').copy(cursorIv, 6);
    jest.mocked(crypto.randomBytes).mockImplementation(((size: number) =>
      size === 12 ? cursorIv : Buffer.alloc(size, 7)) as never);
    sourceAnswers(listPage({ truncated: true, after: SOURCE_CURSOR }));
    const restAnswer = await viaRest({ sourceId: SOURCE, order: 'title' });
    sourceAnswers(listPage({ truncated: true, after: SOURCE_CURSOR }));
    const mcpAnswer = await viaMcp({ source: SOURCE, order: 'title' });
    expect(restAnswer.status).toBe(200);
    expect(mcpAnswer.isError).toBe(false);
    expect(fenced(mcpAnswer.text)).toBe(restAnswer.text);
    const { after } = JSON.parse(restAnswer.text);
    expect(after).toMatch(/^[A-Za-z0-9_-]+\.h1$/);
    expect(after.slice(8, 11)).toBe('n23');
    expect(unsealKnowledgeHandle(after, 'list').a).toBe(SOURCE_CURSOR);
    expectNoSourceCursorLeak(mcpAnswer.text);
    for (const ref of [MOC, ROADMAP, PLAN]) expect(mcpAnswer.text).not.toContain(ref);
  });

  it('the same concealed refusal on both planes for a source the caller cannot query and an unknown one', async () => {
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    const answers: Array<{ rest: { status: number; text: string }; mcp: { text: string; isError: boolean } }> = [];
    for (const sourceId of [SOURCE, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee']) {
      answers.push({ rest: await viaRest({ sourceId }), mcp: await viaMcp({ source: sourceId }) });
    }
    for (const answer of answers) {
      expect(answer.rest.status).toBe(403);
      expect(JSON.parse(answer.rest.text)).toMatchObject({ success: false, code: 'refused' });
      expect(answer.mcp.isError).toBe(true);
    }
    expect(answers[1].rest.text).toBe(answers[0].rest.text);
    expect(answers[1].mcp.text).toBe(answers[0].mcp.text);
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('E869: through the route, an archive category is refused byte for byte like an unknown one for a caller with access, and concealed as before for a caller without', async () => {
    const withAccess = {
      archive: { rest: await viaRest({ sourceId: SOURCE, category: 'kf:archive' }), mcp: await viaMcp({ source: SOURCE, category: 'kf:archive' }) },
      unknown: { rest: await viaRest({ sourceId: SOURCE, category: 'kf:sources' }), mcp: await viaMcp({ source: SOURCE, category: 'kf:sources' }) },
    };
    expect([withAccess.archive.rest.status, JSON.parse(withAccess.archive.rest.text).code]).toEqual([403, 'invalid_category']);
    expect(withAccess.archive.rest.text).toBe(withAccess.unknown.rest.text);
    expect(withAccess.archive.mcp.isError).toBe(true);
    expect(withAccess.archive.mcp.text).toBe(withAccess.unknown.mcp.text);
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
    // Without access the category is never looked at: the one concealed refusal, the same bytes as a current
    // category and as an unknown source.
    const repo = await import('../services/AuthorizationRepository');
    jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async () => new Set());
    const hiddenArchive = await viaRest({ sourceId: SOURCE, category: 'kf:archive' });
    const hiddenCurrent = await viaRest({ sourceId: SOURCE, category: 'kf:shared' });
    const unknownSource = await viaRest({ sourceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', category: 'kf:archive' });
    expect([hiddenArchive.status, JSON.parse(hiddenArchive.text).code]).toEqual([403, 'refused']);
    expect(hiddenArchive.text).toBe(hiddenCurrent.text);
    expect(hiddenArchive.text).toBe(unknownSource.text);
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('not_available_yet and not_supported are named on both planes', async () => {
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
    const restYet = await viaRest({ sourceId: SOURCE });
    sourceAnswers({ protocol_version: 2, status: 'refused', code: 'not_available_yet' });
    const mcpYet = await viaMcp({ source: SOURCE });
    expect([restYet.status, JSON.parse(restYet.text).code]).toEqual([403, 'not_available_yet']);
    expect(mcpYet.text).toContain('not_available_yet');
    currentDescriptor = v2Block({ notes: { protocol_version: 1, links: true } });
    const restNo = await viaRest({ sourceId: SOURCE });
    const mcpNo = await viaMcp({ source: SOURCE });
    expect([restNo.status, JSON.parse(restNo.text).code]).toEqual([403, 'not_supported']);
    expect(mcpNo.text).toContain('not_supported');
  });

  it('KV-G6b: MCP and REST return byte-identical grouped cluster envelopes and invalid_group / pre-G6a refusals', async () => {
    const grouped = listPage({
      clusters: [{ clusterId: `cluster:compartment:${SHARED}`, kind: 'compartment', label: 'Shared', category: null, compartment: SHARED }],
      truncatedClusters: false,
      notes: [],
    });
    sourceAnswers(grouped);
    const restGrouped = await viaRest({ sourceId: SOURCE, group: 'compartment' });
    sourceAnswers(grouped);
    const mcpGrouped = await viaMcp({ source: SOURCE, group: 'compartment' });
    expect(restGrouped.status).toBe(200);
    expect(mcpGrouped.isError).toBe(false);
    expect(fenced(mcpGrouped.text)).toBe(restGrouped.text);

    sourceAnswers({ error: 'invalid_request' }, 400);
    const preG6aRest = await viaRest({ sourceId: SOURCE, group: 'compartment' });
    expect([preG6aRest.status, JSON.parse(preG6aRest.text).code]).toEqual([403, 'source_protocol_error']);
  });

  it('56688033: relays Stage 1 cluster paging (clustersOnly, clusterOrder, clusterKind, clusterQuery), seals clusterAfter, validates totalClusters/compartmentKind/lastUpdatedAt, and blocks cross-cursor replay', async () => {
    const rawClusterAfter = 'cluster-page-2:84:RelayBrain';
    sourceAnswers(listPage({
      clusters: [{
        clusterId: `cluster:compartment:${SHARED}`,
        kind: 'compartment',
        label: 'RelayHall Core',
        category: null,
        compartment: SHARED,
        noteCount: 78,
        documentCount: 12,
        mocCount: 4,
        compartmentKind: 'project',
        lastUpdatedAt: '2026-12-08',
      }],
      truncatedClusters: true,
      totalClusters: 84,
      clusterAfter: rawClusterAfter,
      notes: [],
    }));
    const page1 = await viaRest({
      sourceId: SOURCE,
      group: 'compartment',
      clustersOnly: 'true',
      clusterOrder: 'count_desc',
      clusterKind: 'project',
      clusterQuery: 'Relay',
    });
    expect(page1.status).toBe(200);
    const parsed1 = JSON.parse(page1.text);
    expect(parsed1.totalClusters).toBe(84);
    expect(parsed1.truncatedClusters).toBe(true);
    expect(parsed1.clusters[0].compartmentKind).toBe('project');
    expect(parsed1.clusters[0].lastUpdatedAt).toBe('2026-12-08');
    expect(typeof parsed1.clusterAfter).toBe('string');
    expect(parsed1.clusterAfter).not.toContain(rawClusterAfter);

    const reqBody1 = JSON.parse((dialKnowledgeSource as jest.Mock).mock.calls[0][0].body);
    expect(reqBody1).toMatchObject({
      group: 'compartment',
      clustersOnly: true,
      clusterOrder: 'count_desc',
      clusterKind: 'project',
      clusterQuery: 'Relay',
    });

    // Cross-cursor replay refused BEFORE dialing: using clusterAfter as note after, or under mismatched clusterQuery
    (dialKnowledgeSource as jest.Mock).mockClear();
    const crossReplay = await viaRest({
      sourceId: SOURCE,
      group: 'compartment',
      after: parsed1.clusterAfter,
    });
    expect([crossReplay.status, JSON.parse(crossReplay.text).code]).toEqual([403, 'invalid_cursor']);
    const queryMismatch = await viaRest({
      sourceId: SOURCE,
      group: 'compartment',
      clustersOnly: 'true',
      clusterOrder: 'count_desc',
      clusterKind: 'project',
      clusterQuery: 'Other',
      clusterAfter: parsed1.clusterAfter,
    });
    expect([queryMismatch.status, JSON.parse(queryMismatch.text).code]).toEqual([403, 'invalid_cursor']);
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();

    // Continuing with exact clusterAfter unseals and relays raw cursor to source
    sourceAnswers(listPage({
      clusters: [{
        clusterId: `cluster:compartment:${PROJECT}`,
        kind: 'compartment',
        label: 'RelayBrain PG',
        category: null,
        compartment: PROJECT,
        noteCount: 44,
      }],
      truncatedClusters: false,
      totalClusters: 84,
      notes: [],
    }));
    const page2 = await viaRest({
      sourceId: SOURCE,
      group: 'compartment',
      clustersOnly: 'true',
      clusterOrder: 'count_desc',
      clusterKind: 'project',
      clusterQuery: 'Relay',
      clusterAfter: parsed1.clusterAfter,
    });
    expect(page2.status).toBe(200);
    const reqBody2 = JSON.parse((dialKnowledgeSource as jest.Mock).mock.calls[0][0].body);
    expect(reqBody2.clusterAfter).toBe(rawClusterAfter);
    expect(JSON.parse(page2.text).clusterAfter).toBeUndefined();

    // Invalid inputs refused cleanly before dialling
    (dialKnowledgeSource as jest.Mock).mockClear();
    const badOrder = await viaRest({ sourceId: SOURCE, group: 'compartment', clusterOrder: 'bad' });
    const badKind = await viaRest({ sourceId: SOURCE, group: 'category', clusterKind: 'project' });
    const badOnly = await viaRest({ sourceId: SOURCE, clustersOnly: 'true' });
    const badQuery = await viaRest({ sourceId: SOURCE, group: 'compartment', clusterQuery: 'a'.repeat(81) });
    expect(JSON.parse(badOrder.text).code).toBe('invalid_cluster_order');
    expect(JSON.parse(badKind.text).code).toBe('invalid_cluster_kind');
    expect(JSON.parse(badOnly.text).code).toBe('invalid_clusters_only');
    expect(JSON.parse(badQuery.text).code).toBe('invalid_cluster_query');
    expect(dialKnowledgeSource as jest.Mock).not.toHaveBeenCalled();
  });

  it('56688033 (#717): falls back cleanly to legacy group query when pre-0036 RelayBrain returns HTTP 400 on 0036 cluster keys, and preserves pre-G6a source_protocol_error when group itself is rejected', async () => {
    const legacyClusters = listPage({
      clusters: [{ clusterId: `cluster:compartment:${SHARED}`, kind: 'compartment', label: 'Legacy Shared', category: null, compartment: SHARED }],
      truncatedClusters: false,
      notes: [],
    });
    // 1. Pre-0036 source rejects clustersOnly/clusterOrder (400), then succeeds on legacy retry without 0036 keys
    (dialKnowledgeSource as jest.Mock).mockReset()
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_request' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, headers: {}, body: JSON.stringify(legacyClusters) });
    const okFallback = await viaRest({
      sourceId: SOURCE,
      group: 'compartment',
      clustersOnly: 'true',
      clusterOrder: 'count_desc',
    });
    expect(okFallback.status).toBe(200);
    expect(JSON.parse(okFallback.text).clusters[0].label).toBe('Legacy Shared');
    expect(dialKnowledgeSource as jest.Mock).toHaveBeenCalledTimes(2);
    const body1 = JSON.parse((dialKnowledgeSource as jest.Mock).mock.calls[0][0].body);
    const body2 = JSON.parse((dialKnowledgeSource as jest.Mock).mock.calls[1][0].body);
    expect(body1).toMatchObject({ group: 'compartment', clustersOnly: true, clusterOrder: 'count_desc' });
    expect(body2).toMatchObject({ group: 'compartment', order: 'title' });
    expect(body2.clustersOnly).toBeUndefined();
    expect(body2.clusterOrder).toBeUndefined();
    expect(body2.clusterKind).toBeUndefined();
    expect(body2.clusterQuery).toBeUndefined();

    // 2. Pre-G6a source that rejects `group` on both dials still answers source_protocol_error cleanly
    (dialKnowledgeSource as jest.Mock).mockReset()
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_request' }) })
      .mockResolvedValueOnce({ ok: true, status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_request' }) });
    const preG6a = await viaRest({
      sourceId: SOURCE,
      group: 'compartment',
      clustersOnly: 'true',
      clusterOrder: 'count_desc',
    });
    expect([preG6a.status, JSON.parse(preG6a.text).code]).toEqual([403, 'source_protocol_error']);
    expect(dialKnowledgeSource as jest.Mock).toHaveBeenCalledTimes(2);
  });
});

describe('Task 72ed3810: server-filtered connectivity=unlinked list, mixed note/doc, cursor binding & descriptor gate', () => {
  const NATIVE_NOTE_A = 'note/' + 'a'.repeat(32);
  const NATIVE_DOC_B = 'doc/' + 'b'.repeat(32);

  it('refuses invalid_connectivity before dialling and returns not_supported when source lacks connectivityFilter', async () => {
    const invalidRes = await list({ connectivity: 'bogus' });
    expect(invalidRes.ok).toBe(false);
    if (!invalidRes.ok) expect(invalidRes.refused).toBe('invalid_connectivity');
    expect(dialKnowledgeSource).not.toHaveBeenCalled();

    // Default VAULT_NOTES has list: true but no connectivityFilter
    const unsupportedRes = await list({ connectivity: 'unlinked' });
    expect(unsupportedRes.ok).toBe(false);
    if (!unsupportedRes.ok) expect(unsupportedRes.refused).toBe('not_supported');
    expect(dialKnowledgeSource).not.toHaveBeenCalled();
  });

  it('forwards connectivity=unlinked, mixes native note/ + doc/ records, pairs totalCount + reasonBreakdown, and binds cursors', async () => {
    currentDescriptor = v2Block({
      categories: ['relaybrain:note-note', 'relaybrain:note-moc', 'relaybrain:document'],
      notes: { protocol_version: 1, neighbourhood: true, links: true, list: true, backlinks: true, edges: true, connectivityFilter: true },
    });
    sourceAnswers({
      protocol_version: 2,
      status: 'list',
      totalCount: 3,
      notesCount: 2,
      documentsCount: 1,
      graphPredicateVersion: 'rb_v3',
      reasonBreakdown: { standalone: 1, unresolvedReferences: 1, unavailableTargets: 0, unlinkedImports: 1 },
      notes: [
        {
          ref: NATIVE_NOTE_A,
          title: 'Standalone Note',
          contentKind: 'docs',
          category: 'relaybrain:note-note',
          compartment: { id: SHARED, label: 'Project Alpha' },
          recordKind: 'note',
          noteType: 'note',
          createdAt: '2026-12-07T10:00:00Z',
        },
        {
          ref: NATIVE_DOC_B,
          title: 'Orphan PDF',
          contentKind: 'docs',
          category: 'relaybrain:document',
          compartment: { id: SHARED, label: 'Project Alpha' },
          recordKind: 'document',
          noteType: 'document',
          createdAt: '2026-12-07T11:00:00Z',
        },
      ],
      truncated: true,
      after: 'cursor-page-2',
      retrieval: { status: 'complete', reasons: [] },
    });

    const res = await list({ connectivity: 'unlinked', order: 'title' });
    expect(res.ok).toBe(true);
    expect(sent().body.connectivity).toBe('unlinked');
    if (res.ok) {
      expect(res.connectivity).toBe('unlinked');
      expect(res.totalCount).toBe(3);
      expect(res.notesCount).toBe(2);
      expect(res.documentsCount).toBe(1);
      expect(res.graphPredicateVersion).toBe('rb_v3');
      expect(res.reasonBreakdown).toEqual({ standalone: 1, unresolvedReferences: 1, unavailableTargets: 0, unlinkedImports: 1 });
      expect(res.notes.map((n) => [n.title, n.recordKind, n.noteType])).toEqual([
        ['Standalone Note', 'note', 'note'],
        ['Orphan PDF', 'document', 'document'],
      ]);
      expect(res.truncated).toBe(true);
      expect(res.after).toBeTruthy();

      // Replaying an unlinked cursor on connectivity=linked or connectivity=all must refuse invalid_cursor without dialling
      (dialKnowledgeSource as jest.Mock).mockReset();
      const replayOnAll = await list({ connectivity: 'all', order: 'title', after: res.after });
      expect(replayOnAll.ok).toBe(false);
      if (!replayOnAll.ok) expect(replayOnAll.refused).toBe('invalid_cursor');
      expect(dialKnowledgeSource).not.toHaveBeenCalled();

      const replayOnLinked = await list({ connectivity: 'linked', order: 'title', after: res.after });
      expect(replayOnLinked.ok).toBe(false);
      if (!replayOnLinked.ok) expect(replayOnLinked.refused).toBe('invalid_cursor');
      expect(dialKnowledgeSource).not.toHaveBeenCalled();
    }
  });
});
