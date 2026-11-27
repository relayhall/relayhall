/**
 * Knowledge views design v5 section 12 (slice S4), as amended by v6 items a, d,
 * e and g: the core's note list relay against a RelayBrain DOUBLE that runs in
 * its OWN PROCESS and is dialled over a real socket, through the core's real
 * dial client, outbound address policy and TLS (support/relayBrainNotesDouble.ts).
 * Only the database rows are fixtures.
 *
 * What it measures is the core's half of the design's S4 tests over the wire:
 * - "No unreadable note is listed": an outsider's pages over a vault holding
 *   project-X notes interleaved with shared ones carry none of them, and are
 *   byte-equal (every token opened) with and without them, cursors and
 *   `truncated` included;
 * - "Two callers get byte-equal pages over the common set": a member's and an
 *   outsider's pages over shared-only notes carry the same notes;
 * - "The cursor is bound to the filter": a cursor read under one narrowing
 *   continues nothing under another, and the source never sees it;
 * - paging: 60 readable notes answer 24 + 24 + 12, the raw cursor seen only by
 *   the source; a page whose every confirm read refused still advances;
 * - before the link index (no K1) the list answers not_available_yet, named,
 *   alike for every reader;
 * - a forged page of 25 notes is refused before anything is released.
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
import { unsealKnowledgeHandle, resetKnowledgeHandleKeysetCache } from '../services/KnowledgeHandleSealer';
import { executeKnowledgeNotesList } from '../services/KnowledgeNotesListExecutor';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';
import { startRelayBrainNotesDouble, type DoubleNote, type RunningDouble } from './support/relayBrainNotesDouble';

jest.setTimeout(60000);

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OUTSIDER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SHARED = '11111111-1111-4111-8111-111111111111';
const PROJECT_X = '22222222-2222-4222-8222-222222222222';
const CATEGORIES = ['kf:project', 'kf:shared'];

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) if (entry.family === 'IPv4' && !entry.internal) return entry.address;
  }
  return null;
}

const assertionKey = crypto.generateKeyPairSync('ed25519');
const host = firstExternalIpv4();
const certificate = generateSelfSignedCertificate({ commonName: 's4-relaybrain-double', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1', ...(host ? [host] : [])] });
let double: RunningDouble | null = null;

const shared = (name: string, extra: Partial<DoubleNote> = {}): DoubleNote => ({
  path: `knowledge/shared/${name}.md`, title: `Shared ${name}`, compartment: SHARED, category: 'kf:shared', snippet: `about ${name}`, ...extra,
});
const projectX = (name: string, extra: Partial<DoubleNote> = {}): DoubleNote => ({
  path: `knowledge/projects/x/${name}.md`, title: `Shared ${name}`, compartment: PROJECT_X, category: 'kf:project', snippet: `secret ${name}`, ...extra,
});
const ref = (note: DoubleNote) => `kf:${encodeURI(note.path)}`;

async function serve(notes: DoubleNote[], options: { forgeList?: boolean; noIndex?: boolean; preG6a?: boolean } = {}): Promise<void> {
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
    options: [], knowledgeSource: { classes: [{ key: 'documents', content: 'mixed' }], compartments: [], protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: CATEGORIES, ...extra },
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
        descriptor: v2({ notes: { protocol_version: 1, links: true, list: true } }),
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
const list = (account: string, input: Record<string, unknown> = {}) => executeKnowledgeNotesList(
  caller(account), { sourceId: SOURCE, ...input }, { issuer: 'https://board.example/api', trustAnchors: certificate.cert },
);
/** Every sealed token opened (minus its mint time and the random IV), the audit reference dropped. */
function opened(answer: unknown): unknown {
  return JSON.parse(JSON.stringify(answer, (key, value) => {
    if (key === 'auditRef') return undefined;
    if ((key === 'handle' || key === 'after') && typeof value === 'string') {
      const { iat: _iat, ...rest } = unsealKnowledgeHandle(value, key === 'after' ? 'list' : undefined);
      return rest;
    }
    return value;
  }));
}
/** A whole walk: every page of one list, by the core's sealed cursors. */
async function walk(account: string, input: Record<string, unknown> = {}): Promise<unknown[]> {
  const pages: unknown[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const outcome = await list(account, { ...input, ...(after ? { after } : {}) });
    if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
    pages.push(outcome);
    if (!outcome.truncated) return pages;
    after = outcome.after;
  }
  throw new Error('the walk did not end');
}
const refsOf = (pages: unknown[]) => pages.flatMap((page) => (page as { notes: Array<{ handle: string }> }).notes.map((n) => unsealKnowledgeHandle(n.handle).r));

describe('the core relays the double\'s list over a real socket', () => {
  it('60 readable notes answer 24 + 24 + 12 across three pages, the raw cursor only at the source', async () => {
    const notes = Array.from({ length: 60 }, (_, i) => shared(`n${String(i).padStart(2, '0')}`));
    await serve(notes);
    const pages = await walk(OUTSIDER);
    expect(pages.map((page) => (page as { notes: unknown[] }).notes.length)).toEqual([24, 24, 12]);
    expect(new Set(refsOf(pages)).size).toBe(60);
    for (const page of pages) expect(JSON.stringify(page)).not.toMatch(/kf:knowledge|\["shared/);
    const log = await double!.requests() as Array<{ url: string; after?: string; keys?: string[]; order?: string }>;
    expect(log.map((r) => r.after)).toEqual([undefined, '["shared n23","kf:knowledge/shared/n23.md"]', '["shared n47","kf:knowledge/shared/n47.md"]']);
    expect(log[0].keys).toEqual(['assertion', 'filter', 'order', 'protocol_version']);
  });

  it('no unreadable note is listed: an outsider\'s whole walk is byte-equal with and without interleaved project-X notes', async () => {
    // Hidden notes sit among the readable ones in title order (the design's page-boundary fixture: inside the first
    // 25 index positions, interleaved), so a filter after the page limit would change the pages and the cursors.
    const readable = Array.from({ length: 30 }, (_, i) => shared(`n${String(i).padStart(2, '0')}`));
    const hidden = [3, 7, 11, 15, 19].map((i) => projectX(`n${String(i).padStart(2, '0')}a`));
    await serve([...readable, ...hidden]);
    const withHidden = await walk(OUTSIDER);
    await serve(readable);
    const without = await walk(OUTSIDER);
    expect(withHidden.map((page) => (page as { notes: unknown[] }).notes.length)).toEqual([24, 6]);
    expect(opened(withHidden)).toEqual(opened(without));
    expect(JSON.stringify(withHidden)).not.toMatch(/secret|projects|n03a/);
    // A member of X gets them.
    await serve([...readable, ...hidden]);
    const member = await walk(MEMBER);
    expect(refsOf(member)).toEqual(expect.arrayContaining(hidden.map(ref)));
  });

  it('two callers get the same notes over the common set', async () => {
    const notes = Array.from({ length: 30 }, (_, i) => shared(`n${String(i).padStart(2, '0')}`));
    await serve(notes);
    const member = await walk(MEMBER);
    const outsider = await walk(OUTSIDER);
    const notesOf = (pages: unknown[]) => (opened(pages) as Array<{ notes: Array<Record<string, unknown>> }>).flatMap((page) => page.notes);
    // Slice N1 (stable note id design v2, Q1 A): each caller has its own note ids; everything else is the same.
    const withoutIds = (pages: unknown[]) => notesOf(pages).map(({ noteId: _id, ...rest }) => rest);
    expect(withoutIds(member)).toEqual(withoutIds(outsider));
    notesOf(member).forEach((entry, i) => expect(entry.noteId).not.toEqual(notesOf(outsider)[i].noteId));
  });

  it('the cursor is bound to the filter and the narrowing: it continues nothing under another, and the source never sees it', async () => {
    const notes = [...Array.from({ length: 30 }, (_, i) => shared(`n${String(i).padStart(2, '0')}`, { type: i % 2 ? 'moc' : 'note' }))];
    await serve(notes);
    const first = await list(OUTSIDER, { order: 'path' });
    if (!first.ok || !first.after) throw new Error('no cursor');
    for (const input of [{ order: 'title' }, { order: 'path', type: 'moc' }, { order: 'path', category: 'kf:shared' }, { order: 'path', compartment: SHARED }]) {
      expect(await list(OUTSIDER, { ...input, after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    }
    expect(await list(MEMBER, { order: 'path', after: first.after })).toMatchObject({ ok: false, refused: 'invalid_cursor' });
    const log = await double!.requests();
    expect(log).toHaveLength(1);
    // The type narrowing lists only maps of content.
    const mocs = await walk(OUTSIDER, { type: 'moc' });
    expect(refsOf(mocs)).toHaveLength(15);
  });

  it('a page whose every confirm read refused still advances: empty, partial, truncated, and the next page follows', async () => {
    const stale = Array.from({ length: 24 }, (_, i) => shared(`a${String(i).padStart(2, '0')}`, { stale: true }));
    const fresh = Array.from({ length: 3 }, (_, i) => shared(`b${i}`));
    await serve([...stale, ...fresh]);
    const first = await list(OUTSIDER);
    if (!first.ok) throw new Error('refused');
    expect([first.notes.length, first.truncated, first.retrieval]).toEqual([0, true, { status: 'partial', reasons: ['ingest-stale'] }]);
    const second = await list(OUTSIDER, { after: first.after });
    if (!second.ok) throw new Error('refused');
    expect(second.notes.map((n) => n.title)).toEqual(['Shared b0', 'Shared b1', 'Shared b2']);
    expect(second.truncated).toBe(false);
  });

  it('before the link index the list answers not_available_yet, named alike for a member and an outsider', async () => {
    await serve([shared('a'), projectX('b')], { noIndex: true });
    for (const account of [MEMBER, OUTSIDER]) {
      const outcome = await list(account);
      const { auditRef: _ref, ...rest } = outcome as unknown as Record<string, unknown>;
      expect(rest).toEqual({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
    }
  });

  it('a forged page of 25 notes is refused before anything is released', async () => {
    await serve([shared('a')], { forgeList: true });
    const outcome = await list(OUTSIDER);
    expect(outcome).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(outcome)).not.toMatch(/forged|kf:/);
  });

  it('the filter the core sends is the source\'s default scope', async () => {
    await serve([shared('a')]);
    await list(OUTSIDER);
    const log = await double!.requests() as Array<{ filter?: unknown }>;
    expect(log[0].filter).toEqual(normalizeKnowledgeFilter(['docs']));
  });

  it('KV-G6b real socket: relays grouped clusters with Project+Group concealment, and maps pre-G6a 400 invalid_request to source_protocol_error', async () => {
    const GROUP_COMP = '33333333-3333-4333-8333-333333333333';
    const hiddenGroupNote = { path: 'knowledge/groups/g1/secret-moc.md', title: 'Hidden Group MOC', compartment: GROUP_COMP, category: 'kf:shared', type: 'moc' };
    await serve([shared('s1', { type: 'moc' }), projectX('p1', { type: 'moc' }), hiddenGroupNote]);
    const outsiderComp = await list(OUTSIDER, { group: 'compartment' });
    const outsiderMoc = await list(OUTSIDER, { group: 'moc' });
    await serve([shared('s1', { type: 'moc' })]);
    const baselineComp = await list(OUTSIDER, { group: 'compartment' });
    const baselineMoc = await list(OUTSIDER, { group: 'moc' });
    const stripAudit = (v: unknown) => JSON.parse(JSON.stringify(v, (k, val) => (k === 'auditRef' || k === 'handle' ? undefined : val)));
    expect(stripAudit(outsiderComp)).toEqual(stripAudit(baselineComp));
    expect(stripAudit(outsiderMoc)).toEqual(stripAudit(baselineMoc));

    await serve([shared('s1', { type: 'moc' })], { preG6a: true });
    const preG6aOut = await list(OUTSIDER, { group: 'compartment' });
    expect(preG6aOut).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
  });
});
