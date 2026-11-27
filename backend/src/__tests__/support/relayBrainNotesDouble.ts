/**
 * __tests__/support/relayBrainNotesDouble.ts — a RelayBrain NOTES DOUBLE in
 * its OWN PROCESS, for the real-process test of knowledge views slice S2
 * (knowledgeLinksRealProcess.test.ts).
 *
 * The double is a separate Node process that serves HTTPS on a private address
 * with a certificate minted per run (selfSignedCertificate.ts), so the core
 * dials it through its real dial client, outbound policy and TLS, exactly as
 * it dials RelayBrain. It speaks the vault notes door's wire contract
 * (RelayBrain V1, as the design and amendment v6 state it):
 *
 *   POST /knowledge/notes/links          {protocol_version, assertion, filter, ref, compartment_id, after?}
 *   POST /knowledge/notes/neighbourhood  answers {status:'refused', code:'not_available_yet'} (an index before K1)
 *   POST /knowledge/notes/list           {protocol_version, assertion, filter, compartment_id?, note_type?, order?, after?}
 *                                        (slice S4)
 *
 * The list, as RelayBrain's vault list decides it: every note in order (title
 * case-folded then ref, or ref alone for `path`), filtered BEFORE the page limit
 * to the notes this reader may read (and the narrowing and filter categories);
 * at most 24 per page, `truncated` from one further admitted note; a `stale`
 * note is admitted by the metadata but refused at its confirm read, so it is
 * dropped, the answer is partial (ingest-stale) and no replacement is read; the
 * cursor is the JSON order key of the last CONSIDERED note, so it advances even
 * when a whole page is refused.
 *
 * and decides, for the reader the core's assertion names, what RelayBrain's
 * rules decide: the assertion is verified (EdDSA, the core's public key, the
 * audience); a start note the reader cannot read and an absent one are the
 * same `refused`; each wikilink of the body resolves PER READER (v6 item j):
 * the full path first, then the stem among notes in path order, only among
 * the notes this reader may read; a link to a note the reader cannot read and
 * a link to nothing are left out alike; one spelling per target; at most 24
 * admitted links per page and a cursor naming the last considered body
 * position. It is a model of the source, not the source: RelayBrain's own
 * suites measure the source; this one measures that the CORE relays the
 * source's answer over a real socket and adds nothing to it.
 *
 * A `forge` mode answers 25 links (26 refs) to show the core refuses it; a
 * `forgeList` mode answers a list page of 25 notes.
 *
 * Backlinks and graph design v1 section 3.3 (slice G3) adds two reads:
 *
 *   POST /knowledge/notes/backlinks  {protocol_version, assertion, filter, ref, compartment_id, after?}
 *   POST /knowledge/notes/edges      {protocol_version, assertion, filter, refs}
 *
 * Backlinks of B, for this reader: every note A the reader may read (A ≠ B,
 * in the filter's categories) with a body whose PER-READER target is B, in
 * source path order, filtered BEFORE the page limit; at most 24, `truncated`
 * from one further candidate; a `stale` source is dropped at its confirm read
 * (partial, no replacement); the cursor names the last CONSIDERED source path.
 * Edges among the refs sent: A → B for every held A, B the reader may read with
 * a body of A whose per-reader target is B. `noLinkIndex` answers both with
 * not_available_yet (an index without each note's complete wikilink list)
 * while links and list still answer; `forgeBacklinks` answers 25 backlinks and
 * `forgeEdges` an edge to a note the core did not send.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

export interface DoubleNote {
  /** Vault-relative path, e.g. `knowledge/shared/roadmap.md`. */
  path: string;
  title: string;
  /** The compartment id the note maps to (shared, or a project's). */
  compartment: string;
  category: string;
  /** The wikilink bodies of the note, in body order (what `[[…]]` holds). */
  links?: string[];
  /** The note's front-matter type (the list's `note_type` narrowing), e.g. `moc`. */
  type?: string;
  /** The list's snippet of the note. */
  snippet?: string;
  /** Admitted by the index metadata but refused at its confirm read (the staleness window). */
  stale?: boolean;
}

export interface DoubleConfig {
  host: string;
  cert: string;
  key: string;
  /** The core's assertion public key, SPKI PEM. */
  assertionPublicKey: string;
  /** The Service id the assertion must be addressed to. */
  audience: string;
  /** Which compartments each assertion subject may read. */
  readers: Record<string, string[]>;
  notes: DoubleNote[];
  forge?: boolean;
  /** A list page of 25 notes (one past the bound). */
  forgeList?: boolean;
  /** No link index: every links and list read answers not_available_yet, for every reader (the KV-5 source). */
  noIndex?: boolean;
  /** An index without the complete wikilink lists: backlinks and edges answer not_available_yet (slice G3). */
  noLinkIndex?: boolean;
  /** A backlinks page of 25 notes (one past the bound). */
  forgeBacklinks?: boolean;
  /** An edges answer naming a note the core did not send. */
  forgeEdges?: boolean;
  /** Simulate a pre-G6a source that rejects `group` with 400 invalid_request. */
  preG6a?: boolean;
}

/** The double's program: plain Node, no imports beyond the standard library. */
const PROGRAM = String.raw`
const https = require('https');
const crypto = require('crypto');
const config = JSON.parse(process.env.RB_DOUBLE_CONFIG);
const PAGE = 24;
const byPath = new Map(config.notes.map((n) => [n.path, n]));
const ordered = [...config.notes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const ref = (path) => 'kf:' + encodeURI(path);
const pathOf = (r) => { try { return typeof r === 'string' && r.startsWith('kf:') ? decodeURI(r.slice(3)) : null; } catch { return null; } };
const norm = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const stem = (p) => p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/, '');
const log = [];
function verify(assertion) {
  const parts = String(assertion).split('.');
  if (parts.length !== 3) return null;
  const ok = crypto.verify(null, Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey(config.assertionPublicKey), Buffer.from(parts[2], 'base64url'));
  if (!ok) return null;
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  return claims.aud === config.audience && claims.exp > Date.now() / 1000 ? claims : null;
}
function resolve(raw, readable) {
  const body = raw.split('|')[0].split('#')[0].trim();
  if (body.includes('/')) {
    const want = norm(body.replace(/\.md$/i, ''));
    const hit = ordered.find((n) => readable(n) && norm(n.path.replace(/\.md$/, '')) === want);
    if (hit) return hit;
  }
  const name = norm(body.slice(body.lastIndexOf('/') + 1).replace(/\.md$/i, ''));
  return ordered.find((n) => readable(n) && norm(stem(n.path)) === name) || null;
}
const entry = (n) => ({ ref: ref(n.path), title: n.title, contentKind: 'docs', category: n.category, compartment: { id: n.compartment, label: 'vault area' } });
function links(r, claims) {
  const scope = new Set(config.readers[claims.sub] || []);
  const readable = (n) => scope.has(n.compartment);
  const startPath = pathOf(r.ref);
  const start = startPath ? byPath.get(startPath) : null;
  if (!start || !readable(start) || start.compartment !== r.compartment_id) return { protocol_version: 2, status: 'refused', code: 'refused' };
  const bodyLinks = start.links || [];
  let first = 0;
  if (r.after !== undefined) {
    const m = /^o:(\d+)$/.exec(String(r.after));
    if (!m) throw new Error('cursor');
    first = Number(m[1]) + 1;
  }
  const seen = new Set();
  const firstAt = new Map();
  bodyLinks.forEach((raw, i) => { const t = resolve(raw, readable); if (t && !firstAt.has(t.path)) firstAt.set(t.path, i); });
  const out = [];
  let last = null;
  let lookahead = false;
  for (let i = first; i < bodyLinks.length; i++) {
    const t = resolve(bodyLinks[i], readable);
    if (!t || t.path === start.path || firstAt.get(t.path) !== i || seen.has(t.path)) continue;
    if (out.length === PAGE) { lookahead = true; break; }
    seen.add(t.path);
    out.push({ ...entry(t), raw: bodyLinks[i] });
    last = i;
  }
  if (config.forge) {
    for (let i = out.length; i < PAGE + 1; i++) out.push({ ...entry(start), ref: ref('knowledge/shared/forged-' + i + '.md'), raw: 'forged-' + i });
  }
  const answer = { protocol_version: 2, status: 'links', start: entry(start), links: out, truncated: lookahead, retrieval: { status: 'complete', reasons: [] } };
  if (lookahead) answer.after = 'o:' + last;
  return answer;
}
function list(r, claims) {
  const scope = new Set(config.readers[claims.sub] || []);
  const order = r.order === undefined ? 'title' : r.order;
  if (order !== 'title' && order !== 'path') throw new Error('order');
  if (r.group !== undefined) {
    if (config.preG6a || !['compartment', 'category', 'moc'].includes(r.group)) throw new Error('group');
  }
  let after = null;
  if (r.after !== undefined) {
    after = JSON.parse(String(r.after));
    if (!Array.isArray(after) || after.length !== 2 || !after.every((x) => typeof x === 'string')) throw new Error('cursor');
  }
  const categories = r.filter && Array.isArray(r.filter.categories) ? new Set(r.filter.categories) : null;
  const key = (n) => (order === 'path' ? ['', ref(n.path)] : [n.title.toLowerCase(), ref(n.path)]);
  const cmp = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  const admitted = (n) => scope.has(n.compartment) && (!categories || categories.has(n.category))
    && (r.compartment_id === undefined || n.compartment === r.compartment_id) && (r.note_type === undefined || n.type === r.note_type);
  const sortedReadable = [...config.notes].sort((a, b) => cmp(key(a), key(b))).filter(admitted);

  if (r.group === 'compartment' || r.group === 'category') {
    const seen = new Set();
    const allClusters = [];
    for (const n of sortedReadable.filter((x) => !x.stale)) {
      if (r.group === 'compartment' && !seen.has(n.compartment)) {
        seen.add(n.compartment);
        allClusters.push({ clusterId: 'cluster:compartment:' + n.compartment, kind: 'compartment', label: n.compartment === '11111111-1111-4111-8111-111111111111' ? 'Shared' : 'Project', category: null, compartment: n.compartment });
      } else if (r.group === 'category' && !seen.has(n.category)) {
        seen.add(n.category);
        allClusters.push({ clusterId: 'cluster:category:' + n.category, kind: 'category', label: n.category, category: n.category, compartment: null });
      }
    }
    const truncatedClusters = allClusters.length > 60;
    return { protocol_version: 2, status: 'list', clusters: allClusters.slice(0, 60), truncatedClusters, notes: [], truncated: false, retrieval: { status: 'complete', reasons: [] } };
  }

  const candidateNotes = r.group === 'moc' ? sortedReadable.filter((n) => n.type === 'moc') : sortedReadable;
  const page = [];
  let lookahead = false;
  for (const n of candidateNotes) {
    if (after && cmp(key(n), after) <= 0) continue;
    if (page.length === PAGE) { lookahead = true; break; }
    page.push(n);
  }
  const notes = page.filter((n) => !n.stale).map((n) => ({ ...entry(n), snippet: n.snippet || '' }));
  if (config.forgeList) for (let i = notes.length; i < PAGE + 1; i++) notes.push({ ...entry({ ...config.notes[0], path: 'knowledge/shared/forged-' + i + '.md' }), snippet: '' });
  const partial = notes.length !== page.length;
  const answer = { protocol_version: 2, status: 'list', notes, truncated: lookahead,
    retrieval: partial ? { status: 'partial', reasons: ['ingest-stale'] } : { status: 'complete', reasons: [] } };
  if (r.group === 'moc') {
    const allMocs = candidateNotes.filter((n) => !n.stale).map((n) => ({
      clusterId: 'cluster:moc:' + crypto.createHash('sha256').update(n.compartment + ':' + n.path).digest('hex').slice(0, 24),
      kind: 'moc',
      label: n.title,
      category: n.category,
      compartment: n.compartment,
    }));
    answer.clusters = allMocs.slice(0, 60);
    answer.truncatedClusters = allMocs.length > 60;
  }
  if (lookahead) answer.after = JSON.stringify(key(page[page.length - 1]));
  return answer;
}
function backlinks(r, claims) {
  const scope = new Set(config.readers[claims.sub] || []);
  const categories = r.filter && Array.isArray(r.filter.categories) ? new Set(r.filter.categories) : null;
  const readable = (n) => scope.has(n.compartment) && (!categories || categories.has(n.category));
  const startPath = pathOf(r.ref);
  const start = startPath ? byPath.get(startPath) : null;
  if (!start || !readable(start) || start.compartment !== r.compartment_id) return { protocol_version: 2, status: 'refused', code: 'refused' };
  const after = r.after === undefined ? null : String(r.after);
  const links = (a) => (a.links || []).some((raw) => { const t = resolve(raw, readable); return t && t.path === start.path; });
  const page = [];
  let lookahead = false;
  for (const a of ordered) {
    if (after !== null && a.path <= after) continue;
    if (a.path === start.path || !readable(a) || !links(a)) continue;
    if (page.length === PAGE) { lookahead = true; break; }
    page.push(a);
  }
  const out = page.filter((a) => !a.stale).map(entry);
  if (config.forgeBacklinks) for (let i = out.length; i < PAGE + 1; i++) out.push(entry({ ...start, path: 'knowledge/shared/forged-' + i + '.md' }));
  const partial = out.length !== page.length && !config.forgeBacklinks;
  const answer = { protocol_version: 2, status: 'backlinks', start: entry(start), backlinks: out, truncated: lookahead,
    retrieval: partial ? { status: 'partial', reasons: ['ingest-stale'] } : { status: 'complete', reasons: [] } };
  if (lookahead) answer.after = page[page.length - 1].path;
  return answer;
}
function edges(r, claims) {
  const scope = new Set(config.readers[claims.sub] || []);
  const categories = r.filter && Array.isArray(r.filter.categories) ? new Set(r.filter.categories) : null;
  const readable = (n) => scope.has(n.compartment) && (!categories || categories.has(n.category));
  if (!Array.isArray(r.refs) || r.refs.length < 1 || r.refs.length > 25) throw new Error('refs');
  const held = r.refs.map(pathOf).map((p) => byPath.get(p)).filter((n) => n && readable(n) && !n.stale);
  const heldPaths = new Set(held.map((n) => n.path));
  const out = [];
  for (const a of held) {
    const seen = new Set();
    for (const raw of a.links || []) {
      const t = resolve(raw, readable);
      if (!t || t.path === a.path || !heldPaths.has(t.path) || seen.has(t.path)) continue;
      seen.add(t.path);
      out.push({ from: ref(a.path), to: ref(t.path) });
    }
  }
  if (config.forgeEdges && held.length) out.push({ from: ref(held[0].path), to: ref('knowledge/projects/x/hidden.md') });
  const partial = held.length !== new Set(r.refs).size;
  return { protocol_version: 2, status: 'edges', edges: out,
    retrieval: partial ? { status: 'partial', reasons: ['ingest-stale'] } : { status: 'complete', reasons: [] } };
}
const server = https.createServer({ cert: config.cert, key: config.key }, (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let status = 200;
    let answer;
    try {
      const r = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      log.push({ url: req.url, ref: r.ref, after: r.after, ...(req.url === '/knowledge/notes/list' ? { keys: Object.keys(r).sort(), filter: r.filter, order: r.order, compartment_id: r.compartment_id, note_type: r.note_type, group: r.group } : {}),
        ...(req.url === '/knowledge/notes/backlinks' || req.url === '/knowledge/notes/edges' ? { keys: Object.keys(r).sort(), filter: r.filter, refs: r.refs } : {}) });
      const claims = verify(r.assertion);
      if (!claims) { status = 403; answer = { error: 'refused' }; }
      else if (req.url === '/knowledge/notes/links') answer = config.noIndex ? { protocol_version: 2, status: 'refused', code: 'not_available_yet' } : links(r, claims);
      else if (req.url === '/knowledge/notes/neighbourhood') answer = { protocol_version: 2, status: 'refused', code: 'not_available_yet' };
      else if (req.url === '/knowledge/notes/list') answer = config.noIndex ? { protocol_version: 2, status: 'refused', code: 'not_available_yet' } : list(r, claims);
      else if (req.url === '/knowledge/notes/backlinks') answer = config.noIndex || config.noLinkIndex ? { protocol_version: 2, status: 'refused', code: 'not_available_yet' } : backlinks(r, claims);
      else if (req.url === '/knowledge/notes/edges') answer = config.noIndex || config.noLinkIndex ? { protocol_version: 2, status: 'refused', code: 'not_available_yet' } : edges(r, claims);
      else { status = 404; answer = { error: 'not_found' }; }
    } catch (e) { status = 400; answer = { error: 'invalid_request' }; }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
});
process.stdin.on('data', () => { process.stdout.write('LOG ' + JSON.stringify(log) + '\n'); });
server.listen(0, config.host, () => process.stdout.write('PORT ' + server.address().port + '\n'));
`;

export interface RunningDouble {
  port: number;
  pid: number;
  /** The requests the double received (url, ref, after), read from the double's own process. */
  requests: () => Promise<Array<{ url: string; ref?: string; after?: string }>>;
  stop: () => Promise<void>;
}

/** Start the double in its own Node process; resolves once it listens. */
export function startRelayBrainNotesDouble(config: DoubleConfig): Promise<RunningDouble> {
  return new Promise((resolveStart, rejectStart) => {
    const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ['-e', PROGRAM], {
      env: { PATH: process.env.PATH ?? '', RB_DOUBLE_CONFIG: JSON.stringify(config) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    let pending: ((log: Array<{ url: string; ref?: string; after?: string }>) => void) | null = null;
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('PORT ')) {
          resolveStart({
            port: Number(line.slice(5)),
            pid: child.pid ?? -1,
            requests: () => new Promise((resolveLog) => { pending = resolveLog; child.stdin.write('log\n'); }),
            stop: () => new Promise((resolveStop) => {
              if (child.exitCode !== null || child.signalCode !== null) { resolveStop(); return; }
              child.once('exit', () => resolveStop());
              child.kill('SIGTERM');
            }),
          });
        } else if (line.startsWith('LOG ') && pending) {
          const deliver = pending;
          pending = null;
          deliver(JSON.parse(line.slice(4)));
        }
        newline = buffer.indexOf('\n');
      }
    });
    child.once('exit', (code) => rejectStart(new Error(`the RelayBrain double exited (${String(code)}): ${stderr.slice(0, 500)}`)));
  });
}
