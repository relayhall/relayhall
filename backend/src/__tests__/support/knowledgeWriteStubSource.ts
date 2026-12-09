/**
 * __tests__/support/knowledgeWriteStubSource.ts — a STUB knowledge source with
 * a WRITE surface, for RB-11 Governor v0's core-door suites (card `b796067e`).
 *
 * It plays the source side of the ratified write wire (design C.2, C.3, C.7,
 * C.8, C.11) closely enough that the core door can be measured against it:
 *
 *  - HTTPS with a self-signed certificate minted per run, so the real dial
 *    client dials it under the real outbound policy (the trust anchor reaches
 *    the dial client through the suite's spy, never through a route option);
 *  - the channel bearer is checked BEFORE a body is read, as a source must;
 *  - every write request's assertion is VERIFIED with the core's PUBLISHED
 *    keyset (`knowledgeAssertionJwks()`), as the source verifier does: alg
 *    EdDSA, the write `typ`, a known `kid`, `act`, `aud` = this source, a
 *    0 < exp - iat <= 60 lifetime, nbf = iat - 10, a live window, `op` equal to
 *    the endpoint's verb, `tsk`/`prj` both or neither, and a write-side jti
 *    SEEN-SET that refuses a replayed assertion (C.3);
 *  - the three verbs answer C.2's shapes: propose and preview return rendered
 *    bytes with their sha256, an opaque target compartment, an audience and a
 *    preview digest; commit checks the digest and the expected revision, and a
 *    repeated commit of a committed proposal returns the stored commit (C.8
 *    step 8); refusals use C.11's one shape;
 *  - `/get` answers the v2 read wire for a committed ref, verifying the READ
 *    assertion type, so a committed handle can be read back through the door.
 *
 * The write verbs are routed by the LAST path segment, whatever the prefix, and
 * every request records its full path. A suite can therefore assert the path
 * the core dialed (the owner-plane base URL plus the verb) without the stub
 * refusing an unexpected prefix and turning every other control red.
 *
 * It is a STUB: it decides no authority. Who may write where is the source's
 * Governor's business (C.4-C.6), out of the core door's scope.
 */
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import { generateSelfSignedCertificate, type SelfSignedCertificate } from './selfSignedCertificate';

export const STUB_WRITE_TYP = 'rh-knowledge-write-assertion+jwt';
export const STUB_READ_TYP = 'rh-knowledge-assertion+jwt';

export interface StubRequest {
  method: string;
  path: string;
  verb: string;
  body: Record<string, unknown> | null;
  /** The verified assertion header and claims, or null when it did not verify. */
  header: Record<string, unknown> | null;
  claims: Record<string, unknown> | null;
  /** The raw compact assertion, for replay drills. */
  assertion: string | null;
  /** Why verification failed, when it did. */
  refusal: string | null;
  status: number;
  answer: string;
  /** The request body size in bytes, as the gateway in front of the source counts it. */
  bodyBytes: number;
}

interface StoredProposal {
  proposalId: string;
  sub: string;
  kind?: 'note' | 'document';
  documentAction?: 'create' | 'retire' | 'review-release';
  mediaType?: string;
  originalFilename?: string | null;
  attachedTo?: Record<string, unknown> | null;
  ref?: string;
  bytes: Buffer;
  sha256: string;
  digest: string;
  compartment: { id: string; label: string; kind: 'personal' | 'project' | 'base' | 'group' };
  resolvedTarget: { kind: 'personal' | 'project' | 'group' | 'base' | 'public'; stable_id: string | null };
  expectedRevision: string;
  retire?: boolean;
  links?: Array<Record<string, unknown>>;
  committed: { ref: string; committedAt: string } | null;
}

export interface StoredDocumentStatus {
  ref: string;
  compartment: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
  status: 'pending' | 'running' | 'published' | 'skipped' | 'failed' | 'paused';
  originalFilename?: string | null;
  retired?: boolean;
  erased?: boolean;
  allowedSubjects?: string[];
  derivedRef?: string;
  failureCode?: string;
  pauseReason?: string;
}

export interface StubOverride {
  /** Answer the NEXT write request with this status and body, whatever it asked. */
  status: number;
  body: string;
}

export class KnowledgeWriteStubSource {
  constructor(private readonly commonName = 'rb11-write-stub') {}

  private server: https.Server | null = null;
  certificate!: SelfSignedCertificate;
  port = 0;
  host = '127.0.0.1';

  /** Every request that passed the channel check, in order. */
  readonly requests: StubRequest[] = [];
  /** Requests refused at the channel, before their body was read. */
  readonly channelRefusals: string[] = [];

  /** The bearer core must present (§4.2). */
  bearer = '';
  /** This source's id: the write assertion's required audience. */
  sourceId = '';
  /** The core's PUBLISHED keyset (public JWKs), set by the suite. */
  jwks: Array<Record<string, string>> = [];

  /** The C.2 answers, per proposal; the ref store for `/get`. */
  readonly proposals = new Map<string, StoredProposal>();
  readonly notes = new Map<string, { bytes: Buffer; sha256: string; compartment: string; category?: string }>();
  readonly documents = new Map<string, StoredDocumentStatus>();
  /** The write-side jti seen-set (C.3). */
  readonly seenJti = new Set<string>();

  /** Compartment ids this stub answers as its shared (`base`) area, with the label it announces. */
  readonly baseCompartments = new Map<string, string>();
  /** Explicit opaque compartment -> resolved target mapping for group/project/public drills. */
  readonly compartmentTargets = new Map<
    string,
    { kind: 'personal' | 'project' | 'group' | 'base' | 'public'; stableId: string | null; label?: string }
  >();

  /** One-shot answer override, for the C.11 pass-through and protocol drills. */
  override: StubOverride | null = null;

  /**
   * A gateway body cap in front of the write verbs (null: none). A larger body
   * gets the gateway's own 413 page, not a C.11 answer, as a reverse proxy's
   * client body limit gives it (NM D-2 B4: a pre-D-2 source sits behind 64 KiB).
   */
  gatewayMaxBodyBytes: number | null = null;

  async start(host: string, bindAddress = '0.0.0.0'): Promise<void> {
    this.host = host;
    this.certificate = generateSelfSignedCertificate({
      commonName: this.commonName,
      dnsNames: ['rb11-write-stub.invalid'],
      ipAddresses: [...new Set(['127.0.0.1', host])],
    });
    this.server = https.createServer({ cert: this.certificate.cert, key: this.certificate.key }, (req, res) => {
      if (req.headers.authorization !== `Bearer ${this.bearer}`) {
        this.channelRefusals.push(req.url ?? '');
        req.resume();
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"refused":"channel"}');
        return;
      }
      const chunks: Buffer[] = [];
      const streamHasher = crypto.createHash('sha256');
      let streamBytes = 0;
      const path = (req.url ?? '').split('?')[0];
      const isDocStream = req.method === 'PUT' && path.endsWith('/document/propose');
      req.on('data', (chunk: Buffer) => {
        if (isDocStream) {
          streamBytes += chunk.length;
          streamHasher.update(chunk);
          chunks.push(chunk);
        } else {
          chunks.push(chunk);
        }
      });
      req.on('end', () => {
        const verb = path.split('/').filter(Boolean).pop() ?? '';
        if (isDocStream) {
          const fullBytes = Buffer.concat(chunks);
          const computedSha = streamHasher.digest('hex');
          const answer = this.handleDocumentStreamPropose(req.headers, fullBytes, streamBytes, computedSha);
          const entry: StubRequest = {
            method: req.method ?? 'PUT', path, verb: 'propose', body: answer.parsedMeta,
            header: answer.header, claims: answer.claims,
            assertion: typeof req.headers['x-rh-write-assertion'] === 'string' ? req.headers['x-rh-write-assertion'] : null,
            refusal: answer.refusal, status: answer.status, answer: answer.body, bodyBytes: fullBytes.length,
          };
          this.requests.push(entry);
          res.writeHead(answer.status, { 'content-type': 'application/json' });
          res.end(answer.body);
          return;
        }
        const bytes = Buffer.concat(chunks);
        const raw = bytes.toString('utf8');
        if (this.gatewayMaxBodyBytes !== null && bytes.length > this.gatewayMaxBodyBytes) {
          const page = '<html><head><title>413 Request Entity Too Large</title></head><body>413</body></html>';
          this.requests.push({
            method: req.method ?? '', path, verb, body: null, header: null, claims: null, assertion: null,
            refusal: 'gateway body cap', status: 413, answer: page, bodyBytes: bytes.length,
          });
          res.writeHead(413, { 'content-type': 'text/html' });
          res.end(page);
          return;
        }
        let body: Record<string, unknown> | null = null;
        try { body = JSON.parse(raw) as Record<string, unknown>; } catch { body = null; }
        const answer = this.handle(verb, body, path);
        const entry: StubRequest = {
          method: req.method ?? '', path, verb, body,
          header: answer.header, claims: answer.claims,
          assertion: typeof body?.assertion === 'string' ? body.assertion : null,
          refusal: answer.refusal, status: answer.status, answer: answer.body, bodyBytes: bytes.length,
        };
        this.requests.push(entry);
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(answer.body);
      });
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, bindAddress, () => {
        this.port = (this.server!.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  /** The base URL the core is configured with (the owner-plane write endpoint). */
  url(path: string): string {
    return `https://${this.host}:${this.port}${path}`;
  }

  writeRequests(): StubRequest[] {
    return this.requests.filter((entry) => ['propose', 'preview', 'commit'].includes(entry.verb));
  }

  // ───────────────────────────── verification ─────────────────────────────

  /**
   * Verify a compact assertion as the source verifier does. Returns the claims,
   * or the refusal reason. `typ` decides which assertion this endpoint takes.
   */
  verify(token: unknown, typ: string, verb: string | null): { header: Record<string, unknown> | null; claims: Record<string, unknown> | null; refusal: string | null } {
    if (typeof token !== 'string') return { header: null, claims: null, refusal: 'no assertion' };
    const parts = token.split('.');
    if (parts.length !== 3) return { header: null, claims: null, refusal: 'not compact' };
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return { header: null, claims: null, refusal: 'not json' };
    }
    if (header.alg !== 'EdDSA') return { header, claims: null, refusal: 'alg' };
    if (header.typ !== typ) return { header, claims: null, refusal: 'typ' };
    const jwk = this.jwks.find((key) => key.kid === header.kid);
    if (!jwk) return { header, claims: null, refusal: 'kid' };
    const publicKey = crypto.createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: 'jwk' });
    if (!crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'), publicKey, Buffer.from(parts[2], 'base64url'))) {
      return { header, claims: null, refusal: 'signature' };
    }
    const now = Math.floor(Date.now() / 1000);
    const iat = Number(claims.iat); const nbf = Number(claims.nbf); const exp = Number(claims.exp);
    if (claims.act !== 'relayhall-core') return { header, claims: null, refusal: 'act' };
    if (claims.aud !== this.sourceId) return { header, claims: null, refusal: 'aud' };
    if (typeof claims.iss !== 'string' || claims.iss.length === 0) return { header, claims: null, refusal: 'iss' };
    if (typeof claims.sub !== 'string' || claims.sub.length === 0) return { header, claims: null, refusal: 'sub' };
    if (!(exp - iat > 0 && exp - iat <= 60) || nbf !== iat - 10) return { header, claims: null, refusal: 'lifetime' };
    if (now < nbf || now > exp + 10) return { header, claims: null, refusal: 'window' };
    if (typeof claims.jti !== 'string' || claims.jti.length < 16) return { header, claims: null, refusal: 'jti' };
    if (typ === STUB_WRITE_TYP) {
      if (claims.op !== verb) return { header, claims: null, refusal: 'op' };
      // NM D-2 §4.4: `via` is signed only towards a D-2 door; when present it is one of the three.
      if (claims.via !== undefined && !['session', 'connector', 'agent'].includes(String(claims.via))) {
        return { header, claims: null, refusal: 'via' };
      }
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      const hasTsk = claims.tsk !== undefined; const hasPrj = claims.prj !== undefined;
      if (hasTsk !== hasPrj || (hasTsk && (!uuid.test(String(claims.tsk)) || !uuid.test(String(claims.prj))))) {
        return { header, claims: null, refusal: 'task context' };
      }
      // C.3: the write-side jti seen-set. A replayed write assertion is refused.
      if (this.seenJti.has(claims.jti)) return { header, claims: null, refusal: 'replayed jti' };
      this.seenJti.add(claims.jti);
    }
    return { header, claims, refusal: null };
  }

  // ───────────────────────────── the verbs ─────────────────────────────

  private refused(status: number, code: string, extra: Record<string, unknown> = {}): { status: number; body: string } {
    return { status, body: JSON.stringify({ protocol_version: 1, status: 'refused', code, ...extra }) };
  }

  private render(sub: string, body: Record<string, unknown>, claims: Record<string, unknown>): Buffer {
    const lines = [
      '---',
      `title: ${JSON.stringify(String(body.title))}`,
      `type: ${String(body.note_type)}`,
      `tags: [${(body.tags as string[]).join(', ')}]`,
      `captured-by: relayhall-account/${sub}`,
      ...(claims.prj ? [`relayhall_project: ${String(claims.prj)}`] : []),
      ...(claims.tsk ? [`relayhall-task-id: "${String(claims.tsk)}"`] : []),
      '---',
      '',
      String(body.content),
    ];
    return Buffer.from(lines.join('\n'), 'utf8');
  }

  private resolveTargetAndCompartment(
    sub: string,
    body: Record<string, unknown>,
    claims: Record<string, unknown>,
  ): {
    compartment: StoredProposal['compartment'];
    resolvedTarget: StoredProposal['resolvedTarget'];
  } {
    const target = body.target as Record<string, unknown>;
    if (target?.kind === 'compartment') {
      const cid = String(target.id);
      if (this.compartmentTargets.has(cid)) {
        const mapped = this.compartmentTargets.get(cid)!;
        const cKind = mapped.kind === 'public' ? 'base' : mapped.kind;
        return {
          compartment: { id: cid, label: mapped.label ?? `mapped ${mapped.kind}`, kind: cKind },
          resolvedTarget: { kind: mapped.kind, stable_id: mapped.stableId },
        };
      }
      if (this.baseCompartments.has(cid)) {
        return {
          compartment: { id: cid, label: this.baseCompartments.get(cid) as string, kind: 'base' },
          resolvedTarget: { kind: 'base', stable_id: null },
        };
      }
      return {
        compartment: { id: cid, label: 'named compartment', kind: 'project' },
        resolvedTarget: claims.prj
          ? { kind: 'project', stable_id: String(claims.prj) }
          : { kind: 'personal', stable_id: null },
      };
    }
    if (target?.kind === 'shared') {
      const [id, label] = [...this.baseCompartments.entries()][0] ?? ['5a5a5a5a-0000-4000-8000-000000000001', 'shared'];
      return {
        compartment: { id, label, kind: 'base' },
        resolvedTarget: { kind: 'base', stable_id: null },
      };
    }
    if (target?.kind === 'public') {
      return {
        compartment: { id: '5a5a5a5a-0000-4000-8000-000000000002', label: 'public', kind: 'base' },
        resolvedTarget: { kind: 'public', stable_id: null },
      };
    }
    if (target?.kind === 'project') {
      const pid = String(target.id);
      return {
        compartment: { id: pid, label: 'named project', kind: 'project' },
        resolvedTarget: { kind: 'project', stable_id: pid },
      };
    }
    if (target?.kind === 'group') {
      const gid = String(target.id);
      return {
        compartment: { id: gid, label: 'named group', kind: 'group' },
        resolvedTarget: { kind: 'group', stable_id: gid },
      };
    }
    if (target?.kind === 'default' && claims.prj) {
      const pid = String(claims.prj);
      return {
        compartment: { id: pid, label: 'project', kind: 'project' },
        resolvedTarget: { kind: 'project', stable_id: pid },
      };
    }
    const personal = crypto.createHash('sha256').update(`personal|${sub}`).digest('hex');
    return {
      compartment: {
        id: `${personal.slice(0, 8)}-${personal.slice(8, 12)}-4${personal.slice(13, 16)}-8${personal.slice(17, 20)}-${personal.slice(20, 32)}`,
        label: 'personal',
        kind: 'personal',
      },
      resolvedTarget: { kind: 'personal', stable_id: null },
    };
  }

  private proposalAnswer(proposal: StoredProposal): string {
    return JSON.stringify({
      protocol_version: 1,
      status: 'proposed',
      proposal_id: proposal.proposalId,
      preview_digest: proposal.digest,
      expires_at: new Date(Date.now() + 540_000).toISOString(),
      content_base64: proposal.bytes.toString('base64'),
      content_sha256: proposal.sha256,
      byte_length: proposal.bytes.length,
      target: { compartment: proposal.compartment },
      resolved_target: proposal.resolvedTarget,
      audience: {
        rule: 'intersection',
        relayhall: { compartment: proposal.compartment, readers: { accounts: ['fixture account'], groups: 0 }, owner_only: proposal.compartment.kind === 'personal' },
        knowledge_fabric: {
          class: proposal.compartment.kind === 'personal' ? 'private:fixture' : 'base',
          sentence: proposal.compartment.kind === 'base'
            ? 'Every Knowledge Fabric credential with content reads can read this note.'
            : 'fixture audience sentence',
        },
        basis: { implicit: proposal.compartment.label, declared: 0, resolved: 0, unresolved: 0 },
        writers: 'fixture governor',
      },
      expected_revision: proposal.expectedRevision,
      ...(proposal.retire ? { retire: true } : {}),
      ...(proposal.links ? { links: proposal.links } : {}),
      snapshot: { generation: 7 },
    });
  }

  private documentProposalAnswer(proposal: StoredProposal): string {
    return JSON.stringify({
      protocol_version: 1,
      status: 'proposed',
      kind: 'document',
      action: proposal.documentAction ?? 'create',
      proposal_id: proposal.proposalId,
      preview_digest: proposal.digest,
      expires_at: new Date(Date.now() + 540_000).toISOString(),
      sha256: proposal.sha256,
      byte_length: proposal.bytes.length,
      media_type: proposal.mediaType ?? 'application/pdf',
      ...(proposal.originalFilename ? { original_filename: proposal.originalFilename } : {}),
      ...(proposal.attachedTo ? { attached_to: proposal.attachedTo } : {}),
      probe: { status: 'ok', pages: 1 },
      target: { compartment: proposal.compartment },
      resolved_target: proposal.resolvedTarget,
      audience: {
        rule: 'intersection',
        relayhall: { compartment: proposal.compartment, readers: { accounts: ['fixture account'], groups: 0 }, owner_only: proposal.compartment.kind === 'personal' },
        knowledge_fabric: { class: proposal.compartment.kind === 'personal' ? 'private:fixture' : 'base', sentence: 'fixture audience sentence' },
        basis: { implicit: proposal.compartment.label, declared: 0, resolved: 0, unresolved: 0 },
        writers: 'fixture governor',
      },
      expected_revision: 'absent',
      ...(proposal.retire ? { retire: true } : {}),
      snapshot: { generation: 7 },
    });
  }

  private handleDocumentStreamPropose(
    headers: http.IncomingHttpHeaders,
    bytes: Buffer,
    byteLength: number,
    computedSha: string,
  ): { status: number; body: string; header: Record<string, unknown> | null; claims: Record<string, unknown> | null; refusal: string | null; parsedMeta: Record<string, unknown> | null } {
    const assertion = headers['x-rh-write-assertion'];
    const declaredSha = String(headers['x-rh-document-sha256'] ?? '');
    const declaredLen = Number(headers['content-length'] ?? '0');
    const rawMeta = String(headers['x-rh-document-meta'] ?? '');
    let meta: Record<string, unknown> | null = null;
    try {
      meta = JSON.parse(Buffer.from(rawMeta, 'base64url').toString('utf8')) as Record<string, unknown>;
    } catch {
      meta = null;
    }
    const verified = this.verify(assertion, STUB_WRITE_TYP, 'propose');
    if (!verified.claims) {
      return { ...this.refused(403, 'assertion_invalid'), header: verified.header, claims: null, refusal: verified.refusal, parsedMeta: meta };
    }
    const claims = verified.claims;
    if (claims.knd !== 'document' || claims.dsh !== declaredSha || claims.dln !== declaredLen) {
      return { ...this.refused(403, 'assertion_invalid'), header: verified.header, claims, refusal: 'document claims', parsedMeta: meta };
    }
    if (this.override) {
      const override = this.override;
      this.override = null;
      return { ...override, header: verified.header, claims, refusal: null, parsedMeta: meta };
    }
    if (byteLength !== declaredLen) {
      return { ...this.refused(422, 'length_mismatch'), header: verified.header, claims, refusal: null, parsedMeta: meta };
    }
    if (computedSha !== declaredSha) {
      return { ...this.refused(422, 'digest_mismatch'), header: verified.header, claims, refusal: null, parsedMeta: meta };
    }
    if (!meta || typeof meta.media_type !== 'string') {
      return { ...this.refused(400, 'content_invalid'), header: verified.header, claims, refusal: null, parsedMeta: meta };
    }
    const sub = String(claims.sub);
    const { compartment, resolvedTarget } = this.resolveTargetAndCompartment(sub, meta, claims);
    const attached = meta.attached_to as Record<string, unknown> | undefined;
    if (attached && typeof attached.compartment === 'string' && attached.compartment !== compartment.id) {
      return { ...this.refused(400, 'target_mismatch'), header: verified.header, claims, refusal: null, parsedMeta: meta };
    }
    const proposalId = crypto.randomUUID();
    const digest = crypto.createHash('sha256')
      .update(JSON.stringify({ proposal_id: proposalId, sha256: computedSha, target: compartment.id, kind: 'document', action: 'create' }))
      .digest('hex');
    const proposal: StoredProposal = {
      proposalId,
      sub,
      kind: 'document',
      documentAction: 'create',
      mediaType: String(meta.media_type),
      originalFilename: typeof meta.original_filename === 'string' ? meta.original_filename : null,
      attachedTo: attached ?? null,
      bytes,
      sha256: computedSha,
      digest,
      compartment,
      resolvedTarget,
      expectedRevision: 'absent',
      committed: null,
    };
    this.proposals.set(proposalId, proposal);
    return { status: 200, body: this.documentProposalAnswer(proposal), header: verified.header, claims, refusal: null, parsedMeta: meta };
  }

  private handle(verb: string, body: Record<string, unknown> | null, path = ''): { status: number; body: string; header: Record<string, unknown> | null; claims: Record<string, unknown> | null; refusal: string | null } {
    if (verb === 'get') return this.handleGet(body);
    if (verb === 'status' && path.endsWith('/document/status')) return this.handleDocumentStatus(body);
    if (verb === 'resolve' && path.endsWith('/documents/resolve')) return this.handleDocumentsResolve(body);
    if (verb === 'search') return this.handleSearch(body);
    if (!['propose', 'preview', 'commit'].includes(verb)) {
      return { status: 404, body: '{"error":"no such verb"}', header: null, claims: null, refusal: 'verb' };
    }
    if (!body || body.protocol_version !== 1) {
      return { ...this.refused(400, 'content_invalid'), header: null, claims: null, refusal: 'protocol' };
    }
    const verified = this.verify(body.assertion, STUB_WRITE_TYP, verb);
    if (!verified.claims) return { ...this.refused(403, 'assertion_invalid'), header: verified.header, claims: null, refusal: verified.refusal };
    const claims = verified.claims;
    const sub = String(claims.sub);
    const wrap = (answer: { status: number; body: string }) => ({ ...answer, header: verified.header, claims, refusal: null });

    if (this.override) {
      const override = this.override;
      this.override = null;
      return wrap(override);
    }

    if (verb === 'propose') {
      if (body.kind === 'document') {
        if (claims.knd !== 'document') return wrap(this.refused(403, 'assertion_invalid'));
        const action = String(body.action) as 'retire' | 'review-release';
        if (action === 'review-release' && claims.rel !== true) {
          return wrap(this.refused(403, 'not_released_by_owner'));
        }
        const rawRef = body.ref as Record<string, unknown> | string | undefined;
        const refId = typeof rawRef === 'string' ? rawRef : String(rawRef?.ref ?? '');
        const doc = this.documents.get(refId);
        const compartmentId = String(body.compartment ?? (typeof rawRef === 'object' ? rawRef?.compartment : undefined) ?? doc?.compartment ?? crypto.randomUUID());
        const mappedDocTarget = this.compartmentTargets.get(compartmentId);
        const compartment: StoredProposal['compartment'] = {
          id: compartmentId,
          label: mappedDocTarget?.label ?? 'document compartment',
          kind: mappedDocTarget ? (mappedDocTarget.kind === 'public' ? 'base' : mappedDocTarget.kind) : 'project',
        };
        const resolvedTarget: StoredProposal['resolvedTarget'] = mappedDocTarget
          ? { kind: mappedDocTarget.kind, stable_id: mappedDocTarget.stableId }
          : claims.prj
            ? { kind: 'project', stable_id: String(claims.prj) }
            : { kind: 'personal', stable_id: null };
        const docSha = doc?.sha256 ?? crypto.createHash('sha256').update(refId).digest('hex');
        const proposalId = crypto.randomUUID();
        const digest = crypto.createHash('sha256')
          .update(JSON.stringify({ proposal_id: proposalId, sha256: docSha, target: compartment.id, kind: 'document', action }))
          .digest('hex');
        const proposal: StoredProposal = {
          proposalId, sub, kind: 'document', documentAction: action,
          mediaType: doc?.mediaType ?? 'application/pdf',
          ref: refId,
          bytes: Buffer.alloc(doc?.byteLength ?? 16),
          sha256: docSha,
          digest,
          compartment,
          resolvedTarget,
          expectedRevision: 'absent',
          ...(action === 'retire' ? { retire: true } : {}),
          committed: null,
        };
        this.proposals.set(proposalId, proposal);
        return wrap({ status: 200, body: this.documentProposalAnswer(proposal) });
      }
      // KF-CUT-T, as the Governor answers it: the shared area in a task context
      // is refused by its INTERSECTION rule. (The stub decides nothing else.)
      if ((body.target as Record<string, unknown> | undefined)?.kind === 'shared' && claims.prj !== undefined) {
        return wrap(this.refused(403, 'audience_exceeds_basis'));
      }
      if ((body.target as Record<string, unknown> | undefined)?.kind === 'public' && claims.prj !== undefined) {
        return wrap(this.refused(403, 'task_context_shared_target_forbidden'));
      }
      const proposalId = crypto.randomUUID();
      const bytes = this.render(sub, body, claims);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const { compartment, resolvedTarget } = this.resolveTargetAndCompartment(sub, body, claims);
      if ((resolvedTarget.kind === 'base' || resolvedTarget.kind === 'public') && claims.prj !== undefined) {
        return wrap(this.refused(403, 'task_context_shared_target_forbidden'));
      }
      const expectedRevision = String(body.expected_revision);
      const retire = body.retire === true;
      const rawLinks = Array.isArray(body.links) ? body.links as Array<Record<string, unknown>> : [];
      const links = rawLinks.length > 0
        ? rawLinks.map((entry, idx) => ({
          token: `rb:link/${crypto.createHash('sha256').update(`${proposalId}:${idx}`).digest('hex').slice(0, 32)}`,
          kind: 'note',
          status: 'resolved',
          cited_revision: 1,
          compartment: { id: String(entry.compartment), label: 'linked' },
        }))
        : undefined;
      const digest = crypto.createHash('sha256')
        .update(JSON.stringify({ proposal_id: proposalId, content_sha256: sha256, target: compartment.id, expected_revision: expectedRevision }))
        .digest('hex');
      const proposal: StoredProposal = {
        proposalId, sub, bytes, sha256, digest, compartment, resolvedTarget, expectedRevision,
        ...(retire ? { retire: true } : {}),
        ...(links ? { links } : {}),
        committed: null,
      };
      this.proposals.set(proposalId, proposal);
      return wrap({ status: 200, body: this.proposalAnswer(proposal) });
    }

    const proposal = this.proposals.get(String(body.proposal_id));
    if (!proposal || proposal.sub !== sub) return wrap(this.refused(410, 'proposal_expired'));
    if (proposal.kind === 'document') {
      if (claims.knd !== 'document') return wrap(this.refused(403, 'assertion_invalid'));
      if (proposal.documentAction === 'review-release' && claims.rel !== true) {
        return wrap(this.refused(403, 'not_released_by_owner'));
      }
    }
    if (verb === 'preview') {
      return wrap({
        status: 200,
        body: proposal.kind === 'document' ? this.documentProposalAnswer(proposal) : this.proposalAnswer(proposal),
      });
    }

    // commit (C.8)
    if (body.preview_digest !== proposal.digest) return wrap(this.refused(409, 'preview_mismatch'));
    if (body.expected_revision !== proposal.expectedRevision) return wrap(this.refused(409, 'revision_conflict'));
    if (!proposal.committed) {
      if (proposal.kind === 'document') {
        const ref = proposal.ref ?? `documents/${proposal.compartment.kind}/${proposal.proposalId}.bin`;
        proposal.committed = { ref, committedAt: new Date().toISOString() };
        if (proposal.documentAction === 'create') {
          this.notes.set(ref, { bytes: proposal.bytes, sha256: proposal.sha256, compartment: proposal.compartment.id, category: 'relaybrain:document' });
          const derivedRef = `${ref}.derived.md`;
          const derivedBytes = Buffer.from(`# Derived text for ${ref}
`, 'utf8');
          const derivedSha = crypto.createHash('sha256').update(derivedBytes).digest('hex');
          this.notes.set(derivedRef, { bytes: derivedBytes, sha256: derivedSha, compartment: proposal.compartment.id, category: 'relaybrain:document-text' });
          this.documents.set(ref, {
            ref,
            compartment: proposal.compartment.id,
            mediaType: proposal.mediaType ?? 'application/pdf',
            byteLength: proposal.bytes.length,
            sha256: proposal.sha256,
            status: 'published',
            originalFilename: proposal.originalFilename ?? null,
            derivedRef,
          });
        } else if (proposal.documentAction === 'review-release' && this.documents.has(ref)) {
          const existing = this.documents.get(ref)!;
          existing.status = 'pending';
          delete existing.pauseReason;
        }
      } else {
        const ref = `notes/${proposal.compartment.kind}/${proposal.proposalId}.md`;
        proposal.committed = { ref, committedAt: new Date().toISOString() };
        this.notes.set(ref, { bytes: proposal.bytes, sha256: proposal.sha256, compartment: proposal.compartment.id });
      }
    }
    // C.8 step 8: a repeated commit of a committed proposal returns the stored result.
    return wrap({
      status: 200,
      body: JSON.stringify({
        protocol_version: 1,
        status: 'committed',
        ...(proposal.kind === 'document' ? { kind: 'document', digestion_status: 'pending' } : {}),
        ref: proposal.committed.ref,
        compartment: { id: proposal.compartment.id, label: proposal.compartment.label },
        sha256: proposal.sha256,
        committed_at: proposal.committed.committedAt,
      }),
    });
  }

  private handleDocumentStatus(body: Record<string, unknown> | null): { status: number; body: string; header: Record<string, unknown> | null; claims: Record<string, unknown> | null; refusal: string | null } {
    const verified = this.verify(body?.assertion, STUB_READ_TYP, null);
    if (!verified.claims) {
      return { status: 403, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'refused' }), header: verified.header, claims: null, refusal: verified.refusal };
    }
    const doc = this.documents.get(String(body?.ref));
    const sub = String(verified.claims.sub ?? '');
    if (!doc || body?.compartment_id !== doc.compartment || doc.retired || doc.erased
      || (doc.allowedSubjects && !doc.allowedSubjects.includes(sub))) {
      return { status: 404, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'not_found' }), header: verified.header, claims: verified.claims, refusal: 'unknown or unreadable doc' };
    }
    // DD-5 §9.3 (N9), the administrator half: `review_paused` and `quarantined`
    // go only to administrators (`adm: true`); any other reader sees a paused
    // document exactly as get does (not found). This stub keeps no document
    // owner, so the owner-Account half of the rule is the real source's.
    const administrator = verified.claims.adm === true;
    if (doc.status === 'paused' && !administrator) {
      return { status: 404, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'not_found' }), header: verified.header, claims: verified.claims, refusal: 'paused, not an administrator' };
    }
    return {
      status: 200,
      header: verified.header,
      claims: verified.claims,
      refusal: null,
      body: JSON.stringify({
        protocol_version: 2,
        status: 'ok',
        ref: doc.ref,
        digestion_state: doc.status === 'published' ? 'done' : doc.status === 'paused' ? 'quarantined' : doc.status === 'failed' ? `absent:${doc.failureCode ?? 'parse-error'}` : 'queued',
        truncated: false,
        ...(administrator ? { review_paused: doc.status === 'paused', quarantined: doc.status === 'paused' } : {}),
        media_type: doc.mediaType,
        byte_length: doc.byteLength,
        sha256: doc.sha256,
        ...(doc.originalFilename ? { original_filename: doc.originalFilename } : {}),
        ...(doc.status === 'published' && doc.derivedRef ? { derived_ref: doc.derivedRef } : {}),
        ...(administrator && doc.status === 'paused' && doc.pauseReason ? { quarantine_reason: doc.pauseReason } : {}),
      }),
    };
  }

  private handleDocumentsResolve(body: Record<string, unknown> | null): { status: number; body: string; header: Record<string, unknown> | null; claims: Record<string, unknown> | null; refusal: string | null } {
    const verified = this.verify(body?.assertion, STUB_READ_TYP, null);
    if (!verified.claims) {
      return { status: 403, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'refused' }), header: verified.header, claims: null, refusal: verified.refusal };
    }
    const targetSha = typeof body?.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
    const sub = String(verified.claims.sub ?? '');
    let match: StoredDocumentStatus | undefined;
    for (const doc of this.documents.values()) {
      if (doc.sha256 !== targetSha) continue;
      if (doc.retired || doc.erased || doc.status === 'paused') continue;
      if (doc.allowedSubjects && !doc.allowedSubjects.includes(sub)) continue;
      match = doc;
      break;
    }
    if (!match) {
      return {
        status: 404,
        header: verified.header,
        claims: verified.claims,
        refusal: 'not_found',
        body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'not_found' }),
      };
    }
    return {
      status: 200,
      header: verified.header,
      claims: verified.claims,
      refusal: null,
      body: JSON.stringify({
        protocol_version: 2,
        status: 'ok',
        ref: match.ref,
        compartment_id: match.compartment,
        sha256: match.sha256,
        byte_length: match.byteLength,
        media_type: match.mediaType,
        ...(match.originalFilename ? { original_filename: match.originalFilename } : {}),
      }),
    };
  }

  private handleSearch(body: Record<string, unknown> | null): { status: number; body: string; header: Record<string, unknown> | null; claims: Record<string, unknown> | null; refusal: string | null } {
    const verified = this.verify(body?.assertion, STUB_READ_TYP, null);
    if (!verified.claims) {
      return { status: 403, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'refused' }), header: verified.header, claims: null, refusal: verified.refusal };
    }
    const results: Array<Record<string, unknown>> = [];
    for (const doc of this.documents.values()) {
      if (doc.status === 'published' && doc.derivedRef) {
        results.push({
          ref: doc.derivedRef,
          title: `Derived ${doc.ref}`,
          snippet: 'Extracted document text snippet',
          compartment: { id: doc.compartment, label: 'fixture' },
          contentKind: 'docs',
          category: 'relaybrain:document-text',
          score: 0.95,
          original: doc.ref,
        });
      }
    }
    return {
      status: 200,
      header: verified.header,
      claims: verified.claims,
      refusal: null,
      body: JSON.stringify({
        protocol_version: 2,
        status: 'results',
        results,
        truncated: false,
        retrieval: { status: 'complete', reasons: [] },
      }),
    };
  }

  /** The v2 read wire for a committed ref (§8.2), READ assertion verified. */
  private handleGet(body: Record<string, unknown> | null): { status: number; body: string; header: Record<string, unknown> | null; claims: Record<string, unknown> | null; refusal: string | null } {
    const verified = this.verify(body?.assertion, STUB_READ_TYP, null);
    if (!verified.claims) {
      return { status: 403, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'refused' }), header: verified.header, claims: null, refusal: verified.refusal };
    }
    const note = this.notes.get(String(body?.ref));
    if (!note || body?.compartment_id !== note.compartment) {
      return { status: 404, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'refused' }), header: verified.header, claims: verified.claims, refusal: 'unknown ref' };
    }
    if (typeof body?.contentHash === 'string' && body.contentHash !== note.sha256) {
      return { status: 409, body: JSON.stringify({ protocol_version: 2, status: 'refused', code: 'content_changed' }), header: verified.header, claims: verified.claims, refusal: 'content_changed' };
    }
    const offset = typeof body?.continueFrom === 'number' && body.continueFrom > 0 ? body.continueFrom : 0;
    const limit = typeof body?.limitBytes === 'number' && body.limitBytes > 0 ? body.limitBytes : note.bytes.length;
    const slice = note.bytes.subarray(offset, offset + limit);
    const truncated = offset + slice.length < note.bytes.length;
    return {
      status: 200,
      header: verified.header,
      claims: verified.claims,
      refusal: null,
      body: JSON.stringify({
        protocol_version: 2,
        status: 'content',
        content_base64: slice.toString('base64'),
        sha256: note.sha256,
        offset,
        byteLength: slice.length,
        totalBytes: note.bytes.length,
        truncated,
        compartment: { id: note.compartment, label: 'fixture' },
        contentKind: 'docs',
        category: note.category ?? 'notes:note',
        retrieval: { status: 'complete', reasons: [] },
      }),
    };
  }
}
