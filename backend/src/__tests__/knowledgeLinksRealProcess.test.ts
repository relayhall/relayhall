/**
 * Knowledge views design v5 section 5 (slice S2), as amended by v6 items b, d,
 * f and j: the core's outgoing links relay against a RelayBrain DOUBLE that
 * runs in its OWN PROCESS and is dialled over a real socket, through the core's
 * real dial client, outbound address policy and TLS (support/
 * relayBrainNotesDouble.ts). Only the database rows are fixtures.
 *
 * What it measures is the core's half of the design's S2 tests over the wire:
 * - "A note with 60 links answers 24 + 24 + 12 across three pages; no answer
 *   exceeds 25 refs": paged by the core's sealed cursors, the raw cursor seen
 *   only by the source;
 * - "a note linking readable A, a hidden B and a dangling C gives only A, and
 *   the bytes are equal with and without B": the core's answers, every handle
 *   opened, are equal whether the double holds the hidden note or not;
 * - item j, name shadowing: `[[roadmap]]` with a hidden projects/x/roadmap and
 *   a shared roadmap: a non-member's answers are equal with and without the
 *   hidden note and the link opens the shared note; a member of X gets the
 *   project note. The core never resolves the name itself;
 * - a hidden start note and an absent one: one concealed refusal;
 * - before K1 the neighbourhood answers not_available_yet, named;
 * - "a forged source answer with 26 refs is refused before release".
 *
 * It needs this host's non-internal IPv4 address (the outbound policy refuses
 * loopback unconditionally), as kw1KnowledgeOutboundPolicy.test.ts does; it
 * fails rather than skips without one.
 */
jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

import crypto from 'crypto';
import os from 'os';
import { pool } from '../db/connection';
import { sealKnowledgeHandle, unsealKnowledgeHandle, resetKnowledgeHandleKeysetCache } from '../services/KnowledgeHandleSealer';
import { executeKnowledgeLinks } from '../services/KnowledgeLinksExecutor';
import { executeKnowledgeNeighbourhood } from '../services/KnowledgeNeighbourhoodExecutor';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';
import { startRelayBrainNotesDouble, type DoubleNote, type RunningDouble } from './support/relayBrainNotesDouble';

jest.setTimeout(60000);

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OUTSIDER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SHARED = '11111111-1111-4111-8111-111111111111';
const PROJECT_X = '22222222-2222-4222-8222-222222222222';
const FILTER = normalizeKnowledgeFilter(['docs']);
const CATEGORIES = ['kf:project', 'kf:shared'];

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) if (entry.family === 'IPv4' && !entry.internal) return entry.address;
  }
  return null;
}

const assertionKey = crypto.generateKeyPairSync('ed25519');
const host = firstExternalIpv4();
const certificate = generateSelfSignedCertificate({ commonName: 's2-relaybrain-double', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1', ...(host ? [host] : [])] });
let double: RunningDouble | null = null;

const shared = (name: string, links: string[] = [], title = `Shared ${name}`): DoubleNote => ({
  path: `knowledge/shared/${name}.md`, title, compartment: SHARED, category: 'kf:shared', links,
});
const projectX = (name: string, links: string[] = []): DoubleNote => ({
  path: `knowledge/projects/x/${name}.md`, title: `Project X ${name}`, compartment: PROJECT_X, category: 'kf:project', links,
});
const ref = (note: DoubleNote) => `kf:${encodeURI(note.path)}`;

async function serve(notes: DoubleNote[], forge = false, noIndex = false): Promise<void> {
  if (double) await double.stop();
  double = await startRelayBrainNotesDouble({
    host: host as string, cert: certificate.cert, key: certificate.key,
    assertionPublicKey: crypto.createPublicKey(assertionKey.privateKey).export({ type: 'spki', format: 'pem' }) as string,
    audience: SOURCE,
    readers: { [MEMBER]: [SHARED, PROJECT_X], [OUTSIDER]: [SHARED] },
    notes, forge, noIndex,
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
        knowledge_core_credential_ref: 'brain/core',
        descriptor: v2({ notes: { protocol_version: 1, neighbourhood: true, links: true, list: true } }),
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
const handleOf = (note: DoubleNote) => sealKnowledgeHandle({ s: SOURCE, dv: 1, c: note.compartment, r: ref(note), f: FILTER });
const links = (account: string, note: DoubleNote, after?: string) => executeKnowledgeLinks(
  caller(account), { handle: handleOf(note), ...(after ? { after } : {}) }, { issuer: 'https://board.example/api', trustAnchors: certificate.cert },
);
/** Every sealed token opened (minus its mint time and the random IV), the audit reference dropped. */
function opened(answer: unknown): unknown {
  return JSON.parse(JSON.stringify(answer, (key, value) => {
    if (key === 'auditRef') return undefined;
    if ((key === 'handle' || key === 'after') && typeof value === 'string') {
      const { iat: _iat, ...rest } = unsealKnowledgeHandle(value, key === 'after' ? 'links' : undefined);
      return rest;
    }
    return value;
  }));
}

describe('the core relays the double over a real socket', () => {
  it('a note with 60 links answers 24 + 24 + 12 across three pages, no answer above 25 refs, the raw cursor only at the source', async () => {
    const names = Array.from({ length: 60 }, (_, i) => `t${String(i).padStart(2, '0')}`);
    const targets = names.map((name) => shared(name));
    const start = shared('sixty links', names);
    await serve([start, ...targets]);
    const sizes: number[] = [];
    let after: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 3; page += 1) {
      const outcome = await links(OUTSIDER, start, after);
      if (!outcome.ok) throw new Error(`refused ${outcome.refused}`);
      expect(1 + outcome.links.length).toBeLessThanOrEqual(25);
      sizes.push(outcome.links.length);
      for (const entry of outcome.links) seen.add(unsealKnowledgeHandle(entry.handle).r);
      expect(JSON.stringify(outcome)).not.toMatch(/o:\d+|kf:knowledge/);
      after = outcome.after;
      expect(outcome.truncated).toBe(page < 2);
    }
    expect(sizes).toEqual([24, 24, 12]);
    expect(seen.size).toBe(60);
    const log = await double!.requests();
    expect(log.map((r) => r.after)).toEqual([undefined, 'o:23', 'o:47']);
  });

  it('readable A, hidden B and dangling C: only A, and the core\'s answers are equal with and without B', async () => {
    const a = shared('a');
    const b = projectX('b');
    const start = shared('start', ['a', 'projects/x/b', 'b', 'c-dangling']);
    await serve([start, a, b]);
    const withB = await links(OUTSIDER, start);
    await serve([start, a]);
    const withoutB = await links(OUTSIDER, start);
    if (!withB.ok || !withoutB.ok) throw new Error('refused');
    expect(withB.links.map((l) => [unsealKnowledgeHandle(l.handle).r, l.raw, l.title])).toEqual([[ref(a), 'a', 'Shared a']]);
    expect(opened(withB)).toEqual(opened(withoutB));
    expect(JSON.stringify(withB)).not.toMatch(/Project X|projects/);
    // A member of X reads the same note and gets B.
    await serve([start, a, b]);
    const member = await links(MEMBER, start);
    if (!member.ok) throw new Error('refused');
    expect(member.links.map((l) => unsealKnowledgeHandle(l.handle).r)).toEqual([ref(a), ref(b)]);
  });

  it('item j, name shadowing: a non-member\'s [[roadmap]] opens the shared roadmap whether or not a hidden one exists; a member gets the project note', async () => {
    const hidden = projectX('roadmap');
    const visible = shared('roadmap');
    const start = shared('plans', ['roadmap']);
    await serve([start, hidden, visible]);
    const outsiderWith = await links(OUTSIDER, start);
    const member = await links(MEMBER, start);
    await serve([start, visible]);
    const outsiderWithout = await links(OUTSIDER, start);
    if (!outsiderWith.ok || !outsiderWithout.ok || !member.ok) throw new Error('refused');
    expect(outsiderWith.links.map((l) => unsealKnowledgeHandle(l.handle).r)).toEqual([ref(visible)]);
    expect(opened(outsiderWith)).toEqual(opened(outsiderWithout));
    expect(member.links.map((l) => unsealKnowledgeHandle(l.handle).r)).toEqual([ref(hidden)]);
  });

  it('a hidden start note and an absent one are one concealed refusal', async () => {
    const hiddenStart = projectX('secret', ['a']);
    await serve([hiddenStart, shared('a')]);
    const hidden = await links(OUTSIDER, hiddenStart);
    const absent = await links(OUTSIDER, projectX('never-written'));
    for (const outcome of [hidden, absent]) expect(outcome).toMatchObject({ ok: false, refused: 'source_refused', code: 'refused' });
    const { auditRef: _a, ...hiddenRest } = hidden as unknown as Record<string, unknown>;
    const { auditRef: _b, ...absentRest } = absent as unknown as Record<string, unknown>;
    expect(hiddenRest).toEqual(absentRest);
  });

  it('before K1 the neighbourhood read answers not_available_yet, named, with nothing released', async () => {
    const start = shared('start', ['a']);
    await serve([start, shared('a')]);
    const outcome = await executeKnowledgeNeighbourhood(caller(OUTSIDER), { handle: handleOf(start) }, { issuer: 'https://board.example/api', trustAnchors: certificate.cert });
    expect(outcome).toMatchObject({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
    expect(Object.keys(outcome).sort()).toEqual(['auditRef', 'code', 'ok', 'refused']);
  });

  it('without its link index the source answers not_available_yet to every links read: named alike for a member, an outsider, a hidden and an absent start', async () => {
    const start = shared('start', ['a']);
    const hidden = projectX('secret', ['a']);
    await serve([start, hidden, shared('a')], false, true);
    const outcomes = [await links(MEMBER, start), await links(OUTSIDER, start), await links(OUTSIDER, hidden), await links(OUTSIDER, projectX('never-written'))];
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
      const { auditRef: _ref, ...rest } = outcome as unknown as Record<string, unknown>;
      expect(rest).toEqual({ ok: false, refused: 'not_available_yet', code: 'not_available_yet' });
    }
  });

  it('a forged source answer of 25 links (26 refs) is refused before anything is released', async () => {
    const start = shared('start', ['a']);
    await serve([start, shared('a')], true);
    const outcome = await links(OUTSIDER, start);
    expect(outcome).toMatchObject({ ok: false, refused: 'source_protocol_error', code: 'source_protocol_error' });
    expect(JSON.stringify(outcome)).not.toMatch(/forged|kf:/);
  });
});
