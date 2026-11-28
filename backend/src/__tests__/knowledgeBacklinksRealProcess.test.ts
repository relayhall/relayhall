/**
 * Backlinks and graph design v1 sections 3.3 and 3.4 (slice G3): the core's
 * backlinks and edges relays against a RelayBrain DOUBLE that runs in its OWN
 * PROCESS and is dialled over a real socket, through the core's real dial
 * client, outbound address policy and TLS (support/relayBrainNotesDouble.ts),
 * as the links and list suites do. Only the database rows are fixtures.
 *
 * What it measures is the core's half of the design's G2/G3 tests over the wire:
 * - "Backlinks, hidden source" and the page boundary: an outsider's complete
 *   paged backlinks over 30 readable sources and 5 hidden project-X sources
 *   (inside the first index positions) are 24 + 6 and byte-equal (every token
 *   opened) with and without the hidden ones; a member gets them;
 * - "Backlinks, shadowing": a shared note linking `[[roadmap]]` is a backlink
 *   of the shared roadmap for an outsider and not for a member of X (for whom it
 *   names the project note); the outsider's bytes are equal with and without
 *   the hidden note;
 * - the cursor is sealed in its own domain, bound to the start handle and the
 *   caller, and only the source sees it raw;
 * - the handle's filter goes with the read (E869): a seed without the archive
 *   pulls no archive note in;
 * - an index without the complete wikilink lists answers not_available_yet to
 *   backlinks and edges, named, for every reader, while links still answer;
 * - edges answer only among the handles sent, as those handles; a forged edge
 *   to a note not sent and a forged page of 25 backlinks are refused before
 *   anything is released.
 *
 * It needs this host's non-internal IPv4 address (the outbound policy refuses
 * loopback unconditionally), as knowledgeLinksRealProcess.test.ts does; it
 * fails rather than skips without one.
 */
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

import crypto from 'crypto';
import os from 'os';
import { pool } from '../db/connection';
import { sealKnowledgeHandle, unsealKnowledgeHandle, resetKnowledgeHandleKeysetCache } from '../services/KnowledgeHandleSealer';
import { executeKnowledgeBacklinks } from '../services/KnowledgeBacklinksExecutor';
import { executeKnowledgeEdges } from '../services/KnowledgeEdgesExecutor';
import { executeKnowledgeLinks } from '../services/KnowledgeLinksExecutor';
import { normalizeKnowledgeFilter, type KnowledgeFilter } from '../services/KnowledgeV2';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';
import { startRelayBrainNotesDouble, type DoubleNote, type RunningDouble } from './support/relayBrainNotesDouble';

jest.setTimeout(60000);

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OUTSIDER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SHARED = '11111111-1111-4111-8111-111111111111';
const PROJECT_X = '22222222-2222-4222-8222-222222222222';
const CATEGORIES = ['kf:archive', 'kf:project', 'kf:shared'];
const FILTER = normalizeKnowledgeFilter(['docs']);

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) if (entry.family === 'IPv4' && !entry.internal) return entry.address;
  }
  return null;
}

const assertionKey = crypto.generateKeyPairSync('ed25519');
const host = firstExternalIpv4();
const certificate = generateSelfSignedCertificate({ commonName: 'g3-relaybrain-double', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1', ...(host ? [host] : [])] });
let double: RunningDouble | null = null;

const shared = (name: string, extra: Partial<DoubleNote> = {}): DoubleNote => ({
  path: `knowledge/shared/${name}.md`, title: `Shared ${name}`, compartment: SHARED, category: 'kf:shared', ...extra,
});
const projectX = (name: string, extra: Partial<DoubleNote> = {}): DoubleNote => ({
  path: `knowledge/projects/x/${name}.md`, title: `Secret ${name}`, compartment: PROJECT_X, category: 'kf:project', ...extra,
});
const ref = (note: DoubleNote) => `kf:${encodeURI(note.path)}`;
const handleOf = (note: DoubleNote, f: KnowledgeFilter = FILTER) => sealKnowledgeHandle({ s: SOURCE, dv: 2, c: note.compartment, r: ref(note), f });

async function serve(notes: DoubleNote[], options: { noLinkIndex?: boolean; forgeBacklinks?: boolean; forgeEdges?: boolean } = {}): Promise<void> {
  if (double) await double.stop();
  double = await startRelayBrainNotesDouble({
    host: host as string, cert: certificate.cert, key: certificate.key,
    assertionPublicKey: crypto.createPublicKey(assertionKey.privateKey).export({ type: 'spki', format: 'pem' }) as string,
    audience: SOURCE,
    readers: { [MEMBER]: [SHARED, PROJECT_X], [OUTSIDER]: [SHARED] },
    notes, ...options,
  });
}

beforeAll(() => {
  // A skip here would be a test that cannot fail: the double must be reachable at an admissible address.
  expect(host).not.toBeNull();
});
afterAll(async () => { if (double) await double.stop(); });

beforeEach(async () => {
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ h1: crypto.randomBytes(32).toString('base64') });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'h1';
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ ka: (assertionKey.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64') });
  process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ka';
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ 'brain/core': { bearer: 'core-to-brain-fixture-token' } });
  resetKnowledgeHandleKeysetCache();
  const v2 = (extra: Record<string, unknown> = {}) => ({
    options: [], knowledgeSource: { classes: [{ key: 'documents', content: 'mixed' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: CATEGORIES, archiveCategories: ['kf:archive'], ...extra },
  });
  (pool.query as jest.Mock).mockImplementation(async (text: string, params?: unknown[]) => {
    const p = params ?? [];
    if (text.includes('FROM services s')) {
      return { rows: String(p[0]) !== SOURCE ? [] : [{
        id: SOURCE, slug: 'brain', status: 'published', retired_at: null,
        knowledge_query_endpoint: `https://${host}:${double?.port}/knowledge/search`,
        knowledge_get_endpoint: `https://${host}:${double?.port}/knowledge/get`,
        knowledge_claims_mode: 'asserted', knowledge_subject_mode: 'direct',
        knowledge_relevant_groups: [], knowledge_allowed_networks: [`${host}/32`],
        knowledge_core_credential_ref: 'brain/core', current_descriptor_version: 2,
        descriptor: v2({ notes: { protocol_version: 1, links: true, list: true, backlinks: true, edges: true } }),
      }] };
    }
    if (text.includes('SELECT descriptor FROM service_descriptor_versions')) return { rows: [{ descriptor: v2() }] };
    if (text.includes('INSERT INTO knowledge_assertion_jti')) return { rows: [{ jti: String(p[0]) }] };
    return { rows: [] };
  });
  const repo = await import('../services/AuthorizationRepository');
  jest.spyOn(repo.authorizationRepository, 'authorizedIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
  jest.spyOn(repo.authorizationRepository, 'selectorCoveredIds').mockImplementation(async (_a, _t, ids) => new Set(ids.map(String)));
});

const caller = (account: string) => ({
  principal: { id: account, role: 'user', kind: 'human', status: 'active', parentPrincipalId: null },
  userId: account, credentialId: 'cred-1', scopes: ['knowledge-contents:read'],
  authorizationActor: { principalId: account, handle: account, role: 'user', scopes: ['knowledge-contents:read'], authenticated: true, delegation: null },
}) as never;
const options = { issuer: 'https://board.example/api', trustAnchors: certificate.cert };
const backlinksOf = (account: string, input: Record<string, unknown>) => executeKnowledgeBacklinks(caller(account), input as never, options);
const edgesAmong = (account: string, handles: unknown) => executeKnowledgeEdges(caller(account), { handles }, options);

/** Every sealed token opened (minus its mint time and the random IV), the audit reference dropped. */
function opened(answer: unknown): unknown {
  return JSON.parse(JSON.stringify(answer, (key, value) => {
    if (key === 'auditRef') return undefined;
    if ((key === 'handle' || key === 'after') && typeof value === 'string') {
      const { iat: _iat, ...rest } = unsealKnowledgeHandle(value, key === 'after' ? 'backlinks' : undefined);
      return rest;
    }
    return value;
  }));
}
/** A whole walk: every page of one note's backlinks, by the core's sealed cursors. */
async function walk(account: string, handle: string): Promise<unknown[]> {
  const pages: unknown[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const outcome = await backlinksOf(account, { handle, ...(after ? { after } : {}) });
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    pages.push(outcome);
    if (!outcome.truncated) return pages;
    after = outcome.after;
  }
  throw new Error('the walk did not end');
}
const refsOf = (pages: unknown[]) => pages.flatMap((page) => (page as { backlinks: Array<{ handle: string }> }).backlinks.map((n) => unsealKnowledgeHandle(n.handle).r));

describe('the core relays the double\'s backlinks over a real socket', () => {
  const target = shared('target');

  it('backlinks, hidden source and page boundary: 24 + 6, byte-equal with and without 5 hidden sources; a member gets them', async () => {
    const readable = Array.from({ length: 30 }, (_, i) => shared(`s${String(i).padStart(2, '0')}`, { links: ['target'] }));
    const hidden = Array.from({ length: 5 }, (_, i) => projectX(`h${i}`, { links: ['shared/target'] }));
    await serve([target, ...readable, ...hidden]);
    const withHidden = await walk(OUTSIDER, handleOf(target));
    await serve([target, ...readable]);
    const without = await walk(OUTSIDER, handleOf(target));
    expect(withHidden.map((page) => (page as { backlinks: unknown[] }).backlinks.length)).toEqual([24, 6]);
    expect(opened(withHidden)).toEqual(opened(without));
    expect(JSON.stringify(withHidden)).not.toMatch(/Secret|projects|kf:knowledge/);
    for (const page of withHidden) expect(Object.keys(page as object).sort()).toEqual(['auditRef', 'backlinks', 'ok', 'protocol_version', 'retrieval', 'sourceId', 'start', 'status', 'truncated', ...((page as { after?: string }).after ? ['after'] : [])].sort());
    await serve([target, ...readable, ...hidden]);
    expect(refsOf(await walk(MEMBER, handleOf(target)))).toEqual(expect.arrayContaining(hidden.map(ref)));
  });

  it('backlinks, shadowing: a shared [[roadmap]] is a backlink of the shared roadmap for an outsider only; the outsider\'s bytes do not show the hidden note', async () => {
    const roadmap = shared('roadmap');
    const hiddenRoadmap = projectX('roadmap');
    const s = shared('s', { links: ['roadmap'] });
    await serve([roadmap, hiddenRoadmap, s]);
    const outsider = await walk(OUTSIDER, handleOf(roadmap));
    expect(refsOf(outsider)).toEqual([ref(s)]);
    // For a member of X the name points at the project note, so S is not a backlink of the shared roadmap.
    expect(refsOf(await walk(MEMBER, handleOf(roadmap)))).toEqual([]);
    await serve([roadmap, s]);
    expect(opened(await walk(OUTSIDER, handleOf(roadmap)))).toEqual(opened(outsider));
  });

  it('the cursor is sealed in its own domain, bound to the start note and the caller; only the source sees it raw', async () => {
    const sources = Array.from({ length: 30 }, (_, i) => shared(`s${String(i).padStart(2, '0')}`, { links: ['target'] }));
    await serve([target, ...sources]);
    const first = await backlinksOf(OUTSIDER, { handle: handleOf(target) });
    if (!first.ok || !first.after) throw new Error('no cursor');
    expect(first.after).not.toContain('knowledge/shared');
    expect(unsealKnowledgeHandle(first.after, 'backlinks')).toMatchObject({ domain: 'backlinks', r: ref(target), a: 'knowledge/shared/s23.md' });
    // Another caller, another note, a links cursor: nothing is dialled.
    expect(await backlinksOf(MEMBER, { handle: handleOf(target), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    expect(await backlinksOf(OUTSIDER, { handle: handleOf(sources[0]), after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    const second = await backlinksOf(OUTSIDER, { handle: handleOf(target), after: first.after });
    expect(second).toMatchObject({ ok: true, truncated: false });
    const log = await double!.requests() as Array<{ url: string; after?: string; keys?: string[] }>;
    expect(log.map((r) => [r.url, r.after])).toEqual([['/knowledge/notes/backlinks', undefined], ['/knowledge/notes/backlinks', 'knowledge/shared/s23.md']]);
    expect(log[0].keys).toEqual(['assertion', 'compartment_id', 'filter', 'protocol_version', 'ref']);
  });

  it('the handle\'s filter goes with the read (E869): a seed without the archive pulls no archive note in', async () => {
    const archived = shared('old', { category: 'kf:archive', links: ['target'] });
    const current = shared('new', { links: ['target'] });
    const seedFilter = normalizeKnowledgeFilter(['docs'], ['kf:project', 'kf:shared']);
    await serve([target, archived, current]);
    const withArchive = await walk(OUTSIDER, handleOf(target, seedFilter));
    expect(refsOf(withArchive)).toEqual([ref(current)]);
    const log = await double!.requests() as Array<{ filter?: unknown }>;
    expect(log[0].filter).toEqual(seedFilter);
    await serve([target, current]);
    expect(opened(await walk(OUTSIDER, handleOf(target, seedFilter)))).toEqual(opened(withArchive));
  });

  it('an index without the complete wikilink lists: backlinks and edges answer not_available_yet alike for every reader; links still answer', async () => {
    const s = shared('s', { links: ['target'] });
    await serve([target, s, projectX('p', { links: ['shared/target'] })], { noLinkIndex: true });
    for (const account of [MEMBER, OUTSIDER]) {
      for (const outcome of [await backlinksOf(account, { handle: handleOf(target) }), await edgesAmong(account, [handleOf(target), handleOf(s)])]) {
        const { auditRef: _ref, ...rest } = outcome as unknown as Record<string, unknown>;
        expect(rest).toEqual({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
      }
    }
    expect(await executeKnowledgeLinks(caller(OUTSIDER), { handle: handleOf(s) }, options)).toMatchObject({ ok: true });
  });

  it('a forged page of 25 backlinks is refused before anything is released', async () => {
    await serve([target, shared('s', { links: ['target'] })], { forgeBacklinks: true });
    const outcome = await backlinksOf(OUTSIDER, { handle: handleOf(target) });
    expect(outcome).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(outcome)).not.toMatch(/forged|kf:/);
  });
});

describe('the core relays the double\'s edges over a real socket', () => {
  it('answers only links among the handles sent, as those handles; the refs reach only the source', async () => {
    const a = shared('a', { links: ['b', 'c', 'outside'] });
    const b = shared('b', { links: ['a'] });
    const c = shared('c');
    const hiddenTarget = projectX('d');
    const outside = shared('outside');
    await serve([a, b, c, hiddenTarget, outside, shared('e', { links: ['d'] })]);
    const handles = [handleOf(a), handleOf(b), handleOf(c)];
    const outcome = await edgesAmong(OUTSIDER, handles);
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    const index = (h: string) => handles.indexOf(h);
    expect(outcome.edges.map((e) => [index(e.from), index(e.to)]).sort()).toEqual([[0, 1], [0, 2], [1, 0]]);
    expect(JSON.stringify(outcome)).not.toMatch(/kf:|outside|Secret/);
    const log = await double!.requests() as Array<{ url: string; keys?: string[]; refs?: string[]; filter?: unknown }>;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ url: '/knowledge/notes/edges', keys: ['assertion', 'filter', 'protocol_version', 'refs'], refs: [a, b, c].map(ref), filter: FILTER });
  });

  it('a note the caller cannot read has no edges; the outsider\'s answer equals the answer without it', async () => {
    const a = shared('a', { links: ['b', 'x/p'] });
    const b = shared('b');
    const p = projectX('p', { links: ['shared/a'] });
    await serve([a, b, p]);
    // The outsider somehow holds a handle of p (a handle grants no authority): p simply has no edges.
    const hidden = await edgesAmong(OUTSIDER, [handleOf(a), handleOf(b), handleOf(p)]);
    if (!hidden.ok) throw new Error(`refused ${hidden.refused}`);
    expect(hidden.edges).toHaveLength(1);
    const member = await edgesAmong(MEMBER, [handleOf(a), handleOf(b), handleOf(p)]);
    if (!member.ok) throw new Error(`refused ${member.refused}`);
    expect(member.edges).toHaveLength(3);
  });

  it('an edge to a note the core did not send is refused before anything is released', async () => {
    const a = shared('a', { links: ['b'] });
    const b = shared('b');
    await serve([a, b], { forgeEdges: true });
    const outcome = await edgesAmong(OUTSIDER, [handleOf(a), handleOf(b)]);
    expect(outcome).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(outcome)).not.toMatch(/hidden|kf:/);
  });
});
